//go:build unix

package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/fsutil"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const (
	dbFileName         = "db.sqlite"
	recoveryMarkerName = "recovery-needed"
	snapshotDirName    = "snapshots"
	snapshotKeep       = 7
)

// newDatabaseWarning returns the warning text, with the snapshot directory under dataDir.
func newDatabaseWarning(dataDir string) string {
	const text = "WARNING: blob files exist but the database is new. Restore the latest snapshot from /data/snapshots before backing up (see docs/architecture.md, Recovery). The server will not delete these files."
	return strings.Replace(text, "/data/snapshots", filepath.Join(dataDir, snapshotDirName), 1)
}

var (
	snapshotName = regexp.MustCompile(`^db-\d{8}-\d{6}\.sqlite$`)
	partialName  = regexp.MustCompile(`^db-\d{8}-\d{6}\.sqlite\.partial(-journal)?$`)
)

// noteNewDatabase is for a database that has no data. If blob files exist, it creates the
// recovery marker and logs the warning.
func noteNewDatabase(dataDir string, bs *blobstore.Store) error {
	empty, err := bs.IsEmpty()
	if err != nil {
		return fmt.Errorf("check blob directory: %s", blobstore.ErrorText(err))
	}
	if empty {
		return nil
	}
	warning := newDatabaseWarning(dataDir)
	// An existing marker is kept as it is.
	err = writeNewMarker(filepath.Join(dataDir, recoveryMarkerName), warning)
	if err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	log.Print(warning)
	return nil
}

// writeNewMarker creates the marker and writes the warning into it.
func writeNewMarker(path, warning string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.WriteString(warning + "\n")
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return fsutil.SyncPath(path)
}

// pruneSnapshots keeps protect and the newest other snapshots, keep in total.
func pruneSnapshots(dir string, keep int, protect string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var names []string
	for _, e := range entries {
		if e.Type().IsRegular() && snapshotName.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	// ReadDir sorts by name, and each name holds its UTC time, so the last name is the newest.
	budget := keep
	if slices.Contains(names, protect) {
		budget--
	}
	var errs []error
	for i := len(names) - 1; i >= 0; i-- {
		name := names[i]
		if name == protect {
			continue
		}
		if budget > 0 {
			budget--
			continue
		}
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// snapshotTick writes the snapshot of the UTC day of now, if none exists, and then prunes.
func snapshotTick(ctx context.Context, st *store.Store, dataDir string, now time.Time) error {
	dir := filepath.Join(dataDir, snapshotDirName)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	// Unfinished files are left by a crash. They are never a snapshot.
	prefix := "db-" + now.UTC().Format("20060102") + "-"
	haveToday := false
	for _, e := range entries {
		name := e.Name()
		if partialName.MatchString(name) {
			if err := os.Remove(filepath.Join(dir, name)); err != nil {
				return err
			}
			continue
		}
		if e.Type().IsRegular() && snapshotName.MatchString(name) && strings.HasPrefix(name, prefix) {
			haveToday = true
		}
	}
	if haveToday {
		return nil
	}

	name := "db-" + now.UTC().Format("20060102-150405") + ".sqlite"
	if err := st.Snapshot(ctx, filepath.Join(dir, name)); err != nil {
		return err
	}
	log.Print("info: database snapshot written")

	// While recovery is needed, every snapshot is kept.
	_, err = os.Stat(filepath.Join(dataDir, recoveryMarkerName))
	if errors.Is(err, fs.ErrNotExist) {
		// The new file is kept even when the clock is behind the others.
		return pruneSnapshots(dir, snapshotKeep, name)
	}
	return err
}

// snapshotLoop runs snapshotTick 1 minute after start and then every hour, until ctx is done.
func snapshotLoop(ctx context.Context, st *store.Store, dataDir string) {
	timer := time.NewTimer(time.Minute)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		if err := snapshotTick(ctx, st, dataDir, time.Now()); err != nil && ctx.Err() == nil {
			log.Printf("error: snapshot: %s", blobstore.ErrorText(err))
		}
		timer.Reset(time.Hour)
	}
}
