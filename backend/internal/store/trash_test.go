package store

import (
	"path"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/require"
)

var binTables = []string{"blobs", "folders", "files", "versions", "trash"}

func listTrash(t *testing.T, st *Store, uid int64) []TrashItem {
	t.Helper()
	items, err := st.ListTrash(ctx, uid)
	require.NoError(t, err)
	return items
}

func restore(t *testing.T, st *Store, uid, trashID int64, wantKind, wantPath string) {
	t.Helper()
	kind, p, err := st.RestoreTrash(ctx, uid, trashID, tick())
	require.NoError(t, err)
	require.Equal(t, wantKind, kind)
	require.Equal(t, wantPath, p)
	require.Zero(t, count(t, st, "SELECT COUNT(*) FROM trash WHERE id=?", trashID), "the entry is gone")
}

func requireRestoreError(t *testing.T, st *Store, uid, trashID int64, want error) {
	t.Helper()
	before := listTrash(t, st, uid)
	_, _, err := st.RestoreTrash(ctx, uid, trashID, tick())
	require.ErrorIs(t, err, want)
	require.Equal(t, before, listTrash(t, st, uid), "a refused restore changes nothing")
}

// ---- Binning ----

func TestTrashFileHidesIt(t *testing.T) {
	st, uid, fid := setup(t)
	res := rec(t, st, uid, fid, "d/a.txt", "one")
	id := trashFile(t, st, uid, fid, "d/a.txt")
	require.Positive(t, id)

	_, err := st.GetFile(ctx, fid, "d/a.txt")
	require.ErrorIs(t, err, ErrNotFound)
	entries, _ := listDir(t, st, fid, "", 10)
	require.Empty(t, entries)
	history, err := st.History(ctx, uid, 0, 0, 10)
	require.NoError(t, err)
	require.Empty(t, history)
	folders, err := st.ListFolders(ctx, uid)
	require.NoError(t, err)
	require.Len(t, folders, 1)
	require.Zero(t, folders[0].FileCount)
	require.Zero(t, folders[0].TotalBytes)
	require.Nil(t, folders[0].LastBackupAt)

	require.Equal(t, int64(1), rowCount(t, st, "blobs"))
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM versions WHERE id=?", res.VersionID))
	require.Empty(t, unrefBlobs(t, st, uid))
	uses, err := st.VersionsUsingBlob(ctx, uid, shaOf("one"))
	require.NoError(t, err)
	require.Equal(t, []BlobUse{{FolderID: fid, Path: "d/a.txt", Version: 1, InBin: true}}, uses)

	_, err = st.TrashFile(ctx, uid, fid, "d/a.txt", tick())
	require.ErrorIs(t, err, ErrNotFound)
	_, _, err = st.TrashVersion(ctx, uid, fid, res.VersionID, tick())
	require.ErrorIs(t, err, ErrNotFound)
	_, err = st.TrashFile(ctx, uid, fid, "never.txt", tick())
	require.ErrorIs(t, err, ErrNotFound)
	require.Equal(t, int64(1), rowCount(t, st, "trash"))
}

func TestTrashVersionMovesCurrent(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, fid, "a.txt", "two")
	v3 := rec(t, st, uid, fid, "a.txt", "three")
	v4 := rec(t, st, uid, fid, "a.txt", "four")
	current := func() int64 { return getFile(t, st, fid, "a.txt").Current.ID }

	trashVersion(t, st, uid, fid, v2.VersionID, "version")
	require.Equal(t, v4.VersionID, current(), "binning an old version keeps current")

	trashVersion(t, st, uid, fid, v4.VersionID, "version")
	require.Equal(t, v3.VersionID, current(), "highest live version")

	trashVersion(t, st, uid, fid, v3.VersionID, "version")
	require.Equal(t, v1.VersionID, current(), "binned versions are skipped")

	before := rowCount(t, st, "trash")
	_, _, err := st.TrashVersion(ctx, uid, fid, v3.VersionID, tick())
	require.ErrorIs(t, err, ErrNotFound, "already binned")
	require.Equal(t, before, rowCount(t, st, "trash"))

	id := trashVersion(t, st, uid, fid, v1.VersionID, "file")
	_, err = st.GetFile(ctx, fid, "a.txt")
	require.ErrorIs(t, err, ErrNotFound)
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM files WHERE id=? AND trash_id=?", v1.FileID, id))
	require.Equal(t, "file", listTrash(t, st, uid)[0].Kind)
}

func TestTrashFolder(t *testing.T) {
	st, uid, fid := setup(t)
	res := rec(t, st, uid, fid, "a.txt", "one")
	trashFolder(t, st, uid, fid)

	_, err := st.GetFolder(ctx, uid, fid)
	require.ErrorIs(t, err, ErrInBin)
	folders, err := st.ListFolders(ctx, uid)
	require.NoError(t, err)
	require.Empty(t, folders)

	_, err = st.TrashFolder(ctx, uid, fid, tick())
	require.ErrorIs(t, err, ErrInBin)
	_, err = st.TrashFile(ctx, uid, fid, "a.txt", tick())
	require.ErrorIs(t, err, ErrInBin)
	_, _, err = st.TrashVersion(ctx, uid, fid, res.VersionID, tick())
	require.ErrorIs(t, err, ErrInBin)

	require.Equal(t, int64(1), rowCount(t, st, "trash"))
	require.Empty(t, unrefBlobs(t, st, uid))
}

func TestTrashAllUserData(t *testing.T) {
	st, uid, f1 := setup(t)
	f2 := folder(t, st, uid, "two").ID
	f3 := folder(t, st, uid, "already binned").ID
	bUser := user(t, st, 2).ID
	bFolder := folder(t, st, bUser, "b").ID
	rec(t, st, uid, f1, "a.txt", "one")
	earlier := trashFolder(t, st, uid, f3)

	id, err := st.TrashAllUserData(ctx, uid, tick())
	require.NoError(t, err)
	require.Equal(t, int64(2), count(t, st, "SELECT COUNT(*) FROM folders WHERE trash_id=? AND id IN (?,?)", id, f1, f2))
	require.Equal(t, earlier, count(t, st, "SELECT trash_id FROM folders WHERE id=?", f3))
	folders, err := st.ListFolders(ctx, uid)
	require.NoError(t, err)
	require.Empty(t, folders)
	_, err = st.GetFolder(ctx, bUser, bFolder)
	require.NoError(t, err)
	require.Empty(t, unrefBlobs(t, st, uid))

	_, err = st.TrashAllUserData(ctx, uid, tick())
	require.ErrorIs(t, err, ErrNotFound)
	require.Equal(t, int64(2), rowCount(t, st, "trash"), "the refused call leaves no entry")
}

// ---- ListTrash ----

func TestListTrash(t *testing.T) {
	st, uid, docs := setup(t)
	photos := folder(t, st, uid, "photos").ID
	misc := folder(t, st, uid, "misc").ID

	v1 := rec(t, st, uid, docs, "a.txt", "1")
	rec(t, st, uid, docs, "a.txt", "22")
	rec(t, st, uid, docs, "a.txt", "333")

	rec(t, st, uid, photos, "keep.jpg", strings.Repeat("k", 10))
	rec(t, st, uid, photos, "keep.jpg", strings.Repeat("k", 20))
	pv := rec(t, st, uid, photos, "ver.jpg", strings.Repeat("v", 40))
	rec(t, st, uid, photos, "ver.jpg", strings.Repeat("v", 80))
	rec(t, st, uid, photos, "gone.jpg", strings.Repeat("g", 160))

	rec(t, st, uid, misc, "m", strings.Repeat("m", 7))

	vid := trashVersion(t, st, uid, docs, v1.VersionID, "version")
	fileID := trashFile(t, st, uid, docs, "a.txt")
	trashVersion(t, st, uid, photos, pv.VersionID, "version")
	trashFile(t, st, uid, photos, "gone.jpg")
	folderID := trashFolder(t, st, uid, photos)
	allDeletedAt := tick()
	allID, err := st.TrashAllUserData(ctx, uid, allDeletedAt)
	require.NoError(t, err)

	items := listTrash(t, st, uid)
	require.Len(t, items, 6)
	for i := 1; i < len(items); i++ {
		require.Greater(t, items[i-1].DeletedAt, items[i].DeletedAt, "newest first")
	}
	var labels []string
	for _, it := range items {
		labels = append(labels, it.Label)
	}
	require.Equal(t, []string{"All folders", "photos", "gone.jpg", "ver.jpg v1", "a.txt", "a.txt v1"}, labels)

	// "all" covers docs (its only file is binned on its own) and misc.
	require.Equal(t, TrashItem{
		ID: allID, Kind: "all", Label: "All folders", DeletedAt: allDeletedAt, Size: 7,
	}, items[0])

	// "folder": keep.jpg (10+20) and the live v2 of ver.jpg (80).
	require.Equal(t, TrashItem{
		ID: folderID, Kind: "folder", FolderID: photos, FolderName: "photos",
		Label: "photos", DeletedAt: items[1].DeletedAt, Size: 110,
	}, items[1])

	require.Equal(t, int64(160), items[2].Size)
	require.Equal(t, int64(40), items[3].Size)

	require.Equal(t, TrashItem{
		ID: fileID, Kind: "file", FolderID: docs, FolderName: "docs", Path: "a.txt",
		Label: "a.txt", DeletedAt: items[4].DeletedAt, Size: 5,
	}, items[4])
	require.Equal(t, TrashItem{
		ID: vid, Kind: "version", FolderID: docs, FolderName: "docs", Path: "a.txt", Version: 1,
		Label: "a.txt v1", DeletedAt: items[5].DeletedAt, Size: 1,
	}, items[5])
}

func TestListTrashTieAndOwner(t *testing.T) {
	st, uid, fid := setup(t)
	other := user(t, st, 2).ID
	rec(t, st, uid, fid, "a", "a")
	rec(t, st, uid, fid, "b", "b")
	first, err := st.TrashFile(ctx, uid, fid, "a", 500)
	require.NoError(t, err)
	second, err := st.TrashFile(ctx, uid, fid, "b", 500)
	require.NoError(t, err)

	items := listTrash(t, st, uid)
	require.Len(t, items, 2)
	require.Equal(t, []int64{second, first}, []int64{items[0].ID, items[1].ID})
	require.Equal(t, int64(500), items[0].DeletedAt)
	require.Empty(t, listTrash(t, st, other))
}

func TestListTrashEmpty(t *testing.T) {
	st, uid, _ := setup(t)
	items := listTrash(t, st, uid)
	require.NotNil(t, items)
	require.Empty(t, items)
}

// ---- Restore ----

func TestRestoreFile(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, fid, "a.txt", "two")
	v3 := rec(t, st, uid, fid, "a.txt", "three")
	versionEntry := trashVersion(t, st, uid, fid, v1.VersionID, "version")
	id := trashFile(t, st, uid, fid, "a.txt")
	require.False(t, listTrash(t, st, uid)[0].Conflict)

	restore(t, st, uid, id, "file", "a.txt")

	f := getFile(t, st, fid, "a.txt")
	require.Equal(t, v1.FileID, f.ID)
	require.Equal(t, v3.VersionID, f.Current.ID)
	versions, err := st.ListVersions(ctx, f.ID)
	require.NoError(t, err)
	require.Len(t, versions, 2)
	require.Equal(t, v2.VersionID, versions[1].ID)
	items := listTrash(t, st, uid)
	require.Len(t, items, 1, "the separately binned version stays binned")
	require.Equal(t, versionEntry, items[0].ID)

	_, _, err = st.RestoreTrash(ctx, uid, id, tick())
	require.ErrorIs(t, err, ErrNotFound)
}

func TestRestoreVersion(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, fid, "a.txt", "two")
	v3 := rec(t, st, uid, fid, "a.txt", "three")
	old := trashVersion(t, st, uid, fid, v1.VersionID, "version")
	newest := trashVersion(t, st, uid, fid, v3.VersionID, "version")
	require.Equal(t, v2.VersionID, getFile(t, st, fid, "a.txt").Current.ID)

	restore(t, st, uid, old, "version", "")
	require.Equal(t, v2.VersionID, getFile(t, st, fid, "a.txt").Current.ID)
	_, _, err := st.GetVersion(ctx, fid, v1.VersionID)
	require.NoError(t, err)

	restore(t, st, uid, newest, "version", "")
	require.Equal(t, v3.VersionID, getFile(t, st, fid, "a.txt").Current.ID)
}

func TestRestoreFolderAndAll(t *testing.T) {
	st, uid, f1 := setup(t)
	f2 := folder(t, st, uid, "two").ID
	f3 := folder(t, st, uid, "three").ID
	rec(t, st, uid, f1, "a.txt", "one")

	single := trashFolder(t, st, uid, f1)
	restore(t, st, uid, single, "folder", "")
	_, err := st.GetFolder(ctx, uid, f1)
	require.NoError(t, err)
	getFile(t, st, f1, "a.txt")

	separate := trashFolder(t, st, uid, f3)
	all, err := st.TrashAllUserData(ctx, uid, tick())
	require.NoError(t, err)
	restore(t, st, uid, all, "all", "")
	for _, fid := range []int64{f1, f2} {
		_, err = st.GetFolder(ctx, uid, fid)
		require.NoError(t, err)
	}
	_, err = st.GetFolder(ctx, uid, f3)
	require.ErrorIs(t, err, ErrInBin)
	items := listTrash(t, st, uid)
	require.Len(t, items, 1)
	require.Equal(t, separate, items[0].ID)
}

func TestRestoreFileWithConflict(t *testing.T) {
	st, uid, fid := setup(t)
	now := utcMs(2026, time.November, 27, 10, 0)
	restoreAt := func(id int64) string {
		kind, p, err := st.RestoreTrash(ctx, uid, id, now)
		require.NoError(t, err)
		require.Equal(t, "file", kind)
		return p
	}

	old := rec(t, st, uid, fid, "a.txt", "old")
	first := trashFile(t, st, uid, fid, "a.txt")
	newer := rec(t, st, uid, fid, "a.txt", "new")
	items := listTrash(t, st, uid)
	require.Len(t, items, 1)
	require.True(t, items[0].Conflict)

	require.Equal(t, "a (restored 2026-11-27 10-00).txt", restoreAt(first))
	require.Equal(t, old.FileID, getFile(t, st, fid, "a (restored 2026-11-27 10-00).txt").ID)
	require.Equal(t, newer.FileID, getFile(t, st, fid, "a.txt").ID)
	require.Empty(t, listTrash(t, st, uid))

	second := trashFile(t, st, uid, fid, "a.txt")
	rec(t, st, uid, fid, "a.txt", "newest")
	require.Equal(t, "a (restored 2026-11-27 10-00) 2.txt", restoreAt(second))
	require.Equal(t, newer.FileID, getFile(t, st, fid, "a (restored 2026-11-27 10-00) 2.txt").ID)
	require.Equal(t, shaOf("newest"), getFile(t, st, fid, "a.txt").Current.SHA256)
}

func TestRestoreFileWhenAllConflictNamesAreTaken(t *testing.T) {
	st, uid, fid := setup(t)
	now := utcMs(2026, time.November, 27, 10, 0)
	rec(t, st, uid, fid, "a.txt", "old")
	id := trashFile(t, st, uid, fid, "a.txt")
	rec(t, st, uid, fid, "a.txt", "new")
	rec(t, st, uid, fid, "a (restored 2026-11-27 10-00).txt", "x")
	for n := 2; n <= 99; n++ {
		rec(t, st, uid, fid, "a (restored 2026-11-27 10-00) "+strconv.Itoa(n)+".txt", "x")
	}
	before := rowCounts(t, st, binTables...)

	_, _, err := st.RestoreTrash(ctx, uid, id, now)
	require.ErrorIs(t, err, ErrNotFound)
	require.Equal(t, before, rowCounts(t, st, binTables...))
	require.Len(t, listTrash(t, st, uid), 1)
}

func TestRestoreOrder(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	versionID := trashVersion(t, st, uid, fid, v1.VersionID, "version")
	fileID := trashFile(t, st, uid, fid, "a.txt")

	requireRestoreError(t, st, uid, versionID, ErrRestoreFileFirst)

	folderID := trashFolder(t, st, uid, fid)
	requireRestoreError(t, st, uid, fileID, ErrRestoreFolderFirst)
	// The folder comes first, even while the file is also binned.
	requireRestoreError(t, st, uid, versionID, ErrRestoreFolderFirst)

	restore(t, st, uid, folderID, "folder", "")
	restore(t, st, uid, fileID, "file", "a.txt")
	restore(t, st, uid, versionID, "version", "")
	versions, err := st.ListVersions(ctx, v1.FileID)
	require.NoError(t, err)
	require.Len(t, versions, 2)
	require.Empty(t, listTrash(t, st, uid))
}

func TestRestoreVersionInBinnedFolder(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	versionID := trashVersion(t, st, uid, fid, v1.VersionID, "version")
	all, err := st.TrashAllUserData(ctx, uid, tick())
	require.NoError(t, err)

	requireRestoreError(t, st, uid, versionID, ErrRestoreFolderFirst)
	restore(t, st, uid, all, "all", "")
	restore(t, st, uid, versionID, "version", "")
}

// ---- Purge ----

func TestPurgeFolderWithSeparatelyBinnedChildren(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	rec(t, st, uid, fid, "b.txt", "bee")
	rec(t, st, uid, fid, "c.txt", "sea")
	trashVersion(t, st, uid, fid, v1.VersionID, "version")
	trashFile(t, st, uid, fid, "b.txt")
	folderID := trashFolder(t, st, uid, fid)
	require.Len(t, listTrash(t, st, uid), 3)

	keep := folder(t, st, uid, "keep").ID
	rec(t, st, uid, keep, "k", "keep")
	keepEntry := trashFile(t, st, uid, keep, "k")

	purge(t, st, uid, folderID)
	items := listTrash(t, st, uid)
	require.Len(t, items, 1, "child entries are swept; other entries stay")
	require.Equal(t, keepEntry, items[0].ID)
	require.Equal(t, sortedSHAs("one", "two", "bee", "sea"), unrefBlobs(t, st, uid))
	require.Equal(t, int64(1), rowCount(t, st, "folders"))
	require.Equal(t, int64(1), rowCount(t, st, "files"))
}

func TestPurgeFileSweepsItsVersionEntry(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	trashVersion(t, st, uid, fid, v1.VersionID, "version")
	purge(t, st, uid, trashFile(t, st, uid, fid, "a.txt"))

	require.Empty(t, listTrash(t, st, uid))
	require.Zero(t, rowCount(t, st, "versions"))
	require.Zero(t, rowCount(t, st, "files"))
	_, err := st.GetFolder(ctx, uid, fid)
	require.NoError(t, err)
}

func TestPurgeAllEntry(t *testing.T) {
	st, uid, f1 := setup(t)
	f2 := folder(t, st, uid, "two").ID
	rec(t, st, uid, f1, "a", "a")
	rec(t, st, uid, f2, "b", "b")
	id, err := st.TrashAllUserData(ctx, uid, tick())
	require.NoError(t, err)

	purge(t, st, uid, id)
	for _, table := range []string{"folders", "files", "versions", "trash"} {
		require.Zero(t, rowCount(t, st, table), table)
	}
	require.Equal(t, sortedSHAs("a", "b"), unrefBlobs(t, st, uid))
	require.ErrorIs(t, st.PurgeTrash(ctx, uid, id), ErrNotFound)
}

func TestPurgeVersionOnly(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	restored := nv(uid, fid, "a.txt", "one")
	restored.RestoredFromVersionID = &v1.VersionID
	v3, err := st.RecordVersion(ctx, restored)
	require.NoError(t, err)
	rec(t, st, uid, fid, "b.txt", "bee")
	other := trashFile(t, st, uid, fid, "b.txt")

	purge(t, st, uid, trashVersion(t, st, uid, fid, v1.VersionID, "version"))

	require.Equal(t, int64(3), rowCount(t, st, "versions"))
	require.Zero(t, count(t, st, "SELECT COUNT(*) FROM versions WHERE id=?", v1.VersionID))
	got, _, err := st.GetVersion(ctx, fid, v3.VersionID)
	require.NoError(t, err)
	require.Nil(t, got.RestoredFromVersionID)
	require.Empty(t, unrefBlobs(t, st, uid), "v3 still uses the blob")
	items := listTrash(t, st, uid)
	require.Len(t, items, 1)
	require.Equal(t, other, items[0].ID)
}

// ---- Age and automatic purge ----

func TestAgeAndPurge(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")
	trashFile(t, st, uid, fid, "a.txt")

	require.NoError(t, st.AgeTrash(ctx, 89*testDay))
	require.Equal(t, 89*testDay, listTrash(t, st, uid)[0].AgedMs)
	users, err := st.PurgeAged(ctx, 90*testDay)
	require.NoError(t, err)
	require.NotNil(t, users)
	require.Empty(t, users)
	require.Len(t, listTrash(t, st, uid), 1)

	require.NoError(t, st.AgeTrash(ctx, 0))
	require.NoError(t, st.AgeTrash(ctx, -5*testDay))
	require.Equal(t, 89*testDay, listTrash(t, st, uid)[0].AgedMs)

	require.NoError(t, st.AgeTrash(ctx, testDay))
	users, err = st.PurgeAged(ctx, 90*testDay)
	require.NoError(t, err)
	require.Equal(t, []int64{uid}, users)
	require.Empty(t, listTrash(t, st, uid))
	require.Zero(t, rowCount(t, st, "files"))
	require.Equal(t, sortedSHAs("one"), unrefBlobs(t, st, uid))
}

// The age counts only the time passed to AgeTrash, never the wall clock.
func TestPurgeAgedIgnoresDeletedAt(t *testing.T) {
	st, uid, fid := setup(t)
	_, err := st.TrashFolder(ctx, uid, fid, 1)
	require.NoError(t, err)

	users, err := st.PurgeAged(ctx, 90*testDay)
	require.NoError(t, err)
	require.Empty(t, users)
	require.Len(t, listTrash(t, st, uid), 1)
}

func TestPurgeAgedReturnsEachUserOnceAscending(t *testing.T) {
	st, a, fa := setup(t)
	b := user(t, st, 2).ID
	fb := folder(t, st, b, "b").ID
	rec(t, st, a, fa, "1", "1")
	rec(t, st, a, fa, "2", "2")
	rec(t, st, a, fa, "young", "y")
	rec(t, st, b, fb, "1", "1")

	trashFile(t, st, b, fb, "1") // the lowest entry ID belongs to the higher user ID
	trashFile(t, st, a, fa, "1")
	trashFile(t, st, a, fa, "2")
	require.NoError(t, st.AgeTrash(ctx, 90*testDay))
	young := trashFile(t, st, a, fa, "young")

	users, err := st.PurgeAged(ctx, 90*testDay)
	require.NoError(t, err)
	require.Equal(t, []int64{a, b}, users)
	items := listTrash(t, st, a)
	require.Len(t, items, 1)
	require.Equal(t, young, items[0].ID)
	require.Empty(t, listTrash(t, st, b))
}

// binFileThenFolder bins file F in folder D, then D, and returns both entry IDs.
func binFileThenFolder(t *testing.T, st *Store, uid int64) (int64, int64) {
	t.Helper()
	d := folder(t, st, uid, "D").ID
	rec(t, st, uid, d, "F", "eff")
	fileEntry := trashFile(t, st, uid, d, "F")
	return fileEntry, trashFolder(t, st, uid, d)
}

// moveChildAfterParent gives the file entry a higher ID than the folder entry. EmptyTrash and
// PurgeAged then reach the parent first, and the child entry is already swept at its turn.
func moveChildAfterParent(t *testing.T, st *Store, childID int64) {
	t.Helper()
	exec(t, st, `INSERT INTO trash(user_id, kind, folder_id, file_id, version_id, label, deleted_at, aged_ms)
		SELECT user_id, kind, folder_id, file_id, version_id, label, deleted_at, aged_ms FROM trash WHERE id=?`, childID)
	newID := count(t, st, "SELECT MAX(id) FROM trash")
	exec(t, st, "UPDATE files SET trash_id=? WHERE trash_id=?", newID, childID)
	exec(t, st, "DELETE FROM trash WHERE id=?", childID)
}

func TestEmptyAndAgedPurgeWithSweptEntries(t *testing.T) {
	for _, parentFirst := range []bool{false, true} {
		for _, how := range []string{"EmptyTrash", "PurgeAged"} {
			name := how + " child first"
			if parentFirst {
				name = how + " parent first"
			}
			t.Run(name, func(t *testing.T) {
				st := newStore(t)
				uid := user(t, st, 1).ID
				child, _ := binFileThenFolder(t, st, uid)
				if parentFirst {
					moveChildAfterParent(t, st, child)
				}

				if how == "EmptyTrash" {
					require.NoError(t, st.EmptyTrash(ctx, uid))
				} else {
					require.NoError(t, st.AgeTrash(ctx, 91*testDay))
					users, err := st.PurgeAged(ctx, 90*testDay)
					require.NoError(t, err)
					require.Equal(t, []int64{uid}, users)
				}

				require.Empty(t, listTrash(t, st, uid))
				for _, table := range []string{"folders", "files", "versions", "trash"} {
					require.Zero(t, rowCount(t, st, table), table)
				}
				require.Equal(t, sortedSHAs("eff"), unrefBlobs(t, st, uid))
			})
		}
	}
}

func TestEmptyTrashKeepsLiveData(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "live", "live")
	rec(t, st, uid, fid, "dead", "dead")
	trashFile(t, st, uid, fid, "dead")

	require.NoError(t, st.EmptyTrash(ctx, uid))
	require.Empty(t, listTrash(t, st, uid))
	getFile(t, st, fid, "live")
	require.Equal(t, int64(1), rowCount(t, st, "files"))
	require.NoError(t, st.EmptyTrash(ctx, uid), "an empty bin is not an error")
}

// ---- Bin and purge during a paused upload ----

func TestRecordAfterFolderBinnedOrPurged(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "existing", "existing")
	// The upload has received its bytes but has not recorded them yet.
	pending := []NewVersion{
		nv(uid, fid, "uploading", "paused upload"),
		nv(uid, fid, "existing", "paused upload"),
		nv(uid, fid, "existing", "existing"),
	}

	id := trashFolder(t, st, uid, fid)
	before := rowCounts(t, st, "blobs", "files", "versions")
	for _, v := range pending {
		_, err := st.RecordVersion(ctx, v)
		require.ErrorIs(t, err, ErrInBin)
	}
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"))

	purge(t, st, uid, id)
	before = rowCounts(t, st, "blobs", "files", "versions")
	for _, v := range pending {
		_, err := st.RecordVersion(ctx, v)
		require.ErrorIs(t, err, ErrNotFound)
	}
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"))
}

func TestScanAfterFolderBinnedOrPurged(t *testing.T) {
	st, uid, _ := setup(t)
	fid := folder(t, st, uid, "scanned").ID
	rec(t, st, uid, fid, "a", "one")
	scan := startScan(t, st, fid)
	entries := []ScanEntry{entry("a", "one"), entry("b", "one"), entry("c", "unknown")}

	id := trashFolder(t, st, uid, fid)
	before := rowCounts(t, st, "blobs", "files", "versions")
	_, err := st.ApplyScanEntries(ctx, uid, fid, scan, "laptop", entries, tick(), blobsOK)
	require.ErrorIs(t, err, ErrInBin)
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"))

	purge(t, st, uid, id)
	before = rowCounts(t, st, "blobs", "files", "versions")
	_, err = st.ApplyScanEntries(ctx, uid, fid, scan, "laptop", entries, tick(), blobsOK)
	require.ErrorIs(t, err, ErrNotFound)
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"))
}

// ---- A binned version with the same sha ----

// withBinnedV1 gives a.txt with v1 = "X" in the bin and v2 = "Y" live.
func withBinnedV1(t *testing.T) (*Store, int64, int64) {
	t.Helper()
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "X")
	rec(t, st, uid, fid, "a.txt", "Y")
	trashVersion(t, st, uid, fid, v1.VersionID, "version")
	return st, uid, fid
}

func TestInBinForBinnedVersionWithSameSHA(t *testing.T) {
	t.Run("record", func(t *testing.T) {
		st, uid, fid := withBinnedV1(t)
		res := rec(t, st, uid, fid, "a.txt", "X")
		require.True(t, res.Created)
		require.True(t, res.InBin)
		require.Equal(t, 3, res.Version)
		require.Len(t, listTrash(t, st, uid), 1)
	})
	t.Run("scan linked", func(t *testing.T) {
		st, uid, fid := withBinnedV1(t)
		res := apply(t, st, uid, fid, startScan(t, st, fid), blobsOK, entry("a.txt", "X"))
		require.Equal(t, ScanResult{Path: "a.txt", Status: "linked", InBin: true}, res[0])
		require.Len(t, listTrash(t, st, uid), 1)
	})
	t.Run("scan upload", func(t *testing.T) {
		st, uid, fid := withBinnedV1(t)
		res := apply(t, st, uid, fid, startScan(t, st, fid), blobsBad, entry("a.txt", "X"))
		require.Equal(t, ScanResult{Path: "a.txt", Status: "upload", InBin: true}, res[0])
	})
	t.Run("a different sha is not in the bin", func(t *testing.T) {
		st, uid, fid := withBinnedV1(t)
		res := apply(t, st, uid, fid, startScan(t, st, fid), blobsOK, entry("a.txt", "Z"))
		require.Equal(t, ScanResult{Path: "a.txt", Status: "upload"}, res[0])
		require.False(t, rec(t, st, uid, fid, "a.txt", "Z").InBin)
	})
	t.Run("another file's binned version does not count", func(t *testing.T) {
		st, uid, fid := withBinnedV1(t)
		rec(t, st, uid, fid, "b.txt", "other")
		res := apply(t, st, uid, fid, startScan(t, st, fid), blobsBad, entry("b.txt", "X"))
		require.Equal(t, ScanResult{Path: "b.txt", Status: "upload"}, res[0])
		require.False(t, rec(t, st, uid, fid, "b.txt", "X").InBin)
	})
	t.Run("no binned versions", func(t *testing.T) {
		st, uid, fid := setup(t)
		rec(t, st, uid, fid, "a.txt", "Y")
		res := apply(t, st, uid, fid, startScan(t, st, fid), blobsOK, entry("a.txt", "Z"))
		require.False(t, res[0].InBin)
		require.False(t, rec(t, st, uid, fid, "a.txt", "Z").InBin)
	})
}

// ---- Scans with the bin ----

func TestScanOfBinnedFileStillOnPC(t *testing.T) {
	st, uid, fid := setup(t)
	old := rec(t, st, uid, fid, "a.txt", "one")
	id := trashFile(t, st, uid, fid, "a.txt")

	res := apply(t, st, uid, fid, startScan(t, st, fid), blobsOK, entry("a.txt", "one"))
	require.Equal(t, ScanResult{Path: "a.txt", Status: "linked", InBin: true}, res[0])
	require.NotEqual(t, old.FileID, getFile(t, st, fid, "a.txt").ID)
	items := listTrash(t, st, uid)
	require.Len(t, items, 1)
	require.Equal(t, id, items[0].ID)
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM files WHERE id=? AND trash_id=?", old.FileID, id))
}

func TestScanUnknownSHAAtBinnedPath(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")
	trashFile(t, st, uid, fid, "a.txt")

	scan := startScan(t, st, fid)
	res := apply(t, st, uid, fid, scan, blobsOK, entry("a.txt", "changed"))
	require.Equal(t, ScanResult{Path: "a.txt", Status: "upload", InBin: true}, res[0])

	v := nv(uid, fid, "a.txt", "changed")
	v.ScanID = &scan
	recorded, err := st.RecordVersion(ctx, v)
	require.NoError(t, err)
	require.True(t, recorded.InBin)
	require.True(t, recorded.Created)
}

func TestScanNeverLabelsBinnedFiles(t *testing.T) {
	st, uid, fid := setup(t)
	binned := rec(t, st, uid, fid, "a.txt", "one")
	trashFile(t, st, uid, fid, "a.txt")

	require.Equal(t, int64(0), finish(t, st, fid, startScan(t, st, fid), true, tick()))
	require.False(t, missingSince(t, st, binned.FileID).Valid)
}

func TestScansNeverRemoveRows(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	rec(t, st, uid, fid, "b.txt", "bee")
	rec(t, st, uid, fid, "c.txt", "sea")
	trashVersion(t, st, uid, fid, v1.VersionID, "version")
	trashFile(t, st, uid, fid, "b.txt")
	require.NoError(t, st.AgeTrash(ctx, 400*testDay))
	bin := listTrash(t, st, uid)

	previous := rowCounts(t, st, "trash", "versions", "files")
	check := func(step string) {
		now := rowCounts(t, st, "trash", "versions", "files")
		for table, n := range previous {
			require.GreaterOrEqual(t, now[table], n, "%s: %s", step, table)
		}
		require.Equal(t, previous["trash"], now["trash"], "%s: scans do not create bin entries", step)
		previous = now
		items := listTrash(t, st, uid)
		require.Len(t, items, len(bin), step)
		for i := range items {
			require.Equal(t, bin[i].ID, items[i].ID, step)
			require.Equal(t, bin[i].AgedMs, items[i].AgedMs, step)
		}
	}

	finish(t, st, fid, startScan(t, st, fid), true, tick())
	check("empty complete scan")

	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, entry("a.txt", "one"), entry("b.txt", "bee"), entry("d.txt", "sea"))
	check("linked entries")
	apply(t, st, uid, fid, scan, blobsBad, entry("a.txt", "one"), entry("b.txt", "new"))
	check("upload entries")
	finish(t, st, fid, scan, true, tick())
	check("complete finish")

	require.NoError(t, st.DeleteExpired(ctx, 1000*testDay))
	check("expiry")
}

// ---- Cross-user ----

func TestBinIsPerUser(t *testing.T) {
	st, a, fa := setup(t)
	fa2 := folder(t, st, a, "second").ID
	b := user(t, st, 2).ID
	fb := folder(t, st, b, "b").ID

	v1 := rec(t, st, a, fa, "a.txt", "one")
	rec(t, st, a, fa, "a.txt", "two")
	rec(t, st, a, fa, "gone.txt", "gone")
	entryID := trashFile(t, st, a, fa, "gone.txt")
	rows := rowCounts(t, st, binTables...)
	bin := listTrash(t, st, a)
	requireUnchanged := func() {
		require.Equal(t, rows, rowCounts(t, st, binTables...))
		require.Equal(t, bin, listTrash(t, st, a))
		require.Equal(t, 2, getFile(t, st, fa, "a.txt").Current.Version)
		_, _, err := st.GetVersion(ctx, fa, v1.VersionID)
		require.NoError(t, err)
	}

	_, err := st.TrashFile(ctx, b, fa, "a.txt", tick())
	require.ErrorIs(t, err, ErrNotFound)
	_, _, err = st.TrashVersion(ctx, b, fa, v1.VersionID, tick())
	require.ErrorIs(t, err, ErrNotFound)
	_, _, err = st.TrashVersion(ctx, b, fb, v1.VersionID, tick())
	require.ErrorIs(t, err, ErrNotFound, "own folder, foreign version")
	_, err = st.TrashFolder(ctx, b, fa, tick())
	require.ErrorIs(t, err, ErrNotFound)
	_, _, err = st.RestoreTrash(ctx, b, entryID, tick())
	require.ErrorIs(t, err, ErrNotFound)
	require.ErrorIs(t, st.PurgeTrash(ctx, b, entryID), ErrNotFound)
	require.NoError(t, st.EmptyTrash(ctx, b))
	requireUnchanged()

	_, _, err = st.TrashVersion(ctx, a, fa2, v1.VersionID, tick())
	require.ErrorIs(t, err, ErrNotFound, "the version belongs to another folder")
	requireUnchanged()
}

// ---- ConflictName ----

func TestConflictName(t *testing.T) {
	when := time.Date(2026, time.November, 27, 10, 0, 0, 0, time.UTC)
	const suffix = " (restored 2026-11-27 10-00)"
	longExt := "." + strings.Repeat("x", 70)

	for _, c := range []struct {
		in   string
		n    int
		want string
	}{
		{"a.txt", 1, "a" + suffix + ".txt"},
		{"a.txt", 2, "a" + suffix + " 2.txt"},
		{"a.tar.gz", 1, "a.tar" + suffix + ".gz"},
		{"d/e/.bashrc", 1, "d/e/.bashrc" + suffix},
		{"d/e/.bashrc", 3, "d/e/.bashrc" + suffix + " 3"},
		{"noext", 1, "noext" + suffix},
		{"my.dir/noext", 1, "my.dir/noext" + suffix},
		{"a" + longExt, 1, "a" + longExt + suffix},
	} {
		require.Equal(t, c.want, ConflictName(c.in, when, c.n), "%q n=%d", c.in, c.n)
	}

	local := when.In(time.FixedZone("plus5", 5*3600))
	require.Equal(t, "a"+suffix+".txt", ConflictName("a.txt", local, 1), "the time is shown in UTC")
}

func TestConflictNameLimits(t *testing.T) {
	when := time.Date(2026, time.November, 27, 10, 0, 0, 0, time.UTC)

	got := ConflictName(strings.Repeat("s", 250)+".txt", when, 1)
	require.Len(t, got, 255)
	require.True(t, strings.HasPrefix(got, "sss"))
	require.True(t, strings.HasSuffix(got, " (restored 2026-11-27 10-00).txt"), got)

	got = ConflictName("d/"+strings.Repeat("é", 200)+".txt", when, 2)
	require.True(t, utf8.ValidString(got))
	require.LessOrEqual(t, len(path.Base(got)), 255)
	require.GreaterOrEqual(t, len(path.Base(got)), 254, "only as many runes are dropped as needed")
	require.True(t, strings.HasPrefix(got, "d/é"))
	require.True(t, strings.HasSuffix(got, " (restored 2026-11-27 10-00) 2.txt"), got)

	dir := strings.Repeat(strings.Repeat("d", 195)+"/", 5) // 980 bytes
	got = ConflictName(dir+"abcdefghijklmnopqrst.txt", when, 1)
	require.Len(t, got, 1024)
	require.Equal(t, dir, got[:len(dir)])
	require.True(t, strings.HasSuffix(got, " (restored 2026-11-27 10-00).txt"), got)
}

// ---- Foreign keys ----

func TestTrashRowInUseCannotBeDeleted(t *testing.T) {
	st, uid, fid := setup(t)
	id := trashFolder(t, st, uid, fid)

	_, err := st.db.Exec("DELETE FROM trash WHERE id=?", id)
	require.ErrorContains(t, err, "FOREIGN KEY")
	require.Equal(t, int64(1), rowCount(t, st, "folders"))
}

// ---- Scans of binned folders and bulk purges ----

func TestFinishScanInBinnedFolderLabelsNothing(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	scan := startScan(t, st, fid)
	trashID := trashFolder(t, st, uid, fid)

	require.Zero(t, finish(t, st, fid, scan, true, tick()))
	require.False(t, missingSince(t, st, a.FileID).Valid)
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM scans WHERE id=? AND finished_at IS NOT NULL AND complete=1", scan),
		"the scan is still closed")

	restore(t, st, uid, trashID, "folder", "")
	require.False(t, missingSince(t, st, a.FileID).Valid)
}

func TestFinishScanLiveFolderStillLabels(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	b := rec(t, st, uid, fid, "b.txt", "two")
	binned := folder(t, st, uid, "binned").ID
	trashFolder(t, st, uid, binned) // another binned folder does not stop the labels
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, entry("a.txt", "one"))

	require.Equal(t, int64(1), finish(t, st, fid, scan, true, tick()))
	require.False(t, missingSince(t, st, a.FileID).Valid)
	require.True(t, missingSince(t, st, b.FileID).Valid)
}

func TestPurgeAgedSweepsOncePerUser(t *testing.T) {
	st, a, other := setup(t)
	b := user(t, st, 2).ID
	bBinned := folder(t, st, b, "binned").ID
	bLive := folder(t, st, b, "live").ID
	rec(t, st, b, bBinned, "x", "bee binned")
	rec(t, st, b, bLive, "y", "bee live")
	old := rec(t, st, a, other, "v.txt", "old")
	rec(t, st, a, other, "v.txt", "new")

	trashFolder(t, st, b, bBinned) // B holds the lowest entry ID
	binFileThenFolder(t, st, a)
	trashVersion(t, st, a, other, old.VersionID, "version")
	require.NoError(t, st.AgeTrash(ctx, 90*testDay))

	users, err := st.PurgeAged(ctx, 90*testDay)
	require.NoError(t, err)
	require.Equal(t, []int64{a, b}, users)
	require.Zero(t, rowCount(t, st, "trash"))
	require.Equal(t, 2, getFile(t, st, other, "v.txt").Current.Version)
	require.Equal(t, int64(2), rowCount(t, st, "folders"))
	require.Equal(t, int64(2), rowCount(t, st, "files"))
	require.Equal(t, int64(2), rowCount(t, st, "versions"))
	folders, err := st.ListFolders(ctx, b)
	require.NoError(t, err)
	require.Len(t, folders, 1)
	require.Equal(t, bLive, folders[0].ID)
	require.Equal(t, int64(1), folders[0].FileCount)
}

func TestEmptyTrashLeavesOtherUser(t *testing.T) {
	st, a, fa := setup(t)
	b := user(t, st, 2).ID
	fb := folder(t, st, b, "b").ID
	rec(t, st, a, fa, "a", "aaa")
	rec(t, st, b, fb, "b", "bbb")
	trashFolder(t, st, a, fa)
	bEntry := trashFolder(t, st, b, fb)
	bBin := listTrash(t, st, b)

	require.NoError(t, st.EmptyTrash(ctx, a))
	require.Empty(t, listTrash(t, st, a))
	require.Equal(t, bBin, listTrash(t, st, b))
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM folders WHERE id=? AND trash_id=?", fb, bEntry))
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM files WHERE folder_id=?", fb))
	require.Equal(t, int64(1), rowCount(t, st, "folders"))
	restore(t, st, b, bEntry, "folder", "")
	getFile(t, st, fb, "b")
}
