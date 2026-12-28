package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/hextest"
)

// publicRoutes need no session. Each checks its own input.
var publicRoutes = []string{
	"GET /backup/healthz",
	"GET /backup/oauth/start",
	"GET /backup/oauth/callback",
	"POST /backup/oauth/device-approve",
	"POST /backup/api/device/token",
	"POST /backup/api/auth/backchannel-logout",
	"GET /backup",
	"GET /backup/",
	"GET /backup/app.js",
	"GET /backup/style.css",
	"GET /backup/theme.js",
	"GET /backup/fonts/inter-latin-wght-normal.woff2",
	"GET /backup/fonts/jetbrains-mono-latin-wght-normal.woff2",
}

var sessionRoutes = []string{
	"GET /backup/api/session",
	"POST /backup/api/auth/logout",
	"GET /backup/api/devices",
	"DELETE /backup/api/devices/{sessionID}",
	"GET /backup/api/folders",
	"POST /backup/api/folders",
	"PATCH /backup/api/folders/{id}",
	"DELETE /backup/api/folders/{id}",
	"GET /backup/api/folders/{id}/tree",
	"GET /backup/api/folders/{id}/files",
	"GET /backup/api/folders/{id}/dirs",
	"GET /backup/api/folders/{id}/exclusions",
	"PUT /backup/api/folders/{id}/exclusions",
	"DELETE /backup/api/folders/{id}/exclusions",
	"GET /backup/api/folders/{id}/search",
	"GET /backup/api/folders/{id}/file",
	"DELETE /backup/api/folders/{id}/file",
	"GET /backup/api/folders/{id}/file/content",
	"HEAD /backup/api/folders/{id}/file/content",
	"PUT /backup/api/folders/{id}/file/content",
	"GET /backup/api/folders/{id}/file/preview",
	"DELETE /backup/api/folders/{id}/versions/{versionID}",
	"POST /backup/api/folders/{id}/scans",
	"POST /backup/api/folders/{id}/scans/{scanID}/entries",
	"POST /backup/api/folders/{id}/scans/{scanID}/finish",
	"GET /backup/api/history",
	"DELETE /backup/api/account/data",
	"GET /backup/api/bin",
	"POST /backup/api/bin/{id}/restore",
	"DELETE /backup/api/bin/{id}",
	"DELETE /backup/api/bin",
	"GET /backup/api/import",
	"POST /backup/api/import",
	"GET /backup/api/releases/latest",
	"GET /backup/api/releases/files/{name}",
	"HEAD /backup/api/releases/files/{name}",
}

// walkRoutes lists every "METHOD pattern" of the router.
func walkRoutes(t *testing.T, e *env) []string {
	t.Helper()
	routes, ok := e.s.Routes().(chi.Routes)
	require.True(t, ok, "Routes returns a chi router")
	var out []string
	require.NoError(t, chi.Walk(routes, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		out = append(out, method+" "+route)
		return nil
	}))
	return out
}

func TestRouteInventory(t *testing.T) {
	e := newEnv(t)
	require.ElementsMatch(t, append(slices.Clone(publicRoutes), sessionRoutes...), walkRoutes(t, e))
}

func TestRouterHasExactlyThreeMiddlewares(t *testing.T) {
	e := newEnv(t)
	mux, ok := e.s.Routes().(*chi.Mux)
	require.True(t, ok, "Routes returns a *chi.Mux")
	require.Len(t, mux.Middlewares(), 3)
}

func TestSessionRoutesNeedCredentials(t *testing.T) {
	e := newEnv(t)
	params := strings.NewReplacer("{id}", "1", "{versionID}", "1", "{scanID}", "1", "{sessionID}", "1")
	for _, route := range sessionRoutes {
		method, pattern, _ := strings.Cut(route, " ")
		for name, hdr := range map[string]map[string]string{
			"no credentials": {"Origin": testOrigin},
			"unknown bearer": {"Authorization": "Bearer " + strings.Repeat("x", 43)},
		} {
			r := e.do(method, params.Replace(pattern), nil, hdr)
			require.Equal(t, http.StatusUnauthorized, r.code, "%s with %s", route, name)
			if method != http.MethodHead {
				require.JSONEq(t, `{"error":"authentication required"}`, string(r.body), route)
			}
		}
	}
}

func requireSecurityHeaders(t *testing.T, r *result) {
	t.Helper()
	require.Equal(t, "nosniff", r.header.Get("X-Content-Type-Options"))
	require.Equal(t, "same-origin", r.header.Get("Referrer-Policy"))
	require.Equal(t, "DENY", r.header.Get("X-Frame-Options"))
	require.Equal(t, "default-src 'none'; frame-ancestors 'none'", r.header.Get("Content-Security-Policy"))
}

func TestHealthzAndSecurityHeaders(t *testing.T) {
	e := newEnv(t)
	ok := e.do("GET", "/backup/healthz", nil, nil)
	requireStatus(t, ok, http.StatusOK)
	require.Equal(t, "ok", string(ok.body))
	require.Contains(t, ok.header.Get("Content-Type"), "text/plain")
	requireSecurityHeaders(t, ok)

	missing := e.do("GET", "/backup/nothing-here", nil, nil)
	requireStatus(t, missing, http.StatusNotFound)
	requireSecurityHeaders(t, missing)

	denied := e.do("GET", "/backup/api/folders", nil, nil)
	requireStatus(t, denied, http.StatusUnauthorized)
	requireSecurityHeaders(t, denied)
}

func TestFunnelRequestsGet404(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	for _, tc := range []struct{ method, target, value string }{
		{"GET", "/backup/healthz", "?1"},
		{"GET", "/backup/api/folders", "?1"},
		{"GET", "/backup/oauth/start", "anything"},
		{"POST", "/backup/api/folders", "?0"},
	} {
		r := a.do(tc.method, tc.target, strings.NewReader(`{"name":"x"}`), map[string]string{"Tailscale-Funnel-Request": tc.value})
		requireStatus(t, r, http.StatusNotFound)
		require.Contains(t, r.header.Get("Content-Type"), "text/plain", tc.target)
		require.Empty(t, r.header.Get("Location"))
		require.Empty(t, r.header.Values("Set-Cookie"))
	}
	require.Zero(t, e.count("SELECT COUNT(*) FROM folders"), "the handler did not run")
}

func TestPanicBecomes500(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	e.s.unreferenced = func(context.Context, int64) ([]string, error) { panic("test panic") }
	requireStatus(t, a.sendEmptyBin(), http.StatusInternalServerError)
	requireStatus(t, e.do("GET", "/backup/healthz", nil, nil), http.StatusOK)

	// The blob lock is released after a panic.
	e.s.unreferenced = func(context.Context, int64) ([]string, error) { return nil, nil }
	requireStatus(t, a.sendEmptyBin(), http.StatusNoContent)
}

func TestUnexpectedStoreErrorIsHidden(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	_, err := e.db.Exec("DROP TABLE scans")
	require.NoError(t, err)
	logs := captureLog(t)
	requireError(t, a.call("POST", fp(fid, "/scans"), nil), http.StatusInternalServerError, "server_error")
	require.Contains(t, logs.String(), "error: ")
	require.NotContains(t, logs.String(), a.token)
	require.NotContains(t, logs.String(), "/backup/api/")
}

func TestCookieWritesNeedOrigin(t *testing.T) {
	e := newEnv(t)
	a := e.session("alice", 7, auth.KindWeb, "", true)
	cookie := auth.CookieSession + "=" + a.token

	send := func(method, target, body, origin string) *result {
		hdr := map[string]string{"Cookie": cookie}
		if origin != "" {
			hdr["Origin"] = origin
		}
		return e.do(method, target, strings.NewReader(body), hdr)
	}
	const body = `{"name":"docs"}`
	for _, origin := range []string{"", "null", "https://other.test"} {
		requireStatus(t, send("POST", "/backup/api/folders", body, origin), http.StatusForbidden)
	}
	require.Zero(t, e.count("SELECT COUNT(*) FROM folders"))
	created := decode[folderJSON](t, send("POST", "/backup/api/folders", body, testOrigin), http.StatusCreated)

	del := fp(created.ID, "")
	requireStatus(t, send("DELETE", del, `{"confirm_name":"docs"}`, ""), http.StatusForbidden)
	require.Zero(t, e.count("SELECT COUNT(*) FROM trash"))
	requireStatus(t, send("DELETE", del, `{"confirm_name":"docs"}`, testOrigin), http.StatusOK)
	requireStatus(t, send("GET", "/backup/api/folders", "", ""), http.StatusOK)
}

func TestUncheckedSessionWaits(t *testing.T) {
	e := newEnv(t)
	a := e.session("alice", 7, auth.KindDevice, "PC", false)
	requireError(t, a.get("/backup/api/folders"), http.StatusServiceUnavailable, "auth_check_unavailable")
}

// ---- Sign-in through the router ----

func findCookie(r *result, name string) *http.Cookie {
	resp := http.Response{Header: r.header}
	for _, c := range resp.Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// signInTo runs start and callback, and returns the callback response.
func signInTo(t *testing.T, e *env, query url.Values) *result {
	t.Helper()
	start := e.do("GET", "/backup/oauth/start?"+query.Encode(), nil, nil)
	requireStatus(t, start, http.StatusFound)
	loc, err := url.Parse(start.header.Get("Location"))
	require.NoError(t, err)
	login := findCookie(start, auth.CookieLogin)
	require.NotNil(t, login)
	back := url.Values{"code": {"c1"}, "state": {loc.Query().Get("state")}}
	return e.do("GET", "/backup/oauth/callback?"+back.Encode(), nil,
		map[string]string{"Cookie": login.Name + "=" + login.Value})
}

func TestSignInAndBackchannelThroughRouter(t *testing.T) {
	e := newEnv(t)

	// Web.
	done := signInTo(t, e, url.Values{})
	requireStatus(t, done, http.StatusFound)
	require.Equal(t, "/backup/", done.header.Get("Location"))
	web := findCookie(done, auth.CookieSession)
	require.NotNil(t, web)
	webGet := func() *result {
		return e.do("GET", "/backup/api/session", nil, map[string]string{"Cookie": web.Name + "=" + web.Value})
	}
	session := decode[sessionResp](t, webGet(), http.StatusOK)
	require.Equal(t, "web", session.Kind)
	require.Equal(t, "alice", session.Subject)

	// Device.
	const verifier = "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv"
	page := signInTo(t, e, url.Values{
		"mode": {"device"}, "port": {"51234"}, "state": {"desktopstate0001"},
		"challenge": {auth.S256(verifier)}, "device_name": {"Laptop"},
	})
	requireStatus(t, page, http.StatusOK)
	require.Contains(t, page.header.Get("Content-Security-Policy"), "form-action 'self' http://127.0.0.1:51234",
		"the page replaces the default policy")
	approve := findCookie(page, auth.CookieApprove)
	require.NotNil(t, approve)
	grant := regexp.MustCompile(`name="grant" value="([^"]+)"`).FindSubmatch(page.body)
	require.NotNil(t, grant)

	allowed := e.do("POST", "/backup/oauth/device-approve",
		strings.NewReader(url.Values{"decision": {"allow"}, "grant": {string(grant[1])}}.Encode()),
		map[string]string{
			"Content-Type": "application/x-www-form-urlencoded", "Origin": testOrigin,
			"Cookie": approve.Name + "=" + approve.Value,
		})
	requireStatus(t, allowed, http.StatusFound)
	loopback, err := url.Parse(allowed.header.Get("Location"))
	require.NoError(t, err)
	require.Equal(t, "127.0.0.1:51234", loopback.Host)

	body, err := json.Marshal(map[string]string{"code": loopback.Query().Get("code"), "code_verifier": verifier})
	require.NoError(t, err)
	redeemed := e.do("POST", "/backup/api/device/token", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	requireStatus(t, redeemed, http.StatusOK)
	var token struct {
		Token string `json:"token"`
	}
	require.NoError(t, json.Unmarshal(redeemed.body, &token))
	require.NotEmpty(t, token.Token)
	deviceGet := func() *result {
		return e.do("GET", "/backup/api/session", nil, map[string]string{"Authorization": "Bearer " + token.Token})
	}
	device := decode[sessionResp](t, deviceGet(), http.StatusOK)
	require.Equal(t, "device", device.Kind)
	require.Equal(t, "Laptop", device.DeviceName)

	// Back-channel notice.
	logout := signJWT(jwt.MapClaims{
		"iss": testIssuer, "sub": "alice", "exp": time.Now().Add(5 * time.Minute).Unix(),
		"events": map[string]any{"http://schemas.openid.net/event/backchannel-logout": map[string]any{}},
		"reason": "password_changed",
	})
	notice := e.do("POST", "/backup/api/auth/backchannel-logout",
		strings.NewReader(url.Values{"logout_token": {logout}}.Encode()),
		map[string]string{"Content-Type": "application/x-www-form-urlencoded"})
	requireStatus(t, notice, http.StatusOK)
	requireStatus(t, webGet(), http.StatusUnauthorized)
	requireStatus(t, deviceGet(), http.StatusUnauthorized)
}

// ---- Session, devices and logout ----

func TestSessionRoute(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	r := a.get("/backup/api/session")
	got := decode[sessionResp](t, r, http.StatusOK)
	require.Regexp(t, hextest.ID32, got.AccountID)
	require.Equal(t, sessionResp{Subject: "alice", AccountID: got.AccountID, Kind: "device", DeviceName: "PC", SessionID: a.sid}, got)
}

type devicesResp struct {
	Devices []deviceJSON `json:"devices"`
}

func TestDevices(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	second := e.session("alice", 7, auth.KindDevice, "Laptop", true)
	web := e.session("alice", 7, auth.KindWeb, "", true)
	other := e.bearer("bob", 8)

	list := decode[devicesResp](t, a.get("/backup/api/devices"), http.StatusOK).Devices
	require.Len(t, list, 2, "own device sessions only")
	byID := map[int64]deviceJSON{}
	for _, d := range list {
		byID[d.ID] = d
		require.Positive(t, d.CreatedAt)
		require.Positive(t, d.LastUsedAt)
	}
	require.True(t, byID[a.sid].Current)
	require.Equal(t, "PC", byID[a.sid].DeviceName)
	require.False(t, byID[second.sid].Current)
	require.Equal(t, "Laptop", byID[second.sid].DeviceName)
	for _, d := range decode[devicesResp](t, web.get("/backup/api/devices"), http.StatusOK).Devices {
		require.False(t, d.Current)
	}

	revoke := func(who *actor, id int64) *result { return who.call("DELETE", "/backup/api/devices/"+itoa(id), nil) }
	requireError(t, revoke(a, other.sid), http.StatusNotFound, notFound)
	requireStatus(t, other.get("/backup/api/session"), http.StatusOK)
	requireError(t, revoke(a, 99999), http.StatusNotFound, notFound)

	requireStatus(t, revoke(a, second.sid), http.StatusNoContent)
	requireStatus(t, second.get("/backup/api/session"), http.StatusUnauthorized)
	requireError(t, revoke(a, second.sid), http.StatusNotFound, notFound)

	requireStatus(t, revoke(a, a.sid), http.StatusNoContent)
	requireStatus(t, a.get("/backup/api/session"), http.StatusUnauthorized)
}

func TestEmptyDeviceListIsAnArray(t *testing.T) {
	e := newEnv(t)
	web := e.session("alice", 7, auth.KindWeb, "", true)
	require.Equal(t, "[]", rawField(t, web.get("/backup/api/devices"), "devices"))
}

func TestLogout(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	requireStatus(t, a.call("POST", "/backup/api/auth/logout", nil), http.StatusNoContent)
	requireStatus(t, a.get("/backup/api/session"), http.StatusUnauthorized)

	web := e.session("alice", 7, auth.KindWeb, "", true)
	hdr := map[string]string{"Cookie": auth.CookieSession + "=" + web.token, "Origin": testOrigin}
	out := e.do("POST", "/backup/api/auth/logout", nil, hdr)
	requireStatus(t, out, http.StatusNoContent)
	cleared := findCookie(out, auth.CookieSession)
	require.NotNil(t, cleared)
	require.Negative(t, cleared.MaxAge)
	requireStatus(t, e.do("GET", "/backup/api/session", nil, hdr), http.StatusUnauthorized)
}
