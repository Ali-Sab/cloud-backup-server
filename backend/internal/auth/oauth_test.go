package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/hextest"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const week = 7 * 24 * time.Hour

func requirePageHeaders(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	require.Equal(t, "same-origin", w.Header().Get("Referrer-Policy"))
	require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	require.Equal(t, "nosniff", w.Header().Get("X-Content-Type-Options"))
}

func requireMessage(t *testing.T, w *httptest.ResponseRecorder, status int, msg string) {
	t.Helper()
	require.Equal(t, status, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), "<p>"+msg+"</p>")
	require.Equal(t, "text/html; charset=utf-8", w.Header().Get("Content-Type"))
	require.Equal(t, messageCSP, w.Header().Get("Content-Security-Policy"))
	requirePageHeaders(t, w)
}

func requireNoInlineAssets(t *testing.T, body string) {
	t.Helper()
	lower := strings.ToLower(body)
	// The one same-origin stylesheet tag is allowed; every other <link> is refused.
	const styleLink = `<link rel="stylesheet" href="/backup/style.css">`
	removeStyleLink := strings.ReplaceAll(lower, styleLink, "")
	for _, bad := range []string{"<link", "<script", "<style", "style="} {
		require.NotContains(t, removeStyleLink, bad)
	}
	require.Contains(t, lower, "<!doctype html>")
	require.Contains(t, lower, `<meta charset="utf-8">`)
	require.Contains(t, body, `<meta name="viewport" content="width=device-width,initial-scale=1">`)
	require.Contains(t, body, "<title>Cloud Backup</title>")
}

// splitLogin splits a cb_login value into the decoded JSON and the decoded MAC.
func splitLogin(t *testing.T, value string) (payload, mac []byte) {
	t.Helper()
	parts := strings.Split(value, ".")
	require.Len(t, parts, 2, "cb_login is payload.mac")
	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	require.NoError(t, err)
	mac, err = base64.RawURLEncoding.DecodeString(parts[1])
	require.NoError(t, err)
	return payload, mac
}

// ---- Start ----

func TestStartWeb(t *testing.T) {
	e := newEnv(t)
	w := e.start(url.Values{})
	u := location(t, w)
	require.Equal(t, "https://am.test/authorize", u.Scheme+"://"+u.Host+u.Path)
	q := u.Query()
	require.Equal(t, "cloud-backup", q.Get("client_id"))
	require.Equal(t, "code", q.Get("response_type"))
	require.Equal(t, "S256", q.Get("code_challenge_method"))
	require.Equal(t, "https://cb.test/backup/oauth/callback", q.Get("redirect_uri"))
	require.Len(t, q.Get("code_challenge"), 43)
	require.Regexp(t, hextest.ID32, q.Get("state"))
	require.NotContains(t, u.RawQuery, "web-secret")

	c := findCookie(w, CookieLogin)
	require.NotNil(t, c)
	require.Equal(t, "/backup/oauth/", c.Path)
	require.True(t, c.HttpOnly)
	require.True(t, c.Secure)
	require.Equal(t, http.SameSiteLaxMode, c.SameSite)
	require.Equal(t, 600, c.MaxAge)

	raw, mac := splitLogin(t, c.Value)
	require.Len(t, mac, 32, "HMAC-SHA256")
	var ls loginState
	require.NoError(t, json.Unmarshal(raw, &ls))
	require.Equal(t, q.Get("state"), ls.S)
	require.Equal(t, "web", ls.M)
	require.Equal(t, q.Get("code_challenge"), S256(ls.V))
	requirePageHeaders(t, w)

	second := location(t, e.start(url.Values{"mode": {"web"}})).Query()
	require.NotEqual(t, q.Get("state"), second.Get("state"))
	require.NotEqual(t, q.Get("code_challenge"), second.Get("code_challenge"))
}

func TestStartDevice(t *testing.T) {
	e := newEnv(t)
	q := location(t, e.start(deviceQuery(testPort, testVerifier, "Laptop"))).Query()
	require.Equal(t, "cloud-backup-device", q.Get("client_id"))
	require.NotEqual(t, testDState, q.Get("state"), "the AM state is our own")
	require.NotEqual(t, S256(testVerifier), q.Get("code_challenge"), "the AM challenge is our own")
}

func TestStartDeviceBoundaries(t *testing.T) {
	e := newEnv(t)
	for name, set := range map[string][2]string{
		"port 1024":      {"port", "1024"},
		"port 65535":     {"port", "65535"},
		"state 16":       {"state", strings.Repeat("a", 16)},
		"state 128":      {"state", strings.Repeat("_", 128)},
		"name 64 runes":  {"device_name", strings.Repeat("é", 64)},
		"name 1 rune":    {"device_name", "a"},
		"name trimmed":   {"device_name", "  " + strings.Repeat("a", 64) + "  "},
		"name with ctrl": {"device_name", strings.Repeat("a", 64) + "\x01"},
		"name with Cf":   {"device_name", strings.Repeat("a", 64) + "\u202e"},
	} {
		q := deviceQuery(testPort, testVerifier, "Laptop")
		q.Set(set[0], set[1])
		require.Equal(t, http.StatusFound, e.start(q).Code, name)
	}
}

func TestStartRejectsBadRequests(t *testing.T) {
	cases := map[string][2]string{
		"mode x":            {"mode", "x"},
		"port 80":           {"port", "80"},
		"port 1023":         {"port", "1023"},
		"port 65536":        {"port", "65536"},
		"port 70000":        {"port", "70000"},
		"port abc":          {"port", "abc"},
		"port empty":        {"port", ""},
		"state 15":          {"state", strings.Repeat("a", 15)},
		"state 129":         {"state", strings.Repeat("a", 129)},
		"state with !":      {"state", "abcdefghijklmno!"},
		"challenge 42":      {"challenge", strings.Repeat("c", 42)},
		"challenge 44":      {"challenge", strings.Repeat("c", 44)},
		"challenge bad":     {"challenge", strings.Repeat("c", 42) + "."},
		"name empty":        {"device_name", ""},
		"name spaces":       {"device_name", "    "},
		"name only control": {"device_name", "\x01\x02\x7f"},
		"name 65 runes":     {"device_name", strings.Repeat("é", 65)},
		"name only format":  {"device_name", "\u200b\u202e\u2066\ufeff\u00ad"},
		"name only Zl Zp":   {"device_name", "\u200b\u2028\u2029\u200b"},
	}
	e := newEnv(t)
	for name, set := range cases {
		t.Run(name, func(t *testing.T) {
			e.clk.Advance(time.Minute) // refills the limiter
			q := deviceQuery(testPort, testVerifier, "Laptop")
			q.Set(set[0], set[1])
			w := e.start(q)
			requireMessage(t, w, http.StatusBadRequest, "Invalid sign-in request.")
			require.Nil(t, findCookie(w, CookieLogin))
			require.Empty(t, w.Header().Get("Location"))
		})
	}
}

func TestStartRateLimit(t *testing.T) {
	e := newEnv(t)
	for i := 1; i <= 20; i++ {
		require.Equal(t, http.StatusFound, e.start(url.Values{}).Code, "start %d", i)
	}
	w := e.start(url.Values{})
	requireMessage(t, w, http.StatusTooManyRequests, "Too many sign-in attempts. Try again in a minute.")
	require.Nil(t, findCookie(w, CookieLogin))

	e.clk.Advance(time.Second)
	require.Equal(t, http.StatusFound, e.start(url.Values{}).Code)
	require.Equal(t, http.StatusTooManyRequests, e.start(url.Values{}).Code, "one token per second")
}

func TestDeviceTokenRateLimit(t *testing.T) {
	e := newEnv(t)
	for i := 1; i <= 20; i++ {
		requireJSONError(t, redeemBody(e, `{}`), http.StatusBadRequest, "invalid_request")
	}
	requireJSONError(t, redeemBody(e, `{}`), http.StatusTooManyRequests, "slow_down")

	e.clk.Advance(time.Second)
	requireJSONError(t, redeemBody(e, `{}`), http.StatusBadRequest, "invalid_request")
	requireJSONError(t, redeemBody(e, `{}`), http.StatusTooManyRequests, "slow_down")
}

// SEC-6: a flood on one endpoint must not block the other.
func TestStartFloodDoesNotLimitDeviceToken(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < 25; i++ {
		e.start(url.Values{})
	}
	require.Equal(t, http.StatusTooManyRequests, e.start(url.Values{}).Code)
	for i := 1; i <= 20; i++ {
		w := redeem(e, strings.Repeat("c", 43), testVerifier)
		require.Equal(t, http.StatusBadRequest, w.Code, "redeem %d: %s", i, w.Body.String())
	}
	requireJSONError(t, redeem(e, strings.Repeat("c", 43), testVerifier), http.StatusTooManyRequests, "slow_down")
}

func TestDeviceTokenFloodDoesNotLimitStart(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < 25; i++ {
		redeemBody(e, `{}`)
	}
	requireJSONError(t, redeemBody(e, `{}`), http.StatusTooManyRequests, "slow_down")
	for i := 1; i <= 20; i++ {
		require.Equal(t, http.StatusFound, e.start(url.Values{}).Code, "start %d", i)
	}
	require.Equal(t, http.StatusTooManyRequests, e.start(url.Values{}).Code)
}

func TestCookiesFollowCookieSecure(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.CookieSecure = false })
	w := e.start(url.Values{})
	require.False(t, findCookie(w, CookieLogin).Secure)

	w = e.signIn(url.Values{})
	require.False(t, findCookie(w, CookieSession).Secure)

	w = e.signIn(deviceQuery(testPort, testVerifier, "Laptop"))
	require.False(t, findCookie(w, CookieApprove).Secure)
}

// ---- Callback ----

func startedLogin(t *testing.T, e *env) (*http.Cookie, string) {
	t.Helper()
	w := e.start(url.Values{})
	state := location(t, w).Query().Get("state")
	c := findCookie(w, CookieLogin)
	require.NotNil(t, c)
	return c, state
}

func TestCallbackRejectsBeforeExchange(t *testing.T) {
	e := newEnv(t)
	login, state := startedLogin(t, e)
	enc := func(s string) *http.Cookie {
		return &http.Cookie{Name: CookieLogin, Value: base64.RawURLEncoding.EncodeToString([]byte(s))}
	}
	const expired = "Sign-in expired. Try again."
	for _, tc := range []struct {
		name    string
		query   url.Values
		cookies []*http.Cookie
		status  int
		msg     string
	}{
		{"state mismatch", url.Values{"code": {"c1"}, "state": {strings.Repeat("0", 32)}}, []*http.Cookie{login}, 400, expired},
		{"no state", url.Values{"code": {"c1"}}, []*http.Cookie{login}, 400, expired},
		{"no cookie", url.Values{"code": {"c1"}, "state": {state}}, nil, 400, expired},
		{"no code", url.Values{"state": {state}}, []*http.Cookie{login}, 400, expired},
		{"cookie not base64", url.Values{"code": {"c1"}, "state": {state}}, []*http.Cookie{{Name: CookieLogin, Value: "!!!"}}, 400, expired},
		{"cookie not JSON", url.Values{"code": {"c1"}, "state": {state}}, []*http.Cookie{enc("nope")}, 400, expired},
		{"cookie bad mode", url.Values{"code": {"c1"}, "state": {"s"}}, []*http.Cookie{enc(`{"s":"s","v":"v","m":"x"}`)}, 400, expired},
		{"cookie empty state", url.Values{"code": {"c1"}}, []*http.Cookie{enc(`{"s":"","v":"v","m":"web"}`)}, 400, expired},
		{"AM error", url.Values{"error": {"access_denied"}, "state": {state}}, []*http.Cookie{login}, 403, "Sign-in was cancelled."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := e.callback(tc.query, tc.cookies...)
			requireMessage(t, w, tc.status, tc.msg)
			requireCleared(t, w, CookieLogin, "/backup/oauth/")
			require.Nil(t, findCookie(w, CookieSession))
		})
	}
	require.Empty(t, e.am.allCalls(), "no code is exchanged")
	require.Empty(t, checks(e))
}

// SEC-3: Callback must reject every cb_login that this process did not sign, before the exchange.
func TestCallbackRejectsForgedLoginCookie(t *testing.T) {
	enc := base64.RawURLEncoding.EncodeToString
	// forge returns the payload of a real cookie with some fields changed.
	forge := func(t *testing.T, payload []byte, change func(*loginState)) []byte {
		var ls loginState
		require.NoError(t, json.Unmarshal(payload, &ls))
		change(&ls)
		b, err := json.Marshal(ls)
		require.NoError(t, err)
		return b
	}
	toDevice := func(ls *loginState) {
		ls.M, ls.P, ls.DS, ls.C, ls.N = KindDevice, testPort, testDState, S256(testVerifier), "Laptop"
	}
	for _, tc := range []struct {
		name  string
		value func(t *testing.T, e *env, payload, mac []byte) string
	}{
		{"no MAC", func(_ *testing.T, _ *env, p, _ []byte) string { return enc(p) }},
		{"empty MAC", func(_ *testing.T, _ *env, p, _ []byte) string { return enc(p) + "." }},
		{"unsigned device fields", func(t *testing.T, _ *env, p, _ []byte) string { return enc(forge(t, p, toDevice)) }},
		{"mode changed, old MAC", func(t *testing.T, _ *env, p, m []byte) string { return enc(forge(t, p, toDevice)) + "." + enc(m) }},
		{"verifier changed, old MAC", func(t *testing.T, _ *env, p, m []byte) string {
			return enc(forge(t, p, func(ls *loginState) { ls.V = strings.Repeat("a", 43) })) + "." + enc(m)
		}},
		{"one MAC bit flipped", func(_ *testing.T, _ *env, p, m []byte) string {
			bad := append([]byte(nil), m...)
			bad[0] ^= 1
			return enc(p) + "." + enc(bad)
		}},
		{"MAC cut short", func(_ *testing.T, _ *env, p, m []byte) string { return enc(p) + "." + enc(m[:16]) }},
		{"MAC not base64", func(_ *testing.T, _ *env, p, _ []byte) string { return enc(p) + ".!!!" }},
		{"extra part", func(_ *testing.T, _ *env, p, m []byte) string { return enc(p) + "." + enc(m) + "." + enc(m) }},
		{"MAC of another cookie", func(t *testing.T, e *env, p, _ []byte) string {
			other, _ := startedLogin(t, e)
			_, otherMAC := splitLogin(t, other.Value)
			return enc(p) + "." + enc(otherMAC)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			login, state := startedLogin(t, e)
			payload, mac := splitLogin(t, login.Value)
			bad := &http.Cookie{Name: CookieLogin, Value: tc.value(t, e, payload, mac)}
			w := e.callback(url.Values{"code": {"c1"}, "state": {state}}, bad)
			requireMessage(t, w, http.StatusBadRequest, "Sign-in expired. Try again.")
			requireCleared(t, w, CookieLogin, "/backup/oauth/")
			require.Nil(t, findCookie(w, CookieSession))
			require.Nil(t, findCookie(w, CookieApprove))
			require.Empty(t, e.am.allCalls(), "no code is exchanged")
			require.Zero(t, rowCount(e, "sessions"))
			require.Zero(t, rowCount(e, "device_grants"))

			// The untouched cookie is good, so the change alone caused the rejection.
			require.Equal(t, http.StatusFound, e.callback(url.Values{"code": {"c1"}, "state": {state}}, login).Code)
		})
	}
}

// The key is random for each process, so a restart cancels pending sign-ins.
func TestCallbackRejectsLoginCookieOfAnotherProcess(t *testing.T) {
	e := newEnv(t)
	login, state := startedLogin(t, e)
	e.o = e.newOAuth()
	w := e.callback(url.Values{"code": {"c1"}, "state": {state}}, login)
	requireMessage(t, w, http.StatusBadRequest, "Sign-in expired. Try again.")
	require.Empty(t, e.am.allCalls())
	require.Zero(t, rowCount(e, "sessions"))
}

func TestCallbackWebSignIn(t *testing.T) {
	e := newEnv(t)
	t0 := e.clk.Now()
	e.am.setHook(func(amCall) { e.clk.SetWall(t0.Add(2 * time.Second)) })

	start := e.start(url.Values{})
	authQ := location(t, start).Query()
	w := e.callback(url.Values{"code": {"c1"}, "state": {authQ.Get("state")}}, findCookie(start, CookieLogin))

	require.Equal(t, "/backup/", location(t, w).String())
	requirePageHeaders(t, w)
	requireCleared(t, w, CookieLogin, "/backup/oauth/")
	c := findCookie(w, CookieSession)
	require.NotNil(t, c)
	require.Len(t, c.Value, 43)
	require.Equal(t, "/backup/", c.Path)
	require.Equal(t, 604800, c.MaxAge)
	require.True(t, c.HttpOnly)
	require.True(t, c.Secure)
	require.Equal(t, http.SameSiteLaxMode, c.SameSite)

	s := mustSession(e, c.Value)
	require.Equal(t, t0.UnixMilli(), s.AMCheckedAt, "stamped when the exchange was sent")
	require.Equal(t, t0.Add(2*time.Second).UnixMilli(), s.CreatedAt)
	require.Equal(t, s.CreatedAt+week.Milliseconds(), s.ExpiresAt)
	require.Equal(t, KindWeb, s.Kind)
	require.Equal(t, "alice", s.Subject)
	require.Equal(t, int64(7), s.AMUID)
	require.Empty(t, s.DeviceName)

	calls := e.am.allCalls()
	require.Len(t, calls, 1)
	require.Equal(t, "authorization_code", calls[0].GrantType)
	require.Equal(t, "c1", calls[0].Code)
	require.Equal(t, "cloud-backup", calls[0].ClientID)
	require.Equal(t, "web-secret", calls[0].ClientSecret)
	require.Equal(t, "https://cb.test/backup/oauth/callback", calls[0].RedirectURI)
	require.Equal(t, authQ.Get("code_challenge"), S256(calls[0].Verifier))

	list := checks(e)
	require.Len(t, list, 1)
	require.Equal(t, "rt-1", list[0].AMRefreshToken)

	require.Equal(t, http.StatusOK, cookieGet(e, c.Value).Code, "fresh at once")
}

// The monotonic stamp also dates from the moment the exchange was sent.
func TestCallbackMonoStampIsFromExchangeSend(t *testing.T) {
	e := newEnv(t)
	e.am.setHook(func(amCall) { e.clk.AdvanceMono(2 * time.Second) })
	raw := webSignIn(e)

	e.clk.AdvanceMono(CheckDeadline - time.Second)
	requireJSONError(t, cookieGet(e, raw), http.StatusServiceUnavailable, "auth_check_unavailable")
}

func TestCallbackDeviceUsesDeviceClient(t *testing.T) {
	e := newEnv(t)
	deviceStart(e, testPort)
	calls := e.am.allCalls()
	require.Len(t, calls, 1)
	require.Equal(t, "cloud-backup-device", calls[0].ClientID)
	require.Equal(t, "device-secret", calls[0].ClientSecret)
	require.Equal(t, "https://cb.test/backup/oauth/callback", calls[0].RedirectURI)
	require.Empty(t, checks(e), "no session before the code is redeemed")
}

func TestCallbackAllowList(t *testing.T) {
	t.Run("other user is refused", func(t *testing.T) {
		for _, query := range []url.Values{{}, deviceQuery(testPort, testVerifier, "Laptop")} {
			e := newEnv(t)
			e.am.setUser("bob", 9, false)
			w := e.signIn(query)
			requireMessage(t, w, http.StatusForbidden, "This account cannot use Cloud Backup.")
			require.Nil(t, findCookie(w, CookieSession))
			require.Nil(t, findCookie(w, CookieApprove))
			require.Empty(t, checks(e))
			u, err := e.st.UpsertUser(ctx, "bob", 9, e.clk.ms())
			require.NoError(t, err)
			devices, err := e.st.ListDeviceSessions(ctx, u.ID)
			require.NoError(t, err)
			require.Empty(t, devices)
		}
	})
	t.Run("listed user", func(t *testing.T) {
		e := newEnv(t)
		e.am.setUser("friend", 8, false)
		raw := webSignIn(e)
		require.Equal(t, "friend", mustSession(e, raw).Subject)
		require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
	})
	t.Run("admin with empty list", func(t *testing.T) {
		e := newEnv(t, func(c *Config) { c.AllowedUsers = nil })
		webSignIn(e)
		require.Len(t, checks(e), 1)
	})
}

func TestCallbackExchangeFailures(t *testing.T) {
	const failed = "Sign-in failed."
	for _, tc := range []struct {
		name       string
		setup      func(t *testing.T, e *env)
		status     int
		msg        string
		retryAfter string
	}{
		{"AM 429", func(_ *testing.T, e *env) { e.am.answer(429, map[string]any{"error": "slow_down"}) },
			503, "account-manager is limiting sign-ins. Try again in 15 minutes.", "900"},
		{"AM 500", func(_ *testing.T, e *env) { e.am.answer(500, map[string]any{}) }, 502, failed, ""},
		{"AM 400", func(_ *testing.T, e *env) { e.am.answer(400, map[string]any{"error": "invalid_grant"}) }, 502, failed, ""},
		{"AM closed", func(_ *testing.T, e *env) { e.am.srv.Close() }, 502, failed, ""},
		{"not JSON", func(_ *testing.T, e *env) { e.am.answer(200, "<html>") }, 502, failed, ""},
		{"no refresh token", func(t *testing.T, e *env) {
			e.am.answer(200, map[string]any{"access_token": mint(t, nil)})
		}, 502, failed, ""},
		{"no access token", func(_ *testing.T, e *env) {
			e.am.answer(200, map[string]any{"refresh_token": "rt-x"})
		}, 502, failed, ""},
		{"wrong audience", func(t *testing.T, e *env) {
			e.am.answer(200, map[string]any{"access_token": mint(t, map[string]any{"aud": "pi-health"}), "refresh_token": "rt-x"})
		}, 502, failed, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, query := range []url.Values{{}, deviceQuery(testPort, testVerifier, "Laptop")} {
				e := newEnv(t)
				tc.setup(t, e)
				w := e.signIn(query)
				requireMessage(t, w, tc.status, tc.msg)
				require.Equal(t, tc.retryAfter, w.Header().Get("Retry-After"))
				require.Nil(t, findCookie(w, CookieSession))
				require.Nil(t, findCookie(w, CookieApprove))
				require.Empty(t, checks(e))
			}
		})
	}
}

// ---- Pages ----

func TestApprovalPage(t *testing.T) {
	e := newEnv(t)
	w := e.signIn(deviceQuery(testPort, testVerifier, "<b>"))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Equal(t, "text/html; charset=utf-8", w.Header().Get("Content-Type"))
	csp := w.Header().Get("Content-Security-Policy")
	require.Equal(t, approveCSP(testPort), csp)
	require.Contains(t, csp, "form-action 'self' http://127.0.0.1:51234")
	requirePageHeaders(t, w)
	requireCleared(t, w, CookieLogin, "/backup/oauth/")

	c := findCookie(w, CookieApprove)
	require.NotNil(t, c)
	require.Equal(t, "/backup/oauth/", c.Path)
	require.Equal(t, 600, c.MaxAge)
	require.True(t, c.HttpOnly)
	require.True(t, c.Secure)
	require.Equal(t, http.SameSiteLaxMode, c.SameSite)
	require.Nil(t, findCookie(w, CookieSession))

	body := w.Body.String()
	require.NotContains(t, body, "<b>")
	require.Contains(t, body, "back up and restore files")
	require.Contains(t, body, "alice")
	require.Equal(t, formGrant(c.Value), pageGrant(t, body))
	require.NotContains(t, body, HashToken(c.Value), "the stored approval hash stays private")
	require.Contains(t, body, `<form method="post" action="/backup/oauth/device-approve">`)
	require.Contains(t, body, `<button type="submit" name="decision" value="allow">Allow</button>`)
	require.Contains(t, body, `<button type="submit" name="decision" value="deny">Deny</button>`)
	require.NotContains(t, body, c.Value, "the approval token stays in the cookie")
	require.NotContains(t, body, "rt-1")
	requireNoInlineAssets(t, body)
}

// pageGrant returns the value of the hidden "grant" input inside the approval form.
func pageGrant(t *testing.T, body string) string {
	t.Helper()
	form := regexp.MustCompile(`(?s)<form[^>]*>(.*?)</form>`).FindStringSubmatch(body)
	require.NotNil(t, form, body)
	var found []string
	for _, in := range regexp.MustCompile(`<input\b[^>]*>`).FindAllString(form[1], -1) {
		if strings.Contains(in, `name="grant"`) {
			require.Contains(t, in, `type="hidden"`)
			v := regexp.MustCompile(`\svalue="([^"]*)"`).FindStringSubmatch(in)
			require.NotNil(t, v, in)
			found = append(found, v[1])
		}
	}
	require.Len(t, found, 1, "one hidden grant input in the form")
	return found[0]
}

// SEC-4: the name has its own line, and <bdi> keeps its text direction away from the question.
func TestApprovalPageIsolatesDeviceName(t *testing.T) {
	e := newEnv(t)
	w := e.signIn(deviceQuery(testPort, testVerifier, "<i>\u202eLap\u2028top\u200b"))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	body := w.Body.String()
	const edge = `(?:<p>|</p>|<div>|</div>|<br\s*/?>)`
	require.Regexp(t, edge+`\s*<bdi>&lt;i&gt;Laptop</bdi>\s*`+edge, body)
	require.Equal(t, 1, strings.Count(body, "Laptop"), "the name appears only inside <bdi>")
	for _, bad := range []string{"\u202e", "\u2028", "\u200b", "<i>"} {
		require.NotContains(t, body, bad)
	}
}

func TestCleanDeviceNameDropsFormatAndSeparatorRunes(t *testing.T) {
	for _, bad := range []rune{
		'\u00ad', '\u061c', '\u200b', '\u200d', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\ufeff',
		0xE0041, // tag character
		'\u2028', '\u2029',
	} {
		got, ok := cleanDeviceName("Lap" + string(bad) + "top")
		require.True(t, ok, "%U", bad)
		require.Equal(t, "Laptop", got, "%U", bad)
	}
	// Ordinary letters, marks, symbols and spaces stay.
	for _, good := range []string{"Zo\u00eb's PC", "e\u0301", "\u30ce\u30fc\u30c8", "\u05de\u05d7\u05e9\u05d1", "PC \U0001f4bb"} {
		got, ok := cleanDeviceName(good)
		require.True(t, ok, good)
		require.Equal(t, good, got)
	}
	_, ok := cleanDeviceName(strings.Repeat("a", 64) + strings.Repeat("\u200b", 10))
	require.True(t, ok, "dropped runes do not count")
}

func TestApproveCSP(t *testing.T) {
	require.Equal(t, "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' http://127.0.0.1:1024",
		approveCSP(1024))
}

func TestMessagePage(t *testing.T) {
	e := newEnv(t)
	w := e.start(url.Values{"mode": {"x"}})
	requireMessage(t, w, http.StatusBadRequest, "Invalid sign-in request.")
	require.Contains(t, w.Header().Get("Content-Security-Policy"), "form-action 'none'")
	requireNoInlineAssets(t, w.Body.String())
}

// ---- Device flow ----

func requireLoopback(t *testing.T, w *httptest.ResponseRecorder, port int) url.Values {
	t.Helper()
	u := location(t, w)
	require.Equal(t, "http", u.Scheme)
	require.Equal(t, "127.0.0.1:"+strconv.Itoa(port), u.Host)
	require.Equal(t, "/callback", u.Path)
	require.Nil(t, u.User)
	requirePageHeaders(t, w)
	requireCleared(t, w, CookieApprove, "/backup/oauth/")
	return u.Query()
}

func TestDeviceFlow(t *testing.T) {
	e := newEnv(t)
	page := e.signIn(deviceQuery(testPort, testVerifier, "Laptop"))
	require.Equal(t, http.StatusOK, page.Code, page.Body.String())
	approveRaw, verifier := findCookie(page, CookieApprove).Value, testVerifier

	// Post what the page holds, as a browser does.
	form := url.Values{"decision": {"allow"}, "grant": {pageGrant(t, page.Body.String())}}
	q := requireLoopback(t, approveForm(e.o, approveRaw, form, testOrigin), testPort)
	code := q.Get("code")
	require.Len(t, code, 43)
	require.Equal(t, url.Values{"code": {code}, "state": {testDState}}, q)
	require.NotEqual(t, approveRaw, code)

	w := redeem(e, code, verifier)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	require.Contains(t, w.Header().Get("Content-Type"), "application/json")
	var fields map[string]any
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &fields))
	require.Len(t, fields, 5)
	var a deviceTokenAnswer
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &a))
	require.Len(t, a.Token, 43)
	require.Equal(t, "alice", a.Subject)
	require.Equal(t, "Laptop", a.DeviceName)

	s := mustSession(e, a.Token)
	require.Equal(t, a.SessionID, s.ID)
	require.Equal(t, KindDevice, s.Kind)
	require.Equal(t, "Laptop", s.DeviceName)
	require.Equal(t, e.clk.Now().Add(180*24*time.Hour).UnixMilli(), s.ExpiresAt)

	require.Equal(t, http.StatusOK, bearerGet(e, a.Token).Code, "fresh at once")
	requireJSONError(t, redeem(e, code, verifier), http.StatusBadRequest, "invalid_grant")
	require.Len(t, checks(e), 1)
}

func TestDeviceNameIsCleaned(t *testing.T) {
	e := newEnv(t)
	w := e.signIn(deviceQuery(testPort, testVerifier, "  \u200bLap\x00\u202eto\u2028\u2029p\ufeff\n "))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	code := allow(e, findCookie(w, CookieApprove).Value)
	require.Equal(t, "Laptop", redeemOK(e, code, testVerifier).DeviceName)
}

func TestDeviceWrongVerifierConsumesGrant(t *testing.T) {
	e := newEnv(t)
	approveRaw, verifier := deviceStart(e, testPort)
	code := allow(e, approveRaw)
	requireJSONError(t, redeem(e, code, strings.Repeat("w", 43)), http.StatusBadRequest, "invalid_grant")
	requireJSONError(t, redeem(e, code, verifier), http.StatusBadRequest, "invalid_grant")
	require.Empty(t, checks(e))
}

func TestDeviceApproveNeedsSameOrigin(t *testing.T) {
	e := newEnv(t)
	approveRaw, verifier := deviceStart(e, testPort)
	for _, origin := range []string{"", "null", "https://evil.test", "https://cb.test.evil.test", "http://cb.test", "http://127.0.0.1:51234"} {
		w := approve(e, approveRaw, "allow", origin)
		requireMessage(t, w, http.StatusForbidden, "Request rejected.")
		require.Empty(t, w.Header().Get("Location"), "origin %q", origin)
		w = approve(e, approveRaw, "deny", origin)
		require.Equal(t, http.StatusForbidden, w.Code, "origin %q", origin)
	}
	redeemOK(e, allow(e, approveRaw), verifier) // a rejected request changes nothing
}

func requireApproveRefused(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	require.Equal(t, http.StatusForbidden, w.Code, w.Body.String())
	require.Empty(t, w.Header().Get("Location"))
	require.Equal(t, "text/html; charset=utf-8", w.Header().Get("Content-Type"))
	require.Equal(t, messageCSP, w.Header().Get("Content-Security-Policy"))
	requirePageHeaders(t, w)
}

// SEC-1: the form must belong to the grant in the cookie.
func TestDeviceApproveNeedsFormGrant(t *testing.T) {
	for _, decision := range []string{"allow", "deny"} {
		t.Run(decision, func(t *testing.T) {
			e := newEnv(t)
			first, verifier := deviceStart(e, testPort)
			second, _ := deviceStart(e, testPort)
			good := formGrant(first)
			for name, grant := range map[string][]string{
				"missing":              nil,
				"empty":                {""},
				"page of another flow": {formGrant(second)},
				"stored approval hash": {HashToken(first)},
				"the cookie value":     {first},
				"cut short":            {good[:len(good)-1]},
				"one char longer":      {good + "0"},
				"upper case":           {strings.ToUpper(good)},
			} {
				form := url.Values{"decision": {decision}}
				if grant != nil {
					form["grant"] = grant
				}
				t.Log(name)
				requireApproveRefused(t, approveForm(e.o, first, form, testOrigin))
				require.Equal(t, 2, rowCount(e, "device_grants"), "%s: not denied", name)
			}
			// Neither grant is consumed.
			redeemOK(e, allow(e, first), verifier)
			redeemOK(e, allow(e, second), verifier)
		})
	}
}

// SEC-5: with no configured origin, a request with no Origin header must not match it.
func TestDeviceApproveFailsClosedWithoutPublicOrigin(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.PublicOrigin = "" })
	approveRaw, _ := deviceStart(e, testPort)
	for _, origin := range []string{"", "null", testOrigin} {
		for _, decision := range []string{"allow", "deny"} {
			requireApproveRefused(t, approve(e, approveRaw, decision, origin))
		}
	}
	require.Equal(t, 1, rowCount(e, "device_grants"))
	// The grant is still pending: a correctly configured instance can approve it.
	e.cfg.PublicOrigin = testOrigin
	require.Equal(t, http.StatusFound, approveOn(e.newOAuth(), approveRaw, "allow", testOrigin).Code)
}

func TestRequireSessionFailsClosedWithoutPublicOrigin(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.PublicOrigin = "" })
	raw := webSignIn(e)
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		for _, origin := range []string{"", testOrigin} {
			w := serve(protected(e), cookieReq(method, raw, origin))
			require.Equal(t, http.StatusForbidden, w.Code, "%s origin %q", method, origin)
			require.JSONEq(t, `{"error":"cross-origin request rejected"}`, w.Body.String())
		}
	}
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code, "safe methods need no origin")
	require.Equal(t, http.StatusOK, serve(protected(e), bearerReq(http.MethodPost, raw)).Code, "a bearer request needs no origin")
}

func TestDeviceApproveBadRequests(t *testing.T) {
	e := newEnv(t)
	approveRaw, _ := deviceStart(e, testPort)

	w := approve(e, "", "allow", testOrigin)
	requireMessage(t, w, http.StatusBadRequest, "Sign-in expired. Try again.")

	w = approve(e, strings.Repeat("x", 43), "allow", testOrigin)
	requireMessage(t, w, http.StatusBadRequest, "Sign-in expired. Try again.")

	for _, decision := range []string{"", "yes", "Allow"} {
		w = approve(e, approveRaw, decision, testOrigin)
		requireMessage(t, w, http.StatusBadRequest, "Invalid sign-in request.")
		require.Empty(t, w.Header().Get("Location"))
	}

	r := httptest.NewRequest(http.MethodGet, "/backup/oauth/device-approve?decision=allow", nil)
	r.Header.Set("Origin", testOrigin)
	r.AddCookie(&http.Cookie{Name: CookieApprove, Value: approveRaw})
	w = serve(http.HandlerFunc(e.o.DeviceApprove), r)
	require.Equal(t, http.StatusMethodNotAllowed, w.Code)
	require.Empty(t, w.Header().Get("Location"))
	requirePageHeaders(t, w)

	allow(e, approveRaw) // none of the above used up the grant
}

func TestDeviceApproveOnce(t *testing.T) {
	e := newEnv(t)
	approveRaw, verifier := deviceStart(e, testPort)
	code := allow(e, approveRaw)
	w := approve(e, approveRaw, "allow", testOrigin)
	requireMessage(t, w, http.StatusBadRequest, "Sign-in expired. Try again.")
	w = approve(e, approveRaw, "deny", testOrigin)
	require.Equal(t, http.StatusBadRequest, w.Code)
	redeemOK(e, code, verifier)
}

func TestDeviceDeny(t *testing.T) {
	e := newEnv(t)
	approveRaw, _ := deviceStart(e, 2000)
	q := requireLoopback(t, approve(e, approveRaw, "deny", testOrigin), 2000)
	require.Equal(t, url.Values{"error": {"access_denied"}, "state": {testDState}}, q)

	w := approve(e, approveRaw, "allow", testOrigin)
	requireMessage(t, w, http.StatusBadRequest, "Sign-in expired. Try again.")
	require.Empty(t, checks(e))
}

func TestDeviceGrantExpiry(t *testing.T) {
	t.Run("pending grant", func(t *testing.T) {
		e := newEnv(t)
		approveRaw, _ := deviceStart(e, testPort)
		e.clk.Advance(LoginTTL + time.Millisecond)
		w := approve(e, approveRaw, "allow", testOrigin)
		requireMessage(t, w, http.StatusBadRequest, "Sign-in expired. Try again.")
	})
	t.Run("code", func(t *testing.T) {
		e := newEnv(t)
		approveRaw, verifier := deviceStart(e, testPort)
		code := allow(e, approveRaw)
		e.clk.Advance(CodeTTL + time.Millisecond)
		requireJSONError(t, redeem(e, code, verifier), http.StatusBadRequest, "invalid_grant")
	})
}

func TestDeviceTokenRejectsBadRequests(t *testing.T) {
	e := newEnv(t)
	approveRaw, verifier := deviceStart(e, testPort)
	code := allow(e, approveRaw)
	good := `"code":"` + code + `","code_verifier":"` + verifier + `"`
	for name, body := range map[string]string{
		"unknown field": `{` + good + `,"extra":1}`,
		"not JSON":      `code=` + code,
		"empty":         ``,
		"too large":     `{` + strings.Repeat(" ", 5000) + good + `}`,
	} {
		w := redeemBody(e, body)
		require.Equal(t, http.StatusBadRequest, w.Code, name)
		require.JSONEq(t, `{"error":"invalid_request"}`, w.Body.String(), name)
	}
	for name, pair := range map[string][2]string{
		"code 42":      {code[:42], verifier},
		"code 44":      {code + "a", verifier},
		"code bad":     {code[:42] + "!", verifier},
		"verifier 42":  {code, strings.Repeat("v", 42)},
		"verifier 129": {code, strings.Repeat("v", 129)},
		"verifier bad": {code, strings.Repeat("v", 42) + "+"},
	} {
		e.clk.Advance(time.Second)
		w := redeem(e, pair[0], pair[1])
		require.Equal(t, http.StatusBadRequest, w.Code, name)
		require.JSONEq(t, `{"error":"invalid_request"}`, w.Body.String(), name)
	}
	r := httptest.NewRequest(http.MethodGet, "/backup/api/auth/device/token", strings.NewReader(`{`+good+`}`))
	requireJSONError(t, serve(http.HandlerFunc(e.o.DeviceToken), r), http.StatusMethodNotAllowed, "invalid_request")

	redeemOK(e, code, verifier) // none of the above used up the grant
}

func TestDeviceVerifierCharsetAndLength(t *testing.T) {
	e := newEnv(t)
	verifier := strings.Repeat("a.~_-A09", 16) // 128 characters
	w := e.signIn(deviceQuery(testPort, verifier, "Laptop"))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	redeemOK(e, allow(e, findCookie(w, CookieApprove).Value), verifier)
}

func TestDeviceSessionUsesGrantRefreshToken(t *testing.T) {
	e := newEnv(t)
	deviceSignIn(e)
	e.clk.Advance(46 * time.Minute)
	e.o.CheckDueSessions(ctx)
	calls := e.am.refreshCalls()
	require.Len(t, calls, 1)
	require.Equal(t, "rt-1", calls[0].RefreshToken)
	require.Equal(t, "cloud-backup-device", calls[0].ClientID)
	require.Equal(t, "device-secret", calls[0].ClientSecret)
}

// seedGrant adds a pending grant through the store, with no exchange stamp in this process.
func seedGrant(e *env) (grantID int64, approveRaw string) {
	e.t.Helper()
	u, err := e.st.UpsertUser(ctx, "alice", 7, e.clk.ms())
	require.NoError(e.t, err)
	approveRaw = strings.Repeat("a", 43)
	grantID, err = e.st.CreateDeviceGrant(ctx, store.DeviceGrant{
		UserID: u.ID, Challenge: S256(testVerifier), DeviceName: "Laptop", Port: testPort, DState: testDState,
		AMRefreshToken: "seed-rt", AMCheckedAt: e.clk.ms(), ExpiresAt: e.clk.Now().Add(LoginTTL).UnixMilli(),
	}, HashToken(approveRaw))
	require.NoError(e.t, err)
	return grantID, approveRaw
}

func requireNothingLeft(e *env) {
	e.t.Helper()
	require.Zero(e.t, rowCount(e, "sessions"), "no session remains")
	require.Zero(e.t, rowCount(e, "device_grants"), "no grant remains")
}

// With no exchange time, no revoke notice can be ruled out.
func TestDeviceRedeemOfUnknownGrantIsRejected(t *testing.T) {
	e := newEnv(t)
	_, approveRaw := seedGrant(e)
	code := allow(e, approveRaw)
	requireJSONError(t, redeem(e, code, testVerifier), http.StatusBadRequest, "invalid_grant")
	requireNothingLeft(e)
}

// ---- Revoke versus sign-in (SEC-2, LOGIC-1) ----

const cancelledMsg = "Sign-in was cancelled. Please sign in again."

// noticeDuringExchange makes the fake AM deliver back-channel notices while it handles the
// code exchange. Each step moves the monotonic clock by gap before and after the notices.
// The returned func asserts that every notice got a 200 before the AM replied.
func noticeDuringExchange(e *env, gap time.Duration, sub string, reasons ...any) (verify func()) {
	e.t.Helper()
	var tokens []string
	for _, reason := range reasons {
		tokens = append(tokens, mintLogout(e.t, sub, reason, testKey))
	}
	o := e.o
	results := make(chan int, len(tokens))
	e.am.setHook(func(c amCall) {
		if c.GrantType != "authorization_code" {
			return
		}
		e.clk.AdvanceMono(gap)
		for _, tok := range tokens {
			done := make(chan int, 1)
			go func() { done <- backchannelOn(o, url.Values{"logout_token": {tok}}).Code }()
			select {
			case code := <-done:
				results <- code
			case <-time.After(5 * time.Second):
				results <- 0 // blocked: a lock is held during the AM call
			}
		}
		e.clk.AdvanceMono(gap)
	})
	return func() {
		e.t.Helper()
		e.am.setHook(nil)
		require.Len(e.t, results, len(tokens), "the notices ran during the exchange")
		for range tokens {
			require.Equal(e.t, http.StatusOK, <-results, "a notice must not wait for the AM call")
		}
	}
}

type raceCase struct {
	name    string
	gap     time.Duration
	reasons []any
}

func TestRevokeDuringExchangeCancelsWebSignIn(t *testing.T) {
	for _, tc := range []raceCase{
		{"logout", time.Second, []any{"logout"}},
		{"revoke_all", time.Second, []any{"revoke_all"}},
		{"password_changed", time.Second, []any{"password_changed"}},
		{"no reason", time.Second, []any{nil}},
		{"revoke_all then logout", time.Second, []any{"revoke_all", "logout"}},
		{"logout in the same instant as the send", 0, []any{"logout"}},
		{"revoke_all in the same instant as the send", 0, []any{"revoke_all"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			verify := noticeDuringExchange(e, tc.gap, "alice", tc.reasons...)
			w := e.signIn(url.Values{})
			verify()
			requireMessage(t, w, http.StatusForbidden, cancelledMsg)
			require.Nil(t, findCookie(w, CookieSession))
			require.Empty(t, w.Header().Get("Location"))
			requireNothingLeft(e)

			// The notice does not block a sign-in that starts after it.
			e.clk.AdvanceMono(time.Millisecond)
			require.Equal(t, http.StatusOK, cookieGet(e, webSignIn(e)).Code)
		})
	}
}

func TestRevokeDuringExchangeCancelsDeviceSignIn(t *testing.T) {
	for _, tc := range []raceCase{
		{"revoke_all", time.Second, []any{"revoke_all"}},
		{"password_changed", time.Second, []any{"password_changed"}},
		{"no reason", time.Second, []any{nil}},
		{"revoke_all then logout", time.Second, []any{"revoke_all", "logout"}},
		{"revoke_all in the same instant as the send", 0, []any{"revoke_all"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			verify := noticeDuringExchange(e, tc.gap, "alice", tc.reasons...)
			w := e.signIn(deviceQuery(testPort, testVerifier, "Laptop"))
			verify()
			requireMessage(t, w, http.StatusForbidden, cancelledMsg)
			require.Nil(t, findCookie(w, CookieApprove))
			require.NotContains(t, w.Body.String(), "<form")
			requireNothingLeft(e)

			e.clk.AdvanceMono(time.Millisecond)
			require.Equal(t, http.StatusOK, bearerGet(e, deviceSignIn(e)).Code)
		})
	}
}

// A plain sign-out keeps devices, also when it arrives during the exchange.
func TestLogoutDuringExchangeKeepsDeviceSignIn(t *testing.T) {
	for name, gap := range map[string]time.Duration{"later": time.Second, "same instant": 0} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			verify := noticeDuringExchange(e, gap, "alice", "logout")
			approveRaw, verifier := deviceStart(e, testPort)
			verify()
			tok := redeemOK(e, allow(e, approveRaw), verifier).Token
			require.Equal(t, http.StatusOK, bearerGet(e, tok).Code)
		})
	}
}

func TestRevokeOfAnotherSubjectDuringExchangeChangesNothing(t *testing.T) {
	e := newEnv(t)
	verify := noticeDuringExchange(e, time.Second, "friend", "revoke_all", "logout")
	raw := webSignIn(e)
	verify()
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)

	verify = noticeDuringExchange(e, time.Second, "friend", "revoke_all")
	tok := deviceSignIn(e)
	verify()
	require.Equal(t, http.StatusOK, bearerGet(e, tok).Code)
}

// The notice time is compared on the monotonic clock with the time the exchange was sent.
func TestSignInAfterNoticeSucceeds(t *testing.T) {
	for _, reason := range []string{"logout", "revoke_all"} {
		t.Run(reason, func(t *testing.T) {
			e := newEnv(t)
			require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, "alice", reason, testKey)).Code)
			e.clk.AdvanceMono(time.Nanosecond)
			require.Equal(t, http.StatusOK, cookieGet(e, webSignIn(e)).Code)
			require.Equal(t, http.StatusOK, bearerGet(e, deviceSignIn(e)).Code)
		})
	}
}

// DeviceToken makes its own check. The store revoke removes the grants it can see, so these
// cases add the grant after the notice and give it the stamp of an older or newer exchange.
// This stands for a grant that the store revoke did not remove.
func TestDeviceTokenChecksNoticeAgainstExchangeTime(t *testing.T) {
	for _, tc := range []struct {
		name, subject, reason string
		stamp                 time.Duration // exchange time relative to the notice
		accepted              bool
	}{
		{"exchange before revoke_all", "alice", "revoke_all", -time.Second, false},
		{"exchange at revoke_all", "alice", "revoke_all", 0, false},
		{"exchange after revoke_all", "alice", "revoke_all", time.Nanosecond, true},
		{"exchange before logout", "alice", "logout", -time.Second, true},
		{"revoke_all of another subject", "friend", "revoke_all", -time.Second, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			noticeAt := e.clk.Mono()
			require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, tc.subject, tc.reason, testKey)).Code)
			id, approveRaw := seedGrant(e)
			e.o.mu.Lock()
			e.o.grantChecked[id] = noticeAt + tc.stamp
			e.o.mu.Unlock()
			e.clk.AdvanceMono(time.Minute) // the time of the redeem must not count
			code := allow(e, approveRaw)
			if tc.accepted {
				redeemOK(e, code, testVerifier)
				return
			}
			requireJSONError(t, redeem(e, code, testVerifier), http.StatusBadRequest, "invalid_grant")
			requireNothingLeft(e)
			requireJSONError(t, redeem(e, code, testVerifier), http.StatusBadRequest, "invalid_grant")
		})
	}
}

// A rename after the exchange must not hide a revoke_all for the new subject. The notice
// arrives while the row still has the old subject, so the store revoke keeps the grant.
func TestDeviceTokenUsesCurrentSubject(t *testing.T) {
	e := newEnv(t)
	id, approveRaw := seedGrant(e)
	e.o.mu.Lock()
	e.o.grantChecked[id] = e.clk.Mono()
	e.o.mu.Unlock()

	e.clk.AdvanceMono(time.Second)
	require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, "alice2", "revoke_all", testKey)).Code)
	_, err := e.st.UpsertUser(ctx, "alice2", 7, e.clk.ms())
	require.NoError(t, err)

	code := allow(e, approveRaw)
	requireJSONError(t, redeem(e, code, testVerifier), http.StatusBadRequest, "invalid_grant")
	requireNothingLeft(e)
}

// ---- Stamp from the exchange (PLAN-15) ----

// slowDeviceSignIn redeems 10 minutes after the code exchange.
func slowDeviceSignIn(e *env) string {
	e.t.Helper()
	approveRaw, verifier := deviceStart(e, testPort)
	e.clk.Advance(9 * time.Minute)
	code := allow(e, approveRaw)
	e.clk.Advance(time.Minute)
	return redeemOK(e, code, verifier).Token
}

func TestDeviceStampIsFromExchange(t *testing.T) {
	e := newEnv(t)
	t0 := e.clk.Now()
	tok := slowDeviceSignIn(e)
	require.Equal(t, t0.UnixMilli(), mustSession(e, tok).AMCheckedAt)

	e.clk.Advance(49 * time.Minute) // t0+59m
	require.Equal(t, http.StatusOK, bearerGet(e, tok).Code)
	e.clk.Advance(2 * time.Minute) // t0+61m
	requireJSONError(t, bearerGet(e, tok), http.StatusServiceUnavailable, "auth_check_unavailable")
}

func TestDeviceMonoStampIsFromExchange(t *testing.T) {
	e := newEnv(t)
	tok := slowDeviceSignIn(e)
	e.clk.AdvanceMono(51 * time.Minute) // 61m after the exchange on the monotonic clock only
	requireJSONError(t, bearerGet(e, tok), http.StatusServiceUnavailable, "auth_check_unavailable")
}

func TestRevocationRemovesApprovedGrant(t *testing.T) {
	e := newEnv(t)
	approveRaw, verifier := deviceStart(e, testPort)
	code := allow(e, approveRaw)
	require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, "alice", "password_changed", testKey)).Code)
	requireJSONError(t, redeem(e, code, verifier), http.StatusBadRequest, "invalid_grant")
	require.Empty(t, checks(e))
}

// ---- Clocks and restart (PLAN-16) ----

func TestFreshnessLimits(t *testing.T) {
	const ok, stale = http.StatusOK, http.StatusServiceUnavailable
	for _, tc := range []struct {
		name string
		move func(c *fakeClock)
		want int
	}{
		{"both at the deadline", func(c *fakeClock) { c.Advance(CheckDeadline) }, ok},
		{"both past the deadline", func(c *fakeClock) { c.Advance(CheckDeadline + time.Millisecond) }, stale},
		{"wall jump only", func(c *fakeClock) { c.SetWall(c.Now().Add(61 * time.Minute)) }, stale},
		{"mono jump only", func(c *fakeClock) { c.AdvanceMono(61 * time.Minute) }, stale},
		{"wall back within skew", func(c *fakeClock) { c.SetWall(c.Now().Add(-FutureSkew)) }, ok},
		{"wall back past skew", func(c *fakeClock) { c.SetWall(c.Now().Add(-FutureSkew - time.Millisecond)) }, stale},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			raw := webSignIn(e)
			tc.move(e.clk)
			require.Equal(t, tc.want, cookieGet(e, raw).Code)
		})
	}
}

func TestWallClockSteppedBack(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.SetWall(e.clk.Now().Add(-2 * time.Hour))
	e.clk.AdvanceMono(time.Minute)

	requireJSONError(t, cookieGet(e, raw), http.StatusServiceUnavailable, "auth_check_unavailable")
	list := checks(e)
	require.Len(t, list, 1)
	require.True(t, e.o.due(list[0]))

	e.o.CheckDueSessions(ctx)
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
	require.Equal(t, e.clk.ms(), mustSession(e, raw).AMCheckedAt)
}

func TestMonoJumpWithFrozenWallClock(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.AdvanceMono(61 * time.Minute)
	requireJSONError(t, cookieGet(e, raw), http.StatusServiceUnavailable, "auth_check_unavailable")
	list := checks(e)
	require.Len(t, list, 1)
	require.True(t, e.o.due(list[0]))
}

func TestRestartNeedsNewCheck(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	approveRaw, _ := deviceStart(e, testPort)

	o2 := e.newOAuth()
	require.NoError(t, o2.Prepare(ctx))
	require.Zero(t, mustSession(e, raw).AMCheckedAt)

	get := func() *httptest.ResponseRecorder { return serve(protectedBy(o2), cookieReq(http.MethodGet, raw, "")) }
	requireJSONError(t, get(), http.StatusServiceUnavailable, "auth_check_unavailable")
	require.Equal(t, http.StatusBadRequest, approveOn(o2, approveRaw, "allow", testOrigin).Code)
	o2.CheckDueSessions(ctx)
	require.Equal(t, http.StatusOK, get().Code)
}

// A new process must not trust a recent DB stamp, even before Prepare.
func TestStoredStampAloneIsNotFresh(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	o2 := e.newOAuth()
	w := serve(protectedBy(o2), cookieReq(http.MethodGet, raw, ""))
	requireJSONError(t, w, http.StatusServiceUnavailable, "auth_check_unavailable")
}

func TestPrepareForgetsMonoStamps(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	require.NoError(t, e.o.Prepare(ctx))
	// A stamp in the DB alone must not make the session fresh again.
	require.NoError(t, e.st.MarkSessionChecked(ctx, mustSession(e, raw).ID, e.clk.ms()))
	requireJSONError(t, cookieGet(e, raw), http.StatusServiceUnavailable, "auth_check_unavailable")
}

func TestMarkChecked(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	require.NoError(t, e.o.Prepare(ctx))
	require.Equal(t, http.StatusServiceUnavailable, cookieGet(e, raw).Code)

	id := mustSession(e, raw).ID
	require.NoError(t, e.o.MarkChecked(ctx, id))
	require.Equal(t, e.clk.ms(), mustSession(e, raw).AMCheckedAt)
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)

	require.ErrorIs(t, e.o.MarkChecked(ctx, id+100), store.ErrNotFound)
}

// ---- RequireSession ----

func TestRequireSessionPrincipal(t *testing.T) {
	e := newEnv(t)
	tok := deviceSignIn(e)
	s := mustSession(e, tok)
	w := bearerGet(e, tok)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var p Principal
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &p))
	require.Equal(t, Principal{UserID: s.UserID, SessionID: s.ID, Subject: "alice", AccountID: s.AccountID, Kind: KindDevice, DeviceName: "Laptop"}, p)
}

func TestRequireSessionOriginRules(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	tok := deviceSignIn(e)
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
	require.Equal(t, http.StatusOK, serve(protected(e), cookieReq(http.MethodHead, raw, "")).Code)
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions} {
		for _, origin := range []string{"", "null", "https://evil.test"} {
			w := serve(protected(e), cookieReq(method, raw, origin))
			require.Equal(t, http.StatusForbidden, w.Code, "%s origin %q", method, origin)
			require.JSONEq(t, `{"error":"cross-origin request rejected"}`, w.Body.String())
		}
		require.Equal(t, http.StatusOK, serve(protected(e), cookieReq(method, raw, testOrigin)).Code, method)
		require.Equal(t, http.StatusOK, serve(protected(e), bearerReq(method, tok)).Code, "bearer %s", method)
	}
}

func TestRequireSessionRejects(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	req := func(auth string, cookie *string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/backup/api/x", nil)
		if auth != "" {
			r.Header.Set("Authorization", auth)
		}
		if cookie != nil {
			r.AddCookie(&http.Cookie{Name: CookieSession, Value: *cookie})
		}
		return r
	}
	empty, unknown := "", strings.Repeat("u", 43)
	hash := HashToken(raw)
	for name, r := range map[string]*http.Request{
		"no credentials":     req("", nil),
		"unknown bearer":     req("Bearer "+unknown, nil),
		"unknown cookie":     req("", &unknown),
		"empty cookie":       req("", &empty),
		"empty bearer":       req("Bearer ", nil),
		"basic":              req("Basic x", nil),
		"bad bearer, cookie": req("Bearer "+unknown, &raw),
		"stored hash":        req("Bearer "+hash, nil),
	} {
		t.Run(name, func(t *testing.T) {
			requireJSONError(t, serve(protected(e), r), http.StatusUnauthorized, "authentication required")
		})
	}
	// Only a "Bearer " header takes the place of the cookie.
	require.Equal(t, http.StatusOK, serve(protected(e), req("Basic x", &raw)).Code)
}

func TestRequireSessionExpiry(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	e.clk.Advance(week + time.Second)
	requireJSONError(t, cookieGet(e, raw), http.StatusUnauthorized, "authentication required")
}

func TestRequireSessionTouchDevice(t *testing.T) {
	e := newEnv(t)
	tok := deviceSignIn(e)
	before := mustSession(e, tok)

	e.clk.Advance(30 * time.Minute)
	require.Equal(t, http.StatusOK, bearerGet(e, tok).Code)
	require.Equal(t, before.LastUsedAt, mustSession(e, tok).LastUsedAt)
	require.Equal(t, before.ExpiresAt, mustSession(e, tok).ExpiresAt)

	e.clk.Advance(31 * time.Minute)
	require.NoError(t, e.o.MarkChecked(ctx, before.ID))
	require.Equal(t, http.StatusOK, bearerGet(e, tok).Code)
	after := mustSession(e, tok)
	require.Equal(t, e.clk.ms(), after.LastUsedAt)
	require.Equal(t, e.clk.Now().Add(180*24*time.Hour).UnixMilli(), after.ExpiresAt)
}

func TestRequireSessionTouchWebKeepsExpiry(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	before := mustSession(e, raw)
	e.clk.Advance(61 * time.Minute)
	require.NoError(t, e.o.MarkChecked(ctx, before.ID))
	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code)
	after := mustSession(e, raw)
	require.Equal(t, e.clk.ms(), after.LastUsedAt)
	require.Equal(t, before.ExpiresAt, after.ExpiresAt)
}

// ---- Logout ----

func logoutHandler(e *env) http.Handler { return e.o.RequireSession(http.HandlerFunc(e.o.Logout)) }

func TestLogoutWeb(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	other := deviceSignIn(e)
	w := serve(logoutHandler(e), cookieReq(http.MethodPost, raw, testOrigin))
	require.Equal(t, http.StatusNoContent, w.Code, w.Body.String())
	requireCleared(t, w, CookieSession, "/backup/")
	require.Equal(t, http.StatusUnauthorized, cookieGet(e, raw).Code)
	require.Equal(t, http.StatusOK, bearerGet(e, other).Code, "only this session ends")
}

func TestLogoutDevice(t *testing.T) {
	e := newEnv(t)
	tok := deviceSignIn(e)
	w := serve(logoutHandler(e), bearerReq(http.MethodPost, tok))
	require.Equal(t, http.StatusNoContent, w.Code, w.Body.String())
	require.Nil(t, findCookie(w, CookieSession))
	require.Equal(t, http.StatusUnauthorized, bearerGet(e, tok).Code)
}

func TestLogoutWithoutPrincipal(t *testing.T) {
	e := newEnv(t)
	w := serve(http.HandlerFunc(e.o.Logout), httptest.NewRequest(http.MethodPost, "/backup/api/auth/logout", nil))
	require.Equal(t, http.StatusUnauthorized, w.Code)
}

func TestLogoutOfGoneOrForeignSession(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	s := mustSession(e, raw)
	post := func(p Principal) int {
		r := httptest.NewRequest(http.MethodPost, "/backup/api/auth/logout", nil)
		return serve(http.HandlerFunc(e.o.Logout), r.WithContext(WithPrincipal(r.Context(), p))).Code
	}
	require.Equal(t, http.StatusNoContent, post(Principal{UserID: s.UserID + 100, SessionID: s.ID, Kind: KindWeb}))
	mustSession(e, raw) // another user cannot delete it
	require.Equal(t, http.StatusNoContent, post(Principal{UserID: s.UserID, SessionID: s.ID + 100, Kind: KindWeb}))
}

// ---- Back-channel ----

func TestBackchannelRejects(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	good := mintLogout(t, "alice", nil, testKey)

	requireJSONError(t, backchannel(e, mintLogout(t, "alice", nil, otherKey)), http.StatusBadRequest, "invalid_request")
	requireJSONError(t, backchannel(e, mint(t, nil)), http.StatusBadRequest, "invalid_request")
	requireJSONError(t, backchannelOn(e.o, url.Values{}), http.StatusBadRequest, "invalid_request")
	w := backchannelOn(e.o, url.Values{"logout_token": {good}, "pad": {strings.Repeat("a", 70_000)}})
	require.Equal(t, http.StatusBadRequest, w.Code, "body over the cap")

	r := httptest.NewRequest(http.MethodGet, "/backup/oauth/backchannel-logout?logout_token="+good, nil)
	require.Equal(t, http.StatusMethodNotAllowed, serve(http.HandlerFunc(e.o.Backchannel), r).Code)

	// The token must come from the body, not the query string.
	r = httptest.NewRequest(http.MethodPost, "/backup/oauth/backchannel-logout?logout_token="+good, nil)
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	require.Equal(t, http.StatusBadRequest, serve(http.HandlerFunc(e.o.Backchannel), r).Code)

	require.Equal(t, http.StatusOK, cookieGet(e, raw).Code, "no rejected request ends a session")
}

func TestBackchannelLogoutKeepsDevices(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	tok := deviceSignIn(e)
	approveRaw, verifier := deviceStart(e, testPort)

	require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, "alice", "logout", testKey)).Code)

	require.Equal(t, http.StatusUnauthorized, cookieGet(e, raw).Code)
	require.Equal(t, http.StatusOK, bearerGet(e, tok).Code)
	redeemOK(e, allow(e, approveRaw), verifier)
}

// seedSession adds a checked session through the store.
func seedSession(e *env, subject string, amUID int64, kind string) (raw string, userID int64) {
	e.t.Helper()
	u, err := e.st.UpsertUser(ctx, subject, amUID, e.clk.ms())
	require.NoError(e.t, err)
	raw = "seed-" + subject + "-" + strconv.FormatInt(amUID, 10) + "-" + kind
	s, err := e.st.CreateSession(ctx, u.ID, kind, "", HashToken(raw), "seed-rt-"+raw, e.clk.ms(), e.clk.ms(),
		e.clk.Now().Add(time.Hour*24).UnixMilli())
	require.NoError(e.t, err)
	require.NoError(e.t, e.o.MarkChecked(ctx, s.ID))
	return raw, u.ID
}

func TestBackchannelOtherReasonsEndEverything(t *testing.T) {
	for name, reason := range map[string]any{
		"password_changed": "password_changed", "password_reset": "password_reset",
		"account_deleted": "account_deleted", "revoke_all": "revoke_all",
		"absent": nil, "something_else": "something_else", "not a string": 5,
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			first, uid := seedSession(e, "alice", 7, KindWeb)
			second, _ := seedSession(e, "alice", 8, KindDevice)
			bystander, _ := seedSession(e, "friend", 20, KindDevice)
			approveRaw, _ := deviceStart(e, testPort)
			_, err := e.st.CreateFolder(ctx, uid, "docs", e.clk.ms())
			require.NoError(t, err)
			for _, raw := range []string{first, second, bystander} {
				require.Equal(t, http.StatusOK, bearerGet(e, raw).Code)
			}

			require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, "alice", reason, testKey)).Code)

			require.Equal(t, http.StatusUnauthorized, bearerGet(e, first).Code)
			require.Equal(t, http.StatusUnauthorized, bearerGet(e, second).Code)
			require.Equal(t, http.StatusOK, bearerGet(e, bystander).Code)
			require.Equal(t, http.StatusBadRequest, approve(e, approveRaw, "allow", testOrigin).Code)
			folders, err := e.st.ListFolders(ctx, uid)
			require.NoError(t, err)
			require.Len(t, folders, 1)
		})
	}
}

func TestBackchannelFromOldAM(t *testing.T) {
	e := newEnv(t)
	raw := webSignIn(e)
	tok := deviceSignIn(e)
	require.Equal(t, http.StatusOK, backchannel(e, mintLogout(t, "alice", nil, testKey)).Code)
	require.Equal(t, http.StatusUnauthorized, cookieGet(e, raw).Code)
	require.Equal(t, http.StatusUnauthorized, bearerGet(e, tok).Code)
}

// LOGIC-4: account-manager that gives up on the request must not stop the revoke.
func TestBackchannelRevokesAfterRequestIsCancelled(t *testing.T) {
	for _, reason := range []string{"logout", "revoke_all"} {
		t.Run(reason, func(t *testing.T) {
			e := newEnv(t)
			raw := webSignIn(e)
			tok := deviceSignIn(e)
			cctx, cancel := context.WithCancel(ctx)
			cancel()
			r := httptest.NewRequest(http.MethodPost, "/backup/oauth/backchannel-logout",
				strings.NewReader(url.Values{"logout_token": {mintLogout(t, "alice", reason, testKey)}}.Encode()))
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			w := serve(http.HandlerFunc(e.o.Backchannel), r.WithContext(cctx))

			require.Equal(t, http.StatusOK, w.Code, w.Body.String())
			require.Equal(t, http.StatusUnauthorized, cookieGet(e, raw).Code)
			wantDevice := http.StatusUnauthorized
			if reason == "logout" {
				wantDevice = http.StatusOK
			}
			require.Equal(t, wantDevice, bearerGet(e, tok).Code)
		})
	}
}

func TestBackchannelStoreFailure(t *testing.T) {
	for _, reason := range []string{"logout", "revoke_all"} {
		e := newEnv(t)
		require.NoError(t, e.st.Close())
		w := backchannel(e, mintLogout(t, "alice", reason, testKey))
		require.Equal(t, http.StatusInternalServerError, w.Code, "AM must see the failure (%s)", reason)
	}
}

// ---- Logs ----

func TestLogsHoldNoSecrets(t *testing.T) {
	e := newEnv(t)
	logs := captureLog(t)

	raw := webSignIn(e)
	approveRaw, verifier := deviceStart(e, testPort)
	code := allow(e, approveRaw)
	tok := redeemOK(e, code, verifier).Token
	e.clk.Advance(46 * time.Minute)
	e.o.CheckDueSessions(ctx) // rt-1 and rt-2 become rt-3 and rt-4
	e.am.answer(401, map[string]any{"error": "invalid_client"})
	e.clk.Advance(46 * time.Minute)
	e.o.CheckDueSessions(ctx)
	require.Contains(t, logs.String(), "account-manager rejected the client credentials")

	badAccess := mint(t, map[string]any{"uid": nil})
	e.am.answer(200, map[string]any{"access_token": badAccess, "refresh_token": "rt-unverified"})
	e.o.CheckDueSessions(ctx)

	before := len(logs.String())
	logout := mintLogout(t, "alice", "revoke_all", testKey)
	require.Equal(t, http.StatusOK, backchannel(e, logout).Code)
	notice := logs.String()[before:]
	require.Contains(t, notice, `reason "revoke_all", 2 sessions ended`)
	require.NotContains(t, notice, "alice")

	all := logs.String()
	for _, secret := range []string{
		raw, tok, approveRaw, code, verifier, "web-secret", "device-secret",
		"rt-1", "rt-2", "rt-3", "rt-4", "rt-unverified", badAccess, logout, "eyJ",
	} {
		require.NotContains(t, all, secret)
	}
}
