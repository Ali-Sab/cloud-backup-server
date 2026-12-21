package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/config"
)

// setupFolder gives an environment with one user and one folder.
func setupFolder(t *testing.T, opts ...func(*config.Config)) (*env, *actor, int64) {
	t.Helper()
	e := newEnv(t, opts...)
	a := e.bearer("alice", 7)
	return e, a, a.mkFolder("docs")
}

// ---- Upload and download ----

func TestUploadThenDownload(t *testing.T) {
	e, a, fid := setupFolder(t)
	const name = `my file "q"; é 日.txt`
	path := "some dir/" + name
	content := "0123456789 file content"

	r := a.upload(fid, path, []byte(content), map[string]string{"X-Mtime-Ms": "1234"})
	up := decode[uploadResp](t, r, http.StatusOK)
	require.Equal(t, uploadResp{VersionID: up.VersionID, Version: 1, Created: true}, up)
	require.Positive(t, up.VersionID)
	require.True(t, e.hasBlob(a.uid, content))
	e.requireTmpEmpty()
	cur := a.file(fid, path).File.Current
	require.Equal(t, int64(1234), cur.MtimeMs)
	require.Equal(t, "PC", cur.DeviceName)

	requireDownloadHeaders := func(r *result) {
		t.Helper()
		require.Equal(t, "application/octet-stream", r.header.Get("Content-Type"))
		disposition, params, err := mime.ParseMediaType(r.header.Get("Content-Disposition"))
		require.NoError(t, err, r.header.Get("Content-Disposition"))
		require.Equal(t, "attachment", disposition)
		require.Equal(t, name, params["filename"])
		require.True(t, strings.HasPrefix(r.header.Get("Content-Disposition"), "attachment; filename*=UTF-8''"))
		require.Equal(t, "sandbox; default-src 'none'", r.header.Get("Content-Security-Policy"))
		require.Equal(t, "nosniff", r.header.Get("X-Content-Type-Options"))
		require.Equal(t, shaOf([]byte(content)), r.header.Get("X-Checksum-SHA256"))
		require.Equal(t, "private, no-store", r.header.Get("Cache-Control"))
		require.Equal(t, time.UnixMilli(cur.CreatedAt).UTC().Format(http.TimeFormat), r.header.Get("Last-Modified"))
	}
	got := a.content(fid, path, 0)
	requireStatus(t, got, http.StatusOK)
	require.Equal(t, content, string(got.body))
	requireDownloadHeaders(got)

	part := a.do("GET", fp(fid, "/file/content", "path", path), nil, map[string]string{"Range": "bytes=2-5"})
	requireStatus(t, part, http.StatusPartialContent)
	require.Equal(t, "2345", string(part.body))
	require.Equal(t, fmt.Sprintf("bytes 2-5/%d", len(content)), part.header.Get("Content-Range"))

	head := a.do("HEAD", fp(fid, "/file/content", "path", path), nil, nil)
	requireStatus(t, head, http.StatusOK)
	require.Empty(t, head.body)
	require.Equal(t, strconv.Itoa(len(content)), head.header.Get("Content-Length"))
	requireDownloadHeaders(head)
}

func TestDownloadByVersion(t *testing.T) {
	_, a, fid := setupFolder(t)
	v1 := a.put(fid, "a.txt", "one").VersionID
	v2 := a.put(fid, "a.txt", "two!").VersionID
	other := a.put(fid, "b.txt", "bee").VersionID

	old := a.content(fid, "a.txt", v1)
	requireStatus(t, old, http.StatusOK)
	require.Equal(t, "one", string(old.body))
	require.Equal(t, shaOf([]byte("one")), old.header.Get("X-Checksum-SHA256"))
	require.Equal(t, "two!", string(a.content(fid, "a.txt", v2).body))
	a.requireContent(fid, "a.txt", "two!")

	requireError(t, a.content(fid, "a.txt", other), http.StatusNotFound, notFound)
	requireError(t, a.content(fid, "b.txt", v1), http.StatusNotFound, notFound)
	requireError(t, a.content(fid, "a.txt", 99999), http.StatusNotFound, notFound)
	requireError(t, a.content(fid, "no.txt", 0), http.StatusNotFound, notFound)
	for _, bad := range []string{"0", "-1", "x"} {
		requireStatus(t, a.get(fp(fid, "/file/content", "path", "a.txt", "version_id", bad)), http.StatusBadRequest)
	}
}

func TestDownloadOfRemovedBlob(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "private-name-marker.txt", "gone")
	e.removeBlobFile(a.uid, "gone")
	logs := captureLog(t)
	r := a.content(fid, "private-name-marker.txt", 0)
	requireError(t, r, http.StatusInternalServerError, "stored content is missing")
	require.NotEmpty(t, logs.String(), "the server logs the problem")
	require.NotContains(t, logs.String(), "private-name-marker")
}

func TestSameContentAgainMakesNoVersion(t *testing.T) {
	_, a, fid := setupFolder(t)
	first := a.put(fid, "a.txt", "same")
	again := a.put(fid, "a.txt", "same")
	require.Equal(t, uploadResp{VersionID: first.VersionID, Version: 1}, again)
	require.Len(t, a.file(fid, "a.txt").Versions, 1)
}

func TestUploadEmptyFileAndUppercaseChecksum(t *testing.T) {
	_, a, fid := setupFolder(t)
	require.True(t, a.put(fid, "empty", "").Created)
	a.requireContent(fid, "empty", "")
	upper := map[string]string{"X-Checksum-SHA256": strings.ToUpper(shaOf([]byte("abc")))}
	requireStatus(t, a.upload(fid, "u.txt", []byte("abc"), upper), http.StatusOK)
	require.Equal(t, shaOf([]byte("abc")), a.file(fid, "u.txt").File.Current.SHA256)
}

func TestRefusedUploadsKeepOldContent(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "old content")
	before := e.snapshot(a.uid)
	body := []byte("new content")
	const mismatch = "checksum or size mismatch"

	cases := []struct {
		name string
		hdr  map[string]string
		kv   []string
		msg  string
	}{
		{name: "wrong sha", hdr: map[string]string{"X-Checksum-SHA256": shaOf([]byte("other"))}, msg: mismatch},
		{name: "sha of the old content", hdr: map[string]string{"X-Checksum-SHA256": shaOf([]byte("old content"))}, msg: mismatch},
		{name: "short body", hdr: map[string]string{"X-File-Size": strconv.Itoa(len(body) + 5)}, msg: mismatch},
		{name: "no sha", hdr: map[string]string{"X-Checksum-SHA256": "-"}},
		{name: "invalid sha", hdr: map[string]string{"X-Checksum-SHA256": "zz"}},
		{name: "sha not hex", hdr: map[string]string{"X-Checksum-SHA256": strings.Repeat("g", 64)}},
		{name: "no size", hdr: map[string]string{"X-File-Size": "-"}},
		{name: "negative size", hdr: map[string]string{"X-File-Size": "-1"}},
		{name: "size not a number", hdr: map[string]string{"X-File-Size": "x"}},
		{name: "size overflow", hdr: map[string]string{"X-File-Size": "99999999999999999999"}},
		{name: "mtime", hdr: map[string]string{"X-Mtime-Ms": "x"}},
		{name: "restored zero", hdr: map[string]string{"X-Restored-From-Version-Id": "0"}},
		{name: "restored text", hdr: map[string]string{"X-Restored-From-Version-Id": "x"}},
		{name: "scan zero", kv: []string{"scan_id", "0"}},
		{name: "scan negative", kv: []string{"scan_id", "-1"}},
		{name: "scan text", kv: []string{"scan_id", "x"}},
	}
	for _, tc := range cases {
		r := a.upload(fid, "a.txt", body, tc.hdr, tc.kv...)
		require.Equal(t, http.StatusBadRequest, r.code, "%s: %.200s", tc.name, r.body)
		if tc.msg != "" {
			require.JSONEq(t, `{"error":"`+tc.msg+`"}`, string(r.body), tc.name)
		}
	}
	e.requireTmpEmpty()
	require.Equal(t, before, e.snapshot(a.uid))
	a.requireContent(fid, "a.txt", "old content")
}

// A connection that ends before the declared length is a client error.
func TestTruncatedUploadIsAMismatch(t *testing.T) {
	e, a, fid := setupFolder(t)
	conn, err := net.Dial("tcp", e.srv.Listener.Addr().String())
	require.NoError(t, err)
	defer conn.Close()
	require.NoError(t, conn.SetDeadline(time.Now().Add(20*time.Second)))
	full := []byte(strings.Repeat("z", 100))
	_, err = fmt.Fprintf(conn, "PUT %s HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer %s\r\nX-Checksum-SHA256: %s\r\nX-File-Size: 100\r\nContent-Length: 100\r\n\r\n%s",
		fp(fid, "/file/content", "path", "cut.txt"), a.token, shaOf(full), full[:10])
	require.NoError(t, err)
	require.NoError(t, conn.(*net.TCPConn).CloseWrite())
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	require.NoError(t, err)
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	requireError(t, &result{code: resp.StatusCode, header: resp.Header, body: b}, http.StatusBadRequest, "checksum or size mismatch")
	e.requireTmpEmpty()
	require.Zero(t, e.count("SELECT COUNT(*) FROM files"))
}

func TestChunkedUpload(t *testing.T) {
	_, a, fid := setupFolder(t)
	content := []byte("sent without a length")
	pr, pw := io.Pipe()
	go func() {
		_, _ = pw.Write(content[:5])
		_, _ = pw.Write(content[5:])
		_ = pw.Close()
	}()
	r, err := a.e.newRequest("PUT", fp(fid, "/file/content", "path", "c.txt"), pr, a.headers(uploadHeaders(content)))
	require.NoError(t, err)
	r.ContentLength = -1
	res, err := a.e.roundTrip(r)
	require.NoError(t, err)
	require.True(t, decode[uploadResp](t, res, http.StatusOK).Created)
	a.requireContent(fid, "c.txt", string(content))
}

func TestBodyLongerThanDeclaredSize(t *testing.T) {
	e, a, fid := setupFolder(t)
	declared := []byte("12345")
	r := a.upload(fid, "a.txt", []byte("1234567890"), uploadHeaders(declared))
	requireStatus(t, r, http.StatusRequestEntityTooLarge)
	e.requireTmpEmpty()
	require.Zero(t, e.count("SELECT COUNT(*) FROM versions"))
	require.Empty(t, e.blobFiles(0))
}

func TestMaxUploadBytes(t *testing.T) {
	e, a, fid := setupFolder(t, func(c *config.Config) { c.MaxUploadBytes = 8 })
	requireError(t, a.upload(fid, "big", []byte("123456789"), nil), http.StatusRequestEntityTooLarge, "file is too large")
	require.Zero(t, e.count("SELECT COUNT(*) FROM versions"))
	e.requireTmpEmpty()
	require.True(t, a.put(fid, "fits", "12345678").Created, "the maximum itself is allowed")
}

func TestStorageFull(t *testing.T) {
	e, a, fid := setupFolder(t, func(c *config.Config) { c.MinFreeBytes = math.MaxInt64 })
	requireError(t, a.upload(fid, "a.txt", []byte("x"), nil), http.StatusInsufficientStorage, fullText)
	require.Zero(t, e.count("SELECT COUNT(*) FROM versions"))
	require.Empty(t, e.blobFiles(0))
	e.requireTmpEmpty()
}

func TestStartScanRefusedWhenLowOnSpace(t *testing.T) {
	e, a, fid := setupFolder(t, func(c *config.Config) { c.MinFreeBytes = math.MaxInt64 })
	before := e.count("SELECT COUNT(*) FROM scans")
	requireError(t, a.call("POST", fp(fid, "/scans"), nil), http.StatusInsufficientStorage, fullText)
	require.Equal(t, before, e.count("SELECT COUNT(*) FROM scans"), "no scan is started")
}

type unreadBody struct{ read bool }

func (b *unreadBody) Read([]byte) (int, error) { b.read = true; return 0, io.EOF }

// At most four uploads receive a body at the same time.
func TestUploadSlots(t *testing.T) {
	e, a, fid := setupFolder(t)
	require.Equal(t, 4, cap(e.s.uploadSem))
	for range 3 {
		e.s.uploadSem <- struct{}{}
	}
	require.True(t, a.put(fid, "a.txt", "fourth").Created)
	require.Eventually(t, func() bool { return len(e.s.uploadSem) == 3 }, 5*time.Second, 10*time.Millisecond, "the slot is released")
	e.s.uploadSem <- struct{}{}

	waitCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	body := &unreadBody{}
	r := httptest.NewRequest("PUT", fp(fid, "/file/content", "path", "b.txt"), body).WithContext(waitCtx)
	for k, v := range a.headers(uploadHeaders([]byte("fifth"))) {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	e.s.Routes().ServeHTTP(w, r)
	requireError(t, &result{code: w.Code, header: w.Header(), body: w.Body.Bytes()}, http.StatusServiceUnavailable, "server is busy")
	require.False(t, body.read, "no body is read without a slot")
	require.Len(t, e.s.uploadSem, 4, "a request that got no slot releases none")
	for range 4 {
		<-e.s.uploadSem
	}
}

// ---- Scan IDs on upload ----

func (e *env) lastSeen(fid int64, path string) int64 {
	e.t.Helper()
	return int64(e.count("SELECT COALESCE(last_seen_scan_id, 0) FROM files WHERE folder_id=? AND path=? AND trash_id IS NULL", fid, path))
}

func TestUploadWithScanID(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "one")
	scan := a.startScan(fid)
	requireStatus(t, a.upload(fid, "a.txt", []byte("two"), nil, "scan_id", itoa(scan)), http.StatusOK)
	require.Equal(t, scan, e.lastSeen(fid, "a.txt"))
	require.Zero(t, a.finish(fid, scan, true))
	require.Nil(t, a.file(fid, "a.txt").File.MissingSince)

	// A finished or unknown scan does not block the upload, and is not stored.
	a.put(fid, "b.txt", "b")
	for i, id := range []int64{scan, scan + 9999, math.MaxInt64} {
		for _, target := range []string{"a.txt", "b.txt"} {
			was := e.lastSeen(fid, target)
			r := a.upload(fid, target, []byte(fmt.Sprintf("next %s %d", target, i)), nil, "scan_id", itoa(id))
			require.True(t, decode[uploadResp](t, r, http.StatusOK).Created)
			require.Equal(t, was, e.lastSeen(fid, target), "scan_id %d", id)
		}
	}
}

// ---- Memory and locking ----

// patternReader gives size bytes that depend on their position. Read does not allocate.
type patternReader struct{ pos, size int64 }

func (p *patternReader) Read(b []byte) (int, error) {
	if p.pos >= p.size {
		return 0, io.EOF
	}
	n := int(min(int64(len(b)), p.size-p.pos))
	for i := range n {
		x := p.pos + int64(i)
		b[i] = byte(x ^ x>>8 ^ x>>16 ^ x>>24)
	}
	p.pos += int64(n)
	return n, nil
}

func patternSHA(t *testing.T, size int64) string {
	t.Helper()
	h := sha256.New()
	_, err := io.Copy(h, &patternReader{size: size})
	require.NoError(t, err)
	return hex.EncodeToString(h.Sum(nil))
}

// patternUpload streams a generated file. It has no assertions, so a goroutine can use it.
func (a *actor) patternUpload(fid int64, path, sha string, size int64) (*result, error) {
	r, err := a.e.newRequest("PUT", fp(fid, "/file/content", "path", path), &patternReader{size: size},
		a.headers(map[string]string{"X-Checksum-SHA256": sha, "X-File-Size": itoa(size)}))
	if err != nil {
		return nil, err
	}
	r.ContentLength = size
	return a.e.roundTrip(r)
}

func totalAlloc() uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.TotalAlloc
}

func TestLargeFilesStayOutOfMemory(t *testing.T) {
	_, a, fid := setupFolder(t)
	const size, limit = int64(96 << 20), uint64(16 << 20)
	sha := patternSHA(t, size)

	start := totalAlloc()
	res, err := a.patternUpload(fid, "big.bin", sha, size)
	used := totalAlloc() - start
	require.NoError(t, err)
	require.True(t, decode[uploadResp](t, res, http.StatusOK).Created)
	require.Less(t, used, limit, "upload allocated %d bytes", used)

	r, err := a.e.newRequest("GET", fp(fid, "/file/content", "path", "big.bin"), nil, a.headers(nil))
	require.NoError(t, err)
	h := sha256.New()
	start = totalAlloc()
	resp, err := a.e.http.Do(r)
	require.NoError(t, err)
	defer resp.Body.Close()
	n, err := io.Copy(h, resp.Body)
	used = totalAlloc() - start
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, size, n)
	require.Equal(t, sha, hex.EncodeToString(h.Sum(nil)))
	require.Less(t, used, limit, "download allocated %d bytes", used)
}

// The server hashes a stored blob without the blob lock, so other requests keep moving.
func TestHashingDoesNotHoldTheBlobLock(t *testing.T) {
	_, a, fid := setupFolder(t)
	other := a.mkFolder("other")
	const size = int64(64 << 20)
	sha := patternSHA(t, size)
	res, err := a.patternUpload(fid, "big.bin", sha, size)
	require.NoError(t, err)
	requireStatus(t, res, http.StatusOK)
	scan := a.startScan(other)

	orig := blobstore.HashFile
	entered, release := make(chan struct{}, 1), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	blobstore.HashFile = func(path string) (string, int64, error) {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		return orig(path)
	}
	t.Cleanup(func() { unblock(); blobstore.HashFile = orig })

	type answer struct {
		r   *result
		err error
	}
	first := make(chan answer, 1)
	go func() {
		r, err := a.patternUpload(fid, "big.bin", sha, size)
		first <- answer{r, err}
	}()
	select {
	case <-entered:
	case got := <-first:
		require.FailNow(t, "the upload finished without a hash of the stored blob", "%+v", got)
	case <-time.After(60 * time.Second):
		require.FailNow(t, "the upload did not reach the hash")
	}

	entries := make(chan answer, 1)
	body := `{"entries":[{"path":"n.txt","sha256":"` + shaOf([]byte("n")) + `","size":1,"mtime_ms":1}]}`
	req, err := a.e.newRequest("POST", fp(other, "/scans/"+itoa(scan)+"/entries"), strings.NewReader(body), a.headers(nil))
	require.NoError(t, err)
	go func() {
		r, err := a.e.roundTrip(req)
		entries <- answer{r, err}
	}()
	select {
	case got := <-entries:
		require.NoError(t, got.err)
		requireStatus(t, got.r, http.StatusOK)
	case <-time.After(10 * time.Second):
		require.FailNow(t, "scan entries waited for the hash")
	}

	unblock()
	got := <-first
	require.NoError(t, got.err)
	require.False(t, decode[uploadResp](t, got.r, http.StatusOK).Created)
}

// requireWaitsForBlobLock sends a request while the test holds blobMu.
func requireWaitsForBlobLock(t *testing.T, s *Server, run func()) {
	t.Helper()
	s.blobMu.Lock()
	var once sync.Once
	unlock := func() { once.Do(s.blobMu.Unlock) }
	defer unlock()
	done := make(chan struct{})
	go func() { defer close(done); run() }()
	select {
	case <-done:
		require.FailNow(t, "finished while the blob lock was held")
	case <-time.After(500 * time.Millisecond):
	}
	unlock()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		require.FailNow(t, "did not finish after the blob lock was released")
	}
}

// Commit, linking and GC are ordered by one lock, so GC cannot remove a blob in use.
func TestBlobLockOrdersCommitLinkAndGC(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "seed.txt", "seed")
	scan := a.startScan(fid)

	t.Run("upload commit", func(t *testing.T) {
		content := []byte("waits")
		req, err := e.newRequest("PUT", fp(fid, "/file/content", "path", "w.txt"), bytes.NewReader(content), a.headers(uploadHeaders(content)))
		require.NoError(t, err)
		var res *result
		var resErr error
		requireWaitsForBlobLock(t, e.s, func() { res, resErr = e.roundTrip(req) })
		require.NoError(t, resErr)
		requireStatus(t, res, http.StatusOK)
	})
	t.Run("scan entries", func(t *testing.T) {
		body := `{"entries":[{"path":"l.txt","sha256":"` + shaOf([]byte("seed")) + `","size":4,"mtime_ms":1}]}`
		req, err := e.newRequest("POST", fp(fid, "/scans/"+itoa(scan)+"/entries"), strings.NewReader(body), a.headers(nil))
		require.NoError(t, err)
		var res *result
		var resErr error
		requireWaitsForBlobLock(t, e.s, func() { res, resErr = e.roundTrip(req) })
		require.NoError(t, resErr)
		requireStatus(t, res, http.StatusOK)
	})
	t.Run("gc", func(t *testing.T) {
		requireWaitsForBlobLock(t, e.s, func() { e.s.GCBlobs(ctx, a.uid) })
	})
}

// ---- Bin or purge while an upload is in progress ----

func TestBinOrPurgeDuringUpload(t *testing.T) {
	type action func(a *actor, fid int64)
	deleteFolder := func(a *actor, fid int64) { a.trashFolder(fid, "docs") }
	deleteAccount := func(a *actor, _ int64) { a.trashed(a.sendDeleteAccountData(), "all") }
	thenPurge := func(first action) action {
		return func(a *actor, fid int64) {
			first(a, fid)
			items := a.bin().Items
			require.Len(a.e.t, items, 1)
			requireStatus(a.e.t, a.sendPurge(items[0].ID), http.StatusNoContent)
		}
	}
	for _, tc := range []struct {
		name   string
		act    action
		status int
		msg    string
	}{
		{"folder binned", deleteFolder, http.StatusGone, inBin},
		{"account data binned", deleteAccount, http.StatusGone, inBin},
		{"folder purged", thenPurge(deleteFolder), http.StatusNotFound, notFound},
		{"account data purged", thenPurge(deleteAccount), http.StatusNotFound, notFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e, a, fid := setupFolder(t)
			a.put(fid, "old.txt", "old")
			content := []byte(strings.Repeat("new upload content ", 200_000))
			sha := shaOf(content)

			pr, pw := io.Pipe()
			t.Cleanup(func() { _ = pw.Close() })
			req, err := e.newRequest("PUT", fp(fid, "/file/content", "path", "new.bin"), pr, a.headers(uploadHeaders(content)))
			require.NoError(t, err)
			req.ContentLength = -1
			type answer struct {
				r   *result
				err error
			}
			done := make(chan answer, 1)
			go func() {
				r, err := e.roundTrip(req)
				// Unblocks the writer if the server answers before it reads the whole body.
				_ = pr.Close()
				done <- answer{r, err}
			}()
			half := len(content) / 2
			sent := make(chan error, 1)
			go func() {
				_, err := pw.Write(content[:half])
				sent <- err
			}()
			select {
			case err := <-sent:
				require.NoError(t, err)
			case got := <-done:
				require.FailNow(t, "the upload ended early", "%+v", got)
			case <-time.After(10 * time.Second):
				require.FailNow(t, "the body was not read")
			}
			require.Eventually(t, func() bool {
				m, err := filepath.Glob(filepath.Join(e.dir, "tmp", "*"))
				return err == nil && len(m) > 0
			}, 10*time.Second, 10*time.Millisecond, "no file in tmp")

			tc.act(a, fid)
			before := e.tableCounts()
			_, err = pw.Write(content[half:])
			require.NoError(t, err)
			require.NoError(t, pw.Close())

			got := <-done
			require.NoError(t, got.err)
			requireError(t, got.r, tc.status, tc.msg)
			require.Equal(t, before, e.tableCounts())
			require.Zero(t, e.count("SELECT COUNT(*) FROM files WHERE path='new.bin'"))
			require.Zero(t, e.count("SELECT COUNT(*) FROM versions WHERE sha256=?", sha))
			require.Zero(t, e.count("SELECT COUNT(*) FROM blobs WHERE sha256=?", sha))
			_, err = os.Stat(e.bs.Path(a.uid, sha))
			require.ErrorIs(t, err, os.ErrNotExist)
			e.requireTmpEmpty()
		})
	}
}

// ---- Damaged blobs ----

func TestRemovedBlobIsUploadedAgain(t *testing.T) {
	e, a, fid := setupFolder(t)
	v := a.put(fid, "a.txt", "precious").VersionID
	e.removeBlobFile(a.uid, "precious")
	scan := a.startScan(fid)
	require.Equal(t, "upload", a.entries(fid, scan, scanEntry("a.txt", "precious"))[0].Status)
	require.Equal(t, uploadResp{VersionID: v, Version: 1}, a.put(fid, "a.txt", "precious"))
	a.requireContent(fid, "a.txt", "precious")
}

func TestDamagedBlobIsReplaced(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "precious")
	require.NoError(t, os.WriteFile(e.bs.Path(a.uid, shaOf([]byte("precious"))), []byte("PRECIOUS"), 0o600))
	logs := captureLog(t)
	require.False(t, a.put(fid, "a.txt", "precious").Created)
	a.requireContent(fid, "a.txt", "precious")
	require.Contains(t, logs.String(), "warn: replaced damaged blob")
}

// ---- Scans ----

func TestCompleteScanLabelsMissingFiles(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "a")
	a.put(fid, "b.txt", "bee")

	partial := a.startScan(fid)
	require.Equal(t, []scanResultJSON{{Path: "a.txt", Status: "unchanged"}}, a.entries(fid, partial, scanEntry("a.txt", "a")))
	require.Zero(t, a.finish(fid, partial, false))
	require.Nil(t, a.file(fid, "b.txt").File.MissingSince)

	full := a.startScan(fid)
	a.entries(fid, full, scanEntry("a.txt", "a"))
	require.Equal(t, int64(1), a.finish(fid, full, true))
	require.NotNil(t, a.file(fid, "b.txt").File.MissingSince)
	require.Nil(t, a.file(fid, "a.txt").File.MissingSince)
	a.requireContent(fid, "b.txt", "bee")

	requireError(t, a.sendFinish(fid, full, true), http.StatusConflict, "scan is closed")
	requireError(t, a.sendEntries(fid, full, scanEntry("a.txt", "a")), http.StatusConflict, "scan is closed")
}

func TestRenameIsLinked(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "old name.txt", "moved content")
	blobs := e.blobFiles(0)
	scan := a.startScan(fid)
	entry := scanEntry("new name.txt", "moved content")
	entry.SHA256 = strings.ToUpper(entry.SHA256)
	require.Equal(t, []scanResultJSON{{Path: "new name.txt", Status: "linked"}}, a.entries(fid, scan, entry))
	require.Equal(t, blobs, e.blobFiles(0))
	a.requireContent(fid, "new name.txt", "moved content")
	a.requireContent(fid, "old name.txt", "moved content")
	require.Equal(t, "PC", a.file(fid, "new name.txt").File.Current.DeviceName)

	res := a.entries(fid, scan, scanEntry("fresh.txt", "unknown content"))
	require.Equal(t, []scanResultJSON{{Path: "fresh.txt", Status: "upload"}}, res)
}

func TestScanEntryLimitsAndBadEntries(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "seed.txt", "seed")
	scan := a.startScan(fid)
	many := func(n int) []scanEntryJSON {
		out := make([]scanEntryJSON, n)
		for i := range out {
			out[i] = scanEntry(fmt.Sprintf("n/%d", i), "not stored")
		}
		return out
	}
	requireStatus(t, a.sendEntries(fid, scan), http.StatusBadRequest)
	requireStatus(t, a.call("POST", fp(fid, "/scans/"+itoa(scan)+"/entries"), map[string]any{}), http.StatusBadRequest)
	requireStatus(t, a.sendEntries(fid, scan, many(1001)...), http.StatusBadRequest)
	require.Len(t, a.entries(fid, scan, many(1000)...), 1000)

	zero := int64(0)
	good := scanEntry("linked.txt", "seed") // would add a version
	for name, change := range map[string]func(*scanEntryJSON){
		"bad path":      func(s *scanEntryJSON) { s.Path = "../x" },
		"short sha":     func(s *scanEntryJSON) { s.SHA256 = "abc" },
		"sha not hex":   func(s *scanEntryJSON) { s.SHA256 = strings.Repeat("g", 64) },
		"negative size": func(s *scanEntryJSON) { s.Size = -1 },
		"restored zero": func(s *scanEntryJSON) { s.RestoredFromVersionID = &zero },
	} {
		bad := scanEntry("bad.txt", "seed")
		change(&bad)
		r := a.sendEntries(fid, scan, good, bad)
		require.Equal(t, http.StatusBadRequest, r.code, "%s: %.200s", name, r.body)
		require.Equal(t, 1, e.count("SELECT COUNT(*) FROM files"), "%s: nothing is applied", name)
	}
	requireError(t, a.sendEntries(fid, scan+999, good), http.StatusConflict, "scan is closed")
	require.Equal(t, "linked", a.entries(fid, scan, good)[0].Status)
}

func TestScansAndUploadsNeverRemoveRows(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "a1")
	a.put(fid, "b.txt", "b1")
	a.put(fid, "binned.txt", "c1")
	a.trashFile(fid, "binned.txt")
	counts := e.tableCounts()
	step := func(f func()) {
		t.Helper()
		f()
		counts = e.requireNoRowsLost(counts)
		require.Equal(t, 1, counts["trash"], "only a user delete adds a bin entry")
	}
	var scan int64
	step(func() { scan = a.startScan(fid) })
	step(func() { a.entries(fid, scan, scanEntry("moved.txt", "a1"), scanEntry("b.txt", "b2")) })
	step(func() {
		requireStatus(t, a.upload(fid, "b.txt", []byte("b2"), nil, "scan_id", itoa(scan)), http.StatusOK)
	})
	step(func() { a.finish(fid, scan, true) })
	step(func() { scan = a.startScan(fid) })
	step(func() { a.finish(fid, scan, true) }) // every file is missing
	step(func() { a.put(fid, "a.txt", "a2") })
	step(func() { a.put(fid, "a.txt", "a1") })
}

// ---- Exclusion refusal on the byte-serving routes ----

// setExclusions writes rules straight to the database, so a download test does not depend on the
// exclusions API.
func setExclusions(t *testing.T, e *env, fid int64, patterns ...string) {
	t.Helper()
	_, err := e.db.Exec("DELETE FROM source_exclusions WHERE folder_id=?", fid)
	require.NoError(t, err)
	for i, p := range patterns {
		_, err := e.db.Exec("INSERT INTO source_exclusions(folder_id, position, pattern) VALUES(?,?,?)", fid, i, p)
		require.NoError(t, err)
	}
}

func TestExcludedContentIsRefused(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "one")
	version := a.put(fid, "a.txt", "two").VersionID
	a.put(fid, "b.txt", "bee")
	a.put(fid, "p.jpg", jpegBytes)
	a.put(fid, "cache/x", jpegBytes)
	setExclusions(t, e, fid, "a.txt", "p.jpg", "cache/")

	requireError(t, a.content(fid, "a.txt", 0), http.StatusForbidden, "excluded")
	requireError(t, a.content(fid, "a.txt", version), http.StatusForbidden, "excluded")
	head := a.do("HEAD", fp(fid, "/file/content", "path", "a.txt"), nil, nil)
	require.Equal(t, http.StatusForbidden, head.code)
	require.Empty(t, head.body)
	requireError(t, a.preview(fid, "p.jpg", 0), http.StatusForbidden, "excluded")
	requireError(t, a.content(fid, "cache/x", 0), http.StatusForbidden, "excluded")

	a.requireContent(fid, "b.txt", "bee")
}

func TestExclusionNegationAndFolderScope(t *testing.T) {
	e, a, fid := setupFolder(t)
	other := a.mkFolder("other")
	a.put(fid, "a.txt", "one")
	a.put(fid, "b.txt", "bee")

	setExclusions(t, e, fid, "*.txt", "!a.txt")
	a.requireContent(fid, "a.txt", "one")
	requireError(t, a.content(fid, "b.txt", 0), http.StatusForbidden, "excluded")

	// Another folder's rules do not apply here.
	setExclusions(t, e, fid)
	setExclusions(t, e, other, "a.txt")
	a.requireContent(fid, "a.txt", "one")
}

func TestExclusionCaseHeader(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", jpegBytes)
	setExclusions(t, e, fid, "A.TXT")

	contentURL := fp(fid, "/file/content", "path", "a.txt")
	previewURL := fp(fid, "/file/preview", "path", "a.txt")
	for _, tc := range []struct {
		name string
		hdr  map[string]string
		code int
	}{
		{"sensitive client keeps it restorable", map[string]string{"X-Exclusion-Case": "sensitive"}, http.StatusOK},
		{"insensitive client refuses it", map[string]string{"X-Exclusion-Case": "insensitive"}, http.StatusForbidden},
		{"web sends nothing, so insensitive", nil, http.StatusForbidden},
		{"unknown value falls back to insensitive", map[string]string{"X-Exclusion-Case": "bogus"}, http.StatusForbidden},
	} {
		r := a.do("GET", contentURL, nil, tc.hdr)
		require.Equal(t, tc.code, r.code, "%s: %.200s", tc.name, r.body)
	}
	requireStatus(t, a.do("GET", previewURL, nil, map[string]string{"X-Exclusion-Case": "sensitive"}), http.StatusOK)
	requireError(t, a.do("GET", previewURL, nil, nil), http.StatusForbidden, "excluded")
}
