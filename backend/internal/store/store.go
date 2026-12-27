package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/fsutil"
	_ "modernc.org/sqlite"
)

var (
	ErrNotFound           = errors.New("not found")
	ErrScanClosed         = errors.New("scan is finished or unknown")
	ErrBlobSize           = errors.New("blob size mismatch")
	ErrInBin              = errors.New("in bin") // the folder is in the bin (the API maps it to 410)
	ErrRestoreFolderFirst = errors.New("restore folder first")
	ErrRestoreFileFirst   = errors.New("restore file first")
	ErrVersionConflict    = errors.New("version changed on the server")
)

type Store struct {
	db    *sql.DB
	isNew bool
	path  string
}

// Open opens the SQLite file at path, creating it when missing, and applies pending migrations.
func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", dsn(path, dsnServe))
	if err != nil {
		return nil, err
	}
	// One connection serializes every call. An open Rows would otherwise block all other calls.
	db.SetMaxOpenConns(1)
	st := &Store{db: db, path: path}
	if err := st.migrate(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	return st, nil
}

// OpenReadOnly opens an existing database that no statement can change. It does not migrate.
func OpenReadOnly(path string) (*Store, error) {
	// A read-write handle would move the log into the database file when it closes.
	db, err := sql.Open("sqlite", dsn(path, dsnReadOnly))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return &Store{db: db, path: path}, nil
}

// migrate applies each schema version above user_version, one tx per version.
func (st *Store) migrate(ctx context.Context) error {
	var v int
	if err := st.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return err
	}
	st.isNew = v == 0
	if v > len(migrations) {
		return fmt.Errorf("database schema %d is newer than this program (%d)", v, len(migrations))
	}
	for i := v; i < len(migrations); i++ {
		if err := st.applyMigration(ctx, i); err != nil {
			return fmt.Errorf("migration %d: %w", i+1, err)
		}
	}
	return nil
}

func (st *Store) applyMigration(ctx context.Context, i int) error {
	tx, err := st.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, migrations[i]); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", i+1)); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) Close() error { return s.db.Close() }

// IsNew reports whether Open found user_version 0, that is, a database with no schema yet.
func (s *Store) IsNew() bool { return s.isNew }

// notFound maps a missing row to ErrNotFound.
func notFound(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// requireAffected returns ErrNotFound when the statement changed no row.
func requireAffected(res sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

type User struct {
	ID, AMUID          int64
	Subject, AccountID string
	CreatedAt          int64
}

type Session struct {
	ID, UserID, AMUID                             int64
	Subject, AccountID, Kind, DeviceName          string // Kind "web" | "device"
	CreatedAt, LastUsedAt, ExpiresAt, AMCheckedAt int64
}

type SessionCheck struct {
	ID, UserID, AMUID, AMCheckedAt int64
	Kind, AMRefreshToken           string
}

type DeviceGrant struct {
	ID, UserID                                    int64
	Challenge, DeviceName, DState, AMRefreshToken string
	Port                                          int
	AMCheckedAt, ExpiresAt                        int64
}

type Folder struct {
	ID, UserID int64
	Name       string
	CreatedAt  int64
}

type FolderSummary struct {
	Folder
	FileCount, TotalBytes, MissingCount int64
	LastBackupAt                        *int64
	LastCheckedAt, NewestFileAt         *int64
	MissingFileCount                    int64 // MissingCount without the dirs
}

type VersionInfo struct {
	ID                       int64
	Version                  int
	SHA256                   string
	Size, MtimeMs, CreatedAt int64
	RestoredFromVersionID    *int64
	DeviceName               string
}

type FileInfo struct {
	ID, FolderID int64
	Path         string
	MissingSince *int64
	Current      VersionInfo
}

type NewVersion struct {
	UserID, FolderID      int64
	Path, SHA256          string
	Size, MtimeMs         int64
	RestoredFromVersionID *int64
	DeviceName            string
	ScanID                *int64
	Now                   int64
	// RawBaseSHA256 is nil when the request had no base expectation.
	// "" means the client expects no live current version at Path.
	// Otherwise it is the 64-hex sha the client expects as the current version.
	RawBaseSHA256 *string
}

// InBin: a binned file exists at this path (when no live file existed),
// or this live file has a binned version with the same sha (when a version was inserted).
type RecordResult struct {
	FileID, VersionID int64
	Version           int
	Created, InBin    bool
}

type BlobUse struct {
	FolderID int64
	Path     string
	Version  int
	InBin    bool // the version, its file or its folder is binned
}

type TreeEntry struct {
	Name            string
	IsDir           bool
	File            *FileInfo
	DirMissingSince *int64
}

type HistoryItem struct {
	VersionID, FolderID   int64
	FolderName, Path      string
	Version               int
	Size, CreatedAt       int64
	DeviceName            string
	RestoredFromVersionID *int64
}

// TrashItem is one bin entry. Only API calls from the user create or change entries; scans never do.
type TrashItem struct {
	ID         int64
	Kind       string // "file" | "version" | "folder" | "all"
	FolderID   int64  // 0 for kind "all"
	FolderName string // "" for kind "all"
	Path       string // kinds "file" and "version"
	Version    int    // kind "version"
	Label      string
	DeletedAt  int64
	AgedMs     int64
	Size       int64 // sum of version sizes under the entry; versions with their own bin entry are not counted
	Conflict   bool  // kind "file": a live file now exists at the same path
}

type ScanEntry struct {
	Path, SHA256, Kind    string // Kind is "" or "file" for a file, "dir" for a directory
	Size, MtimeMs         int64
	RestoredFromVersionID *int64
	RawBaseSHA256         *string // nil no check; "" expects no live current; else expected current sha
}

type ScanResult struct {
	Path, Status string // files: "unchanged" | "linked" | "upload" | "conflict"; dirs: "unchanged" | "created"
	InBin        bool
	Current      *VersionInfo // set only when Status == "conflict"
}

// DirInfo is one dir row. It carries no content, so it is never binned.
type DirInfo struct {
	Path         string
	MissingSince *int64
}

// BlobRow is one row of the blobs table.
type BlobRow struct {
	UserID int64
	SHA256 string
	Size   int64
}

// autoIncrementTables lists every table with AUTOINCREMENT IDs.
var autoIncrementTables = []string{"users", "sessions", "device_grants", "trash", "folders", "files", "versions", "scans", "dirs", "import_ledger", "source_exclusions"}

// LatestSchema is the schema version that this program writes.
func LatestSchema() int { return len(migrations) }

// SchemaVersion reads the schema version of an existing database. It does not create or migrate it.
func SchemaVersion(ctx context.Context, path string) (int, error) {
	// mode=rw stops SQLite from creating a missing file.
	db, err := sql.Open("sqlite", dsn(path, dsnRead))
	if err != nil {
		return 0, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var v int
	if err := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return 0, err
	}
	return v, nil
}

// UserVersion reads the schema version through the open database.
func (s *Store) UserVersion(ctx context.Context) (int, error) {
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return 0, err
	}
	return v, nil
}

// Snapshot writes a complete, owner-only copy of the database to dest, which must not exist.
func (s *Store) Snapshot(ctx context.Context, dest string) (err error) {
	if _, err := os.Lstat(dest); err == nil {
		return errors.New("snapshot already exists")
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	tmp := dest + ".partial"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = os.Remove(tmp)
			_ = os.Remove(tmp + "-journal")
		}
	}()
	// The umask can make the mode narrower than 0600, so set it again.
	if err = f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}

	// A second handle, so that the copy does not hold up the store's one connection.
	// mode=rw stops SQLite from creating a new database if the file was removed.
	db, err := sql.Open("sqlite", dsn(s.path, dsnSnapshot))
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err = db.ExecContext(ctx, "VACUUM INTO ?", tmp); err != nil {
		return err
	}
	if err = fsutil.SyncPath(tmp); err != nil {
		return err
	}
	if err = os.Rename(tmp, dest); err != nil {
		return err
	}
	// A snapshot that is not durable must not stay under its final name.
	if err = fsutil.SyncPath(filepath.Dir(dest)); err != nil {
		_ = os.Remove(dest)
		return err
	}
	return nil
}

// QuickCheck returns an error when SQLite finds the database damaged.
func (s *Store) QuickCheck(ctx context.Context) error {
	var result string
	if err := s.db.QueryRowContext(ctx, "PRAGMA quick_check(1)").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return fmt.Errorf("database check failed: %s", result)
	}
	return nil
}

// seedSequences gives every AUTOINCREMENT table a sequence row, so that updates can reach it.
func seedSequences(ctx context.Context, tx *sql.Tx) error {
	for _, name := range autoIncrementTables {
		if _, err := tx.ExecContext(ctx, "INSERT INTO sqlite_sequence(name, seq) SELECT ?, 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)", name, name); err != nil {
			return err
		}
	}
	return nil
}

// PrepareRestored prepares a database copied back from a snapshot, before the server starts.
func (s *Store) PrepareRestored(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	if err := seedSequences(ctx, tx); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE sqlite_sequence SET seq = MAX(seq, ?) + 1000000000", now); err != nil {
		return err
	}
	// A scan that was open in the snapshot can no longer label files.
	if _, err := tx.ExecContext(ctx, "UPDATE scans SET finished_at=?, complete=0 WHERE finished_at IS NULL", now); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE trash SET aged_ms = 0"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM device_grants"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM sessions"); err != nil {
		return err
	}
	return tx.Commit()
}

// RaiseNewIDs moves the IDs of a replacement database far from earlier IDs, so that a stored
// folder link cannot reach another folder. User IDs stay, because blob directories use them.
// It is safe to call again.
func (s *Store) RaiseNewIDs(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := seedSequences(ctx, tx); err != nil {
		return err
	}
	// The seq condition makes a second call change nothing.
	if _, err := tx.ExecContext(ctx, "UPDATE sqlite_sequence SET seq = MAX(seq, ?) + 1000000000 WHERE name <> 'users' AND seq < 1000000000", time.Now().UnixMilli()); err != nil {
		return err
	}
	return tx.Commit()
}

// ListBlobsPage returns up to limit blob rows after (afterUser, afterSHA), in key order. For tools.
func (s *Store) ListBlobsPage(ctx context.Context, afterUser int64, afterSHA string, limit int) ([]BlobRow, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT user_id, sha256, size FROM blobs WHERE (user_id, sha256) > (?, ?) ORDER BY user_id, sha256 LIMIT ?", afterUser, afterSHA, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []BlobRow
	for rows.Next() {
		var b BlobRow
		if err := rows.Scan(&b.UserID, &b.SHA256, &b.Size); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// HasBlob reports whether a blob row exists. For tools.
func (s *Store) HasBlob(ctx context.Context, userID int64, sha string) (bool, error) {
	var ok bool
	err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM blobs WHERE user_id=? AND sha256=?)", userID, sha).Scan(&ok)
	return ok, err
}
