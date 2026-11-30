package api

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const day = int64(86_400_000)

func (a *actor) binItem(id int64) trashItemJSON {
	a.e.t.Helper()
	for _, item := range a.bin().Items {
		if item.ID == id {
			return item
		}
	}
	require.FailNow(a.e.t, "no bin item "+itoa(id))
	return trashItemJSON{}
}

func TestEmptyBinList(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	r := a.get("/backup/api/bin")
	require.Equal(t, "[]", rawField(t, r, "items"))
	require.Equal(t, "0", rawField(t, r, "total_size"))
}

func TestDeleteFileGoesToBin(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "d/a.txt", "one")
	a.put(fid, "d/a.txt", "three")
	id := a.trashFile(fid, "d/a.txt")

	requireError(t, a.get(fp(fid, "/file", "path", "d/a.txt")), http.StatusNotFound, notFound)
	requireError(t, a.content(fid, "d/a.txt", 0), http.StatusNotFound, notFound)
	requireError(t, a.do("DELETE", fp(fid, "/file", "path", "d/a.txt"), nil, nil), http.StatusNotFound, notFound)
	require.True(t, e.hasBlob(a.uid, "one"))
	require.True(t, e.hasBlob(a.uid, "three"))

	item := a.binItem(id)
	require.Positive(t, item.DeletedAt)
	require.Equal(t, trashItemJSON{
		ID: id, Kind: "file", FolderID: fid, FolderName: "docs", Path: "d/a.txt",
		Label: "d/a.txt", DeletedAt: item.DeletedAt, DaysLeft: 90, Size: 8,
	}, item)
}

func TestDaysLeft(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "a")
	id := a.trashFile(fid, "a.txt")
	require.Equal(t, int64(90), a.binItem(id).DaysLeft)
	total := int64(0)
	for _, step := range []struct {
		to, want int64
	}{
		{1, 90}, {day - 1, 90}, {day, 89}, {89 * day, 1}, {89*day + 1, 1},
		{90*day - 1, 1}, {90 * day, 0}, {90*day + 3_600_000, 0}, {200 * day, 0},
	} {
		require.NoError(t, e.st.AgeTrash(ctx, step.to-total))
		total = step.to
		require.Equal(t, step.want, a.binItem(id).DaysLeft, "aged %d ms", total)
	}
}

func TestDeleteVersion(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "one")
	v2 := a.put(fid, "a.txt", "three").VersionID

	id := a.trashed(a.sendTrashVersion(fid, v2), "version")
	got := a.file(fid, "a.txt")
	require.Len(t, got.Versions, 1)
	require.Equal(t, 1, got.File.Current.Version)
	a.requireContent(fid, "a.txt", "one")
	item := a.binItem(id)
	require.Equal(t, "version", item.Kind)
	require.Equal(t, "a.txt", item.Path)
	require.Equal(t, 2, item.Version)
	require.Equal(t, int64(5), item.Size)
	requireError(t, a.sendTrashVersion(fid, v2), http.StatusNotFound, notFound)

	// The last live version takes the file with it.
	last := a.trashed(a.sendTrashVersion(fid, got.File.Current.ID), "file")
	requireError(t, a.get(fp(fid, "/file", "path", "a.txt")), http.StatusNotFound, notFound)
	require.Equal(t, "file", a.binItem(last).Kind)

	// The version restore needs its file first.
	requireError(t, a.sendRestore(id), http.StatusConflict, "restore_file_first")
	require.Equal(t, restoreResp{Kind: "file", Path: "a.txt"}, a.restore(last))
	require.Equal(t, restoreResp{Kind: "version"}, a.restore(id))
	require.Len(t, a.file(fid, "a.txt").Versions, 2)
	a.requireContent(fid, "a.txt", "three")
	require.Empty(t, a.bin().Items)
	requireError(t, a.sendRestore(id), http.StatusNotFound, notFound)
}

// requireFolderBinned checks that every kind of folder route answers 410.
func requireFolderBinned(t *testing.T, a *actor, fid int64) {
	t.Helper()
	for _, r := range []*result{
		a.get(fp(fid, "/tree")),
		a.get(fp(fid, "/files")),
		a.get(fp(fid, "/search", "q", "a")),
		a.get(fp(fid, "/file", "path", "a.txt")),
		a.content(fid, "a.txt", 0),
		a.upload(fid, "a.txt", []byte("late"), nil),
		a.do("DELETE", fp(fid, "/file", "path", "a.txt"), nil, nil),
		a.sendTrashVersion(fid, 1),
		a.call("POST", fp(fid, "/scans"), nil),
		a.sendEntries(fid, 1, scanEntry("a.txt", "a")),
		a.sendFinish(fid, 1, true),
		a.call("PATCH", fp(fid, ""), map[string]string{"name": "n"}),
		a.call("DELETE", fp(fid, ""), map[string]string{"confirm_name": "docs"}),
	} {
		requireError(t, r, http.StatusGone, inBin)
	}
}

func TestDeleteFolderAndRestore(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "a")
	before := e.tableCounts()
	id := a.trashFolder(fid, "docs")
	requireFolderBinned(t, a, fid)
	require.Equal(t, before["versions"], e.tableCounts()["versions"])
	require.Equal(t, before["scans"], e.tableCounts()["scans"])
	require.True(t, e.hasBlob(a.uid, "a"))
	item := a.binItem(id)
	require.Equal(t, "folder", item.Kind)
	require.Equal(t, "docs", item.FolderName)
	require.Equal(t, int64(1), item.Size)

	require.Equal(t, restoreResp{Kind: "folder"}, a.restore(id))
	a.requireContent(fid, "a.txt", "a")
	requireStatus(t, a.get(fp(fid, "/tree")), http.StatusOK)
	a.startScan(fid)
	require.Len(t, a.folders(), 1)
}

func TestDeleteAccountData(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "a")
	second := a.mkFolder("second")
	for _, bad := range []string{"", "delete all", "DELETE ALL ", "EMPTY BIN"} {
		requireError(t, a.call("DELETE", "/backup/api/account/data", map[string]string{"confirm": bad}),
			http.StatusBadRequest, "confirm does not match")
	}
	require.Len(t, a.folders(), 2)

	id := a.trashed(a.sendDeleteAccountData(), "all")
	require.Empty(t, a.folders())
	requireFolderBinned(t, a, fid)
	requireError(t, a.get(fp(second, "/tree")), http.StatusGone, inBin)
	require.Equal(t, "all", a.binItem(id).Kind)
	requireError(t, a.sendDeleteAccountData(), http.StatusNotFound, notFound)
	requireStatus(t, a.get("/backup/api/session"), http.StatusOK)

	require.Equal(t, restoreResp{Kind: "all"}, a.restore(id))
	require.Len(t, a.folders(), 2)
	a.requireContent(fid, "a.txt", "a")
}

func TestRestoreFileNeedsLiveFolder(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "a")
	fileEntry := a.trashFile(fid, "a.txt")
	folderEntry := a.trashFolder(fid, "docs")
	requireError(t, a.sendRestore(fileEntry), http.StatusConflict, "restore_folder_first")
	require.Len(t, a.bin().Items, 2)
	a.restore(folderEntry)
	require.Equal(t, restoreResp{Kind: "file", Path: "a.txt"}, a.restore(fileEntry))
}

func TestRestoreBesideLiveFile(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "d/a.txt", "old")
	id := a.trashFile(fid, "d/a.txt")
	require.False(t, a.binItem(id).Conflict)
	require.True(t, a.put(fid, "d/a.txt", "new").InBin, "an upload on a binned path says so")
	require.True(t, a.binItem(id).Conflict)

	got := a.restore(id)
	require.Equal(t, "file", got.Kind)
	require.Contains(t, got.Path, "(restored")
	require.True(t, strings.HasPrefix(got.Path, "d/a"), got.Path)
	a.requireContent(fid, "d/a.txt", "new")
	a.requireContent(fid, got.Path, "old")
}

func TestScanOfBinnedPathKeepsTheEntry(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "kept")
	id := a.trashFile(fid, "a.txt")
	blobs := e.blobFiles(0)
	scan := a.startScan(fid)
	require.Equal(t, []scanResultJSON{{Path: "a.txt", Status: "linked", InBin: true}},
		a.entries(fid, scan, scanEntry("a.txt", "kept")))
	require.Equal(t, blobs, e.blobFiles(0))
	require.True(t, a.binItem(id).Conflict)
}

func TestInBinIsReported(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "gone.txt", "g1")
	a.trashFile(fid, "gone.txt")
	a.put(fid, "live.txt", "l1")
	v2 := a.put(fid, "live.txt", "l2").VersionID
	a.trashed(a.sendTrashVersion(fid, v2), "version")

	scan := a.startScan(fid)
	// New content on a binned path, and a path that has no history.
	res := a.entries(fid, scan, scanEntry("gone.txt", "g2"), scanEntry("other.txt", "never stored"))
	require.Equal(t, []scanResultJSON{
		{Path: "gone.txt", Status: "upload", InBin: true},
		{Path: "other.txt", Status: "upload"},
	}, res)
	require.True(t, a.put(fid, "live.txt", "l2").InBin, "this content is also a binned version")
}

func TestDeleteForever(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "only in a v1")
	a.put(fid, "a.txt", "shared content")
	a.put(fid, "b.txt", "shared content")
	a.put(fid, "c.txt", "other binned")
	id := a.trashFile(fid, "a.txt")
	kept := a.trashFile(fid, "c.txt")

	requireStatus(t, a.sendPurge(id), http.StatusNoContent)
	require.False(t, e.hasBlob(a.uid, "only in a v1"))
	require.True(t, e.hasBlob(a.uid, "shared content"))
	require.True(t, e.hasBlob(a.uid, "other binned"))
	a.requireContent(fid, "b.txt", "shared content")
	items := a.bin().Items
	require.Len(t, items, 1)
	require.Equal(t, kept, items[0].ID)
	requireError(t, a.sendPurge(id), http.StatusNotFound, notFound)
	requireError(t, a.sendRestore(id), http.StatusNotFound, notFound)
}

func TestEmptyBin(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "a content")
	a.put(fid, "b.txt", "b content")
	a.put(fid, "keep.txt", "kept content")
	a.trashFile(fid, "a.txt")
	a.trashFile(fid, "b.txt")
	before := e.snapshot(a.uid)

	for _, body := range []any{nil, map[string]string{}, map[string]string{"confirm": ""},
		map[string]string{"confirm": "empty bin"}, map[string]string{"confirm": "DELETE ALL"}} {
		requireStatus(t, a.call("DELETE", "/backup/api/bin", body), http.StatusBadRequest)
	}
	require.Equal(t, before, e.snapshot(a.uid))

	requireStatus(t, a.sendEmptyBin(), http.StatusNoContent)
	require.Empty(t, a.bin().Items)
	require.False(t, e.hasBlob(a.uid, "a content"))
	require.False(t, e.hasBlob(a.uid, "b content"))
	require.True(t, e.hasBlob(a.uid, "kept content"))
	require.Len(t, e.blobFiles(a.uid), 1)
	a.requireContent(fid, "keep.txt", "kept content")
	requireStatus(t, a.sendEmptyBin(), http.StatusNoContent)
}

func TestBinTotalSize(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "1")
	a.put(fid, "b.txt", "22")
	v := a.put(fid, "b.txt", "333").VersionID
	second := a.mkFolder("second")
	a.put(second, "c.txt", "4444")
	a.trashFile(fid, "a.txt")
	a.trashed(a.sendTrashVersion(fid, v), "version")
	a.trashFolder(second, "second")

	got := a.bin()
	require.Len(t, got.Items, 3)
	var sum int64
	for _, item := range got.Items {
		sum += item.Size
	}
	require.Equal(t, int64(8), sum)
	require.Equal(t, sum, got.TotalSize)
}

func TestScansAndUploadsLeaveTheBinAlone(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "binned.txt", "binned")
	a.put(fid, "stays.txt", "stays")
	a.put(fid, "lost.txt", "lost")
	a.trashFile(fid, "binned.txt")
	bin := a.bin()
	trashRows := e.dump("SELECT * FROM trash ORDER BY id")
	counts := e.tableCounts()

	scan := a.startScan(fid)
	a.entries(fid, scan, scanEntry("stays.txt", "stays"))
	require.Equal(t, int64(1), a.finish(fid, scan, true))
	require.Equal(t, bin, a.bin())
	require.Equal(t, trashRows, e.dump("SELECT * FROM trash ORDER BY id"))
	e.requireNoRowsLost(counts)

	a.put(fid, "stays.txt", "stays 2")
	require.Equal(t, trashRows, e.dump("SELECT * FROM trash ORDER BY id"))
	e.requireNoRowsLost(counts)
}

// ---- Blob GC ----

// orphanBlob places a blob file that has no database row.
func (e *env) orphanBlob(uid int64, content string) string {
	e.t.Helper()
	pend, err := e.bs.Receive(strings.NewReader(content), int64(len(content)))
	require.NoError(e.t, err)
	pre, err := e.bs.Precheck(uid, pend.SHA256, pend.Size)
	require.NoError(e.t, err)
	_, _, err = e.bs.Commit(uid, pend, pre)
	require.NoError(e.t, err)
	require.True(e.t, e.hasBlob(uid, content))
	return pend.SHA256
}

func TestGCRemovesNothingAfterAnError(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	sha := e.orphanBlob(a.uid, "maybe in use")
	var asked []int64
	var fail error = errors.New("test: commit failed")
	e.s.unreferenced = func(_ context.Context, uid int64) ([]string, error) {
		asked = append(asked, uid)
		return []string{sha}, fail
	}
	logs := captureLog(t)
	e.s.GCBlobs(ctx, a.uid)
	require.True(t, e.hasBlob(a.uid, "maybe in use"))
	require.Contains(t, logs.String(), "warn: blob gc: ")

	fail = nil
	e.s.GCBlobs(ctx, a.uid)
	require.False(t, e.hasBlob(a.uid, "maybe in use"))
	require.Equal(t, []int64{a.uid, a.uid}, asked)
}

func TestGCContinuesAfterAFailedRemove(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	sha := e.orphanBlob(a.uid, "unused")
	e.s.unreferenced = func(context.Context, int64) ([]string, error) { return []string{"not-a-sha", sha}, nil }
	logs := captureLog(t)
	e.s.GCBlobs(ctx, a.uid)
	require.False(t, e.hasBlob(a.uid, "unused"))
	require.NotEmpty(t, logs.String())
}

// cmd/server calls GCBlobs after an automatic purge.
func TestGCAfterStorePurge(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "aged out")
	a.put(fid, "b.txt", "still used")
	a.trashFile(fid, "a.txt")
	require.NoError(t, e.st.AgeTrash(ctx, 100*day))
	users, err := e.st.PurgeAged(ctx, BinRetention.Milliseconds())
	require.NoError(t, err)
	require.Equal(t, []int64{a.uid}, users)
	require.True(t, e.hasBlob(a.uid, "aged out"))

	e.s.GCBlobs(ctx, a.uid)
	require.False(t, e.hasBlob(a.uid, "aged out"))
	require.True(t, e.hasBlob(a.uid, "still used"))
	require.Zero(t, e.count("SELECT COUNT(*) FROM blobs WHERE sha256=?", shaOf([]byte("aged out"))))
}
