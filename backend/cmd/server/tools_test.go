//go:build unix

package main

// Tests in this package must not use t.Parallel(): they change the umask, the log output
// and wrapSource.

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// ---- Data ----

type toolData struct {
	t        *testing.T
	dir      string
	st       *store.Store
	bs       *blobstore.Store
	uid, fid int64
}

// newDataIn gives dir a database with one user and the folder "docs".
func newDataIn(t *testing.T, dir string) *toolData {
	t.Helper()
	keepUmask(t)
	d := &toolData{t: t, dir: dir}
	d.open()
	bs, err := blobstore.New(dir)
	require.NoError(t, err)
	d.bs = bs
	d.uid = newUser(t, d.st, "alice", 1)
	d.fid = d.folder("docs")
	return d
}

func newToolData(t *testing.T) *toolData {
	t.Helper()
	return newDataIn(t, t.TempDir())
}

func (d *toolData) open() {
	d.t.Helper()
	st, err := store.Open(d.dbPath())
	require.NoError(d.t, err)
	d.t.Cleanup(func() { _ = st.Close() })
	d.st = st
}

func (d *toolData) close() {
	d.t.Helper()
	require.NoError(d.t, d.st.Close())
}

func (d *toolData) dbPath() string { return filepath.Join(d.dir, "db.sqlite") }

func (d *toolData) folder(name string) int64 {
	d.t.Helper()
	f, err := d.st.CreateFolder(ctx, d.uid, name, 1)
	require.NoError(d.t, err)
	return f.ID
}

// commitBlob stores content as a blob file of the user. It adds no database row.
func commitBlob(t *testing.T, bs *blobstore.Store, uid int64, content string) (sha string) {
	t.Helper()
	pend, err := bs.Receive(strings.NewReader(content), 1<<30)
	require.NoError(t, err)
	pre, err := bs.Precheck(uid, pend.SHA256, pend.Size)
	require.NoError(t, err)
	_, _, err = bs.Commit(uid, pend, pre)
	require.NoError(t, err)
	return pend.SHA256
}

func (d *toolData) record(fid int64, path, sha string, size, mtimeMs int64) *store.RecordResult {
	d.t.Helper()
	res, err := d.st.RecordVersion(ctx, store.NewVersion{
		UserID: d.uid, FolderID: fid, Path: path, SHA256: sha, Size: size, MtimeMs: mtimeMs, Now: 1,
	})
	require.NoError(d.t, err)
	return res
}

// add stores a file in the folder "docs" and returns its content hash.
func (d *toolData) add(path, content string) string {
	d.t.Helper()
	return d.addAt(d.fid, path, content, 1_600_000_000_000)
}

func (d *toolData) addAt(fid int64, path, content string, mtimeMs int64) string {
	d.t.Helper()
	sha := commitBlob(d.t, d.bs, d.uid, content)
	d.record(fid, path, sha, int64(len(content)), mtimeMs)
	return sha
}

func (d *toolData) blobPath(sha string) string { return d.bs.Path(d.uid, sha) }

func (d *toolData) overwriteBlob(sha, content string) {
	d.t.Helper()
	require.NoError(d.t, os.WriteFile(d.blobPath(sha), []byte(content), 0o600))
}

func (d *toolData) removeBlob(sha string) {
	d.t.Helper()
	require.NoError(d.t, os.Remove(d.blobPath(sha)))
}

func (d *toolData) session(hash, kind string) {
	d.t.Helper()
	_, err := d.st.CreateSession(ctx, d.uid, kind, "PC", hash, "refresh", 1, 1, int64(1)<<50)
	require.NoError(d.t, err)
}

// rawDB opens a database without the store, so it does not migrate. Foreign keys are off.
func rawDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(5000)")
	require.NoError(t, err)
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func rawExec(t *testing.T, path, query string, args ...any) {
	t.Helper()
	db := rawDB(t, path)
	_, err := db.Exec(query, args...)
	require.NoError(t, err, query)
	require.NoError(t, db.Close())
}

func rawInt(t *testing.T, path, query string, args ...any) int64 {
	t.Helper()
	db := rawDB(t, path)
	var n int64
	require.NoError(t, db.QueryRow(query, args...).Scan(&n), query)
	require.NoError(t, db.Close())
	return n
}

func sessionCount(t *testing.T, dbPath string) int64 {
	t.Helper()
	return rawInt(t, dbPath, "SELECT COUNT(*) FROM sessions")
}

func copyFile(t *testing.T, from, to string) {
	t.Helper()
	b, err := os.ReadFile(from)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(to, b, 0o600))
}

func requireAbsent(t *testing.T, path string) {
	t.Helper()
	_, err := os.Lstat(path)
	require.ErrorIs(t, err, fs.ErrNotExist, "%s must not exist", path)
}

func requireFileContent(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	require.NoError(t, err)
	require.True(t, want == string(got), "wrong content in %s (%d bytes, want %d)", path, len(got), len(want))
}

// regularFiles lists the files below dir, relative to it. A missing dir has none.
func regularFiles(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil {
			if p == dir && os.IsNotExist(err) {
				return fs.SkipAll
			}
			return err
		}
		if e.Type().IsRegular() {
			rel, err := filepath.Rel(dir, p)
			if err != nil {
				return err
			}
			out = append(out, filepath.ToSlash(rel))
		}
		return nil
	})
	require.NoError(t, err)
	return out
}

func dirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return []string{}
	}
	require.NoError(t, err)
	out := []string{}
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

// ---- Running a tool ----

type toolFunc func(context.Context, []string, func(string) string, io.Writer, io.Writer) int

type toolOutput struct {
	code           int
	stdout, stderr string
}

func (o toolOutput) all() string { return o.stdout + o.stderr }

func runToolCtx(t *testing.T, c context.Context, fn toolFunc, dataDir string, args ...string) toolOutput {
	t.Helper()
	var stdout, stderr bytes.Buffer
	done := make(chan int, 1)
	go func() { done <- fn(c, args, getenv(map[string]string{"DATA_DIR": dataDir}), &stdout, &stderr) }()
	select {
	case code := <-done:
		return toolOutput{code: code, stdout: stdout.String(), stderr: stderr.String()}
	case <-time.After(60 * time.Second):
		require.FailNow(t, "the tool did not return within 60 s")
		return toolOutput{}
	}
}

func runTool(t *testing.T, fn toolFunc, dataDir string, args ...string) toolOutput {
	t.Helper()
	return runToolCtx(t, ctx, fn, dataDir, args...)
}

func requireCode(t *testing.T, o toolOutput, want int) {
	t.Helper()
	require.Equal(t, want, o.code, "stdout: %.2000s\nstderr: %.2000s", o.stdout, o.stderr)
}

func (d *toolData) verify(args ...string) toolOutput {
	d.t.Helper()
	return runTool(d.t, runVerify, d.dir, args...)
}

func (d *toolData) export(fid int64, to string) toolOutput {
	d.t.Helper()
	return runTool(d.t, runExport, d.dir, "--folder", strconv.FormatInt(fid, 10), "--to", to)
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// replaceSource replaces wrapSource until the end of the test.
func replaceSource(t *testing.T, wrap func(io.Reader) io.Reader) {
	t.Helper()
	old := wrapSource
	wrapSource = wrap
	t.Cleanup(func() { wrapSource = old })
}

// onFirstRead runs fn after the first read of any file, and counts all reads.
func onFirstRead(t *testing.T, fn func()) *int {
	t.Helper()
	reads := new(int)
	replaceSource(t, func(r io.Reader) io.Reader {
		return readerFunc(func(p []byte) (int, error) {
			n, err := r.Read(p)
			*reads++
			if *reads == 1 {
				fn()
			}
			return n, err
		})
	})
	return reads
}

func bigContent() string { return strings.Repeat("0123456789abcdef", 3<<16) } // 3 MiB

// ---- command and common checks ----

func runCommand(t *testing.T, vars map[string]string, args ...string) toolOutput {
	t.Helper()
	limited, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var stdout, stderr bytes.Buffer
	code := command(limited, args, getenv(vars), &stdout, &stderr)
	return toolOutput{code: code, stdout: stdout.String(), stderr: stderr.String()}
}

func TestCommandRefusesBadArguments(t *testing.T) {
	keepUmask(t)
	captureLog(t)

	o := runCommand(t, nil, "bogus")
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, `unknown command "bogus"`)
	require.Contains(t, o.stderr, "usage: server [serve | verify [--hash] [--quarantine] | export --folder <id> --to <dir> | after-restore | import --dry-run --staging <dir> --folder <id> | prune --staging <dir> --folder <id> [--apply]]")

	o = runCommand(t, nil, "serve", "extra")
	requireCode(t, o, 2)
	require.Contains(t, o.stderr, "usage: server")
}

func TestCommandServeFailureExitsWithOne(t *testing.T) {
	for name, args := range map[string][]string{"no arguments": nil, "serve": {"serve"}} {
		t.Run(name, func(t *testing.T) {
			keepUmask(t)
			logs := captureLog(t)
			vars := runVars(t, filepath.Join(t.TempDir(), "data"))
			delete(vars, "JWT_ISSUER")
			requireCode(t, runCommand(t, vars, args...), 1)
			require.Contains(t, logs.String(), "JWT_ISSUER")
		})
	}
}

func TestCommandRunsEachTool(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	d.close()
	vars := map[string]string{"DATA_DIR": d.dir}

	o := runCommand(t, vars, "verify")
	requireCode(t, o, 0)
	require.Contains(t, o.all(), "checked 1 blobs, 0 with problems")
	requireCode(t, runCommand(t, vars, "verify", "--quarantine"), 2)

	to := filepath.Join(t.TempDir(), "out")
	requireCode(t, runCommand(t, vars, "export", "--folder", strconv.FormatInt(d.fid, 10), "--to", to), 0)
	requireFileContent(t, filepath.Join(to, "a.txt"), "a")

	o = runCommand(t, vars, "after-restore")
	requireCode(t, o, 0)
	require.Contains(t, o.all(), "restored database prepared")
}

func toolCalls(to string) map[string]struct {
	fn   toolFunc
	args []string
} {
	type call = struct {
		fn   toolFunc
		args []string
	}
	return map[string]call{
		"verify":        {runVerify, nil},
		"export":        {runExport, []string{"--folder", "1", "--to", to}},
		"after-restore": {runAfterRestore, nil},
	}
}

func TestToolsRefuseAMissingDatabase(t *testing.T) {
	to := filepath.Join(t.TempDir(), "out")
	for name, call := range toolCalls(to) {
		t.Run(name, func(t *testing.T) {
			keepUmask(t)
			dir := t.TempDir()
			o := runTool(t, call.fn, dir, call.args...)
			requireCode(t, o, 2)
			require.Contains(t, o.all(), "no database in the data directory")
			require.Empty(t, dirNames(t, dir), "nothing is created")
			requireAbsent(t, to)
		})
		t.Run(name+" with an empty file", func(t *testing.T) {
			keepUmask(t)
			dir := t.TempDir()
			require.NoError(t, os.WriteFile(filepath.Join(dir, "db.sqlite"), nil, 0o600))
			requireCode(t, runTool(t, call.fn, dir, call.args...), 2)
			require.Equal(t, []string{"db.sqlite"}, dirNames(t, dir))
			info, err := os.Stat(filepath.Join(dir, "db.sqlite"))
			require.NoError(t, err)
			require.Zero(t, info.Size())
		})
	}
}

func TestToolsRefuseExtraArgumentsAndUnknownFlags(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	d.session("h1", "web")
	d.close()
	to := filepath.Join(t.TempDir(), "out")
	exportArgs := []string{"--folder", strconv.FormatInt(d.fid, 10), "--to", to}

	for name, tc := range map[string]struct {
		fn   toolFunc
		args []string
	}{
		"verify extra":        {runVerify, []string{"hash"}},
		"verify unknown":      {runVerify, []string{"--bogus"}},
		"verify help":         {runVerify, []string{"--help"}},
		"export extra":        {runExport, append(append([]string{}, exportArgs...), "extra")},
		"export unknown":      {runExport, append([]string{"--bogus"}, exportArgs...)},
		"after-restore extra": {runAfterRestore, []string{"now"}},
		"after-restore flag":  {runAfterRestore, []string{"--force"}},
	} {
		t.Run(name, func(t *testing.T) {
			requireCode(t, runTool(t, tc.fn, d.dir, tc.args...), 2)
			requireAbsent(t, to)
			require.Equal(t, int64(1), sessionCount(t, d.dbPath()))
		})
	}
}

func TestToolsDoNotCreateTheSchema(t *testing.T) {
	d := newToolData(t)
	d.close()
	rawExec(t, d.dbPath(), "PRAGMA user_version = 0")
	version := func() int64 { return rawInt(t, d.dbPath(), "PRAGMA user_version") }
	to := filepath.Join(t.TempDir(), "out")

	for name, tc := range map[string]struct {
		fn   toolFunc
		args []string
	}{
		"verify":            {runVerify, nil},
		"verify quarantine": {runVerify, []string{"--hash", "--quarantine"}},
		"export":            {runExport, []string{"--folder", strconv.FormatInt(d.fid, 10), "--to", to}},
	} {
		t.Run(name, func(t *testing.T) {
			o := runTool(t, tc.fn, d.dir, tc.args...)
			requireCode(t, o, 2)
			require.Contains(t, o.all(), "start the server with this version first")
			require.Zero(t, version())
			requireAbsent(t, to)
		})
	}

	t.Run("after-restore", func(t *testing.T) {
		o := runTool(t, runAfterRestore, d.dir)
		requireCode(t, o, 1)
		require.Contains(t, o.all(), "holds no data")
		require.Zero(t, version())
	})
}

func TestToolsFailOnASchemaNewerThanTheProgram(t *testing.T) {
	d := newToolData(t)
	d.session("h1", "web")
	d.close()
	newer := int64(store.LatestSchema() + 1)
	rawExec(t, d.dbPath(), fmt.Sprintf("PRAGMA user_version = %d", newer))

	requireCode(t, d.verify(), 1)
	requireCode(t, runTool(t, runAfterRestore, d.dir), 1)
	require.Equal(t, newer, rawInt(t, d.dbPath(), "PRAGMA user_version"))
	require.Equal(t, int64(1), sessionCount(t, d.dbPath()))
}

// ---- verify ----

func problemHead(state string, uid int64, sha string) string {
	return fmt.Sprintf("%s %d %s\n", state, uid, sha)
}

func useLine(fid int64, path string, version int, suffix string) string {
	return fmt.Sprintf("  folder %d %q v%d%s\n", fid, path, version, suffix)
}

var problemLine = regexp.MustCompile(`(?m)^(missing|corrupt|unreadable) `)

func TestVerifyCleanData(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	d.add("dir/b.txt", "bb")
	d.close()

	for _, args := range [][]string{nil, {"--hash"}, {"--hash", "--quarantine"}} {
		o := d.verify(args...)
		requireCode(t, o, 0)
		require.Contains(t, o.all(), "checked 2 blobs, 0 with problems", "%v", args)
		require.Contains(t, o.all(), "orphan files: 0", "%v", args)
		require.NotRegexp(t, problemLine, o.stdout)
	}
}

func TestVerifyRunsBesideAServer(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	unlock, err := blobstore.Lock(d.dir)
	require.NoError(t, err)
	t.Cleanup(func() { _ = unlock() })
	inProgress := filepath.Join(d.dir, "tmp", "up-in-progress")
	require.NoError(t, os.WriteFile(inProgress, []byte("part"), 0o600))

	// The store of the test stays open, like the store of a live server.
	requireCode(t, d.verify(), 0)
	requireCode(t, d.verify("--hash"), 0)
	requireFileContent(t, inProgress, "part")
}

func TestVerifyReportsAMissingBlob(t *testing.T) {
	d := newToolData(t)
	d.add("ok.txt", "fine")
	sha := d.add("dir/lost.txt", "lost content")
	d.record(d.fid, "copy.txt", sha, int64(len("lost content")), 1)
	d.removeBlob(sha)
	d.close()

	o := d.verify()
	requireCode(t, o, 1)
	require.Contains(t, o.stdout, problemHead("missing", d.uid, sha))
	require.Contains(t, o.stdout, useLine(d.fid, "dir/lost.txt", 1, ""))
	require.Contains(t, o.stdout, useLine(d.fid, "copy.txt", 1, ""))
	require.Contains(t, o.all(), "checked 2 blobs, 1 with problems")
}

func TestVerifyMarksBinnedReferences(t *testing.T) {
	d := newToolData(t)
	sha := d.add("gone.txt", "binned content")
	_, err := d.st.TrashFile(ctx, d.uid, d.fid, "gone.txt", 2)
	require.NoError(t, err)
	d.removeBlob(sha)
	d.close()

	o := d.verify()
	requireCode(t, o, 1)
	require.Contains(t, o.stdout, problemHead("missing", d.uid, sha))
	require.Contains(t, o.stdout, useLine(d.fid, "gone.txt", 1, " (in bin)"))
}

func TestVerifyHashFindsDamageOfTheSameSize(t *testing.T) {
	d := newToolData(t)
	sha := d.add("a.txt", "right content")
	d.overwriteBlob(sha, "wrong content")
	d.close()

	requireCode(t, d.verify(), 0)

	o := d.verify("--hash")
	requireCode(t, o, 1)
	require.Contains(t, o.stdout, problemHead("corrupt", d.uid, sha)+useLine(d.fid, "a.txt", 1, ""))
	requireFileContent(t, d.blobPath(sha), "wrong content")
	require.Empty(t, dirNames(t, filepath.Join(d.dir, "quarantine")), "nothing moves without --quarantine")
}

func TestVerifyFindsAWrongSizeWithoutHash(t *testing.T) {
	d := newToolData(t)
	sha := d.add("a.txt", "right content")
	d.overwriteBlob(sha, "short")
	d.close()

	o := d.verify()
	requireCode(t, o, 1)
	require.Contains(t, o.stdout, problemHead("corrupt", d.uid, sha))
}

func TestVerifyTreatsALinkAsDamaged(t *testing.T) {
	d := newToolData(t)
	sha := d.add("a.txt", "right content")
	other := filepath.Join(t.TempDir(), "other")
	require.NoError(t, os.WriteFile(other, []byte("right content"), 0o600))
	d.removeBlob(sha)
	require.NoError(t, os.Symlink(other, d.blobPath(sha)))
	d.close()

	for _, args := range [][]string{nil, {"--hash"}} {
		o := d.verify(args...)
		requireCode(t, o, 1)
		require.Contains(t, o.stdout, problemHead("corrupt", d.uid, sha))
	}
}

func TestVerifyNeverMovesAnUnreadableBlob(t *testing.T) {
	require.NotZero(t, os.Geteuid(), "run the tests as a user that file modes apply to")
	d := newToolData(t)
	sha := d.add("a.txt", "good content")
	require.NoError(t, os.Chmod(d.blobPath(sha), 0))
	t.Cleanup(func() { _ = os.Chmod(d.blobPath(sha), 0o600) })
	d.close()

	o := d.verify("--hash", "--quarantine")
	requireCode(t, o, 1)
	require.Contains(t, o.stdout, problemHead("unreadable", d.uid, sha)+useLine(d.fid, "a.txt", 1, ""))
	require.NotContains(t, o.stdout, "moved to")
	require.Contains(t, o.stderr, "permission denied")
	_, err := os.Lstat(d.blobPath(sha))
	require.NoError(t, err)
	require.Empty(t, dirNames(t, filepath.Join(d.dir, "quarantine")))
}

func TestVerifyReportsAnInvalidStoredHash(t *testing.T) {
	d := newToolData(t)
	sha := d.add("a.txt", "a")
	d.close()
	rawExec(t, d.dbPath(), "UPDATE blobs SET sha256='not-a-hash' WHERE sha256=?", sha)
	rawExec(t, d.dbPath(), "UPDATE versions SET sha256='not-a-hash' WHERE sha256=?", sha)

	o := d.verify("--hash", "--quarantine")
	requireCode(t, o, 1)
	require.Contains(t, o.stdout, problemHead("unreadable", d.uid, "not-a-hash")+useLine(d.fid, "a.txt", 1, ""))
	require.NotContains(t, o.stdout, "moved to")
}

func TestVerifyIgnoresABlobRowThatNoVersionUses(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	d.close()
	unused := strings.Repeat("c", 64)
	rawExec(t, d.dbPath(), "INSERT INTO blobs(user_id, sha256, size, created_at) VALUES(?,?,5,1)", d.uid, unused)

	o := d.verify("--hash")
	requireCode(t, o, 0)
	require.NotContains(t, o.stdout, unused)
	require.Contains(t, o.all(), "0 with problems")
}

func TestVerifyCountsOrphanFiles(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	orphan := commitBlob(t, d.bs, d.uid, "no row")
	d.close()

	for _, args := range [][]string{nil, {"--hash", "--quarantine"}} {
		o := d.verify(args...)
		requireCode(t, o, 0)
		require.Contains(t, o.all(), "orphan files: 1")
		requireFileContent(t, d.blobPath(orphan), "no row")
	}
}

func TestVerifyEscapesControlCharactersInPaths(t *testing.T) {
	d := newToolData(t)
	const path = "a\u009b31mred.txt"
	sha := d.add(path, "x")
	d.removeBlob(sha)
	d.close()

	o := d.verify()
	requireCode(t, o, 1)
	require.Contains(t, o.stdout, `a\u009b31mred.txt`)
	require.NotContains(t, o.all(), "\u009b")
}

// The rows need more than one page.
func TestVerifyReadsEveryPageOfBlobs(t *testing.T) {
	d := newToolData(t)
	const n = 501
	for i := range n {
		d.record(d.fid, "f.txt", fmt.Sprintf("%064x", i+1), 1, 1)
	}
	d.close()

	o := d.verify()
	requireCode(t, o, 1)
	require.Contains(t, o.all(), "checked 501 blobs, 501 with problems")
	require.Contains(t, o.stdout, problemHead("missing", d.uid, fmt.Sprintf("%064x", n)))
}

func TestVerifyQuarantineNeedsHash(t *testing.T) {
	d := newToolData(t)
	sha := d.add("a.txt", "right content")
	d.overwriteBlob(sha, "short")
	d.close()

	requireCode(t, d.verify("--quarantine"), 2)
	requireFileContent(t, d.blobPath(sha), "short")
	require.Empty(t, dirNames(t, filepath.Join(d.dir, "quarantine")))
}

func TestVerifyQuarantineNeedsTheLock(t *testing.T) {
	d := newToolData(t)
	sha := d.add("a.txt", "right content")
	d.overwriteBlob(sha, "wrong content")
	d.close()
	unlock, err := blobstore.Lock(d.dir)
	require.NoError(t, err)
	t.Cleanup(func() { _ = unlock() })

	o := d.verify("--hash", "--quarantine")
	requireCode(t, o, 2)
	require.Contains(t, o.all(), "stop the server first")
	requireFileContent(t, d.blobPath(sha), "wrong content")
	require.Empty(t, dirNames(t, filepath.Join(d.dir, "quarantine")))
}

func TestVerifyQuarantineMovesDamagedFiles(t *testing.T) {
	d := newToolData(t)
	good := d.add("good.txt", "good content")
	sha := d.add("a.txt", "right content")
	lost := d.add("lost.txt", "lost")
	d.overwriteBlob(sha, "wrong content")
	d.removeBlob(lost)
	d.close()

	o := d.verify("--hash", "--quarantine")
	requireCode(t, o, 1)

	quarantine := filepath.Join(d.dir, "quarantine")
	requireMode(t, quarantine, 0o700)
	names := dirNames(t, quarantine)
	require.Len(t, names, 1)
	require.Regexp(t, fmt.Sprintf(`^%d-%s-\d+$`, d.uid, sha), names[0])
	require.Contains(t, o.stdout, "  moved to quarantine/"+names[0]+"\n")
	require.Equal(t, 1, strings.Count(o.stdout, "moved to"))
	requireFileContent(t, filepath.Join(quarantine, names[0]), "wrong content")
	requireAbsent(t, d.blobPath(sha))
	requireFileContent(t, d.blobPath(good), "good content")

	unlock, err := blobstore.Lock(d.dir)
	require.NoError(t, err, "the lock is released")
	require.NoError(t, unlock())

	// The next backup sends the content again.
	d.open()
	scan, err := d.st.StartScan(ctx, d.fid, 1)
	require.NoError(t, err)
	res, err := d.st.ApplyScanEntries(ctx, d.uid, d.fid, scan, "PC",
		[]store.ScanEntry{{Path: "a.txt", SHA256: sha, Size: int64(len("right content"))}}, 2,
		func(s string, size int64) bool { return d.bs.Check(d.uid, s, size) })
	require.NoError(t, err)
	require.Len(t, res, 1)
	require.Equal(t, "upload", res[0].Status)
}

func TestVerifyStopsWhenCancelledDuringARead(t *testing.T) {
	d := newToolData(t)
	content := bigContent()
	sha := d.add("big.bin", content)
	d.close()
	cancelled, cancel := context.WithCancel(ctx)
	defer cancel()
	reads := onFirstRead(t, cancel)

	o := runToolCtx(t, cancelled, runVerify, d.dir, "--hash", "--quarantine")
	requireCode(t, o, 1)
	require.Contains(t, o.all(), "interrupted")
	require.NotRegexp(t, problemLine, o.all())
	require.Equal(t, 1, *reads, "no read after the cancel")
	requireFileContent(t, d.blobPath(sha), content)
	require.Empty(t, dirNames(t, filepath.Join(d.dir, "quarantine")))
}

// ---- export ----

func TestExportWritesTheCurrentFiles(t *testing.T) {
	d := newToolData(t)
	const mtime = int64(1_500_000_000_123)
	d.addAt(d.fid, "top.txt", "top", mtime)
	d.addAt(d.fid, "dir/sub/deep.bin", "deep content", mtime+1000)
	d.addAt(d.fid, "dir/changed.txt", "old version", mtime)
	d.addAt(d.fid, "dir/changed.txt", "new version", mtime+2000)
	d.addAt(d.fid, "dir/no-time.txt", "no time", 0)
	d.addAt(d.fid, "dir/empty", "", mtime)
	d.addAt(d.folder("other"), "other.txt", "other folder", mtime)
	d.close()
	to := filepath.Join(t.TempDir(), "new", "out")
	start := time.Now()

	o := d.export(d.fid, to)
	requireCode(t, o, 0)
	require.Contains(t, o.all(), "exported 5 files, skipped 0 files")
	require.ElementsMatch(t,
		[]string{"top.txt", "dir/sub/deep.bin", "dir/changed.txt", "dir/no-time.txt", "dir/empty"},
		regularFiles(t, to))

	check := func(rel, content string, wantMs int64) {
		t.Helper()
		p := filepath.Join(to, filepath.FromSlash(rel))
		requireFileContent(t, p, content)
		requireMode(t, p, 0o600)
		info, err := os.Stat(p)
		require.NoError(t, err)
		require.Equal(t, wantMs, info.ModTime().UnixMilli(), rel)
	}
	check("top.txt", "top", mtime)
	check("dir/sub/deep.bin", "deep content", mtime+1000)
	check("dir/changed.txt", "new version", mtime+2000)
	check("dir/empty", "", mtime)
	for _, dir := range []string{to, filepath.Join(to, "dir"), filepath.Join(to, "dir", "sub")} {
		requireMode(t, dir, 0o700)
	}
	info, err := os.Stat(filepath.Join(to, "dir", "no-time.txt"))
	require.NoError(t, err)
	require.WithinDuration(t, start, info.ModTime(), time.Minute, "no stored time keeps the write time")
}

// The folder needs more than one page of files.
func TestExportReadsEveryPageOfFiles(t *testing.T) {
	d := newToolData(t)
	sha := commitBlob(t, d.bs, d.uid, "x")
	const n = 501
	for i := range n {
		d.record(d.fid, fmt.Sprintf("f%04d", i), sha, 1, 1)
	}
	d.close()
	to := filepath.Join(t.TempDir(), "out")

	o := d.export(d.fid, to)
	requireCode(t, o, 0)
	require.Contains(t, o.all(), "exported 501 files, skipped 0 files")
	require.Len(t, regularFiles(t, to), n)
}

func TestExportRunsBesideAServer(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	unlock, err := blobstore.Lock(d.dir)
	require.NoError(t, err)
	t.Cleanup(func() { _ = unlock() })
	inProgress := filepath.Join(d.dir, "tmp", "up-in-progress")
	require.NoError(t, os.WriteFile(inProgress, []byte("part"), 0o600))

	to := filepath.Join(t.TempDir(), "out")
	requireCode(t, d.export(d.fid, to), 0)
	requireFileContent(t, filepath.Join(to, "a.txt"), "a")
	requireFileContent(t, inProgress, "part")
}

func TestExportLeavesOutBinnedFiles(t *testing.T) {
	d := newToolData(t)
	d.add("keep.txt", "keep")
	d.add("gone.txt", "gone")
	_, err := d.st.TrashFile(ctx, d.uid, d.fid, "gone.txt", 2)
	require.NoError(t, err)
	d.close()
	to := filepath.Join(t.TempDir(), "out")

	requireCode(t, d.export(d.fid, to), 0)
	require.Equal(t, []string{"keep.txt"}, regularFiles(t, to))
}

func TestExportRefusesABinnedOrUnknownFolder(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	_, err := d.st.TrashFolder(ctx, d.uid, d.fid, 2)
	require.NoError(t, err)
	d.close()

	for name, fid := range map[string]int64{"binned": d.fid, "unknown": d.fid + 1000} {
		t.Run(name, func(t *testing.T) {
			to := filepath.Join(t.TempDir(), "out")
			o := d.export(fid, to)
			requireCode(t, o, 1)
			require.Contains(t, o.all(), "in the bin")
			requireAbsent(t, to)
		})
	}
}

func TestExportNeverOverwrites(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "stored a")
	d.add("b.txt", "stored b")
	d.close()
	to := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(to, "a.txt"), []byte("old bytes"), 0o600))

	o := d.export(d.fid, to)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, `skipped "a.txt": `)
	require.Contains(t, o.all(), "exported 1 files, skipped 1 files")
	requireFileContent(t, filepath.Join(to, "a.txt"), "old bytes")
	requireFileContent(t, filepath.Join(to, "b.txt"), "stored b")
}

func TestExportKeepsTheDirectoryWhenAFileHasItsName(t *testing.T) {
	d := newToolData(t)
	d.add("a", "file a")
	d.add("a/b", "file b")
	d.close()
	to := filepath.Join(t.TempDir(), "out")

	o := d.export(d.fid, to)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, `skipped "a": `)
	require.NotContains(t, o.stderr, `skipped "a/b"`)
	require.Equal(t, []string{"a/b"}, regularFiles(t, to))
	requireFileContent(t, filepath.Join(to, "a", "b"), "file b")
}

func TestExportSkipsBadContent(t *testing.T) {
	d := newToolData(t)
	missing := d.add("missing.txt", "missing content")
	damaged := d.add("damaged.txt", "right content")
	short := d.add("short.txt", "a longer content")
	badHash := d.add("bad-hash.txt", "bad hash content")
	d.add("z-good.txt", "good")
	d.removeBlob(missing)
	d.overwriteBlob(damaged, "wrong content")
	d.overwriteBlob(short, "a")
	d.close()
	rawExec(t, d.dbPath(), "UPDATE blobs SET sha256='not-a-hash' WHERE sha256=?", badHash)
	rawExec(t, d.dbPath(), "UPDATE versions SET sha256='not-a-hash' WHERE sha256=?", badHash)
	to := filepath.Join(t.TempDir(), "out")

	o := d.export(d.fid, to)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, `skipped "missing.txt": `)
	require.Contains(t, o.stderr, `skipped "damaged.txt": stored content is damaged`)
	require.Contains(t, o.stderr, `skipped "short.txt": stored content is damaged`)
	require.Contains(t, o.stderr, `skipped "bad-hash.txt": invalid content hash`)
	require.Contains(t, o.all(), "exported 1 files, skipped 4 files")
	require.Equal(t, []string{"z-good.txt"}, regularFiles(t, to))
}

func TestExportDoesNotFollowLinksOutOfTheTarget(t *testing.T) {
	d := newToolData(t)
	d.add("link/x.txt", "through a directory link")
	d.add("victim.txt", "through a file link")
	d.add("dangling.txt", "through a dangling link")
	d.add("z-good.txt", "good")
	d.close()
	outsideDir, outsideFiles, to := t.TempDir(), t.TempDir(), t.TempDir()
	victim := filepath.Join(outsideFiles, "victim")
	require.NoError(t, os.WriteFile(victim, []byte("untouched"), 0o600))
	require.NoError(t, os.Symlink(outsideDir, filepath.Join(to, "link")))
	require.NoError(t, os.Symlink(victim, filepath.Join(to, "victim.txt")))
	require.NoError(t, os.Symlink(filepath.Join(outsideFiles, "not-yet"), filepath.Join(to, "dangling.txt")))

	o := d.export(d.fid, to)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, `skipped "link/x.txt": `)
	require.Contains(t, o.stderr, `skipped "victim.txt": `)
	require.Contains(t, o.stderr, `skipped "dangling.txt": `)
	require.Empty(t, dirNames(t, outsideDir))
	require.Equal(t, []string{"victim"}, dirNames(t, outsideFiles))
	requireFileContent(t, victim, "untouched")
	requireFileContent(t, filepath.Join(to, "z-good.txt"), "good")
}

func TestExportRefusesAnInvalidStoredPath(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "escape")
	d.add("b.txt", "good")
	d.close()
	rawExec(t, d.dbPath(), "UPDATE files SET path='../x' WHERE path='a.txt'")
	base := t.TempDir()
	to := filepath.Join(base, "out")

	o := d.export(d.fid, to)
	requireCode(t, o, 1)
	require.Contains(t, o.stderr, `skipped "../x": invalid path`)
	require.Equal(t, []string{"out"}, dirNames(t, base))
	require.Equal(t, []string{"b.txt"}, regularFiles(t, to))
}

func TestExportTargetAndTheDataDirectory(t *testing.T) {
	base := t.TempDir()
	data := filepath.Join(base, "data")
	require.NoError(t, os.Mkdir(data, 0o700))
	d := newDataIn(t, data)
	d.add("a.txt", "a")
	d.close()
	before := regularFiles(t, d.dir)

	for name, to := range map[string]string{
		"data directory":      data,
		"inside blobs":        filepath.Join(data, "blobs", "x"),
		"inside tmp":          filepath.Join(data, "tmp", "x"),
		"exports itself":      filepath.Join(data, "exports"),
		"parent":              base,
		"root":                "/",
		"back out of exports": data + "/exports/../blobs/x",
	} {
		t.Run(name, func(t *testing.T) {
			o := d.export(d.fid, to)
			requireCode(t, o, 2)
			require.Contains(t, o.all(), "--to must be outside the data directory, or below its exports directory")
			require.Equal(t, before, regularFiles(t, d.dir))
			requireAbsent(t, filepath.Join(data, "blobs", "x"))
			requireAbsent(t, filepath.Join(data, "tmp", "x"))
			requireAbsent(t, filepath.Join(base, "a.txt"))
		})
	}

	to := filepath.Join(data, "exports", "docs")
	requireCode(t, d.export(d.fid, to), 0)
	requireFileContent(t, filepath.Join(to, "a.txt"), "a")
}

func TestExportNeedsAFolderAndATarget(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	d.close()
	to := filepath.Join(t.TempDir(), "out")
	id := strconv.FormatInt(d.fid, 10)

	for name, args := range map[string][]string{
		"folder zero":     {"--folder", "0", "--to", to},
		"negative folder": {"--folder", "-1", "--to", to},
		"no folder":       {"--to", to},
		"no target":       {"--folder", id},
		"text folder":     {"--folder", "docs", "--to", to},
	} {
		t.Run(name, func(t *testing.T) {
			requireCode(t, runTool(t, runExport, d.dir, args...), 2)
			requireAbsent(t, to)
		})
	}
}

// twoFileExport gives a folder where "a.bin" is exported before "b.txt".
func twoFileExport(t *testing.T) (*toolData, string) {
	t.Helper()
	d := newToolData(t)
	d.add("a.bin", bigContent())
	d.add("b.txt", "b")
	d.close()
	return d, filepath.Join(t.TempDir(), "out")
}

func TestExportStopsWhenCancelledDuringACopy(t *testing.T) {
	d, to := twoFileExport(t)
	cancelled, cancel := context.WithCancel(ctx)
	defer cancel()
	reads := onFirstRead(t, cancel)

	o := runToolCtx(t, cancelled, runExport, d.dir, "--folder", strconv.FormatInt(d.fid, 10), "--to", to)
	requireCode(t, o, 1)
	require.Contains(t, o.all(), "interrupted")
	require.NotContains(t, o.all(), `skipped "`)
	require.Equal(t, 1, *reads, "no read after the cancel")
	require.Empty(t, regularFiles(t, to), "the unfinished file is removed")
}

func TestExportWithACancelledContextWritesNoFile(t *testing.T) {
	d, to := twoFileExport(t)
	cancelled, cancel := context.WithCancel(ctx)
	cancel()

	o := runToolCtx(t, cancelled, runExport, d.dir, "--folder", strconv.FormatInt(d.fid, 10), "--to", to)
	require.NotZero(t, o.code, "output: %s", o.all())
	require.Empty(t, regularFiles(t, to))
}

func TestExportStopsWhenTheDiskIsFull(t *testing.T) {
	d, to := twoFileExport(t)
	opened := 0
	replaceSource(t, func(io.Reader) io.Reader {
		opened++
		return readerFunc(func([]byte) (int, error) {
			return 0, &fs.PathError{Op: "write", Path: "x", Err: syscall.ENOSPC}
		})
	})

	o := d.export(d.fid, to)
	requireCode(t, o, 1)
	require.Contains(t, o.all(), "disk is full")
	require.NotContains(t, o.all(), `skipped "`)
	require.Equal(t, 1, opened, "the next file is not started")
	require.Empty(t, regularFiles(t, to))
}

func TestExportReportsAFolderBinnedDuringTheRun(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "a")
	to := filepath.Join(t.TempDir(), "out")
	var binErr error
	reads := onFirstRead(t, func() { _, binErr = d.st.TrashFolder(ctx, d.uid, d.fid, 2) })

	o := d.export(d.fid, to)
	require.NoError(t, binErr)
	require.Positive(t, *reads)
	requireCode(t, o, 1)
	require.Contains(t, o.all(), "the folder changed during the export; the copy can be incomplete")
}

// ---- after-restore ----

func TestAfterRestoreNeedsTheLock(t *testing.T) {
	d := newToolData(t)
	d.session("h1", "web")
	d.session("h2", "device")
	d.close()
	unlock, err := blobstore.Lock(d.dir)
	require.NoError(t, err)
	t.Cleanup(func() { _ = unlock() })

	o := runTool(t, runAfterRestore, d.dir)
	requireCode(t, o, 2)
	require.Contains(t, o.all(), "stop the server first")
	require.Equal(t, int64(2), sessionCount(t, d.dbPath()))
}

func TestAfterRestoreRefusesADamagedSnapshot(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "one")
	d.add("a.txt", "two")
	d.add("gone.txt", "gone")
	_, err := d.st.TrashFile(ctx, d.uid, d.fid, "gone.txt", 2)
	require.NoError(t, err)
	require.NoError(t, d.st.AgeTrash(ctx, 5000))
	d.session("h1", "web")
	snap := filepath.Join(t.TempDir(), "snap.sqlite")
	require.NoError(t, d.st.Snapshot(ctx, snap))
	d.close()

	pageSize := rawInt(t, snap, "PRAGMA page_size")
	root := rawInt(t, snap, "SELECT rootpage FROM sqlite_master WHERE name='versions_blob'")
	f, err := os.OpenFile(snap, os.O_WRONLY, 0)
	require.NoError(t, err)
	_, err = f.WriteAt(bytes.Repeat([]byte{0xff}, int(pageSize)), (root-1)*pageSize)
	require.NoError(t, err)
	require.NoError(t, f.Close())

	restored := t.TempDir()
	dbPath := filepath.Join(restored, "db.sqlite")
	copyFile(t, snap, dbPath)

	o := runTool(t, runAfterRestore, restored)
	requireCode(t, o, 1)
	require.Contains(t, o.all(), "use another snapshot")
	require.Equal(t, int64(1), sessionCount(t, dbPath))
	require.Equal(t, int64(5000), rawInt(t, dbPath, "SELECT aged_ms FROM trash"))
}

func TestAfterRestoreOfAnOlderSnapshot(t *testing.T) {
	d := newToolData(t)
	d.add("a.txt", "file A")
	d.session("h-web", "web")
	snap := filepath.Join(t.TempDir(), "snap.sqlite")
	require.NoError(t, d.st.Snapshot(ctx, snap))

	// Changes after the snapshot.
	const contentB = "file B"
	shaB := d.add("b.txt", contentB)
	d.session("h-device", "device")
	laterFolder := d.folder("later")
	d.addAt(laterFolder, "c.txt", "file C", 1)
	laterTrash, err := d.st.TrashFile(ctx, d.uid, laterFolder, "c.txt", 2)
	require.NoError(t, err)
	d.close()

	for _, side := range []string{"-wal", "-shm"} {
		if err := os.Remove(d.dbPath() + side); err != nil {
			require.ErrorIs(t, err, fs.ErrNotExist)
		}
	}
	copyFile(t, snap, d.dbPath())

	o := runTool(t, runAfterRestore, d.dir)
	requireCode(t, o, 0)
	require.Contains(t, o.all(), "restored database prepared")
	unlock, err := blobstore.Lock(d.dir)
	require.NoError(t, err, "the lock is released")
	require.NoError(t, unlock())
	require.Zero(t, sessionCount(t, d.dbPath()))
	d.open()

	scan, err := d.st.StartScan(ctx, d.fid, 1)
	require.NoError(t, err)
	res, err := d.st.ApplyScanEntries(ctx, d.uid, d.fid, scan, "PC",
		[]store.ScanEntry{{Path: "b.txt", SHA256: shaB, Size: int64(len(contentB))}}, 2,
		func(s string, size int64) bool { return d.bs.Check(d.uid, s, size) })
	require.NoError(t, err)
	require.Len(t, res, 1)
	require.Equal(t, "upload", res[0].Status)

	pend, err := d.bs.Receive(strings.NewReader(contentB), 100)
	require.NoError(t, err)
	pre, err := d.bs.Precheck(d.uid, pend.SHA256, pend.Size)
	require.NoError(t, err)
	created, replaced, err := d.bs.Commit(d.uid, pend, pre)
	require.NoError(t, err)
	require.False(t, created, "the stored content is used again")
	require.False(t, replaced)
	require.Equal(t, 1, d.record(d.fid, "b.txt", shaB, int64(len(contentB)), 1).Version)

	require.Greater(t, d.folder("after"), laterFolder)
	trashID, err := d.st.TrashFile(ctx, d.uid, d.fid, "b.txt", 3)
	require.NoError(t, err)
	require.Greater(t, trashID, laterTrash)
}

// ---- Snapshots ----

func snapshotData(t *testing.T) (*store.Store, string) {
	t.Helper()
	keepUmask(t)
	captureLog(t)
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "db.sqlite"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	newUser(t, st, "alice", 1)
	return st, dir
}

// oldSnapshots makes n snapshot files, one per day from 2020-01-01, and returns their names
// from oldest to newest.
func oldSnapshots(t *testing.T, dir string, n int) []string {
	t.Helper()
	require.NoError(t, os.MkdirAll(dir, 0o700))
	var names []string
	for i := range n {
		name := fmt.Sprintf("db-202001%02d-120000.sqlite", i+1)
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte("old"), 0o600))
		names = append(names, name)
	}
	return names
}

func writeMarker(t *testing.T, dataDir string) {
	t.Helper()
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "recovery-needed"), []byte("x\n"), 0o600))
}

func TestSnapshotTickWritesOneSnapshotPerUTCDay(t *testing.T) {
	st, dir := snapshotData(t)
	logs := captureLog(t)
	snaps := filepath.Join(dir, "snapshots")
	// In UTC this time is on the next day.
	now := time.Date(2026, 3, 5, 23, 30, 15, 0, time.FixedZone("west", -2*3600))
	const first = "db-20260306-013015.sqlite"

	require.NoError(t, snapshotTick(ctx, st, dir, now))
	require.Equal(t, []string{first}, dirNames(t, snaps))
	requireMode(t, snaps, 0o700)
	requireMode(t, filepath.Join(snaps, first), 0o600)
	require.Contains(t, logs.String(), "database snapshot written")
	v, err := store.SchemaVersion(ctx, filepath.Join(snaps, first))
	require.NoError(t, err)
	require.Equal(t, store.LatestSchema(), v)

	require.NoError(t, snapshotTick(ctx, st, dir, now.Add(20*time.Hour)))
	require.Equal(t, []string{first}, dirNames(t, snaps), "the same UTC day adds none")

	require.NoError(t, snapshotTick(ctx, st, dir, now.Add(24*time.Hour)))
	require.Equal(t, []string{first, "db-20260307-013015.sqlite"}, dirNames(t, snaps))
}

func TestSnapshotTickRestrictsAnExistingDirectory(t *testing.T) {
	st, dir := snapshotData(t)
	snaps := filepath.Join(dir, "snapshots")
	require.NoError(t, os.Mkdir(snaps, 0o755))
	require.NoError(t, os.Chmod(snaps, 0o755))

	require.NoError(t, snapshotTick(ctx, st, dir, time.Now()))
	requireMode(t, snaps, 0o700)
}

func TestSnapshotTickRemovesUnfinishedFiles(t *testing.T) {
	st, dir := snapshotData(t)
	snaps := filepath.Join(dir, "snapshots")
	require.NoError(t, os.MkdirAll(snaps, 0o700))
	for _, name := range []string{
		"db-20250101-000000.sqlite.partial", "db-20250101-000000.sqlite.partial-journal",
		// An unfinished file of the same day is not a snapshot of that day.
		"db-20260306-000001.sqlite.partial",
		"notes.partial",
	} {
		require.NoError(t, os.WriteFile(filepath.Join(snaps, name), []byte("part"), 0o600))
	}

	require.NoError(t, snapshotTick(ctx, st, dir, time.Date(2026, 3, 6, 1, 0, 0, 0, time.UTC)))
	require.Equal(t, []string{"db-20260306-010000.sqlite", "notes.partial"}, dirNames(t, snaps))
}

func TestSnapshotTickPrunes(t *testing.T) {
	now := time.Date(2026, 3, 6, 1, 0, 0, 0, time.UTC)
	const newest = "db-20260306-010000.sqlite"

	t.Run("keeps seven", func(t *testing.T) {
		st, dir := snapshotData(t)
		snaps := filepath.Join(dir, "snapshots")
		old := oldSnapshots(t, snaps, 9)
		require.NoError(t, snapshotTick(ctx, st, dir, now))
		require.Equal(t, append(append([]string{}, old[3:]...), newest), dirNames(t, snaps))
	})
	t.Run("keeps all while recovery is needed", func(t *testing.T) {
		st, dir := snapshotData(t)
		snaps := filepath.Join(dir, "snapshots")
		old := oldSnapshots(t, snaps, 9)
		writeMarker(t, dir)
		require.NoError(t, snapshotTick(ctx, st, dir, now))
		require.Equal(t, append(append([]string{}, old...), newest), dirNames(t, snaps))
	})
	t.Run("keeps the new file when the clock is behind", func(t *testing.T) {
		st, dir := snapshotData(t)
		snaps := filepath.Join(dir, "snapshots")
		old := oldSnapshots(t, snaps, 9)
		require.NoError(t, snapshotTick(ctx, st, dir, time.Date(2019, 5, 1, 1, 0, 0, 0, time.UTC)))
		require.Equal(t, append([]string{"db-20190501-010000.sqlite"}, old[3:]...), dirNames(t, snaps))
	})
}

func TestSnapshotTickDoesNotPruneAfterAFailedSnapshot(t *testing.T) {
	st, dir := snapshotData(t)
	snaps := filepath.Join(dir, "snapshots")
	old := oldSnapshots(t, snaps, 9)
	cancelled, cancel := context.WithCancel(ctx)
	cancel()

	require.Error(t, snapshotTick(cancelled, st, dir, time.Now()))
	require.Equal(t, old, dirNames(t, snaps))
}

func TestPruneSnapshotsTouchesOnlySnapshotFiles(t *testing.T) {
	dir := t.TempDir()
	old := oldSnapshots(t, dir, 4)
	others := []string{
		"manual.sqlite", "db-2020.sqlite", "db-20190101-000000.sqlite.bak",
		"copy-db-20190101-000000.sqlite", "db-20190101-000000.sqlite.partial",
	}
	for _, name := range others {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600))
	}
	require.NoError(t, os.Mkdir(filepath.Join(dir, "db-20190102-000000.sqlite"), 0o700))
	require.NoError(t, os.Symlink("manual.sqlite", filepath.Join(dir, "db-20300101-000000.sqlite")))
	others = append(others, "db-20190102-000000.sqlite", "db-20300101-000000.sqlite")

	require.NoError(t, pruneSnapshots(dir, 2, ""))
	require.ElementsMatch(t, append(others, old[2], old[3]), dirNames(t, dir))

	// A protected file counts as one of the kept files.
	require.NoError(t, pruneSnapshots(dir, 1, old[2]))
	require.ElementsMatch(t, append(others, old[2]), dirNames(t, dir))
}

func TestSnapshotLoopStopsWithItsContext(t *testing.T) {
	st, dir := snapshotData(t)
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	done := make(chan struct{})
	go func() { defer close(done); snapshotLoop(cancelled, st, dir) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		require.FailNow(t, "snapshotLoop did not return")
	}
}

// ---- Startup ----

const markerPresentLog = "recovery-needed marker present"

// blobOnlyDir gives a data directory that has a blob file and no database.
func blobOnlyDir(t *testing.T) string {
	t.Helper()
	keepUmask(t)
	dir := t.TempDir()
	bs, err := blobstore.New(dir)
	require.NoError(t, err)
	commitBlob(t, bs, 1, "kept content")
	return dir
}

func runOnce(t *testing.T, dir string) {
	t.Helper()
	_, stop := startRun(t, runVars(t, dir))
	stop()
}

// newIDs creates the first user of the test and a folder, and returns their IDs.
func newIDs(t *testing.T, dir string) (uid, fid int64) {
	t.Helper()
	st, err := store.Open(filepath.Join(dir, "db.sqlite"))
	require.NoError(t, err)
	defer st.Close()
	uid = newUser(t, st, "alice", 1)
	f, err := st.CreateFolder(ctx, uid, "docs", 1)
	require.NoError(t, err)
	return uid, f.ID
}

func TestRunMarksAReplacementDatabase(t *testing.T) {
	dir := blobOnlyDir(t)
	logs := captureLog(t)
	start := time.Now().UnixMilli()
	runOnce(t, dir)

	marker := filepath.Join(dir, "recovery-needed")
	require.FileExists(t, marker)
	requireMode(t, marker, 0o600)
	requireFileContent(t, marker, newDatabaseWarning(dir)+"\n")
	require.Contains(t, logs.String(), "WARNING: "+newDBWarning)

	uid, fid := newIDs(t, dir)
	require.Equal(t, int64(1), uid)
	require.Greater(t, fid, start+1_000_000_000)

	folderSeq := func() int64 {
		return rawInt(t, filepath.Join(dir, "db.sqlite"), "SELECT seq FROM sqlite_sequence WHERE name='folders'")
	}
	before := folderSeq()
	second := captureLog(t)
	time.Sleep(5 * time.Millisecond)
	runOnce(t, dir)
	require.Contains(t, second.String(), markerPresentLog)
	require.Equal(t, before, folderSeq(), "a later start changes no ID")
}

// A start that stopped after the schema was made, and before the IDs moved.
func TestRunRaisesIDsWheneverTheMarkerExists(t *testing.T) {
	dir := blobOnlyDir(t)
	st, err := store.Open(filepath.Join(dir, "db.sqlite"))
	require.NoError(t, err)
	require.NoError(t, st.Close())
	writeMarker(t, dir)
	logs := captureLog(t)
	start := time.Now().UnixMilli()

	runOnce(t, dir)

	require.Contains(t, logs.String(), markerPresentLog)
	requireFileContent(t, filepath.Join(dir, "recovery-needed"), "x\n")
	_, fid := newIDs(t, dir)
	require.Greater(t, fid, start+1_000_000_000)
}

func TestRunMarksADatabaseWithoutASchema(t *testing.T) {
	dir := blobOnlyDir(t)
	dbPath := filepath.Join(dir, "db.sqlite")
	db := rawDB(t, dbPath)
	_, err := db.Exec("CREATE TABLE t(x); DROP TABLE t;")
	require.NoError(t, err)
	require.NoError(t, db.Close())
	info, err := os.Stat(dbPath)
	require.NoError(t, err)
	require.Positive(t, info.Size())
	captureLog(t)
	start := time.Now().UnixMilli()

	runOnce(t, dir)

	require.FileExists(t, filepath.Join(dir, "recovery-needed"))
	_, fid := newIDs(t, dir)
	require.Greater(t, fid, start+1_000_000_000)
}

// Guard.
func TestRunWithNoDataMakesNoMarker(t *testing.T) {
	keepUmask(t)
	captureLog(t)
	dir := t.TempDir()
	runOnce(t, dir)

	requireAbsent(t, filepath.Join(dir, "recovery-needed"))
	_, fid := newIDs(t, dir)
	require.Equal(t, int64(1), fid)
}

// Guard.
func TestRunWithAnExistingDatabaseMakesNoMarker(t *testing.T) {
	dir := blobOnlyDir(t)
	st, err := store.Open(filepath.Join(dir, "db.sqlite"))
	require.NoError(t, err)
	require.NoError(t, st.Close())
	logs := captureLog(t)

	runOnce(t, dir)

	requireAbsent(t, filepath.Join(dir, "recovery-needed"))
	require.NotContains(t, logs.String(), markerPresentLog)
	_, fid := newIDs(t, dir)
	require.Equal(t, int64(1), fid)
}

func TestRunWritesTheMarkerBeforeItOpensTheDatabase(t *testing.T) {
	dir := blobOnlyDir(t)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "db.sqlite"), nil, 0o600))
	require.NoError(t, os.Mkdir(filepath.Join(dir, "db.sqlite-wal"), 0o700))
	captureLog(t)
	limited, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	err := run(limited, getenv(runVars(t, dir)))

	require.Error(t, err, "the database must not open in this setup")
	require.FileExists(t, filepath.Join(dir, "recovery-needed"))
}

func TestRunNeedsTheDataDirectoryLock(t *testing.T) {
	keepUmask(t)
	captureLog(t)
	dir := t.TempDir()
	unlock, err := blobstore.Lock(dir)
	require.NoError(t, err)
	t.Cleanup(func() { _ = unlock() })
	inProgress := filepath.Join(dir, "tmp", "up-in-progress")
	require.NoError(t, os.MkdirAll(filepath.Dir(inProgress), 0o700))
	require.NoError(t, os.WriteFile(inProgress, []byte("part"), 0o600))
	limited, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	err = run(limited, getenv(runVars(t, dir)))

	require.ErrorIs(t, err, blobstore.ErrLocked)
	require.ErrorContains(t, err, "is using the data directory")
	requireFileContent(t, inProgress, "part")
	requireAbsent(t, filepath.Join(dir, "db.sqlite"))
}

func TestRunHoldsTheLockUntilItStops(t *testing.T) {
	keepUmask(t)
	captureLog(t)
	dir := t.TempDir()
	_, stop := startRun(t, runVars(t, dir))

	_, err := blobstore.Lock(dir)
	require.ErrorIs(t, err, blobstore.ErrLocked)

	stop()
	unlock, err := blobstore.Lock(dir)
	require.NoError(t, err)
	require.NoError(t, unlock())
}

func TestRunReleasesTheLockAfterAFailedStart(t *testing.T) {
	keepUmask(t)
	captureLog(t)
	dir := t.TempDir()
	vars := runVars(t, dir)
	vars["LISTEN_ADDR"] = "256.256.256.256:1" // the listen call fails after the lock is taken
	limited, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	require.Error(t, run(limited, getenv(vars)))

	unlock, err := blobstore.Lock(dir)
	require.NoError(t, err)
	require.NoError(t, unlock())
}

func TestNoteNewDatabase(t *testing.T) {
	keepUmask(t)
	logs := captureLog(t)
	dir := t.TempDir()
	bs, err := blobstore.New(dir)
	require.NoError(t, err)
	marker := filepath.Join(dir, "recovery-needed")

	require.NoError(t, noteNewDatabase(dir, bs))
	requireAbsent(t, marker)
	require.NotContains(t, logs.String(), newDBWarning)

	commitBlob(t, bs, 1, "kept")
	require.NoError(t, noteNewDatabase(dir, bs))
	requireFileContent(t, marker, newDatabaseWarning(dir)+"\n")
	require.Contains(t, logs.String(), newDBWarning)

	require.NoError(t, os.WriteFile(marker, []byte("first"), 0o600))
	require.NoError(t, noteNewDatabase(dir, bs), "an existing marker is not an error")
	requireFileContent(t, marker, "first")
}
