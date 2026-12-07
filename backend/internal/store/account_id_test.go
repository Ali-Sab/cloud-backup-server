package store

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/hextest"
)

// storedAccountID reads the column directly.
func storedAccountID(t *testing.T, st *Store, userID int64) string {
	t.Helper()
	var id string
	require.NoError(t, st.db.QueryRow("SELECT account_id FROM users WHERE id=?", userID).Scan(&id))
	return id
}

func TestNewAccountIDIsRandomLowercaseHex(t *testing.T) {
	seen := map[string]bool{}
	for range 100 {
		id, err := newAccountID()
		require.NoError(t, err)
		require.Regexp(t, hextest.ID32, id)
		require.False(t, seen[id], "repeated ID")
		seen[id] = true
	}
}

func TestNewUsersGetDifferentAccountIDs(t *testing.T) {
	st := newStore(t)
	first, second := user(t, st, 1), user(t, st, 2)
	require.Regexp(t, hextest.ID32, first.AccountID)
	require.Regexp(t, hextest.ID32, second.AccountID)
	require.NotEqual(t, first.AccountID, second.AccountID)
	require.Equal(t, first.AccountID, storedAccountID(t, st, first.ID))
	require.Equal(t, second.AccountID, storedAccountID(t, st, second.ID))
}

func TestSessionsCarryTheAccountIDOfTheirUser(t *testing.T) {
	st := newStore(t)
	users := []*User{user(t, st, 1), user(t, st, 2)}
	for i, u := range users {
		require.Regexp(t, hextest.ID32, u.AccountID)
		hash := []string{"h-first", "h-second"}[i]

		created := newSession(t, st, u.ID, "device", hash)
		require.Equal(t, u.AccountID, created.AccountID, "CreateSession")
		require.Equal(t, u.Subject, created.Subject)
		require.Equal(t, u.AMUID, created.AMUID)

		byHash, err := st.GetSessionByTokenHash(ctx, hash, 2_000)
		require.NoError(t, err)
		require.Equal(t, created, byHash, "by hash: every field is in its place")

		byID, err := st.GetSessionByID(ctx, created.ID, 2_000)
		require.NoError(t, err)
		require.Equal(t, created, byID, "by ID")

		list, err := st.ListDeviceSessions(ctx, u.ID)
		require.NoError(t, err)
		require.Equal(t, []Session{*created}, list, "device list")
	}
}

func TestAccountIDStaysAfterARename(t *testing.T) {
	st := newStore(t)
	first, err := st.UpsertUser(ctx, "alice", 10, 100)
	require.NoError(t, err)
	require.Regexp(t, hextest.ID32, first.AccountID)
	sess := newSession(t, st, first.ID, "web", "h")

	for _, subject := range []string{"alice", "alicia", "alicia", "alice"} {
		again, err := st.UpsertUser(ctx, subject, 10, 200)
		require.NoError(t, err)
		require.Equal(t, first.ID, again.ID)
		require.Equal(t, first.AccountID, again.AccountID, subject)
		require.Equal(t, first.AccountID, storedAccountID(t, st, first.ID), subject)
	}

	got, err := st.GetSessionByID(ctx, sess.ID, 2_000)
	require.NoError(t, err)
	require.Equal(t, first.AccountID, got.AccountID)
}

// The SQL is the account-manager data reset command from the docs.
func TestUserAfterAMUIDResetGetsANewAccountID(t *testing.T) {
	st := newStore(t)
	old, err := st.UpsertUser(ctx, "alice", 10, 100)
	require.NoError(t, err)
	require.Regexp(t, hextest.ID32, old.AccountID)

	exec(t, st, "UPDATE users SET am_uid = -id")
	fresh, err := st.UpsertUser(ctx, "alice", 10, 200)
	require.NoError(t, err)

	require.NotEqual(t, old.ID, fresh.ID)
	require.Regexp(t, hextest.ID32, fresh.AccountID)
	require.NotEqual(t, old.AccountID, fresh.AccountID)
	require.Equal(t, old.AccountID, storedAccountID(t, st, old.ID), "the old row keeps its ID")
}

func TestReplacementDatabaseGivesANewAccountID(t *testing.T) {
	first, second := user(t, newStore(t), 1), user(t, newStore(t), 1)
	require.Equal(t, first.ID, second.ID)
	require.Regexp(t, hextest.ID32, first.AccountID)
	require.Regexp(t, hextest.ID32, second.AccountID)
	require.NotEqual(t, first.AccountID, second.AccountID)
}

// versionOneDatabase builds a database as schema 1 left it: two users and one session.
func versionOneDatabase(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "db.sqlite")
	db, err := sql.Open("sqlite", "file:"+path)
	require.NoError(t, err)
	defer db.Close()
	for _, query := range []string{
		schemaV1,
		"PRAGMA user_version = 1",
		"INSERT INTO users(id, subject, am_uid, created_at) VALUES (1,'alice',10,100), (2,'bob',11,101)",
		`INSERT INTO sessions(id, user_id, token_hash, kind, device_name, am_refresh_token, am_checked_at, created_at, last_used_at, expires_at)
			VALUES (5,2,'h-old','device','Laptop','rt',900,1000,1000,5000)`,
	} {
		_, err := db.Exec(query)
		require.NoError(t, err, query)
	}
	require.NoError(t, db.Close())
	return path
}

func TestOpenGivesAccountIDsToAVersionOneDatabase(t *testing.T) {
	path := versionOneDatabase(t)

	st := openAt(t, path)
	require.False(t, st.IsNew())
	require.Equal(t, int64(3), count(t, st, "PRAGMA user_version"))
	require.Equal(t, int64(2), rowCount(t, st, "users"))
	first, second := storedAccountID(t, st, 1), storedAccountID(t, st, 2)
	require.Regexp(t, hextest.ID32, first)
	require.Regexp(t, hextest.ID32, second)
	require.NotEqual(t, first, second)

	want := &Session{
		ID: 5, UserID: 2, AMUID: 11, Subject: "bob", AccountID: second, Kind: "device", DeviceName: "Laptop",
		CreatedAt: 1000, LastUsedAt: 1000, ExpiresAt: 5000, AMCheckedAt: 900,
	}
	got, err := st.GetSessionByTokenHash(ctx, "h-old", 2_000)
	require.NoError(t, err)
	require.Equal(t, want, got)

	_, err = st.db.Exec("UPDATE users SET account_id=? WHERE id=2", first)
	require.ErrorContains(t, err, "UNIQUE", "two rows cannot share an ID")
	require.NoError(t, st.Close())

	st = openAt(t, path)
	require.Equal(t, int64(3), count(t, st, "PRAGMA user_version"))
	require.Equal(t, first, storedAccountID(t, st, 1), "a second open keeps the IDs")
	require.Equal(t, second, storedAccountID(t, st, 2))
	existing, err := st.UpsertUser(ctx, "alice", 10, 300)
	require.NoError(t, err)
	require.Equal(t, first, existing.AccountID)
}

func TestAccountIDStaysThroughSnapshotAndRestore(t *testing.T) {
	st := newStore(t)
	u := user(t, st, 1)
	require.Regexp(t, hextest.ID32, u.AccountID)
	dest := filepath.Join(t.TempDir(), "copy.sqlite")
	require.NoError(t, st.Snapshot(ctx, dest))

	restored := openAt(t, dest)
	require.Equal(t, u.AccountID, storedAccountID(t, restored, u.ID), "in the copy")
	require.NoError(t, restored.PrepareRestored(ctx))
	require.Equal(t, u.AccountID, storedAccountID(t, restored, u.ID), "after PrepareRestored")
	require.Equal(t, u.AccountID, user(t, restored, 1).AccountID, "at the next sign-in")

	later := user(t, restored, 2)
	require.Regexp(t, hextest.ID32, later.AccountID)
	require.NotEqual(t, u.AccountID, later.AccountID)
}
