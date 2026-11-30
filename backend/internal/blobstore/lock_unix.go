//go:build unix

package blobstore

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

// ErrLocked means that another process holds the data directory lock.
var ErrLocked = errors.New("data directory is in use")

// Lock takes an exclusive flock on <dataDir>/server.lock and does not wait.
func Lock(dataDir string) (unlock func() error, err error) {
	f, err := os.OpenFile(filepath.Join(dataDir, "server.lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrLocked
		}
		return nil, err
	}
	return f.Close, nil
}
