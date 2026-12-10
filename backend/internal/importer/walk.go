package importer

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
)

type staged struct {
	rel   string // slash path below the staging root
	size  int64
	mtime time.Time
}

// CheckDirs refuses a staging directory that is missing, is inside dataDir, or holds it.
func CheckDirs(stagingDir, dataDir string) error {
	_, err := checkDirs(stagingDir, dataDir)
	return err
}

// checkDirs is CheckDirs. It also returns the staging directory that it examined.
func checkDirs(stagingDir, dataDir string) (os.FileInfo, error) {
	unreadable := func(err error) error {
		return errors.New("IMPORT_STAGING_DIR cannot be read: " + blobstore.ErrorText(err))
	}
	staging, err := resolve(stagingDir)
	if err != nil {
		return nil, unreadable(err)
	}
	info, err := os.Stat(staging)
	if err != nil {
		return nil, unreadable(err)
	}
	if !info.IsDir() {
		return nil, unreadable(syscall.ENOTDIR)
	}
	data, err := resolve(dataDir)
	if err != nil {
		return nil, unreadable(err)
	}
	inData, err := within(staging, data)
	if err != nil {
		return nil, unreadable(err)
	}
	holdsData, err := within(data, staging)
	if err != nil {
		return nil, unreadable(err)
	}
	if inData || holdsData {
		return nil, errors.New("IMPORT_STAGING_DIR must not be inside DATA_DIR, or hold it")
	}
	return info, nil
}

func resolve(dir string) (string, error) {
	p, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	return filepath.Abs(p)
}

// within reports whether p is parent or is below it. It compares files, not names, so a bind
// mount or a case-insensitive file system cannot hide an overlap.
func within(p, parent string) (bool, error) {
	want, err := os.Stat(parent)
	if err != nil {
		return false, err
	}
	for {
		info, err := os.Stat(p)
		if err != nil {
			return false, err
		}
		if os.SameFile(info, want) {
			return true, nil
		}
		up := filepath.Dir(p)
		if up == p {
			return false, nil
		}
		p = up
	}
}

// ignoredName reports whether the name belongs to the sync tool. A conflict copy is a normal file.
func ignoredName(name string) bool {
	switch name {
	case ".stfolder", ".stversions", ".stignore":
		return true
	}
	return strings.HasPrefix(name, ".syncthing.")
}

// list returns the regular files below root. It does not use fs.WalkDir over root.FS(), which
// fails on a name that is not UTF-8.
func (i *Importer) list(ctx context.Context, root *os.Root) ([]staged, error) {
	var out []staged
	var walk func(dir string) error
	walk = func(dir string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := i.readDir(root, dir)
		switch {
		case err != nil && dir == ".":
			return errStaging
		case errors.Is(err, fs.ErrNotExist):
			return nil
		case errors.Is(err, errNotRegular):
			i.update(func(s *Status) { s.Ignored++ })
			return nil
		case err != nil:
			// A directory gets no ledger row.
			i.note(dir, blobstore.ErrorText(err))
			return nil
		}
		for _, e := range entries {
			rel := path.Join(dir, e.Name())
			switch {
			case ignoredName(e.Name()) || (!e.IsDir() && !e.Type().IsRegular()):
				i.update(func(s *Status) { s.Ignored++ })
			case e.IsDir():
				if err := walk(rel); err != nil {
					return err
				}
			default:
				info, err := e.Info()
				switch {
				case errors.Is(err, fs.ErrNotExist):
				case err != nil:
					i.note(rel, blobstore.ErrorText(err))
				default:
					out = append(out, staged{rel: rel, size: info.Size(), mtime: info.ModTime()})
				}
			}
		}
		return nil
	}
	if err := walk("."); err != nil {
		return nil, err
	}
	return out, nil
}

// readDir returns the entries of a directory below root, sorted by name.
func (i *Importer) readDir(root *os.Root, dir string) ([]fs.DirEntry, error) {
	if dir != "." {
		info, err := root.Lstat(dir)
		if err != nil {
			return nil, err
		}
		if !info.IsDir() {
			return nil, errNotRegular
		}
	}
	d, err := root.Open(dir)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	entries, err := d.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	slices.SortFunc(entries, func(a, b fs.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
	return entries, nil
}

// openStaged opens a regular file below root and follows no symlink.
// os.Root blocks an escape, but it follows a link that stays inside, so each part is checked.
func openStaged(root *os.Root, rel string) (*os.File, os.FileInfo, error) {
	if !filepath.IsLocal(rel) {
		return nil, nil, errNotRegular
	}
	for n, c := range rel {
		if c != '/' {
			continue
		}
		info, err := root.Lstat(rel[:n])
		if err != nil {
			return nil, nil, err
		}
		if !info.IsDir() {
			return nil, nil, errNotRegular
		}
	}
	at, err := root.Lstat(rel)
	if err != nil {
		return nil, nil, err
	}
	if !at.Mode().IsRegular() {
		return nil, nil, errNotRegular
	}
	// O_NONBLOCK: a FIFO that replaces the file here cannot block the run.
	file, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, nil, err
	}
	if !info.Mode().IsRegular() || !os.SameFile(at, info) {
		file.Close()
		return nil, nil, errNotRegular
	}
	return file, info, nil
}
