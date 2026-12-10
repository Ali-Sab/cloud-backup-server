package blobstore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"

	"github.com/ali-sab/cloudbackupserver/backend/internal/fsutil"
)

var (
	ErrTooLarge   = errors.New("blob exceeds size limit")
	ErrInvalidSHA = errors.New("invalid sha256")
)

// Store keeps immutable blobs at <dataDir>/blobs/<userID>/<sha[0:2]>/<sha[2:4]>/<sha>.
type Store struct{ dataDir string }

// New creates <dataDir>/blobs and <dataDir>/tmp (0700) and removes every entry in tmp.
func New(dataDir string) (*Store, error) {
	for _, name := range []string{"blobs", "tmp"} {
		if err := os.MkdirAll(filepath.Join(dataDir, name), 0o700); err != nil {
			return nil, err
		}
	}
	// Uploads do not run during New, so every tmp entry is left over from a crash.
	tmp := filepath.Join(dataDir, "tmp")
	entries, err := os.ReadDir(tmp)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if err := os.RemoveAll(filepath.Join(tmp, e.Name())); err != nil {
			return nil, err
		}
	}
	return &Store{dataDir: dataDir}, nil
}

// OpenExisting returns a Store for an existing data directory. It creates and removes nothing,
// so it is safe beside a running server.
func OpenExisting(dataDir string) (*Store, error) {
	info, err := os.Stat(filepath.Join(dataDir, "blobs"))
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("blobs is not a directory")
	}
	return &Store{dataDir: dataDir}, nil
}

// Pending is a received upload in tmp, not yet committed.
type Pending struct {
	tmpPath string
	SHA256  string // lowercase hex of the received bytes
	Size    int64
}

// Receive streams r into a tmp file (1 MiB buffer) and hashes it. More than maxSize bytes: ErrTooLarge, tmp removed.
func (s *Store) Receive(r io.Reader, maxSize int64) (*Pending, error) {
	f, err := os.CreateTemp(filepath.Join(s.dataDir, "tmp"), "up-*")
	if err != nil {
		return nil, err
	}
	// Read one byte past the limit, so an oversize body is detected without reading all of it.
	h := sha256.New()
	n, err := io.CopyBuffer(io.MultiWriter(&syncWriter{f: f}, h), io.LimitReader(r, maxSize+1), make([]byte, 1<<20))
	if err != nil {
		f.Close()
		os.Remove(f.Name())
		return nil, err
	}
	if n > maxSize {
		f.Close()
		os.Remove(f.Name())
		return nil, ErrTooLarge
	}
	err = f.Sync()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(f.Name())
		return nil, err
	}
	return &Pending{tmpPath: f.Name(), SHA256: hex.EncodeToString(h.Sum(nil)), Size: n}, nil
}

// syncEvery limits the unwritten page cache of Receive, so memory use stays low in a small
// container.
const syncEvery = 8 << 20

type syncWriter struct {
	f        *os.File
	unsynced int
}

func (w *syncWriter) Write(p []byte) (int, error) {
	n, err := w.f.Write(p)
	if w.unsynced += n; err == nil && w.unsynced >= syncEvery {
		w.unsynced = 0
		err = w.f.Sync()
	}
	return n, err
}

// Precheck runs WITHOUT the blob lock. It hashes an existing blob file (if any) and records its stat.
type Precheck struct {
	info os.FileInfo // nil when the blob file is missing
	good bool        // size and sha of the existing file match
}

func (s *Store) Precheck(userID int64, sha string, size int64) (Precheck, error) {
	if !ValidSHA256(sha) {
		return Precheck{}, ErrInvalidSHA
	}
	dst := s.Path(userID, sha)
	info, err := os.Stat(dst)
	if errors.Is(err, fs.ErrNotExist) {
		return Precheck{}, nil
	}
	if err != nil {
		return Precheck{}, err
	}
	got, n, err := HashFile(dst)
	if err != nil {
		return Precheck{}, err
	}
	return Precheck{info: info, good: n == size && got == sha}, nil
}

// Commit runs under the caller's blob lock and never hashes. It places the upload when the
// blob is missing, or when the file is the one Precheck saw and its bytes were damaged.
// Otherwise it discards the upload, because the file changed after Precheck.
func (s *Store) Commit(userID int64, p *Pending, pre Precheck) (created, replaced bool, err error) {
	if !ValidSHA256(p.SHA256) {
		return false, false, discardWith(p, ErrInvalidSHA)
	}
	dst := s.Path(userID, p.SHA256)
	cur, err := os.Stat(dst)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := place(p, dst); err != nil {
			return false, false, discardWith(p, err)
		}
		return true, false, nil
	case err != nil:
		return false, false, discardWith(p, err)
	case pre.info != nil && os.SameFile(cur, pre.info) &&
		cur.ModTime().Equal(pre.info.ModTime()) && cur.Size() == pre.info.Size():
		if pre.good {
			return false, false, p.Discard()
		}
		if err := place(p, dst); err != nil {
			return false, false, discardWith(p, err)
		}
		return true, true, nil
	default:
		return false, false, p.Discard()
	}
}

// place renames the tmp file to dst and syncs the directory so the rename is durable.
func place(p *Pending, dst string) error {
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Rename(p.tmpPath, dst); err != nil {
		return err
	}
	return fsutil.SyncPath(dir)
}

// discardWith removes the tmp file and returns err. A failed discard is joined to err.
func discardWith(p *Pending, err error) error {
	if derr := p.Discard(); derr != nil {
		return errors.Join(err, derr)
	}
	return err
}

func (p *Pending) Discard() error {
	err := os.Remove(p.tmpPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// Path panics on an invalid sha. Every other method checks the sha before it calls Path.
func (s *Store) Path(userID int64, sha string) string {
	if !ValidSHA256(sha) {
		panic("blobstore: invalid sha256")
	}
	return filepath.Join(s.dataDir, "blobs", strconv.FormatInt(userID, 10), sha[:2], sha[2:4], sha)
}

func (s *Store) Open(userID int64, sha string) (*os.File, error) {
	if !ValidSHA256(sha) {
		return nil, ErrInvalidSHA
	}
	return os.Open(s.Path(userID, sha))
}

func (s *Store) Check(userID int64, sha string, size int64) bool {
	if !ValidSHA256(sha) {
		return false
	}
	info, err := os.Stat(s.Path(userID, sha))
	return err == nil && info.Mode().IsRegular() && info.Size() == size
}

func (s *Store) Remove(userID int64, sha string) error {
	if !ValidSHA256(sha) {
		return ErrInvalidSHA
	}
	err := os.Remove(s.Path(userID, sha))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// Walk calls fn for each valid blob file and skips every other entry. It returns the first
// error from fn, so fn may return fs.SkipAll to stop early.
func (s *Store) Walk(fn func(userID int64, sha string, size int64) error) error {
	blobs := filepath.Join(s.dataDir, "blobs")
	return filepath.WalkDir(blobs, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !d.Type().IsRegular() || !ValidSHA256(d.Name()) {
			return nil
		}
		sha := d.Name()
		if filepath.Base(filepath.Dir(path)) != sha[2:4] ||
			filepath.Base(filepath.Dir(filepath.Dir(path))) != sha[:2] {
			return nil
		}
		uid, err := strconv.ParseInt(filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(path)))), 10, 64)
		if err != nil {
			return nil
		}
		info, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			// A live server can remove a blob during the walk.
			return nil
		}
		if err != nil {
			return err
		}
		return fn(uid, sha, info.Size())
	})
}

func (s *Store) IsEmpty() (bool, error) {
	found := false
	err := s.Walk(func(int64, string, int64) error {
		found = true
		return fs.SkipAll
	})
	if err != nil {
		return false, err
	}
	return !found, nil
}

// HashFile is a var so tests can count calls.
var HashFile = hashFile

func hashFile(path string) (string, int64, error) {
	return HashFileContext(context.Background(), path)
}

// HashFileContext returns the SHA-256 and the length of a file, and stops when ctx ends.
func HashFileContext(ctx context.Context, path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	return HashReader(ctx, f, make([]byte, 1<<20))
}

// Fits reports whether size bytes can be written and minFree bytes stay free.
func Fits(free uint64, size, minFree int64) bool {
	return free >= uint64(size)+uint64(minFree)
}

// HashReader returns the SHA-256 and the length of r. It reads through buf and stops when ctx ends.
func HashReader(ctx context.Context, r io.Reader, buf []byte) (string, int64, error) {
	h := sha256.New()
	n, err := io.CopyBuffer(h, CtxReader(ctx, r), buf)
	if err != nil {
		return "", n, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// CtxReader returns a reader of r that stops a copy when ctx ends.
func CtxReader(ctx context.Context, r io.Reader) io.Reader { return stopReader{ctx, r} }

type stopReader struct {
	ctx context.Context
	r   io.Reader
}

func (c stopReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

func ValidSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
