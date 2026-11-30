package auth

import (
	"errors"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func principalOf(e *env, raw string) Principal {
	e.t.Helper()
	s := mustSession(e, raw)
	return Principal{UserID: s.UserID, SessionID: s.ID, Subject: s.Subject, AccountID: s.AccountID, Kind: s.Kind, DeviceName: s.DeviceName}
}

// liveRuns calls WithLiveSession and reports how often fn ran.
func liveRuns(e *env, p Principal, result error) (runs int, err error) {
	err = e.o.WithLiveSession(ctx, p, func() error {
		runs++
		return result
	})
	return runs, err
}

// requireUnlocked checks that revokeMu is free again.
func requireUnlocked(t *testing.T, o *OAuth) {
	t.Helper()
	require.True(t, o.revokeMu.TryLock(), "revokeMu is still held")
	o.revokeMu.Unlock()
}

func TestWithLiveSessionRunsFn(t *testing.T) {
	e := newEnv(t)
	p := principalOf(e, deviceSignIn(e))
	for _, result := range []error{nil, errors.New("from fn")} {
		runs, err := liveRuns(e, p, result)
		require.Equal(t, 1, runs)
		require.True(t, err == result, "the error of fn is returned unchanged, got %v", err)
		requireUnlocked(t, e.o)
	}
}

func TestWithLiveSessionRefusesEndedSession(t *testing.T) {
	for name, end := range map[string]func(e *env, p *Principal){
		"deleted":    func(e *env, p *Principal) { require.NoError(e.t, e.st.DeleteSessionByID(ctx, p.SessionID)) },
		"expired":    func(e *env, _ *Principal) { e.clk.Advance(DeviceSessionTTL) },
		"wrong user": func(_ *env, p *Principal) { p.UserID++ },
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			p := principalOf(e, deviceSignIn(e))
			end(e, &p)
			runs, err := liveRuns(e, p, nil)
			require.ErrorIs(t, err, ErrSessionEnded)
			require.Zero(t, runs)
			requireUnlocked(t, e.o)
		})
	}
}

func TestWithLiveSessionRefusesStaleCheck(t *testing.T) {
	for name, advance := range map[string]func(c *fakeClock){
		"both clocks":          func(c *fakeClock) { c.Advance(61 * time.Minute) },
		"monotonic clock only": func(c *fakeClock) { c.AdvanceMono(61 * time.Minute) },
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			p := principalOf(e, deviceSignIn(e))
			advance(e.clk)
			runs, err := liveRuns(e, p, nil)
			require.ErrorIs(t, err, ErrSessionStale)
			require.Zero(t, runs)
			requireUnlocked(t, e.o)
		})
	}
}

func TestWithLiveSessionAfterLogoutNotice(t *testing.T) {
	e := newEnv(t)
	web := principalOf(e, webSignIn(e))
	device := principalOf(e, deviceSignIn(e))
	require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, "alice", "logout", testKey)).Code)

	runs, err := liveRuns(e, web, nil)
	require.ErrorIs(t, err, ErrSessionEnded)
	require.Zero(t, runs)

	runs, err = liveRuns(e, device, nil)
	require.NoError(t, err)
	require.Equal(t, 1, runs)
}

func TestWithLiveSessionMakesNoticeWait(t *testing.T) {
	e := newEnv(t)
	raw := deviceSignIn(e)
	p := principalOf(e, raw)
	form := url.Values{"logout_token": {mintLogout(t, "alice", "password_changed", testKey)}}
	notice := make(chan int, 1)
	var held, early bool

	require.NoError(t, e.o.WithLiveSession(ctx, p, func() error {
		if e.o.revokeMu.TryLock() {
			e.o.revokeMu.Unlock()
		} else {
			held = true
		}
		go func() { notice <- backchannelOn(e.o, form).Code }()
		select {
		case code := <-notice:
			early = true
			notice <- code
		case <-time.After(300 * time.Millisecond):
		}
		return nil
	}))
	require.True(t, held, "revokeMu is held while fn runs")
	require.False(t, early, "the notice finished while fn ran")
	select {
	case code := <-notice:
		require.Equal(t, http.StatusOK, code)
	case <-time.After(5 * time.Second):
		require.FailNow(t, "the notice did not finish")
	}
	_, err := getSession(e, raw)
	require.Error(t, err, "the session is gone")
}
