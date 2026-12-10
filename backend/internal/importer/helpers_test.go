//go:build unix

package importer

// Tests in this package must not use t.Parallel(): some change the log output.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

var ctx = context.Background()

// checkPath stands in for api.ValidatePath, which this package cannot import.
func checkPath(p string) (string, error) {
	if strings.Contains(p, `\`) || !utf8.ValidString(p) {
		return "", errors.New("path contains a forbidden character")
	}
	return p, nil
}

type fixture struct {
	t                *testing.T
	dataDir, staging string
	st               *store.Store
	bs               *blobstore.Store
	db               *sql.DB // second handle, for row checks
	lock             *sync.Mutex
	uid, fid         int64
	opts             Options
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{t: t, dataDir: t.TempDir(), staging: t.TempDir(), lock: &sync.Mutex{}}
	dbPath := filepath.Join(f.dataDir, "db.sqlite")
	st, err := store.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	f.st = st
	f.bs, err = blobstore.New(f.dataDir)
	require.NoError(t, err)
	f.db, err = sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)")
	require.NoError(t, err)
	t.Cleanup(func() { _ = f.db.Close() })
	u, err := st.UpsertUser(ctx, "alice", 1, 1)
	require.NoError(t, err)
	f.uid = u.ID
	folder, err := st.CreateFolder(ctx, f.uid, "Camera", 1)
	require.NoError(t, err)
	f.fid = folder.ID
	f.opts = Options{
		Store: st, Blobs: f.bs, BlobLock: f.lock, CheckPath: checkPath,
		StagingDir: f.staging, DataDir: f.dataDir, FolderID: f.fid, MaxFileBytes: 1 << 30,
	}
	return f
}

func (f *fixture) importer() *Importer {
	f.t.Helper()
	i := New(f.opts)
	f.t.Cleanup(i.Close)
	return i
}

func wait(t *testing.T, i *Importer) {
	t.Helper()
	done := make(chan struct{})
	go func() { i.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Minute):
		require.FailNow(t, "the run did not finish")
	}
}

func (f *fixture) runOn(i *Importer) Status {
	f.t.Helper()
	require.NoError(f.t, i.Start(f.uid))
	wait(f.t, i)
	s := i.Status()
	require.False(f.t, s.Running)
	require.Positive(f.t, s.StartedAt)
	require.GreaterOrEqual(f.t, s.FinishedAt, s.StartedAt)
	return s
}

func (f *fixture) run() Status {
	f.t.Helper()
	return f.runOn(f.importer())
}

type counts struct{ Ingested, Bytes, Skipped, Changing, Ignored, Failed int64 }

func countsOf(s Status) counts {
	return counts{s.Ingested, s.Bytes, s.Skipped, s.Changing, s.Ignored, s.Failed}
}

var oldTime = time.Date(2020, 5, 17, 10, 11, 12, 0, time.UTC)

func (f *fixture) path(rel string) string { return filepath.Join(f.staging, filepath.FromSlash(rel)) }

// write puts a staging file with a fixed old modification time.
func (f *fixture) write(rel, content string) {
	f.t.Helper()
	p := f.path(rel)
	require.NoError(f.t, os.MkdirAll(filepath.Dir(p), 0o700))
	require.NoError(f.t, os.WriteFile(p, []byte(content), 0o600))
	require.NoError(f.t, os.Chtimes(p, oldTime, oldTime))
}

func shaOf(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func (f *fixture) count(query string, args ...any) int {
	f.t.Helper()
	var n int
	require.NoError(f.t, f.db.QueryRow(query, args...).Scan(&n), query)
	return n
}

func (f *fixture) versions() int { return f.count("SELECT COUNT(*) FROM versions") }

// ledger gives "path sha status error" for each row, sorted.
func (f *fixture) ledger() []string {
	f.t.Helper()
	rows, err := f.db.Query("SELECT source_path, sha256, status, error FROM import_ledger")
	require.NoError(f.t, err)
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var p, sha, status, reason string
		require.NoError(f.t, rows.Scan(&p, &sha, &status, &reason))
		out = append(out, row(p, sha, status, reason))
	}
	require.NoError(f.t, rows.Err())
	slices.Sort(out)
	return out
}

func row(p, sha, status, reason string) string {
	return fmt.Sprintf("%q %s %s %q", p, sha, status, reason)
}

// tableCounts counts the rows of every table.
func (f *fixture) tableCounts() map[string]int {
	f.t.Helper()
	m := map[string]int{}
	for _, name := range []string{"users", "folders", "files", "versions", "scans", "dirs", "trash", "blobs", "import_ledger"} {
		m[name] = f.count("SELECT COUNT(*) FROM " + name)
	}
	return m
}

func (f *fixture) files() []store.FileInfo {
	f.t.Helper()
	files, err := f.st.ListFiles(ctx, f.fid, "", 1000)
	require.NoError(f.t, err)
	return files
}

func (f *fixture) paths() []string {
	f.t.Helper()
	out := []string{}
	for _, fi := range f.files() {
		out = append(out, fi.Path)
	}
	slices.Sort(out)
	return out
}

func (f *fixture) blobs() []string {
	f.t.Helper()
	out := []string{}
	require.NoError(f.t, f.bs.Walk(func(_ int64, sha string, _ int64) error {
		out = append(out, sha)
		return nil
	}))
	slices.Sort(out)
	return out
}

func (f *fixture) blobContent(sha string) string {
	f.t.Helper()
	b, err := os.ReadFile(f.bs.Path(f.uid, sha))
	require.NoError(f.t, err)
	return string(b)
}

func (f *fixture) tmp() []string {
	f.t.Helper()
	entries, err := os.ReadDir(filepath.Join(f.dataDir, "tmp"))
	require.NoError(f.t, err)
	out := []string{}
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

// tree describes every entry below dir: name, mode, size and modification time.
func tree(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	require.NoError(t, filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		out = append(out, fmt.Sprintf("%s %s %d %d", p, info.Mode(), info.Size(), info.ModTime().UnixNano()))
		return nil
	}))
	return out
}

type readerFunc func([]byte) (int, error)

func (r readerFunc) Read(p []byte) (int, error) { return r(p) }

// onPass makes wrapSource call fn at the first read of read pass number n (from 1).
func onPass(i *Importer, n int, fn func()) *int {
	passes := new(int)
	i.wrapSource = func(r io.Reader) io.Reader {
		*passes++
		this, done := *passes, false
		return readerFunc(func(p []byte) (int, error) {
			k, err := r.Read(p)
			if this == n && !done {
				done = true
				fn()
			}
			return k, err
		})
	}
	return passes
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func captureLog(t *testing.T) *syncBuffer {
	t.Helper()
	buf := &syncBuffer{}
	prev := log.Writer()
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(prev) })
	return buf
}
