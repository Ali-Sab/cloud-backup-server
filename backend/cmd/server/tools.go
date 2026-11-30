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
	"log"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/api"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/config"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// Exit codes: 0 success; 1 problems found or the command failed; 2 the command could not start
// (bad arguments, no database, a pending migration, or the data directory is in use).
const (
	exitOK      = 0
	exitFailed  = 1
	exitRefused = 2
)

const usage = "usage: server [serve | verify [--hash] [--quarantine] | export --folder <id> --to <dir> | after-restore]"

// wrapSource wraps each file that a tool reads. A test replaces it to cancel during a read.
var wrapSource = func(r io.Reader) io.Reader { return r }

// errDiskFull stops an export when the disk is full.
var errDiskFull = errors.New("disk is full")

// command runs one subcommand and returns its exit code. No arguments means serve.
func command(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	name, rest := "serve", args
	if len(args) > 0 {
		name, rest = args[0], args[1:]
	}
	switch name {
	case "serve":
		if len(rest) > 0 {
			fmt.Fprintln(stderr, usage)
			return exitRefused
		}
		if err := run(ctx, getenv); err != nil {
			log.Print(err)
			return exitFailed
		}
		return exitOK
	case "verify":
		return runVerify(ctx, rest, getenv, stdout, stderr)
	case "export":
		return runExport(ctx, rest, getenv, stdout, stderr)
	case "after-restore":
		return runAfterRestore(ctx, rest, getenv, stdout, stderr)
	default:
		fmt.Fprintf(stderr, "unknown command %q\n", name)
		fmt.Fprintln(stderr, usage)
		return exitRefused
	}
}

func runVerify(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	setUmask()
	flags := flag.NewFlagSet("verify", flag.ContinueOnError)
	flags.SetOutput(stderr)
	hash := flags.Bool("hash", false, "read every blob and check its SHA-256")
	quarantine := flags.Bool("quarantine", false, "move damaged blobs to quarantine/ (needs --hash and a stopped server)")
	if !parseFlags(flags, args) {
		return exitRefused
	}
	if *quarantine && !*hash {
		fmt.Fprintln(stderr, "--quarantine needs --hash")
		return exitRefused
	}
	dataDir := dataDirOf(getenv)
	if !requireDatabase(dataDir, stderr) {
		return exitRefused
	}
	if *quarantine {
		unlock, code := lockForTool(dataDir, stderr)
		if code != exitOK {
			return code
		}
		defer func() { _ = unlock() }()
	}
	st, code, err := openForTool(ctx, dataDir, currentSchemaOnly)
	if err != nil {
		printErr(stderr, err)
		return code
	}
	defer st.Close()
	bs, err := blobstore.OpenExisting(dataDir)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}

	buf := make([]byte, 1<<20)
	checked, problems, ok := checkRows(ctx, st, bs, dataDir, *hash, *quarantine, buf, stdout, stderr)
	if !ok {
		return exitFailed
	}

	orphans, err := countOrphans(ctx, st, bs)
	if err != nil {
		if ctx.Err() != nil {
			return interrupted(stderr)
		}
		printErr(stderr, err)
		return exitFailed
	}
	fmt.Fprintf(stdout, "orphan files: %d\n", orphans)
	fmt.Fprintf(stdout, "checked %d blobs, %d with problems\n", checked, problems)
	if problems > 0 {
		return exitFailed
	}
	return exitOK
}

// checkRows checks every blob row, one page at a time, and prints each problem. ok is false when
// it stopped early; the reason is already printed.
func checkRows(ctx context.Context, st *store.Store, bs *blobstore.Store, dataDir string, hash, quarantine bool, buf []byte, stdout, stderr io.Writer) (checked, problems int, ok bool) {
	var afterUser int64
	var afterSHA string
	for {
		page, err := st.ListBlobsPage(ctx, afterUser, afterSHA, 500)
		if err != nil {
			printErr(stderr, err)
			return checked, problems, false
		}
		if len(page) == 0 {
			return checked, problems, true
		}
		for _, row := range page {
			if ctx.Err() != nil {
				interrupted(stderr)
				return checked, problems, false
			}
			checked++
			state, detail := blobState(ctx, bs, row, hash, buf)
			// A read that stopped with the context is not a damaged file.
			if ctx.Err() != nil {
				interrupted(stderr)
				return checked, problems, false
			}
			if state == "good" {
				continue
			}
			uses, err := st.VersionsUsingBlob(ctx, row.UserID, row.SHA256)
			if err != nil {
				printErr(stderr, err)
				return checked, problems, false
			}
			if len(uses) == 0 {
				continue
			}
			problems++
			fmt.Fprintf(stdout, "%s %d %s\n", state, row.UserID, row.SHA256)
			for _, u := range uses {
				bin := ""
				if u.InBin {
					bin = " (in bin)"
				}
				fmt.Fprintf(stdout, "  folder %d %q v%d%s\n", u.FolderID, u.Path, u.Version, bin)
			}
			if detail != nil {
				printErr(stderr, detail)
			}
			if quarantine && state == "corrupt" {
				quarantineBlob(dataDir, bs, row, stdout, stderr)
			}
		}
		last := page[len(page)-1]
		afterUser, afterSHA = last.UserID, last.SHA256
	}
}

// countOrphans counts the blob files that have no row in the database.
func countOrphans(ctx context.Context, st *store.Store, bs *blobstore.Store) (int, error) {
	orphans := 0
	err := bs.Walk(func(uid int64, sha string, _ int64) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		has, err := st.HasBlob(ctx, uid, sha)
		if err != nil {
			return err
		}
		if !has {
			orphans++
		}
		return nil
	})
	return orphans, err
}

// blobState classifies one blob row. detail holds the read error of an unreadable file.
func blobState(ctx context.Context, bs *blobstore.Store, row store.BlobRow, hash bool, buf []byte) (state string, detail error) {
	if !blobstore.ValidSHA256(row.SHA256) {
		return "unreadable", nil
	}
	file := bs.Path(row.UserID, row.SHA256)
	info, err := os.Lstat(file)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "missing", nil
	case err != nil:
		return "unreadable", err
	case !info.Mode().IsRegular() || info.Size() != row.Size:
		return "corrupt", nil
	case !hash:
		return "good", nil
	}
	sum, n, err := hashPath(ctx, file, buf)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "missing", nil
	case err != nil:
		return "unreadable", err
	case sum != row.SHA256 || n != row.Size:
		return "corrupt", nil
	}
	return "good", nil
}

// quarantineBlob moves a damaged blob out of the blob directory. It deletes nothing.
func quarantineBlob(dataDir string, bs *blobstore.Store, row store.BlobRow, stdout, stderr io.Writer) {
	dir := filepath.Join(dataDir, "quarantine")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		printErr(stderr, err)
		return
	}
	name := fmt.Sprintf("%d-%s-%d", row.UserID, row.SHA256, time.Now().UnixMilli())
	if err := os.Rename(bs.Path(row.UserID, row.SHA256), filepath.Join(dir, name)); err != nil {
		printErr(stderr, err)
		return
	}
	fmt.Fprintf(stdout, "  moved to quarantine/%s\n", name)
}

func runExport(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	setUmask()
	flags := flag.NewFlagSet("export", flag.ContinueOnError)
	flags.SetOutput(stderr)
	folderID := flags.Int64("folder", 0, "ID of the live folder to export")
	to := flags.String("to", "", "directory to write to: outside the data directory, or below its exports directory")
	if !parseFlags(flags, args) {
		return exitRefused
	}
	if *folderID <= 0 || *to == "" {
		return exitRefused
	}
	dataDir := dataDirOf(getenv)
	if !requireDatabase(dataDir, stderr) {
		return exitRefused
	}
	absData, err := filepath.Abs(dataDir)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	absTo, err := filepath.Abs(*to)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	if !targetAllowed(absData, absTo) {
		fmt.Fprintln(stderr, "--to must be outside the data directory, or below its exports directory")
		return exitRefused
	}

	st, code, err := openForTool(ctx, dataDir, currentSchemaOnly)
	if err != nil {
		printErr(stderr, err)
		return code
	}
	defer st.Close()
	bs, err := blobstore.OpenExisting(dataDir)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	folder, err := st.GetFolderByID(ctx, *folderID)
	if errors.Is(err, store.ErrNotFound) {
		fmt.Fprintf(stderr, "folder %d not found, or it is in the bin; restore it first\n", *folderID)
		return exitFailed
	}
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	if err := os.MkdirAll(absTo, 0o700); err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	root, err := os.OpenRoot(absTo)
	if err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	defer root.Close()

	// Directories first: a live file "a" and a live file "a/b" can then both be written. The
	// file "a" is skipped in the second pass.
	err = eachFile(ctx, st, folder.ID, func(fi store.FileInfo) error {
		if p, err := api.ValidatePath(fi.Path); err == nil && path.Dir(p) != "." {
			_ = root.MkdirAll(filepath.FromSlash(path.Dir(p)), 0o700)
		}
		return nil
	})
	if err != nil {
		return exportStopped(ctx, err, stderr)
	}

	var exported, skipped int
	buf := make([]byte, 1<<20)
	err = eachFile(ctx, st, folder.ID, func(fi store.FileInfo) error {
		err := exportFile(ctx, bs, root, folder.UserID, fi, buf, stderr)
		switch {
		case err == nil:
			exported++
			return nil
		case ctx.Err() != nil:
			return ctx.Err()
		case errors.Is(err, syscall.ENOSPC):
			return errDiskFull
		}
		fmt.Fprintf(stderr, "skipped %q: %s\n", fi.Path, blobstore.ErrorText(err))
		skipped++
		return nil
	})
	if err != nil {
		return exportStopped(ctx, err, stderr)
	}

	changed := false
	if _, err := st.GetFolderByID(ctx, folder.ID); err != nil {
		fmt.Fprintln(stderr, "the folder changed during the export; the copy can be incomplete")
		changed = true
	}
	fmt.Fprintf(stdout, "exported %d files, skipped %d files\n", exported, skipped)
	if skipped > 0 || changed {
		return exitFailed
	}
	return exitOK
}

// exportStopped reports why an export stopped early.
func exportStopped(ctx context.Context, err error, stderr io.Writer) int {
	switch {
	case ctx.Err() != nil:
		return interrupted(stderr)
	case errors.Is(err, errDiskFull):
		fmt.Fprintln(stderr, "disk is full")
	default:
		printErr(stderr, err)
	}
	return exitFailed
}

// targetAllowed refuses a target that is, or holds, the data directory. A target inside the
// data directory is allowed only below its exports directory.
func targetAllowed(absData, absTo string) bool {
	relData, err := filepath.Rel(absTo, absData)
	if err == nil && filepath.IsLocal(relData) {
		return false
	}
	rel, err := filepath.Rel(absData, absTo)
	if err == nil && filepath.IsLocal(rel) && !strings.HasPrefix(rel, "exports"+string(filepath.Separator)) {
		return false
	}
	return true
}

// eachFile calls fn for every live file of the folder, in path order, one page at a time.
func eachFile(ctx context.Context, st *store.Store, folderID int64, fn func(store.FileInfo) error) error {
	after := ""
	for {
		page, err := st.ListFiles(ctx, folderID, after, 500)
		if err != nil {
			return err
		}
		if len(page) == 0 {
			return nil
		}
		for _, fi := range page {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := fn(fi); err != nil {
				return err
			}
		}
		after = page[len(page)-1].Path
	}
}

// exportFile writes one file under root. It never overwrites, and it removes its own file
// when the copy fails.
func exportFile(ctx context.Context, bs *blobstore.Store, root *os.Root, userID int64, fi store.FileInfo, buf []byte, stderr io.Writer) error {
	if _, err := api.ValidatePath(fi.Path); err != nil {
		return errors.New("invalid path")
	}
	sum := fi.Current.SHA256
	if !blobstore.ValidSHA256(sum) {
		return errors.New("invalid content hash")
	}
	src, err := bs.Open(userID, sum)
	if err != nil {
		return err
	}
	defer src.Close()
	name := filepath.FromSlash(fi.Path)
	out, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.CopyBuffer(io.MultiWriter(out, h), ctxReader{ctx, wrapSource(src)}, buf)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && (n != fi.Current.Size || hex.EncodeToString(h.Sum(nil)) != sum) {
		err = errors.New("stored content is damaged")
	}
	if err != nil {
		_ = root.Remove(name)
		return err
	}
	if fi.Current.MtimeMs > 0 {
		t := time.UnixMilli(fi.Current.MtimeMs)
		if err := root.Chtimes(name, t, t); err != nil {
			fmt.Fprintf(stderr, "warning: set the time of %q: %s\n", fi.Path, blobstore.ErrorText(err))
		}
	}
	return nil
}

func runAfterRestore(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	setUmask()
	flags := flag.NewFlagSet("after-restore", flag.ContinueOnError)
	flags.SetOutput(stderr)
	if !parseFlags(flags, args) {
		return exitRefused
	}
	dataDir := dataDirOf(getenv)
	if !requireDatabase(dataDir, stderr) {
		return exitRefused
	}
	unlock, code := lockForTool(dataDir, stderr)
	if code != exitOK {
		return code
	}
	defer func() { _ = unlock() }()
	st, code, err := openForTool(ctx, dataDir, allowMigration)
	if err != nil {
		printErr(stderr, err)
		return code
	}
	defer st.Close()
	if err := st.QuickCheck(ctx); err != nil {
		if ctx.Err() != nil {
			return interrupted(stderr)
		}
		fmt.Fprintf(stderr, "%s; use another snapshot\n", blobstore.ErrorText(err))
		return exitFailed
	}
	if err := st.PrepareRestored(ctx); err != nil {
		printErr(stderr, err)
		return exitFailed
	}
	fmt.Fprintln(stdout, "restored database prepared")
	return exitOK
}

// ctxReader stops a copy when ctx ends. Tools copy only through it.
type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c ctxReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

// hashPath returns the SHA-256 and the length of a file. It reads through buf and stops when
// ctx ends.
func hashPath(ctx context.Context, file string, buf []byte) (sum string, n int64, err error) {
	f, err := os.Open(file)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err = io.CopyBuffer(h, ctxReader{ctx, wrapSource(f)}, buf)
	if err != nil {
		return "", n, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// dataDirOf returns DATA_DIR, or the default data directory when it is not set. The tools read
// no other setting.
func dataDirOf(getenv func(string) string) string {
	if dir := getenv("DATA_DIR"); dir != "" {
		return dir
	}
	return config.DefaultDataDir
}

// requireDatabase checks that the database file exists and holds data. It creates nothing.
func requireDatabase(dataDir string, stderr io.Writer) bool {
	info, err := os.Stat(filepath.Join(dataDir, dbFileName))
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		fmt.Fprintln(stderr, "no database in the data directory")
		return false
	}
	return true
}

// openMode says whether a tool may migrate the database.
type openMode int

const (
	// currentSchemaOnly refuses a database that needs a migration.
	currentSchemaOnly openMode = iota
	// allowMigration lets the tool migrate the database. Only after-restore passes it.
	allowMigration
)

// openForTool opens the database for a tool. It does not make the recovery marker. The server's
// run in main.go makes it and does not call openForTool.
func openForTool(ctx context.Context, dataDir string, mode openMode) (st *store.Store, code int, err error) {
	dbPath := filepath.Join(dataDir, dbFileName)
	v, err := store.SchemaVersion(ctx, dbPath)
	if err != nil {
		return nil, exitFailed, err
	}
	if mode == allowMigration && v == 0 {
		return nil, exitFailed, errors.New("the database holds no data; copy a snapshot first")
	}
	if mode == currentSchemaOnly && v < store.LatestSchema() {
		return nil, exitRefused, errors.New("the database needs a migration; start the server with this version first")
	}
	st, err = store.Open(dbPath)
	if err != nil {
		return nil, exitFailed, err
	}
	return st, exitOK, nil
}

// lockForTool takes the data directory lock. A held lock means that a server or another
// maintenance command is running.
func lockForTool(dataDir string, stderr io.Writer) (unlock func() error, code int) {
	unlock, err := blobstore.Lock(dataDir)
	switch {
	case errors.Is(err, blobstore.ErrLocked):
		fmt.Fprintln(stderr, "stop the server first")
		return nil, exitRefused
	case err != nil:
		printErr(stderr, err)
		return nil, exitFailed
	}
	return unlock, exitOK
}

// parseFlags reports whether the flags parsed, and no argument is left over.
func parseFlags(flags *flag.FlagSet, args []string) bool {
	return flags.Parse(args) == nil && flags.NArg() == 0
}

// printErr writes err without file paths.
func printErr(w io.Writer, err error) {
	fmt.Fprintln(w, blobstore.ErrorText(err))
}

func interrupted(w io.Writer) int {
	fmt.Fprintln(w, "interrupted")
	return exitFailed
}
