package api

import (
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// folderStatus reads the two status fields from the JSON, as a client does.
type folderStatus struct {
	ID            int64  `json:"id"`
	LastCheckedAt *int64 `json:"last_checked_at"`
	NewestFileAt  *int64 `json:"newest_file_at"`
}

func (a *actor) status(fid int64) folderStatus {
	a.e.t.Helper()
	list := decode[struct {
		Folders []folderStatus `json:"folders"`
	}](a.e.t, a.get(apiBase+"/folders"), http.StatusOK).Folders
	for _, f := range list {
		if f.ID == fid {
			return f
		}
	}
	require.FailNow(a.e.t, "folder is not listed")
	return folderStatus{}
}

func (a *actor) finishBody(fid, scanID int64, body map[string]any) *result {
	a.e.t.Helper()
	return a.call("POST", fp(fid, "/scans/"+itoa(scanID)+"/finish"), body)
}

func (a *actor) putAt(fid int64, path, content string, mtime int64) {
	a.e.t.Helper()
	r := a.upload(fid, path, []byte(content), map[string]string{"X-Mtime-Ms": strconv.FormatInt(mtime, 10)})
	requireStatus(a.e.t, r, http.StatusOK)
}

func TestFolderStatusFieldsAreNullForAnEmptyFolder(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	r := a.call("POST", "/backup/api/folders", map[string]string{"name": "empty"})
	requireStatus(t, r, http.StatusCreated)
	require.Contains(t, string(r.body), `"last_checked_at":null`)
	require.Contains(t, string(r.body), `"newest_file_at":null`)

	list := a.get("/backup/api/folders")
	requireStatus(t, list, http.StatusOK)
	require.Contains(t, string(list.body), `"last_checked_at":null`)
	require.Contains(t, string(list.body), `"newest_file_at":null`)
}

func TestFinishWithCleanSetsLastCheckedAt(t *testing.T) {
	for _, tc := range []struct {
		name    string
		body    map[string]any
		checked bool
	}{
		{"complete and clean", map[string]any{"complete": true, "clean": true}, true},
		{"no clean field", map[string]any{"complete": true}, false},
		{"clean false", map[string]any{"complete": true, "clean": false}, false},
		{"incomplete and clean", map[string]any{"complete": false, "clean": true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			a := e.bearer("alice", 7)
			fid := a.mkFolder("docs")
			before := time.Now().Add(-time.Minute).UnixMilli()
			requireStatus(t, a.finishBody(fid, a.startScan(fid), tc.body), http.StatusOK)
			got := a.status(fid).LastCheckedAt
			if !tc.checked {
				require.Nil(t, got)
				return
			}
			require.NotNil(t, got)
			require.Greater(t, *got, before)
			require.Less(t, *got, time.Now().Add(time.Minute).UnixMilli())
		})
	}
}

func TestUncleanCompleteScanStillLabelsMissingFiles(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	a.put(fid, "a.txt", "1234")
	r := a.finishBody(fid, a.startScan(fid), map[string]any{"complete": true, "clean": false})
	require.Equal(t, int64(1), decode[map[string]int64](t, r, http.StatusOK)["missing"])
	require.Nil(t, a.status(fid).LastCheckedAt)
}

func TestFinishRefusesACleanThatIsNotABoolean(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	scan := a.startScan(fid)
	requireStatus(t, a.finishBody(fid, scan, map[string]any{"complete": true, "clean": "yes"}), http.StatusBadRequest)
	// The scan is still open and a good body closes it.
	requireStatus(t, a.finishBody(fid, scan, map[string]any{"complete": true, "clean": true}), http.StatusOK)
	require.NotNil(t, a.status(fid).LastCheckedAt)
}

func TestNewestFileAtSkipsOldVersionsAndBinnedFiles(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	a.putAt(fid, "a.txt", "one", 9000)
	a.putAt(fid, "a.txt", "two", 100)
	a.putAt(fid, "b.txt", "bee", 300)
	a.putAt(fid, "binned.txt", "bin", 7000)
	a.trashFile(fid, "binned.txt")
	got := a.status(fid).NewestFileAt
	require.NotNil(t, got)
	require.Equal(t, int64(300), *got)
}

func TestALaterRunWithErrorsClearsLastCheckedAt(t *testing.T) {
	for _, body := range []map[string]any{
		{"complete": true, "clean": false},
		{"complete": false, "clean": false},
		{"complete": true},
	} {
		e := newEnv(t)
		a := e.bearer("alice", 7)
		fid := a.mkFolder("docs")
		requireStatus(t, a.finishBody(fid, a.startScan(fid), map[string]any{"complete": true, "clean": true}), http.StatusOK)
		require.NotNil(t, a.status(fid).LastCheckedAt)
		// The two finish times can be equal; the later scan must win then too.
		requireStatus(t, a.finishBody(fid, a.startScan(fid), body), http.StatusOK)
		require.Nil(t, a.status(fid).LastCheckedAt, "%v", body)
	}
}

func TestFolderListCountsMissingFilesApartFromDirs(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	r := a.call("POST", "/backup/api/folders", map[string]string{"name": "docs"})
	requireStatus(t, r, http.StatusCreated)
	require.Contains(t, string(r.body), `"missing_file_count":0`)
	fid := decode[folderJSON](t, r, http.StatusCreated).ID
	a.put(fid, "a.txt", "1234")
	scan := a.startScan(fid)
	a.entries(fid, scan, scanEntryJSON{Path: "empty", Kind: "dir"})
	requireStatus(t, a.finishBody(fid, scan, map[string]any{"complete": true}), http.StatusOK)
	scan = a.startScan(fid)
	a.entries(fid, scan, scanEntryJSON{Path: "another", Kind: "dir"})
	requireStatus(t, a.finishBody(fid, scan, map[string]any{"complete": true}), http.StatusOK)

	list := a.get("/backup/api/folders")
	requireStatus(t, list, http.StatusOK)
	require.Contains(t, string(list.body), `"missing_count":2`)
	require.Contains(t, string(list.body), `"missing_file_count":1`)
}

func TestFolderStatusStaysPerUser(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	b := e.bearer("bob", 8)
	af := a.mkFolder("docs")
	bf := b.mkFolder("docs")
	a.putAt(af, "a.txt", "one", 5000)
	requireStatus(t, a.finishBody(af, a.startScan(af), map[string]any{"complete": true, "clean": true}), http.StatusOK)

	require.NotNil(t, a.status(af).LastCheckedAt)
	require.NotNil(t, a.status(af).NewestFileAt)
	require.Nil(t, b.status(bf).LastCheckedAt)
	require.Nil(t, b.status(bf).NewestFileAt)
}
