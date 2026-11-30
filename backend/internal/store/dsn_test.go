package store

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDSNParametersAndEscapingPerMode(t *testing.T) {
	const (
		serve    = "_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-2048)&_txlock=immediate"
		read     = "mode=rw&_pragma=busy_timeout(5000)"
		snapshot = read + "&_pragma=synchronous(FULL)&_pragma=cache_size(-2048)"
	)
	for path, escaped := range map[string]string{
		"/data/db.sqlite":       "/data/db.sqlite",
		"/a#b/db.sqlite":        "/a%23b/db.sqlite",
		"/a?b/db.sqlite":        "/a%3Fb/db.sqlite",
		"/a%41b/db.sqlite":      "/a%2541b/db.sqlite",
		"/a b/db.sqlite":        "/a b/db.sqlite",
		"/%23?#%/db?x#y.sqlite": "/%2523%3F%23%25/db%3Fx%23y.sqlite",
	} {
		require.Equal(t, "file:"+escaped+"?"+serve, dsn(path, dsnServe), path)
		require.Equal(t, "file:"+escaped+"?"+read, dsn(path, dsnRead), path)
		require.Equal(t, "file:"+escaped+"?"+snapshot, dsn(path, dsnSnapshot), path)
	}
}

// entriesUnder lists everything below root, relative to it. A directory ends with "/".
func entriesUnder(t *testing.T, root string) []string {
	t.Helper()
	out := []string{}
	require.NoError(t, filepath.WalkDir(root, func(p string, e fs.DirEntry, err error) error {
		if err != nil || p == root {
			return err
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		if e.IsDir() {
			rel += "/"
		}
		out = append(out, filepath.ToSlash(rel))
		return nil
	}))
	slices.Sort(out)
	return out
}

// Each decoy is the directory that a path can turn into when SQLite reads it as URI syntax.
func TestDatabasePathCharactersArePartOfTheFileName(t *testing.T) {
	for _, tc := range []struct{ name, decoy string }{
		{"a#b", ""},
		{"a?b", ""},
		{"a%41b", "aAb"},
		{"a b", "a%20b"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// t.TempDir puts the subtest name, with these characters, into the parent path.
			root, err := os.MkdirTemp("", "dbpath")
			require.NoError(t, err)
			t.Cleanup(func() { _ = os.RemoveAll(root) })
			dir := filepath.Join(root, tc.name)
			require.NoError(t, os.Mkdir(dir, 0o700))
			want := []string{tc.name + "/"}
			if tc.decoy != "" {
				require.NoError(t, os.Mkdir(filepath.Join(root, tc.decoy), 0o700))
				want = append(want, tc.decoy+"/")
			}
			slices.Sort(want)

			missing := filepath.Join(dir, "missing.sqlite")
			_, err = SchemaVersion(ctx, missing)
			require.Error(t, err)
			require.Equal(t, want, entriesUnder(t, root), "a read of a missing file creates nothing")

			path := filepath.Join(dir, "db.sqlite")
			st := openAt(t, path)
			u := user(t, st, 1)
			info, err := os.Stat(path)
			require.NoError(t, err, "the database is at exactly this path")
			require.True(t, info.Mode().IsRegular())
			// The parameters are still parameters.
			var mode string
			require.NoError(t, st.db.QueryRow("PRAGMA journal_mode").Scan(&mode))
			require.Equal(t, "wal", mode)
			require.Equal(t, int64(1), count(t, st, "PRAGMA foreign_keys"))

			v, err := SchemaVersion(ctx, path)
			require.NoError(t, err)
			require.Equal(t, LatestSchema(), v)

			dest := filepath.Join(dir, "copy.sqlite")
			require.NoError(t, st.Snapshot(ctx, dest))
			copied := openAt(t, dest)
			require.False(t, copied.IsNew(), "the copy holds the schema")
			require.Equal(t, int64(1), count(t, copied, "SELECT COUNT(*) FROM users WHERE id=?", u.ID))
			require.NoError(t, copied.Close())
			require.NoError(t, st.Close())

			want = append(want, tc.name+"/copy.sqlite", tc.name+"/db.sqlite")
			slices.Sort(want)
			require.Equal(t, want, entriesUnder(t, root), "no file has another name or place")

			_, err = SchemaVersion(ctx, missing)
			require.Error(t, err)
			require.Equal(t, want, entriesUnder(t, root))
		})
	}
}
