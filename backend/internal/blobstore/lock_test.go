//go:build unix

package blobstore

// Tests that change the umask must not use t.Parallel().

import (
	"io"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLockAllowsOneHolder(t *testing.T) {
	old := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(old) })
	dir := t.TempDir()
	lockFile := filepath.Join(dir, "server.lock")

	unlock, err := Lock(dir)
	require.NoError(t, err)
	requireMode(t, lockFile, 0o600)

	_, err = Lock(dir)
	require.ErrorIs(t, err, ErrLocked, "the second call does not wait")

	// A refused call must not release the lock of the holder.
	_, err = Lock(dir)
	require.ErrorIs(t, err, ErrLocked)

	require.NoError(t, unlock())
	requireMode(t, lockFile, 0o600)

	again, err := Lock(dir)
	require.NoError(t, err)
	require.NoError(t, again())
	_, err = os.Stat(lockFile)
	require.NoError(t, err, "the lock file stays")
}

func TestLockReportsOtherErrors(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing")
	_, err := Lock(missing)
	require.ErrorIs(t, err, os.ErrNotExist)
	require.NotErrorIs(t, err, ErrLocked)
	_, err = os.Stat(missing)
	require.ErrorIs(t, err, os.ErrNotExist, "no directory is created")
}

func TestOpenExistingKeepsUploadsInProgress(t *testing.T) {
	s, dir := newBlobs(t)
	sha := put(t, s, 1, "hello")
	inProgress := filepath.Join(dir, "tmp", "up-in-progress")
	require.NoError(t, os.WriteFile(inProgress, []byte("part"), 0o600))

	opened, err := OpenExisting(dir)
	require.NoError(t, err)
	requireContent(t, inProgress, "part")

	f, err := opened.Open(1, sha)
	require.NoError(t, err)
	defer f.Close()
	got, err := io.ReadAll(f)
	require.NoError(t, err)
	require.Equal(t, "hello", string(got))
}

func TestOpenExistingCreatesNothing(t *testing.T) {
	dir := t.TempDir()
	_, err := OpenExisting(dir)
	require.Error(t, err)
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Empty(t, entries)
}

func TestOpenExistingRefusesBlobsThatIsNotADirectory(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "blobs"), []byte("x"), 0o600))
	_, err := OpenExisting(dir)
	require.Error(t, err)
	requireContent(t, filepath.Join(dir, "blobs"), "x")
}
