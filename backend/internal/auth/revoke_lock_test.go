package auth

// A back-channel notice must wait while a sign-in is between its revoke check and the end of
// its create, so the notice always finds the new row.

import (
	"encoding/json"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type lockProbe struct {
	t      *testing.T
	o      *OAuth
	form   url.Values
	steps  []string
	notice chan int // status of the back-channel notice
}

// probeLock installs the hook. The notice token is made now, so the hook only sends it.
func probeLock(t *testing.T, e *env, reason string) *lockProbe {
	t.Helper()
	p := &lockProbe{
		t: t, o: e.o, notice: make(chan int, 1),
		form: url.Values{"logout_token": {mintLogout(t, "alice", reason, testKey)}},
	}
	e.o.revokeSeam = p.hook
	return p
}

// hook runs on the goroutine of the request under test, which is the test goroutine.
func (p *lockProbe) hook(step string) {
	p.steps = append(p.steps, step)
	if p.o.revokeMu.TryLock() {
		p.o.revokeMu.Unlock()
		require.FailNow(p.t, "revokeMu is not held at step "+step)
	}
	wait := 100 * time.Millisecond
	if step == "checked" {
		wait = 300 * time.Millisecond
		go func() { p.notice <- backchannelOn(p.o, p.form).Code }()
	}
	select {
	case code := <-p.notice:
		require.FailNow(p.t, "the notice finished while the sign-in was at step "+step, "status %d", code)
	case <-time.After(wait):
	}
}

// finish checks the steps and waits for the notice. Call it after the request returned.
func (p *lockProbe) finish() {
	p.t.Helper()
	require.Equal(p.t, []string{"checked", "created"}, p.steps)
	select {
	case code := <-p.notice:
		require.Equal(p.t, http.StatusOK, code)
	case <-time.After(5 * time.Second):
		require.FailNow(p.t, "the notice did not finish after the request returned")
	}
}

func TestNoticeWaitsForWebSignIn(t *testing.T) {
	for _, reason := range []string{"logout", "password_changed"} {
		t.Run(reason, func(t *testing.T) {
			e := newEnv(t)
			p := probeLock(t, e, reason)
			w := e.signIn(url.Values{})
			p.finish()

			require.Equal(t, http.StatusFound, w.Code, w.Body.String())
			c := findCookie(w, CookieSession)
			require.NotNil(t, c)
			require.Zero(t, rowCount(e, "sessions"))
			require.Equal(t, http.StatusUnauthorized, cookieGet(e, c.Value).Code)
		})
	}
}

func TestNoticeWaitsForDeviceGrantCreate(t *testing.T) {
	e := newEnv(t)
	p := probeLock(t, e, "password_changed")
	w := e.signIn(deviceQuery(testPort, testVerifier, "Laptop"))
	p.finish()

	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.NotNil(t, findCookie(w, CookieApprove))
	require.Zero(t, rowCount(e, "device_grants"))
}

func TestNoticeWaitsForDeviceRedeem(t *testing.T) {
	e := newEnv(t)
	approveRaw, verifier := deviceStart(e, testPort)
	code := allow(e, approveRaw)
	p := probeLock(t, e, "password_changed")
	w := redeem(e, code, verifier)
	p.finish()

	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var a deviceTokenAnswer
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &a))
	require.NotEmpty(t, a.Token)
	require.Equal(t, http.StatusUnauthorized, bearerGet(e, a.Token).Code)
	require.Zero(t, rowCount(e, "sessions"))
}
