package store

import (
	"context"
	"database/sql"
	"errors"
)

type ImportFailure struct {
	FolderID            int64
	Path, SHA256, Error string
	Size, MtimeMs, Now  int64
}

// RecordImport records a version and its 'ok' ledger row in one transaction.
func (s *Store) RecordImport(ctx context.Context, v NewVersion) (*RecordResult, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	res, err := recordVersionTx(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	// Delete and insert, so that the row gets the highest id of its path.
	if _, err := tx.ExecContext(ctx, "DELETE FROM import_ledger WHERE folder_id=? AND source_path=? AND (sha256=? OR status='failed')",
		v.FolderID, v.Path, v.SHA256); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO import_ledger(folder_id, source_path, sha256, size, mtime_ms, version_id, ingested_at, status, error)
		VALUES(?,?,?,?,?,?,?,'ok','')`, v.FolderID, v.Path, v.SHA256, v.Size, v.MtimeMs, res.VersionID, v.Now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return res, nil
}

// RecordImportFailure records a 'failed' row. It never replaces an 'ok' row.
func (s *Store) RecordImportFailure(ctx context.Context, f ImportFailure) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO import_ledger(folder_id, source_path, sha256, size, mtime_ms, version_id, ingested_at, status, error)
		VALUES(?,?,?,?,?,NULL,?,'failed',?)
		ON CONFLICT(folder_id, source_path, sha256) DO UPDATE SET size=excluded.size, mtime_ms=excluded.mtime_ms,
			ingested_at=excluded.ingested_at, error=excluded.error
		WHERE import_ledger.status='failed'`, f.FolderID, f.Path, f.SHA256, f.Size, f.MtimeMs, f.Now, f.Error)
	return err
}

// LastImportedSHA returns the sha of the newest 'ok' row of the path, or "" when there is none.
func (s *Store) LastImportedSHA(ctx context.Context, folderID int64, path string) (string, error) {
	var sha string
	err := s.db.QueryRowContext(ctx, "SELECT sha256 FROM import_ledger WHERE folder_id=? AND source_path=? AND status='ok' ORDER BY id DESC LIMIT 1",
		folderID, path).Scan(&sha)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return sha, err
}
