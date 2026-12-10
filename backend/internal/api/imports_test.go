package api

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/importer"
)

const importRoute = apiBase + "/import"

// enableImport turns import on for one folder, with a new staging directory.
func (e *env) enableImport(fid int64) (*importer.Importer, string) {
	e.t.Helper()
	staging := e.t.TempDir()
	imp := importer.New(importer.Options{
		Store: e.st, Blobs: e.bs, BlobLock: e.s.BlobLock(), CheckPath: ValidatePath,
		StagingDir: staging, DataDir: e.dir, FolderID: fid, MaxFileBytes: 1 << 30,
	})
	e.s.SetImporter(imp)
	e.t.Cleanup(imp.Close)
	return imp, staging
}

func writeStaged(t *testing.T, staging, rel, content string) {
	t.Helper()
	p := filepath.Join(staging, filepath.FromSlash(rel))
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o700))
	require.NoError(t, os.WriteFile(p, []byte(content), 0o600))
}

func waitImport(t *testing.T, imp *importer.Importer) {
	t.Helper()
	done := make(chan struct{})
	go func() { imp.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		require.FailNow(t, "the import did not finish")
	}
}

// holdBlobLock keeps a run from its commit step until release is called.
func holdBlobLock(t *testing.T, e *env) (release func()) {
	t.Helper()
	e.s.blobMu.Lock()
	var once sync.Once
	release = func() { once.Do(e.s.blobMu.Unlock) }
	// Registered after enableImport, so it runs before imp.Close waits for the run.
	t.Cleanup(release)
	return release
}

func (a *actor) startImport() *result {
	a.e.t.Helper()
	return a.do("POST", importRoute, nil, nil)
}

func (a *actor) importStatus() importStatusJSON {
	a.e.t.Helper()
	return decode[importStatusJSON](a.e.t, a.get(importRoute), http.StatusOK)
}

func TestBlobLockIsTheServerBlobLock(t *testing.T) {
	e := newEnv(t)
	l := e.s.BlobLock()
	l.Lock()
	held := !e.s.blobMu.TryLock()
	l.Unlock()
	require.True(t, held)
}

func TestImportOffIsNotFound(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	a.mkFolder("docs")
	requireError(t, a.get(importRoute), http.StatusNotFound, notFound)
	requireError(t, a.startImport(), http.StatusNotFound, notFound)
}

func TestImportByTheOwner(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("Camera")
	imp, staging := e.enableImport(fid)
	writeStaged(t, staging, "d1/IMG_1.JPG", "jpeg bytes")
	writeStaged(t, staging, `bad\name.jpg`, "x")

	before := decode[map[string]json.RawMessage](t, a.get(importRoute), http.StatusOK)
	got := map[string]string{}
	for k, v := range before {
		got[k] = string(v)
	}
	require.Equal(t, map[string]string{
		"folder_id": itoa(fid), "running": "false", "started_at": "null", "finished_at": "null",
		"ingested": "0", "bytes": "0", "skipped": "0", "changing": "0", "ignored": "0", "failed": "0",
		"failures": "[]", "error": `""`,
	}, got)

	started := decode[importStatusJSON](t, a.startImport(), http.StatusAccepted)
	require.Equal(t, fid, started.FolderID)
	require.NotNil(t, started.StartedAt)
	require.NotNil(t, started.Failures)
	waitImport(t, imp)

	st := a.importStatus()
	require.False(t, st.Running)
	require.NotNil(t, st.StartedAt)
	require.NotNil(t, st.FinishedAt)
	require.GreaterOrEqual(t, *st.FinishedAt, *st.StartedAt)
	require.Equal(t, int64(1), st.Ingested)
	require.Equal(t, int64(len("jpeg bytes")), st.Bytes)
	require.Equal(t, int64(1), st.Failed)
	require.Len(t, st.Failures, 1)
	require.Equal(t, `bad\name.jpg`, st.Failures[0].Path)
	require.Equal(t, "path contains a forbidden character", st.Failures[0].Error)
	require.Empty(t, st.Error)
	a.requireContent(fid, "d1/IMG_1.JPG", "jpeg bytes")
	require.Equal(t, "phone import", a.file(fid, "d1/IMG_1.JPG").Versions[0].DeviceName)
}

func TestImportIsOnlyForTheFolderOwner(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	bob := e.bearer("bob", 8)
	imp, staging := e.enableImport(a.mkFolder("Camera"))
	writeStaged(t, staging, "a.jpg", "alice's photo")

	requireError(t, bob.get(importRoute), http.StatusNotFound, notFound)
	requireError(t, bob.startImport(), http.StatusNotFound, notFound)
	waitImport(t, imp)
	require.Zero(t, imp.Status().StartedAt)
	require.Zero(t, e.count("SELECT COUNT(*) FROM versions"))
	require.Empty(t, e.blobFiles(0))
}

func TestImportIntoABinnedFolder(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("Camera")
	imp, staging := e.enableImport(fid)
	writeStaged(t, staging, "a.jpg", "photo")
	a.trashFolder(fid, "Camera")

	requireError(t, a.get(importRoute), http.StatusGone, inBin)
	requireError(t, a.startImport(), http.StatusGone, inBin)
	require.Zero(t, imp.Status().StartedAt)
}

func TestImportCookiePostNeedsOrigin(t *testing.T) {
	e := newEnv(t)
	web := e.session("alice", 7, auth.KindWeb, "", true)
	owner := e.bearer("alice", 7)
	imp, staging := e.enableImport(owner.mkFolder("Camera"))
	writeStaged(t, staging, "a.jpg", "photo")
	cookie := auth.CookieSession + "=" + web.token

	for _, origin := range []string{"", "null", "https://other.test"} {
		hdr := map[string]string{"Cookie": cookie}
		if origin != "" {
			hdr["Origin"] = origin
		}
		requireStatus(t, e.do("POST", importRoute, nil, hdr), http.StatusForbidden)
	}
	require.Zero(t, imp.Status().StartedAt)

	requireStatus(t, e.do("POST", importRoute, nil, map[string]string{"Cookie": cookie, "Origin": testOrigin}),
		http.StatusAccepted)
	waitImport(t, imp)
	require.Equal(t, int64(1), imp.Status().Ingested)
}

func TestImportRunsOneAtATime(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	imp, staging := e.enableImport(a.mkFolder("Camera"))
	writeStaged(t, staging, "a.jpg", "first")
	writeStaged(t, staging, "b.jpg", "second")
	release := holdBlobLock(t, e)

	requireStatus(t, a.startImport(), http.StatusAccepted)
	requireError(t, a.startImport(), http.StatusConflict, "import_running")
	require.True(t, a.importStatus().Running)
	require.Zero(t, e.count("SELECT COUNT(*) FROM versions"), "the run waits for the blob lock")
	release()
	waitImport(t, imp)

	require.Equal(t, int64(2), a.importStatus().Ingested)
	require.Equal(t, 2, e.count("SELECT COUNT(*) FROM files"))
	require.Equal(t, 2, e.count("SELECT COUNT(*) FROM versions"))
}

// The run takes no session gate, so a sign-out does not stop it.
func TestImportContinuesAfterTheSessionEnds(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	imp, staging := e.enableImport(a.mkFolder("Camera"))
	writeStaged(t, staging, "a.jpg", "photo")
	release := holdBlobLock(t, e)

	requireStatus(t, a.startImport(), http.StatusAccepted)
	requireStatus(t, a.call("POST", apiBase+"/auth/logout", nil), http.StatusNoContent)
	release()
	waitImport(t, imp)

	require.Empty(t, imp.Status().Error)
	require.Equal(t, int64(1), imp.Status().Ingested)
}

func TestImportReadsNoRequestBody(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	imp, staging := e.enableImport(a.mkFolder("Camera"))
	writeStaged(t, staging, "a.jpg", "photo")
	body := `{"folder_id":999,"staging":"/"} ` + strings.Repeat("x", 1<<16)

	requireStatus(t, a.do("POST", importRoute, strings.NewReader(body), nil), http.StatusAccepted)
	waitImport(t, imp)
	require.Equal(t, int64(1), imp.Status().Ingested)
}

func TestImportAfterCloseIsUnavailable(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	imp, _ := e.enableImport(a.mkFolder("Camera"))
	imp.Close()
	requireError(t, a.startImport(), http.StatusServiceUnavailable, "server is busy")
	require.False(t, a.importStatus().Running)
}
