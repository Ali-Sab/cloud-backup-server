package store

// Dir rows are the empty directories of a folder. They are never binned, and only a complete
// scan that carried dir entries may label them missing.

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

// dirEntry is a scan entry for a directory. A dir entry carries no content.
func dirEntry(path string) ScanEntry { return ScanEntry{Path: path, Kind: "dir"} }

func statuses(results []ScanResult) []string {
	out := []string{}
	for _, r := range results {
		out = append(out, r.Status)
	}
	return out
}

func dirMissing(t *testing.T, st *Store, fid int64, path string) sql.NullInt64 {
	t.Helper()
	return nullInt(t, st, "SELECT missing_since FROM dirs WHERE folder_id=? AND path=?", fid, path)
}

func dirLastSeen(t *testing.T, st *Store, fid int64, path string) sql.NullInt64 {
	t.Helper()
	return nullInt(t, st, "SELECT last_seen_scan_id FROM dirs WHERE folder_id=? AND path=?", fid, path)
}

func dirPaths(infos []DirInfo) []string {
	out := []string{}
	for _, d := range infos {
		out = append(out, d.Path)
	}
	return out
}

func listDirs(t *testing.T, st *Store, fid int64, after string, limit int) []DirInfo {
	t.Helper()
	got, err := st.ListDirs(ctx, fid, after, limit)
	require.NoError(t, err)
	return got
}

// versionTwoDatabase builds a database as schema 2 left it: one user, one folder, one file
// with one version, and one finished scan.
func versionTwoDatabase(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "db.sqlite")
	db, err := sql.Open("sqlite", "file:"+path)
	require.NoError(t, err)
	defer db.Close()
	for _, query := range []string{
		schemaV1,
		schemaV2,
		"PRAGMA user_version = 2",
		`INSERT INTO users(id, subject, am_uid, account_id, created_at)
			VALUES (1,'alice',10,'0123456789abcdef0123456789abcdef',100)`,
		"INSERT INTO folders(id, user_id, name, created_at) VALUES (1,1,'docs',100)",
		"INSERT INTO blobs(user_id, sha256, size, created_at) VALUES (1,'aa',1,100)",
		"INSERT INTO files(id, folder_id, path, next_version) VALUES (1,1,'a.txt',1)",
		`INSERT INTO versions(id, file_id, version, user_id, sha256, size, mtime_ms, created_at)
			VALUES (1,1,1,1,'aa',1,1,100)`,
		"UPDATE files SET current_version_id=1 WHERE id=1",
		"INSERT INTO scans(id, folder_id, started_at, finished_at, complete) VALUES (1,1,100,200,1)",
	} {
		_, err := db.Exec(query)
		require.NoError(t, err, query)
	}
	require.NoError(t, db.Close())
	return path
}

func TestSchemaV3KeepsRowsAndAddsSawDirs(t *testing.T) {
	st := openAt(t, versionTwoDatabase(t))
	require.Equal(t, 4, LatestSchema())
	require.Equal(t, int64(4), count(t, st, "PRAGMA user_version"))
	require.Equal(t, int64(1), rowCount(t, st, "users"))
	require.Equal(t, int64(1), rowCount(t, st, "folders"))
	require.Equal(t, int64(1), rowCount(t, st, "files"))
	require.Equal(t, int64(1), rowCount(t, st, "versions"))
	require.Equal(t, int64(1), rowCount(t, st, "scans"))
	require.Equal(t, int64(1),
		count(t, st, "SELECT COUNT(*) FROM users WHERE account_id='0123456789abcdef0123456789abcdef'"))

	require.Equal(t, int64(0), count(t, st, "SELECT saw_dirs FROM scans WHERE id=1"), "the default")
	require.Equal(t, int64(0), rowCount(t, st, "dirs"), "no dir rows are invented")
	require.Equal(t, int64(1), count(t, st,
		"SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='dirs_folder_path' AND tbl_name='dirs'"))

	exec(t, st, "INSERT INTO dirs(folder_id, path) VALUES(1,'d')")
	_, err := st.db.Exec("INSERT INTO dirs(folder_id, path) VALUES(1,'d')")
	require.ErrorContains(t, err, "UNIQUE", "one row per folder and path")

	// The migrated rows still read normally.
	f := getFile(t, st, 1, "a.txt")
	require.Equal(t, int64(1), f.ID)
	require.Equal(t, "aa", f.Current.SHA256)
}

func TestScanDirsCreatedThenUnchanged(t *testing.T) {
	st, uid, fid := setup(t)
	scan := startScan(t, st, fid)

	res := apply(t, st, uid, fid, scan, blobsOK, dirEntry("a"), dirEntry("a/b"))
	require.Equal(t, []string{"a", "a/b"}, []string{res[0].Path, res[1].Path})
	require.Equal(t, []string{"created", "created"}, statuses(res))
	require.False(t, res[0].InBin)
	require.Equal(t, int64(2), rowCount(t, st, "dirs"))
	require.Equal(t, map[string]int64{"files": 0, "versions": 0, "blobs": 0},
		rowCounts(t, st, "files", "versions", "blobs"), "a dir entry stores no file")
	require.Equal(t, scan, dirLastSeen(t, st, fid, "a").Int64)
	require.Equal(t, int64(1), count(t, st, "SELECT saw_dirs FROM scans WHERE id=?", scan),
		"a batch with a dir entry sets saw_dirs")

	// The same path in the same scan is a no-op that raises the high-water mark.
	again := apply(t, st, uid, fid, scan, blobsOK, dirEntry("a"), dirEntry("a/b"))
	require.Equal(t, []string{"unchanged", "unchanged"}, statuses(again))
	require.Equal(t, int64(2), rowCount(t, st, "dirs"))

	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()), "both dirs were seen")
	require.False(t, dirMissing(t, st, fid, "a").Valid)
	require.False(t, dirMissing(t, st, fid, "a/b").Valid)

	// A later complete scan that no longer reports "a" labels it missing.
	next := startScan(t, st, fid)
	apply(t, st, uid, fid, next, blobsOK, dirEntry("a/b"))
	now := tick()
	require.Equal(t, int64(1), finish(t, st, fid, next, true, now))
	require.Equal(t, now, dirMissing(t, st, fid, "a").Int64)
	require.False(t, dirMissing(t, st, fid, "a/b").Valid)

	// Seen again, the label is cleared and the last-seen scan rises.
	third := startScan(t, st, fid)
	res = apply(t, st, uid, fid, third, blobsOK, dirEntry("a"))
	require.Equal(t, []string{"unchanged"}, statuses(res))
	require.False(t, dirMissing(t, st, fid, "a").Valid)
	require.Equal(t, third, dirLastSeen(t, st, fid, "a").Int64)

	// An incomplete scan labels nothing.
	fourth := startScan(t, st, fid)
	apply(t, st, uid, fid, fourth, blobsOK, dirEntry("a/b"))
	require.Equal(t, int64(0), finish(t, st, fid, fourth, false, tick()))
	require.False(t, dirMissing(t, st, fid, "a").Valid)
}

func TestCompleteScanWithoutDirEntriesLeavesDirsAlone(t *testing.T) {
	st, uid, fid := setup(t)
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("a"), dirEntry("b"))
	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()))

	// Label "b" first, so the files-only scan has something it could wrongly change.
	label := startScan(t, st, fid)
	apply(t, st, uid, fid, label, blobsOK, dirEntry("a"))
	now := tick()
	require.Equal(t, int64(1), finish(t, st, fid, label, true, now))
	require.Equal(t, now, dirMissing(t, st, fid, "b").Int64)

	// A files-only scan is an old client: it carries no dir entries and never labels dirs.
	old := startScan(t, st, fid)
	apply(t, st, uid, fid, old, blobsOK, entry("a.txt", "one"))
	require.Equal(t, int64(0), count(t, st, "SELECT saw_dirs FROM scans WHERE id=?", old))
	require.Equal(t, int64(0), finish(t, st, fid, old, true, tick()))
	require.Equal(t, now, dirMissing(t, st, fid, "b").Int64, "the label keeps its first time")
	require.False(t, dirMissing(t, st, fid, "a").Valid)
}

func TestOlderDirScanCannotLowerLastSeen(t *testing.T) {
	st, uid, fid := setup(t)
	older := startScan(t, st, fid)
	newer := startScan(t, st, fid)
	apply(t, st, uid, fid, newer, blobsOK, dirEntry("a"))
	apply(t, st, uid, fid, older, blobsOK, dirEntry("a"))

	require.Equal(t, newer, dirLastSeen(t, st, fid, "a").Int64,
		"max(COALESCE(last_seen_scan_id,0), scanID) keeps the high-water mark")
	require.Equal(t, int64(0), finish(t, st, fid, older, true, tick()), "A was seen by a newer scan")
	require.False(t, dirMissing(t, st, fid, "a").Valid)
	require.Equal(t, int64(0), finish(t, st, fid, newer, true, tick()))
	require.False(t, dirMissing(t, st, fid, "a").Valid)
}

// An older scan's dir entry must not clear a missing label that a newer scan set.
func TestOlderDirEntryKeepsANewerMissingLabel(t *testing.T) {
	st, uid, fid := setup(t)
	older := startScan(t, st, fid) // applied last, after the label exists
	mid := startScan(t, st, fid)
	apply(t, st, uid, fid, mid, blobsOK, dirEntry("a"))

	// A newer complete scan no longer reports "a", so it labels it missing.
	labeller := startScan(t, st, fid)
	apply(t, st, uid, fid, labeller, blobsOK, dirEntry("other"))
	now := tick()
	require.Equal(t, int64(1), finish(t, st, fid, labeller, true, now))
	require.Equal(t, now, dirMissing(t, st, fid, "a").Int64)

	apply(t, st, uid, fid, older, blobsOK, dirEntry("a"))
	require.Equal(t, now, dirMissing(t, st, fid, "a").Int64, "an older scan keeps the label")
	require.Equal(t, mid, dirLastSeen(t, st, fid, "a").Int64, "and cannot lower the high-water mark")

	// A scan at the high-water mark clears it.
	newer := startScan(t, st, fid)
	apply(t, st, uid, fid, newer, blobsOK, dirEntry("a"))
	require.False(t, dirMissing(t, st, fid, "a").Valid, "a newer scan clears the label")
	require.Equal(t, newer, dirLastSeen(t, st, fid, "a").Int64)
}

// A scan arrives in several requests. A dir batch sets saw_dirs for the whole scan, and a
// later files-only batch in the same scan must not clear it.
func TestDirBatchThenFileBatchKeepsSawDirs(t *testing.T) {
	st, uid, fid := setup(t)
	first := startScan(t, st, fid)
	apply(t, st, uid, fid, first, blobsOK, dirEntry("keep"), dirEntry("gone"))
	require.Equal(t, int64(0), finish(t, st, fid, first, true, tick()))

	scan := startScan(t, st, fid)
	require.Equal(t, []string{"unchanged"},
		statuses(apply(t, st, uid, fid, scan, blobsOK, dirEntry("keep"))), "the dir batch")
	require.Equal(t, int64(1), count(t, st, "SELECT saw_dirs FROM scans WHERE id=?", scan))
	apply(t, st, uid, fid, scan, blobsOK, entry("a.txt", "one"))
	require.Equal(t, int64(1), count(t, st, "SELECT saw_dirs FROM scans WHERE id=?", scan),
		"a later files-only batch does not clear the flag")

	now := tick()
	require.Equal(t, int64(1), finish(t, st, fid, scan, true, now))
	require.Equal(t, now, dirMissing(t, st, fid, "gone").Int64, "the unseen dir is labelled")
	require.False(t, dirMissing(t, st, fid, "keep").Valid)
}

// A level listing stops at the byte after "/", so "d0" is a sibling of "d", not a child.
func TestListDirLevelRangeExcludesSiblingPrefix(t *testing.T) {
	st, uid, fid := setup(t)
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK,
		dirEntry("d/x"), dirEntry("d0/y"), dirEntry("da/z"))
	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()))

	d, truncated := listDir(t, st, fid, "d", 10)
	require.False(t, truncated)
	require.Equal(t, []string{"x/"}, treeNames(d), "d0 and da are siblings, not children")

	root, _ := listDir(t, st, fid, "", 10)
	require.Equal(t, []string{"d/", "d0/", "da/"}, treeNames(root))
	d0, _ := listDir(t, st, fid, "d0", 10)
	require.Equal(t, []string{"y/"}, treeNames(d0))

	// The cursor listing is a plain path order, so the level bound does not touch it.
	require.Equal(t, []string{"d/x", "d0/y", "da/z"}, dirPaths(listDirs(t, st, fid, "", 10)))
	require.Equal(t, []string{"d0/y"}, dirPaths(listDirs(t, st, fid, "d/x", 1)))
	require.Equal(t, []string{"d0/y", "da/z"}, dirPaths(listDirs(t, st, fid, "d/x", 2)))
}

func TestMissingCountCountsDirsAndFiles(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")

	// "empty" must be a live row from an earlier complete scan. A dir created by the
	// counted scan would be seen by it, and so could not be missing.
	first := startScan(t, st, fid)
	apply(t, st, uid, fid, first, blobsOK, entry("a.txt", "one"), dirEntry("empty"))
	require.Equal(t, int64(0), finish(t, st, fid, first, true, tick()))

	// The counted scan reports a different dir and leaves "a.txt" unreported, so both
	// "a.txt" and "empty" are missing. It carries a dir entry, so dirs are labelled.
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("keep"))
	require.Equal(t, int64(1), count(t, st, "SELECT saw_dirs FROM scans WHERE id=?", scan))

	require.Equal(t, int64(2), finish(t, st, fid, scan, true, tick()), "the file and the dir")

	sums, err := st.ListFolders(ctx, uid)
	require.NoError(t, err)
	require.Len(t, sums, 1)
	require.Equal(t, int64(2), sums[0].MissingCount)
	require.Equal(t, int64(1), sums[0].FileCount, "a dir is not a file")
	require.Equal(t, int64(3), sums[0].TotalBytes)
	require.False(t, dirMissing(t, st, fid, "keep").Valid, "keep was seen by the counted scan")
}

func TestBinnedFolderLabelsNoDirs(t *testing.T) {
	st, uid, fid := setup(t)
	seen := startScan(t, st, fid)
	apply(t, st, uid, fid, seen, blobsOK, dirEntry("a"))
	require.Equal(t, int64(0), finish(t, st, fid, seen, true, tick()))

	// "a" is old and "b" is new, so a finish without the live-folder guard would label "a".
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("b"))
	require.Equal(t, int64(1), count(t, st, "SELECT saw_dirs FROM scans WHERE id=?", scan))
	trashID := trashFolder(t, st, uid, fid)

	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()))
	require.False(t, dirMissing(t, st, fid, "a").Valid)
	require.False(t, dirMissing(t, st, fid, "b").Valid)
	require.Equal(t, int64(2), rowCount(t, st, "dirs"), "a binned folder keeps its dir rows")

	restore(t, st, uid, trashID, "folder", "")
	require.False(t, dirMissing(t, st, fid, "a").Valid, "a restore does not show dirs as missing")
}

func TestPurgeRemovesDirs(t *testing.T) {
	st, uid, fid := setup(t)
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("a"), dirEntry("a/b"))
	require.Equal(t, int64(2), rowCount(t, st, "dirs"))

	trashID := trashFolder(t, st, uid, fid)
	purge(t, st, uid, trashID)
	require.Equal(t, int64(0), rowCount(t, st, "dirs"), "the foreign key cascades")
	require.Equal(t, int64(0), rowCount(t, st, "scans"))
}

func TestListDirsPaging(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("a"), dirEntry("b/c"), dirEntry("b/d"), dirEntry("e"))
	finish(t, st, fid, scan, true, tick())
	otherScan := startScan(t, st, other)
	apply(t, st, uid, other, otherScan, blobsOK, dirEntry("hidden"))

	first := listDirs(t, st, fid, "", 2)
	require.Equal(t, []string{"a", "b/c"}, dirPaths(first))
	require.Nil(t, first[0].MissingSince)

	second := listDirs(t, st, fid, "b/c", 2)
	require.Equal(t, []string{"b/d", "e"}, dirPaths(second))

	require.Empty(t, listDirs(t, st, fid, "e", 2))
	require.Equal(t, []string{"a", "b/c", "b/d", "e"}, dirPaths(listDirs(t, st, fid, "", 10)))

	// A later complete dir scan labels the three dirs it did not see.
	next := startScan(t, st, fid)
	apply(t, st, uid, fid, next, blobsOK, dirEntry("e"))
	now := tick()
	require.Equal(t, int64(3), finish(t, st, fid, next, true, now))

	all := listDirs(t, st, fid, "", 10)
	require.Equal(t, []string{"a", "b/c", "b/d", "e"}, dirPaths(all))
	for _, d := range all[:3] {
		require.NotNil(t, d.MissingSince, d.Path)
		require.Equal(t, now, *d.MissingSince, d.Path)
	}
	require.Nil(t, all[3].MissingSince, "e was seen")
}

func TestListDirShowsEmptyAndNestedDirs(t *testing.T) {
	st, uid, fid := setup(t)
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK,
		dirEntry("a"), dirEntry("a/b"), dirEntry("a/b/c"), dirEntry("empty"))
	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()))

	root, truncated := listDir(t, st, fid, "", 10)
	require.False(t, truncated)
	require.Equal(t, []string{"a/", "empty/"}, treeNames(root))
	for _, e := range root {
		require.True(t, e.IsDir)
		require.Nil(t, e.File)
		require.Nil(t, e.DirMissingSince)
	}

	a, _ := listDir(t, st, fid, "a", 10)
	require.Equal(t, []string{"b/"}, treeNames(a))
	b, _ := listDir(t, st, fid, "a/b", 10)
	require.Equal(t, []string{"c/"}, treeNames(b))
	require.Empty(t, mustListDir(t, st, fid, "a/b/c"))
	require.Empty(t, mustListDir(t, st, fid, "empty"), "an empty dir has no children")
}

// mustListDir is listDir when only the entries matter.
func mustListDir(t *testing.T, st *Store, fid int64, dir string) []TreeEntry {
	t.Helper()
	entries, _ := listDir(t, st, fid, dir, 10)
	return entries
}

func TestListDirListsADirWithFilesOnce(t *testing.T) {
	st, uid, fid := setup(t)
	for _, p := range []string{"a/x.txt", "a/b/y.txt", "z.txt"} {
		rec(t, st, uid, fid, p, p)
	}
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("a"), dirEntry("a/b"), dirEntry("a/empty"))
	finish(t, st, fid, scan, true, tick())

	root, _ := listDir(t, st, fid, "", 10)
	require.Equal(t, []string{"a/", "z.txt"}, treeNames(root), "the dir row and its files give one entry")
	require.Nil(t, root[0].File)

	sub, _ := listDir(t, st, fid, "a", 10)
	require.Equal(t, []string{"b/", "empty/", "x.txt"}, treeNames(sub),
		"b is listed once, from its dir row and its files; empty has no files")
	require.Nil(t, sub[0].File)
	require.Nil(t, sub[1].File)
	require.NotNil(t, sub[2].File)
	require.Equal(t, "a/x.txt", sub[2].File.Path)

	deep, _ := listDir(t, st, fid, "a/b", 10)
	require.Equal(t, []string{"y.txt"}, treeNames(deep))
	require.NotNil(t, deep[0].File)
}

func TestListDirCarriesDirMissingSince(t *testing.T) {
	st, uid, fid := setup(t)
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("gone"), dirEntry("keep"))
	finish(t, st, fid, scan, true, tick())

	next := startScan(t, st, fid)
	apply(t, st, uid, fid, next, blobsOK, dirEntry("keep"))
	now := tick()
	require.Equal(t, int64(1), finish(t, st, fid, next, true, now))

	root, _ := listDir(t, st, fid, "", 10)
	require.Equal(t, []string{"gone/", "keep/"}, treeNames(root))
	require.NotNil(t, root[0].DirMissingSince)
	require.Equal(t, now, *root[0].DirMissingSince)
	require.Nil(t, root[1].DirMissingSince)
}

func TestListDirTruncatedFromDirs(t *testing.T) {
	t.Run("dirs alone", func(t *testing.T) {
		st, uid, fid := setup(t)
		scan := startScan(t, st, fid)
		apply(t, st, uid, fid, scan, blobsOK, dirEntry("d1"), dirEntry("d2"), dirEntry("d3"))
		finish(t, st, fid, scan, true, tick())

		two, truncated := listDir(t, st, fid, "", 2)
		require.True(t, truncated)
		require.Equal(t, []string{"d1/", "d2/"}, treeNames(two))

		three, truncated := listDir(t, st, fid, "", 3)
		require.False(t, truncated, "exactly at the limit")
		require.Equal(t, []string{"d1/", "d2/", "d3/"}, treeNames(three))
	})

	t.Run("dirs and files", func(t *testing.T) {
		st, uid, fid := setup(t)
		for _, p := range []string{"a.txt", "b.txt"} {
			rec(t, st, uid, fid, p, p)
		}
		scan := startScan(t, st, fid)
		apply(t, st, uid, fid, scan, blobsOK, dirEntry("d1"), dirEntry("d2"))
		finish(t, st, fid, scan, true, tick())

		three, truncated := listDir(t, st, fid, "", 3)
		require.True(t, truncated, "a file is still over the limit")
		require.Equal(t, []string{"d1/", "d2/", "a.txt"}, treeNames(three))

		four, truncated := listDir(t, st, fid, "", 4)
		require.False(t, truncated)
		require.Equal(t, []string{"d1/", "d2/", "a.txt", "b.txt"}, treeNames(four))
	})
}
