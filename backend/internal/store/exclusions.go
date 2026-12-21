package store

import (
	"context"
	"database/sql"
)

// queryer is the shared surface of *sql.DB and *sql.Tx for the exclusion reads.
type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// ListExclusions returns the folder's patterns in order; [] when none.
func (s *Store) ListExclusions(ctx context.Context, folderID int64) ([]string, error) {
	return listExclusions(ctx, s.db, folderID)
}

// ReplaceExclusions replaces the folder's patterns. ErrNotFound; ErrInBin.
func (s *Store) ReplaceExclusions(ctx context.Context, userID, folderID int64, patterns []string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := liveFolderTx(ctx, tx, userID, folderID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM source_exclusions WHERE folder_id=?", folderID); err != nil {
		return err
	}
	for i, pattern := range patterns {
		if _, err := tx.ExecContext(ctx, "INSERT INTO source_exclusions(folder_id, position, pattern) VALUES(?,?,?)",
			folderID, i, pattern); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ClearExclusions removes the folder's patterns. ErrNotFound; ErrInBin.
func (s *Store) ClearExclusions(ctx context.Context, userID, folderID int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := liveFolderTx(ctx, tx, userID, folderID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM source_exclusions WHERE folder_id=?", folderID); err != nil {
		return err
	}
	return tx.Commit()
}

// listExclusionsTx is the shared query for ListExclusions and StartScan.
func listExclusionsTx(ctx context.Context, tx *sql.Tx, folderID int64) ([]string, error) {
	return listExclusions(ctx, tx, folderID)
}

// listExclusions reads the patterns in order. It returns []string{}, never nil.
func listExclusions(ctx context.Context, q queryer, folderID int64) ([]string, error) {
	rows, err := q.QueryContext(ctx, "SELECT pattern FROM source_exclusions WHERE folder_id=? ORDER BY position", folderID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var pattern string
		if err := rows.Scan(&pattern); err != nil {
			return nil, err
		}
		out = append(out, pattern)
	}
	return out, rows.Err()
}
