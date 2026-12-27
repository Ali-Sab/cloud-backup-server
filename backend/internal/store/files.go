package store

import (
	"context"
	"database/sql"
	"errors"
	"sort"
	"strings"
)

// liveCurrentSHATx returns the current version sha of a live file at path, or "" when none.
func liveCurrentSHATx(ctx context.Context, tx *sql.Tx, folderID int64, path string) (string, error) {
	var sha string
	err := tx.QueryRowContext(ctx, `SELECT v.sha256 FROM files f JOIN versions v ON v.id=f.current_version_id
		WHERE f.folder_id=? AND f.path=? AND f.trash_id IS NULL`, folderID, path).Scan(&sha)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return sha, nil
}

// CheckUploadBase returns ErrVersionConflict when the upload's base expectation no longer holds.
// Caller holds blobMu and the session gate. base "" expects no live current version; any other
// base accepts current == base or current == sha (an idempotent retry), and nothing else.
func (s *Store) CheckUploadBase(ctx context.Context, folderID int64, path, base, sha string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	cur, err := liveCurrentSHATx(ctx, tx, folderID, path)
	if err != nil {
		return err
	}
	if baseConflict(&base, cur, sha, cur != "") {
		return ErrVersionConflict
	}
	return nil
}

// fileSelect reads live files with their current version. Callers add a filter after it.
const fileSelect = `SELECT f.id, f.folder_id, f.path, f.missing_since, v.id, v.version, v.sha256, v.size,
	v.mtime_ms, v.created_at, v.restored_from_version_id, v.device_name
	FROM files f JOIN folders d ON d.id = f.folder_id JOIN versions v ON v.id = f.current_version_id
	WHERE f.folder_id = ? AND f.trash_id IS NULL AND d.trash_id IS NULL`

func scanFile(row interface{ Scan(dest ...any) error }) (FileInfo, error) {
	var fi FileInfo
	err := row.Scan(&fi.ID, &fi.FolderID, &fi.Path, &fi.MissingSince,
		&fi.Current.ID, &fi.Current.Version, &fi.Current.SHA256, &fi.Current.Size,
		&fi.Current.MtimeMs, &fi.Current.CreatedAt, &fi.Current.RestoredFromVersionID, &fi.Current.DeviceName)
	return fi, err
}

func (s *Store) RecordVersion(ctx context.Context, v NewVersion) (*RecordResult, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	res, err := recordVersionTx(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return res, nil
}

// recordVersionTx adds a version unless the current version already has the same sha.
// Any error leaves the tx to roll back, so a refused record writes nothing.
func recordVersionTx(ctx context.Context, tx *sql.Tx, v NewVersion) (*RecordResult, error) {
	// Refuse before any write when the folder is missing or in the bin.
	if err := liveFolderTx(ctx, tx, v.UserID, v.FolderID); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO blobs(user_id, sha256, size, created_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
		v.UserID, v.SHA256, v.Size, v.Now); err != nil {
		return nil, err
	}
	var blobSize int64
	if err := tx.QueryRowContext(ctx, "SELECT size FROM blobs WHERE user_id=? AND sha256=?", v.UserID, v.SHA256).
		Scan(&blobSize); err != nil {
		return nil, err
	}
	if blobSize != v.Size {
		return nil, ErrBlobSize
	}

	res := &RecordResult{}
	var fileID, nextVersion int64
	var curID sql.NullInt64
	newFile := false
	err := tx.QueryRowContext(ctx, "SELECT id, current_version_id, next_version FROM files WHERE folder_id=? AND path=? AND trash_id IS NULL",
		v.FolderID, v.Path).Scan(&fileID, &curID, &nextVersion)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM files WHERE folder_id=? AND path=? AND trash_id IS NOT NULL)",
			v.FolderID, v.Path).Scan(&res.InBin); err != nil {
			return nil, err
		}
		r, err := tx.ExecContext(ctx, "INSERT INTO files(folder_id, path, next_version) VALUES(?,?,1)", v.FolderID, v.Path)
		if err != nil {
			return nil, err
		}
		if fileID, err = r.LastInsertId(); err != nil {
			return nil, err
		}
		nextVersion = 1
		newFile = true
	case err != nil:
		return nil, err
	}

	if curID.Valid {
		var curSHA string
		var curVersion int64
		if err := tx.QueryRowContext(ctx, "SELECT sha256, version FROM versions WHERE id=?", curID.Int64).
			Scan(&curSHA, &curVersion); err != nil {
			return nil, err
		}
		if curSHA == v.SHA256 {
			if _, err := tx.ExecContext(ctx, "UPDATE files SET missing_since=NULL, last_seen_scan_id=COALESCE(?, last_seen_scan_id) WHERE id=?",
				v.ScanID, fileID); err != nil {
				return nil, err
			}
			return &RecordResult{FileID: fileID, VersionID: curID.Int64, Version: int(curVersion)}, nil
		}
	}

	// A restore link is kept only when it points at a version of this same file.
	restored := v.RestoredFromVersionID
	if restored != nil {
		var one int
		err := tx.QueryRowContext(ctx, "SELECT 1 FROM versions WHERE id=? AND file_id=?", *restored, fileID).Scan(&one)
		if errors.Is(err, sql.ErrNoRows) {
			restored = nil
		} else if err != nil {
			return nil, err
		}
	}

	if !newFile {
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM versions WHERE file_id=? AND sha256=? AND trash_id IS NOT NULL)",
			fileID, v.SHA256).Scan(&res.InBin); err != nil {
			return nil, err
		}
	}

	r, err := tx.ExecContext(ctx, `INSERT INTO versions(file_id, version, user_id, sha256, size, mtime_ms, created_at, restored_from_version_id, device_name)
		VALUES(?,?,?,?,?,?,?,?,?)`,
		fileID, nextVersion, v.UserID, v.SHA256, v.Size, v.MtimeMs, v.Now, restored, v.DeviceName)
	if err != nil {
		return nil, err
	}
	versionID, err := r.LastInsertId()
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE files SET current_version_id=?, next_version=next_version+1, missing_since=NULL,
		last_seen_scan_id=COALESCE(?, last_seen_scan_id) WHERE id=?`, versionID, v.ScanID, fileID); err != nil {
		return nil, err
	}
	return &RecordResult{FileID: fileID, VersionID: versionID, Version: int(nextVersion), Created: true, InBin: res.InBin}, nil
}

// DeleteUnreferencedBlobs removes the user's blob rows that no version uses, and returns their shas.
// Binned versions still hold their blobs. The shas are returned only after the delete is committed,
// so a caller never removes a file whose row still exists.
func (s *Store) DeleteUnreferencedBlobs(ctx context.Context, userID int64) ([]string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	rows, err := tx.QueryContext(ctx, `DELETE FROM blobs WHERE user_id=? AND NOT EXISTS
		(SELECT 1 FROM versions v WHERE v.user_id=blobs.user_id AND v.sha256=blobs.sha256) RETURNING sha256`, userID)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for rows.Next() {
		var sha string
		if err := rows.Scan(&sha); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, sha)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// ListBlobs streams every blob row; fn must not call Store methods (one connection).
func (s *Store) ListBlobs(ctx context.Context, fn func(userID int64, sha string, size int64) error) error {
	rows, err := s.db.QueryContext(ctx, "SELECT user_id, sha256, size FROM blobs ORDER BY user_id, sha256")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var uid, size int64
		var sha string
		if err := rows.Scan(&uid, &sha, &size); err != nil {
			return err
		}
		if err := fn(uid, sha, size); err != nil {
			return err
		}
	}
	return rows.Err()
}

func (s *Store) VersionsUsingBlob(ctx context.Context, userID int64, sha string) ([]BlobUse, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT f.folder_id, f.path, v.version,
		(v.trash_id IS NOT NULL OR f.trash_id IS NOT NULL OR d.trash_id IS NOT NULL)
		FROM versions v JOIN files f ON f.id=v.file_id JOIN folders d ON d.id=f.folder_id
		WHERE v.user_id=? AND v.sha256=? ORDER BY f.folder_id, f.path, v.version`, userID, sha)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []BlobUse{}
	for rows.Next() {
		var u BlobUse
		if err := rows.Scan(&u.FolderID, &u.Path, &u.Version, &u.InBin); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// All reads below see live rows only.
func (s *Store) GetFile(ctx context.Context, folderID int64, path string) (*FileInfo, error) {
	fi, err := scanFile(s.db.QueryRowContext(ctx, fileSelect+" AND f.path=?", folderID, path))
	if err != nil {
		return nil, notFound(err)
	}
	return &fi, nil
} // ErrNotFound

func (s *Store) ListVersions(ctx context.Context, fileID int64) ([]VersionInfo, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT v.id, v.version, v.sha256, v.size, v.mtime_ms, v.created_at, v.restored_from_version_id, v.device_name
		FROM versions v JOIN files f ON f.id=v.file_id JOIN folders d ON d.id=f.folder_id
		WHERE v.file_id=? AND v.trash_id IS NULL AND f.trash_id IS NULL AND d.trash_id IS NULL
		ORDER BY v.version DESC`, fileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []VersionInfo{}
	for rows.Next() {
		var vi VersionInfo
		if err := rows.Scan(&vi.ID, &vi.Version, &vi.SHA256, &vi.Size, &vi.MtimeMs, &vi.CreatedAt,
			&vi.RestoredFromVersionID, &vi.DeviceName); err != nil {
			return nil, err
		}
		out = append(out, vi)
	}
	return out, rows.Err()
} // newest first; empty when not live

func (s *Store) GetVersion(ctx context.Context, folderID, versionID int64) (*VersionInfo, string, error) {
	var vi VersionInfo
	var path string
	err := s.db.QueryRowContext(ctx, `SELECT v.id, v.version, v.sha256, v.size, v.mtime_ms, v.created_at, v.restored_from_version_id, v.device_name, f.path
		FROM versions v JOIN files f ON f.id=v.file_id JOIN folders d ON d.id=f.folder_id
		WHERE v.id=? AND f.folder_id=? AND v.trash_id IS NULL AND f.trash_id IS NULL AND d.trash_id IS NULL`,
		versionID, folderID).Scan(&vi.ID, &vi.Version, &vi.SHA256, &vi.Size, &vi.MtimeMs, &vi.CreatedAt,
		&vi.RestoredFromVersionID, &vi.DeviceName, &path)
	if err != nil {
		return nil, "", notFound(err)
	}
	return &vi, path, nil
} // returns the path; ErrNotFound

// ListDir returns the direct children of dir. A child directory is listed once, with no File.
// truncated is true when more children exist than limit.
func (s *Store) ListDir(ctx context.Context, folderID int64, dir string, limit int) ([]TreeEntry, bool, error) {
	// Dir rows come first, so a directory with no files is still listed.
	entries, truncated, err := s.listDirsAtLevel(ctx, folderID, dir, limit)
	if err != nil {
		return nil, false, err
	}
	prefix, filter, bounds := levelFilter("f.path", dir)
	q := fileSelect + filter
	args := append([]any{folderID}, bounds...)
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY f.path", args...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()

	seenDirs := map[string]bool{}
	for _, e := range entries {
		seenDirs[e.Name] = true
	}
	for rows.Next() {
		fi, err := scanFile(rows)
		if err != nil {
			return nil, false, err
		}
		rel := fi.Path[len(prefix):]
		if i := strings.IndexByte(rel, '/'); i >= 0 {
			name := rel[:i]
			if seenDirs[name] {
				continue
			}
			if len(entries) == limit {
				truncated = true
				break
			}
			seenDirs[name] = true
			entries = append(entries, TreeEntry{Name: name, IsDir: true})
			continue
		}
		if len(entries) == limit {
			truncated = true
			break
		}
		entries = append(entries, TreeEntry{Name: rel, File: &fi})
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	sort.SliceStable(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if a.IsDir != b.IsDir {
			return a.IsDir
		}
		la, lb := strings.ToLower(a.Name), strings.ToLower(b.Name)
		if la != lb {
			return la < lb
		}
		return a.Name < b.Name
	})
	return entries, truncated, nil
}

func (s *Store) ListFiles(ctx context.Context, folderID int64, after string, limit int) ([]FileInfo, error) {
	rows, err := s.db.QueryContext(ctx, fileSelect+" AND f.path > ? ORDER BY f.path LIMIT ?", folderID, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []FileInfo{}
	for rows.Next() {
		fi, err := scanFile(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, fi)
	}
	return out, rows.Err()
}

func (s *Store) SearchFiles(ctx context.Context, folderID int64, q string, limit int) ([]FileInfo, error) {
	esc := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(q)
	rows, err := s.db.QueryContext(ctx, fileSelect+` AND f.path LIKE ? ESCAPE '\' ORDER BY f.path LIMIT ?`,
		folderID, "%"+esc+"%", limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []FileInfo{}
	for rows.Next() {
		fi, err := scanFile(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, fi)
	}
	return out, rows.Err()
}

// History lists live versions, newest first. folderID 0 = all folders; beforeID 0 = no bound.
func (s *Store) History(ctx context.Context, userID, folderID, beforeID int64, limit int) ([]HistoryItem, error) {
	q := `SELECT v.id, f.folder_id, d.name, f.path, v.version, v.size, v.created_at, v.device_name, v.restored_from_version_id
		FROM versions v JOIN files f ON f.id=v.file_id JOIN folders d ON d.id=f.folder_id
		WHERE v.user_id=? AND v.trash_id IS NULL AND f.trash_id IS NULL AND d.trash_id IS NULL`
	args := []any{userID}
	if folderID > 0 {
		q += " AND f.folder_id=?"
		args = append(args, folderID)
	}
	if beforeID > 0 {
		q += " AND v.id<?"
		args = append(args, beforeID)
	}
	q += " ORDER BY v.id DESC LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []HistoryItem{}
	for rows.Next() {
		var h HistoryItem
		if err := rows.Scan(&h.VersionID, &h.FolderID, &h.FolderName, &h.Path, &h.Version, &h.Size,
			&h.CreatedAt, &h.DeviceName, &h.RestoredFromVersionID); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}
