//go:build unix

package importer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const (
	mismatch = "stored content does not match the source"
	changed  = "stored content changed during the import"
)

func TestImportsANestedTree(t *testing.T) {
	f := newFixture(t)
	want := map[string]string{
		"d1/IMG_1.JPG": "still", "d1/Live/IMG_1.JPG.MOV": "motion part", "d1/Video/v.mov": "video content",
	}
	var total int64
	for p, c := range want {
		f.write(p, c)
		total += int64(len(c))
	}
	logs := captureLog(t)
	i := f.importer()
	require.Equal(t, f.fid, i.FolderID())
	idle := i.Status()
	require.False(t, idle.Running)
	require.Zero(t, idle.StartedAt)
	require.Zero(t, idle.FinishedAt)
	require.Equal(t, counts{}, countsOf(idle))

	s := f.runOn(i)
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: 3, Bytes: total}, countsOf(s))
	require.NotNil(t, s.Failures)
	require.Empty(t, s.Failures)

	require.Equal(t, []string{"d1/IMG_1.JPG", "d1/Live/IMG_1.JPG.MOV", "d1/Video/v.mov"}, f.paths())
	for _, fi := range f.files() {
		c := want[fi.Path]
		require.Equal(t, shaOf(c), fi.Current.SHA256, fi.Path)
		require.Equal(t, int64(len(c)), fi.Current.Size)
		require.Equal(t, oldTime.UnixMilli(), fi.Current.MtimeMs)
		require.Equal(t, "phone import", fi.Current.DeviceName)
		require.Equal(t, c, f.blobContent(fi.Current.SHA256))
		require.Equal(t, 1, f.count(`SELECT COUNT(*) FROM import_ledger WHERE folder_id=? AND source_path=? AND sha256=?
			AND size=? AND mtime_ms=? AND version_id=? AND status='ok'`,
			f.fid, fi.Path, fi.Current.SHA256, len(c), oldTime.UnixMilli(), fi.Current.ID))
	}
	require.Equal(t, 3, f.count("SELECT COUNT(*) FROM import_ledger"))
	require.Empty(t, f.tmp())
	require.Contains(t, logs.String(), "info: import: finished: 3 ingested, 0 skipped, 0 failed")
}

func TestSameNameAndSameContent(t *testing.T) {
	f := newFixture(t)
	f.write("a/IMG_1.JPG", "one")
	f.write("b/IMG_1.JPG", "two")
	f.write("c/copy.jpg", "one")

	s := f.run()
	require.Equal(t, counts{Ingested: 3, Bytes: 9}, countsOf(s))
	require.Equal(t, []string{"a/IMG_1.JPG", "b/IMG_1.JPG", "c/copy.jpg"}, f.paths())
	require.ElementsMatch(t, []string{shaOf("one"), shaOf("two")}, f.blobs(), "identical content is stored once")
	require.Equal(t, 3, f.versions())
	require.Equal(t, 3, f.count("SELECT COUNT(*) FROM import_ledger WHERE status='ok'"))
}

func TestSecondRunSkipsEveryFile(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "a")
	f.write("d/b.jpg", "bb")
	i := f.importer()
	f.runOn(i)
	before := f.tableCounts()
	// A new time with the same content is not a new file.
	require.NoError(t, os.Chtimes(f.path("a.jpg"), time.Now(), time.Now()))
	passes := onPass(i, 0, nil)

	s := f.runOn(i)
	require.Equal(t, counts{Skipped: 2}, countsOf(s))
	require.Equal(t, before, f.tableCounts())
	require.Equal(t, 2, *passes, "a skipped file is only hashed")
}

func TestContentThatReturnsIsANewVersion(t *testing.T) {
	f := newFixture(t)
	for _, c := range []string{"AAAA", "BBBB", "AAAA"} {
		f.write("a.jpg", c)
		require.Equal(t, counts{Ingested: 1, Bytes: 4}, countsOf(f.run()), c)
	}
	require.Equal(t, 3, f.versions())
	require.Equal(t, shaOf("AAAA"), f.files()[0].Current.SHA256)

	require.Equal(t, counts{Skipped: 1}, countsOf(f.run()))
	require.Equal(t, 3, f.versions())
	require.Equal(t, 2, f.count("SELECT COUNT(*) FROM import_ledger"))
}

func TestExistingContentGetsALedgerRowOnly(t *testing.T) {
	f := newFixture(t)
	pend, err := f.bs.Receive(strings.NewReader("same"), 100)
	require.NoError(t, err)
	pre, err := f.bs.Precheck(f.uid, pend.SHA256, pend.Size)
	require.NoError(t, err)
	_, _, err = f.bs.Commit(f.uid, pend, pre)
	require.NoError(t, err)
	res, err := f.st.RecordVersion(ctx, store.NewVersion{
		UserID: f.uid, FolderID: f.fid, Path: "a.jpg", SHA256: shaOf("same"), Size: 4, Now: 1,
	})
	require.NoError(t, err)
	f.write("a.jpg", "same")

	s := f.run()
	require.Equal(t, counts{Ingested: 1, Bytes: 4}, countsOf(s))
	require.Equal(t, 1, f.versions())
	require.Equal(t, 1, f.count("SELECT COUNT(*) FROM import_ledger WHERE version_id=? AND status='ok'", res.VersionID))
}

func TestStoredContentMismatchFailsTheFile(t *testing.T) {
	f := newFixture(t)
	f.write("secret-holiday.jpg", "photo")
	i := f.importer()
	good := i.hashStored
	i.hashStored = func(context.Context, string) (string, int64, error) { return shaOf("other"), 5, nil }
	logs := captureLog(t)

	s := f.runOn(i)
	require.Empty(t, s.Error)
	require.Equal(t, counts{Failed: 1}, countsOf(s))
	require.Equal(t, []Failure{{Path: "secret-holiday.jpg", Error: mismatch}}, s.Failures)
	require.Zero(t, f.versions())
	require.Equal(t, []string{row("secret-holiday.jpg", shaOf("photo"), "failed", mismatch)}, f.ledger())
	require.Contains(t, logs.String(), "warn: import: file failed: "+mismatch)
	require.NotContains(t, logs.String(), "secret-holiday")
	require.NotContains(t, logs.String(), shaOf("photo"))
	require.NotContains(t, logs.String(), f.staging)

	i.hashStored = good
	require.Equal(t, counts{Ingested: 1, Bytes: 5}, countsOf(f.runOn(i)))
	require.Equal(t, []string{row("secret-holiday.jpg", shaOf("photo"), "ok", "")}, f.ledger())
}

// The default re-read looks at the disk.
func TestDamagedOrRemovedBlobAfterCommitFailsTheFile(t *testing.T) {
	for name, damage := range map[string]func(path string) error{
		"damaged": func(p string) error { return os.WriteFile(p, []byte("PHOTO"), 0o600) },
		"removed": os.Remove,
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.jpg", "photo")
			i := f.importer()
			var err error
			i.afterCommit = func() { err = damage(f.bs.Path(f.uid, shaOf("photo"))) }

			s := f.runOn(i)
			require.NoError(t, err)
			require.Equal(t, counts{Failed: 1}, countsOf(s))
			require.Equal(t, []Failure{{Path: "a.jpg", Error: mismatch}}, s.Failures)
			require.Zero(t, f.versions())
			require.Equal(t, []string{row("a.jpg", shaOf("photo"), "failed", mismatch)}, f.ledger())
		})
	}
}

func TestBlobThatChangesAfterTheReReadFailsTheFile(t *testing.T) {
	for name, change := range map[string]func(path string) error{
		"new time": func(p string) error { return os.Chtimes(p, oldTime, oldTime) },
		"another file with the same size and time": func(p string) error {
			info, err := os.Stat(p)
			if err != nil {
				return err
			}
			if err := os.WriteFile(p+".new", []byte("PHOTO"), 0o600); err != nil {
				return err
			}
			if err := os.Chtimes(p+".new", info.ModTime(), info.ModTime()); err != nil {
				return err
			}
			return os.Rename(p+".new", p)
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.jpg", "photo")
			i := f.importer()
			read := i.hashStored
			var changeErr error
			i.hashStored = func(c context.Context, p string) (string, int64, error) {
				sha, n, err := read(c, p)
				changeErr = change(p)
				return sha, n, err
			}

			s := f.runOn(i)
			require.NoError(t, changeErr)
			require.Equal(t, counts{Failed: 1}, countsOf(s))
			require.Equal(t, []Failure{{Path: "a.jpg", Error: changed}}, s.Failures)
			require.Zero(t, f.versions())
		})
	}
}

func TestDamagedExistingBlobIsReplaced(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "photo")
	p := f.bs.Path(f.uid, shaOf("photo"))
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o700))
	require.NoError(t, os.WriteFile(p, []byte("XXXXX"), 0o600))
	logs := captureLog(t)

	require.Equal(t, counts{Ingested: 1, Bytes: 5}, countsOf(f.run()))
	require.Equal(t, "photo", f.blobContent(shaOf("photo")))
	require.Contains(t, logs.String(), "warn: replaced damaged blob")
}

func TestSyncToolFilesAreIgnored(t *testing.T) {
	f := newFixture(t)
	for _, p := range []string{".stfolder/x", ".syncthing.a.jpg.tmp", ".stversions/y", ".stignore", "d/.syncthing.b.mov.tmp"} {
		f.write(p, "sync tool")
	}
	f.write("a.sync-conflict-x.jpg", "conflict copy")

	s := f.run()
	require.Equal(t, counts{Ingested: 1, Bytes: 13, Ignored: 5}, countsOf(s))
	require.Equal(t, []string{"a.sync-conflict-x.jpg"}, f.paths())
}

func TestSymlinksAndSpecialFilesAreIgnored(t *testing.T) {
	f := newFixture(t)
	outside := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(outside, "private.txt"), []byte("private"), 0o600))
	require.NoError(t, os.Symlink(filepath.Join(outside, "private.txt"), f.path("file-link.jpg")))
	require.NoError(t, os.Symlink(outside, f.path("dir-link")))
	require.NoError(t, os.Symlink(filepath.Join(f.dataDir, "db.sqlite"), f.path("db-link")))
	require.NoError(t, syscall.Mkfifo(f.path("pipe"), 0o600))

	s := f.run()
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ignored: 4}, countsOf(s))
	require.Empty(t, f.paths())
	require.Empty(t, f.blobs())
}

func TestFileThatGrowsDuringAReadIsChanging(t *testing.T) {
	for name, pass := range map[string]int{"hash pass": 1, "copy pass": 2} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.jpg", "photo")
			i := f.importer()
			var err error
			onPass(i, pass, func() {
				var h *os.File
				if h, err = os.OpenFile(f.path("a.jpg"), os.O_WRONLY|os.O_APPEND, 0); err == nil {
					_, err = h.WriteString(" more")
					_ = h.Close()
				}
			})

			s := f.runOn(i)
			require.NoError(t, err)
			require.Empty(t, s.Error)
			require.Equal(t, counts{Changing: 1}, countsOf(s))
			require.Zero(t, f.versions())
			require.Empty(t, f.ledger())
			require.Empty(t, f.blobs())
			require.Empty(t, f.tmp())
		})
	}
}

// Same file, size and time: only the second hash can see this change.
func TestRewriteBetweenThePassesIsChanging(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "photo")
	i := f.importer()
	passes := 0
	var err error
	i.wrapSource = func(r io.Reader) io.Reader {
		if passes++; passes == 2 {
			if err = os.WriteFile(f.path("a.jpg"), []byte("PHOTO"), 0o600); err == nil {
				err = os.Chtimes(f.path("a.jpg"), oldTime, oldTime)
			}
		}
		return r
	}

	s := f.runOn(i)
	require.NoError(t, err)
	require.Equal(t, counts{Changing: 1}, countsOf(s))
	require.Zero(t, f.versions())
	require.Empty(t, f.blobs())
	require.Empty(t, f.tmp())
}

func TestFileReplacedDuringTheReadIsChanging(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "photo")
	other := filepath.Join(t.TempDir(), "other")
	require.NoError(t, os.WriteFile(other, []byte("PHOTO"), 0o600))
	require.NoError(t, os.Chtimes(other, oldTime, oldTime))
	i := f.importer()
	var err error
	onPass(i, 1, func() { err = os.Rename(other, f.path("a.jpg")) })

	s := f.runOn(i)
	require.NoError(t, err, "the temp directories are on one file system")
	require.Equal(t, counts{Changing: 1}, countsOf(s))
	require.Zero(t, f.versions())
}

func TestFilesThatChangeAfterTheListing(t *testing.T) {
	f := newFixture(t)
	for _, p := range []string{"a.jpg", "b-removed.jpg", "c-grown.jpg", "d-link.jpg", "e-touched.jpg"} {
		f.write(p, "photo "+p)
	}
	i := f.importer()
	var errs []error
	onPass(i, 1, func() {
		errs = append(errs,
			os.Remove(f.path("b-removed.jpg")),
			os.WriteFile(f.path("c-grown.jpg"), []byte("a longer content than before"), 0o600),
			os.Remove(f.path("d-link.jpg")),
			os.Symlink(filepath.Join(f.dataDir, "db.sqlite"), f.path("d-link.jpg")),
			os.Chtimes(f.path("e-touched.jpg"), time.Now(), time.Now()),
		)
	})

	s := f.runOn(i)
	require.NoError(t, errors.Join(errs...))
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: 1, Bytes: 11, Changing: 3, Ignored: 1}, countsOf(s))
	require.Equal(t, []string{"a.jpg"}, f.paths())
	require.Len(t, f.blobs(), 1)
}

func TestInvalidNamesFailAndOthersImport(t *testing.T) {
	f := newFixture(t)
	f.write(`a\b`, "x")
	f.write("bad\xff.jpg", "y")
	f.write("good.jpg", "good")

	s := f.run()
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: 1, Bytes: 4, Failed: 2}, countsOf(s))
	require.Equal(t, []string{"good.jpg"}, f.paths())
	require.Contains(t, f.ledger(), row(`a\b`, "", "failed", "path contains a forbidden character"))
}

func TestUnreadableEntriesFailWithoutStoppingTheRun(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every file")
	}
	f := newFixture(t)
	f.write("a-locked.jpg", "locked")
	f.write("b-dir/in.jpg", "in")
	f.write("c.jpg", "good")
	require.NoError(t, os.Chmod(f.path("a-locked.jpg"), 0))
	require.NoError(t, os.Chmod(f.path("b-dir"), 0))
	t.Cleanup(func() { _ = os.Chmod(f.path("b-dir"), 0o700) })

	s := f.run()
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: 1, Bytes: 4, Failed: 2}, countsOf(s))
	require.Len(t, s.Failures, 2)
	for _, fail := range s.Failures {
		require.Contains(t, fail.Error, "permission denied")
		require.NotContains(t, fail.Error, f.staging)
	}
	require.Equal(t, 2, f.count("SELECT COUNT(*) FROM import_ledger"), "a directory gets no row")
	require.Equal(t, 1, f.count("SELECT COUNT(*) FROM import_ledger WHERE source_path='a-locked.jpg' AND status='failed' AND sha256=''"))
}

func TestFileSizeLimit(t *testing.T) {
	f := newFixture(t)
	f.opts.MaxFileBytes = 5
	f.write("big.jpg", "123456")
	f.write("fits.jpg", "12345")

	s := f.run()
	require.Equal(t, counts{Ingested: 1, Bytes: 5, Failed: 1}, countsOf(s))
	require.Equal(t, []Failure{{Path: "big.jpg", Error: "file is too large"}}, s.Failures)
	require.Contains(t, f.ledger(), row("big.jpg", "", "failed", "file is too large"))
	require.Equal(t, []string{shaOf("12345")}, f.blobs())
}

func TestFullStorageStopsTheRun(t *testing.T) {
	f := newFixture(t)
	f.opts.MinFreeBytes = 1 << 62
	f.write("a.jpg", "a")
	f.write("b.jpg", "b")

	s := f.run()
	require.Equal(t, "storage_full", s.Error)
	require.Equal(t, counts{}, countsOf(s))
	require.Empty(t, f.blobs())
	require.Empty(t, f.tmp())
	require.Empty(t, f.paths())
	require.Empty(t, f.ledger())
}

func TestRunErrors(t *testing.T) {
	for name, tc := range map[string]struct {
		prepare func(f *fixture) (userID int64)
		want    string
	}{
		"binned folder": {func(f *fixture) int64 {
			_, err := f.st.TrashFolder(ctx, f.uid, f.fid, 2)
			require.NoError(f.t, err)
			return f.uid
		}, "folder_in_bin"},
		"folder of another user": {func(f *fixture) int64 {
			u, err := f.st.UpsertUser(ctx, "bob", 2, 1)
			require.NoError(f.t, err)
			return u.ID
		}, "folder_not_found"},
		"missing staging directory": {func(f *fixture) int64 {
			require.NoError(f.t, os.RemoveAll(f.staging))
			return f.uid
		}, "staging_unreadable"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.jpg", "a")
			userID := tc.prepare(f)
			i := f.importer()
			require.NoError(t, i.Start(userID))
			wait(t, i)
			s := i.Status()
			require.Equal(t, tc.want, s.Error)
			require.Equal(t, counts{}, countsOf(s))
			require.Zero(t, f.versions())
			require.Empty(t, f.blobs())
		})
	}
}

func TestFolderBinnedDuringTheRunStopsIt(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "a")
	f.write("b.jpg", "b")
	i := f.importer()
	commits := 0
	var err error
	i.afterCommit = func() {
		commits++
		_, err = f.st.TrashFolder(ctx, f.uid, f.fid, 2)
	}

	s := f.runOn(i)
	require.NoError(t, err)
	require.Equal(t, "folder_in_bin", s.Error)
	require.Equal(t, counts{}, countsOf(s))
	require.Equal(t, 1, commits)
	require.Zero(t, f.versions())
	require.Empty(t, f.ledger())
}

func TestRecordErrors(t *testing.T) {
	for name, tc := range map[string]struct {
		err    error
		runErr string
		calls  int
		failed int64
	}{
		"unexpected error": {errors.New("boom"), "server_error", 1, 0},
		"disk full":        {fmt.Errorf("write: %w", syscall.ENOSPC), "storage_full", 1, 0},
		"blob size":        {store.ErrBlobSize, "", 2, 2},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.jpg", "a")
			f.write("b.jpg", "b")
			i := f.importer()
			calls := 0
			i.record = func(context.Context, store.NewVersion) (*store.RecordResult, error) {
				calls++
				return nil, tc.err
			}
			logs := captureLog(t)

			s := f.runOn(i)
			require.Equal(t, tc.runErr, s.Error)
			require.Equal(t, tc.calls, calls)
			require.Equal(t, counts{Failed: tc.failed}, countsOf(s))
			if tc.runErr == "server_error" {
				require.Contains(t, logs.String(), "error: import: boom")
			}
		})
	}
}

// A panic outside a handler would stop the server.
func TestPanicInARunIsContained(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "a")
	i := f.importer()
	good := i.wrapSource
	i.wrapSource = func(io.Reader) io.Reader { panic("test panic") }

	require.Equal(t, "server_error", f.runOn(i).Error)
	i.wrapSource = good
	s := f.runOn(i)
	require.Empty(t, s.Error)
	require.Equal(t, int64(1), s.Ingested)
}

func TestPurgedFileIsNotImportedAgain(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "a")
	f.run()
	trashID, err := f.st.TrashFile(ctx, f.uid, f.fid, "a.jpg", 2)
	require.NoError(t, err)
	require.NoError(t, f.st.PurgeTrash(ctx, f.uid, trashID))

	require.Equal(t, counts{Skipped: 1}, countsOf(f.run()))
	require.Empty(t, f.paths())
	require.Zero(t, f.versions())
}

func TestOnlyOneRunAtATime(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "a")
	i := f.importer()
	entered, release := make(chan struct{}), make(chan struct{})
	i.afterCommit = func() {
		close(entered)
		<-release
	}
	require.NoError(t, i.Start(f.uid))
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		require.FailNow(t, "the run did not reach the commit")
	}
	require.ErrorIs(t, i.Start(f.uid), ErrRunning)
	s := i.Status()
	require.True(t, s.Running)
	require.Positive(t, s.StartedAt)
	require.Zero(t, s.FinishedAt)
	close(release)
	wait(t, i)

	i.afterCommit = func() {}
	require.Equal(t, counts{Skipped: 1}, countsOf(f.runOn(i)))
}

func TestCloseStopsARunDuringARead(t *testing.T) {
	for name, pass := range map[string]int{"hash pass": 1, "copy pass": 2} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.jpg", "photo")
			f.write("b.jpg", "second")
			i := f.importer()
			entered := make(chan struct{})
			onPass(i, pass, func() {
				close(entered)
				select {
				case <-i.ctx.Done():
				case <-time.After(30 * time.Second):
				}
			})
			require.NoError(t, i.Start(f.uid))
			select {
			case <-entered:
			case <-time.After(10 * time.Second):
				require.FailNow(t, "the read did not start")
			}
			if pass == 2 {
				require.Len(t, f.tmp(), 1)
			}
			i.Close()

			s := i.Status()
			require.False(t, s.Running, "Close waits for the run")
			require.Equal(t, "interrupted", s.Error)
			require.Equal(t, counts{}, countsOf(s))
			require.Empty(t, f.tmp())
			require.Empty(t, f.ledger(), "an interrupted file is not a failed file")
			require.Zero(t, f.versions())
			require.ErrorIs(t, i.Start(f.uid), ErrClosed)
			i.Close()
		})
	}
}

func TestStartAfterCloseIsRefused(t *testing.T) {
	f := newFixture(t)
	i := f.importer()
	i.Close()
	require.ErrorIs(t, i.Start(f.uid), ErrClosed)
	require.Zero(t, i.Status().StartedAt)
}

type spyLock struct {
	f        *fixture
	atLock   []int
	atUnlock []int
}

func (s *spyLock) Lock() {
	s.f.lock.Lock()
	s.atLock = append(s.atLock, len(s.f.blobs()))
}

func (s *spyLock) Unlock() {
	s.atUnlock = append(s.atUnlock, len(s.f.blobs()))
	s.f.lock.Unlock()
}

func TestBlobLockCoversTheCommitAndTheRecordOnly(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "photo")
	spy := &spyLock{f: f}
	f.opts.BlobLock = spy
	i := f.importer()

	free := func() bool {
		if !f.lock.TryLock() {
			return false
		}
		f.lock.Unlock()
		return true
	}
	var seen []string
	note := func(name string) {
		state := "held"
		if free() {
			state = "free"
		}
		seen = append(seen, name+" "+state)
	}
	wrap, hash, record := i.wrapSource, i.hashStored, i.record
	i.wrapSource = func(r io.Reader) io.Reader { note("read"); return wrap(r) }
	i.afterCommit = func() { note("afterCommit") }
	i.hashStored = func(c context.Context, p string) (string, int64, error) { note("reread"); return hash(c, p) }
	i.record = func(c context.Context, v store.NewVersion) (*store.RecordResult, error) {
		note("record")
		return record(c, v)
	}

	require.Equal(t, int64(1), f.runOn(i).Ingested)
	require.Equal(t, []string{"read free", "read free", "afterCommit free", "reread free", "record held"}, seen)
	require.NotEmpty(t, spy.atLock)
	require.Equal(t, 0, spy.atLock[0], "no blob before the lock")
	require.Equal(t, 1, spy.atUnlock[0], "the commit is under the lock")
	require.True(t, free())
}

func TestStagingIsNotChanged(t *testing.T) {
	f := newFixture(t)
	f.opts.MaxFileBytes = 10
	f.write("d1/a.jpg", "a")
	f.write("d1/big.jpg", "much too large for this")
	f.write(".stfolder/x", "x")
	f.write(".syncthing.b.tmp", "b")
	f.write(`bad\name`, "n")
	require.NoError(t, os.Symlink("d1/a.jpg", f.path("link")))
	before := tree(t, f.staging)

	require.Equal(t, int64(1), f.run().Ingested)
	require.Equal(t, before, tree(t, f.staging))
}

func TestFailureListIsCapped(t *testing.T) {
	f := newFixture(t)
	for n := range 25 {
		f.write(fmt.Sprintf(`bad\%02d`, n), "x")
	}
	i := f.importer()
	s := f.runOn(i)
	require.Equal(t, int64(25), s.Failed)
	require.Len(t, s.Failures, 20)
	require.Equal(t, `bad\00`, s.Failures[0].Path)
	require.Equal(t, `bad\19`, s.Failures[19].Path)
	require.Equal(t, 25, f.count("SELECT COUNT(*) FROM import_ledger"))

	s.Failures[0].Path = "changed by the caller"
	require.Equal(t, `bad\00`, i.Status().Failures[0].Path, "Status returns a copy")
}

type refusal struct{ path, reason string }

func dryRun(t *testing.T, opts Options, userID int64, hasLedger bool) (Status, []refusal, error) {
	t.Helper()
	refused := []refusal{}
	s, err := DryRun(ctx, opts, userID, hasLedger, func(p, r string) { refused = append(refused, refusal{p, r}) })
	return s, refused, err
}

func TestDryRunWritesNothing(t *testing.T) {
	f := newFixture(t)
	f.write("old.jpg", "old")
	f.write("changed.jpg", "v1")
	f.run()
	f.write("changed.jpg", "version2")
	f.write("new.jpg", "new!")
	f.write("big.jpg", strings.Repeat("x", 20))
	f.write(`bad\name`, "n")
	f.write(".stignore", "n")
	f.opts.MaxFileBytes = 10
	rows, blobs, staging := f.tableCounts(), f.blobs(), tree(t, f.staging)
	ledger := f.ledger()

	s, refused, err := dryRun(t, f.opts, f.uid, true)
	require.NoError(t, err)
	require.Equal(t, counts{Ingested: 2, Bytes: 12, Skipped: 1, Ignored: 1, Failed: 2}, countsOf(s))
	require.ElementsMatch(t, []refusal{
		{"big.jpg", "file is too large"}, {`bad\name`, "path contains a forbidden character"},
	}, refused)
	require.Len(t, s.Failures, 2)
	require.Equal(t, rows, f.tableCounts())
	require.Equal(t, ledger, f.ledger())
	require.Equal(t, blobs, f.blobs())
	require.Empty(t, f.tmp())
	require.Equal(t, staging, tree(t, f.staging))
}

func TestDryRunWithoutALedger(t *testing.T) {
	f := newFixture(t)
	f.opts.MaxFileBytes = 10
	f.write("a.jpg", "aa")
	f.write("b.jpg", "bbb")
	f.write("big.jpg", strings.Repeat("x", 20))
	_, err := f.db.Exec("DROP TABLE import_ledger")
	require.NoError(t, err)

	s, refused, err := dryRun(t, f.opts, f.uid, false)
	require.NoError(t, err)
	require.Equal(t, counts{Ingested: 2, Bytes: 5, Failed: 1}, countsOf(s))
	require.Equal(t, []refusal{{"big.jpg", "file is too large"}}, refused)
	require.Zero(t, f.versions())
	require.Empty(t, f.blobs())
}

// Without a ledger there is nothing to compare a hash with, so a dry run reads no content.
func TestDryRunReadsContentOnlyWithALedger(t *testing.T) {
	for name, tc := range map[string]struct {
		noLedger bool
		reads    int
	}{"no ledger": {true, 0}, "ledger": {false, 2}} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.jpg", "aa")
			f.write("b.jpg", "bbb")
			i := f.importer()
			i.dry, i.noLedger, i.refused = true, tc.noLedger, func(string, string) {}
			passes := onPass(i, 0, nil)

			s := f.runOn(i)
			require.Equal(t, counts{Ingested: 2, Bytes: 5}, countsOf(s))
			require.Equal(t, tc.reads, *passes)
			require.Zero(t, f.versions())
			require.Empty(t, f.blobs())
		})
	}
}

func TestDryRunReturnsRunErrors(t *testing.T) {
	f := newFixture(t)
	_, _, err := dryRun(t, f.opts, f.uid+1, true)
	require.ErrorIs(t, err, store.ErrNotFound)

	missing := f.opts
	missing.StagingDir = filepath.Join(f.staging, "missing")
	_, _, err = dryRun(t, missing, f.uid, true)
	require.ErrorIs(t, err, errStaging)

	f.write("a.jpg", "a")
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	_, err = DryRun(cancelled, f.opts, f.uid, true, func(string, string) {})
	require.ErrorIs(t, err, context.Canceled)

	_, err = f.st.TrashFolder(ctx, f.uid, f.fid, 2)
	require.NoError(t, err)
	_, _, err = dryRun(t, f.opts, f.uid, true)
	require.ErrorIs(t, err, store.ErrInBin)
}

func TestLargeFileUsesLittleMemory(t *testing.T) {
	if testing.Short() {
		t.Skip("writes 200 MiB")
	}
	f := newFixture(t)
	out, err := os.Create(f.path("large.mov"))
	require.NoError(t, err)
	h := sha256.New()
	block := make([]byte, 1<<20)
	for n := range 200 {
		block[0], block[len(block)-1] = byte(n), byte(n)
		_, err := io.MultiWriter(out, h).Write(block)
		require.NoError(t, err)
	}
	require.NoError(t, out.Close())
	sum := hex.EncodeToString(h.Sum(nil))
	i := f.importer()

	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	s := f.runOn(i)
	runtime.ReadMemStats(&after)

	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: 1, Bytes: 200 << 20}, countsOf(s))
	require.Equal(t, sum, f.files()[0].Current.SHA256)
	require.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(64<<20))
}

func TestUnreadableStoredBlobFailsOnlyThatFile(t *testing.T) {
	f := newFixture(t)
	f.write("a.jpg", "aaa")
	f.write("b.jpg", "bbbb")
	f.write("c.jpg", "ccccc")
	// A directory at the blob path: Precheck can examine it, but cannot hash it.
	// It belongs to the first file, so the other files come after the error.
	require.NoError(t, os.MkdirAll(f.bs.Path(f.uid, shaOf("aaa")), 0o700))

	s := f.run()
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: 2, Bytes: 9, Failed: 1}, countsOf(s))
	require.Len(t, s.Failures, 1)
	require.Equal(t, "a.jpg", s.Failures[0].Path)
	reason := s.Failures[0].Error
	require.NotEmpty(t, reason)
	require.NotContains(t, reason, f.dataDir)
	require.Equal(t, []string{"b.jpg", "c.jpg"}, f.paths())
	require.Equal(t, 2, f.versions())
	require.Equal(t, []string{
		row("a.jpg", shaOf("aaa"), "failed", reason),
		row("b.jpg", shaOf("bbbb"), "ok", ""),
		row("c.jpg", shaOf("ccccc"), "ok", ""),
	}, f.ledger())
	require.Empty(t, f.tmp())
}

func TestStagingSwappedForALinkIntoTheDataDirectory(t *testing.T) {
	for name, target := range map[string]func(f *fixture) string{
		"the data directory":      func(f *fixture) string { return f.dataDir },
		"a directory below it":    func(f *fixture) string { return filepath.Join(f.dataDir, "blobs") },
		"a directory that has it": func(f *fixture) string { return filepath.Dir(f.dataDir) },
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			// Content below blobs, so that each link target holds a file to take.
			secret := filepath.Join(f.dataDir, "blobs", "secret")
			require.NoError(t, os.WriteFile(secret, []byte("secret"), 0o600))
			f.write("a.jpg", "a")
			i := f.importer()
			require.NoError(t, os.RemoveAll(f.staging))
			require.NoError(t, os.Symlink(target(f), f.staging))

			s := f.runOn(i)
			require.Equal(t, "staging_unreadable", s.Error)
			require.Equal(t, counts{}, countsOf(s))
			require.Empty(t, s.Failures)
			require.Zero(t, f.versions())
			require.Empty(t, f.paths())
			require.Empty(t, f.blobs())
			require.Empty(t, f.ledger())
		})
	}
}

// The check must not refuse a link that stays away from the data directory.
func TestStagingLinkOutsideTheDataDirectoryImports(t *testing.T) {
	f := newFixture(t)
	require.Equal(t, f.dataDir, f.opts.DataDir)
	f.write("a.jpg", "a")
	link := filepath.Join(t.TempDir(), "staging")
	require.NoError(t, os.Symlink(f.staging, link))
	f.opts.StagingDir = link

	s := f.run()
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: 1, Bytes: 1}, countsOf(s))
	require.Equal(t, []string{"a.jpg"}, f.paths())
}
