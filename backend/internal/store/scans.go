package store

import (
	"context"
	"database/sql"
	"errors"
)

func (s *Store) StartScan(ctx context.Context, folderID, now int64) (int64, error) {
	res, err := s.db.ExecContext(ctx, "INSERT INTO scans(folder_id, started_at) VALUES(?,?)", folderID, now)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// blobOK reports whether the blob file is present with the right size; false forces "upload".
func (s *Store) ApplyScanEntries(ctx context.Context, userID, folderID, scanID int64, deviceName string, entries []ScanEntry, now int64, blobOK func(sha string, size int64) bool) ([]ScanResult, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	// Checked before the scan, because a purge also deletes the folder's scans.
	if err := liveFolderTx(ctx, tx, userID, folderID); err != nil {
		return nil, err
	}
	var finished sql.NullInt64
	err = tx.QueryRowContext(ctx, "SELECT finished_at FROM scans WHERE id=? AND folder_id=?", scanID, folderID).
		Scan(&finished)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrScanClosed
	}
	if err != nil {
		return nil, err
	}
	if finished.Valid {
		return nil, ErrScanClosed
	}

	results := make([]ScanResult, 0, len(entries))
	for _, e := range entries {
		r, err := applyScanEntry(ctx, tx, userID, folderID, scanID, deviceName, e, now, blobOK)
		if err != nil {
			return nil, err
		}
		results = append(results, r)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return results, nil
}

// applyScanEntry decides one entry: unchanged, linked to a known blob, or upload.
func applyScanEntry(ctx context.Context, tx *sql.Tx, userID, folderID, scanID int64, deviceName string,
	e ScanEntry, now int64, blobOK func(sha string, size int64) bool) (ScanResult, error) {
	var fileID int64
	var cur sql.NullString
	live := true
	err := tx.QueryRowContext(ctx, `SELECT f.id, v.sha256 FROM files f
		LEFT JOIN versions v ON v.id=f.current_version_id
		WHERE f.folder_id=? AND f.path=? AND f.trash_id IS NULL`, folderID, e.Path).Scan(&fileID, &cur)
	if errors.Is(err, sql.ErrNoRows) {
		live = false
	} else if err != nil {
		return ScanResult{}, err
	}

	if live && cur.Valid && cur.String == e.SHA256 && blobOK(e.SHA256, e.Size) {
		if _, err := tx.ExecContext(ctx, "UPDATE files SET last_seen_scan_id=?, missing_since=NULL WHERE id=?", scanID, fileID); err != nil {
			return ScanResult{}, err
		}
		return ScanResult{Path: e.Path, Status: "unchanged"}, nil
	}

	var blobSize int64
	err = tx.QueryRowContext(ctx, "SELECT size FROM blobs WHERE user_id=? AND sha256=?", userID, e.SHA256).Scan(&blobSize)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return ScanResult{}, err
	}
	if err == nil && blobSize == e.Size && blobOK(e.SHA256, e.Size) {
		res, err := recordVersionTx(ctx, tx, NewVersion{
			UserID: userID, FolderID: folderID, Path: e.Path, SHA256: e.SHA256, Size: e.Size,
			MtimeMs: e.MtimeMs, RestoredFromVersionID: e.RestoredFromVersionID,
			DeviceName: deviceName, ScanID: &scanID, Now: now,
		})
		if err != nil {
			return ScanResult{}, err
		}
		return ScanResult{Path: e.Path, Status: "linked", InBin: res.InBin}, nil
	}

	// Upload: the file is still on the PC, so a live file is marked seen and not missing.
	var inBin bool
	if live {
		if _, err := tx.ExecContext(ctx, "UPDATE files SET last_seen_scan_id=?, missing_since=NULL WHERE id=?", scanID, fileID); err != nil {
			return ScanResult{}, err
		}
		err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM versions WHERE file_id=? AND sha256=? AND trash_id IS NOT NULL)",
			fileID, e.SHA256).Scan(&inBin)
	} else {
		err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM files WHERE folder_id=? AND path=? AND trash_id IS NOT NULL)",
			folderID, e.Path).Scan(&inBin)
	}
	if err != nil {
		return ScanResult{}, err
	}
	return ScanResult{Path: e.Path, Status: "upload", InBin: inBin}, nil
}

// FinishScan closes the scan. A complete scan labels live files it did not see as missing.
func (s *Store) FinishScan(ctx context.Context, folderID, scanID int64, complete bool, now int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()

	c := 0
	if complete {
		c = 1
	}
	res, err := tx.ExecContext(ctx, "UPDATE scans SET finished_at=?, complete=? WHERE id=? AND folder_id=? AND finished_at IS NULL",
		now, c, scanID, folderID)
	if err != nil {
		return 0, err
	}
	if n, err := res.RowsAffected(); err != nil {
		return 0, err
	} else if n == 0 {
		return 0, ErrScanClosed
	}
	if !complete {
		return 0, tx.Commit()
	}
	// Files in a binned folder get no label, so a restore does not show them as missing.
	res, err = tx.ExecContext(ctx, `UPDATE files SET missing_since=? WHERE folder_id=? AND trash_id IS NULL
		AND missing_since IS NULL AND (last_seen_scan_id IS NULL OR last_seen_scan_id < ?)
		AND EXISTS (SELECT 1 FROM folders WHERE id=? AND trash_id IS NULL)`, now, folderID, scanID, folderID)
	if err != nil {
		return 0, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return n, nil
}

// ScanOpen reports whether scanID is an unfinished scan of folderID.
func (s *Store) ScanOpen(ctx context.Context, folderID, scanID int64) (bool, error) {
	var open bool
	err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM scans WHERE id=? AND folder_id=? AND finished_at IS NULL)",
		scanID, folderID).Scan(&open)
	return open, err
}
