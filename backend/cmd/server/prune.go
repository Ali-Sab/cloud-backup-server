//go:build unix

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"syscall"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/importer"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// runPrune deletes staging files that the server already holds. It reads the database
// read-only and changes no server data.
func runPrune(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	setUmask()
	flags := flag.NewFlagSet("prune", flag.ContinueOnError)
	flags.SetOutput(stderr)
	staging := flags.String("staging", "", "staging directory to prune")
	folderID := flags.Int64("folder", 0, "ID of the live target folder")
	apply := flags.Bool("apply", false, "delete the staging files; without it the run only reports")
	if !parseFlags(flags, args) {
		return exitRefused
	}
	if *folderID <= 0 || *staging == "" {
		fmt.Fprintln(stderr, usage)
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
	folder, err := st.GetFolderByID(ctx, *folderID)
	if errors.Is(err, store.ErrNotFound) {
		fmt.Fprintf(stderr, "folder %d not found, or it is in the bin\n", *folderID)
		return exitFailed
	}
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	bs, err := blobstore.OpenExisting(dataDir)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	root, err := os.OpenRoot(*staging)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	defer root.Close()

	opts := pruneOptions{folderID: folder.ID, userID: folder.UserID, apply: *apply, buf: make([]byte, 1<<20)}
	c, err := pruneStaging(ctx, opts, root, st, bs, stdout, stderr)
	reportPrune(c, *apply, stdout)
	switch {
	case err != nil:
		return interrupted(stderr)
	case c.problems > 0:
		return exitFailed
	}
	return exitOK
}

// pruneOptions holds what one prune run needs. buf is the read buffer.
type pruneOptions struct {
	folderID, userID int64
	apply            bool
	buf              []byte
}

// pruneCounts is the result of one run. bytes counts the prunable files; freed counts the
// deleted ones.
type pruneCounts struct {
	checked, prunable, kept, deleted, problems int
	bytes, freed                               int64
}

// pruneStaging walks the staging tree and prunes every file that passes all checks.
func pruneStaging(ctx context.Context, opts pruneOptions, root *os.Root, st *store.Store, bs *blobstore.Store, stdout, stderr io.Writer) (pruneCounts, error) {
	var c pruneCounts
	var walk func(dir string) error
	walk = func(dir string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := readRootDir(root, dir)
		switch {
		case errors.Is(err, fs.ErrNotExist):
			return nil
		case err != nil:
			c.problems++
			fmt.Fprintf(stderr, "cannot read %q: %s\n", dir, blobstore.ErrorText(err))
			return nil
		}
		for _, e := range entries {
			rel := path.Join(dir, e.Name())
			switch {
			case importer.IgnoredName(e.Name()) || (!e.IsDir() && !e.Type().IsRegular()):
				// The sync tool's own files, and anything that is not a regular file.
			case e.IsDir():
				if err := walk(rel); err != nil {
					return err
				}
			default:
				pruneFile(ctx, opts, root, st, bs, rel, &c, stderr)
			}
		}
		return nil
	}
	err := walk(".")
	return c, err
}

// readRootDir lists a directory below root. os.Root has no ReadDir, so it opens the directory.
func readRootDir(root *os.Root, dir string) ([]fs.DirEntry, error) {
	d, err := root.Open(dir)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	return d.ReadDir(-1)
}

// pruneFile checks one staging file and, with apply, deletes it. It deletes a file only when
// the server holds the same content and the file did not change since it was hashed.
func pruneFile(ctx context.Context, opts pruneOptions, root *os.Root, st *store.Store, bs *blobstore.Store, rel string, c *pruneCounts, stderr io.Writer) {
	c.checked++
	f, err := root.Open(rel)
	if err != nil {
		c.problems++
		fmt.Fprintf(stderr, "cannot read %q: %s\n", rel, blobstore.ErrorText(err))
		return
	}
	h := sha256.New()
	n, err := io.CopyBuffer(h, f, opts.buf)
	var opened fs.FileInfo
	if err == nil {
		opened, err = f.Stat()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		c.problems++
		fmt.Fprintf(stderr, "cannot read %q: %s\n", rel, blobstore.ErrorText(err))
		return
	}
	sha := hex.EncodeToString(h.Sum(nil))
	reason, problem := keepReason(ctx, st, bs, opts, rel, sha, n)
	if reason != "" {
		c.kept++
		if problem {
			c.problems++
			fmt.Fprintf(stderr, "kept %q: %s\n", rel, reason)
		}
		return
	}
	now, err := root.Lstat(rel)
	if err != nil || !sameFile(opened, now) {
		// The file changed after it was hashed; the next run can prune it.
		c.kept++
		return
	}
	c.prunable++
	c.bytes += n
	if !opts.apply {
		return
	}
	if err := root.Remove(rel); err != nil {
		c.problems++
		fmt.Fprintf(stderr, "cannot delete %q: %s\n", rel, blobstore.ErrorText(err))
		return
	}
	c.deleted++
	c.freed += n
}

// keepReason says why a staging file must stay. It returns "" when the server holds the same
// content. problem is true when the server's copy is incomplete, not when the file is simply new.
func keepReason(ctx context.Context, st *store.Store, bs *blobstore.Store, opts pruneOptions, rel, sha string, size int64) (reason string, problem bool) {
	imported, err := st.LastImportedSHA(ctx, opts.folderID, rel)
	switch {
	case err != nil:
		return "the import ledger cannot be read", true
	case imported == "":
		return "not imported yet", false
	case imported != sha:
		return "changed since the import", false
	}
	fi, err := st.GetFile(ctx, opts.folderID, rel)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return "the server has no live copy of this path", true
	case err != nil:
		return "the server row cannot be read", true
	case fi.Current.SHA256 != sha || fi.Current.Size != size:
		return "the server holds different content", true
	}
	if !blobHolds(bs.Path(opts.userID, sha), sha, size, opts.buf) {
		return "the stored content is missing or damaged", true
	}
	return "", false
}

// blobHolds reads the stored file and reports whether it still has this content. The staging
// file can be the only other copy, so the size alone is not proof.
func blobHolds(p, sha string, size int64, buf []byte) bool {
	info, err := os.Lstat(p)
	if err != nil || !info.Mode().IsRegular() || info.Size() != size {
		return false
	}
	f, err := os.Open(p)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.CopyBuffer(h, f, buf); err != nil {
		return false
	}
	return hex.EncodeToString(h.Sum(nil)) == sha
}

// sameFile reports whether two stat results describe the same unchanged file.
func sameFile(opened, now fs.FileInfo) bool {
	a, okA := opened.Sys().(*syscall.Stat_t)
	b, okB := now.Sys().(*syscall.Stat_t)
	if !okA || !okB {
		return false
	}
	return a.Dev == b.Dev && a.Ino == b.Ino && a.Size == b.Size &&
		a.Mtim.Sec == b.Mtim.Sec && a.Mtim.Nsec == b.Mtim.Nsec
}

// reportPrune prints the summary of one run.
func reportPrune(c pruneCounts, apply bool, stdout io.Writer) {
	if apply {
		fmt.Fprintf(stdout, "deleted %d files (%d bytes)\n", c.deleted, c.freed)
	}
	fmt.Fprintf(stdout, "checked %d files: %d safe to prune (%d bytes), %d kept, %d problems\n",
		c.checked, c.prunable, c.bytes, c.kept, c.problems)
	if !apply && c.prunable > 0 {
		fmt.Fprintln(stdout, "nothing was deleted; add --apply to delete the safe files")
	}
}
