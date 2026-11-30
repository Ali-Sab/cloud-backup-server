package store

import "context"

// day is one day in milliseconds.
const day = 86_400_000

// sessionCols is the column list that scanSession reads.
const sessionCols = "s.id, s.user_id, u.am_uid, u.subject, u.account_id, s.kind, s.device_name, s.created_at, s.last_used_at, s.expires_at, s.am_checked_at"

func scanSession(row interface{ Scan(dest ...any) error }) (Session, error) {
	var sess Session
	err := row.Scan(&sess.ID, &sess.UserID, &sess.AMUID, &sess.Subject, &sess.AccountID, &sess.Kind, &sess.DeviceName,
		&sess.CreatedAt, &sess.LastUsedAt, &sess.ExpiresAt, &sess.AMCheckedAt)
	return sess, err
}

// amCheckedAt = wall time (ms) when the AM token request was sent, not the insert time.
func (s *Store) CreateSession(ctx context.Context, userID int64, kind, deviceName, tokenHash, amRefresh string, amCheckedAt, now, expiresAt int64) (*Session, error) {
	res, err := s.db.ExecContext(ctx, `INSERT INTO sessions(user_id, token_hash, kind, device_name, am_refresh_token, am_checked_at, created_at, last_used_at, expires_at)
		VALUES(?,?,?,?,?,?,?,?,?)`,
		userID, tokenHash, kind, deviceName, amRefresh, amCheckedAt, now, now, expiresAt)
	if err != nil {
		return nil, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}
	sess := &Session{
		ID: id, UserID: userID, Kind: kind, DeviceName: deviceName,
		CreatedAt: now, LastUsedAt: now, ExpiresAt: expiresAt, AMCheckedAt: amCheckedAt,
	}
	if err := s.db.QueryRowContext(ctx, "SELECT am_uid, subject, account_id FROM users WHERE id=?", userID).
		Scan(&sess.AMUID, &sess.Subject, &sess.AccountID); err != nil {
		return nil, notFound(err)
	}
	return sess, nil
}

func (s *Store) GetSessionByTokenHash(ctx context.Context, tokenHash string, now int64) (*Session, error) {
	sess, err := scanSession(s.db.QueryRowContext(ctx, `SELECT `+sessionCols+`
		FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at > ?`,
		tokenHash, now))
	if err != nil {
		return nil, notFound(err)
	}
	return &sess, nil
} // ErrNotFound if missing or expired

func (s *Store) TouchSession(ctx context.Context, id, now, expiresAt int64) error {
	return requireAffected(s.db.ExecContext(ctx, "UPDATE sessions SET last_used_at=?, expires_at=? WHERE id=?", now, expiresAt, id))
} // ErrNotFound when 0 rows

func (s *Store) DeleteSession(ctx context.Context, userID, id int64) error {
	return requireAffected(s.db.ExecContext(ctx, "DELETE FROM sessions WHERE id=? AND user_id=?", id, userID))
} // ErrNotFound when 0 rows

func (s *Store) DeleteSessionByID(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM sessions WHERE id=?", id)
	return err
} // missing = nil

// RevokeSubject deletes all sessions AND device grants of every user row with this subject, in one tx. Returns sessions deleted.
func (s *Store) RevokeSubject(ctx context.Context, subject string) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DELETE FROM device_grants WHERE user_id IN (SELECT id FROM users WHERE subject=?)", subject); err != nil {
		return 0, err
	}
	res, err := tx.ExecContext(ctx, "DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE subject=?)", subject)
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

// RevokeWebSessions deletes kind='web' sessions of every user row with this subject. Returns rows deleted.
func (s *Store) RevokeWebSessions(ctx context.Context, subject string) (int64, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM sessions WHERE kind='web' AND user_id IN (SELECT id FROM users WHERE subject=?)", subject)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// ResetAuthChecks sets am_checked_at = 0 on every session and deletes every device grant. Called at start.
func (s *Store) ResetAuthChecks(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "UPDATE sessions SET am_checked_at=0"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM device_grants"); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) ListDeviceSessions(ctx context.Context, userID int64) ([]Session, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+sessionCols+`
		FROM sessions s JOIN users u ON u.id=s.user_id
		WHERE s.user_id=? AND s.kind='device' ORDER BY s.last_used_at DESC, s.id DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Session{}
	for rows.Next() {
		sess, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sess)
	}
	return out, rows.Err()
}

func (s *Store) ListSessionChecks(ctx context.Context, limit int) ([]SessionCheck, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT s.id, s.user_id, u.am_uid, s.am_checked_at, s.kind, s.am_refresh_token
		FROM sessions s JOIN users u ON u.id=s.user_id ORDER BY s.am_checked_at, s.id LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SessionCheck{}
	for rows.Next() {
		var c SessionCheck
		if err := rows.Scan(&c.ID, &c.UserID, &c.AMUID, &c.AMCheckedAt, &c.Kind, &c.AMRefreshToken); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
} // ORDER BY am_checked_at, id

func (s *Store) SaveSessionRefreshToken(ctx context.Context, id int64, amRefresh string) error {
	return requireAffected(s.db.ExecContext(ctx, "UPDATE sessions SET am_refresh_token=? WHERE id=?", amRefresh, id))
} // ErrNotFound when 0 rows

func (s *Store) MarkSessionChecked(ctx context.Context, id, checkedAt int64) error {
	return requireAffected(s.db.ExecContext(ctx, "UPDATE sessions SET am_checked_at=? WHERE id=?", checkedAt, id))
} // ErrNotFound when 0 rows

// DeleteExpired removes expired sessions and grants, and closes scans that were left open.
func (s *Store) DeleteExpired(ctx context.Context, now int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stmts := []struct {
		query string
		args  []any
	}{
		{"DELETE FROM sessions WHERE expires_at <= ?", []any{now}},
		{"DELETE FROM device_grants WHERE expires_at <= ?", []any{now}},
		// Finished scans are kept for 7 days.
		{"DELETE FROM scans WHERE finished_at IS NOT NULL AND finished_at < ?", []any{now - 7*day}},
		// An open scan older than a day is closed as incomplete, so it labels no file.
		{"UPDATE scans SET finished_at=?, complete=0 WHERE finished_at IS NULL AND started_at < ?", []any{now, now - day}},
	}
	for _, st := range stmts {
		if _, err := tx.ExecContext(ctx, st.query, st.args...); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// GetSessionByID returns an unexpired session. ErrNotFound if it is missing or expired.
func (s *Store) GetSessionByID(ctx context.Context, id, now int64) (*Session, error) {
	sess, err := scanSession(s.db.QueryRowContext(ctx, `SELECT `+sessionCols+`
		FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.expires_at > ?`,
		id, now))
	if err != nil {
		return nil, notFound(err)
	}
	return &sess, nil
}
