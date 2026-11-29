package store

import (
	"context"
	"database/sql"
	"errors"
)

// UpsertUser returns the user row for amUID. A new subject replaces the stored one on that row.
func (s *Store) UpsertUser(ctx context.Context, subject string, amUID, now int64) (*User, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	u := &User{AMUID: amUID}
	err = tx.QueryRowContext(ctx, "SELECT id, subject, created_at FROM users WHERE am_uid=?", amUID).
		Scan(&u.ID, &u.Subject, &u.CreatedAt)
	switch {
	case err == nil:
		if u.Subject != subject {
			if _, err := tx.ExecContext(ctx, "UPDATE users SET subject=? WHERE id=?", subject, u.ID); err != nil {
				return nil, err
			}
			u.Subject = subject
		}
	case errors.Is(err, sql.ErrNoRows):
		res, err := tx.ExecContext(ctx, "INSERT INTO users(subject, am_uid, created_at) VALUES(?,?,?)", subject, amUID, now)
		if err != nil {
			return nil, err
		}
		if u.ID, err = res.LastInsertId(); err != nil {
			return nil, err
		}
		u.Subject = subject
		u.CreatedAt = now
	default:
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return u, nil
}

// UserSubject returns the current subject of a user row. ErrNotFound if there is no row.
func (s *Store) UserSubject(ctx context.Context, userID int64) (string, error) {
	var sub string
	err := s.db.QueryRowContext(ctx, "SELECT subject FROM users WHERE id=?", userID).Scan(&sub)
	return sub, notFound(err)
}
