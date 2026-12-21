package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

const (
	idRaise  = int64(1_000_000_000)
	maxExact = int64(1) << 53 // the largest integer that a JSON number keeps exactly
)

var allTables = []string{"users", "sessions", "device_grants", "trash", "folders", "files", "versions", "scans", "blobs", "dirs", "import_ledger", "source_exclusions"}

// raisedTables are the tables with AUTOINCREMENT IDs, written out so that the test does not
// depend on the list in the program.
var raisedTables = []string{"users", "sessions", "device_grants", "trash", "folders", "files", "versions", "scans", "dirs", "import_ledger", "source_exclusions"}

// fillEveryTable gives st at least one row in every table, with two bin entries.
func fillEveryTable(t *testing.T, st *Store) (uid, fid int64) {
	t.Helper()
	uid = user(t, st, 1).ID
	fid = folder(t, st, uid, "docs").ID
	// Written directly: this fills the schema, and the exclusion methods have their own tests.
	exec(t, st, "INSERT INTO source_exclusions(folder_id, position, pattern) VALUES(?, 0, '*.tmp')", fid)
	rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "a.txt", "two")
	rec(t, st, uid, fid, "gone.txt", "gone")
	trashFile(t, st, uid, fid, "gone.txt")
	trashFolder(t, st, uid, folder(t, st, uid, "old").ID)
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("empty"))
	newSession(t, st, uid, "web", "h-web")
	newSession(t, st, uid, "device", "h-device")
	newGrant(t, st, uid, "approve")
	// A failure row adds no file or version, so the other counts stay.
	require.NoError(t, st.RecordImportFailure(ctx, ImportFailure{FolderID: fid, Path: "x.jpg", Error: "e", Now: 1}))
	return uid, fid
}

// dumpTables returns every row of every table as text.
func dumpTables(t *testing.T, st *Store) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	for _, table := range allTables {
		rows, err := st.db.Query("SELECT * FROM " + table + " ORDER BY 1, 2")
		require.NoError(t, err)
		cols, err := rows.Columns()
		require.NoError(t, err)
		list := []string{}
		for rows.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			require.NoError(t, rows.Scan(ptrs...))
			list = append(list, fmt.Sprint(vals...))
		}
		require.NoError(t, rows.Err())
		require.NoError(t, rows.Close())
		out[table] = list
	}
	return out
}

func openAt(t *testing.T, path string) *Store {
	t.Helper()
	st, err := Open(path)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func requireNoFile(t *testing.T, path string) {
	t.Helper()
	_, err := os.Lstat(path)
	require.ErrorIs(t, err, os.ErrNotExist, "%s must not exist", path)
}

// sequences returns the sqlite_sequence rows.
func sequences(t *testing.T, st *Store) map[string]int64 {
	t.Helper()
	rows, err := st.db.Query("SELECT name, seq FROM sqlite_sequence")
	require.NoError(t, err)
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var name string
		var seq int64
		require.NoError(t, rows.Scan(&name, &seq))
		_, dup := out[name]
		require.False(t, dup, "two sequence rows for %s", name)
		out[name] = seq
	}
	require.NoError(t, rows.Err())
	return out
}

func rawUserVersion(t *testing.T, path string) int {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(5000)")
	require.NoError(t, err)
	defer db.Close()
	var v int
	require.NoError(t, db.QueryRow("PRAGMA user_version").Scan(&v))
	return v
}

// ---- SchemaVersion ----

func TestSchemaVersionReadsWithoutMigrating(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	st, err := Open(path)
	require.NoError(t, err)
	require.NoError(t, st.Close())

	v, err := SchemaVersion(ctx, path)
	require.NoError(t, err)
	require.Equal(t, LatestSchema(), v)
	require.Positive(t, v)

	db, err := sql.Open("sqlite", "file:"+path)
	require.NoError(t, err)
	_, err = db.Exec("PRAGMA user_version = 0")
	require.NoError(t, err)
	require.NoError(t, db.Close())

	v, err = SchemaVersion(ctx, path)
	require.NoError(t, err)
	require.Zero(t, v)
	require.Zero(t, rawUserVersion(t, path), "the read does not migrate")
}

func TestSchemaVersionDoesNotCreateADatabase(t *testing.T) {
	dir := t.TempDir()
	_, err := SchemaVersion(ctx, filepath.Join(dir, "db.sqlite"))
	require.Error(t, err)
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Empty(t, entries)
}

// ---- Snapshot ----

func TestSnapshotKeepsAnExistingDestination(t *testing.T) {
	st := newStore(t)
	fillEveryTable(t, st)
	dest := filepath.Join(t.TempDir(), "copy.sqlite")
	require.NoError(t, os.WriteFile(dest, []byte("keep me"), 0o600))

	require.Error(t, st.Snapshot(ctx, dest))
	got, err := os.ReadFile(dest)
	require.NoError(t, err)
	require.Equal(t, "keep me", string(got))
	requireNoFile(t, dest+".partial")
}

func TestSnapshotWithACancelledContextLeavesNoFile(t *testing.T) {
	st := newStore(t)
	fillEveryTable(t, st)
	dir := t.TempDir()
	cancelled, cancel := context.WithCancel(ctx)
	cancel()

	require.Error(t, st.Snapshot(cancelled, filepath.Join(dir, "copy.sqlite")))
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Empty(t, entries, "no destination, partial file or journal stays")
}

func TestSnapshotKeepsAnExistingPartialFile(t *testing.T) {
	st := newStore(t)
	fillEveryTable(t, st)
	dest := filepath.Join(t.TempDir(), "copy.sqlite")
	require.NoError(t, os.WriteFile(dest+".partial", []byte("not mine"), 0o600))

	require.Error(t, st.Snapshot(ctx, dest))
	got, err := os.ReadFile(dest + ".partial")
	require.NoError(t, err)
	require.Equal(t, "not mine", string(got))
	requireNoFile(t, dest)
}

func TestSnapshotDoesNotWaitForTheStoreConnection(t *testing.T) {
	st := newStore(t)
	uid, _ := fillEveryTable(t, st)
	dest := filepath.Join(t.TempDir(), "copy.sqlite")

	tx, err := st.db.BeginTx(ctx, nil)
	require.NoError(t, err)
	var once bool
	rollback := func() {
		if !once {
			once = true
			_ = tx.Rollback()
		}
	}
	t.Cleanup(rollback)
	_, err = tx.Exec("INSERT INTO folders(user_id, name, created_at) VALUES(?,?,?)", uid, "uncommitted", 1)
	require.NoError(t, err)

	limited, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- st.Snapshot(limited, dest) }()
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(10 * time.Second):
		require.FailNow(t, "the snapshot did not finish while a transaction was open")
	}
	rollback()

	snap := openAt(t, dest)
	require.Zero(t, count(t, snap, "SELECT COUNT(*) FROM folders WHERE name='uncommitted'"))
	require.Equal(t, int64(1), count(t, snap, "SELECT COUNT(*) FROM folders WHERE name='docs'"))
}

// Guard: a new table with AUTOINCREMENT IDs must be added to the list.
func TestAutoIncrementTablesMatchTheSchema(t *testing.T) {
	st := newStore(t)
	rows, err := st.db.Query("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%AUTOINCREMENT%'")
	require.NoError(t, err)
	defer rows.Close()
	var names []string
	for rows.Next() {
		var n string
		require.NoError(t, rows.Scan(&n))
		names = append(names, n)
	}
	require.NoError(t, rows.Err())
	require.Len(t, names, 11)
	require.ElementsMatch(t, names, autoIncrementTables)
}

// ---- QuickCheck ----

func TestQuickCheckAcceptsAGoodDatabase(t *testing.T) {
	st := newStore(t)
	fillEveryTable(t, st)
	require.NoError(t, st.QuickCheck(ctx))
}

func TestQuickCheckReportsADamagedPage(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	st, err := Open(path)
	require.NoError(t, err)
	fillEveryTable(t, st)
	pageSize := count(t, st, "PRAGMA page_size")
	root := count(t, st, "SELECT rootpage FROM sqlite_master WHERE name='versions_blob'")
	require.NoError(t, st.Close()) // the close moves the log into the database file

	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	require.NoError(t, err)
	_, err = f.WriteAt([]byte(strings.Repeat("\xff", int(pageSize))), (root-1)*pageSize)
	require.NoError(t, err)
	require.NoError(t, f.Close())

	require.Error(t, openAt(t, path).QuickCheck(ctx))
}

// ---- PrepareRestored ----

func TestPrepareRestoredEndsSignInsAndRestartsBinAge(t *testing.T) {
	st := newStore(t)
	fillEveryTable(t, st)
	exec(t, st, "UPDATE trash SET aged_ms=?", 90*testDay-1)
	data := rowCounts(t, st, "users", "folders", "files", "versions", "blobs", "trash", "scans")
	require.Equal(t, int64(2), data["trash"])

	require.NoError(t, st.PrepareRestored(ctx))

	require.Zero(t, rowCount(t, st, "sessions"))
	require.Zero(t, rowCount(t, st, "device_grants"))
	require.Zero(t, count(t, st, "SELECT COUNT(*) FROM trash WHERE aged_ms <> 0"))
	users, err := st.PurgeAged(ctx, 1)
	require.NoError(t, err)
	require.Empty(t, users)
	require.Equal(t, data, rowCounts(t, st, "users", "folders", "files", "versions", "blobs", "trash", "scans"))
}

func TestPrepareRestoredClosesOpenScans(t *testing.T) {
	st, uid, fid := setup(t)
	rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "b.txt", "two")

	finished := startScan(t, st, fid)
	apply(t, st, uid, fid, finished, blobsOK, entry("a.txt", "one"), entry("b.txt", "two"))
	require.Zero(t, finish(t, st, fid, finished, true, 12345))
	open := startScan(t, st, fid)

	before := time.Now().UnixMilli()
	require.NoError(t, st.PrepareRestored(ctx))

	closedAt := nullInt(t, st, "SELECT finished_at FROM scans WHERE id=?", open)
	require.True(t, closedAt.Valid)
	require.GreaterOrEqual(t, closedAt.Int64, before)
	require.Equal(t, int64(0), count(t, st, "SELECT complete FROM scans WHERE id=?", open))
	require.Equal(t, int64(12345), count(t, st, "SELECT finished_at FROM scans WHERE id=?", finished))
	require.Equal(t, int64(1), count(t, st, "SELECT complete FROM scans WHERE id=?", finished))

	_, err := st.ApplyScanEntries(ctx, uid, fid, open, "laptop", []ScanEntry{entry("a.txt", "one")}, tick(), blobsOK)
	require.ErrorIs(t, err, ErrScanClosed)
	_, err = st.FinishScan(ctx, fid, open, true, tick())
	require.ErrorIs(t, err, ErrScanClosed)
	require.Zero(t, count(t, st, "SELECT COUNT(*) FROM files WHERE missing_since IS NOT NULL"))
}

func TestPrepareRestoredRaisesEverySequence(t *testing.T) {
	st := newStore(t)
	exec(t, st, "DELETE FROM sqlite_sequence")
	start := time.Now().UnixMilli()

	require.NoError(t, st.PrepareRestored(ctx))

	seqs := sequences(t, st)
	for _, table := range raisedTables {
		require.Contains(t, seqs, table)
		require.GreaterOrEqual(t, seqs[table], start+idRaise, table)
		require.Less(t, seqs[table], maxExact, table)
	}

	uid := user(t, st, 1).ID
	fid := folder(t, st, uid, "docs").ID
	rec(t, st, uid, fid, "a.txt", "a")
	trashID := trashFile(t, st, uid, fid, "a.txt")
	for _, id := range []int64{uid, fid, trashID} {
		require.Greater(t, id, idRaise)
		require.Less(t, id, maxExact)
	}
}

// The clock can be behind the one that made the earlier IDs.
func TestPrepareRestoredRaisesAboveASequenceAheadOfTheClock(t *testing.T) {
	st := newStore(t)
	uid := user(t, st, 1).ID
	folder(t, st, uid, "docs")
	ahead := 2 * time.Now().UnixMilli()
	exec(t, st, "UPDATE sqlite_sequence SET seq=? WHERE name='folders'", ahead)

	require.NoError(t, st.PrepareRestored(ctx))
	require.GreaterOrEqual(t, sequences(t, st)["folders"], ahead+idRaise)
	require.Greater(t, folder(t, st, uid, "next").ID, ahead+idRaise)
}

func TestRestoringOneSnapshotTwiceNeverRepeatsAnID(t *testing.T) {
	st := newStore(t)
	uid := user(t, st, 1).ID
	folder(t, st, uid, "docs")
	dir := t.TempDir()
	snap := filepath.Join(dir, "snap.sqlite")
	require.NoError(t, st.Snapshot(ctx, snap))

	restoreAndCreate := func(name string) int64 {
		content, err := os.ReadFile(snap)
		require.NoError(t, err)
		path := filepath.Join(dir, name+".sqlite")
		require.NoError(t, os.WriteFile(path, content, 0o600))
		r := openAt(t, path)
		require.NoError(t, r.PrepareRestored(ctx))
		return folder(t, r, uid, name).ID
	}
	a := restoreAndCreate("a")
	time.Sleep(5 * time.Millisecond)
	b := restoreAndCreate("b")
	require.Greater(t, b, a)
}

// ---- RaiseNewIDs ----

func TestRaiseNewIDsOnANewDatabase(t *testing.T) {
	st := newStore(t)
	start := time.Now().UnixMilli()
	require.NoError(t, st.RaiseNewIDs(ctx))

	seqs := sequences(t, st)
	for _, table := range raisedTables {
		if table == "users" {
			continue
		}
		require.Contains(t, seqs, table)
		require.GreaterOrEqual(t, seqs[table], start+idRaise, table)
		require.Less(t, seqs[table], maxExact, table)
	}

	time.Sleep(5 * time.Millisecond)
	require.NoError(t, st.RaiseNewIDs(ctx))
	require.Equal(t, seqs, sequences(t, st), "a second call changes nothing")

	uid := user(t, st, 1).ID
	require.Equal(t, int64(1), uid, "user IDs name blob directories")
	require.GreaterOrEqual(t, folder(t, st, uid, "docs").ID, start+idRaise)
}

func TestRaiseNewIDsKeepsUserIDsAndData(t *testing.T) {
	st := newStore(t)
	uid, _ := fillEveryTable(t, st)
	exec(t, st, "UPDATE trash SET aged_ms=777")
	before := dumpTables(t, st)
	userSeq := sequences(t, st)["users"]
	require.Equal(t, uid, userSeq)
	start := time.Now().UnixMilli()

	require.NoError(t, st.RaiseNewIDs(ctx))

	require.Equal(t, userSeq, sequences(t, st)["users"])
	require.Equal(t, before, dumpTables(t, st), "no sign-in ends, and bin age and scans stay")
	require.Equal(t, uid+1, user(t, st, 2).ID)
	require.GreaterOrEqual(t, folder(t, st, uid, "next").ID, start+idRaise)

	seqs := sequences(t, st)
	time.Sleep(5 * time.Millisecond)
	require.NoError(t, st.RaiseNewIDs(ctx))
	require.Equal(t, seqs, sequences(t, st))
}

// ---- Blob pages ----

func TestListBlobsPageAndHasBlob(t *testing.T) {
	st := newStore(t)
	first := user(t, st, 1).ID
	second := user(t, st, 2).ID
	idle := user(t, st, 3).ID
	var want []BlobRow
	add := func(uid, fid int64, contents ...string) {
		for _, c := range contents {
			rec(t, st, uid, fid, c+".txt", c)
			want = append(want, BlobRow{UserID: uid, SHA256: shaOf(c), Size: int64(len(c))})
		}
	}
	// The later user records first, so insert order differs from key order.
	add(second, folder(t, st, second, "docs").ID, "d", "eeeee")
	add(first, folder(t, st, first, "docs").ID, "a", "bb", "ccc")
	slices.SortFunc(want, func(a, b BlobRow) int {
		if a.UserID != b.UserID {
			return int(a.UserID - b.UserID)
		}
		return strings.Compare(a.SHA256, b.SHA256)
	})

	var got []BlobRow
	var sizes []int
	var afterUser int64
	var afterSHA string
	for range 10 {
		page, err := st.ListBlobsPage(ctx, afterUser, afterSHA, 2)
		require.NoError(t, err)
		sizes = append(sizes, len(page))
		if len(page) == 0 {
			break
		}
		got = append(got, page...)
		last := page[len(page)-1]
		afterUser, afterSHA = last.UserID, last.SHA256
	}
	require.Equal(t, []int{2, 2, 1, 0}, sizes)
	require.Equal(t, want, got)

	has := func(uid int64, sha string) bool {
		ok, err := st.HasBlob(ctx, uid, sha)
		require.NoError(t, err)
		return ok
	}
	require.True(t, has(first, shaOf("a")))
	require.True(t, has(second, shaOf("d")))
	require.False(t, has(second, shaOf("a")), "another user's blob")
	require.False(t, has(idle, shaOf("a")))
	require.False(t, has(first, shaOf("never stored")))
}
