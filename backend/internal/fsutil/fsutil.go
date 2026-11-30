// Package fsutil holds small file-system helpers. It imports no other package of this module.
package fsutil

import "os"

// SyncPath flushes a file or a directory to disk. It returns the first error of open, sync and close.
func SyncPath(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	err = f.Sync()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}
