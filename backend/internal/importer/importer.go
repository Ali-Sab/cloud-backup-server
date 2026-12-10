// Package importer copies a staging directory into one server folder. It only reads the
// staging directory, and it deletes no server data.
package importer

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"log"
	"os"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const (
	DeviceName  = "phone import"
	maxFailures = 20
)

var (
	ErrRunning = errors.New("an import is already running")
	ErrClosed  = errors.New("the importer is closed")

	errStorageFull = errors.New("storage is full")
	errStaging     = errors.New("staging directory cannot be read")
	errNotRegular  = errors.New("not a regular file")
	errBlobChanged = errors.New("stored content changed during the import")
)

type Options struct {
	Store                      *store.Store
	Blobs                      *blobstore.Store
	BlobLock                   sync.Locker // the server's blob lock
	CheckPath                  func(string) (string, error)
	StagingDir                 string
	DataDir                    string // when set, each pass checks StagingDir against it
	FolderID                   int64
	MinFreeBytes, MaxFileBytes int64
}

type Failure struct{ Path, Error string }

// Status describes the current or the last run. Times are Unix ms; 0 means none.
type Status struct {
	Running                                             bool
	StartedAt, FinishedAt                               int64
	Ingested, Bytes, Skipped, Changing, Ignored, Failed int64
	Failures                                            []Failure // the first maxFailures
	Error                                               string    // why the run stopped early, or ""
}

type Importer struct {
	opts   Options
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
	mu     sync.Mutex // guards status and closed
	status Status
	closed bool

	dry, noLedger bool
	refused       func(path, reason string) // dry run only

	// Test hooks. New sets the defaults.
	wrapSource  func(io.Reader) io.Reader // called once for each read pass of a source file
	hashStored  func(ctx context.Context, path string) (string, int64, error)
	afterCommit func()
	record      func(ctx context.Context, v store.NewVersion) (*store.RecordResult, error)
}

func New(opts Options) *Importer {
	ctx, cancel := context.WithCancel(context.Background())
	return &Importer{
		opts:        opts,
		ctx:         ctx,
		cancel:      cancel,
		wrapSource:  func(r io.Reader) io.Reader { return r },
		hashStored:  blobstore.HashFileContext,
		afterCommit: func() {},
		record:      opts.Store.RecordImport,
	}
}

// FolderID returns the target folder.
func (i *Importer) FolderID() int64 { return i.opts.FolderID }

// Start begins a run for the owner of the folder and returns at once.
func (i *Importer) Start(userID int64) error {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.closed {
		return ErrClosed
	}
	if i.status.Running {
		return ErrRunning
	}
	i.status = Status{Running: true, StartedAt: time.Now().UnixMilli(), Failures: []Failure{}}
	i.wg.Add(1)
	go func() {
		defer i.wg.Done()
		i.finish(i.run(userID))
	}()
	return nil
}

// run does one pass and returns the run error text.
func (i *Importer) run(userID int64) (text string) {
	// A panic outside a handler would stop the server. The value can hold a path, so do not log it.
	defer func() {
		if recover() != nil {
			log.Print("error: import: panic")
			text = "server_error"
		}
	}()
	return i.errorText(i.pass(i.ctx, userID))
}

func (i *Importer) errorText(err error) string {
	switch {
	case err == nil:
		return ""
	case i.ctx.Err() != nil:
		return "interrupted"
	case errors.Is(err, store.ErrInBin):
		return "folder_in_bin"
	case errors.Is(err, store.ErrNotFound):
		return "folder_not_found"
	case errors.Is(err, errStorageFull), errors.Is(err, syscall.ENOSPC):
		return "storage_full"
	case errors.Is(err, errStaging):
		return "staging_unreadable"
	}
	log.Printf("error: import: %s", blobstore.ErrorText(err))
	return "server_error"
}

func (i *Importer) finish(errText string) {
	i.mu.Lock()
	i.status.Running = false
	i.status.FinishedAt = time.Now().UnixMilli()
	i.status.Error = errText
	s := i.status
	i.mu.Unlock()
	log.Printf("info: import: finished: %d ingested, %d skipped, %d failed", s.Ingested, s.Skipped, s.Failed)
}

func (i *Importer) Status() Status {
	i.mu.Lock()
	defer i.mu.Unlock()
	s := i.status
	s.Failures = slices.Clone(s.Failures)
	return s
}

// Wait blocks until no run is in progress.
func (i *Importer) Wait() { i.wg.Wait() }

// Close stops the current run and refuses new ones.
func (i *Importer) Close() {
	i.mu.Lock()
	i.closed = true
	i.mu.Unlock()
	i.cancel()
	i.wg.Wait()
}

// DryRun reads staging and the database and writes nothing.
func DryRun(ctx context.Context, opts Options, userID int64, hasLedger bool,
	refused func(path, reason string)) (Status, error) {
	i := New(opts)
	defer i.cancel()
	i.dry, i.noLedger, i.refused = true, !hasLedger, refused
	i.status.Failures = []Failure{}
	err := i.pass(ctx, userID)
	return i.Status(), err
}

// pass imports each staged file. An error stops the whole run.
func (i *Importer) pass(ctx context.Context, userID int64) error {
	if _, err := i.opts.Store.GetFolder(ctx, userID, i.opts.FolderID); err != nil {
		return err
	}
	root, err := i.openStaging()
	if err != nil {
		return err
	}
	defer root.Close()
	files, err := i.list(ctx, root)
	if err != nil {
		return err
	}
	buf := make([]byte, 1<<20)
	for _, f := range files {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := i.one(ctx, root, userID, f, buf); err != nil {
			return err
		}
	}
	return nil
}

// openStaging opens the staging directory. A local user can replace it after the server
// starts, so each pass checks it again.
func (i *Importer) openStaging() (*os.Root, error) {
	var checked os.FileInfo
	if i.opts.DataDir != "" {
		var err error
		if checked, err = checkDirs(i.opts.StagingDir, i.opts.DataDir); err != nil {
			return nil, errStaging
		}
	}
	root, err := os.OpenRoot(i.opts.StagingDir)
	if err != nil {
		return nil, errStaging
	}
	if checked != nil {
		// Refuse a directory that is not the one that the check examined.
		opened, err := root.Stat(".")
		if err != nil || !os.SameFile(checked, opened) {
			root.Close()
			return nil, errStaging
		}
	}
	return root, nil
}

// one imports one file. It returns an error only when the whole run must stop.
func (i *Importer) one(ctx context.Context, root *os.Root, userID int64, f staged, buf []byte) error {
	if _, err := i.opts.CheckPath(f.rel); err != nil {
		return i.fail(ctx, f, "", err.Error())
	}
	file, info, err := openStaged(root, f.rel)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		i.changing()
		return nil
	case errors.Is(err, errNotRegular):
		i.update(func(s *Status) { s.Ignored++ })
		return nil
	case err != nil:
		return i.fail(ctx, f, "", blobstore.ErrorText(err))
	}
	defer file.Close()
	// No test of the mtime age: the sync tool keeps the mtime of the source.
	if info.Size() != f.size || !info.ModTime().Equal(f.mtime) {
		i.changing()
		return nil
	}
	if f.size > i.opts.MaxFileBytes {
		return i.fail(ctx, f, "", "file is too large")
	}
	// Without a ledger there is nothing to compare a hash with.
	if i.dry && i.noLedger {
		i.ingested(f)
		return nil
	}
	sha, done, err := i.hashSource(ctx, root, f, file, buf)
	if done || err != nil {
		return err
	}
	pend, done, err := i.receive(ctx, root, f, file, sha)
	if pend != nil {
		defer func() { _ = pend.Discard() }()
	}
	if done || err != nil {
		return err
	}
	return i.store(ctx, userID, f, pend)
}

// hashSource is the first read pass. done means that the file is counted and needs no more
// work. An error stops the whole run.
func (i *Importer) hashSource(ctx context.Context, root *os.Root, f staged, file *os.File,
	buf []byte) (sha string, done bool, err error) {
	sha, n, err := blobstore.HashReader(ctx, i.wrapSource(file), buf)
	if ctx.Err() != nil {
		return "", false, ctx.Err()
	}
	if err != nil {
		return "", true, i.fail(ctx, f, "", blobstore.ErrorText(err))
	}
	if n != f.size || !unchanged(root, f, file) {
		i.changing()
		return "", true, nil
	}
	if !i.noLedger {
		last, err := i.opts.Store.LastImportedSHA(ctx, i.opts.FolderID, f.rel)
		if err != nil {
			return "", false, err
		}
		if last == sha {
			i.update(func(s *Status) { s.Skipped++ })
			return "", true, nil
		}
	}
	if i.dry {
		i.ingested(f)
		return "", true, nil
	}
	return sha, false, nil
}

// receive is the second read pass. done and err are as in hashSource. The caller must discard
// a pending upload that is not nil.
func (i *Importer) receive(ctx context.Context, root *os.Root, f staged, file *os.File,
	sha string) (pend *blobstore.Pending, done bool, err error) {
	free, err := i.opts.Blobs.FreeBytes()
	if err != nil {
		return nil, false, err
	}
	if !blobstore.Fits(free, f.size, i.opts.MinFreeBytes) {
		return nil, false, errStorageFull
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, true, i.fail(ctx, f, sha, blobstore.ErrorText(err))
	}
	pend, err = i.opts.Blobs.Receive(blobstore.CtxReader(ctx, i.wrapSource(file)), f.size)
	switch {
	case ctx.Err() != nil:
		return pend, false, ctx.Err()
	case errors.Is(err, syscall.ENOSPC):
		return nil, false, err
	case errors.Is(err, blobstore.ErrTooLarge):
		i.changing()
		return nil, true, nil
	case err != nil:
		return nil, true, i.fail(ctx, f, sha, blobstore.ErrorText(err))
	}
	if pend.Size != f.size || pend.SHA256 != sha || !unchanged(root, f, file) {
		i.changing()
		return pend, true, nil
	}
	return pend, false, nil
}

// store places the blob and records the version. It returns an error only when the whole run
// must stop.
func (i *Importer) store(ctx context.Context, userID int64, f staged, pend *blobstore.Pending) error {
	sha := pend.SHA256
	// Hashing an existing blob can be slow, so it runs without the blob lock.
	pre, err := i.opts.Blobs.Precheck(userID, sha, f.size)
	if err != nil {
		return i.fail(ctx, f, sha, blobstore.ErrorText(err))
	}
	if err := i.commit(ctx, userID, pend, pre); err != nil {
		return err
	}
	i.afterCommit()

	// Read the stored blob again before a version points at it.
	path := i.opts.Blobs.Path(userID, sha)
	before, statErr := os.Lstat(path)
	got, n, err := i.hashStored(ctx, path)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if statErr != nil || err != nil || got != sha || n != f.size {
		return i.fail(ctx, f, sha, "stored content does not match the source")
	}
	err = i.recordIfSame(ctx, path, before, store.NewVersion{
		UserID: userID, FolderID: i.opts.FolderID, Path: f.rel, SHA256: sha, Size: f.size,
		MtimeMs: f.mtime.UnixMilli(), DeviceName: DeviceName, Now: time.Now().UnixMilli(),
	})
	switch {
	case errors.Is(err, errBlobChanged):
		return i.fail(ctx, f, sha, errBlobChanged.Error())
	case errors.Is(err, store.ErrBlobSize):
		return i.fail(ctx, f, sha, blobstore.ErrorText(err))
	case err != nil:
		return err
	}
	i.ingested(f)
	return nil
}

func (i *Importer) changing() { i.update(func(s *Status) { s.Changing++ }) }

func (i *Importer) ingested(f staged) {
	i.update(func(s *Status) {
		s.Ingested++
		s.Bytes += f.size
	})
}

// commit places the blob under the blob lock, after a new check of the folder.
func (i *Importer) commit(ctx context.Context, userID int64, pend *blobstore.Pending, pre blobstore.Precheck) error {
	i.opts.BlobLock.Lock()
	defer i.opts.BlobLock.Unlock()
	if _, err := i.opts.Store.GetFolder(ctx, userID, i.opts.FolderID); err != nil {
		return err
	}
	_, replaced, err := i.opts.Blobs.Commit(userID, pend, pre)
	if replaced {
		log.Printf("warn: replaced damaged blob")
	}
	return err
}

// recordIfSame records the version only when the blob is still the file that was read again.
// The lock stops blob GC between the check and the record.
func (i *Importer) recordIfSame(ctx context.Context, path string, before os.FileInfo, v store.NewVersion) error {
	i.opts.BlobLock.Lock()
	defer i.opts.BlobLock.Unlock()
	cur, err := os.Lstat(path)
	if err != nil || !os.SameFile(before, cur) || cur.Size() != before.Size() || !cur.ModTime().Equal(before.ModTime()) {
		return errBlobChanged
	}
	_, err = i.record(ctx, v)
	return err
}

// fail records a refused file. It returns an error only when the ledger cannot be written.
func (i *Importer) fail(ctx context.Context, f staged, sha, reason string) error {
	if !i.dry {
		err := i.opts.Store.RecordImportFailure(ctx, store.ImportFailure{
			FolderID: i.opts.FolderID, Path: f.rel, SHA256: sha, Error: reason,
			Size: f.size, MtimeMs: f.mtime.UnixMilli(), Now: time.Now().UnixMilli(),
		})
		if err != nil {
			return err
		}
	}
	i.note(f.rel, reason)
	return nil
}

// note counts a failure. The log line holds no path.
func (i *Importer) note(rel, reason string) {
	if i.dry {
		i.refused(rel, reason)
	}
	i.update(func(s *Status) {
		s.Failed++
		if len(s.Failures) < maxFailures {
			s.Failures = append(s.Failures, Failure{Path: rel, Error: reason})
		}
	})
	log.Printf("warn: import: file failed: %s", reason)
}

func (i *Importer) update(fn func(*Status)) {
	i.mu.Lock()
	defer i.mu.Unlock()
	fn(&i.status)
}

// unchanged reports whether the open file is still the listed file at its path.
func unchanged(root *os.Root, f staged, file *os.File) bool {
	open, err := file.Stat()
	if err != nil {
		return false
	}
	at, err := root.Lstat(f.rel)
	return err == nil && at.Mode().IsRegular() && os.SameFile(open, at) &&
		open.Size() == f.size && open.ModTime().Equal(f.mtime)
}
