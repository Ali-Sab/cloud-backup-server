//go:build unix

package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// pruneTool calls runPrune and returns its output.
func pruneTool(t *testing.T, dataDir string, args ...string) toolOutput {
	t.Helper()
	var stdout, stderr strings.Builder
	done := make(chan int, 1)
	go func() {
		done <- runPrune(ctx, args, getenv(map[string]string{"DATA_DIR": dataDir}), &stdout, &stderr)
	}()
	select {
	case code := <-done:
		return toolOutput{code: code, stdout: stdout.String(), stderr: stderr.String()}
	case <-time.After(60 * time.Second):
		require.FailNow(t, "the tool did not return within 60 s")
		return toolOutput{}
	}
}

// importStaged writes content to the staging file and records it as imported.
func importStaged(t *testing.T, d *toolData, staging, rel, content string) string {
	t.Helper()
	p := filepath.Join(staging, filepath.FromSlash(rel))
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o700))
	require.NoError(t, os.WriteFile(p, []byte(content), 0o600))
	sha := commitBlob(t, d.bs, d.uid, content)
	_, err := d.st.RecordImport(ctx, store.NewVersion{
		UserID: d.uid, FolderID: d.fid, Path: rel, SHA256: sha,
		Size: int64(len(content)), MtimeMs: 1, Now: 1,
	})
	require.NoError(t, err)
	return sha
}

func pruneArgs(staging string, fid int64, extra ...string) []string {
	return append([]string{"--staging", staging, "--folder", strconv.FormatInt(fid, 10)}, extra...)
}

func TestPruneCommandRefusesBadArguments(t *testing.T) {
	d := newToolData(t)
	d.close()
	staging := stagingWith(t, map[string]string{"a.jpg": "a"})
	id := strconv.FormatInt(d.fid, 10)

	for name, args := range map[string][]string{
		"no staging":      {"--folder", id},
		"no folder":       {"--staging", staging},
		"negative folder": {"--staging", staging, "--folder", "-1"},
		"unknown flag":    {"--staging", staging, "--folder", id, "--nope"},
		"leftover arg":    {"--staging", staging, "--folder", id, "extra"},
	} {
		t.Run(name, func(t *testing.T) {
			o := pruneTool(t, d.dir, args...)
			requireCode(t, o, 2)
		})
	}

	// The staging directory must not be the data directory or hold it.
	o := pruneTool(t, d.dir, "--staging", d.dir, "--folder", id)
	requireCode(t, o, 2)

	// A missing folder is a failure, not a refusal.
	o = pruneTool(t, d.dir, "--staging", staging, "--folder", "999")
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, "not found")
}

func TestPruneDryRunDeletesNothing(t *testing.T) {
	d := newToolData(t)
	defer d.close()
	staging := t.TempDir()
	importStaged(t, d, staging, "2025-01-01/a.jpg", "imported")
	require.NoError(t, os.MkdirAll(filepath.Join(staging, "2025-01-02"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(staging, "2025-01-02/b.jpg"), []byte("new"), 0o600))

	o := pruneTool(t, d.dir, pruneArgs(staging, d.fid)...)
	requireCode(t, o, 0)
	require.Contains(t, o.stdout, "checked 2 files: 1 safe to prune")
	require.Contains(t, o.stdout, "nothing was deleted")
	require.Contains(t, o.stderr, "")

	for _, rel := range []string{"2025-01-01/a.jpg", "2025-01-02/b.jpg"} {
		_, err := os.Stat(filepath.Join(staging, rel))
		require.NoError(t, err, rel)
	}
	require.Equal(t, int64(1), dataCounts(t, d.dbPath(), "files")["files"])
}

func TestPruneApplyDeletesOnlyImportedFiles(t *testing.T) {
	d := newToolData(t)
	defer d.close()
	staging := t.TempDir()
	importStaged(t, d, staging, "a.jpg", "imported")
	require.NoError(t, os.WriteFile(filepath.Join(staging, "b.jpg"), []byte("new"), 0o600))
	// A path that was imported, then changed on disk.
	importStaged(t, d, staging, "c.jpg", "old")
	require.NoError(t, os.WriteFile(filepath.Join(staging, "c.jpg"), []byte("newer"), 0o600))

	before := dataCounts(t, d.dbPath(), "files", "versions", "blobs", "import_ledger")
	o := pruneTool(t, d.dir, pruneArgs(staging, d.fid, "--apply")...)
	requireCode(t, o, 0)
	require.Contains(t, o.stdout, "deleted 1 files")
	require.Contains(t, o.stdout, "2 kept, 0 problems")
	// The server's rows are unchanged: the tool is read-only.
	require.Equal(t, before, dataCounts(t, d.dbPath(), "files", "versions", "blobs", "import_ledger"))

	_, err := os.Stat(filepath.Join(staging, "a.jpg"))
	require.ErrorIs(t, err, os.ErrNotExist)
	for _, rel := range []string{"b.jpg", "c.jpg"} {
		_, err := os.Stat(filepath.Join(staging, rel))
		require.NoError(t, err, rel)
	}
}

func TestPruneKeepsAFileWhenTheStoredCopyIsMissing(t *testing.T) {
	d := newToolData(t)
	defer d.close()
	staging := t.TempDir()
	sha := importStaged(t, d, staging, "a.jpg", "imported")
	d.removeBlob(sha)

	o := pruneTool(t, d.dir, pruneArgs(staging, d.fid, "--apply")...)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, "missing or damaged")
	_, err := os.Stat(filepath.Join(staging, "a.jpg"))
	require.NoError(t, err)
}

func TestPruneKeepsAFileWhenTheStoredCopyIsDamagedAtTheSameSize(t *testing.T) {
	d := newToolData(t)
	defer d.close()
	staging := t.TempDir()
	sha := importStaged(t, d, staging, "a.jpg", "imported")
	blob := d.bs.Path(d.uid, sha)
	require.NoError(t, os.Chmod(blob, 0o600))
	require.NoError(t, os.WriteFile(blob, []byte("IMPORTED"), 0o600))

	o := pruneTool(t, d.dir, pruneArgs(staging, d.fid, "--apply")...)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, "missing or damaged")
	_, err := os.Stat(filepath.Join(staging, "a.jpg"))
	require.NoError(t, err)
}

func TestPruneKeepsAFileWithNoLiveServerCopy(t *testing.T) {
	d := newToolData(t)
	defer d.close()
	staging := t.TempDir()
	importStaged(t, d, staging, "a.jpg", "imported")
	_, err := d.st.TrashFile(ctx, d.uid, d.fid, "a.jpg", 2)
	require.NoError(t, err)

	o := pruneTool(t, d.dir, pruneArgs(staging, d.fid, "--apply")...)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, "no live copy")
	_, err = os.Stat(filepath.Join(staging, "a.jpg"))
	require.NoError(t, err)
}

func TestPruneSkipsSyncToolFilesAndNonRegularFiles(t *testing.T) {
	d := newToolData(t)
	defer d.close()
	staging := t.TempDir()
	for _, dir := range []string{".stfolder", ".stversions"} {
		require.NoError(t, os.MkdirAll(filepath.Join(staging, dir), 0o700))
		require.NoError(t, os.WriteFile(filepath.Join(staging, dir, "x.jpg"), []byte("x"), 0o600))
	}
	for _, name := range []string{".stignore", ".syncthing.a.jpg.tmp"} {
		require.NoError(t, os.WriteFile(filepath.Join(staging, name), []byte("x"), 0o600))
	}
	require.NoError(t, os.Symlink("/etc/hostname", filepath.Join(staging, "link.jpg")))

	o := pruneTool(t, d.dir, pruneArgs(staging, d.fid)...)
	requireCode(t, o, 0)
	require.Contains(t, o.stdout, "checked 0 files")
}
