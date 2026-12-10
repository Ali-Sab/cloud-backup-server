//go:build unix

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"sync"

	"github.com/ali-sab/cloudbackupserver/backend/internal/api"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/config"
	"github.com/ali-sab/cloudbackupserver/backend/internal/importer"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// runImport reports what an import run would do. It takes no lock and never migrates, so it is
// safe beside a running server and before an upgrade.
func runImport(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	setUmask()
	flags := flag.NewFlagSet("import", flag.ContinueOnError)
	flags.SetOutput(stderr)
	dryRun := flags.Bool("dry-run", false, "report what an import would do; write nothing")
	staging := flags.String("staging", "", "staging directory to read")
	folderID := flags.Int64("folder", 0, "ID of the live target folder")
	if !parseFlags(flags, args) {
		return exitRefused
	}
	if !*dryRun {
		fmt.Fprintln(stderr, "a real import runs only in the server (POST /backup/api/import); add --dry-run")
		return exitRefused
	}
	if *folderID <= 0 || *staging == "" {
		fmt.Fprintln(stderr, usage)
		return exitRefused
	}
	minFree, maxUpload, err := config.Limits(getenv)
	if err != nil {
		printErr(stderr, err)
		return exitRefused
	}
	dataDir := dataDirOf(getenv)
	if !requireDatabase(dataDir, stderr) {
		return exitRefused
	}
	if err := importer.CheckDirs(*staging, dataDir); err != nil {
		printErr(stderr, err)
		return exitRefused
	}
	// Only a read-only handle: a read-write one can move the log into the database file.
	st, err := store.OpenReadOnly(filepath.Join(dataDir, dbFileName))
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	defer st.Close()
	version, err := st.UserVersion(ctx)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	if version == 0 || version > store.LatestSchema() {
		fmt.Fprintf(stderr, "the tool cannot read database schema %d\n", version)
		return exitRefused
	}
	bs, err := blobstore.OpenExisting(dataDir)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	folder, err := st.GetFolderByID(ctx, *folderID)
	if errors.Is(err, store.ErrNotFound) {
		fmt.Fprintf(stderr, "folder %d not found, or it is in the bin\n", *folderID)
		return exitFailed
	}
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}

	hasLedger := version >= store.ImportLedgerSchema
	status, err := importer.DryRun(ctx, importer.Options{
		Store: st, Blobs: bs, BlobLock: &sync.Mutex{}, CheckPath: api.ValidatePath,
		StagingDir: *staging, DataDir: dataDir, FolderID: folder.ID, MinFreeBytes: minFree, MaxFileBytes: maxUpload,
	}, folder.UserID, hasLedger, func(path, reason string) {
		fmt.Fprintf(stderr, "refused %q: %s\n", path, reason)
	})
	if err != nil {
		if ctx.Err() != nil {
			return interrupted(stderr)
		}
		printErr(stderr, err)
		return exitFailed
	}
	free, err := bs.FreeBytes()
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	full := !blobstore.Fits(free, status.Bytes, minFree)

	fmt.Fprintf(stdout, "target folder %d %q\n", folder.ID, folder.Name)
	fmt.Fprintf(stdout, "would import %d files, %d bytes\n", status.Ingested, status.Bytes)
	fmt.Fprintf(stdout, "already imported %d files\n", status.Skipped)
	fmt.Fprintf(stdout, "still changing %d, ignored %d, refused %d\n", status.Changing, status.Ignored, status.Failed)
	fmt.Fprintf(stdout, "free %d bytes, keep free %d bytes\n", free, minFree)
	if !hasLedger {
		fmt.Fprintln(stdout, "no import ledger yet: every file counts as new")
	}
	if full {
		fmt.Fprintln(stdout, "not enough free space")
	}
	fmt.Fprintln(stdout, "dry run: nothing was written")
	if status.Failed > 0 || full {
		return exitFailed
	}
	return exitOK
}
