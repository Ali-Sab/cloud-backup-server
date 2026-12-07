package store

import (
	"context"
	"database/sql"
	"strings"
)

// applyScanDirTx applies one dir entry. An insert gives "created". An update raises
// last_seen_scan_id to max(COALESCE(last_seen_scan_id,0), scanID), giving "unchanged". The max
// stops an older overlapping scan from lowering the high-water mark. Only a scan at or above
// that mark clears missing_since, so an older scan cannot clear a newer scan's missing label.
func applyScanDirTx(ctx context.Context, tx *sql.Tx, folderID, scanID int64, e ScanEntry) (ScanResult, error) {
	res, err := tx.ExecContext(ctx, `UPDATE dirs
		SET last_seen_scan_id=MAX(COALESCE(last_seen_scan_id,0), ?),
			missing_since=CASE WHEN ? >= COALESCE(last_seen_scan_id,0) THEN NULL ELSE missing_since END
		WHERE folder_id=? AND path=?`, scanID, scanID, folderID, e.Path)
	if err != nil {
		return ScanResult{}, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return ScanResult{}, err
	}
	if n > 0 {
		return ScanResult{Path: e.Path, Status: "unchanged"}, nil
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO dirs(folder_id, path, last_seen_scan_id) VALUES(?,?,?)",
		folderID, e.Path, scanID); err != nil {
		return ScanResult{}, err
	}
	return ScanResult{Path: e.Path, Status: "created"}, nil
}

// ListDirs returns up to limit dir rows of folderID after path, in path order.
func (s *Store) ListDirs(ctx context.Context, folderID int64, after string, limit int) ([]DirInfo, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT path, missing_since FROM dirs WHERE folder_id=? AND path > ? ORDER BY path LIMIT ?",
		folderID, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DirInfo{}
	for rows.Next() {
		var d DirInfo
		if err := rows.Scan(&d.Path, &d.MissingSince); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// levelFilter returns the prefix for the direct children of dir and, unless dir is the
// folder root, the SQL range filter for pathCol and its args. The upper bound dir+"0" is
// the byte after "/", so "d0/x" falls outside the range for "d".
func levelFilter(pathCol, dir string) (prefix, filter string, args []any) {
	if dir == "" {
		return "", "", nil
	}
	prefix = dir + "/"
	return prefix, " AND " + pathCol + " >= ? AND " + pathCol + " < ?", []any{prefix, dir + "0"}
}

// listDirsAtLevel returns the dir rows directly under dir, plus whether more exist than limit.
func (s *Store) listDirsAtLevel(ctx context.Context, folderID int64, dir string, limit int) ([]TreeEntry, bool, error) {
	prefix, filter, bounds := levelFilter("path", dir)
	q := "SELECT path, missing_since FROM dirs WHERE folder_id=?" + filter
	args := append([]any{folderID}, bounds...)
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY path", args...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()

	entries := []TreeEntry{}
	seen := map[string]bool{}
	truncated := false
	for rows.Next() {
		var path string
		var since *int64
		if err := rows.Scan(&path, &since); err != nil {
			return nil, false, err
		}
		rel := path[len(prefix):]
		name := rel
		if i := strings.IndexByte(rel, '/'); i >= 0 {
			name = rel[:i]
			since = nil
		}
		if seen[name] {
			continue
		}
		if len(entries) == limit {
			truncated = true
			break
		}
		seen[name] = true
		entries = append(entries, TreeEntry{Name: name, IsDir: true, DirMissingSince: since})
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	return entries, truncated, nil
}
