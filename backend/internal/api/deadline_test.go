package api

// Request bodies have time limits. An upload has no total limit, only a limit on idle time.

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// heldRequest is a raw connection, so a test can stop in the middle of a body.
type heldRequest struct {
	t    *testing.T
	conn net.Conn
}

// hold sends the headers for a body of length bytes, and then only part. The client deadline
// makes a test fail, and not hang, when the server sets no limit.
func (a *actor) hold(method, target string, hdr map[string]string, length int, part string, deadline time.Duration) *heldRequest {
	t := a.e.t
	t.Helper()
	conn, err := net.Dial("tcp", a.e.srv.Listener.Addr().String())
	require.NoError(t, err)
	// This runs before the server closes, so a handler that still reads can return.
	t.Cleanup(func() { _ = conn.Close() })
	require.NoError(t, conn.SetDeadline(time.Now().Add(deadline)))
	var head strings.Builder
	fmt.Fprintf(&head, "%s %s HTTP/1.1\r\nHost: test\r\n", method, target)
	for k, v := range a.headers(hdr) {
		fmt.Fprintf(&head, "%s: %s\r\n", k, v)
	}
	fmt.Fprintf(&head, "Content-Length: %d\r\n\r\n", length)
	h := &heldRequest{t: t, conn: conn}
	h.write(head.String() + part)
	return h
}

func (h *heldRequest) write(s string) {
	h.t.Helper()
	_, err := io.WriteString(h.conn, s)
	require.NoError(h.t, err)
}

// response reads the answer. closes reports a "Connection: close" header.
func (h *heldRequest) response() (r *result, closes bool) {
	t := h.t
	t.Helper()
	resp, err := http.ReadResponse(bufio.NewReader(h.conn), nil)
	require.NoError(t, err, "no response before the client deadline")
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return &result{code: resp.StatusCode, header: resp.Header, body: b}, resp.Close
}

const heldDeadline = 5 * time.Second

func requireBodyTimeout(t *testing.T, h *heldRequest) {
	t.Helper()
	r, closes := h.response()
	requireError(t, r, http.StatusRequestTimeout, "request body timeout")
	require.True(t, closes, "Connection: close")
}

func TestHeldJSONBodyTimesOut(t *testing.T) {
	for name, tc := range map[string]struct {
		build func(a *actor) change
	}{
		"folder create": {func(*actor) change {
			return change{method: "POST", target: "/backup/api/folders", body: `{"name":"new"}`}
		}},
		"empty bin": {emptyBinChange},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			e.s.jsonTimeout = 300 * time.Millisecond
			a := e.bearer("alice", 7)
			c := tc.build(a)
			before := a.dataState()
			// All but the last byte.
			h := a.hold(c.method, c.target, nil, len(c.body), c.body[:len(c.body)-1], heldDeadline)
			requireBodyTimeout(t, h)
			require.Equal(t, before, a.dataState())
		})
	}
}

// scanBody gives a valid entries body that would add a file linked to the content "seed".
func scanBody(path string) string {
	return `{"entries":[{"path":"` + path + `","sha256":"` + shaOf([]byte("seed")) + `","size":4,"mtime_ms":1}]}`
}

// scanSetup gives a folder with the file seed.txt and an open scan, and the entries URL.
func scanSetup(a *actor) (target string) {
	fid := a.mkFolder("docs")
	a.put(fid, "seed.txt", "seed")
	return fp(fid, "/scans/"+itoa(a.startScan(fid))+"/entries")
}

func TestHeldScanBodyTimesOut(t *testing.T) {
	e := newEnv(t)
	e.s.scanTimeout = 300 * time.Millisecond
	a := e.bearer("alice", 7)
	target := scanSetup(a)
	before := a.dataState()
	body := scanBody("held.txt")
	requireBodyTimeout(t, a.hold("POST", target, nil, len(body), body[:20], heldDeadline))
	require.Equal(t, before, a.dataState(), "nothing is applied")
	require.Eventually(t, func() bool { return len(e.s.scanSem) == 0 }, 5*time.Second, 10*time.Millisecond)
}

func TestScanBodyUsesScanTimeout(t *testing.T) {
	e := newEnv(t)
	e.s.jsonTimeout = 100 * time.Millisecond
	e.s.scanTimeout = 5 * time.Second
	a := e.bearer("alice", 7)
	// The store makes the folder, because the short JSON limit is not under test here.
	f, err := e.st.CreateFolder(ctx, a.uid, "docs", time.Now().UnixMilli())
	require.NoError(t, err)
	fid := f.ID
	a.put(fid, "seed.txt", "seed")
	scan, err := e.st.StartScan(ctx, fid, time.Now().UnixMilli())
	require.NoError(t, err)
	body := scanBody("slow.txt")
	h := a.hold("POST", fp(fid, "/scans/"+itoa(scan)+"/entries"), nil, len(body), body[:20], 10*time.Second)
	time.Sleep(400 * time.Millisecond)
	h.write(body[20:])
	r, _ := h.response()
	requireStatus(t, r, http.StatusOK)
}

// Guard: a body limit ends when the body is read. It does not limit the work that follows.
func TestBodyLimitEndsAfterTheBody(t *testing.T) {
	slowGate := func(e *env) { e.s.beforeGate = func() { time.Sleep(700 * time.Millisecond) } }

	t.Run("folder create", func(t *testing.T) {
		e := newEnv(t)
		e.s.jsonTimeout = 300 * time.Millisecond
		a := e.bearer("alice", 7)
		slowGate(e)
		requireStatus(t, a.call("POST", "/backup/api/folders", map[string]string{"name": "new"}), http.StatusCreated)
	})
	t.Run("scan entries", func(t *testing.T) {
		e := newEnv(t)
		e.s.scanTimeout = 300 * time.Millisecond
		a := e.bearer("alice", 7)
		target := scanSetup(a)
		slowGate(e)
		requireStatus(t, a.do("POST", target, strings.NewReader(scanBody("a.txt")), nil), http.StatusOK)
	})
	t.Run("upload", func(t *testing.T) {
		e := newEnv(t)
		e.s.uploadIdle = 300 * time.Millisecond
		a := e.bearer("alice", 7)
		fid := a.mkFolder("docs")
		slowGate(e)
		requireStatus(t, a.upload(fid, "a.txt", []byte("content"), nil), http.StatusOK)
	})
}

func TestStalledUploadTimesOut(t *testing.T) {
	e := newEnv(t)
	e.s.uploadIdle = 300 * time.Millisecond
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	before := a.dataState()
	content := []byte(strings.Repeat("s", 1000))
	h := a.hold("PUT", fp(fid, "/file/content", "path", "stalled.txt"), uploadHeaders(content),
		len(content), string(content[:100]), heldDeadline)
	requireBodyTimeout(t, h)
	e.requireTmpEmpty()
	require.Equal(t, before, a.dataState())
	require.Eventually(t, func() bool { return len(e.s.uploadSem) == 0 }, 5*time.Second, 10*time.Millisecond)
}

// Guard: the whole transfer takes longer than the idle limit, but no single wait does.
func TestSlowUploadThatKeepsMovingSucceeds(t *testing.T) {
	e := newEnv(t)
	e.s.uploadIdle = time.Second
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	chunk := strings.Repeat("m", 100)
	content := []byte(strings.Repeat(chunk, 6))
	h := a.hold("PUT", fp(fid, "/file/content", "path", "slow.txt"), uploadHeaders(content),
		len(content), "", 20*time.Second)
	for range 6 {
		time.Sleep(300 * time.Millisecond)
		h.write(chunk)
	}
	r, _ := h.response()
	require.True(t, decode[uploadResp](t, r, http.StatusOK).Created)
	a.requireContent(fid, "slow.txt", string(content))
}
