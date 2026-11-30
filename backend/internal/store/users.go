package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
)

// UpsertUser returns the user row for amUID. A new subject replaces the stored one on that row.
// The account ID is set when the row is made and never changes.
func (s *Store) UpsertUser(ctx context.Context, subject string, amUID, now int64) (*User, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	u := &User{AMUID: amUID}
	err = tx.QueryRowContext(ctx, "SELECT id, subject, account_id, created_at FROM users WHERE am_uid=?", amUID).
		Scan(&u.ID, &u.Subject, &u.AccountID, &u.CreatedAt)
	switch {
	case err == nil:
		if u.Subject != subject {
			if _, err := tx.ExecContext(ctx, "UPDATE users SET subject=? WHERE id=?", subject, u.ID); err != nil {
				return nil, err
			}
			u.Subject = subject
		}
	case errors.Is(err, sql.ErrNoRows):
		accountID, err := newAccountID()
		if err != nil {
			return nil, err
		}
		res, err := tx.ExecContext(ctx, "INSERT INTO users(subject, am_uid, created_at, account_id) VALUES(?,?,?,?)", subject, amUID, now, accountID)
		if err != nil {
			return nil, err
		}
		if u.ID, err = res.LastInsertId(); err != nil {
			return nil, err
		}
		u.Subject = subject
		u.AccountID = accountID
		u.CreatedAt = now
	default:
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return u, nil
}

// newAccountID returns 16 random bytes from crypto/rand, as 32 lowercase hex characters.
func newAccountID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// UserIdentity returns the subject and account ID of a user row. ErrNotFound if there is no row.
func (s *Store) UserIdentity(ctx context.Context, userID int64) (subject, accountID string, err error) {
	err = s.db.QueryRowContext(ctx, "SELECT subject, account_id FROM users WHERE id=?", userID).Scan(&subject, &accountID)
	return subject, accountID, notFound(err)
}
