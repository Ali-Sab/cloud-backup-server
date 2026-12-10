package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/hextest"
)

var ctx = context.Background()

const testDay = int64(86_400_000)

// testClock gives each recorded version a distinct, rising time.
var testClock int64 = 1_000

func tick() int64 {
	testClock++
	return testClock
}

func newStore(t *testing.T) *Store {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "db.sqlite"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func user(t *testing.T, st *Store, amUID int64) *User {
	t.Helper()
	u, err := st.UpsertUser(ctx, "subject-"+strconv.FormatInt(amUID, 10), amUID, tick())
	require.NoError(t, err)
	return u
}

func folder(t *testing.T, st *Store, uid int64, name string) *Folder {
	t.Helper()
	f, err := st.CreateFolder(ctx, uid, name, tick())
	require.NoError(t, err)
	return f
}

// setup gives a store with one user and one folder.
func setup(t *testing.T) (*Store, int64, int64) {
	t.Helper()
	st := newStore(t)
	u := user(t, st, 1)
	return st, u.ID, folder(t, st, u.ID, "docs").ID
}

func shaOf(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func nv(uid, fid int64, path, content string) NewVersion {
	return NewVersion{
		UserID: uid, FolderID: fid, Path: path,
		SHA256: shaOf(content), Size: int64(len(content)),
		MtimeMs: 42, DeviceName: "laptop", Now: tick(),
	}
}

func rec(t *testing.T, st *Store, uid, fid int64, path, content string) *RecordResult {
	t.Helper()
	res, err := st.RecordVersion(ctx, nv(uid, fid, path, content))
	require.NoError(t, err)
	return res
}

func entry(path, content string) ScanEntry {
	return ScanEntry{Path: path, SHA256: shaOf(content), Size: int64(len(content)), MtimeMs: 42}
}

func blobsOK(string, int64) bool  { return true }
func blobsBad(string, int64) bool { return false }

func startScan(t *testing.T, st *Store, fid int64) int64 {
	t.Helper()
	id, err := st.StartScan(ctx, fid, tick())
	require.NoError(t, err)
	return id
}

func apply(t *testing.T, st *Store, uid, fid, scanID int64, blobOK func(string, int64) bool, entries ...ScanEntry) []ScanResult {
	t.Helper()
	res, err := st.ApplyScanEntries(ctx, uid, fid, scanID, "laptop", entries, tick(), blobOK)
	require.NoError(t, err)
	require.Len(t, res, len(entries))
	return res
}

func finish(t *testing.T, st *Store, fid, scanID int64, complete bool, now int64) int64 {
	t.Helper()
	n, err := st.FinishScan(ctx, fid, scanID, complete, now)
	require.NoError(t, err)
	return n
}

// count runs a query that returns one integer.
func count(t *testing.T, st *Store, query string, args ...any) int64 {
	t.Helper()
	var n int64
	require.NoError(t, st.db.QueryRow(query, args...).Scan(&n), query)
	return n
}

func rowCount(t *testing.T, st *Store, table string) int64 {
	t.Helper()
	return count(t, st, "SELECT COUNT(*) FROM "+table)
}

func rowCounts(t *testing.T, st *Store, tables ...string) map[string]int64 {
	t.Helper()
	out := map[string]int64{}
	for _, table := range tables {
		out[table] = rowCount(t, st, table)
	}
	return out
}

func nullInt(t *testing.T, st *Store, query string, args ...any) sql.NullInt64 {
	t.Helper()
	var n sql.NullInt64
	require.NoError(t, st.db.QueryRow(query, args...).Scan(&n), query)
	return n
}

func exec(t *testing.T, st *Store, query string, args ...any) {
	t.Helper()
	_, err := st.db.Exec(query, args...)
	require.NoError(t, err, query)
}

func missingSince(t *testing.T, st *Store, fileID int64) sql.NullInt64 {
	t.Helper()
	return nullInt(t, st, "SELECT missing_since FROM files WHERE id=?", fileID)
}

func lastSeen(t *testing.T, st *Store, fileID int64) sql.NullInt64 {
	t.Helper()
	return nullInt(t, st, "SELECT last_seen_scan_id FROM files WHERE id=?", fileID)
}

func getFile(t *testing.T, st *Store, fid int64, path string) *FileInfo {
	t.Helper()
	f, err := st.GetFile(ctx, fid, path)
	require.NoError(t, err)
	return f
}

func unrefBlobs(t *testing.T, st *Store, uid int64) []string {
	t.Helper()
	shas, err := st.DeleteUnreferencedBlobs(ctx, uid)
	require.NoError(t, err)
	slices.Sort(shas)
	return shas
}

func sortedSHAs(contents ...string) []string {
	var out []string
	for _, c := range contents {
		out = append(out, shaOf(c))
	}
	slices.Sort(out)
	return out
}

func trashFile(t *testing.T, st *Store, uid, fid int64, path string) int64 {
	t.Helper()
	id, err := st.TrashFile(ctx, uid, fid, path, tick())
	require.NoError(t, err)
	return id
}

func trashVersion(t *testing.T, st *Store, uid, fid, versionID int64, wantKind string) int64 {
	t.Helper()
	id, kind, err := st.TrashVersion(ctx, uid, fid, versionID, tick())
	require.NoError(t, err)
	require.Equal(t, wantKind, kind)
	return id
}

func trashFolder(t *testing.T, st *Store, uid, fid int64) int64 {
	t.Helper()
	id, err := st.TrashFolder(ctx, uid, fid, tick())
	require.NoError(t, err)
	return id
}

func purge(t *testing.T, st *Store, uid, trashID int64) {
	t.Helper()
	require.NoError(t, st.PurgeTrash(ctx, uid, trashID))
}

func paths(files []FileInfo) []string {
	out := []string{}
	for _, f := range files {
		out = append(out, f.Path)
	}
	return out
}

// ---- Open and migrations ----

func TestMigrations(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")

	st, err := Open(path)
	require.NoError(t, err)
	require.True(t, st.IsNew())
	require.Equal(t, int64(4), count(t, st, "PRAGMA user_version"))
	u := user(t, st, 1)
	require.NoError(t, st.Close())

	st, err = Open(path)
	require.NoError(t, err)
	require.False(t, st.IsNew())
	require.Equal(t, int64(4), count(t, st, "PRAGMA user_version"))
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM users WHERE id=?", u.ID), "data survives a reopen")

	exec(t, st, "PRAGMA user_version = 5")
	require.NoError(t, st.Close())

	_, err = Open(path)
	require.ErrorContains(t, err, "newer than this program")
}

func TestOpenSettings(t *testing.T) {
	st := newStore(t)
	require.Equal(t, 1, st.db.Stats().MaxOpenConnections)

	var mode string
	require.NoError(t, st.db.QueryRow("PRAGMA journal_mode").Scan(&mode))
	require.Equal(t, "wal", mode)
	for pragma, want := range map[string]int64{
		"foreign_keys": 1,
		"busy_timeout": 5000,
		"synchronous":  2, // FULL
		"temp_store":   2, // MEMORY
		"cache_size":   -2048,
	} {
		require.Equal(t, want, count(t, st, "PRAGMA "+pragma), pragma)
	}
}

// A tx must take the write lock at BEGIN, so a second writer cannot get in before its first statement.
func TestTxBeginsImmediate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	st, err := Open(path)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })

	other, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(0)")
	require.NoError(t, err)
	t.Cleanup(func() { _ = other.Close() })

	tx, err := st.db.BeginTx(ctx, nil)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback() }()

	_, err = other.Exec("CREATE TABLE probe (x INTEGER)")
	require.ErrorContains(t, err, "SQLITE_BUSY")
}

func TestSchemaIndexes(t *testing.T) {
	st, uid, fid := setup(t)
	require.Equal(t, int64(1), count(t, st,
		"SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='versions_restored_from' AND tbl_name='versions'"))

	rec(t, st, uid, fid, "a.txt", "one")
	_, err := st.db.Exec("INSERT INTO files(folder_id, path) VALUES(?, 'a.txt')", fid)
	require.ErrorContains(t, err, "UNIQUE", "two live files cannot share a path")
}

// ---- RecordVersion ----

func TestRecordVersionNewPath(t *testing.T) {
	st, uid, fid := setup(t)
	v := nv(uid, fid, "a.txt", "one")
	res, err := st.RecordVersion(ctx, v)
	require.NoError(t, err)
	require.Equal(t, 1, res.Version)
	require.True(t, res.Created)
	require.False(t, res.InBin)

	f := getFile(t, st, fid, "a.txt")
	require.Equal(t, res.FileID, f.ID)
	require.Equal(t, fid, f.FolderID)
	require.Equal(t, "a.txt", f.Path)
	require.Nil(t, f.MissingSince)
	require.Equal(t, VersionInfo{
		ID: res.VersionID, Version: 1, SHA256: shaOf("one"), Size: 3,
		MtimeMs: 42, CreatedAt: v.Now, DeviceName: "laptop",
	}, f.Current)
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM blobs WHERE user_id=? AND sha256=? AND size=3", uid, shaOf("one")))
}

func TestRecordVersionSameSHAIsNoOp(t *testing.T) {
	st, uid, fid := setup(t)
	first := rec(t, st, uid, fid, "a.txt", "one")
	before := rowCounts(t, st, "blobs", "files", "versions", "trash")

	again := rec(t, st, uid, fid, "a.txt", "one")
	require.Equal(t, &RecordResult{FileID: first.FileID, VersionID: first.VersionID, Version: 1}, again)
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions", "trash"))
}

func TestRecordVersionNewSHA(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, fid, "a.txt", "two")

	require.Equal(t, v1.FileID, v2.FileID)
	require.Greater(t, v2.VersionID, v1.VersionID)
	require.Equal(t, 2, v2.Version)
	require.True(t, v2.Created)
	require.False(t, v2.InBin)
	require.Equal(t, v2.VersionID, getFile(t, st, fid, "a.txt").Current.ID)
}

func TestRecordVersionGoingBackToOldContentAddsVersion(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	v3 := rec(t, st, uid, fid, "a.txt", "one")

	require.True(t, v3.Created)
	require.Equal(t, 3, v3.Version)
	require.False(t, v3.InBin)
	require.Equal(t, int64(2), rowCount(t, st, "blobs"))
}

func TestRecordVersionRestoredFrom(t *testing.T) {
	st, uid, fid := setup(t)
	other := rec(t, st, uid, fid, "other.txt", "other")
	v1 := rec(t, st, uid, fid, "a.txt", "one")

	foreign := nv(uid, fid, "a.txt", "two")
	foreign.RestoredFromVersionID = &other.VersionID
	_, err := st.RecordVersion(ctx, foreign)
	require.NoError(t, err)
	require.Nil(t, getFile(t, st, fid, "a.txt").Current.RestoredFromVersionID, "another file's version")

	own := nv(uid, fid, "a.txt", "three")
	own.RestoredFromVersionID = &v1.VersionID
	_, err = st.RecordVersion(ctx, own)
	require.NoError(t, err)
	got := getFile(t, st, fid, "a.txt").Current.RestoredFromVersionID
	require.NotNil(t, got)
	require.Equal(t, v1.VersionID, *got)

	// On a new file, no earlier version can belong to it.
	fresh := nv(uid, fid, "new.txt", "new")
	fresh.RestoredFromVersionID = &v1.VersionID
	_, err = st.RecordVersion(ctx, fresh)
	require.NoError(t, err)
	require.Nil(t, getFile(t, st, fid, "new.txt").Current.RestoredFromVersionID)
}

func TestRecordVersionBlobSizeMismatch(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")
	before := rowCounts(t, st, "blobs", "files", "versions")

	for _, path := range []string{"a.txt", "new.txt"} {
		bad := nv(uid, fid, path, "one")
		bad.Size = 99
		_, err := st.RecordVersion(ctx, bad)
		require.ErrorIs(t, err, ErrBlobSize, path)
		require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"), path)
	}
	require.Equal(t, int64(3), count(t, st, "SELECT size FROM blobs WHERE sha256=?", shaOf("one")))
}

func TestRecordVersionScanID(t *testing.T) {
	st, uid, fid := setup(t)
	res := rec(t, st, uid, fid, "a.txt", "one")
	require.False(t, lastSeen(t, st, res.FileID).Valid)

	for _, content := range []string{"two", "two"} { // new version, then same sha
		scan := startScan(t, st, fid)
		v := nv(uid, fid, "a.txt", content)
		v.ScanID = &scan
		_, err := st.RecordVersion(ctx, v)
		require.NoError(t, err)
		require.Equal(t, sql.NullInt64{Int64: scan, Valid: true}, lastSeen(t, st, res.FileID))
	}

	kept := lastSeen(t, st, res.FileID)
	rec(t, st, uid, fid, "a.txt", "two")
	require.Equal(t, kept, lastSeen(t, st, res.FileID), "nil ScanID keeps the value")
	rec(t, st, uid, fid, "a.txt", "three")
	require.Equal(t, kept, lastSeen(t, st, res.FileID), "nil ScanID keeps the value")
}

func TestRecordVersionClearsMissingLabel(t *testing.T) {
	for name, content := range map[string]string{"same sha": "one", "new sha": "two"} {
		t.Run(name, func(t *testing.T) {
			st, uid, fid := setup(t)
			res := rec(t, st, uid, fid, "a.txt", "one")
			require.Equal(t, int64(1), finish(t, st, fid, startScan(t, st, fid), true, tick()))
			require.True(t, missingSince(t, st, res.FileID).Valid)

			rec(t, st, uid, fid, "a.txt", content)
			require.False(t, missingSince(t, st, res.FileID).Valid)
		})
	}
}

func TestRecordVersionAtBinnedPath(t *testing.T) {
	st, uid, fid := setup(t)
	old := rec(t, st, uid, fid, "a.txt", "one")
	trashFile(t, st, uid, fid, "a.txt")

	fresh := rec(t, st, uid, fid, "a.txt", "two")
	require.NotEqual(t, old.FileID, fresh.FileID)
	require.Equal(t, 1, fresh.Version)
	require.True(t, fresh.Created)
	require.True(t, fresh.InBin)

	next := rec(t, st, uid, fid, "a.txt", "three")
	require.False(t, next.InBin, "a live file exists, and it has no binned version")
}

func TestVersionNumbersAreNotReused(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, fid, "a.txt", "two")
	purge(t, st, uid, trashVersion(t, st, uid, fid, v2.VersionID, "version"))

	require.Equal(t, 3, rec(t, st, uid, fid, "a.txt", "three").Version)
}

// ---- Trash then purge: the only way to delete ----

func TestTrashThenPurgeVersionsAndFile(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, fid, "a.txt", "two")

	id := trashVersion(t, st, uid, fid, v2.VersionID, "version")
	require.Equal(t, v1.VersionID, getFile(t, st, fid, "a.txt").Current.ID)
	purge(t, st, uid, id)
	require.Equal(t, int64(0), count(t, st, "SELECT COUNT(*) FROM versions WHERE id=?", v2.VersionID))
	require.Equal(t, int64(1), rowCount(t, st, "versions"))

	id = trashVersion(t, st, uid, fid, v1.VersionID, "file")
	_, err := st.GetFile(ctx, fid, "a.txt")
	require.ErrorIs(t, err, ErrNotFound)
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM files WHERE id=? AND trash_id=?", v1.FileID, id))
	purge(t, st, uid, id)
	require.Equal(t, int64(0), rowCount(t, st, "files"))
	require.Equal(t, int64(0), rowCount(t, st, "trash"))

	require.Equal(t, sortedSHAs("one", "two"), unrefBlobs(t, st, uid))
	require.Equal(t, int64(0), rowCount(t, st, "blobs"))
}

func TestSharedBlobSurvivesPurge(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "same")
	rec(t, st, uid, fid, "b.txt", "same")

	purge(t, st, uid, trashFile(t, st, uid, fid, "a.txt"))
	require.Empty(t, unrefBlobs(t, st, uid))
	require.Equal(t, int64(1), rowCount(t, st, "blobs"))

	_, err := st.db.Exec("DELETE FROM blobs WHERE user_id=? AND sha256=?", uid, shaOf("same"))
	require.ErrorContains(t, err, "FOREIGN KEY")
}

func TestDeleteUnreferencedBlobsIsPerUser(t *testing.T) {
	st, a, fa := setup(t)
	b := user(t, st, 2).ID
	fb := folder(t, st, b, "b").ID
	rec(t, st, a, fa, "x", "same")
	rec(t, st, b, fb, "x", "same")
	purge(t, st, a, trashFile(t, st, a, fa, "x"))
	purge(t, st, b, trashFile(t, st, b, fb, "x"))

	require.Equal(t, sortedSHAs("same"), unrefBlobs(t, st, a))
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM blobs WHERE user_id=?", b))
}

func TestListBlobs(t *testing.T) {
	st, a, fa := setup(t)
	b := user(t, st, 2).ID
	fb := folder(t, st, b, "b").ID
	rec(t, st, b, fb, "z", "zz")
	rec(t, st, a, fa, "x", "x")
	rec(t, st, a, fa, "y", "yyy")

	type row struct {
		user int64
		sha  string
		size int64
	}
	var got []row
	require.NoError(t, st.ListBlobs(ctx, func(u int64, sha string, size int64) error {
		got = append(got, row{u, sha, size})
		return nil
	}))
	want := []row{{a, shaOf("x"), 1}, {a, shaOf("yyy"), 3}}
	if want[0].sha > want[1].sha {
		want[0], want[1] = want[1], want[0]
	}
	require.Equal(t, append(want, row{b, shaOf("zz"), 2}), got)

	boom := errors.New("boom")
	calls := 0
	err := st.ListBlobs(ctx, func(int64, string, int64) error {
		calls++
		return boom
	})
	require.ErrorIs(t, err, boom)
	require.Equal(t, 1, calls)
	require.Equal(t, int64(3), rowCount(t, st, "blobs"), "the connection is free again")
}

func TestVersionsUsingBlob(t *testing.T) {
	st, uid, fid := setup(t)
	binnedFolder := folder(t, st, uid, "second").ID
	other := user(t, st, 2).ID
	otherFolder := folder(t, st, other, "o").ID

	vb := rec(t, st, uid, fid, "b.txt", "same")
	rec(t, st, uid, fid, "b.txt", "newer")
	rec(t, st, uid, fid, "a.txt", "same")
	rec(t, st, uid, fid, "c.txt", "same")
	rec(t, st, uid, binnedFolder, "d.txt", "same")
	rec(t, st, other, otherFolder, "e.txt", "same")

	trashVersion(t, st, uid, fid, vb.VersionID, "version")
	trashFile(t, st, uid, fid, "c.txt")
	trashFolder(t, st, uid, binnedFolder)

	got, err := st.VersionsUsingBlob(ctx, uid, shaOf("same"))
	require.NoError(t, err)
	require.Equal(t, []BlobUse{
		{FolderID: fid, Path: "a.txt", Version: 1, InBin: false},
		{FolderID: fid, Path: "b.txt", Version: 1, InBin: true},
		{FolderID: fid, Path: "c.txt", Version: 1, InBin: true},
		{FolderID: binnedFolder, Path: "d.txt", Version: 1, InBin: true},
	}, got)
}

func TestFileAndVersionReads(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, fid, "a.txt", "two")

	_, err := st.GetFile(ctx, fid, "missing.txt")
	require.ErrorIs(t, err, ErrNotFound)
	_, err = st.GetFile(ctx, other, "a.txt")
	require.ErrorIs(t, err, ErrNotFound)

	versions, err := st.ListVersions(ctx, v1.FileID)
	require.NoError(t, err)
	require.Len(t, versions, 2)
	require.Equal(t, []int64{v2.VersionID, v1.VersionID}, []int64{versions[0].ID, versions[1].ID})
	require.Equal(t, shaOf("one"), versions[1].SHA256)

	info, path, err := st.GetVersion(ctx, fid, v1.VersionID)
	require.NoError(t, err)
	require.Equal(t, "a.txt", path)
	require.Equal(t, versions[1], *info)

	_, _, err = st.GetVersion(ctx, other, v1.VersionID)
	require.ErrorIs(t, err, ErrNotFound)
	_, _, err = st.GetVersion(ctx, fid, v2.VersionID+100)
	require.ErrorIs(t, err, ErrNotFound)

	trashVersion(t, st, uid, fid, v1.VersionID, "version")
	_, _, err = st.GetVersion(ctx, fid, v1.VersionID)
	require.ErrorIs(t, err, ErrNotFound)
	versions, err = st.ListVersions(ctx, v1.FileID)
	require.NoError(t, err)
	require.Len(t, versions, 1)
}

func TestReadsHideBinnedFolderAndFile(t *testing.T) {
	for _, kind := range []string{"file", "folder"} {
		t.Run(kind, func(t *testing.T) {
			st, uid, fid := setup(t)
			res := rec(t, st, uid, fid, "a.txt", "one")
			if kind == "file" {
				trashFile(t, st, uid, fid, "a.txt")
			} else {
				trashFolder(t, st, uid, fid)
			}

			_, err := st.GetFile(ctx, fid, "a.txt")
			require.ErrorIs(t, err, ErrNotFound)
			_, _, err = st.GetVersion(ctx, fid, res.VersionID)
			require.ErrorIs(t, err, ErrNotFound)

			versions, err := st.ListVersions(ctx, res.FileID)
			require.NoError(t, err)
			require.NotNil(t, versions)
			require.Empty(t, versions)

			entries, truncated, err := st.ListDir(ctx, fid, "", 10)
			require.NoError(t, err)
			require.Empty(t, entries)
			require.False(t, truncated)

			files, err := st.ListFiles(ctx, fid, "", 10)
			require.NoError(t, err)
			require.Empty(t, files)
			files, err = st.SearchFiles(ctx, fid, "a", 10)
			require.NoError(t, err)
			require.Empty(t, files)

			history, err := st.History(ctx, uid, 0, 0, 10)
			require.NoError(t, err)
			require.Empty(t, history)
		})
	}
}

// ---- IDs ----

func TestIDsAreNeverReused(t *testing.T) {
	t.Run("users", func(t *testing.T) {
		st := newStore(t)
		old := user(t, st, 1).ID
		exec(t, st, "DELETE FROM users WHERE id=?", old)
		require.Greater(t, user(t, st, 2).ID, old)
	})
	t.Run("sessions", func(t *testing.T) {
		st := newStore(t)
		u := user(t, st, 1)
		old := newSession(t, st, u.ID, "web", "h1").ID
		exec(t, st, "DELETE FROM sessions WHERE id=?", old)
		require.Greater(t, newSession(t, st, u.ID, "web", "h2").ID, old)
	})
	t.Run("device grants", func(t *testing.T) {
		st := newStore(t)
		u := user(t, st, 1)
		old := newGrant(t, st, u.ID, "a1")
		exec(t, st, "DELETE FROM device_grants WHERE id=?", old)
		require.Greater(t, newGrant(t, st, u.ID, "a2"), old)
	})
	t.Run("folders", func(t *testing.T) {
		st, uid, fid := setup(t)
		exec(t, st, "DELETE FROM folders WHERE id=?", fid)
		require.Greater(t, folder(t, st, uid, "again").ID, fid)
	})
	t.Run("files and versions", func(t *testing.T) {
		st, uid, fid := setup(t)
		old := rec(t, st, uid, fid, "a.txt", "one")
		exec(t, st, "DELETE FROM files WHERE id=?", old.FileID) // cascades to its version
		require.Equal(t, int64(0), rowCount(t, st, "versions"))
		fresh := rec(t, st, uid, fid, "a.txt", "one")
		require.Greater(t, fresh.FileID, old.FileID)
		require.Greater(t, fresh.VersionID, old.VersionID)
	})
	t.Run("scans", func(t *testing.T) {
		st, _, fid := setup(t)
		old := startScan(t, st, fid)
		exec(t, st, "DELETE FROM scans WHERE id=?", old)
		require.Greater(t, startScan(t, st, fid), old)
	})
	t.Run("trash", func(t *testing.T) {
		st, uid, fid := setup(t)
		old := trashFolder(t, st, uid, fid)
		purge(t, st, uid, old)
		require.Greater(t, trashFolder(t, st, uid, folder(t, st, uid, "again").ID), old)
	})
}

// ---- Scans ----

func TestCompleteScanLabelsUnseenFiles(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	b := rec(t, st, uid, fid, "b.txt", "bee")
	before := rowCounts(t, st, "blobs", "files", "versions", "trash")

	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, entry("b.txt", "bee"))
	now := tick()
	require.Equal(t, int64(1), finish(t, st, fid, scan, true, now))

	require.Equal(t, sql.NullInt64{Int64: now, Valid: true}, missingSince(t, st, a.FileID))
	require.False(t, missingSince(t, st, b.FileID).Valid)
	f := getFile(t, st, fid, "a.txt")
	require.NotNil(t, f.MissingSince)
	require.Equal(t, now, *f.MissingSince)
	versions, err := st.ListVersions(ctx, a.FileID)
	require.NoError(t, err)
	require.Len(t, versions, 2)
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions", "trash"))

	// A later scan keeps the first label time and does not count the file again.
	require.Equal(t, int64(0), finish(t, st, fid, func() int64 {
		s := startScan(t, st, fid)
		apply(t, st, uid, fid, s, blobsOK, entry("b.txt", "bee"))
		return s
	}(), true, tick()))
	require.Equal(t, now, missingSince(t, st, a.FileID).Int64)
}

func TestCompleteScanIsLimitedToItsFolder(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	kept := rec(t, st, uid, other, "a.txt", "one")

	require.Equal(t, int64(0), finish(t, st, fid, startScan(t, st, fid), true, tick()))
	require.False(t, missingSince(t, st, kept.FileID).Valid)
}

func TestOlderScanDoesNotLabelFileSeenByNewerScan(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	older := startScan(t, st, fid)
	newer := startScan(t, st, fid)
	apply(t, st, uid, fid, newer, blobsOK, entry("a.txt", "one"))

	require.Equal(t, int64(0), finish(t, st, fid, older, true, tick()))
	require.False(t, missingSince(t, st, a.FileID).Valid)
}

func TestRecordDuringScanCountsAsSeen(t *testing.T) {
	st, uid, fid := setup(t)
	scan := startScan(t, st, fid)
	v := nv(uid, fid, "a.txt", "one")
	v.ScanID = &scan
	res, err := st.RecordVersion(ctx, v)
	require.NoError(t, err)

	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()))
	require.False(t, missingSince(t, st, res.FileID).Valid)
}

func TestIncompleteScanLabelsNothing(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	scan := startScan(t, st, fid)

	require.Equal(t, int64(0), finish(t, st, fid, scan, false, tick()))
	require.False(t, missingSince(t, st, a.FileID).Valid)
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM scans WHERE id=? AND complete=0 AND finished_at IS NOT NULL", scan))
}

func TestScanUnchangedClearsLabel(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	finish(t, st, fid, startScan(t, st, fid), true, tick())
	require.True(t, missingSince(t, st, a.FileID).Valid)

	scan := startScan(t, st, fid)
	var asked []string
	res := apply(t, st, uid, fid, scan, func(sha string, size int64) bool {
		asked = append(asked, sha)
		return size == 3
	}, entry("a.txt", "one"))

	require.Equal(t, ScanResult{Path: "a.txt", Status: "unchanged"}, res[0])
	require.Equal(t, []string{shaOf("one")}, asked)
	require.False(t, missingSince(t, st, a.FileID).Valid)
	require.Equal(t, scan, lastSeen(t, st, a.FileID).Int64)
	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()))
	require.Equal(t, int64(1), rowCount(t, st, "versions"))
}

func TestScanRenameIsLinked(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	scan := startScan(t, st, fid)

	e := entry("b.txt", "one")
	e.MtimeMs = 77
	now := tick()
	res, err := st.ApplyScanEntries(ctx, uid, fid, scan, "desktop", []ScanEntry{e}, now, blobsOK)
	require.NoError(t, err)
	require.Equal(t, []ScanResult{{Path: "b.txt", Status: "linked"}}, res)

	b := getFile(t, st, fid, "b.txt")
	require.Equal(t, 1, b.Current.Version)
	require.Equal(t, shaOf("one"), b.Current.SHA256)
	require.Equal(t, int64(77), b.Current.MtimeMs)
	require.Equal(t, now, b.Current.CreatedAt)
	require.Equal(t, "desktop", b.Current.DeviceName)
	require.Equal(t, a.FileID, getFile(t, st, fid, "a.txt").ID, "A still exists")

	require.Equal(t, int64(1), finish(t, st, fid, scan, true, tick()), "only A is missing")
	require.True(t, missingSince(t, st, a.FileID).Valid)
	require.False(t, missingSince(t, st, b.ID).Valid)
}

func TestScanLinkedKeepsRestoredFrom(t *testing.T) {
	st, uid, fid := setup(t)
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")

	e := entry("a.txt", "one")
	e.RestoredFromVersionID = &v1.VersionID
	res := apply(t, st, uid, fid, startScan(t, st, fid), blobsOK, e)
	require.Equal(t, "linked", res[0].Status)

	cur := getFile(t, st, fid, "a.txt").Current
	require.Equal(t, 3, cur.Version)
	require.NotNil(t, cur.RestoredFromVersionID)
	require.Equal(t, v1.VersionID, *cur.RestoredFromVersionID)
}

func TestScanUploadCases(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	before := rowCounts(t, st, "blobs", "files", "versions", "trash")

	wrongSize := entry("size.txt", "one")
	wrongSize.Size = 99

	cases := []struct {
		name   string
		blobOK func(string, int64) bool
		entry  ScanEntry
	}{
		{"unknown sha at a new path", blobsOK, entry("new.txt", "unknown")},
		{"unknown sha at a live path", blobsOK, entry("a.txt", "unknown")},
		{"current sha but bad blob file", blobsBad, entry("a.txt", "one")},
		{"known sha but bad blob file", blobsBad, entry("copy.txt", "one")},
		// blobsOK says the file is on disk; there is no blobs row.
		{"blob file without a row", blobsOK, entry("disk.txt", "only on disk")},
		{"blob row with another size", blobsOK, wrongSize},
	}
	scan := startScan(t, st, fid)
	for _, c := range cases {
		res := apply(t, st, uid, fid, scan, c.blobOK, c.entry)
		require.Equal(t, ScanResult{Path: c.entry.Path, Status: "upload"}, res[0], c.name)
		require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions", "trash"), c.name)
	}
	require.Equal(t, a.VersionID, getFile(t, st, fid, "a.txt").Current.ID)
}

// A file that waits for an upload is present on the PC, so it is not missing.
func TestScanUploadMarksLiveFileSeen(t *testing.T) {
	st, uid, fid := setup(t)
	a := rec(t, st, uid, fid, "a.txt", "one")
	finish(t, st, fid, startScan(t, st, fid), true, tick())

	scan := startScan(t, st, fid)
	res := apply(t, st, uid, fid, scan, blobsOK, entry("a.txt", "changed"))
	require.Equal(t, "upload", res[0].Status)
	require.False(t, missingSince(t, st, a.FileID).Valid)
	require.Equal(t, scan, lastSeen(t, st, a.FileID).Int64)
	require.Equal(t, int64(0), finish(t, st, fid, scan, true, tick()))
}

func TestScanResultsKeepEntryOrder(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")

	res := apply(t, st, uid, fid, startScan(t, st, fid), blobsOK,
		entry("z.txt", "unknown"), entry("a.txt", "one"), entry("m.txt", "one"))
	require.Equal(t, []ScanResult{
		{Path: "z.txt", Status: "upload"},
		{Path: "a.txt", Status: "unchanged"},
		{Path: "m.txt", Status: "linked"},
	}, res)
}

func TestScanBatchIsAtomic(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")
	scan := startScan(t, st, fid)
	before := rowCounts(t, st, "blobs", "files", "versions")
	exec(t, st, "CREATE TRIGGER fail_insert BEFORE INSERT ON files WHEN NEW.path='boom' BEGIN SELECT RAISE(ABORT, 'boom'); END")

	_, err := st.ApplyScanEntries(ctx, uid, fid, scan, "laptop",
		[]ScanEntry{entry("ok.txt", "one"), entry("boom", "one")}, tick(), blobsOK)
	require.ErrorContains(t, err, "boom")
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"))
}

func TestClosedScans(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	a := rec(t, st, uid, fid, "a.txt", "one")

	done := startScan(t, st, fid)
	finish(t, st, fid, done, false, tick())
	otherScan := startScan(t, st, other)
	before := rowCounts(t, st, "blobs", "files", "versions")

	for name, scan := range map[string]int64{"finished": done, "other folder": otherScan, "unknown": otherScan + 100} {
		_, err := st.ApplyScanEntries(ctx, uid, fid, scan, "laptop", []ScanEntry{entry("b.txt", "one")}, tick(), blobsOK)
		require.ErrorIs(t, err, ErrScanClosed, name)
		_, err = st.FinishScan(ctx, fid, scan, true, tick())
		require.ErrorIs(t, err, ErrScanClosed, name)
	}
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"))
	require.False(t, missingSince(t, st, a.FileID).Valid)

	// The wrong-folder calls did not close the other scan.
	finish(t, st, other, otherScan, false, tick())
}

// ---- Isolation ----

func TestUserIsolation(t *testing.T) {
	st, a, fa := setup(t)
	b := user(t, st, 2).ID
	fb := folder(t, st, b, "b").ID
	rec(t, st, a, fa, "a.txt", "secret")

	res := apply(t, st, b, fb, startScan(t, st, fb), blobsOK, entry("a.txt", "secret"))
	require.Equal(t, "upload", res[0].Status, "no link across users")
	require.False(t, res[0].InBin)

	_, err := st.GetFolder(ctx, b, fa)
	require.ErrorIs(t, err, ErrNotFound)

	scanA := startScan(t, st, fa)
	before := rowCounts(t, st, "blobs", "files", "versions")
	_, err = st.RecordVersion(ctx, nv(b, fa, "evil.txt", "evil"))
	require.ErrorIs(t, err, ErrNotFound)
	_, err = st.ApplyScanEntries(ctx, b, fa, scanA, "laptop", []ScanEntry{entry("evil.txt", "secret")}, tick(), blobsOK)
	require.ErrorIs(t, err, ErrNotFound)
	require.Equal(t, before, rowCounts(t, st, "blobs", "files", "versions"))

	folders, err := st.ListFolders(ctx, b)
	require.NoError(t, err)
	require.Len(t, folders, 1)
	require.Equal(t, fb, folders[0].ID)

	for _, fid := range []int64{0, fa} {
		history, err := st.History(ctx, b, fid, 0, 10)
		require.NoError(t, err)
		require.Empty(t, history)
	}
}

// ---- Folders ----

func TestCreateGetRenameFolder(t *testing.T) {
	st := newStore(t)
	a := user(t, st, 1).ID
	b := user(t, st, 2).ID
	f, err := st.CreateFolder(ctx, a, "docs", 555)
	require.NoError(t, err)
	require.Equal(t, Folder{ID: f.ID, UserID: a, Name: "docs", CreatedAt: 555}, *f)
	require.Positive(t, f.ID)

	got, err := st.GetFolder(ctx, a, f.ID)
	require.NoError(t, err)
	require.Equal(t, f, got)
	got, err = st.GetFolderByID(ctx, f.ID)
	require.NoError(t, err)
	require.Equal(t, f, got)
	_, err = st.GetFolderByID(ctx, f.ID+100)
	require.ErrorIs(t, err, ErrNotFound)

	require.ErrorIs(t, st.RenameFolder(ctx, b, f.ID, "stolen"), ErrNotFound)
	require.NoError(t, st.RenameFolder(ctx, a, f.ID, "renamed"))
	got, err = st.GetFolder(ctx, a, f.ID)
	require.NoError(t, err)
	require.Equal(t, "renamed", got.Name)

	trashFolder(t, st, a, f.ID)
	_, err = st.GetFolderByID(ctx, f.ID)
	require.ErrorIs(t, err, ErrNotFound)
	require.ErrorIs(t, st.RenameFolder(ctx, a, f.ID, "again"), ErrInBin)
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM folders WHERE id=? AND name='renamed'", f.ID))

	// Another user must not learn that the folder is in the bin.
	_, err = st.GetFolder(ctx, b, f.ID)
	require.ErrorIs(t, err, ErrNotFound)
	require.ErrorIs(t, st.RenameFolder(ctx, b, f.ID, "stolen"), ErrNotFound)
}

func TestListFolders(t *testing.T) {
	st, uid, fid := setup(t)
	emptyID := folder(t, st, uid, "empty").ID

	rec(t, st, uid, fid, "a.txt", "a long old version")
	rec(t, st, uid, fid, "a.txt", "12345")
	rec(t, st, uid, fid, "b.txt", "123")
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, entry("a.txt", "12345"))
	finish(t, st, fid, scan, true, tick())
	last := nv(uid, fid, "c.txt", "1234567")
	_, err := st.RecordVersion(ctx, last)
	require.NoError(t, err)

	got, err := st.ListFolders(ctx, uid)
	require.NoError(t, err)
	require.Len(t, got, 2)

	require.Equal(t, fid, got[0].ID)
	require.Equal(t, "docs", got[0].Name)
	require.Equal(t, uid, got[0].UserID)
	require.Equal(t, int64(3), got[0].FileCount)
	require.Equal(t, int64(15), got[0].TotalBytes, "current versions only")
	require.Equal(t, int64(1), got[0].MissingCount)
	require.NotNil(t, got[0].LastBackupAt)
	require.Equal(t, last.Now, *got[0].LastBackupAt)

	require.Equal(t, emptyID, got[1].ID)
	require.Zero(t, got[1].FileCount)
	require.Zero(t, got[1].TotalBytes)
	require.Zero(t, got[1].MissingCount)
	require.Nil(t, got[1].LastBackupAt)
}

// ---- Users ----

func TestUpsertUser(t *testing.T) {
	st := newStore(t)
	first, err := st.UpsertUser(ctx, "alice", 10, 100)
	require.NoError(t, err)
	require.Equal(t, User{ID: first.ID, AMUID: 10, Subject: "alice", AccountID: first.AccountID, CreatedAt: 100}, *first)

	renamed, err := st.UpsertUser(ctx, "alicia", 10, 200)
	require.NoError(t, err)
	require.Equal(t, User{ID: first.ID, AMUID: 10, Subject: "alicia", AccountID: first.AccountID, CreatedAt: 100}, *renamed)
	require.Equal(t, int64(1), rowCount(t, st, "users"))
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM users WHERE subject='alicia'"))

	second, err := st.UpsertUser(ctx, "alicia", 11, 300)
	require.NoError(t, err)
	require.NotEqual(t, first.ID, second.ID)
	require.Equal(t, int64(2), rowCount(t, st, "users"))
}

func TestUserIdentity(t *testing.T) {
	st := newStore(t)
	u := user(t, st, 1)
	sub, accountID, err := st.UserIdentity(ctx, u.ID)
	require.NoError(t, err)
	require.Equal(t, "subject-1", sub)
	require.Regexp(t, hextest.ID32, accountID)
	require.Equal(t, u.AccountID, accountID)

	_, err = st.UpsertUser(ctx, "renamed", 1, tick())
	require.NoError(t, err)
	sub, afterRename, err := st.UserIdentity(ctx, u.ID)
	require.NoError(t, err)
	require.Equal(t, "renamed", sub)
	require.Equal(t, accountID, afterRename)

	_, _, err = st.UserIdentity(ctx, 999)
	require.ErrorIs(t, err, ErrNotFound)
}

// ---- Sessions ----

const farFuture = int64(1) << 50

func newSession(t *testing.T, st *Store, uid int64, kind, hash string) *Session {
	t.Helper()
	s, err := st.CreateSession(ctx, uid, kind, "dev-"+hash, hash, "refresh-"+hash, 500, 1000, farFuture)
	require.NoError(t, err)
	return s
}

func requireSessionExists(t *testing.T, st *Store, id int64, want bool) {
	t.Helper()
	n := count(t, st, "SELECT COUNT(*) FROM sessions WHERE id=?", id)
	require.Equal(t, want, n == 1, "session %d", id)
}

func TestCreateAndGetSession(t *testing.T) {
	st := newStore(t)
	u := user(t, st, 77)
	got, err := st.CreateSession(ctx, u.ID, "device", "my pc", "hash1", "refresh", 111, 222, 333)
	require.NoError(t, err)
	require.NotEmpty(t, u.AccountID)
	want := Session{
		ID: got.ID, UserID: u.ID, AMUID: 77, Subject: u.Subject, AccountID: u.AccountID, Kind: "device", DeviceName: "my pc",
		CreatedAt: 222, LastUsedAt: 222, ExpiresAt: 333, AMCheckedAt: 111,
	}
	require.Equal(t, want, *got)

	read, err := st.GetSessionByTokenHash(ctx, "hash1", 332)
	require.NoError(t, err)
	require.Equal(t, want, *read)

	_, err = st.GetSessionByTokenHash(ctx, "hash1", 333)
	require.ErrorIs(t, err, ErrNotFound, "expired at expires_at")
	_, err = st.GetSessionByTokenHash(ctx, "hash1", 1000)
	require.ErrorIs(t, err, ErrNotFound)
	_, err = st.GetSessionByTokenHash(ctx, "unknown", 0)
	require.ErrorIs(t, err, ErrNotFound)

	_, err = st.CreateSession(ctx, u.ID, "web", "", "hash1", "r", 1, 2, 3)
	require.Error(t, err, "token hashes are unique")
	_, err = st.CreateSession(ctx, u.ID, "admin", "", "hash2", "r", 1, 2, 3)
	require.Error(t, err, "unknown kind")
}

func TestTouchAndDeleteSession(t *testing.T) {
	st := newStore(t)
	a := user(t, st, 1)
	b := user(t, st, 2)
	s := newSession(t, st, a.ID, "web", "h1")
	keep := newSession(t, st, a.ID, "web", "h2")

	require.NoError(t, st.TouchSession(ctx, s.ID, 5000, 9000))
	got, err := st.GetSessionByTokenHash(ctx, "h1", 5000)
	require.NoError(t, err)
	require.Equal(t, int64(5000), got.LastUsedAt)
	require.Equal(t, int64(9000), got.ExpiresAt)
	require.Equal(t, s.CreatedAt, got.CreatedAt)
	require.Equal(t, s.AMCheckedAt, got.AMCheckedAt)

	require.ErrorIs(t, st.DeleteSession(ctx, b.ID, s.ID), ErrNotFound)
	requireSessionExists(t, st, s.ID, true)

	require.NoError(t, st.DeleteSession(ctx, a.ID, s.ID))
	requireSessionExists(t, st, s.ID, false)
	require.ErrorIs(t, st.DeleteSession(ctx, a.ID, s.ID), ErrNotFound)
	require.ErrorIs(t, st.TouchSession(ctx, s.ID, 1, 2), ErrNotFound)

	require.NoError(t, st.DeleteSessionByID(ctx, s.ID), "a missing session is not an error")
	requireSessionExists(t, st, keep.ID, true)
	require.NoError(t, st.DeleteSessionByID(ctx, keep.ID))
	requireSessionExists(t, st, keep.ID, false)
}

func TestListDeviceSessions(t *testing.T) {
	st := newStore(t)
	a := user(t, st, 1)
	b := user(t, st, 2)
	d1 := newSession(t, st, a.ID, "device", "d1")
	d2 := newSession(t, st, a.ID, "device", "d2")
	d3 := newSession(t, st, a.ID, "device", "d3")
	newSession(t, st, a.ID, "web", "w1")
	newSession(t, st, b.ID, "device", "b1")
	require.NoError(t, st.TouchSession(ctx, d1.ID, 3000, farFuture))
	require.NoError(t, st.TouchSession(ctx, d2.ID, 2000, farFuture))
	require.NoError(t, st.TouchSession(ctx, d3.ID, 2000, farFuture))

	got, err := st.ListDeviceSessions(ctx, a.ID)
	require.NoError(t, err)
	require.Len(t, got, 3)
	require.Equal(t, []int64{d1.ID, d3.ID, d2.ID}, []int64{got[0].ID, got[1].ID, got[2].ID})
	want := *d1
	want.LastUsedAt = 3000
	require.Equal(t, want, got[0])
}

func TestSessionChecks(t *testing.T) {
	st := newStore(t)
	u := user(t, st, 9)
	s1 := newSession(t, st, u.ID, "web", "h1")
	s2 := newSession(t, st, u.ID, "device", "h2")
	s3 := newSession(t, st, u.ID, "web", "h3")
	require.NoError(t, st.MarkSessionChecked(ctx, s1.ID, 300))
	require.NoError(t, st.MarkSessionChecked(ctx, s2.ID, 100))
	require.NoError(t, st.MarkSessionChecked(ctx, s3.ID, 100))

	got, err := st.ListSessionChecks(ctx, 2)
	require.NoError(t, err)
	require.Equal(t, []SessionCheck{
		{ID: s2.ID, UserID: u.ID, AMUID: 9, AMCheckedAt: 100, Kind: "device", AMRefreshToken: "refresh-h2"},
		{ID: s3.ID, UserID: u.ID, AMUID: 9, AMCheckedAt: 100, Kind: "web", AMRefreshToken: "refresh-h3"},
	}, got)

	require.NoError(t, st.SaveSessionRefreshToken(ctx, s2.ID, "rotated"))
	got, err = st.ListSessionChecks(ctx, 10)
	require.NoError(t, err)
	require.Len(t, got, 3)
	require.Equal(t, s2.ID, got[0].ID)
	require.Equal(t, "rotated", got[0].AMRefreshToken)
	require.Equal(t, int64(100), got[0].AMCheckedAt, "saving a token does not mark a check")
	require.Equal(t, "refresh-h3", got[1].AMRefreshToken)

	require.NoError(t, st.DeleteSessionByID(ctx, s2.ID))
	require.ErrorIs(t, st.SaveSessionRefreshToken(ctx, s2.ID, "x"), ErrNotFound)
	require.ErrorIs(t, st.MarkSessionChecked(ctx, s2.ID, 1), ErrNotFound)
}

func TestRevokeSubject(t *testing.T) {
	st := newStore(t)
	u1, err := st.UpsertUser(ctx, "alice", 1, 1)
	require.NoError(t, err)
	u2, err := st.UpsertUser(ctx, "alice", 2, 1)
	require.NoError(t, err)
	other, err := st.UpsertUser(ctx, "bob", 3, 1)
	require.NoError(t, err)

	fid := folder(t, st, u1.ID, "docs").ID
	rec(t, st, u1.ID, fid, "a.txt", "one")
	newSession(t, st, u1.ID, "web", "h1")
	newSession(t, st, u2.ID, "device", "h2")
	keep := newSession(t, st, other.ID, "web", "h3")
	newGrant(t, st, u1.ID, "a1")
	newGrant(t, st, u2.ID, "a2")
	keepGrant := newGrant(t, st, other.ID, "a3")
	data := rowCounts(t, st, "users", "folders", "files", "versions", "blobs", "trash")

	n, err := st.RevokeSubject(ctx, "alice")
	require.NoError(t, err)
	require.Equal(t, int64(2), n)
	require.Equal(t, int64(1), rowCount(t, st, "sessions"))
	requireSessionExists(t, st, keep.ID, true)
	require.Equal(t, int64(1), rowCount(t, st, "device_grants"))
	require.Equal(t, keepGrant, count(t, st, "SELECT id FROM device_grants"))
	require.Equal(t, data, rowCounts(t, st, "users", "folders", "files", "versions", "blobs", "trash"))

	n, err = st.RevokeSubject(ctx, "nobody")
	require.NoError(t, err)
	require.Zero(t, n)
}

func TestRevokeWebSessions(t *testing.T) {
	st := newStore(t)
	u1, err := st.UpsertUser(ctx, "alice", 1, 1)
	require.NoError(t, err)
	other, err := st.UpsertUser(ctx, "bob", 3, 1)
	require.NoError(t, err)
	web := newSession(t, st, u1.ID, "web", "h1")
	device := newSession(t, st, u1.ID, "device", "h2")
	bobs := newSession(t, st, other.ID, "web", "h3")
	newGrant(t, st, u1.ID, "a1")

	n, err := st.RevokeWebSessions(ctx, "alice")
	require.NoError(t, err)
	require.Equal(t, int64(1), n)
	requireSessionExists(t, st, web.ID, false)
	requireSessionExists(t, st, device.ID, true)
	requireSessionExists(t, st, bobs.ID, true)
	require.Equal(t, int64(1), rowCount(t, st, "device_grants"))

	// It covers every user row with the subject.
	u2, err := st.UpsertUser(ctx, "alice", 2, 1)
	require.NoError(t, err)
	newSession(t, st, u1.ID, "web", "h4")
	newSession(t, st, u2.ID, "web", "h5")
	n, err = st.RevokeWebSessions(ctx, "alice")
	require.NoError(t, err)
	require.Equal(t, int64(2), n)
}

func TestResetAuthChecks(t *testing.T) {
	st := newStore(t)
	a := user(t, st, 1)
	b := user(t, st, 2)
	newSession(t, st, a.ID, "web", "h1")
	newSession(t, st, b.ID, "device", "h2")
	newGrant(t, st, a.ID, "a1")
	newGrant(t, st, b.ID, "a2")

	require.NoError(t, st.ResetAuthChecks(ctx))
	require.Equal(t, int64(2), count(t, st, "SELECT COUNT(*) FROM sessions WHERE am_checked_at=0"))
	require.Equal(t, int64(2), rowCount(t, st, "sessions"))
	require.Zero(t, rowCount(t, st, "device_grants"))
}

func TestDeleteExpired(t *testing.T) {
	st, uid, fid := setup(t)
	now := 100 * testDay
	a := rec(t, st, uid, fid, "a.txt", "one")

	addSession := func(hash string, expires int64) int64 {
		s, err := st.CreateSession(ctx, uid, "web", "", hash, "r", 1, 1, expires)
		require.NoError(t, err)
		return s.ID
	}
	expired := addSession("past", now-1)
	atNow := addSession("now", now)
	live := addSession("live", now+1)

	addGrant := func(hash string, expires int64) int64 {
		g := sampleGrant(uid)
		g.ExpiresAt = expires
		id, err := st.CreateDeviceGrant(ctx, g, hash)
		require.NoError(t, err)
		return id
	}
	addGrant("g-past", now-1)
	addGrant("g-now", now)
	liveGrant := addGrant("g-live", now+1)

	scanAt := func(started int64) int64 {
		id, err := st.StartScan(ctx, fid, started)
		require.NoError(t, err)
		return id
	}
	oldDone := scanAt(now - 9*testDay)
	finish(t, st, fid, oldDone, false, now-8*testDay)
	recentDone := scanAt(now - 7*testDay)
	finish(t, st, fid, recentDone, false, now-6*testDay)
	abandoned := scanAt(now - 2*testDay)
	running := scanAt(now - testDay/24)

	require.NoError(t, st.DeleteExpired(ctx, now))

	requireSessionExists(t, st, expired, false)
	requireSessionExists(t, st, atNow, false)
	requireSessionExists(t, st, live, true)
	require.Equal(t, int64(1), rowCount(t, st, "device_grants"))
	require.Equal(t, liveGrant, count(t, st, "SELECT id FROM device_grants"))

	require.Zero(t, count(t, st, "SELECT COUNT(*) FROM scans WHERE id=?", oldDone))
	require.Equal(t, now-6*testDay, count(t, st, "SELECT finished_at FROM scans WHERE id=?", recentDone))
	require.Equal(t, int64(1), count(t, st,
		"SELECT COUNT(*) FROM scans WHERE id=? AND finished_at=? AND complete=0", abandoned, now))
	require.Equal(t, int64(1), count(t, st, "SELECT COUNT(*) FROM scans WHERE id=? AND finished_at IS NULL", running))
	require.False(t, missingSince(t, st, a.FileID).Valid, "closing an abandoned scan labels nothing")
}

// ---- Device grants ----

func sampleGrant(uid int64) DeviceGrant {
	return DeviceGrant{
		UserID: uid, Challenge: "challenge", DeviceName: "my pc", DState: "dstate",
		AMRefreshToken: "am-refresh", Port: 5050, AMCheckedAt: 123, ExpiresAt: farFuture,
	}
}

func newGrant(t *testing.T, st *Store, uid int64, approveHash string) int64 {
	t.Helper()
	id, err := st.CreateDeviceGrant(ctx, sampleGrant(uid), approveHash)
	require.NoError(t, err)
	return id
}

func TestGrantApproveAndTake(t *testing.T) {
	st := newStore(t)
	uid := user(t, st, 1).ID
	id := newGrant(t, st, uid, "approve")
	newGrant(t, st, uid, "second") // two pending grants: both have no code yet

	_, err := st.TakeDeviceGrantByCode(ctx, "", 1)
	require.ErrorIs(t, err, ErrNotFound)
	_, err = st.ApproveDeviceGrant(ctx, "wrong", "code", 1000, 2000)
	require.ErrorIs(t, err, ErrNotFound)

	want := sampleGrant(uid)
	want.ID = id
	want.ExpiresAt = 2000
	got, err := st.ApproveDeviceGrant(ctx, "approve", "code", 1000, 2000)
	require.NoError(t, err)
	require.Equal(t, want, *got)

	_, err = st.ApproveDeviceGrant(ctx, "approve", "code2", 1000, 3000)
	require.ErrorIs(t, err, ErrNotFound, "second approve")
	_, err = st.DenyDeviceGrant(ctx, "approve", 1000)
	require.ErrorIs(t, err, ErrNotFound, "deny after approve")
	_, err = st.TakeDeviceGrantByCode(ctx, "code2", 1000)
	require.ErrorIs(t, err, ErrNotFound)

	taken, err := st.TakeDeviceGrantByCode(ctx, "code", 1999)
	require.NoError(t, err)
	require.Equal(t, want, *taken)
	require.Equal(t, int64(123), taken.AMCheckedAt)
	require.Equal(t, "am-refresh", taken.AMRefreshToken)

	_, err = st.TakeDeviceGrantByCode(ctx, "code", 1000)
	require.ErrorIs(t, err, ErrNotFound, "second take")
	require.Equal(t, int64(1), rowCount(t, st, "device_grants"))
}

func TestGrantExpiry(t *testing.T) {
	st := newStore(t)
	uid := user(t, st, 1).ID
	g := sampleGrant(uid)
	g.ExpiresAt = 1000
	_, err := st.CreateDeviceGrant(ctx, g, "approve")
	require.NoError(t, err)

	_, err = st.ApproveDeviceGrant(ctx, "approve", "code", 1000, 5000)
	require.ErrorIs(t, err, ErrNotFound)
	_, err = st.DenyDeviceGrant(ctx, "approve", 1000)
	require.ErrorIs(t, err, ErrNotFound)

	_, err = st.ApproveDeviceGrant(ctx, "approve", "code", 999, 2000)
	require.NoError(t, err)
	_, err = st.TakeDeviceGrantByCode(ctx, "code", 2000)
	require.ErrorIs(t, err, ErrNotFound)
}

func TestGrantDeny(t *testing.T) {
	st := newStore(t)
	uid := user(t, st, 1).ID
	id := newGrant(t, st, uid, "approve")

	want := sampleGrant(uid)
	want.ID = id
	got, err := st.DenyDeviceGrant(ctx, "approve", 1000)
	require.NoError(t, err)
	require.Equal(t, want, *got)
	require.Zero(t, rowCount(t, st, "device_grants"))

	_, err = st.DenyDeviceGrant(ctx, "approve", 1000)
	require.ErrorIs(t, err, ErrNotFound)
	_, err = st.ApproveDeviceGrant(ctx, "approve", "code", 1000, 2000)
	require.ErrorIs(t, err, ErrNotFound)
}

// ---- ListDir, search, history ----

func treeNames(entries []TreeEntry) []string {
	out := []string{}
	for _, e := range entries {
		name := e.Name
		if e.IsDir {
			name += "/"
		}
		out = append(out, name)
	}
	return out
}

func listDir(t *testing.T, st *Store, fid int64, dir string, limit int) ([]TreeEntry, bool) {
	t.Helper()
	entries, truncated, err := st.ListDir(ctx, fid, dir, limit)
	require.NoError(t, err)
	return entries, truncated
}

func TestListDir(t *testing.T) {
	st, uid, fid := setup(t)
	for _, p := range []string{"a.txt", "d/x", "d/y", "e/f/g"} {
		rec(t, st, uid, fid, p, p)
	}

	root, truncated := listDir(t, st, fid, "", 10)
	require.False(t, truncated)
	require.Equal(t, []string{"d/", "e/", "a.txt"}, treeNames(root))
	require.Nil(t, root[0].File)
	require.Nil(t, root[1].File)
	require.NotNil(t, root[2].File)
	require.Equal(t, *getFile(t, st, fid, "a.txt"), *root[2].File)

	two, truncated := listDir(t, st, fid, "", 2)
	require.True(t, truncated)
	require.Len(t, two, 2)
	three, truncated := listDir(t, st, fid, "", 3)
	require.False(t, truncated, "exactly at the limit")
	require.Len(t, three, 3)

	// Neighbours that sort next to "d/" are not in "d".
	rec(t, st, uid, fid, "d0/z", "z")
	rec(t, st, uid, fid, "d.txt", "dot")
	rec(t, st, uid, fid, "da", "da")

	sub, truncated := listDir(t, st, fid, "d", 10)
	require.False(t, truncated)
	require.Equal(t, []string{"x", "y"}, treeNames(sub))
	require.NotNil(t, sub[0].File)
	require.Equal(t, "d/x", sub[0].File.Path)
	require.Equal(t, "d/y", sub[1].File.Path)

	nested, _ := listDir(t, st, fid, "e", 10)
	require.Equal(t, []string{"f/"}, treeNames(nested))
	deepest, _ := listDir(t, st, fid, "e/f", 10)
	require.Equal(t, []string{"g"}, treeNames(deepest))
}

func TestListDirSortIgnoresCase(t *testing.T) {
	st, uid, fid := setup(t)
	for _, p := range []string{"b.txt", "C.txt", "a.txt", "A.txt", "zdir/f", "Ydir/f"} {
		rec(t, st, uid, fid, p, p)
	}
	entries, _ := listDir(t, st, fid, "", 100)
	require.Equal(t, []string{"Ydir/", "zdir/", "A.txt", "a.txt", "b.txt", "C.txt"}, treeNames(entries))
}

func TestSearchFiles(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	for _, p := range []string{"report 50%.txt", "report 500.txt", "a_b.txt", "axb.txt", `back\slash.txt`, "sub/report 50%.md"} {
		rec(t, st, uid, fid, p, p)
	}
	rec(t, st, uid, other, "other 50%.txt", "o")

	search := func(q string, limit int) []string {
		files, err := st.SearchFiles(ctx, fid, q, limit)
		require.NoError(t, err)
		return paths(files)
	}
	require.Equal(t, []string{"report 50%.txt", "sub/report 50%.md"}, search("50%", 10))
	require.Equal(t, []string{"a_b.txt"}, search("_", 10))
	require.Equal(t, []string{`back\slash.txt`}, search(`\`, 10))
	require.Equal(t, []string{"report 50%.txt"}, search("report", 1))
	require.Empty(t, search("nothing", 10))
}

func TestListFiles(t *testing.T) {
	st, uid, fid := setup(t)
	for _, p := range []string{"d/y", "a.txt", "e", "d/x"} {
		rec(t, st, uid, fid, p, p)
	}
	files, err := st.ListFiles(ctx, fid, "a.txt", 2)
	require.NoError(t, err)
	require.Equal(t, []string{"d/x", "d/y"}, paths(files))
	require.Equal(t, shaOf("d/x"), files[0].Current.SHA256)

	files, err = st.ListFiles(ctx, fid, "", 10)
	require.NoError(t, err)
	require.Equal(t, []string{"a.txt", "d/x", "d/y", "e"}, paths(files))
}

func TestHistory(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "photos").ID
	v1 := rec(t, st, uid, fid, "a.txt", "one")
	v2 := rec(t, st, uid, other, "p.jpg", "pic")
	last := nv(uid, fid, "a.txt", "three")
	last.RestoredFromVersionID = &v1.VersionID
	v3, err := st.RecordVersion(ctx, last)
	require.NoError(t, err)

	ids := func(items []HistoryItem) []int64 {
		out := []int64{}
		for _, h := range items {
			out = append(out, h.VersionID)
		}
		return out
	}
	history := func(folderID, beforeID int64, limit int) []HistoryItem {
		items, err := st.History(ctx, uid, folderID, beforeID, limit)
		require.NoError(t, err)
		return items
	}

	all := history(0, 0, 10)
	require.Equal(t, []int64{v3.VersionID, v2.VersionID, v1.VersionID}, ids(all))
	require.Equal(t, HistoryItem{
		VersionID: v3.VersionID, FolderID: fid, FolderName: "docs", Path: "a.txt", Version: 2,
		Size: 5, CreatedAt: last.Now, DeviceName: "laptop", RestoredFromVersionID: &v1.VersionID,
	}, all[0])
	require.Equal(t, "photos", all[1].FolderName)

	page1 := history(0, 0, 2)
	require.Equal(t, []int64{v3.VersionID, v2.VersionID}, ids(page1))
	require.Equal(t, []int64{v1.VersionID}, ids(history(0, page1[1].VersionID, 2)))

	require.Equal(t, []int64{v2.VersionID}, ids(history(other, 0, 10)))
	require.Equal(t, []int64{v1.VersionID}, ids(history(fid, v3.VersionID, 10)))
}

// utcMs gives the Unix time in ms of a UTC wall time.
func utcMs(y int, m time.Month, d, h, min int) int64 {
	return time.Date(y, m, d, h, min, 0, 0, time.UTC).UnixMilli()
}
