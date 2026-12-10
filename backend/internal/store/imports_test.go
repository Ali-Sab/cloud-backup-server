package store

import (
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

type ledgerRow struct {
	FolderID            int64
	Path, SHA256        string
	Size, MtimeMs       int64
	VersionID           sql.NullInt64
	IngestedAt          int64
	Status, ErrorString string
}

func ledger(t *testing.T, st *Store) []ledgerRow {
	t.Helper()
	rows, err := st.db.Query(`SELECT folder_id, source_path, sha256, size, mtime_ms, version_id, ingested_at, status, error
		FROM import_ledger ORDER BY id`)
	require.NoError(t, err)
	defer rows.Close()
	out := []ledgerRow{}
	for rows.Next() {
		var r ledgerRow
		require.NoError(t, rows.Scan(&r.FolderID, &r.Path, &r.SHA256, &r.Size, &r.MtimeMs, &r.VersionID,
			&r.IngestedAt, &r.Status, &r.ErrorString))
		out = append(out, r)
	}
	require.NoError(t, rows.Err())
	return out
}

func recImport(t *testing.T, st *Store, uid, fid int64, path, content string) *RecordResult {
	t.Helper()
	res, err := st.RecordImport(ctx, nv(uid, fid, path, content))
	require.NoError(t, err)
	return res
}

func lastSHA(t *testing.T, st *Store, fid int64, path string) string {
	t.Helper()
	sha, err := st.LastImportedSHA(ctx, fid, path)
	require.NoError(t, err)
	return sha
}

func failImport(t *testing.T, st *Store, fid int64, path, sha, reason string, now int64) {
	t.Helper()
	require.NoError(t, st.RecordImportFailure(ctx, ImportFailure{
		FolderID: fid, Path: path, SHA256: sha, Error: reason, Size: 7, MtimeMs: 8, Now: now,
	}))
}

func TestRecordImportWritesVersionAndRow(t *testing.T) {
	st, uid, fid := setup(t)
	require.Equal(t, 4, ImportLedgerSchema)
	require.Empty(t, lastSHA(t, st, fid, "a.jpg"))

	v := nv(uid, fid, "a.jpg", "A")
	res, err := st.RecordImport(ctx, v)
	require.NoError(t, err)
	require.True(t, res.Created)
	require.Equal(t, 1, res.Version)
	require.Equal(t, res.VersionID, getFile(t, st, fid, "a.jpg").Current.ID)
	require.Equal(t, []ledgerRow{{
		FolderID: fid, Path: "a.jpg", SHA256: v.SHA256, Size: 1, MtimeMs: 42,
		VersionID: sql.NullInt64{Int64: res.VersionID, Valid: true}, IngestedAt: v.Now, Status: "ok",
	}}, ledger(t, st))
	require.Equal(t, v.SHA256, lastSHA(t, st, fid, "a.jpg"))
}

func TestLastImportedSHAFollowsTheNewestImport(t *testing.T) {
	st, uid, fid := setup(t)
	recImport(t, st, uid, fid, "a.jpg", "A")
	recImport(t, st, uid, fid, "a.jpg", "B")
	require.Equal(t, shaOf("B"), lastSHA(t, st, fid, "a.jpg"))
	require.Len(t, ledger(t, st), 2)

	recImport(t, st, uid, fid, "a.jpg", "A")
	require.Equal(t, shaOf("A"), lastSHA(t, st, fid, "a.jpg"))
	require.Len(t, ledger(t, st), 2, "one row per path and content")
	require.Equal(t, int64(3), rowCount(t, st, "versions"))
}

func TestRecordImportOfTheCurrentContentPointsAtIt(t *testing.T) {
	st, uid, fid := setup(t)
	first := rec(t, st, uid, fid, "a.jpg", "A")

	res := recImport(t, st, uid, fid, "a.jpg", "A")
	require.False(t, res.Created)
	require.Equal(t, first.VersionID, res.VersionID)
	require.Equal(t, int64(1), rowCount(t, st, "versions"))
	rows := ledger(t, st)
	require.Len(t, rows, 1)
	require.Equal(t, first.VersionID, rows[0].VersionID.Int64)
}

func TestRecordImportRefusalsWriteNothing(t *testing.T) {
	st, uid, fid := setup(t)
	other := user(t, st, 2).ID
	recImport(t, st, uid, fid, "seed.jpg", "seed")
	before := rowCounts(t, st, "files", "versions", "blobs", "import_ledger")

	_, err := st.RecordImport(ctx, nv(other, fid, "a.jpg", "A"))
	require.ErrorIs(t, err, ErrNotFound)
	wrongSize := nv(uid, fid, "a.jpg", "seed")
	wrongSize.Size = 99
	_, err = st.RecordImport(ctx, wrongSize)
	require.ErrorIs(t, err, ErrBlobSize)
	trashFolder(t, st, uid, fid)
	_, err = st.RecordImport(ctx, nv(uid, fid, "a.jpg", "A"))
	require.ErrorIs(t, err, ErrInBin)

	require.Equal(t, before, rowCounts(t, st, "files", "versions", "blobs", "import_ledger"))
}

func TestRecordImportIsOneTransaction(t *testing.T) {
	st, uid, fid := setup(t)
	exec(t, st, "CREATE TRIGGER no_ledger BEFORE INSERT ON import_ledger BEGIN SELECT RAISE(ABORT, 'refused'); END")

	_, err := st.RecordImport(ctx, nv(uid, fid, "a.jpg", "A"))
	require.ErrorContains(t, err, "refused")
	require.Equal(t, map[string]int64{"files": 0, "versions": 0, "blobs": 0},
		rowCounts(t, st, "files", "versions", "blobs"))
}

func TestImportFailureRows(t *testing.T) {
	st, uid, fid := setup(t)
	failImport(t, st, fid, "a.jpg", "", "first", 100)
	failImport(t, st, fid, "a.jpg", "", "second", 200)
	require.Equal(t, []ledgerRow{{
		FolderID: fid, Path: "a.jpg", Size: 7, MtimeMs: 8, IngestedAt: 200, Status: "failed", ErrorString: "second",
	}}, ledger(t, st), "a repeated failure updates one row")
	require.Empty(t, lastSHA(t, st, fid, "a.jpg"), "a failed row is not an import")

	failImport(t, st, fid, "a.jpg", shaOf("A"), "third", 300)
	failImport(t, st, fid, "other.jpg", "", "stays", 300)
	recImport(t, st, uid, fid, "a.jpg", "B")
	rows := ledger(t, st)
	require.Len(t, rows, 2, "success removes every failed row of the path, and only of that path")
	require.Equal(t, "other.jpg", rows[0].Path)
	require.Equal(t, "ok", rows[1].Status)
	require.Empty(t, rows[1].ErrorString)
}

func TestImportFailureNeverReplacesAnOKRow(t *testing.T) {
	st, uid, fid := setup(t)
	recImport(t, st, uid, fid, "a.jpg", "A")
	before := ledger(t, st)

	failImport(t, st, fid, "a.jpg", shaOf("A"), "late failure", 999_999)
	require.Equal(t, before, ledger(t, st))
	require.Equal(t, shaOf("A"), lastSHA(t, st, fid, "a.jpg"))

	failImport(t, st, fid, "a.jpg", shaOf("B"), "new content failed", 999_999)
	require.Len(t, ledger(t, st), 2)
	require.Equal(t, shaOf("A"), lastSHA(t, st, fid, "a.jpg"))
}

func TestImportLedgerIsPerFolderAndSurvivesAVersionPurge(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	recImport(t, st, uid, fid, "a.jpg", "A")
	require.Empty(t, lastSHA(t, st, other, "a.jpg"))

	purge(t, st, uid, trashFile(t, st, uid, fid, "a.jpg"))
	require.Zero(t, rowCount(t, st, "versions"))
	require.Equal(t, shaOf("A"), lastSHA(t, st, fid, "a.jpg"), "the row stays after the version is purged")

	purge(t, st, uid, trashFolder(t, st, uid, fid))
	require.Zero(t, rowCount(t, st, "import_ledger"), "a purged folder takes its rows")
}

func versionThreeDatabase(t *testing.T) string {
	t.Helper()
	path := versionTwoDatabase(t)
	db, err := sql.Open("sqlite", "file:"+path)
	require.NoError(t, err)
	defer db.Close()
	for _, query := range []string{schemaV3, "PRAGMA user_version = 3"} {
		_, err := db.Exec(query)
		require.NoError(t, err, query)
	}
	require.NoError(t, db.Close())
	return path
}

func TestSchemaV4KeepsRowsAndAddsTheLedger(t *testing.T) {
	st := openAt(t, versionThreeDatabase(t))
	require.Equal(t, 4, LatestSchema())
	require.Equal(t, int64(4), count(t, st, "PRAGMA user_version"))
	for _, table := range []string{"users", "folders", "files", "versions", "scans", "blobs"} {
		require.Equal(t, int64(1), rowCount(t, st, table), table)
	}
	require.Equal(t, "aa", getFile(t, st, 1, "a.txt").Current.SHA256)
	require.Zero(t, rowCount(t, st, "import_ledger"))
	_, err := st.db.Exec(`INSERT INTO import_ledger(folder_id, source_path, sha256, size, mtime_ms, ingested_at, status)
		VALUES (1,'a','',1,1,1,'maybe')`)
	require.ErrorContains(t, err, "CHECK")
}

func TestOpenReadOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	st, err := Open(path)
	require.NoError(t, err)
	uid := user(t, st, 1).ID
	fid := folder(t, st, uid, "docs").ID
	require.NoError(t, st.Close())

	ro, err := OpenReadOnly(path)
	require.NoError(t, err)
	t.Cleanup(func() { _ = ro.Close() })
	f, err := ro.GetFolderByID(ctx, fid)
	require.NoError(t, err)
	require.Equal(t, "docs", f.Name)
	require.Equal(t, int64(1), count(t, ro, "PRAGMA query_only"))
	require.Equal(t, 1, ro.db.Stats().MaxOpenConnections)

	_, err = ro.CreateFolder(ctx, uid, "new", 1)
	require.Error(t, err)
	for _, query := range []string{"DELETE FROM folders", "CREATE TABLE probe(x)"} {
		_, err = ro.db.Exec(query)
		require.Error(t, err, query)
	}
	require.Equal(t, int64(1), rowCount(t, ro, "folders"))
}

func TestOpenReadOnlyDoesNotCreateOrMigrate(t *testing.T) {
	dir := t.TempDir()
	missing, err := OpenReadOnly(filepath.Join(dir, "db.sqlite"))
	if err == nil {
		// sql.Open is lazy, so the error can come with the first query.
		_, err = missing.GetFolderByID(ctx, 1)
		require.NotErrorIs(t, err, ErrNotFound)
		_ = missing.Close()
	}
	require.Error(t, err)
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Empty(t, entries)

	path := versionThreeDatabase(t)
	ro, err := OpenReadOnly(path)
	require.NoError(t, err)
	require.Equal(t, int64(1), rowCount(t, ro, "folders"))
	require.NoError(t, ro.Close())
	require.Equal(t, 3, rawUserVersion(t, path))
}

// A read-write open would move the log into the database file when the last connection closes.
func TestOpenReadOnlyLeavesTheDatabaseAndTheLogUnchanged(t *testing.T) {
	live := filepath.Join(t.TempDir(), "db.sqlite")
	st := openAt(t, live)
	uid := user(t, st, 1).ID
	fid := folder(t, st, uid, "only in the log").ID

	// A copy of an open database has content in the log and no connection.
	dir := t.TempDir()
	path := filepath.Join(dir, "db.sqlite")
	read := func(p string) []byte {
		b, err := os.ReadFile(p)
		require.NoError(t, err)
		return b
	}
	for _, suffix := range []string{"", "-wal"} {
		require.NoError(t, os.WriteFile(path+suffix, read(live+suffix), 0o600))
	}
	db, wal := read(path), read(path+"-wal")
	require.NotEmpty(t, wal)

	ro, err := OpenReadOnly(path)
	require.NoError(t, err)
	f, err := ro.GetFolderByID(ctx, fid)
	require.NoError(t, err)
	require.Equal(t, "only in the log", f.Name)
	require.NoError(t, ro.Close())

	require.True(t, string(db) == string(read(path)), "db.sqlite changed")
	require.True(t, string(wal) == string(read(path+"-wal")), "the log changed")
}

// The scan that follows an import comes from a computer that never had the phone files.
func TestCompleteScanDoesNotLabelAnImportedFileMissing(t *testing.T) {
	st, uid, fid := setup(t)
	imported := recImport(t, st, uid, fid, "a.jpg", "A")
	uploaded := rec(t, st, uid, fid, "b.txt", "B")

	require.Equal(t, int64(1), finish(t, st, fid, startScan(t, st, fid), true, 5_000))
	require.False(t, missingSince(t, st, imported.FileID).Valid, "the imported file")
	require.Equal(t, sql.NullInt64{Int64: 5_000, Valid: true}, missingSince(t, st, uploaded.FileID))

	require.Zero(t, finish(t, st, fid, startScan(t, st, fid), true, 6_000))
	require.False(t, missingSince(t, st, imported.FileID).Valid, "a later scan")
}

func TestAnImportedPathStaysUnlabelledAfterANewerUpload(t *testing.T) {
	st, uid, fid := setup(t)
	imported := recImport(t, st, uid, fid, "a.jpg", "A")
	require.True(t, rec(t, st, uid, fid, "a.jpg", "edited").Created)
	failImport(t, st, fid, "a.jpg", shaOf("C"), "later failure", 999)

	require.Zero(t, finish(t, st, fid, startScan(t, st, fid), true, 5_000))
	require.False(t, missingSince(t, st, imported.FileID).Valid)
}

func TestAFailedImportRowDoesNotProtectAFile(t *testing.T) {
	st, uid, fid := setup(t)
	failImport(t, st, fid, "a.jpg", shaOf("A"), "copy failed", 100)
	uploaded := rec(t, st, uid, fid, "a.jpg", "A")

	require.Equal(t, int64(1), finish(t, st, fid, startScan(t, st, fid), true, 5_000))
	require.True(t, missingSince(t, st, uploaded.FileID).Valid)
}

func TestAnImportDoesNotProtectTheSamePathInAnotherFolder(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	recImport(t, st, uid, fid, "a.jpg", "A")
	uploaded := rec(t, st, uid, other, "a.jpg", "A")

	require.Equal(t, int64(1), finish(t, st, other, startScan(t, st, other), true, 5_000))
	require.True(t, missingSince(t, st, uploaded.FileID).Valid)
}
