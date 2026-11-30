//go:build unix

package main

// Tests in this package must not use t.Parallel(): they change the umask and the log output.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"io/fs"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/api"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

var ctx = context.Background()

const hourMs = int64(3_600_000)

// keepUmask sets a known umask and restores the old one at the end of the test.
func keepUmask(t *testing.T) {
	t.Helper()
	old := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(old) })
}

func requireMode(t *testing.T, path string, want fs.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	require.NoError(t, err)
	require.Equal(t, want, info.Mode().Perm(), "mode of %s", path)
}

// ---- prepareDataDir ----

func TestPrepareDataDirRestrictsExistingDir(t *testing.T) {
	keepUmask(t)
	dir := filepath.Join(t.TempDir(), "data")
	require.NoError(t, os.Mkdir(dir, 0o755))
	requireMode(t, dir, 0o755)

	require.NoError(t, prepareDataDir(dir))
	requireMode(t, dir, 0o700)

	f, err := os.Create(filepath.Join(dir, "new"))
	require.NoError(t, err)
	require.NoError(t, f.Close())
	requireMode(t, f.Name(), 0o600)
}

func TestPrepareDataDirCreatesNestedDir(t *testing.T) {
	keepUmask(t)
	dir := filepath.Join(t.TempDir(), "a", "b", "data")
	require.NoError(t, prepareDataDir(dir))
	requireMode(t, dir, 0o700)
}

func TestPrepareDataDirReturnsErrors(t *testing.T) {
	keepUmask(t)
	file := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(file, nil, 0o600))
	require.Error(t, prepareDataDir(filepath.Join(file, "data")))
}

// ---- binTick ----

func openStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "db.sqlite"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func newUser(t *testing.T, st *store.Store, name string, amUID int64) int64 {
	t.Helper()
	u, err := st.UpsertUser(ctx, name, amUID, 1)
	require.NoError(t, err)
	return u.ID
}

// binOneFile gives the user one folder with one binned file.
func binOneFile(t *testing.T, st *store.Store, uid int64) {
	t.Helper()
	f, err := st.CreateFolder(ctx, uid, "docs", 1)
	require.NoError(t, err)
	_, err = st.RecordVersion(ctx, store.NewVersion{
		UserID: uid, FolderID: f.ID, Path: "a.txt", SHA256: strings.Repeat("a", 64), Size: 1, Now: 1,
	})
	require.NoError(t, err)
	_, err = st.TrashFile(ctx, uid, f.ID, "a.txt", 2)
	require.NoError(t, err)
}

func aged(t *testing.T, st *store.Store, uid int64) int64 {
	t.Helper()
	items, err := st.ListTrash(ctx, uid)
	require.NoError(t, err)
	require.Len(t, items, 1)
	return items[0].AgedMs
}

func tickOK(t *testing.T, st *store.Store, d time.Duration) []int64 {
	t.Helper()
	users, err := binTick(ctx, st, d)
	require.NoError(t, err)
	return users
}

func TestBinTickAddsElapsedTimeWithACap(t *testing.T) {
	st := openStore(t)
	uid := newUser(t, st, "alice", 1)
	binOneFile(t, st, uid)

	require.Empty(t, tickOK(t, st, time.Hour))
	require.Equal(t, hourMs, aged(t, st, uid))

	require.Empty(t, tickOK(t, st, 10*time.Hour))
	require.Equal(t, 3*hourMs, aged(t, st, uid), "one tick adds at most 2 h")

	require.Empty(t, tickOK(t, st, -5*time.Hour))
	require.Equal(t, 3*hourMs, aged(t, st, uid), "a negative time adds nothing")

	require.Empty(t, tickOK(t, st, 200*24*time.Hour))
	require.Equal(t, 5*hourMs, aged(t, st, uid), "a very long gap cannot purge a new entry")
}

func TestBinTickPurgesAfterRetentionPlusMargin(t *testing.T) {
	require.Equal(t, 2*time.Hour, maxTickCredit)
	st := openStore(t)
	uid := newUser(t, st, "alice", 1)
	binOneFile(t, st, uid)
	require.NoError(t, st.AgeTrash(ctx, api.BinRetention.Milliseconds()))

	require.Empty(t, tickOK(t, st, 0))
	aged(t, st, uid)
	require.Empty(t, tickOK(t, st, 2*time.Hour-time.Millisecond))
	aged(t, st, uid)
	require.Equal(t, []int64{uid}, tickOK(t, st, time.Millisecond))

	items, err := st.ListTrash(ctx, uid)
	require.NoError(t, err)
	require.Empty(t, items)
}

func TestBinTickReturnsAffectedUsersInOrder(t *testing.T) {
	st := openStore(t)
	first := newUser(t, st, "alice", 1)
	second := newUser(t, st, "bob", 2)
	idle := newUser(t, st, "carol", 3)
	// The later user bins first, so entry order differs from user order.
	binOneFile(t, st, second)
	binOneFile(t, st, first)
	require.NoError(t, st.AgeTrash(ctx, (api.BinRetention+maxTickCredit).Milliseconds()))
	binOneFile(t, st, idle)

	require.Equal(t, []int64{first, second}, tickOK(t, st, 0))
	aged(t, st, idle)
}

// ---- run ----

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

func jwksServer(t *testing.T) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	body, err := json.Marshal(map[string]any{"keys": []map[string]any{{
		"kty": "RSA", "use": "sig",
		"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
		"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}}})
	require.NoError(t, err)
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/jwks.json", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(body) })
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv.URL
}

func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := ln.Addr().String()
	require.NoError(t, ln.Close())
	return addr
}

func runVars(t *testing.T, dataDir string) map[string]string {
	t.Helper()
	return map[string]string{
		"LISTEN_ADDR": freeAddr(t), "DATA_DIR": dataDir,
		"PUBLIC_ORIGIN": "http://localhost:8085", "ACCOUNT_MANAGER_URL": jwksServer(t), "JWT_ISSUER": "test-issuer",
		"OAUTH_CLIENT_SECRET": "test-web", "OAUTH_DEVICE_CLIENT_SECRET": "test-device", "COOKIE_SECURE": "false",
	}
}

func getenv(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func httpGet(url string) (int, string, error) {
	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := client.Get(url)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b), err
}

// startRun runs the server until healthz answers. stop cancels it and requires a clean return.
func startRun(t *testing.T, vars map[string]string) (base string, stop func()) {
	t.Helper()
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- run(runCtx, getenv(vars)) }()
	stopped := false
	t.Cleanup(func() {
		cancel()
		if !stopped {
			select {
			case <-done:
			case <-time.After(10 * time.Second):
			}
		}
	})
	base = "http://" + vars["LISTEN_ADDR"]
	deadline := time.Now().Add(5 * time.Second)
	for {
		select {
		case err := <-done:
			stopped = true
			require.FailNow(t, "run returned before it served", "%v", err)
		default:
		}
		if code, body, err := httpGet(base + "/backup/healthz"); err == nil && code == http.StatusOK {
			require.Equal(t, "ok", body)
			break
		}
		require.True(t, time.Now().Before(deadline), "healthz did not answer within 5 s")
		time.Sleep(20 * time.Millisecond)
	}
	return base, func() {
		t.Helper()
		cancel()
		select {
		case err := <-done:
			stopped = true
			require.NoError(t, err)
		case <-time.After(10 * time.Second):
			require.FailNow(t, "run did not return within 10 s")
		}
	}
}

func TestRunServesAndStops(t *testing.T) {
	keepUmask(t)
	logs := captureLog(t)
	dir := filepath.Join(t.TempDir(), "data")
	vars := runVars(t, dir)
	base, stop := startRun(t, vars)

	code, _, err := httpGet(base + "/backup/api/folders")
	require.NoError(t, err)
	require.Equal(t, http.StatusUnauthorized, code)

	requireMode(t, dir, 0o700)
	requireMode(t, filepath.Join(dir, "db.sqlite"), 0o600)
	require.NoError(t, filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		require.Zero(t, info.Mode().Perm()&0o077, "%s is open to other accounts", p)
		return nil
	}))

	stop()
	_, _, err = httpGet(base + "/backup/healthz")
	require.Error(t, err, "the port is closed after run returns")
	require.Contains(t, logs.String(), "listening on ")
}

func TestRunNamesMissingVariable(t *testing.T) {
	keepUmask(t)
	vars := runVars(t, filepath.Join(t.TempDir(), "data"))
	delete(vars, "JWT_ISSUER")
	runCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	err := run(runCtx, getenv(vars))
	require.ErrorContains(t, err, "JWT_ISSUER")
}

func TestRunFailsWhenPortIsInUse(t *testing.T) {
	keepUmask(t)
	captureLog(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer ln.Close()
	vars := runVars(t, filepath.Join(t.TempDir(), "data"))
	vars["LISTEN_ADDR"] = ln.Addr().String()
	runCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	require.Error(t, run(runCtx, getenv(vars)))
}

const newDBWarning = "blob files exist but the database is new"

func TestRunWarnsAboutBlobsWithNewDatabase(t *testing.T) {
	keepUmask(t)
	logs := captureLog(t)
	dir := t.TempDir()
	bs, err := blobstore.New(dir)
	require.NoError(t, err)
	pend, err := bs.Receive(strings.NewReader("kept content"), 100)
	require.NoError(t, err)
	pre, err := bs.Precheck(1, pend.SHA256, pend.Size)
	require.NoError(t, err)
	_, _, err = bs.Commit(1, pend, pre)
	require.NoError(t, err)

	vars := runVars(t, dir)
	_, stop := startRun(t, vars)
	stop()

	require.Contains(t, logs.String(), "WARNING: "+newDBWarning)
	require.True(t, bs.Check(1, pend.SHA256, pend.Size), "the server keeps the blob file")
}

func TestRunNoWarningOnEmptyDataDir(t *testing.T) {
	keepUmask(t)
	logs := captureLog(t)
	_, stop := startRun(t, runVars(t, t.TempDir()))
	stop()
	require.NotContains(t, logs.String(), newDBWarning)
}

func TestRunNoWarningWhenDatabaseExists(t *testing.T) {
	keepUmask(t)
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "db.sqlite"))
	require.NoError(t, err)
	require.NoError(t, st.Close())
	bs, err := blobstore.New(dir)
	require.NoError(t, err)
	pend, err := bs.Receive(strings.NewReader("x"), 10)
	require.NoError(t, err)
	_, _, err = bs.Commit(1, pend, blobstore.Precheck{})
	require.NoError(t, err)

	logs := captureLog(t)
	_, stop := startRun(t, runVars(t, dir))
	stop()
	require.NotContains(t, logs.String(), newDBWarning)
}

// ---- main ----

func TestMainRejectsUnknownCommand(t *testing.T) {
	if os.Getenv("CBS_TEST_RUN_MAIN") == "1" {
		os.Args = []string{"server", "bogus"}
		main()
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestMainRejectsUnknownCommand$")
	cmd.Env = append(os.Environ(), "CBS_TEST_RUN_MAIN=1")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	require.ErrorAs(t, err, &exit, "output: %s", out)
	require.Contains(t, string(out), `unknown command "bogus"`)
}
