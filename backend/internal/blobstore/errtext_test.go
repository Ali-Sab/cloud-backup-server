package blobstore

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestErrorText(t *testing.T) {
	sha := strings.Repeat("ab", 32)
	first := "/data/blobs/7/ab/ab/" + sha
	second := "/data/tmp/up-123456"
	pathErr := &fs.PathError{Op: "open", Path: first, Err: syscall.EIO}
	linkErr := &os.LinkError{Op: "rename", Old: second, New: first, Err: syscall.ENOSPC}
	pathText := "open: " + syscall.EIO.Error()
	linkText := "rename: " + syscall.ENOSPC.Error()

	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"nil", nil, ""},
		{"plain error", errors.New("database is closed"), "database is closed"},
		{"wrapped plain error", fmt.Errorf("step: %w", errors.New("boom")), "step: boom"},
		{"path error", pathErr, pathText},
		{"wrapped path error", fmt.Errorf("read %s: %w", first, pathErr), pathText},
		{"path error inside a path error", &fs.PathError{Op: "stat", Path: second, Err: pathErr}, "stat: " + pathText},
		{"link error", linkErr, linkText},
		{"wrapped link error", fmt.Errorf("place %s: %w", first, linkErr), linkText},
		{"joined link and path errors", errors.Join(linkErr, pathErr), pathText},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := ErrorText(tc.err)
			require.Equal(t, tc.want, got)
			for _, secret := range []string{first, second, sha} {
				require.NotContains(t, got, secret)
			}
		})
	}
}
