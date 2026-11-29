package auth

import (
	"context"
	"net/http"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

const dueAfter = 46 * time.Minute

func TestCheckOK(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.Advance(dueAfter)
	sent := e.clk.ms()
	e.am.setHook(func(amCall) { e.clk.Advance(2 * time.Second) })
	e.o.CheckDueSessions(ctx)
	e.am.setHook(nil)

	calls := e.am.refreshCalls()
	require.Len(t, calls, 1)
	require.Equal(t, "rt-1", calls[0].RefreshToken)
	require.Equal(t, sent, mustSession(e, raw).AMCheckedAt, "stamped when the request was sent")
	require.Equal(t, "rt-2", checks(e)[0].AMRefreshToken)
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)

	e.clk.Advance(dueAfter)
	e.o.CheckDueSessions(ctx)
	calls = e.am.refreshCalls()
	require.Len(t, calls, 2)
	require.Equal(t, "rt-2", calls[1].RefreshToken)
}

func TestCheckMonoStampIsFromSend(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.Advance(dueAfter)
	e.am.setHook(func(amCall) { e.clk.AdvanceMono(2 * time.Second) })
	e.o.CheckDueSessions(ctx)

	e.clk.AdvanceMono(CheckDeadline - time.Second)
	requireJSONError(t, cookieGet(e, raw), http.StatusServiceUnavailable, "auth_check_unavailable")
}

func TestCheckKeepsSessionAliveBeyondDeadline(t *testing.T) {
	e := newEnv(t)
	tok := deviceSignIn(e)
	for i := 0; i < 4; i++ {
		e.clk.Advance(dueAfter)
		e.o.CheckDueSessions(ctx)
		require.Equal(t, http.StatusOK, bearerGet(e, tok).Code, "pass %d", i)
	}
}

func TestCheckInvalidGrantEndsSession(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.Advance(dueAfter)
	e.am.answer(400, map[string]any{"error": "invalid_grant"})
	e.o.CheckDueSessions(ctx)
	require.Len(t, e.am.refreshCalls(), 1)
	require.Empty(t, checks(e))
	require.Equal(t, http.StatusUnauthorized, cookieGet(e, raw).Code)
}

func TestCheckAccountChanges(t *testing.T) {
	for _, tc := range []struct {
		name  string
		sub   string
		uid   int64
		admin bool
		kept  bool
	}{
		{"another uid", "alice", 99, true, false},
		{"no longer admin or listed", "alice", 7, false, false},
		{"not admin but listed", "friend", 7, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			raw := webSignIn(e)
			e.clk.Advance(dueAfter)
			e.am.setUser(tc.sub, tc.uid, tc.admin)
			e.o.CheckDueSessions(ctx)
			require.Len(t, e.am.refreshCalls(), 1)
			if tc.kept {
				require.Len(t, checks(e), 1)
				require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
				return
			}
			require.Empty(t, checks(e))
			require.Equal(t, http.StatusUnauthorized, cookieGet(e, raw).Code)
		})
	}
}

func TestCheckTransientFailuresKeepSession(t *testing.T) {
	answer := func(status int, body any) func(*env) {
		return func(e *env) { e.am.answer(status, body) }
	}
	for _, tc := range []struct {
		name  string
		setup func(*env)
	}{
		{"500", answer(500, map[string]any{})},
		{"500 with invalid_grant", answer(500, map[string]any{"error": "invalid_grant"})},
		{"429", answer(429, map[string]any{"error": "slow_down"})},
		{"closed server", func(e *env) { e.am.srv.Close() }},
		{"401 invalid_client", answer(401, map[string]any{"error": "invalid_client"})},
		{"401 invalid_grant", answer(401, map[string]any{"error": "invalid_grant"})},
		{"400 other error", answer(400, map[string]any{"error": "invalid_request"})},
		{"400 not JSON", answer(400, "<html>")},
		{"200 not JSON", answer(200, "<html>")},
		{"200 empty", answer(200, map[string]any{})},
		{"200 without refresh token", func(e *env) {
			e.am.answer(200, map[string]any{"access_token": e.am.access()})
		}},
		{"200 without access token", answer(200, map[string]any{"refresh_token": "rt-lonely"})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			raw := webSignIn(e)
			stamp := mustSession(e, raw).AMCheckedAt
			e.clk.Advance(dueAfter)
			tc.setup(e)
			e.o.CheckDueSessions(ctx)

			list := checks(e)
			require.Len(t, list, 1)
			require.Equal(t, "rt-1", list[0].AMRefreshToken)
			require.Equal(t, stamp, list[0].AMCheckedAt)
			require.True(t, e.o.due(list[0]))
			require.Equal(t, http.StatusOK, cookieGet(e, raw).Code, "still inside the deadline")
			for _, c := range e.am.refreshCalls() {
				require.Equal(t, "rt-1", c.RefreshToken)
			}
		})
	}
}

func TestCheckOutagePastDeadlineThenRecovery(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.am.answer(500, map[string]any{})
	e.clk.Advance(dueAfter)
	e.o.CheckDueSessions(ctx)
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)

	e.clk.Advance(15 * time.Minute)
	e.o.CheckDueSessions(ctx)
	requireJSONError(t, cookieGet(e, raw), http.StatusServiceUnavailable, "auth_check_unavailable")
	require.Len(t, checks(e), 1)

	e.am.setRespond(nil)
	e.o.CheckDueSessions(ctx)
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
	calls := e.am.refreshCalls()
	require.Len(t, calls, 3)
	require.Equal(t, "rt-1", calls[2].RefreshToken)
}

func TestCheckSessionDeletedDuringRefresh(t *testing.T) {
	for _, status := range []int{200, 400} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			e := newEnv(t)
			webSignIn(e)
			id := checks(e)[0].ID
			e.clk.Advance(dueAfter)
			if status == 400 {
				e.am.answer(400, map[string]any{"error": "invalid_grant"})
			}
			deleted := make(chan error, 1)
			e.am.setHook(func(amCall) { deleted <- e.st.DeleteSessionByID(ctx, id) })
			e.o.CheckDueSessions(ctx)
			require.NoError(t, <-deleted)
			require.Empty(t, checks(e))
		})
	}
}

func TestDue(t *testing.T) {
	for _, tc := range []struct {
		name string
		move func(c *fakeClock)
		want bool
	}{
		{"just checked", func(*fakeClock) {}, false},
		{"30 minutes", func(c *fakeClock) { c.Advance(30 * time.Minute) }, false},
		{"exactly CheckAfter", func(c *fakeClock) { c.Advance(CheckAfter) }, false},
		{"past CheckAfter", func(c *fakeClock) { c.Advance(CheckAfter + time.Millisecond) }, true},
		{"wall only", func(c *fakeClock) { c.SetWall(c.Now().Add(CheckAfter + time.Millisecond)) }, true},
		{"mono only", func(c *fakeClock) { c.AdvanceMono(CheckAfter + time.Millisecond) }, true},
		{"wall back within skew", func(c *fakeClock) { c.SetWall(c.Now().Add(-FutureSkew)) }, false},
		{"wall back past skew", func(c *fakeClock) { c.SetWall(c.Now().Add(-FutureSkew - time.Millisecond)) }, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			webSignIn(e)
			c := checks(e)[0]
			tc.move(e.clk)
			require.Equal(t, tc.want, e.o.due(c))
		})
	}
	t.Run("never seen by this process", func(t *testing.T) {
		e := newEnv(t)
		webSignIn(e)
		require.True(t, e.newOAuth().due(checks(e)[0]))
	})
}

func TestCheckSkipsSessionNotDue(t *testing.T) {
	e := newEnv(t)
	webSignIn(e)
	e.clk.Advance(30 * time.Minute)
	e.o.CheckDueSessions(ctx)
	require.Empty(t, e.am.refreshCalls())
}

func TestCheckWithCancelledContextDoesNothing(t *testing.T) {
	e := newEnv(t)
	webSignIn(e)
	e.clk.Advance(dueAfter)
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	e.o.CheckDueSessions(cctx)
	require.Empty(t, e.am.refreshCalls())
}

func TestCheckStopsBetweenSessionsOnCancel(t *testing.T) {
	e := newEnv(t)
	webSignIn(e)
	webSignIn(e)
	e.clk.Advance(dueAfter)
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	e.am.setHook(func(amCall) { cancel() })
	e.o.CheckDueSessions(cctx)
	require.Len(t, e.am.refreshCalls(), 1)

	saved := map[string]bool{}
	for _, c := range checks(e) {
		saved[c.AMRefreshToken] = true
	}
	require.True(t, saved["rt-3"], "the check in progress still saves its token: %v", saved)
}

func TestCheckTokenNeverRepeats(t *testing.T) {
	e := newEnv(t)
	webSignIn(e)
	for i := 0; i < 3; i++ {
		e.clk.Advance(dueAfter)
		e.o.CheckDueSessions(ctx)
	}
	calls := e.am.refreshCalls()
	require.Len(t, calls, 3)
	seen := map[string]bool{}
	for _, c := range calls {
		require.False(t, seen[c.RefreshToken], "token %s sent twice", c.RefreshToken)
		seen[c.RefreshToken] = true
	}
}

func TestCheckUsesClientOfSessionKind(t *testing.T) {
	e := newEnv(t)
	webSignIn(e)    // rt-1
	deviceSignIn(e) // rt-2
	e.clk.Advance(dueAfter)
	e.o.CheckDueSessions(ctx)

	got := map[string][2]string{}
	for _, c := range e.am.refreshCalls() {
		got[c.RefreshToken] = [2]string{c.ClientID, c.ClientSecret}
	}
	require.Equal(t, map[string][2]string{
		"rt-1": {"cloud-backup", "web-secret"},
		"rt-2": {"cloud-backup-device", "device-secret"},
	}, got)
}

func TestCheckCatchesMissedLogoutNotice(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	tok := deviceSignIn(e)
	e.clk.Advance(dueAfter)
	e.am.setRespond(func(c amCall) (int, any) {
		if c.ClientID == "cloud-backup" {
			return 400, map[string]any{"error": "invalid_grant"}
		}
		return e.am.ok()
	})
	e.o.CheckDueSessions(ctx)

	require.Equal(t, http.StatusUnauthorized, cookieGet(e, raw).Code)
	require.Equal(t, e.clk.ms(), mustSession(e, tok).AMCheckedAt)
	require.Equal(t, http.StatusOK, bearerGet(e, tok).Code)
	require.Len(t, checks(e), 1)
}

// PLAN-17: the rotated token is saved even when the access token is rejected.
func TestCheckVerifyErrorKeepsNewToken(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	stamp := mustSession(e, raw).AMCheckedAt
	e.clk.Advance(dueAfter)
	bad := mint(t, map[string]any{"uid": nil})
	e.am.setRespond(func(amCall) (int, any) { return 200, e.am.tokenBody(bad) })
	e.o.CheckDueSessions(ctx)

	list := checks(e)
	require.Len(t, list, 1, "the session is kept")
	require.Equal(t, "rt-2", list[0].AMRefreshToken)
	require.Equal(t, stamp, list[0].AMCheckedAt)
	require.True(t, e.o.due(list[0]))

	e.am.setRespond(nil)
	e.o.CheckDueSessions(ctx)
	calls := e.am.refreshCalls()
	require.Len(t, calls, 2)
	require.Equal(t, "rt-2", calls[1].RefreshToken)
	require.Equal(t, e.clk.ms(), mustSession(e, raw).AMCheckedAt)
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
}

// PLAN-17: a cancel during the refresh does not lose the rotated token.
func TestRunSessionChecksCancelDuringRefresh(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.Advance(dueAfter)

	started := make(chan struct{}, 1)
	release := make(chan struct{})
	var once sync.Once
	free := func() { once.Do(func() { close(release) }) }
	t.Cleanup(free) // runs before the fake AM closes
	e.am.setHook(func(amCall) {
		started <- struct{}{}
		<-release
	})

	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		e.o.RunSessionChecks(cctx)
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("RunSessionChecks made no first pass")
	}
	cancel()
	select {
	case <-done:
		t.Fatal("RunSessionChecks returned during a refresh")
	case <-time.After(100 * time.Millisecond):
	}
	free()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("RunSessionChecks did not return after the cancel")
	}

	list := checks(e)
	require.Len(t, list, 1)
	require.Equal(t, "rt-2", list[0].AMRefreshToken)
	require.Equal(t, e.clk.ms(), mustSession(e, raw).AMCheckedAt)

	e.am.setHook(nil)
	e.clk.Advance(dueAfter)
	e.o.CheckDueSessions(ctx)
	calls := e.am.refreshCalls()
	require.Len(t, calls, 2)
	require.Equal(t, "rt-2", calls[1].RefreshToken)
}

// startChecker runs RunSessionChecks. stop cancels it and requires that it returns.
func startChecker(t *testing.T, o *OAuth) (done <-chan struct{}, stop func()) {
	t.Helper()
	cctx, cancel := context.WithCancel(ctx)
	ch := make(chan struct{})
	go func() {
		defer close(ch)
		o.RunSessionChecks(cctx)
	}()
	t.Cleanup(func() { // also stops the checker when the test fails early
		cancel()
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
		}
	})
	return ch, func() {
		t.Helper()
		cancel()
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatal("RunSessionChecks did not return after the cancel")
		}
	}
}

// waitChecked waits until n refresh calls were made and the last check is saved.
func waitChecked(t *testing.T, e *env, n int, stamp int64) {
	t.Helper()
	require.Eventually(t, func() bool {
		if len(e.am.refreshCalls()) != n {
			return false
		}
		list, err := e.st.ListSessionChecks(ctx, 10)
		return err == nil && len(list) == 1 && list[0].AMCheckedAt == stamp
	}, 5*time.Second, 5*time.Millisecond, "check %d did not happen", n)
}

func TestNewSetsCheckEvery(t *testing.T) {
	require.Equal(t, CheckEvery, newEnv(t).o.checkEvery)
}

// LOGIC-2: the checker must keep running passes, not only the first one.
func TestRunSessionChecksRunsLaterPasses(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.o.checkEvery = 10 * time.Millisecond
	e.clk.Advance(dueAfter)
	first := e.clk.ms()
	_, stop := startChecker(t, e.o)
	waitChecked(t, e, 1, first)

	// The first pass is over, so only a later pass can see that the session is due again.
	for n := 2; n <= 3; n++ {
		e.clk.Advance(dueAfter)
		waitChecked(t, e, n, e.clk.ms())
	}
	stop()
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
}

func TestRunSessionChecksCancelWhileIdle(t *testing.T) {
	e := newEnv(t)
	webSignIn(e)
	e.o.checkEvery = time.Hour
	e.clk.Advance(dueAfter)
	done, stop := startChecker(t, e.o)
	waitChecked(t, e, 1, e.clk.ms())
	select {
	case <-done:
		t.Fatal("RunSessionChecks returned with no cancel")
	case <-time.After(100 * time.Millisecond):
	}
	stop()
	require.Len(t, e.am.refreshCalls(), 1)
}

func shortTimeouts(t *testing.T, refresh, save time.Duration) {
	t.Helper()
	r, s := RefreshTimeout, SaveTimeout
	RefreshTimeout, SaveTimeout = refresh, save
	t.Cleanup(func() { RefreshTimeout, SaveTimeout = r, s })
}

// PLAN-28: the save deadline starts after the reply, so a late reply is still saved.
func TestCheckLateReplyIsSaved(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.Advance(dueAfter)
	access := e.am.access() // signed now, so that only the sleep uses the refresh time
	e.am.setRespond(func(amCall) (int, any) { return 200, e.am.tokenBody(access) })
	// The sleep is longer than SaveTimeout and far shorter than RefreshTimeout.
	e.am.setHook(func(amCall) { time.Sleep(1200 * time.Millisecond) })
	shortTimeouts(t, 5*time.Second, time.Second)

	e.o.CheckDueSessions(ctx)

	require.Equal(t, "rt-2", checks(e)[0].AMRefreshToken)
	require.Equal(t, e.clk.ms(), mustSession(e, raw).AMCheckedAt)
}

func TestCheckRefreshTimeout(t *testing.T) {
	e := newEnv(t)
	webSignIn(e)
	e.clk.Advance(dueAfter)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) }) // runs before the fake AM closes
	e.am.setHook(func(amCall) { <-release })
	shortTimeouts(t, 50*time.Millisecond, time.Second)

	done := make(chan struct{})
	go func() {
		defer close(done)
		e.o.CheckDueSessions(ctx)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the AM call has no RefreshTimeout")
	}
	list := checks(e)
	require.Len(t, list, 1)
	require.Equal(t, "rt-1", list[0].AMRefreshToken)
}

// PLAN-23: one pass tries each due session once, even when all of them stay due.
func TestCheckPassDoesNotSpin(t *testing.T) {
	e := newEnv(t)
	u, err := e.st.UpsertUser(ctx, "alice", 7, e.clk.ms())
	require.NoError(t, err)
	const n = 150
	for i := 0; i < n; i++ {
		s := strconv.Itoa(i)
		_, err := e.st.CreateSession(ctx, u.ID, KindWeb, "", HashToken(s), "seed-"+s, 0, e.clk.ms(),
			e.clk.Now().Add(WebSessionTTL).UnixMilli())
		require.NoError(t, err)
	}
	e.am.answer(500, map[string]any{})

	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		e.o.CheckDueSessions(cctx)
	}()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatal("CheckDueSessions did not return")
	}
	calls := e.am.refreshCalls()
	require.Len(t, calls, n)
	seen := map[string]bool{}
	for _, c := range calls {
		seen[c.RefreshToken] = true
	}
	require.Len(t, seen, n)
}
