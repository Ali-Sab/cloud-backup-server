package blobstore

import (
	"bytes"
	"io"
	"io/fs"
	"math/rand"
	"os"
	"testing"

	"github.com/stretchr/testify/require"
)

// A pipe accepts writes but rejects Sync, so an error from Write shows that it called Sync.
func TestSyncWriterSyncsAtEverySyncEveryBytes(t *testing.T) {
	r, f, err := os.Pipe()
	require.NoError(t, err)
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		_, _ = io.Copy(io.Discard, r)
	}()
	t.Cleanup(func() {
		f.Close()
		<-drained
		r.Close()
	})
	w := &syncWriter{f: f}

	write := func(size int) error {
		t.Helper()
		n, err := w.Write(make([]byte, size))
		require.Equal(t, size, n)
		return err
	}
	requireSyncError := func(err error, msg string) {
		t.Helper()
		var pathErr *fs.PathError
		require.ErrorAs(t, err, &pathErr, msg)
		require.Equal(t, "sync", pathErr.Op, msg)
	}

	require.NoError(t, write(syncEvery/2), "half of syncEvery")
	require.NoError(t, write(syncEvery-syncEvery/2-1), "one byte below syncEvery in total")
	requireSyncError(write(1), "the total reaches syncEvery")
	require.NoError(t, write(syncEvery-1), "the count starts again after a sync")
	requireSyncError(write(1), "the total reaches syncEvery again")
}

func TestReceiveLargerThanSyncEvery(t *testing.T) {
	s, _ := newBlobs(t)
	data := make([]byte, 2*syncEvery+7)
	_, err := rand.New(rand.NewSource(3)).Read(data)
	require.NoError(t, err)

	p, err := s.Receive(bytes.NewReader(data), int64(len(data)))
	require.NoError(t, err)
	require.Equal(t, shaOf(data), p.SHA256)
	require.Equal(t, int64(len(data)), p.Size)
	got, err := os.ReadFile(p.tmpPath)
	require.NoError(t, err)
	require.True(t, bytes.Equal(data, got), "tmp bytes differ from the input")
	require.NoError(t, p.Discard())
}

func TestFits(t *testing.T) {
	const size, minFree = 60, 40
	for _, tc := range []struct {
		name string
		free uint64
		want bool
	}{
		{"one below", size + minFree - 1, false},
		{"equal", size + minFree, true},
		{"one above", size + minFree + 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, Fits(tc.free, size, minFree))
		})
	}
}
