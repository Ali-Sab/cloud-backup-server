//go:build unix

package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

func stagingWith(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for rel, content := range files {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o700))
		require.NoError(t, os.WriteFile(p, []byte(content), 0o600))
	}
	return dir
}

// importTool calls runImport with extra variables. MIN_FREE_BYTES is 0 unless env sets it.
func importTool(t *testing.T, dataDir string, env map[string]string, args ...string) toolOutput {
	t.Helper()
	vars := map[string]string{"DATA_DIR": dataDir, "MIN_FREE_BYTES": "0"}
	for k, v := range env {
		vars[k] = v
	}
	var stdout, stderr strings.Builder
	done := make(chan int, 1)
	go func() { done <- runImport(ctx, args, getenv(vars), &stdout, &stderr) }()
	select {
	case code := <-done:
		return toolOutput{code: code, stdout: stdout.String(), stderr: stderr.String()}
	case <-time.After(60 * time.Second):
		require.FailNow(t, "the tool did not return within 60 s")
		return toolOutput{}
	}
}

func dryArgs(staging string, fid int64) []string {
	return []string{"--dry-run", "--staging", staging, "--folder", strconv.FormatInt(fid, 10)}
}

func lines(s string) []string { return strings.Split(strings.TrimSuffix(s, "\n"), "\n") }

func dataCounts(t *testing.T, dbPath string, tables ...string) map[string]int64 {
	t.Helper()
	out := map[string]int64{}
	for _, name := range tables {
		out[name] = rawInt(t, dbPath, "SELECT COUNT(*) FROM "+name)
	}
	return out
}

func TestImportCommandRefusesBadArguments(t *testing.T) {
	d := newToolData(t)
	d.close()
	staging := stagingWith(t, map[string]string{"a.jpg": "a"})
	id := strconv.FormatInt(d.fid, 10)
	const needsDryRun = "a real import runs only in the server (POST /backup/api/import); add --dry-run"

	o := importTool(t, d.dir, nil, "--staging", staging, "--folder", id)
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, needsDryRun)

	for name, args := range map[string][]string{
		"no staging":      {"--dry-run", "--folder", id},
		"no folder":       {"--dry-run", "--staging", staging},
		"negative folder": {"--dry-run", "--staging", staging, "--folder", "-1"},
	} {
		o = importTool(t, d.dir, nil, args...)
		requireCode(t, o, 2)
		require.Contains(t, o.stderr, "usage: server", name)
	}
	requireCode(t, importTool(t, d.dir, nil, append(dryArgs(staging, d.fid), "extra")...), 2)
	requireCode(t, importTool(t, d.dir, nil, append(dryArgs(staging, d.fid), "--bogus")...), 2)

	o = importTool(t, d.dir, map[string]string{"MAX_UPLOAD_BYTES": "0"}, dryArgs(staging, d.fid)...)
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, "MAX_UPLOAD_BYTES")

	o = importTool(t, d.dir, nil, dryArgs(filepath.Join(d.dir, "blobs"), d.fid)...)
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, "IMPORT_STAGING_DIR must not be inside DATA_DIR, or hold it")

	o = importTool(t, d.dir, nil, dryArgs(filepath.Join(staging, "missing"), d.fid)...)
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, "IMPORT_STAGING_DIR cannot be read")

	empty := t.TempDir()
	o = importTool(t, empty, nil, dryArgs(staging, 1)...)
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, "no database in the data directory")
	require.Empty(t, dirNames(t, empty))
}

func TestImportCommandIsDispatched(t *testing.T) {
	keepUmask(t)
	o := runCommand(t, nil, "import")
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, "add --dry-run")
	require.NotContains(t, o.stderr, "unknown command")
}

func TestImportCommandRefusesAnUnknownSchema(t *testing.T) {
	staging := stagingWith(t, map[string]string{"a.jpg": "a"})
	for _, version := range []int{0, store.LatestSchema() + 1} {
		d := newToolData(t)
		d.close()
		rawExec(t, d.dbPath(), "PRAGMA user_version = "+strconv.Itoa(version))

		o := importTool(t, d.dir, nil, dryArgs(staging, d.fid)...)
		requireCode(t, o, 2)
		require.NotEmpty(t, o.stderr)
		require.Equal(t, int64(version), rawInt(t, d.dbPath(), "PRAGMA user_version"))
	}
}

func TestImportDryRun(t *testing.T) {
	d := newToolData(t)
	staging := stagingWith(t, map[string]string{
		"d1/new.jpg": "12345", "d1/old.jpg": "123", ".stignore": "x",
	})
	sha := commitBlob(t, d.bs, d.uid, "123")
	_, err := d.st.RecordImport(ctx, store.NewVersion{
		UserID: d.uid, FolderID: d.fid, Path: "d1/old.jpg", SHA256: sha, Size: 3, Now: 1,
	})
	require.NoError(t, err)
	d.close()
	tables := []string{"folders", "files", "versions", "blobs", "import_ledger"}
	before := dataCounts(t, d.dbPath(), tables...)
	blobs := regularFiles(t, filepath.Join(d.dir, "blobs"))
	db, err := os.ReadFile(d.dbPath())
	require.NoError(t, err)
	// The dry run works beside a running server.
	unlock, err := blobstore.Lock(d.dir)
	require.NoError(t, err)
	defer func() { _ = unlock() }()

	o := importTool(t, d.dir, map[string]string{"MIN_FREE_BYTES": "5"}, dryArgs(staging, d.fid)...)
	requireCode(t, o, 0)
	got := lines(o.stdout)
	require.Len(t, got, 6, o.stdout)
	require.Equal(t, []string{
		`target folder ` + strconv.FormatInt(d.fid, 10) + ` "docs"`,
		"would import 1 files, 5 bytes",
		"already imported 1 files",
		"still changing 0, ignored 1, refused 0",
	}, got[:4])
	require.Regexp(t, `^free [1-9]\d* bytes, keep free 5 bytes$`, got[4])
	require.Equal(t, "dry run: nothing was written", got[5])

	after, err := os.ReadFile(d.dbPath())
	require.NoError(t, err)
	require.True(t, string(db) == string(after), "db.sqlite changed")
	require.Equal(t, before, dataCounts(t, d.dbPath(), tables...))
	require.Equal(t, blobs, regularFiles(t, filepath.Join(d.dir, "blobs")))
	require.Empty(t, dirNames(t, filepath.Join(d.dir, "tmp")))
}

// A server that stopped without a checkpoint leaves a log beside the database.
func TestImportDryRunLeavesALeftoverLogAlone(t *testing.T) {
	d := newToolData(t)
	sha := commitBlob(t, d.bs, d.uid, "123")
	d.close()
	d.open()
	// This row is only in the log, so the dry run must read the log.
	_, err := d.st.RecordImport(ctx, store.NewVersion{
		UserID: d.uid, FolderID: d.fid, Path: "old.jpg", SHA256: sha, Size: 3, Now: 1,
	})
	require.NoError(t, err)

	// Copy while the writer is open: its close would remove the log.
	dir := t.TempDir()
	_, err = blobstore.New(dir)
	require.NoError(t, err)
	dbPath := filepath.Join(dir, "db.sqlite")
	copyFile(t, d.dbPath(), dbPath)
	copyFile(t, d.dbPath()+"-wal", dbPath+"-wal")
	d.close()
	db, err := os.ReadFile(dbPath)
	require.NoError(t, err)
	wal, err := os.ReadFile(dbPath + "-wal")
	require.NoError(t, err)
	require.NotEmpty(t, wal)
	staging := stagingWith(t, map[string]string{"old.jpg": "123", "new.jpg": "12345"})

	o := importTool(t, dir, nil, dryArgs(staging, d.fid)...)
	requireCode(t, o, 0)
	require.Contains(t, lines(o.stdout), "would import 1 files, 5 bytes")
	require.Contains(t, lines(o.stdout), "already imported 1 files")

	afterDB, err := os.ReadFile(dbPath)
	require.NoError(t, err)
	require.True(t, string(db) == string(afterDB), "db.sqlite changed")
	afterWAL, err := os.ReadFile(dbPath + "-wal")
	require.NoError(t, err, "the log was removed")
	require.True(t, string(wal) == string(afterWAL), "db.sqlite-wal changed")
}

func TestImportDryRunOnASchemaThreeDatabase(t *testing.T) {
	d := newToolData(t)
	d.close()
	rawExec(t, d.dbPath(), "DROP TABLE import_ledger; PRAGMA user_version = 3")
	staging := stagingWith(t, map[string]string{"a.jpg": "aa", "b.jpg": "bbb"})

	o := importTool(t, d.dir, nil, dryArgs(staging, d.fid)...)
	requireCode(t, o, 0)
	require.Contains(t, lines(o.stdout), "would import 2 files, 5 bytes")
	require.Contains(t, lines(o.stdout), "already imported 0 files")
	require.Contains(t, lines(o.stdout), "no import ledger yet: every file counts as new")
	require.Equal(t, int64(3), rawInt(t, d.dbPath(), "PRAGMA user_version"))
	require.Zero(t, rawInt(t, d.dbPath(), "SELECT COUNT(*) FROM sqlite_master WHERE name='import_ledger'"))
}

func TestImportDryRunReportsProblems(t *testing.T) {
	d := newToolData(t)
	d.close()
	staging := stagingWith(t, map[string]string{"big.jpg": "too large", "ok.jpg": "ok"})

	o := importTool(t, d.dir, map[string]string{"MAX_UPLOAD_BYTES": "3"}, dryArgs(staging, d.fid)...)
	requireCode(t, o, 1)
	require.Contains(t, o.all(), `refused "big.jpg": file is too large`)
	require.Contains(t, lines(o.stdout), "would import 1 files, 2 bytes")
	require.Contains(t, lines(o.stdout), "still changing 0, ignored 0, refused 1")
	require.NotContains(t, o.all(), "not enough free space")

	o = importTool(t, d.dir, map[string]string{"MIN_FREE_BYTES": strconv.FormatInt(1<<62, 10)}, dryArgs(staging, d.fid)...)
	requireCode(t, o, 1)
	require.Contains(t, lines(o.stdout), "not enough free space")
	require.Contains(t, lines(o.stdout), "dry run: nothing was written")
}

func TestImportDryRunNeedsALiveFolder(t *testing.T) {
	d := newToolData(t)
	binned := d.folder("old")
	_, err := d.st.TrashFolder(ctx, d.uid, binned, 2)
	require.NoError(t, err)
	d.close()
	staging := stagingWith(t, map[string]string{"a.jpg": "a"})

	for _, fid := range []int64{binned, 9999} {
		o := importTool(t, d.dir, nil, dryArgs(staging, fid)...)
		requireCode(t, o, 1)
		require.Contains(t, o.all(), "folder "+strconv.FormatInt(fid, 10)+" not found, or it is in the bin")
	}
}

// ---- Server wiring ----

func importVars(t *testing.T, dataDir, staging string, fid int64) map[string]string {
	t.Helper()
	vars := runVars(t, dataDir)
	vars["IMPORT_ENABLED"] = "true"
	vars["IMPORT_STAGING_DIR"] = staging
	vars["IMPORT_FOLDER_ID"] = strconv.FormatInt(fid, 10)
	vars["MIN_FREE_BYTES"] = "0"
	return vars
}

func TestRunRefusesStagingInsideTheDataDirectory(t *testing.T) {
	keepUmask(t)
	captureLog(t)
	dir := t.TempDir()
	staging := filepath.Join(dir, "staging")
	require.NoError(t, os.Mkdir(staging, 0o700))
	limited, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	require.ErrorContains(t, run(limited, getenv(importVars(t, dir, staging, 1))), "IMPORT_STAGING_DIR")
}

func TestRunStartsWithAnAbsentImportFolder(t *testing.T) {
	keepUmask(t)
	logs := captureLog(t)
	_, stop := startRun(t, importVars(t, t.TempDir(), t.TempDir(), 4242))
	stop()
	require.Contains(t, logs.String(), "warning: IMPORT_FOLDER_ID is not a live folder; import runs fail until it is")
}

// fakeAccountManager serves the key set, and renews every refresh token for the admin user 1.
func fakeAccountManager(t *testing.T) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]any{{
			"kty": "RSA", "use": "sig",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		}}})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
		access, err := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
			"iss": "test-issuer", "aud": auth.Audience, "exp": time.Now().Add(time.Hour).Unix(),
			"sub": "alice", "uid": 1, "admin": true,
		}).SignedString(key)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": access, "refresh_token": "next", "expires_in": 3600, "token_type": "bearer",
		})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv.URL
}

// startImportRun serves d with the import on, and waits until the device token in send works.
func startImportRun(t *testing.T, d *toolData, staging string) (send func(string) (int, map[string]any), stop func()) {
	t.Helper()
	raw, hash, err := auth.NewToken()
	require.NoError(t, err)
	now := time.Now().UnixMilli()
	_, err = d.st.CreateSession(ctx, d.uid, auth.KindDevice, "PC", hash, "refresh", now, now, now+int64(3_600_000))
	require.NoError(t, err)
	d.close()
	vars := importVars(t, d.dir, staging, d.fid)
	vars["ACCOUNT_MANAGER_URL"] = fakeAccountManager(t)
	base, stop := startRun(t, vars)

	send = func(method string) (int, map[string]any) {
		req, err := http.NewRequest(method, base+"/backup/api/import", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+raw)
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		var m map[string]any
		_ = json.Unmarshal(body, &m)
		return resp.StatusCode, m
	}
	// The first session check runs in the background after the start.
	var code int
	require.Eventually(t, func() bool { code, _ = send("GET"); return code != http.StatusServiceUnavailable },
		10*time.Second, 20*time.Millisecond)
	require.Equal(t, http.StatusOK, code)

	return send, stop
}

// postImport starts one run and returns its status after it ends.
func postImport(t *testing.T, send func(string) (int, map[string]any)) map[string]any {
	t.Helper()
	code, _ := send("POST")
	require.Equal(t, http.StatusAccepted, code)
	var status map[string]any
	require.Eventually(t, func() bool { _, status = send("GET"); return status["running"] == false },
		10*time.Second, 20*time.Millisecond)
	return status
}

func TestRunImportsThroughTheRoute(t *testing.T) {
	d := newToolData(t)
	logs := captureLog(t)
	send, stop := startImportRun(t, d, stagingWith(t, map[string]string{"a.jpg": "photo"}))

	status := postImport(t, send)
	require.Equal(t, float64(1), status["ingested"], "%v", status)
	require.Equal(t, "", status["error"])
	stop()

	require.Equal(t, int64(1), rawInt(t, d.dbPath(), "SELECT COUNT(*) FROM import_ledger WHERE status='ok'"))
	require.NotContains(t, logs.String(), "IMPORT_FOLDER_ID is not a live folder")
}

// The server must give DATA_DIR to the importer, so that each run checks staging again.
func TestRunRechecksStagingOnEachImport(t *testing.T) {
	d := newToolData(t)
	captureLog(t)
	// A file that the run would take if it followed the link.
	require.NoError(t, os.WriteFile(filepath.Join(d.dir, "secret"), []byte("secret"), 0o600))
	staging := stagingWith(t, map[string]string{"a.jpg": "photo"})
	send, stop := startImportRun(t, d, staging)
	require.NoError(t, os.RemoveAll(staging))
	require.NoError(t, os.Symlink(d.dir, staging))

	status := postImport(t, send)
	require.Equal(t, "staging_unreadable", status["error"], "%v", status)
	require.Equal(t, float64(0), status["ingested"], "%v", status)
	stop()

	require.Equal(t, map[string]int64{"versions": 0, "import_ledger": 0},
		dataCounts(t, d.dbPath(), "versions", "import_ledger"))
}
