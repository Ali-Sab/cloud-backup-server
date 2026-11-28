package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	_ "modernc.org/sqlite"
)

var (
	ErrNotFound           = errors.New("not found")
	ErrScanClosed         = errors.New("scan is finished or unknown")
	ErrBlobSize           = errors.New("blob size mismatch")
	ErrInBin              = errors.New("in bin") // the folder is in the bin (the API maps it to 410)
	ErrRestoreFolderFirst = errors.New("restore folder first")
	ErrRestoreFileFirst   = errors.New("restore file first")
)

type Store struct {
	db    *sql.DB
	isNew bool
}

// Open opens the SQLite file at path, creating it when missing, and applies pending migrations.
func Open(path string) (*Store, error) {
	dsn := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-2048)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// One connection serializes every call. An open Rows would otherwise block all other calls.
	db.SetMaxOpenConns(1)
	st := &Store{db: db}
	if err := st.migrate(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	return st, nil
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
	ID, AMUID int64
	Subject   string
	CreatedAt int64
}

type Session struct {
	ID, UserID, AMUID                             int64
	Subject, Kind, DeviceName                     string // Kind "web" | "device"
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
	Name  string
	IsDir bool
	File  *FileInfo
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
	Path, SHA256          string
	Size, MtimeMs         int64
	RestoredFromVersionID *int64
}

type ScanResult struct {
	Path, Status string // "unchanged" | "linked" | "upload"
	InBin        bool
}
