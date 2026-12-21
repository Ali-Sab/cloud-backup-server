package store

// Exclusion rules are one ordered list per folder. A scan copies the list, so an old scan keeps
// the rules that produced it.

import (
	"database/sql"
	"testing"

	"github.com/stretchr/testify/require"
)

// versionFourDatabase builds a database as schema 4 left it: the schema 3 database (one user,
// one folder, one file with one version and one finished scan) plus the import ledger.
func versionFourDatabase(t *testing.T) string {
	t.Helper()
	path := versionThreeDatabase(t)
	db, err := sql.Open("sqlite", "file:"+path)
	require.NoError(t, err)
	defer db.Close()
	for _, query := range []string{schemaV4, "PRAGMA user_version = 4"} {
		_, err := db.Exec(query)
		require.NoError(t, err, query)
	}
	require.NoError(t, db.Close())
	return path
}

func scanRules(t *testing.T, st *Store, scanID int64) string {
	t.Helper()
	var rules string
	require.NoError(t, st.db.QueryRow("SELECT rules FROM scans WHERE id=?", scanID).Scan(&rules))
	return rules
}

func TestSchemaV5KeepsRowsAndAddsExclusions(t *testing.T) {
	st := openAt(t, versionFourDatabase(t))
	require.Equal(t, 5, LatestSchema())
	require.Equal(t, int64(5), count(t, st, "PRAGMA user_version"))

	for _, table := range []string{"users", "folders", "files", "versions", "scans"} {
		require.Equal(t, int64(1), rowCount(t, st, table), table)
	}
	require.Equal(t, "aa", getFile(t, st, 1, "a.txt").Current.SHA256, "the rows still read")
	require.Zero(t, rowCount(t, st, "source_exclusions"), "no rules are invented")
	require.Equal(t, "", scanRules(t, st, 1), "an old scan has no rules")

	// UNIQUE(folder_id, position) is the only index: the folder_id prefix is already covered.
	require.Equal(t, int64(1), count(t, st,
		"SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='source_exclusions'"))
	require.Zero(t, count(t, st,
		"SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='source_exclusions' AND name NOT LIKE 'sqlite_autoindex_%'"),
		"no extra index")

	exec(t, st, "INSERT INTO source_exclusions(folder_id, position, pattern) VALUES(1, 0, 'a')")
	_, err := st.db.Exec("INSERT INTO source_exclusions(folder_id, position, pattern) VALUES(1, 0, 'b')")
	require.ErrorContains(t, err, "UNIQUE", "one row per folder and position")
	exec(t, st, "INSERT INTO source_exclusions(folder_id, position, pattern) VALUES(1, 1, 'b')")
	require.Equal(t, int64(2), rowCount(t, st, "source_exclusions"))
}

func TestExclusionsReplaceOrderAndClear(t *testing.T) {
	st, uid, fid := setup(t)

	got, err := st.ListExclusions(ctx, fid)
	require.NoError(t, err)
	require.NotNil(t, got, "no rules is an empty list, not nil")
	require.Empty(t, got)

	require.NoError(t, st.ReplaceExclusions(ctx, uid, fid, []string{"z", "a", "m"}))
	got, err = st.ListExclusions(ctx, fid)
	require.NoError(t, err)
	require.Equal(t, []string{"z", "a", "m"}, got, "the given order is kept, not sorted")

	require.NoError(t, st.ReplaceExclusions(ctx, uid, fid, []string{"only"}))
	got, err = st.ListExclusions(ctx, fid)
	require.NoError(t, err)
	require.Equal(t, []string{"only"}, got, "a second replace drops the old rows")
	require.Equal(t, int64(1), rowCount(t, st, "source_exclusions"))

	require.NoError(t, st.ClearExclusions(ctx, uid, fid))
	got, err = st.ListExclusions(ctx, fid)
	require.NoError(t, err)
	require.NotNil(t, got)
	require.Empty(t, got)
	require.Zero(t, rowCount(t, st, "source_exclusions"))

	// An empty replace is a clear too.
	require.NoError(t, st.ReplaceExclusions(ctx, uid, fid, []string{"a"}))
	require.NoError(t, st.ReplaceExclusions(ctx, uid, fid, nil))
	require.Zero(t, rowCount(t, st, "source_exclusions"))
}

func TestExclusionsFolderChecks(t *testing.T) {
	st, uid, fid := setup(t)
	other := user(t, st, 2).ID

	require.ErrorIs(t, st.ReplaceExclusions(ctx, uid, fid+100, []string{"a"}), ErrNotFound)
	require.ErrorIs(t, st.ClearExclusions(ctx, uid, fid+100), ErrNotFound)
	require.ErrorIs(t, st.ReplaceExclusions(ctx, other, fid, []string{"a"}), ErrNotFound,
		"another user's folder looks missing")
	require.ErrorIs(t, st.ClearExclusions(ctx, other, fid), ErrNotFound)

	trashFolder(t, st, uid, fid)
	require.ErrorIs(t, st.ReplaceExclusions(ctx, uid, fid, []string{"a"}), ErrInBin)
	require.ErrorIs(t, st.ClearExclusions(ctx, uid, fid), ErrInBin)
}

func TestExclusionsPurgeRemovesRows(t *testing.T) {
	st, uid, fid := setup(t)
	require.NoError(t, st.ReplaceExclusions(ctx, uid, fid, []string{"a", "b"}))
	require.Equal(t, int64(2), rowCount(t, st, "source_exclusions"))

	trashID := trashFolder(t, st, uid, fid)
	purge(t, st, uid, trashID)
	require.Zero(t, rowCount(t, st, "source_exclusions"), "the foreign key cascades")

	got, err := st.ListExclusions(ctx, fid)
	require.NoError(t, err)
	require.Empty(t, got)
}

func TestStartScanCopiesTheRules(t *testing.T) {
	st, uid, fid := setup(t)

	require.NoError(t, st.ReplaceExclusions(ctx, uid, fid, []string{"a", "!b"}))
	scan := startScan(t, st, fid)
	require.Equal(t, `["a","!b"]`, scanRules(t, st, scan))

	// A later change leaves the copy of an old scan alone.
	require.NoError(t, st.ReplaceExclusions(ctx, uid, fid, []string{"c"}))
	require.Equal(t, `["a","!b"]`, scanRules(t, st, scan))

	// No rules is an empty JSON array, not an empty string.
	empty := folder(t, st, uid, "empty").ID
	require.Equal(t, "[]", scanRules(t, st, startScan(t, st, empty)))
}
