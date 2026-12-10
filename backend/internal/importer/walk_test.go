//go:build unix

package importer

import (
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestIgnoredName(t *testing.T) {
	for _, name := range []string{".stfolder", ".stversions", ".stignore", ".syncthing.IMG_1.JPG.tmp", ".syncthing."} {
		require.True(t, ignoredName(name), name)
	}
	for _, name := range []string{
		"IMG_1.JPG", ".hidden", ".DS_Store", ".stfolder.bak", "a.stignore", "x.syncthing.tmp",
		"a.sync-conflict-20200101-000000-ABCDEFG.jpg",
	} {
		require.False(t, ignoredName(name), name)
	}
}

func TestOpenStagedOpensARegularFile(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "a", "b"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "a", "b", "f"), []byte("content"), 0o600))
	root, err := os.OpenRoot(dir)
	require.NoError(t, err)
	defer root.Close()

	file, info, err := openStaged(root, "a/b/f")
	require.NoError(t, err)
	defer file.Close()
	require.Equal(t, int64(7), info.Size())
	got, err := io.ReadAll(file)
	require.NoError(t, err)
	require.Equal(t, "content", string(got))

	_, _, err = openStaged(root, "a/b/missing")
	require.ErrorIs(t, err, fs.ErrNotExist)
}

func TestOpenStagedRefusesEverythingElse(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "staging")
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "real"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "real", "f"), []byte("in"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(base, "outside"), []byte("out"), 0o600))
	for name, target := range map[string]string{
		"link-out-dir":  base,
		"link-in-dir":   "real", // os.Root alone follows a link that stays inside
		"link-out-file": filepath.Join(base, "outside"),
		"link-in-file":  "real/f",
	} {
		require.NoError(t, os.Symlink(target, filepath.Join(dir, name)))
	}
	require.NoError(t, syscall.Mkfifo(filepath.Join(dir, "pipe"), 0o600))
	root, err := os.OpenRoot(dir)
	require.NoError(t, err)
	defer root.Close()

	open := func(rel string) error {
		done := make(chan error, 1)
		go func() {
			file, _, err := openStaged(root, rel)
			if err == nil {
				_ = file.Close()
			}
			done <- err
		}()
		select {
		case err := <-done:
			return err
		case <-time.After(5 * time.Second):
			require.FailNow(t, "openStaged blocked", rel)
			return nil
		}
	}
	for _, rel := range []string{
		"../outside", filepath.Join(base, "outside"), filepath.Join(dir, "real", "f"),
		"link-out-dir/outside", "link-in-dir/f",
	} {
		require.Error(t, open(rel), rel)
	}
	for _, rel := range []string{"../outside", "link-out-file", "link-in-file", "pipe", "real"} {
		require.ErrorIs(t, open(rel), errNotRegular, rel)
	}
}

func TestCheckDirs(t *testing.T) {
	base := t.TempDir()
	mk := func(parts ...string) string {
		p := filepath.Join(append([]string{base}, parts...)...)
		require.NoError(t, os.MkdirAll(p, 0o700))
		return p
	}
	data := mk("data")
	staging := mk("staging")
	inData := mk("data", "deep", "in")
	link := filepath.Join(base, "link-into-data")
	require.NoError(t, os.Symlink(inData, link))
	dataLink := filepath.Join(base, "link-to-base")
	require.NoError(t, os.Symlink(base, dataLink))
	file := filepath.Join(base, "file")
	require.NoError(t, os.WriteFile(file, nil, 0o600))

	require.NoError(t, CheckDirs(staging, data))
	require.NoError(t, CheckDirs(mk("data-sync"), data), "a common name prefix is not nesting")

	const overlap = "IMPORT_STAGING_DIR must not be inside DATA_DIR, or hold it"
	for name, dirs := range map[string][2]string{
		"equal":                      {data, data},
		"below data":                 {inData, data},
		"holds data":                 {base, data},
		"link to a directory inside": {link, data},
		"data behind a link":         {staging, dataLink},
	} {
		require.EqualError(t, CheckDirs(dirs[0], dirs[1]), overlap, name)
	}
	for name, p := range map[string]string{"missing": filepath.Join(base, "missing"), "a file": file} {
		err := CheckDirs(p, data)
		require.Error(t, err, name)
		require.Contains(t, err.Error(), "IMPORT_STAGING_DIR", name)
		require.NotContains(t, err.Error(), base, name)
	}
	require.ErrorContains(t, CheckDirs(filepath.Join(base, "missing"), data), "IMPORT_STAGING_DIR cannot be read: ")
}
