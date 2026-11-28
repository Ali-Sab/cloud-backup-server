//go:build unix

package blobstore

import "syscall"

// FreeBytes returns the free bytes for unprivileged users on the data directory's filesystem.
func (s *Store) FreeBytes() (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(s.dataDir, &st); err != nil {
		return 0, err
	}
	// The field types differ per platform, so both operands are converted.
	return uint64(st.Bavail) * uint64(st.Bsize), nil
}
