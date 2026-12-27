package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// StartScan opens a scan and copies the folder's exclusion rules into it, in one transaction,
// so the scan records the rules that produced it.
func (s *Store) StartScan(ctx context.Context, folderID, now int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	patterns, err := listExclusionsTx(ctx, tx, folderID)
	if err != nil {
		return 0, err
	}
	rules, err := json.Marshal(patterns)
	if err != nil {
		return 0, err
	}
	res, err := tx.ExecContext(ctx, "INSERT INTO scans(folder_id, started_at, rules) VALUES(?,?,?)", folderID, now, string(rules))
	if err != nil {
		return 0, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return id, nil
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
	sawDirs := false
	for _, e := range entries {
		var r ScanResult
		if e.Kind == "dir" {
			r, err = applyScanDirTx(ctx, tx, folderID, scanID, e)
			sawDirs = true
		} else {
			r, err = applyScanEntry(ctx, tx, userID, folderID, scanID, deviceName, e, now, blobOK)
		}
		if err != nil {
			return nil, err
		}
		results = append(results, r)
	}
	// A files-only client never sends a dir entry, so it never labels dirs missing.
	if sawDirs {
		if _, err := tx.ExecContext(ctx, "UPDATE scans SET saw_dirs=1 WHERE id=?", scanID); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return results, nil
}

// baseConflict reports whether the client's base expectation no longer holds. base nil means no
// check. An entry whose sha already equals the current version is unchanged, not a conflict.
func baseConflict(base *string, curSHA, entrySHA string, hasCurrent bool) bool {
	if base == nil {
		return false
	}
	if hasCurrent && entrySHA == curSHA {
		return false
	}
	if !hasCurrent {
		return false
	}
	if *base == "" {
		return true
	}
	return curSHA != *base
}

// applyScanEntry decides one entry: unchanged, conflict, linked to a known blob, or upload.
func applyScanEntry(ctx context.Context, tx *sql.Tx, userID, folderID, scanID int64, deviceName string,
	e ScanEntry, now int64, blobOK func(sha string, size int64) bool) (ScanResult, error) {
	var fileID int64
	var cur sql.NullString
	var curID sql.NullInt64
	live := true
	err := tx.QueryRowContext(ctx, `SELECT f.id, f.current_version_id, v.sha256 FROM files f
		LEFT JOIN versions v ON v.id=f.current_version_id
		WHERE f.folder_id=? AND f.path=? AND f.trash_id IS NULL`, folderID, e.Path).Scan(&fileID, &curID, &cur)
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

	if baseConflict(e.RawBaseSHA256, cur.String, e.SHA256, live && cur.Valid) {
		if _, err := tx.ExecContext(ctx, "UPDATE files SET last_seen_scan_id=?, missing_since=NULL WHERE id=?", scanID, fileID); err != nil {
			return ScanResult{}, err
		}
		var vi VersionInfo
		err := tx.QueryRowContext(ctx, `SELECT v.id, v.version, v.sha256, v.size, v.mtime_ms, v.created_at,
			v.restored_from_version_id, v.device_name FROM versions v WHERE v.id=?`, curID.Int64).
			Scan(&vi.ID, &vi.Version, &vi.SHA256, &vi.Size, &vi.MtimeMs, &vi.CreatedAt,
				&vi.RestoredFromVersionID, &vi.DeviceName)
		if err != nil {
			return ScanResult{}, err
		}
		return ScanResult{Path: e.Path, Status: "conflict", Current: &vi}, nil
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

// FinishScan closes a scan that does not count as a check.
func (s *Store) FinishScan(ctx context.Context, folderID, scanID int64, complete bool, now int64) (int64, error) {
	return s.FinishScanChecked(ctx, folderID, scanID, complete, false, now)
}

// FinishScanChecked closes the scan. A complete scan labels the live files and dirs it did not see as missing, except imported files.
// scans.complete is 0 for incomplete, 1 for complete and 2 for complete with no file errors.
func (s *Store) FinishScanChecked(ctx context.Context, folderID, scanID int64, complete, clean bool, now int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()

	// The finished check and saw_dirs are read in one row.
	var finished sql.NullInt64
	var sawDirs int
	err = tx.QueryRowContext(ctx, "SELECT finished_at, saw_dirs FROM scans WHERE id=? AND folder_id=?", scanID, folderID).
		Scan(&finished, &sawDirs)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrScanClosed
	}
	if err != nil {
		return 0, err
	}
	if finished.Valid {
		return 0, ErrScanClosed
	}

	c := 0
	if complete {
		c = 1
		if clean {
			c = 2
		}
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
	// An imported file never gets one: it came from the phone, not from the computer that scans.
	res, err = tx.ExecContext(ctx, `UPDATE files SET missing_since=? WHERE folder_id=? AND trash_id IS NULL
		AND missing_since IS NULL AND (last_seen_scan_id IS NULL OR last_seen_scan_id < ?)
		AND NOT EXISTS (SELECT 1 FROM import_ledger l WHERE l.folder_id=files.folder_id
			AND l.source_path=files.path AND l.status='ok')
		AND EXISTS (SELECT 1 FROM folders WHERE id=? AND trash_id IS NULL)`, now, folderID, scanID, folderID)
	if err != nil {
		return 0, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, err
	}
	// Dirs are labelled only when the scan carried dir entries, so an old client never
	// labels them. The same live-folder guard keeps a binned folder's dirs unlabelled.
	if sawDirs != 0 {
		res, err = tx.ExecContext(ctx, `UPDATE dirs SET missing_since=? WHERE folder_id=?
			AND missing_since IS NULL AND (last_seen_scan_id IS NULL OR last_seen_scan_id < ?)
			AND EXISTS (SELECT 1 FROM folders WHERE id=? AND trash_id IS NULL)`, now, folderID, scanID, folderID)
		if err != nil {
			return 0, err
		}
		dn, err := res.RowsAffected()
		if err != nil {
			return 0, err
		}
		n += dn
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
