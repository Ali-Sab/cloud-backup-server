package blobstore

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/stretchr/testify/require"
)

func shaOf(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func newBlobs(t *testing.T) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	s, err := New(dir)
	require.NoError(t, err)
	return s, dir
}

func receive(t *testing.T, s *Store, content string) *Pending {
	t.Helper()
	p, err := s.Receive(strings.NewReader(content), 1<<20)
	require.NoError(t, err)
	return p
}

func precheck(t *testing.T, s *Store, uid int64, content string) Precheck {
	t.Helper()
	pre, err := s.Precheck(uid, shaOf([]byte(content)), int64(len(content)))
	require.NoError(t, err)
	return pre
}

func commit(t *testing.T, s *Store, uid int64, p *Pending, pre Precheck, wantCreated, wantReplaced bool) {
	t.Helper()
	created, replaced, err := s.Commit(uid, p, pre)
	require.NoError(t, err)
	require.Equal(t, wantCreated, created, "created")
	require.Equal(t, wantReplaced, replaced, "replaced")
}

// put runs the whole Receive, Precheck, Commit path for new content.
func put(t *testing.T, s *Store, uid int64, content string) string {
	t.Helper()
	p := receive(t, s, content)
	commit(t, s, uid, p, precheck(t, s, uid, content), true, false)
	return p.SHA256
}

func requireTmpEmpty(t *testing.T, dataDir string) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(dataDir, "tmp"))
	require.NoError(t, err)
	require.Empty(t, entries)
}

func requireContent(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	require.NoError(t, err)
	require.Equal(t, want, string(got))
}

func requireMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	require.NoError(t, err)
	require.Equal(t, want, info.Mode().Perm(), path)
}

func countHashes(t *testing.T) *int {
	t.Helper()
	n := new(int)
	orig := HashFile
	HashFile = func(path string) (string, int64, error) {
		*n++
		return orig(path)
	}
	t.Cleanup(func() { HashFile = orig })
	return n
}

func TestNewCreatesDirs(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	_, err := New(dir)
	require.NoError(t, err)

	for _, name := range []string{"blobs", "tmp"} {
		info, err := os.Stat(filepath.Join(dir, name))
		require.NoError(t, err)
		require.True(t, info.IsDir())
		require.Equal(t, os.FileMode(0o700), info.Mode().Perm(), name)
	}
}

func TestNewEmptiesTmpAndKeepsBlobs(t *testing.T) {
	s, dir := newBlobs(t)
	sha := put(t, s, 1, "keep me")

	stale := filepath.Join(dir, "tmp", "up-stale")
	require.NoError(t, os.WriteFile(stale, []byte("x"), 0o600))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "tmp", "sub", "deeper"), 0o700))

	s2, err := New(dir)
	require.NoError(t, err)
	requireTmpEmpty(t, dir)
	requireContent(t, s2.Path(1, sha), "keep me")
}

func TestReceivePrecheckCommit(t *testing.T) {
	s, dir := newBlobs(t)

	p := receive(t, s, "hello")
	require.Equal(t, shaOf([]byte("hello")), p.SHA256)
	require.Equal(t, int64(5), p.Size)
	requireMode(t, p.tmpPath, 0o600)
	require.Equal(t, filepath.Join(dir, "tmp"), filepath.Dir(p.tmpPath))

	pre := precheck(t, s, 7, "hello")
	require.Nil(t, pre.info)
	require.False(t, pre.good)

	commit(t, s, 7, p, pre, true, false)

	dst := s.Path(7, p.SHA256)
	require.Equal(t, filepath.Join(dir, "blobs", "7", p.SHA256[:2], p.SHA256[2:4], p.SHA256), dst)
	requireContent(t, dst, "hello")
	requireMode(t, dst, 0o600)
	requireMode(t, filepath.Dir(dst), 0o700)
	requireMode(t, filepath.Join(dir, "blobs", "7"), 0o700)
	requireTmpEmpty(t, dir)
}

func TestReceiveLargerThanBuffer(t *testing.T) {
	s, _ := newBlobs(t)
	data := make([]byte, 3<<20+7)
	_, err := rand.New(rand.NewSource(2)).Read(data)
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

func TestSecondIdenticalUpload(t *testing.T) {
	s, dir := newBlobs(t)
	sha := put(t, s, 1, "hello")

	p := receive(t, s, "hello")
	pre := precheck(t, s, 1, "hello")
	require.NotNil(t, pre.info)
	require.True(t, pre.good)

	commit(t, s, 1, p, pre, false, false)
	requireContent(t, s.Path(1, sha), "hello")
	requireTmpEmpty(t, dir)
}

func TestSameBytesAreStoredPerUser(t *testing.T) {
	s, _ := newBlobs(t)
	sha := put(t, s, 1, "shared")
	put(t, s, 2, "shared") // must report created=true again

	require.NotEqual(t, s.Path(1, sha), s.Path(2, sha))
	require.NoError(t, s.Remove(1, sha))
	requireContent(t, s.Path(2, sha), "shared")
}

func TestDamagedBlobIsReplaced(t *testing.T) {
	s, dir := newBlobs(t)
	sha := put(t, s, 1, "hello")
	require.NoError(t, os.WriteFile(s.Path(1, sha), []byte("junk!"), 0o600))

	pre := precheck(t, s, 1, "hello")
	require.NotNil(t, pre.info)
	require.False(t, pre.good)

	commit(t, s, 1, receive(t, s, "hello"), pre, true, true)
	requireContent(t, s.Path(1, sha), "hello")
	requireMode(t, s.Path(1, sha), 0o600)
	requireTmpEmpty(t, dir)
}

func TestPrecheckWrongSizeIsNotGood(t *testing.T) {
	s, _ := newBlobs(t)
	sha := put(t, s, 1, "hello")

	pre, err := s.Precheck(1, sha, 6)
	require.NoError(t, err)
	require.NotNil(t, pre.info)
	require.False(t, pre.good)
}

func TestPrecheckInvalidSHA(t *testing.T) {
	s, _ := newBlobs(t)
	_, err := s.Precheck(1, "../../etc/passwd", 1)
	require.ErrorIs(t, err, ErrInvalidSHA)
}

func TestCommitInvalidSHADiscards(t *testing.T) {
	s, dir := newBlobs(t)
	p := receive(t, s, "hello")
	p.SHA256 = "../escape"

	created, replaced, err := s.Commit(1, p, Precheck{})
	require.ErrorIs(t, err, ErrInvalidSHA)
	require.False(t, created)
	require.False(t, replaced)
	requireTmpEmpty(t, dir)
}

func TestCommitAfterBlobAppearedSinceMissingPrecheck(t *testing.T) {
	s, dir := newBlobs(t)
	a := receive(t, s, "hello")
	preA := precheck(t, s, 1, "hello")
	require.Nil(t, preA.info)

	b := receive(t, s, "hello")
	commit(t, s, 1, b, precheck(t, s, 1, "hello"), true, false)

	commit(t, s, 1, a, preA, false, false)
	_, err := os.Stat(a.tmpPath)
	require.ErrorIs(t, err, fs.ErrNotExist)
	requireContent(t, s.Path(1, a.SHA256), "hello")
	requireTmpEmpty(t, dir)
}

func TestCommitAfterOtherUploadRepairedDamagedBlob(t *testing.T) {
	s, dir := newBlobs(t)
	sha := put(t, s, 1, "hello")
	require.NoError(t, os.WriteFile(s.Path(1, sha), []byte("junk!"), 0o600))

	a := receive(t, s, "hello")
	b := receive(t, s, "hello")
	preA := precheck(t, s, 1, "hello")
	preB := precheck(t, s, 1, "hello")

	commit(t, s, 1, b, preB, true, true)
	commit(t, s, 1, a, preA, false, false)
	requireContent(t, s.Path(1, sha), "hello")
	requireTmpEmpty(t, dir)
}

// A stale "damaged" verdict must not replace a file that changed since the precheck.
func TestCommitLeavesBlobThatChangedAfterPrecheck(t *testing.T) {
	cases := map[string]func(t *testing.T, dst string){
		"mtime changed": func(t *testing.T, dst string) {
			later := time.Now().Add(time.Hour)
			require.NoError(t, os.Chtimes(dst, later, later))
		},
		"size changed, same mtime": func(t *testing.T, dst string) {
			info, err := os.Stat(dst)
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(dst, []byte("longer junk"), 0o600))
			require.NoError(t, os.Chtimes(dst, info.ModTime(), info.ModTime()))
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			s, dir := newBlobs(t)
			sha := put(t, s, 1, "hello")
			dst := s.Path(1, sha)
			require.NoError(t, os.WriteFile(dst, []byte("junk!"), 0o600))
			pre := precheck(t, s, 1, "hello")
			p := receive(t, s, "hello")

			change(t, dst)
			before, err := os.ReadFile(dst)
			require.NoError(t, err)

			commit(t, s, 1, p, pre, false, false)
			requireContent(t, dst, string(before))
			requireTmpEmpty(t, dir)
		})
	}
}

func TestOnlyPrecheckHashes(t *testing.T) {
	s, _ := newBlobs(t)
	n := countHashes(t)
	sha := shaOf([]byte("hello"))

	// Missing blob: no hash in Precheck or Commit.
	a := receive(t, s, "hello")
	stale := receive(t, s, "hello")
	preMissing := precheck(t, s, 1, "hello")
	require.Equal(t, 0, *n)
	commit(t, s, 1, a, preMissing, true, false)
	require.Equal(t, 0, *n)

	// Changed after precheck.
	commit(t, s, 1, stale, preMissing, false, false)
	require.Equal(t, 0, *n)

	// Existing good blob.
	b := receive(t, s, "hello")
	preGood := precheck(t, s, 1, "hello")
	require.Equal(t, 1, *n)
	commit(t, s, 1, b, preGood, false, false)
	require.Equal(t, 1, *n)

	// Damaged blob.
	require.NoError(t, os.WriteFile(s.Path(1, sha), []byte("junk!"), 0o600))
	c := receive(t, s, "hello")
	preBad := precheck(t, s, 1, "hello")
	require.Equal(t, 2, *n)
	commit(t, s, 1, c, preBad, true, true)
	require.Equal(t, 2, *n)

	require.True(t, s.Check(1, sha, 5))
	require.Equal(t, 2, *n, "Check is stat only")
}

func TestHashFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "f")
	require.NoError(t, os.WriteFile(path, []byte("hello"), 0o600))

	sha, n, err := hashFile(path)
	require.NoError(t, err)
	require.Equal(t, shaOf([]byte("hello")), sha)
	require.Equal(t, int64(5), n)

	_, _, err = hashFile(path + ".missing")
	require.ErrorIs(t, err, fs.ErrNotExist)
}

func TestDiscard(t *testing.T) {
	s, dir := newBlobs(t)
	p := receive(t, s, "hello")
	require.NoError(t, p.Discard())
	requireTmpEmpty(t, dir)
	require.NoError(t, p.Discard(), "a missing tmp file is not an error")
}

func TestReceiveLimits(t *testing.T) {
	t.Run("over the limit", func(t *testing.T) {
		s, dir := newBlobs(t)
		p, err := s.Receive(strings.NewReader("12345678901"), 10)
		require.ErrorIs(t, err, ErrTooLarge)
		require.Nil(t, p)
		requireTmpEmpty(t, dir)
	})
	t.Run("exactly the limit", func(t *testing.T) {
		s, _ := newBlobs(t)
		p, err := s.Receive(strings.NewReader("1234567890"), 10)
		require.NoError(t, err)
		require.Equal(t, int64(10), p.Size)
		require.Equal(t, shaOf([]byte("1234567890")), p.SHA256)
	})
	t.Run("reader error", func(t *testing.T) {
		s, dir := newBlobs(t)
		boom := errors.New("boom")
		r := io.MultiReader(strings.NewReader("abc"), iotest.ErrReader(boom))
		p, err := s.Receive(r, 10)
		require.ErrorIs(t, err, boom)
		require.Nil(t, p)
		requireTmpEmpty(t, dir)
	})
}

func TestCheck(t *testing.T) {
	s, _ := newBlobs(t)
	sha := shaOf([]byte("hello"))
	require.False(t, s.Check(1, sha, 5), "missing")

	put(t, s, 1, "hello")
	require.True(t, s.Check(1, sha, 5))
	require.False(t, s.Check(1, sha, 4), "wrong size")
	require.False(t, s.Check(2, sha, 5), "other user")
	require.False(t, s.Check(1, "nope", 5), "invalid sha must not panic")

	dirSHA := shaOf([]byte("a directory"))
	require.NoError(t, os.MkdirAll(s.Path(1, dirSHA), 0o700))
	info, err := os.Stat(s.Path(1, dirSHA))
	require.NoError(t, err)
	require.False(t, s.Check(1, dirSHA, info.Size()), "not a regular file")
}

func TestRemove(t *testing.T) {
	s, _ := newBlobs(t)
	require.NoError(t, s.Remove(1, shaOf([]byte("never stored"))))

	sha := put(t, s, 1, "hello")
	require.NoError(t, s.Remove(1, sha))
	_, err := os.Stat(s.Path(1, sha))
	require.ErrorIs(t, err, fs.ErrNotExist)

	require.ErrorIs(t, s.Remove(1, "../../tmp"), ErrInvalidSHA)
}

func TestOpen(t *testing.T) {
	s, _ := newBlobs(t)
	_, err := s.Open(1, "../../etc/passwd")
	require.ErrorIs(t, err, ErrInvalidSHA)

	_, err = s.Open(1, shaOf([]byte("never stored")))
	require.ErrorIs(t, err, fs.ErrNotExist)

	sha := put(t, s, 1, "hello")
	f, err := s.Open(1, sha)
	require.NoError(t, err)
	defer f.Close()
	got, err := io.ReadAll(f)
	require.NoError(t, err)
	require.Equal(t, "hello", string(got))
}

func TestValidSHA256(t *testing.T) {
	good := shaOf([]byte("hello"))
	require.True(t, ValidSHA256(good))
	require.True(t, ValidSHA256(strings.Repeat("0123456789abcdef", 4)))

	for name, bad := range map[string]string{
		"empty":     "",
		"uppercase": strings.ToUpper(good),
		"63 chars":  good[:63],
		"65 chars":  good + "a",
		"traversal": "../" + good[:61],
		"non hex":   "g" + good[1:],
		"slash":     good[:32] + "/" + good[33:],
		"nul":       good[:63] + "\x00",
	} {
		require.False(t, ValidSHA256(bad), name)
	}
}

func TestPathPanicsOnInvalidSHA(t *testing.T) {
	s, _ := newBlobs(t)
	// The message is checked so that an unrelated panic cannot pass the test.
	require.PanicsWithValue(t, "blobstore: invalid sha256", func() { s.Path(1, "../../etc/passwd") })
	require.PanicsWithValue(t, "blobstore: invalid sha256", func() { s.Path(1, "") })
}

type walked struct {
	user int64
	sha  string
	size int64
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
	require.NoError(t, os.WriteFile(path, []byte(content), 0o600))
}

// addStrays puts files under blobs/ that are not valid blobs.
func addStrays(t *testing.T, dataDir string) {
	t.Helper()
	blobs := filepath.Join(dataDir, "blobs")
	x := shaOf([]byte("stray"))
	writeFile(t, filepath.Join(blobs, "1", "zz", "readme.txt"), "stray")
	writeFile(t, filepath.Join(blobs, "1", "zz", x[2:4], x), "wrong first prefix dir")
	writeFile(t, filepath.Join(blobs, "1", x[:2], "zz", x), "wrong second prefix dir")
	writeFile(t, filepath.Join(blobs, "notanumber", x[:2], x[2:4], x), "bad user dir")
	writeFile(t, filepath.Join(blobs, "1", x[:2], x[2:4], "notes"), "bad name")
	writeFile(t, filepath.Join(blobs, x), "no parents")
	// A directory with a valid blob name is not a blob.
	y := shaOf([]byte("dir blob"))
	require.NoError(t, os.MkdirAll(filepath.Join(blobs, "1", y[:2], y[2:4], y), 0o700))
}

func TestWalkVisitsOnlyValidBlobs(t *testing.T) {
	s, dir := newBlobs(t)
	a := put(t, s, 1, "a")
	b := put(t, s, 1, "bb")
	c := put(t, s, 2, "ccc")
	addStrays(t, dir)

	var got []walked
	require.NoError(t, s.Walk(func(user int64, sha string, size int64) error {
		got = append(got, walked{user, sha, size})
		return nil
	}))
	require.ElementsMatch(t, []walked{{1, a, 1}, {1, b, 2}, {2, c, 3}}, got)
}

func TestWalkReturnsCallbackError(t *testing.T) {
	s, _ := newBlobs(t)
	put(t, s, 1, "a")
	put(t, s, 1, "bb")

	boom := errors.New("boom")
	calls := 0
	err := s.Walk(func(int64, string, int64) error {
		calls++
		return boom
	})
	require.ErrorIs(t, err, boom)
	require.Equal(t, 1, calls)
}

func TestIsEmpty(t *testing.T) {
	s, dir := newBlobs(t)
	empty, err := s.IsEmpty()
	require.NoError(t, err)
	require.True(t, empty)

	addStrays(t, dir)
	empty, err = s.IsEmpty()
	require.NoError(t, err)
	require.True(t, empty, "stray files do not count")

	put(t, s, 3, "hello")
	empty, err = s.IsEmpty()
	require.NoError(t, err)
	require.False(t, empty)
}

func TestFreeBytes(t *testing.T) {
	s, _ := newBlobs(t)
	n, err := s.FreeBytes()
	require.NoError(t, err)
	require.Greater(t, n, uint64(0))
}

// Not parallel: it reads process-wide allocation counters.
func TestReceiveBoundedMemory(t *testing.T) {
	s, _ := newBlobs(t)
	const size = 96 << 20
	src := io.LimitReader(rand.New(rand.NewSource(1)), size)

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	p, err := s.Receive(src, size)
	runtime.ReadMemStats(&after)

	require.NoError(t, err)
	require.Equal(t, int64(size), p.Size)
	require.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(16<<20))
	require.NoError(t, p.Discard())
}
