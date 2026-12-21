//go:build unix

package main

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

func TestToolsOnAVersionOneDatabase(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	d.close()
	rawExec(t, d.dbPath(), "DROP TABLE source_exclusions; ALTER TABLE scans DROP COLUMN rules; DROP TABLE import_ledger; DROP TABLE dirs; ALTER TABLE scans DROP COLUMN saw_dirs; DROP INDEX users_account_id; ALTER TABLE users DROP COLUMN account_id; PRAGMA user_version = 1")
	version := func() int64 { return rawInt(t, d.dbPath(), "PRAGMA user_version") }
	require.Equal(t, int64(1), version())
	to := filepath.Join(t.TempDir(), "out")

	for name, tc := range map[string]struct {
		fn   toolFunc
		args []string
	}{
		"verify": {runVerify, nil},
		"export": {runExport, []string{"--folder", strconv.FormatInt(d.fid, 10), "--to", to}},
	} {
		o := runTool(t, tc.fn, d.dir, tc.args...)
		requireCode(t, o, 2)
		require.Contains(t, o.all(), "the database needs a migration; start the server with this version first", name)
		require.Equal(t, int64(1), version(), name)
		requireAbsent(t, to)
	}

	requireCode(t, runTool(t, runAfterRestore, d.dir), 0)
	require.Equal(t, int64(store.LatestSchema()), version())
	require.Equal(t, int64(1), rawInt(t, d.dbPath(),
		"SELECT COUNT(*) FROM users WHERE length(account_id) = 32 AND account_id NOT GLOB '*[^0-9a-f]*'"))
	requireCode(t, d.verify(), 0)
}

func TestNewDatabaseWarningNamesTheSnapshotDirectoryOfTheDataDirectory(t *testing.T) {
	for dataDir, snapshots := range map[string]string{
		"/data":             "/data/snapshots",
		"/srv/cloud backup": "/srv/cloud backup/snapshots",
		"/srv/x/":           "/srv/x/snapshots",
	} {
		require.Equal(t, "WARNING: blob files exist but the database is new. Restore the latest snapshot from "+snapshots+
			" before backing up (see docs/architecture.md, Recovery). The server will not delete these files.",
			newDatabaseWarning(dataDir), dataDir)
	}
}

func TestMarkerAndLogNameTheSnapshotDirectory(t *testing.T) {
	keepUmask(t)
	logs := captureLog(t)
	dir := t.TempDir()
	bs, err := blobstore.New(dir)
	require.NoError(t, err)
	commitBlob(t, bs, 1, "kept")

	require.NoError(t, noteNewDatabase(dir, bs))

	want := filepath.Join(dir, "snapshots")
	require.Contains(t, readString(t, filepath.Join(dir, "recovery-needed")), want)
	require.Contains(t, logs.String(), want)
}

func readString(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	return string(b)
}
