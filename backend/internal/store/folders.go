package store

import (
	"context"
	"database/sql"
)

func (s *Store) CreateFolder(ctx context.Context, userID int64, name string, now int64) (*Folder, error) {
	res, err := s.db.ExecContext(ctx, "INSERT INTO folders(user_id, name, created_at) VALUES(?,?,?)", userID, name, now)
	if err != nil {
		return nil, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}
	return &Folder{ID: id, UserID: userID, Name: name, CreatedAt: now}, nil
}

// scanFolder reads one folder row. A non-null trash ID means the folder is binned.
func scanFolder(row *sql.Row) (*Folder, error) {
	var f Folder
	var trashID sql.NullInt64
	if err := row.Scan(&f.ID, &f.UserID, &f.Name, &f.CreatedAt, &trashID); err != nil {
		return nil, notFound(err)
	}
	if trashID.Valid {
		return nil, ErrInBin
	}
	return &f, nil
}

func (s *Store) GetFolder(ctx context.Context, userID, folderID int64) (*Folder, error) {
	return scanFolder(s.db.QueryRowContext(ctx,
		"SELECT id, user_id, name, created_at, trash_id FROM folders WHERE id=? AND user_id=?", folderID, userID))
} // ErrNotFound; ErrInBin when binned

func (s *Store) GetFolderByID(ctx context.Context, folderID int64) (*Folder, error) {
	var f Folder
	err := s.db.QueryRowContext(ctx,
		"SELECT id, user_id, name, created_at FROM folders WHERE id=? AND trash_id IS NULL", folderID).
		Scan(&f.ID, &f.UserID, &f.Name, &f.CreatedAt)
	if err != nil {
		return nil, notFound(err)
	}
	return &f, nil
} // tools; live only, else ErrNotFound

func (s *Store) ListFolders(ctx context.Context, userID int64) ([]FolderSummary, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT d.id, d.user_id, d.name, d.created_at, COUNT(v.id),
		COALESCE(SUM(v.size),0),
		COALESCE(SUM(f.missing_since IS NOT NULL),0)
			+ (SELECT COUNT(*) FROM dirs dr WHERE dr.folder_id=d.id AND dr.missing_since IS NOT NULL),
		(SELECT MAX(v2.created_at) FROM versions v2 JOIN files f2 ON f2.id=v2.file_id
			WHERE f2.folder_id=d.id AND f2.trash_id IS NULL AND v2.trash_id IS NULL),
		(SELECT CASE WHEN s.complete=2 THEN s.finished_at END FROM scans s
			WHERE s.folder_id=d.id AND s.finished_at IS NOT NULL ORDER BY s.finished_at DESC, s.id DESC LIMIT 1),
		MAX(NULLIF(v.mtime_ms,0)),
		COALESCE(SUM(f.missing_since IS NOT NULL),0)
		FROM folders d
		LEFT JOIN files f ON f.folder_id=d.id AND f.trash_id IS NULL
		LEFT JOIN versions v ON v.id=f.current_version_id
		WHERE d.user_id=? AND d.trash_id IS NULL
		GROUP BY d.id ORDER BY d.id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []FolderSummary{}
	for rows.Next() {
		var sum FolderSummary
		if err := rows.Scan(&sum.ID, &sum.UserID, &sum.Name, &sum.CreatedAt, &sum.FileCount, &sum.TotalBytes,
			&sum.MissingCount, &sum.LastBackupAt, &sum.LastCheckedAt, &sum.NewestFileAt,
			&sum.MissingFileCount); err != nil {
			return nil, err
		}
		out = append(out, sum)
	}
	return out, rows.Err()
} // live only

func (s *Store) RenameFolder(ctx context.Context, userID, folderID int64, name string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := liveFolderTx(ctx, tx, userID, folderID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE folders SET name=? WHERE id=?", name, folderID); err != nil {
		return err
	}
	return tx.Commit()
} // ErrNotFound; ErrInBin

// liveFolderTx: nil when the folder exists for userID and is live; ErrNotFound when no row; ErrInBin when binned.
func liveFolderTx(ctx context.Context, tx *sql.Tx, userID, folderID int64) error {
	var trashID sql.NullInt64
	if err := tx.QueryRowContext(ctx, "SELECT trash_id FROM folders WHERE id=? AND user_id=?", folderID, userID).
		Scan(&trashID); err != nil {
		return notFound(err)
	}
	if trashID.Valid {
		return ErrInBin
	}
	return nil
}
