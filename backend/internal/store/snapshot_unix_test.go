//go:build unix

package store

// This test changes the umask, so it must not use t.Parallel().

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSnapshotIsACompleteOwnerOnlyCopy(t *testing.T) {
	st := newStore(t)
	uid, fid := fillEveryTable(t, st)
	want := dumpTables(t, st)
	for table, rows := range want {
		require.NotEmpty(t, rows, table)
	}
	dir := t.TempDir()
	dest := filepath.Join(dir, "copy.sqlite")

	old := syscall.Umask(0)
	defer syscall.Umask(old)
	require.NoError(t, st.Snapshot(ctx, dest))
	syscall.Umask(old)

	info, err := os.Stat(dest)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), info.Mode().Perm())
	// Checked before the copy is opened, because an open database has side files.
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Len(t, entries, 1, "only the snapshot stays: %v", entries)

	snap := openAt(t, dest)
	require.False(t, snap.IsNew())
	require.Equal(t, want, dumpTables(t, snap))

	// The source store still works.
	rec(t, st, uid, fid, "after.txt", "after")
}
