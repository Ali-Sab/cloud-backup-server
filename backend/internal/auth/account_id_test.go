package auth

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/hextest"
)

// accountIDOfRow reads the ID of the user row that owns the session.
func accountIDOfRow(e *env, sessionID int64) string {
	e.t.Helper()
	return queryValue[string](e,
		"SELECT u.account_id FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.id=?", sessionID)
}

func deviceAnswer(e *env) deviceTokenAnswer {
	e.t.Helper()
	approveRaw, verifier := deviceStart(e, testPort)
	return redeemOK(e, allow(e, approveRaw), verifier)
}

func TestDeviceTokenAnswerHasTheAccountIDOfTheRow(t *testing.T) {
	e := newEnv(t)
	a := deviceAnswer(e)
	require.Regexp(t, hextest.ID32, a.AccountID)
	require.Equal(t, accountIDOfRow(e, a.SessionID), a.AccountID)
	require.Equal(t, a.AccountID, mustSession(e, a.Token).AccountID)
}

func TestSignInAfterARenameReturnsTheSameAccountID(t *testing.T) {
	e := newEnv(t)
	before := deviceAnswer(e)
	require.Regexp(t, hextest.ID32, before.AccountID)

	e.am.setUser("alicia", 7, true)
	after := deviceAnswer(e)

	require.Equal(t, "alicia", after.Subject)
	require.Equal(t, before.AccountID, after.AccountID)
}

func TestSignInWithAnOldSubjectAndNewUIDReturnsAnotherAccountID(t *testing.T) {
	e := newEnv(t)
	before := deviceAnswer(e)
	require.Regexp(t, hextest.ID32, before.AccountID)

	e.am.setUser("alice", 8, true)
	after := deviceAnswer(e)

	require.Equal(t, before.Subject, after.Subject)
	require.Regexp(t, hextest.ID32, after.AccountID)
	require.NotEqual(t, before.AccountID, after.AccountID)
}
