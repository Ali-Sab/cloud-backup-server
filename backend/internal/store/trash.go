package store

import (
	"context"
	"database/sql"
	"errors"
	"path"
	"slices"
	"strconv"
	"time"
	"unicode/utf8"
)

// insertTrash adds a bin entry. A nil ID is stored as NULL.
func insertTrash(ctx context.Context, tx *sql.Tx, userID int64, kind string, folderID, fileID, versionID any, label string, now int64) (int64, error) {
	res, err := tx.ExecContext(ctx, `INSERT INTO trash(user_id, kind, folder_id, file_id, version_id, label, deleted_at)
		VALUES(?,?,?,?,?,?,?)`, userID, kind, folderID, fileID, versionID, label, now)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// trashFileTx bins a file and returns the new bin entry's ID.
func trashFileTx(ctx context.Context, tx *sql.Tx, userID, folderID, fileID int64, path string, now int64) (int64, error) {
	id, err := insertTrash(ctx, tx, userID, "file", folderID, fileID, nil, path, now)
	if err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE files SET trash_id=? WHERE id=?", id, fileID); err != nil {
		return 0, err
	}
	return id, nil
}

// setCurrentLive points the file at its highest live version.
func setCurrentLive(ctx context.Context, tx *sql.Tx, fileID int64) error {
	_, err := tx.ExecContext(ctx, `UPDATE files SET current_version_id=(SELECT id FROM versions WHERE file_id=? AND trash_id IS NULL
		ORDER BY version DESC LIMIT 1) WHERE id=?`, fileID, fileID)
	return err
}

func (s *Store) TrashFile(ctx context.Context, userID, folderID int64, path string, now int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if err := liveFolderTx(ctx, tx, userID, folderID); err != nil {
		return 0, err
	}
	var fileID int64
	if err := tx.QueryRowContext(ctx, "SELECT id FROM files WHERE folder_id=? AND path=? AND trash_id IS NULL", folderID, path).
		Scan(&fileID); err != nil {
		return 0, notFound(err)
	}
	id, err := trashFileTx(ctx, tx, userID, folderID, fileID, path, now)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return id, nil
}

// TrashVersion bins one version; if it is the file's last live version it bins the file and returns kind "file".
func (s *Store) TrashVersion(ctx context.Context, userID, folderID, versionID, now int64) (trashID int64, kind string, err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, "", err
	}
	defer tx.Rollback()
	if err := liveFolderTx(ctx, tx, userID, folderID); err != nil {
		return 0, "", err
	}

	var fileID, version int64
	var path string
	var cur sql.NullInt64
	if err := tx.QueryRowContext(ctx, `SELECT v.file_id, f.path, v.version, f.current_version_id FROM versions v
		JOIN files f ON f.id=v.file_id
		WHERE v.id=? AND f.folder_id=? AND v.trash_id IS NULL AND f.trash_id IS NULL`, versionID, folderID).
		Scan(&fileID, &path, &version, &cur); err != nil {
		return 0, "", notFound(err)
	}

	var live int64
	if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM versions WHERE file_id=? AND trash_id IS NULL", fileID).
		Scan(&live); err != nil {
		return 0, "", err
	}
	if live == 1 {
		id, err := trashFileTx(ctx, tx, userID, folderID, fileID, path, now)
		if err != nil {
			return 0, "", err
		}
		if err := tx.Commit(); err != nil {
			return 0, "", err
		}
		return id, "file", nil
	}

	id, err := insertTrash(ctx, tx, userID, "version", folderID, fileID, versionID,
		path+" v"+strconv.FormatInt(version, 10), now)
	if err != nil {
		return 0, "", err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE versions SET trash_id=? WHERE id=?", id, versionID); err != nil {
		return 0, "", err
	}
	if cur.Valid && cur.Int64 == versionID {
		if err := setCurrentLive(ctx, tx, fileID); err != nil {
			return 0, "", err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, "", err
	}
	return id, "version", nil
}

func (s *Store) TrashFolder(ctx context.Context, userID, folderID int64, now int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if err := liveFolderTx(ctx, tx, userID, folderID); err != nil {
		return 0, err
	}
	var name string
	if err := tx.QueryRowContext(ctx, "SELECT name FROM folders WHERE id=?", folderID).Scan(&name); err != nil {
		return 0, notFound(err)
	}
	id, err := insertTrash(ctx, tx, userID, "folder", folderID, nil, nil, name, now)
	if err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE folders SET trash_id=? WHERE id=? AND user_id=?", id, folderID, userID); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return id, nil
}

func (s *Store) TrashAllUserData(ctx context.Context, userID int64, now int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	id, err := insertTrash(ctx, tx, userID, "all", nil, nil, nil, "All folders", now)
	if err != nil {
		return 0, err
	}
	// Only live folders move, so a folder already in the bin keeps its own entry.
	if err := requireAffected(tx.ExecContext(ctx, "UPDATE folders SET trash_id=? WHERE user_id=? AND trash_id IS NULL", id, userID)); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return id, nil
} // ErrNotFound if no live folder

// trashRow is one bin entry as stored, before its details are read.
type trashRow struct {
	id, deletedAt, agedMs       int64
	kind, label                 string
	folderID, fileID, versionID sql.NullInt64
}

func queryTrashRows(ctx context.Context, tx *sql.Tx, userID int64) ([]trashRow, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, kind, folder_id, file_id, version_id, label, deleted_at, aged_ms
		FROM trash WHERE user_id=? ORDER BY deleted_at DESC, id DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []trashRow
	for rows.Next() {
		var r trashRow
		if err := rows.Scan(&r.id, &r.kind, &r.folderID, &r.fileID, &r.versionID, &r.label, &r.deletedAt, &r.agedMs); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) ListTrash(ctx context.Context, userID int64) ([]TrashItem, error) {
	// One transaction keeps the bin and its details in one snapshot. The single pooled
	// connection would deadlock if any read went through s.db while tx is open.
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	entries, err := queryTrashRows(ctx, tx, userID)
	if err != nil {
		return nil, err
	}
	out := []TrashItem{}
	for _, r := range entries {
		item := TrashItem{ID: r.id, Kind: r.kind, Label: r.label, DeletedAt: r.deletedAt, AgedMs: r.agedMs}
		switch r.kind {
		case "version":
			err = tx.QueryRowContext(ctx, `SELECT f.path, f.folder_id, d.name, v.version, v.size FROM versions v
				JOIN files f ON f.id=v.file_id JOIN folders d ON d.id=f.folder_id WHERE v.id=?`, r.versionID.Int64).
				Scan(&item.Path, &item.FolderID, &item.FolderName, &item.Version, &item.Size)
		case "file":
			err = tx.QueryRowContext(ctx, `SELECT f.path, f.folder_id, d.name FROM files f
				JOIN folders d ON d.id=f.folder_id WHERE f.id=?`, r.fileID.Int64).
				Scan(&item.Path, &item.FolderID, &item.FolderName)
			if err == nil {
				err = tx.QueryRowContext(ctx, "SELECT COALESCE(SUM(size),0) FROM versions WHERE file_id=? AND trash_id IS NULL", r.fileID.Int64).
					Scan(&item.Size)
			}
			if err == nil {
				err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM files WHERE folder_id=? AND path=? AND trash_id IS NULL AND id<>?)`,
					item.FolderID, item.Path, r.fileID.Int64).Scan(&item.Conflict)
			}
		case "folder":
			item.FolderID = r.folderID.Int64
			err = tx.QueryRowContext(ctx, "SELECT name FROM folders WHERE id=?", r.folderID.Int64).Scan(&item.FolderName)
			if err == nil {
				err = tx.QueryRowContext(ctx, `SELECT COALESCE(SUM(v.size),0) FROM versions v JOIN files f ON f.id=v.file_id
					WHERE f.folder_id=? AND f.trash_id IS NULL AND v.trash_id IS NULL`, r.folderID.Int64).Scan(&item.Size)
			}
		case "all":
			err = tx.QueryRowContext(ctx, `SELECT COALESCE(SUM(v.size),0) FROM versions v JOIN files f ON f.id=v.file_id
				WHERE f.folder_id IN (SELECT id FROM folders WHERE trash_id=?) AND f.trash_id IS NULL AND v.trash_id IS NULL`, r.id).
				Scan(&item.Size)
		}
		if err != nil {
			return nil, notFound(err)
		}
		out = append(out, item)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// RestoreTrash returns the final path for kind file (it can differ after a name conflict), else "".
func (s *Store) RestoreTrash(ctx context.Context, userID, trashID, now int64) (kind, path string, err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", "", err
	}
	defer tx.Rollback()

	var folderID, fileID, versionID sql.NullInt64
	if err := tx.QueryRowContext(ctx, "SELECT kind, folder_id, file_id, version_id FROM trash WHERE id=? AND user_id=?", trashID, userID).
		Scan(&kind, &folderID, &fileID, &versionID); err != nil {
		return "", "", notFound(err)
	}

	switch kind {
	case "version":
		var fileTrash, folderTrash sql.NullInt64
		if err := tx.QueryRowContext(ctx, `SELECT f.trash_id, d.trash_id FROM versions v
			JOIN files f ON f.id=v.file_id JOIN folders d ON d.id=f.folder_id WHERE v.id=?`, versionID.Int64).
			Scan(&fileTrash, &folderTrash); err != nil {
			return "", "", notFound(err)
		}
		if folderTrash.Valid {
			return "", "", ErrRestoreFolderFirst
		}
		if fileTrash.Valid {
			return "", "", ErrRestoreFileFirst
		}
		if _, err := tx.ExecContext(ctx, "UPDATE versions SET trash_id=NULL WHERE trash_id=?", trashID); err != nil {
			return "", "", err
		}
		if err := setCurrentLive(ctx, tx, fileID.Int64); err != nil {
			return "", "", err
		}

	case "file":
		var folderOf int64
		var curPath string
		var folderTrash sql.NullInt64
		if err := tx.QueryRowContext(ctx, `SELECT f.folder_id, f.path, d.trash_id FROM files f
			JOIN folders d ON d.id=f.folder_id WHERE f.id=?`, fileID.Int64).
			Scan(&folderOf, &curPath, &folderTrash); err != nil {
			return "", "", notFound(err)
		}
		if folderTrash.Valid {
			return "", "", ErrRestoreFolderFirst
		}
		target, err := freePath(ctx, tx, folderOf, curPath, now)
		if err != nil {
			return "", "", err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE files SET path=?, trash_id=NULL WHERE id=?", target, fileID.Int64); err != nil {
			return "", "", err
		}
		path = target

	case "folder", "all":
		if _, err := tx.ExecContext(ctx, "UPDATE folders SET trash_id=NULL WHERE trash_id=? AND user_id=?", trashID, userID); err != nil {
			return "", "", err
		}
	}

	if _, err := tx.ExecContext(ctx, "DELETE FROM trash WHERE id=?", trashID); err != nil {
		return "", "", err
	}
	if err := tx.Commit(); err != nil {
		return "", "", err
	}
	return kind, path, nil
}

// freePath returns curPath when no live file uses it. Otherwise it returns the first
// ConflictName (n = 1..99) that no live file uses.
func freePath(ctx context.Context, tx *sql.Tx, folderID int64, curPath string, now int64) (string, error) {
	taken := func(p string) (bool, error) {
		var t bool
		err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM files WHERE folder_id=? AND path=? AND trash_id IS NULL)",
			folderID, p).Scan(&t)
		return t, err
	}
	busy, err := taken(curPath)
	if err != nil || !busy {
		return curPath, err
	}
	when := time.UnixMilli(now).UTC()
	for n := 1; n <= 99; n++ {
		p := ConflictName(curPath, when, n)
		if len(p) > 1024 {
			continue
		}
		busy, err := taken(p)
		if err != nil {
			return "", err
		}
		if !busy {
			return p, nil
		}
	}
	return "", ErrNotFound
}

func (s *Store) PurgeTrash(ctx context.Context, userID, trashID int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := purgeTx(ctx, tx, userID, trashID); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) EmptyTrash(ctx context.Context, userID int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := purgeRefsTx(ctx, tx, "SELECT id, user_id FROM trash WHERE user_id=? ORDER BY id", userID); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) AgeTrash(ctx context.Context, deltaMs int64) error {
	if deltaMs <= 0 {
		return nil
	}
	_, err := s.db.ExecContext(ctx, "UPDATE trash SET aged_ms = aged_ms + ?", deltaMs)
	return err
}

// PurgeAged purges every entry at least maxAgeMs old, and returns the affected user IDs in ascending order.
func (s *Store) PurgeAged(ctx context.Context, maxAgeMs int64) ([]int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	users, err := purgeRefsTx(ctx, tx, "SELECT id, user_id FROM trash WHERE aged_ms >= ? ORDER BY id", maxAgeMs)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return users, nil
}

// ConflictName returns a restore name for path. It adds the restore time and n, and keeps
// the name within 255 bytes for the file name and 1024 bytes for the full path.
func ConflictName(p string, when time.Time, n int) string {
	dir, base := path.Split(p)
	ext := path.Ext(base)
	stem := base[:len(base)-len(ext)]
	if stem == "" || len(ext) > 64 {
		stem, ext = base, ""
	}
	suffix := " (restored " + when.UTC().Format("2006-01-02 15-04") + ")"
	if n > 1 {
		suffix += " " + strconv.Itoa(n)
	}
	for (len(stem)+len(suffix)+len(ext) > 255 || len(dir)+len(stem)+len(suffix)+len(ext) > 1024) && stem != "" {
		_, size := utf8.DecodeLastRuneInString(stem)
		stem = stem[:len(stem)-size]
	}
	return dir + stem + suffix + ext
}

// purgeTx deletes one bin entry's rows. Cascades remove the rows below it, and the entry
// is then swept with any child entries the cascade emptied.
func purgeTx(ctx context.Context, tx *sql.Tx, userID, trashID int64) error {
	if err := purgeRowsTx(ctx, tx, userID, trashID); err != nil {
		return err
	}
	return sweepTx(ctx, tx, userID)
}

// purgeRowsTx deletes the rows of one bin entry. The kind lookup also checks that the entry
// belongs to userID.
func purgeRowsTx(ctx context.Context, tx *sql.Tx, userID, trashID int64) error {
	var kind string
	if err := tx.QueryRowContext(ctx, "SELECT kind FROM trash WHERE id=? AND user_id=?", trashID, userID).Scan(&kind); err != nil {
		return notFound(err)
	}
	var query string
	switch kind {
	case "folder", "all":
		query = "DELETE FROM folders WHERE trash_id=?"
	case "file":
		query = "DELETE FROM files WHERE trash_id=?"
	case "version":
		query = "DELETE FROM versions WHERE trash_id=?"
	}
	_, err := tx.ExecContext(ctx, query, trashID)
	return err
}

// sweepTx removes the user's bin entries that hold no rows any more.
func sweepTx(ctx context.Context, tx *sql.Tx, userID int64) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM trash WHERE user_id=?
		AND NOT EXISTS (SELECT 1 FROM folders WHERE trash_id=trash.id)
		AND NOT EXISTS (SELECT 1 FROM files WHERE trash_id=trash.id)
		AND NOT EXISTS (SELECT 1 FROM versions WHERE trash_id=trash.id)`, userID)
	return err
}

type trashRef struct{ id, userID int64 }

// purgeRefsTx purges the entries that query selects, then sweeps once per user after the loop,
// so an entry emptied by a parent purge is removed at the end. It returns the users in ascending order.
func purgeRefsTx(ctx context.Context, tx *sql.Tx, query string, args ...any) ([]int64, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	var refs []trashRef
	for rows.Next() {
		var r trashRef
		if err := rows.Scan(&r.id, &r.userID); err != nil {
			rows.Close()
			return nil, err
		}
		refs = append(refs, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	for _, r := range refs {
		// A parent purge earlier in this loop may already have removed this entry's rows.
		if err := purgeRowsTx(ctx, tx, r.userID, r.id); err != nil && !errors.Is(err, ErrNotFound) {
			return nil, err
		}
	}
	users := []int64{}
	for _, r := range refs {
		if !slices.Contains(users, r.userID) {
			users = append(users, r.userID)
		}
	}
	slices.Sort(users)
	for _, u := range users {
		if err := sweepTx(ctx, tx, u); err != nil {
			return nil, err
		}
	}
	return users, nil
}
