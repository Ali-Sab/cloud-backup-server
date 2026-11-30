//go:build unix

package store

import (
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSnapshotDoesNotReplaceAMissingDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	st := openAt(t, path)
	fillEveryTable(t, st)
	require.NoError(t, os.Remove(path))
	dest := filepath.Join(t.TempDir(), "copy.sqlite")

	err := st.Snapshot(ctx, dest)

	require.Error(t, err)
	requireNoFile(t, path)
	requireNoFile(t, dest)
	requireNoFile(t, dest+".partial")
}

// Guard: a snapshot that cannot be made durable does not stay under its final name.
func TestSnapshotRemovesTheCopyWhenTheDirectorySyncFails(t *testing.T) {
	require.NotZero(t, os.Geteuid(), "run the tests as a user that file modes apply to")
	st := newStore(t)
	fillEveryTable(t, st)
	destDir := t.TempDir()
	dest := filepath.Join(destDir, "copy.sqlite")
	// Files can be made and renamed here, but the directory cannot be opened to sync it.
	require.NoError(t, os.Chmod(destDir, 0o300))
	t.Cleanup(func() { _ = os.Chmod(destDir, 0o700) })

	err := st.Snapshot(ctx, dest)

	require.ErrorIs(t, err, fs.ErrPermission)
	var pathErr *fs.PathError
	require.ErrorAs(t, err, &pathErr)
	require.Equal(t, "open", pathErr.Op)
	require.Equal(t, destDir, pathErr.Path)
	require.NoError(t, os.Chmod(destDir, 0o700))
	requireNoFile(t, dest)
	requireNoFile(t, dest+".partial")
}
