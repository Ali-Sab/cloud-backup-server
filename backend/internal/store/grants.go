package store

import "context"

// grantCols is the RETURNING list that scanGrant reads.
const grantCols = "id, user_id, challenge, device_name, port, dstate, am_refresh_token, am_checked_at, expires_at"

func scanGrant(row interface{ Scan(dest ...any) error }) (*DeviceGrant, error) {
	var g DeviceGrant
	err := row.Scan(&g.ID, &g.UserID, &g.Challenge, &g.DeviceName, &g.Port, &g.DState, &g.AMRefreshToken, &g.AMCheckedAt, &g.ExpiresAt)
	if err != nil {
		return nil, notFound(err)
	}
	return &g, nil
}

func (s *Store) CreateDeviceGrant(ctx context.Context, g DeviceGrant, approveHash string) (int64, error) {
	res, err := s.db.ExecContext(ctx, `INSERT INTO device_grants(user_id, challenge, device_name, port, dstate, am_refresh_token, am_checked_at, approve_hash, expires_at)
		VALUES(?,?,?,?,?,?,?,?,?)`,
		g.UserID, g.Challenge, g.DeviceName, g.Port, g.DState, g.AMRefreshToken, g.AMCheckedAt, approveHash, g.ExpiresAt)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// ApproveDeviceGrant sets the code hash on a pending grant that has not expired.
func (s *Store) ApproveDeviceGrant(ctx context.Context, approveHash, codeHash string, now, expiresAt int64) (*DeviceGrant, error) {
	return scanGrant(s.db.QueryRowContext(ctx, `UPDATE device_grants SET code_hash=?, expires_at=?
		WHERE approve_hash=? AND code_hash IS NULL AND expires_at > ? RETURNING `+grantCols,
		codeHash, expiresAt, approveHash, now))
}

// DenyDeviceGrant deletes a pending grant that has not expired and returns it.
func (s *Store) DenyDeviceGrant(ctx context.Context, approveHash string, now int64) (*DeviceGrant, error) {
	return scanGrant(s.db.QueryRowContext(ctx, `DELETE FROM device_grants
		WHERE approve_hash=? AND code_hash IS NULL AND expires_at > ? RETURNING `+grantCols,
		approveHash, now))
}

// TakeDeviceGrantByCode deletes an approved grant that has not expired and returns it.
func (s *Store) TakeDeviceGrantByCode(ctx context.Context, codeHash string, now int64) (*DeviceGrant, error) {
	return scanGrant(s.db.QueryRowContext(ctx, `DELETE FROM device_grants
		WHERE code_hash=? AND expires_at > ? RETURNING `+grantCols,
		codeHash, now))
}
