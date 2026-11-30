//go:build unix

package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestRunBlobDirErrorHasNoBlobPath(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read a directory with mode 000")
	}
	keepUmask(t)
	captureLog(t)
	dir := t.TempDir()
	userDir := filepath.Join(dir, "blobs", "1")
	require.NoError(t, os.MkdirAll(userDir, 0o700))
	require.NoError(t, os.Chmod(userDir, 0))
	t.Cleanup(func() { _ = os.Chmod(userDir, 0o700) })

	runCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	err := run(runCtx, getenv(runVars(t, dir)))
	require.ErrorContains(t, err, "check blob directory")
	require.NotContains(t, err.Error(), "blobs/1")
}
