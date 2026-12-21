package api

// Shared helpers. Tests in this package must not use t.Parallel(): some change package vars
// and the log output.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/config"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const (
	testOrigin = "https://cb.test"
	testIssuer = "https://am.test"
	notFound   = "not found"
	inBin      = "folder_in_bin"
	fullText   = "server storage is full; empty the bin on the web page to free space"
)

var ctx = context.Background()

var testKey = sync.OnceValue(func() *rsa.PrivateKey {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return k
})

func signJWT(claims jwt.MapClaims) string {
	s, err := jwt.NewWithClaims(jwt.SigningMethodRS256, claims).SignedString(testKey())
	if err != nil {
		panic(err)
	}
	return s
}

// fakeAM answers every token request for the admin user "alice".
func fakeAM(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/token" || r.Method != http.MethodPost {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		access := signJWT(jwt.MapClaims{
			"iss": testIssuer, "aud": auth.Audience, "exp": time.Now().Add(time.Hour).Unix(),
			"sub": "alice", "uid": 7, "admin": true,
		})
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": access, "refresh_token": "rt-next", "expires_in": 3600, "token_type": "bearer",
		})
	}))
	t.Cleanup(srv.Close)
	return srv
}

type env struct {
	t    *testing.T
	dir  string
	cfg  *config.Config
	st   *store.Store
	bs   *blobstore.Store
	oa   *auth.OAuth
	s    *Server
	srv  *httptest.Server
	db   *sql.DB // second handle, for row checks
	http *http.Client
}

func newEnv(t *testing.T, opts ...func(*config.Config)) *env {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "db.sqlite")
	st, err := store.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	bs, err := blobstore.New(dir)
	require.NoError(t, err)
	am := fakeAM(t)

	cfg := &config.Config{
		Addr: "127.0.0.1:0", DataDir: dir, PublicOrigin: testOrigin,
		AccountManagerURL: testIssuer, AccountManagerInternalURL: am.URL, JWTIssuer: testIssuer,
		OAuthClientID: "cloud-backup", OAuthClientSecret: "web-secret",
		OAuthDeviceClientID: "cloud-backup-device", OAuthDeviceClientSecret: "device-secret",
		CookieSecure: true, MinFreeBytes: 0, MaxUploadBytes: 1 << 30,
	}
	for _, f := range opts {
		f(cfg)
	}
	oa := auth.New(auth.Config{
		PublicOrigin: cfg.PublicOrigin, AuthorizeURL: testIssuer + "/authorize", TokenURL: am.URL + "/token",
		Issuer: testIssuer, ClientID: cfg.OAuthClientID, ClientSecret: cfg.OAuthClientSecret,
		DeviceClientID: cfg.OAuthDeviceClientID, DeviceClientSecret: cfg.OAuthDeviceClientSecret,
		CookieSecure: cfg.CookieSecure,
	}, st, auth.StaticKey{Key: &testKey().PublicKey})
	require.NoError(t, oa.Prepare(ctx))

	s := New(cfg, st, bs, oa)
	srv := httptest.NewServer(s.Routes())
	t.Cleanup(srv.Close)

	db, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)")
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })

	client := &http.Client{
		Timeout:       2 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	t.Cleanup(client.CloseIdleConnections)
	return &env{t: t, dir: dir, cfg: cfg, st: st, bs: bs, oa: oa, s: s, srv: srv, db: db, http: client}
}

// ---- Requests ----

type result struct {
	code   int
	header http.Header
	body   []byte
}

func (e *env) newRequest(method, target string, body io.Reader, hdr map[string]string) (*http.Request, error) {
	r, err := http.NewRequest(method, e.srv.URL+target, body)
	if err != nil {
		return nil, err
	}
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	return r, nil
}

// roundTrip has no assertions, so a goroutine can use it.
func (e *env) roundTrip(r *http.Request) (*result, error) {
	resp, err := e.http.Do(r)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	return &result{code: resp.StatusCode, header: resp.Header, body: b}, nil
}

func (e *env) do(method, target string, body io.Reader, hdr map[string]string) *result {
	e.t.Helper()
	r, err := e.newRequest(method, target, body, hdr)
	require.NoError(e.t, err)
	res, err := e.roundTrip(r)
	require.NoError(e.t, err, "%s %s", method, target)
	return res
}

type actor struct {
	e        *env
	uid, sid int64
	token    string
}

// session creates a checked or unchecked session of the given kind.
func (e *env) session(subject string, amUID int64, kind, device string, checked bool) *actor {
	e.t.Helper()
	now := time.Now().UnixMilli()
	u, err := e.st.UpsertUser(ctx, subject, amUID, now)
	require.NoError(e.t, err)
	raw, hash, err := auth.NewToken()
	require.NoError(e.t, err)
	s, err := e.st.CreateSession(ctx, u.ID, kind, device, hash, "rt", now, now, now+auth.DeviceSessionTTL.Milliseconds())
	require.NoError(e.t, err)
	if checked {
		require.NoError(e.t, e.oa.MarkChecked(ctx, s.ID))
	}
	return &actor{e: e, uid: u.ID, sid: s.ID, token: raw}
}

// bearer gives a checked device session with the device name "PC".
func (e *env) bearer(subject string, amUID int64) *actor {
	e.t.Helper()
	return e.session(subject, amUID, auth.KindDevice, "PC", true)
}

func (a *actor) headers(extra map[string]string) map[string]string {
	h := map[string]string{"Authorization": "Bearer " + a.token}
	for k, v := range extra {
		h[k] = v
	}
	return h
}

func (a *actor) do(method, target string, body io.Reader, hdr map[string]string) *result {
	a.e.t.Helper()
	return a.e.do(method, target, body, a.headers(hdr))
}

// call sends v as JSON. A nil v sends no body.
func (a *actor) call(method, target string, v any) *result {
	a.e.t.Helper()
	if v == nil {
		return a.do(method, target, nil, nil)
	}
	b, err := json.Marshal(v)
	require.NoError(a.e.t, err)
	return a.do(method, target, bytes.NewReader(b), map[string]string{"Content-Type": "application/json"})
}

func (a *actor) get(target string) *result {
	a.e.t.Helper()
	return a.do(http.MethodGet, target, nil, nil)
}

func requireStatus(t *testing.T, r *result, status int) {
	t.Helper()
	require.Equal(t, status, r.code, "body: %.300s", r.body)
}

func requireError(t *testing.T, r *result, status int, msg string) {
	t.Helper()
	requireStatus(t, r, status)
	want, err := json.Marshal(map[string]string{"error": msg})
	require.NoError(t, err)
	require.JSONEq(t, string(want), string(r.body))
	require.Contains(t, r.header.Get("Content-Type"), "application/json")
}

// decode checks the status and the JSON headers, then decodes the body.
func decode[T any](t *testing.T, r *result, status int) T {
	t.Helper()
	requireStatus(t, r, status)
	require.Equal(t, "application/json", r.header.Get("Content-Type"))
	require.Equal(t, "no-store", r.header.Get("Cache-Control"))
	var v T
	require.NoError(t, json.Unmarshal(r.body, &v), "body: %.300s", r.body)
	return v
}

// rawField returns one top-level field as it is encoded.
func rawField(t *testing.T, r *result, name string) string {
	t.Helper()
	m := decode[map[string]json.RawMessage](t, r, http.StatusOK)
	require.Contains(t, m, name)
	return string(m[name])
}

// ---- API calls ----

const apiBase = "/backup/api"

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

// fp gives the URL of a folder route. kv holds query keys and values in pairs.
func fp(folderID int64, suffix string, kv ...string) string {
	return withQuery(apiBase+"/folders/"+itoa(folderID)+suffix, kv...)
}

func withQuery(target string, kv ...string) string {
	q := url.Values{}
	for i := 0; i+1 < len(kv); i += 2 {
		q.Set(kv[i], kv[i+1])
	}
	if len(q) == 0 {
		return target
	}
	return target + "?" + q.Encode()
}

func (a *actor) mkFolder(name string) int64 {
	a.e.t.Helper()
	f := decode[folderJSON](a.e.t, a.call("POST", apiBase+"/folders", map[string]string{"name": name}), http.StatusCreated)
	require.Positive(a.e.t, f.ID)
	return f.ID
}

func (a *actor) folders() []folderJSON {
	a.e.t.Helper()
	return decode[struct {
		Folders []folderJSON `json:"folders"`
	}](a.e.t, a.get(apiBase+"/folders"), http.StatusOK).Folders
}

func shaOf(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

func uploadHeaders(content []byte) map[string]string {
	return map[string]string{"X-Checksum-SHA256": shaOf(content), "X-File-Size": strconv.Itoa(len(content))}
}

// upload sends content with correct headers. extra adds or replaces headers; "-" removes one.
func (a *actor) upload(fid int64, path string, content []byte, extra map[string]string, kv ...string) *result {
	a.e.t.Helper()
	hdr := uploadHeaders(content)
	for k, v := range extra {
		if v == "-" {
			delete(hdr, k)
		} else {
			hdr[k] = v
		}
	}
	return a.do("PUT", fp(fid, "/file/content", append([]string{"path", path}, kv...)...), bytes.NewReader(content), hdr)
}

func (a *actor) put(fid int64, path, content string) uploadResp {
	a.e.t.Helper()
	return decode[uploadResp](a.e.t, a.upload(fid, path, []byte(content), nil), http.StatusOK)
}

func (a *actor) content(fid int64, path string, versionID int64) *result {
	a.e.t.Helper()
	kv := []string{"path", path}
	if versionID != 0 {
		kv = append(kv, "version_id", itoa(versionID))
	}
	return a.get(fp(fid, "/file/content", kv...))
}

func (a *actor) requireContent(fid int64, path, want string) {
	a.e.t.Helper()
	r := a.content(fid, path, 0)
	requireStatus(a.e.t, r, http.StatusOK)
	require.Equal(a.e.t, want, string(r.body))
}

type fileResp struct {
	File     fileJSON      `json:"file"`
	Versions []versionJSON `json:"versions"`
}

func (a *actor) file(fid int64, path string) fileResp {
	a.e.t.Helper()
	return decode[fileResp](a.e.t, a.get(fp(fid, "/file", "path", path)), http.StatusOK)
}

func scanEntry(path, content string) scanEntryJSON {
	return scanEntryJSON{Path: path, SHA256: shaOf([]byte(content)), Size: int64(len(content)), MtimeMs: 42}
}

func (a *actor) startScan(fid int64) int64 {
	a.e.t.Helper()
	id := decode[struct {
		ScanID int64 `json:"scan_id"`
	}](a.e.t, a.call("POST", fp(fid, "/scans"), nil), http.StatusCreated).ScanID
	require.Positive(a.e.t, id)
	return id
}

func (a *actor) sendEntries(fid, scanID int64, entries ...scanEntryJSON) *result {
	a.e.t.Helper()
	return a.call("POST", fp(fid, "/scans/"+itoa(scanID)+"/entries"), map[string]any{"entries": entries})
}

func (a *actor) entries(fid, scanID int64, entries ...scanEntryJSON) []scanResultJSON {
	a.e.t.Helper()
	return decode[struct {
		Results []scanResultJSON `json:"results"`
	}](a.e.t, a.sendEntries(fid, scanID, entries...), http.StatusOK).Results
}

func (a *actor) sendFinish(fid, scanID int64, complete bool) *result {
	a.e.t.Helper()
	return a.call("POST", fp(fid, "/scans/"+itoa(scanID)+"/finish"), map[string]any{"complete": complete})
}

// finish returns the number of files that the scan labelled as missing.
func (a *actor) finish(fid, scanID int64, complete bool) int64 {
	a.e.t.Helper()
	m := decode[map[string]int64](a.e.t, a.sendFinish(fid, scanID, complete), http.StatusOK)
	require.Contains(a.e.t, m, "missing")
	return m["missing"]
}

func (a *actor) trashed(r *result, kind string) int64 {
	a.e.t.Helper()
	tr := decode[trashedResp](a.e.t, r, http.StatusOK)
	require.Equal(a.e.t, kind, tr.Kind)
	require.Positive(a.e.t, tr.TrashID)
	return tr.TrashID
}

func (a *actor) trashFile(fid int64, path string) int64 {
	a.e.t.Helper()
	return a.trashed(a.do("DELETE", fp(fid, "/file", "path", path), nil, nil), "file")
}

func (a *actor) sendTrashVersion(fid, versionID int64) *result {
	a.e.t.Helper()
	return a.call("DELETE", fp(fid, "/versions/"+itoa(versionID)), nil)
}

func (a *actor) trashFolder(fid int64, name string) int64 {
	a.e.t.Helper()
	return a.trashed(a.call("DELETE", fp(fid, ""), map[string]string{"confirm_name": name}), "folder")
}

func (a *actor) sendDeleteAccountData() *result {
	a.e.t.Helper()
	return a.call("DELETE", apiBase+"/account/data", map[string]string{"confirm": "DELETE ALL"})
}

func (a *actor) bin() binResp {
	a.e.t.Helper()
	return decode[binResp](a.e.t, a.get(apiBase+"/bin"), http.StatusOK)
}

func (a *actor) sendRestore(id int64) *result {
	a.e.t.Helper()
	return a.call("POST", apiBase+"/bin/"+itoa(id)+"/restore", nil)
}

func (a *actor) restore(id int64) restoreResp {
	a.e.t.Helper()
	return decode[restoreResp](a.e.t, a.sendRestore(id), http.StatusOK)
}

func (a *actor) sendPurge(id int64) *result {
	a.e.t.Helper()
	return a.call("DELETE", apiBase+"/bin/"+itoa(id), nil)
}

func (a *actor) sendEmptyBin() *result {
	a.e.t.Helper()
	return a.call("DELETE", apiBase+"/bin", map[string]string{"confirm": "EMPTY BIN"})
}

// ---- Database and disk checks ----

func (e *env) count(query string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.db.QueryRow(query, args...).Scan(&n), query)
	return n
}

var dataTables = []string{"folders", "files", "versions", "scans", "source_exclusions", "trash", "blobs"}

func (e *env) tableCounts() map[string]int {
	e.t.Helper()
	m := map[string]int{}
	for _, name := range dataTables {
		m[name] = e.count("SELECT COUNT(*) FROM " + name)
	}
	return m
}

func (e *env) requireNoRowsLost(before map[string]int) map[string]int {
	e.t.Helper()
	after := e.tableCounts()
	for name, n := range before {
		require.GreaterOrEqual(e.t, after[name], n, "rows in %s", name)
	}
	return after
}

// blobFiles lists the blob files of one user, or of all users for uid 0.
func (e *env) blobFiles(uid int64) []string {
	e.t.Helper()
	out := []string{}
	require.NoError(e.t, e.bs.Walk(func(u int64, sha string, size int64) error {
		if uid == 0 || u == uid {
			out = append(out, fmt.Sprintf("%d/%s/%d", u, sha, size))
		}
		return nil
	}))
	slices.Sort(out)
	return out
}

func (e *env) hasBlob(uid int64, content string) bool {
	return e.bs.Check(uid, shaOf([]byte(content)), int64(len(content)))
}

func (e *env) tmpEntries() int {
	entries, err := os.ReadDir(filepath.Join(e.dir, "tmp"))
	if err != nil && !os.IsNotExist(err) {
		return -1
	}
	return len(entries)
}

// requireTmpEmpty waits, because the handler can still be returning after the response arrived.
func (e *env) requireTmpEmpty() {
	e.t.Helper()
	require.Eventually(e.t, func() bool { return e.tmpEntries() == 0 }, 5*time.Second, 10*time.Millisecond, "tmp is not empty")
}

func (e *env) removeBlobFile(uid int64, content string) {
	e.t.Helper()
	require.NoError(e.t, os.Remove(e.bs.Path(uid, shaOf([]byte(content)))))
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func captureLog(t *testing.T) *syncBuffer {
	t.Helper()
	buf := &syncBuffer{}
	prev := log.Writer()
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(prev) })
	return buf
}
