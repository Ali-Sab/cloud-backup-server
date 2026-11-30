package api

// A log line names the operation and the cause. It never holds a file path or a file hash.

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
)

func requireNoPathInLog(t *testing.T, logs *syncBuffer, e *env, sha, op string, cause error) {
	t.Helper()
	text := logs.String()
	require.Contains(t, text, op+": ")
	if cause != nil {
		require.Contains(t, text, cause.Error())
	}
	require.NotContains(t, text, e.dir)
	require.NotContains(t, text, sha)
}

func TestLogOfMissingBlobHasNoPath(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "gone")
	e.removeBlobFile(a.uid, "gone")
	logs := captureLog(t)
	requireStatus(t, a.content(fid, "a.txt", 0), http.StatusInternalServerError)
	requireNoPathInLog(t, logs, e, shaOf([]byte("gone")), "open stored blob", syscall.ENOENT)
}

func TestLogOfFailedPrecheckHasNoPath(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "again")
	orig := blobstore.HashFile
	t.Cleanup(func() { blobstore.HashFile = orig })
	blobstore.HashFile = func(path string) (string, int64, error) {
		return "", 0, &fs.PathError{Op: "open", Path: path, Err: syscall.EIO}
	}
	logs := captureLog(t)
	requireStatus(t, a.upload(fid, "a.txt", []byte("again"), nil), http.StatusInternalServerError)
	requireNoPathInLog(t, logs, e, shaOf([]byte("again")), "precheck upload", syscall.EIO)
}

func TestLogOfFailedBlobRemoveHasNoPath(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	sha := shaOf([]byte("a directory"))
	// A directory that is not empty cannot be removed.
	require.NoError(t, os.MkdirAll(filepath.Join(e.bs.Path(a.uid, sha), "child"), 0o700))
	e.s.unreferenced = func(context.Context, int64) ([]string, error) { return []string{sha}, nil }
	logs := captureLog(t)
	e.s.GCBlobs(ctx, a.uid)
	requireNoPathInLog(t, logs, e, sha, "blob gc: remove", syscall.ENOTEMPTY)
}

func TestLogOfFailedGCQueryHasNoPath(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	sha := shaOf([]byte("query"))
	e.s.unreferenced = func(context.Context, int64) ([]string, error) {
		return nil, &fs.PathError{Op: "open", Path: e.bs.Path(a.uid, sha), Err: syscall.EIO}
	}
	logs := captureLog(t)
	e.s.GCBlobs(ctx, a.uid)
	requireNoPathInLog(t, logs, e, sha, "blob gc", syscall.EIO)
}

func TestLogOfFailedReceiveHasNoPath(t *testing.T) {
	e, a, fid := setupFolder(t)
	tmp := filepath.Join(e.dir, "tmp")
	require.NoError(t, os.RemoveAll(tmp))
	require.NoError(t, os.WriteFile(tmp, nil, 0o600))
	logs := captureLog(t)
	requireStatus(t, a.upload(fid, "a.txt", []byte("content"), nil), http.StatusInternalServerError)
	requireNoPathInLog(t, logs, e, shaOf([]byte("content")), "receive upload", syscall.ENOTDIR)
}

func TestLogOfUnexpectedStoreErrorHasNoPath(t *testing.T) {
	e := newEnv(t)
	sha := shaOf([]byte("commit"))
	blob := e.bs.Path(1, sha)
	err := errors.Join(
		&os.LinkError{Op: "rename", Old: filepath.Join(e.dir, "tmp", "up-1"), New: blob, Err: syscall.EIO},
		&fs.PathError{Op: "remove", Path: blob, Err: syscall.EACCES},
	)
	logs := captureLog(t)
	w := httptest.NewRecorder()
	writeStoreError(w, "record upload", err)
	require.Equal(t, http.StatusInternalServerError, w.Code)
	requireNoPathInLog(t, logs, e, sha, "record upload", syscall.EACCES)
}
