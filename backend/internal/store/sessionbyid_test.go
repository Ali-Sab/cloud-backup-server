package store

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestGetSessionByID(t *testing.T) {
	st := newStore(t)
	u := user(t, st, 41)
	created, err := st.CreateSession(ctx, u.ID, "device", "Laptop", "hash-1", "rt", 900, 1_000, 5_000)
	require.NoError(t, err)
	other, err := st.CreateSession(ctx, u.ID, "web", "", "hash-2", "rt", 901, 1_001, 5_001)
	require.NoError(t, err)

	got, err := st.GetSessionByID(ctx, created.ID, 4_999)
	require.NoError(t, err)
	require.NotEmpty(t, u.AccountID)
	require.Equal(t, &Session{
		ID: created.ID, UserID: u.ID, AMUID: 41, Subject: "subject-41", AccountID: u.AccountID, Kind: "device", DeviceName: "Laptop",
		CreatedAt: 1_000, LastUsedAt: 1_000, ExpiresAt: 5_000, AMCheckedAt: 900,
	}, got)

	for name, q := range map[string]struct{ id, now int64 }{
		"unknown":          {other.ID + 1000, 2_000},
		"zero":             {0, 2_000},
		"at the expiry":    {created.ID, 5_000},
		"after the expiry": {created.ID, 6_000},
	} {
		_, err := st.GetSessionByID(ctx, q.id, q.now)
		require.ErrorIs(t, err, ErrNotFound, name)
	}

	require.NoError(t, st.DeleteSessionByID(ctx, created.ID))
	_, err = st.GetSessionByID(ctx, created.ID, 2_000)
	require.ErrorIs(t, err, ErrNotFound, "deleted")
	got, err = st.GetSessionByID(ctx, other.ID, 2_000)
	require.NoError(t, err)
	require.Equal(t, other.ID, got.ID)
}
