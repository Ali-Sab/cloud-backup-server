package auth

// Tests in this package must not use t.Parallel(): some change package vars.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const (
	testIssuer = "https://am.test"
	testOrigin = "https://cb.test"
	testPort   = 51234
	testDState = "desktopstate0001"
)

var (
	ctx               = context.Background()
	testKey, otherKey *rsa.PrivateKey
	testVerifier      = strings.Repeat("v", 43)
)

func TestMain(m *testing.M) {
	var err error
	if testKey, err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
		panic(err)
	}
	if otherKey, err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
		panic(err)
	}
	os.Exit(m.Run())
}

// ---- Tokens for tests ----

func signWith(method jwt.SigningMethod, key any, claims jwt.MapClaims) string {
	s, err := jwt.NewWithClaims(method, claims).SignedString(key)
	if err != nil {
		panic(err)
	}
	return s
}

// accessClaims gives valid claims. An override with a nil value removes that claim.
func accessClaims(over jwt.MapClaims) jwt.MapClaims {
	c := jwt.MapClaims{
		"iss": testIssuer, "aud": Audience, "exp": time.Now().Add(time.Hour).Unix(),
		"sub": "alice", "uid": 7, "admin": true,
	}
	for k, v := range over {
		if v == nil {
			delete(c, k)
		} else {
			c[k] = v
		}
	}
	return c
}

// mint signs with testKey. Signature checks use the real clock.
func mint(t *testing.T, claims jwt.MapClaims) string {
	t.Helper()
	return signWith(jwt.SigningMethodRS256, testKey, accessClaims(claims))
}

func logoutClaims(sub string, reason any) jwt.MapClaims {
	c := jwt.MapClaims{
		"iss": testIssuer, "sub": sub, "exp": time.Now().Add(5 * time.Minute).Unix(),
		"events": map[string]any{logoutEvent: map[string]any{}},
	}
	if reason != nil {
		c["reason"] = reason
	}
	return c
}

func mintLogout(t *testing.T, sub string, reason any, key *rsa.PrivateKey) string {
	t.Helper()
	return signWith(jwt.SigningMethodRS256, key, logoutClaims(sub, reason))
}

// ---- Fake clock ----

type fakeClock struct {
	mu   sync.Mutex
	wall time.Time
	mono time.Duration
}

func newFakeClock() *fakeClock {
	return &fakeClock{wall: time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC), mono: time.Hour}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.wall
}

func (c *fakeClock) Mono() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.mono
}

// Advance moves both clocks.
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.wall = c.wall.Add(d)
	c.mono += d
}

func (c *fakeClock) SetWall(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.wall = t
}

func (c *fakeClock) AdvanceMono(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.mono += d
}

func (c *fakeClock) ms() int64 { return c.Now().UnixMilli() }

// ---- Fake account-manager ----

type amCall struct {
	GrantType, ClientID, ClientSecret, Code, Verifier, RedirectURI, RefreshToken string
}

type fakeAM struct {
	srv *httptest.Server

	mu      sync.Mutex
	calls   []amCall
	sub     string
	uid     int64
	admin   bool
	n       int
	onToken func(amCall)
	respond func(amCall) (status int, body any)
}

func newFakeAM(t *testing.T) *fakeAM {
	t.Helper()
	am := &fakeAM{sub: "alice", uid: 7, admin: true}
	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
			w.WriteHeader(http.StatusUnsupportedMediaType)
			return
		}
		if err := r.ParseForm(); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f := r.PostForm
		call := amCall{
			GrantType: f.Get("grant_type"), ClientID: f.Get("client_id"), ClientSecret: f.Get("client_secret"),
			Code: f.Get("code"), Verifier: f.Get("code_verifier"), RedirectURI: f.Get("redirect_uri"),
			RefreshToken: f.Get("refresh_token"),
		}
		am.mu.Lock()
		am.calls = append(am.calls, call)
		hook, respond := am.onToken, am.respond
		am.mu.Unlock()
		if hook != nil {
			hook(call)
		}
		var status int
		var body any
		if respond != nil {
			status, body = respond(call)
		} else {
			status, body = am.ok()
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if s, isRaw := body.(string); isRaw {
			_, _ = io.WriteString(w, s)
			return
		}
		_ = json.NewEncoder(w).Encode(body)
	})
	am.srv = httptest.NewServer(mux)
	t.Cleanup(am.srv.Close)
	return am
}

// tokenBody builds a token answer with the next refresh token.
func (am *fakeAM) tokenBody(access string) map[string]any {
	am.mu.Lock()
	defer am.mu.Unlock()
	am.n++
	return map[string]any{
		"access_token": access, "token_type": "bearer", "expires_in": 3600,
		"refresh_token": fmt.Sprintf("rt-%d", am.n),
	}
}

func (am *fakeAM) access() string {
	am.mu.Lock()
	claims := accessClaims(jwt.MapClaims{"sub": am.sub, "uid": am.uid, "admin": am.admin})
	am.mu.Unlock()
	return signWith(jwt.SigningMethodRS256, testKey, claims)
}

// ok is the default 200 answer.
func (am *fakeAM) ok() (int, any) { return http.StatusOK, am.tokenBody(am.access()) }

func (am *fakeAM) setUser(sub string, uid int64, admin bool) {
	am.mu.Lock()
	defer am.mu.Unlock()
	am.sub, am.uid, am.admin = sub, uid, admin
}

func (am *fakeAM) setHook(f func(amCall)) {
	am.mu.Lock()
	defer am.mu.Unlock()
	am.onToken = f
}

func (am *fakeAM) setRespond(f func(amCall) (int, any)) {
	am.mu.Lock()
	defer am.mu.Unlock()
	am.respond = f
}

func (am *fakeAM) answer(status int, body any) {
	am.setRespond(func(amCall) (int, any) { return status, body })
}

func (am *fakeAM) allCalls() []amCall {
	am.mu.Lock()
	defer am.mu.Unlock()
	return append([]amCall(nil), am.calls...)
}

func (am *fakeAM) refreshCalls() []amCall {
	out := []amCall{}
	for _, c := range am.allCalls() {
		if c.GrantType == "refresh_token" {
			out = append(out, c)
		}
	}
	return out
}

// ---- Environment ----

type env struct {
	t   *testing.T
	o   *OAuth
	st  *store.Store
	am  *fakeAM
	clk *fakeClock
	cfg Config
	db  string // database file path
}

func newEnv(t *testing.T, opts ...func(*Config)) *env {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "db.sqlite")
	st, err := store.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	am := newFakeAM(t)
	cfg := Config{
		PublicOrigin: testOrigin, AuthorizeURL: "https://am.test/authorize", TokenURL: am.srv.URL + "/token",
		Issuer: testIssuer, ClientID: "cloud-backup", ClientSecret: "web-secret",
		DeviceClientID: "cloud-backup-device", DeviceClientSecret: "device-secret",
		AllowedUsers: []string{"friend"}, CookieSecure: true,
	}
	for _, f := range opts {
		f(&cfg)
	}
	e := &env{t: t, st: st, am: am, clk: newFakeClock(), cfg: cfg, db: dbPath}
	e.o = e.newOAuth()
	return e
}

// newOAuth builds one more OAuth on the same store, config and clocks, as a restart does.
func (e *env) newOAuth() *OAuth {
	o := New(e.cfg, e.st, StaticKey{&testKey.PublicKey})
	o.now = e.clk.Now
	o.mono = e.clk.Mono
	return o
}

// ---- Request helpers ----

func serve(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func findCookie(w *httptest.ResponseRecorder, name string) *http.Cookie {
	for _, c := range w.Result().Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func requireCleared(t *testing.T, w *httptest.ResponseRecorder, name, path string) {
	t.Helper()
	c := findCookie(w, name)
	require.NotNil(t, c, "%s must be cleared", name)
	require.Less(t, c.MaxAge, 0, "%s MaxAge", name)
	require.Equal(t, path, c.Path)
}

func location(t *testing.T, w *httptest.ResponseRecorder) *url.URL {
	t.Helper()
	require.Equal(t, http.StatusFound, w.Code, w.Body.String())
	u, err := url.Parse(w.Header().Get("Location"))
	require.NoError(t, err)
	return u
}

func requireJSONError(t *testing.T, w *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	require.Equal(t, status, w.Code, w.Body.String())
	require.JSONEq(t, `{"error":"`+code+`"}`, w.Body.String())
	require.Contains(t, w.Header().Get("Content-Type"), "application/json")
}

func (e *env) start(query url.Values) *httptest.ResponseRecorder {
	return serve(http.HandlerFunc(e.o.Start), httptest.NewRequest(http.MethodGet, "/backup/oauth/start?"+query.Encode(), nil))
}

func (e *env) callback(query url.Values, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, "/backup/oauth/callback?"+query.Encode(), nil)
	for _, c := range cookies {
		r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
	}
	return serve(http.HandlerFunc(e.o.Callback), r)
}

// signIn runs Start with query, then Callback with code c1, and returns the Callback response.
func (e *env) signIn(query url.Values) *httptest.ResponseRecorder {
	e.t.Helper()
	w := e.start(query)
	state := location(e.t, w).Query().Get("state")
	login := findCookie(w, CookieLogin)
	require.NotNil(e.t, login)
	return e.callback(url.Values{"code": {"c1"}, "state": {state}}, login)
}

func webSignIn(e *env) string {
	e.t.Helper()
	w := e.signIn(url.Values{})
	require.Equal(e.t, http.StatusFound, w.Code, w.Body.String())
	c := findCookie(w, CookieSession)
	require.NotNil(e.t, c)
	require.NotEmpty(e.t, c.Value)
	return c.Value
}

func deviceQuery(port int, verifier, name string) url.Values {
	return url.Values{
		"mode": {"device"}, "port": {fmt.Sprint(port)}, "state": {testDState},
		"challenge": {S256(verifier)}, "device_name": {name},
	}
}

func deviceStart(e *env, port int) (approveRaw, verifier string) {
	e.t.Helper()
	w := e.signIn(deviceQuery(port, testVerifier, "Laptop"))
	require.Equal(e.t, http.StatusOK, w.Code, w.Body.String())
	c := findCookie(w, CookieApprove)
	require.NotNil(e.t, c)
	require.NotEmpty(e.t, c.Value)
	return c.Value, testVerifier
}

// formGrant is the value of the hidden "grant" input for an approval cookie.
func formGrant(approveRaw string) string { return HashToken("approve-form:" + approveRaw) }

// approveOn posts the approval form as the page for approveRaw does.
// An empty origin or approveRaw leaves out the header or cookie.
func approveOn(o *OAuth, approveRaw, decision, origin string) *httptest.ResponseRecorder {
	return approveForm(o, approveRaw, url.Values{"decision": {decision}, "grant": {formGrant(approveRaw)}}, origin)
}

// approveForm posts any form body with the approval cookie.
func approveForm(o *OAuth, approveRaw string, form url.Values, origin string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/backup/oauth/device-approve", strings.NewReader(form.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if approveRaw != "" {
		r.AddCookie(&http.Cookie{Name: CookieApprove, Value: approveRaw})
	}
	return serve(http.HandlerFunc(o.DeviceApprove), r)
}

func approve(e *env, approveRaw, decision, origin string) *httptest.ResponseRecorder {
	return approveOn(e.o, approveRaw, decision, origin)
}

// allow approves the grant and returns the code from the loopback redirect.
func allow(e *env, approveRaw string) string {
	e.t.Helper()
	code := location(e.t, approve(e, approveRaw, "allow", testOrigin)).Query().Get("code")
	require.Len(e.t, code, 43)
	return code
}

func redeemBody(e *env, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/backup/api/auth/device/token", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	return serve(http.HandlerFunc(e.o.DeviceToken), r)
}

func redeem(e *env, code, verifier string) *httptest.ResponseRecorder {
	b, err := json.Marshal(map[string]string{"code": code, "code_verifier": verifier})
	require.NoError(e.t, err)
	return redeemBody(e, string(b))
}

type deviceTokenAnswer struct {
	Token      string `json:"token"`
	SessionID  int64  `json:"session_id"`
	Subject    string `json:"subject"`
	AccountID  string `json:"account_id"`
	DeviceName string `json:"device_name"`
}

func redeemOK(e *env, code, verifier string) deviceTokenAnswer {
	e.t.Helper()
	w := redeem(e, code, verifier)
	require.Equal(e.t, http.StatusOK, w.Code, w.Body.String())
	var a deviceTokenAnswer
	require.NoError(e.t, json.Unmarshal(w.Body.Bytes(), &a))
	require.Len(e.t, a.Token, 43)
	return a
}

func deviceSignIn(e *env) string {
	e.t.Helper()
	approveRaw, verifier := deviceStart(e, testPort)
	return redeemOK(e, allow(e, approveRaw), verifier).Token
}

// protectedBy wraps a handler that answers 200 with the principal as JSON.
func protectedBy(o *OAuth) http.Handler {
	return o.RequireSession(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := PrincipalFrom(r.Context())
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		_ = json.NewEncoder(w).Encode(p)
	}))
}

func protected(e *env) http.Handler { return protectedBy(e.o) }

func bearerReq(method, tok string) *http.Request {
	r := httptest.NewRequest(method, "/backup/api/x", nil)
	r.Header.Set("Authorization", "Bearer "+tok)
	return r
}

func cookieReq(method, raw, origin string) *http.Request {
	r := httptest.NewRequest(method, "/backup/api/x", nil)
	r.AddCookie(&http.Cookie{Name: CookieSession, Value: raw})
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	return r
}

func bearerGet(e *env, tok string) *httptest.ResponseRecorder {
	return serve(protected(e), bearerReq(http.MethodGet, tok))
}

func cookieGet(e *env, raw string) *httptest.ResponseRecorder {
	return serve(protected(e), cookieReq(http.MethodGet, raw, ""))
}

func getSession(e *env, raw string) (*store.Session, error) {
	return e.st.GetSessionByTokenHash(ctx, HashToken(raw), e.clk.ms())
}

func mustSession(e *env, raw string) *store.Session {
	e.t.Helper()
	s, err := getSession(e, raw)
	require.NoError(e.t, err)
	return s
}

func backchannelOn(o *OAuth, form url.Values) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/backup/oauth/backchannel-logout", strings.NewReader(form.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return serve(http.HandlerFunc(o.Backchannel), r)
}

func backchannel(e *env, token string) *httptest.ResponseRecorder {
	return backchannelOn(e.o, url.Values{"logout_token": {token}})
}

func checks(e *env) []store.SessionCheck {
	e.t.Helper()
	list, err := e.st.ListSessionChecks(ctx, 1000)
	require.NoError(e.t, err)
	return list
}

// queryValue reads one value from the database directly, past the store.
func queryValue[T any](e *env, query string, args ...any) T {
	e.t.Helper()
	db, err := sql.Open("sqlite", "file:"+e.db+"?_pragma=busy_timeout(5000)")
	require.NoError(e.t, err)
	defer db.Close()
	var v T
	require.NoError(e.t, db.QueryRow(query, args...).Scan(&v))
	return v
}

// rowCount reads the database directly: the store has no call that lists device grants.
func rowCount(e *env, table string) int {
	e.t.Helper()
	return queryValue[int](e, "SELECT COUNT(*) FROM "+table)
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func captureLog(t *testing.T) *syncBuffer {
	t.Helper()
	buf := &syncBuffer{}
	prev := log.Writer()
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(prev) })
	return buf
}

// ---- Keys ----

func jwk(pub *rsa.PublicKey, use string) map[string]any {
	k := map[string]any{
		"kty": "RSA",
		"n":   base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
		"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(pub.E)).Bytes()),
	}
	if use != "" {
		k["use"] = use
	}
	return k
}

func jwks(t *testing.T, keys ...map[string]any) string {
	t.Helper()
	if keys == nil {
		keys = []map[string]any{}
	}
	b, err := json.Marshal(map[string]any{"keys": keys})
	require.NoError(t, err)
	return string(b)
}

func requireSameKey(t *testing.T, want, got *rsa.PublicKey) {
	t.Helper()
	require.NotNil(t, got)
	require.True(t, want.Equal(got), "wrong public key")
}

func TestStaticKey(t *testing.T) {
	require.Same(t, &testKey.PublicKey, StaticKey{&testKey.PublicKey}.PublicKey())
}

func TestParseJWKS(t *testing.T) {
	for _, use := range []string{"sig", ""} {
		got, err := parseJWKS(strings.NewReader(jwks(t, jwk(&testKey.PublicKey, use))))
		require.NoError(t, err)
		requireSameKey(t, &testKey.PublicKey, got)
	}
}

func TestParseJWKSSkipsUnusableKeys(t *testing.T) {
	enc := jwk(&otherKey.PublicKey, "enc")
	badE := jwk(&otherKey.PublicKey, "sig")
	badE["e"] = base64.RawURLEncoding.EncodeToString([]byte{1})
	badN := jwk(&otherKey.PublicKey, "sig")
	badN["n"] = "!!!"
	zeroN := jwk(&otherKey.PublicKey, "sig")
	zeroN["n"] = ""
	ec := map[string]any{"kty": "EC", "crv": "P-256", "x": "AA", "y": "AA"}

	got, err := parseJWKS(strings.NewReader(jwks(t, ec, enc, badE, badN, zeroN, jwk(&testKey.PublicKey, "sig"))))
	require.NoError(t, err)
	requireSameKey(t, &testKey.PublicKey, got)
}

func TestParseJWKSErrors(t *testing.T) {
	hugeE := jwk(&testKey.PublicKey, "sig")
	hugeE["e"] = base64.RawURLEncoding.EncodeToString([]byte{1, 0, 0, 0, 0, 1})
	for name, body := range map[string]string{
		"EC only":  jwks(t, map[string]any{"kty": "EC", "crv": "P-256", "x": "AA", "y": "AA"}),
		"no keys":  `{"keys":[]}`,
		"bad JSON": `{"keys":[`,
		"huge e":   jwks(t, hugeE),
	} {
		t.Run(name, func(t *testing.T) {
			got, err := parseJWKS(strings.NewReader(body))
			require.Error(t, err)
			require.Nil(t, got)
		})
	}
}

func TestNewJWKSProvider(t *testing.T) {
	body := jwks(t, jwk(&testKey.PublicKey, "sig"))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)

	p, err := NewJWKSProvider(srv.URL, 1, time.Millisecond)
	require.NoError(t, err)
	requireSameKey(t, &testKey.PublicKey, p.PublicKey())
}

func TestNewJWKSProviderRetries(t *testing.T) {
	body := jwks(t, jwk(&testKey.PublicKey, "sig"))
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if hits.Add(1) == 1 {
			w.WriteHeader(http.StatusInternalServerError)
		}
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)

	p, err := NewJWKSProvider(srv.URL, 3, time.Millisecond)
	require.NoError(t, err)
	requireSameKey(t, &testKey.PublicKey, p.PublicKey())
	require.Equal(t, int32(2), hits.Load(), "a non-200 answer is a failure, even with a good body")
}

func TestNewJWKSProviderGivesUp(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)

	p, err := NewJWKSProvider(srv.URL, 2, time.Millisecond)
	require.Error(t, err)
	require.Contains(t, err.Error(), srv.URL)
	require.Nil(t, p)
	require.Equal(t, int32(2), hits.Load())
}

// ---- Access and logout tokens ----

func verify(tok string) (*Claims, error) {
	return VerifyAccessToken(tok, StaticKey{&testKey.PublicKey}, testIssuer, Audience)
}

func TestVerifyAccessToken(t *testing.T) {
	c, err := verify(mint(t, nil))
	require.NoError(t, err)
	require.Equal(t, &Claims{Subject: "alice", UID: 7, Admin: true}, c)

	for name, admin := range map[string]any{"missing": nil, "string": "true", "number": 1} {
		c, err = verify(mint(t, jwt.MapClaims{"admin": admin}))
		require.NoError(t, err, name)
		require.False(t, c.Admin, name)
	}
}

func TestVerifyAccessTokenRejects(t *testing.T) {
	hs := signWith(jwt.SigningMethodHS256, []byte("secret"), accessClaims(nil))
	none := signWith(jwt.SigningMethodNone, jwt.UnsafeAllowNoneSignatureType, accessClaims(nil))
	cases := map[string]string{
		"uid missing":    mint(t, jwt.MapClaims{"uid": nil}),
		"uid zero":       mint(t, jwt.MapClaims{"uid": 0}),
		"uid negative":   mint(t, jwt.MapClaims{"uid": -1}),
		"uid fraction":   mint(t, jwt.MapClaims{"uid": 1.5}),
		"uid string":     mint(t, jwt.MapClaims{"uid": "7"}),
		"uid too large":  mint(t, jwt.MapClaims{"uid": float64(1 << 54)}),
		"wrong aud":      mint(t, jwt.MapClaims{"aud": "pi-health"}),
		"no aud":         mint(t, jwt.MapClaims{"aud": nil}),
		"wrong iss":      mint(t, jwt.MapClaims{"iss": "https://evil.test"}),
		"no iss":         mint(t, jwt.MapClaims{"iss": nil}),
		"expired":        mint(t, jwt.MapClaims{"exp": time.Now().Add(-time.Minute).Unix()}),
		"no exp":         mint(t, jwt.MapClaims{"exp": nil}),
		"sub missing":    mint(t, jwt.MapClaims{"sub": nil}),
		"sub empty":      mint(t, jwt.MapClaims{"sub": ""}),
		"sub not string": mint(t, jwt.MapClaims{"sub": 7}),
		"HS256":          hs,
		"alg none":       none,
		"RS512":          signWith(jwt.SigningMethodRS512, testKey, accessClaims(nil)),
		"other key":      signWith(jwt.SigningMethodRS256, otherKey, accessClaims(nil)),
		"garbage":        "not.a.token",
		"empty":          "",
	}
	for name, tok := range cases {
		t.Run(name, func(t *testing.T) {
			c, err := verify(tok)
			require.Error(t, err)
			require.Nil(t, c)
		})
	}
	t.Run("nil key", func(t *testing.T) {
		_, err := VerifyAccessToken(mint(t, nil), StaticKey{nil}, testIssuer, Audience)
		require.Error(t, err)
	})
}

// SEC-5: an empty expected value must not switch the check off.
func TestVerifyAccessTokenFailsClosedOnEmptyConfig(t *testing.T) {
	keys := StaticKey{&testKey.PublicKey}
	for _, tc := range []struct {
		name, tok, issuer, audience string
	}{
		{"empty issuer, foreign iss", mint(t, jwt.MapClaims{"iss": "https://evil.test"}), "", Audience},
		{"empty issuer, no iss", mint(t, jwt.MapClaims{"iss": nil}), "", Audience},
		{"empty issuer, empty iss", mint(t, jwt.MapClaims{"iss": ""}), "", Audience},
		{"empty issuer, good token", mint(t, nil), "", Audience},
		{"empty audience, foreign aud", mint(t, jwt.MapClaims{"aud": "pi-health"}), testIssuer, ""},
		{"empty audience, no aud", mint(t, jwt.MapClaims{"aud": nil}), testIssuer, ""},
		{"empty audience, good token", mint(t, nil), testIssuer, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, err := VerifyAccessToken(tc.tok, keys, tc.issuer, tc.audience)
			require.Error(t, err)
			require.Nil(t, c)
		})
	}
}

func TestVerifyLogoutTokenFailsClosedOnEmptyIssuer(t *testing.T) {
	for name, iss := range map[string]any{"good": testIssuer, "foreign": "https://evil.test", "empty": "", "absent": nil} {
		t.Run(name, func(t *testing.T) {
			c := logoutClaims("alice", "logout")
			if iss == nil {
				delete(c, "iss")
			} else {
				c["iss"] = iss
			}
			_, _, err := VerifyLogoutToken(signWith(jwt.SigningMethodRS256, testKey, c), StaticKey{&testKey.PublicKey}, "")
			require.Error(t, err)
		})
	}
}

func TestVerifyLogoutToken(t *testing.T) {
	keys := StaticKey{&testKey.PublicKey}
	for _, tc := range []struct {
		name   string
		reason any
		want   string
	}{{"logout", "logout", "logout"}, {"absent", nil, ""}, {"not a string", 5, ""}, {"unknown", "x", "x"}} {
		t.Run(tc.name, func(t *testing.T) {
			sub, reason, err := VerifyLogoutToken(mintLogout(t, "alice", tc.reason, testKey), keys, testIssuer)
			require.NoError(t, err)
			require.Equal(t, "alice", sub)
			require.Equal(t, tc.want, reason)
		})
	}
}

func TestVerifyLogoutTokenRejects(t *testing.T) {
	with := func(key string, v any) string {
		c := logoutClaims("alice", "logout")
		if v == nil {
			delete(c, key)
		} else {
			c[key] = v
		}
		return signWith(jwt.SigningMethodRS256, testKey, c)
	}
	cases := map[string]string{
		"no events":      with("events", nil),
		"other event":    with("events", map[string]any{"http://example.test/other": map[string]any{}}),
		"wrong iss":      with("iss", "https://evil.test"),
		"expired":        with("exp", time.Now().Add(-time.Minute).Unix()),
		"no exp":         with("exp", nil),
		"missing sub":    with("sub", nil),
		"empty sub":      with("sub", ""),
		"other key":      mintLogout(t, "alice", "logout", otherKey),
		"HS256":          signWith(jwt.SigningMethodHS256, []byte("secret"), logoutClaims("alice", "logout")),
		"access token":   mint(t, nil),
		"not even a JWT": "x",
	}
	for name, tok := range cases {
		t.Run(name, func(t *testing.T) {
			_, _, err := VerifyLogoutToken(tok, StaticKey{&testKey.PublicKey}, testIssuer)
			require.Error(t, err)
		})
	}
	t.Run("nil key", func(t *testing.T) {
		_, _, err := VerifyLogoutToken(mintLogout(t, "alice", "logout", testKey), StaticKey{nil}, testIssuer)
		require.Error(t, err)
	})
}

func TestNewTokenAndHash(t *testing.T) {
	raw, hash, err := NewToken()
	require.NoError(t, err)
	require.Len(t, raw, 43)
	b, err := base64.RawURLEncoding.DecodeString(raw)
	require.NoError(t, err)
	require.Len(t, b, 32)
	require.Equal(t, HashToken(raw), hash)
	sum := sha256.Sum256([]byte(raw))
	require.Equal(t, hex.EncodeToString(sum[:]), hash)

	raw2, hash2, err := NewToken()
	require.NoError(t, err)
	require.NotEqual(t, raw, raw2)
	require.NotEqual(t, hash, hash2)
}

func TestS256(t *testing.T) {
	require.Equal(t, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
		S256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
}

// ---- Config, context, limiter ----

func TestConfigRedirectURIAndCreds(t *testing.T) {
	c := Config{PublicOrigin: testOrigin, ClientID: "w", ClientSecret: "ws", DeviceClientID: "d", DeviceClientSecret: "ds"}
	require.Equal(t, "https://cb.test/backup/oauth/callback", c.RedirectURI())
	for kind, want := range map[string][2]string{
		KindDevice: {"d", "ds"}, KindWeb: {"w", "ws"}, "": {"w", "ws"}, "other": {"w", "ws"},
	} {
		id, secret := c.creds(kind)
		require.Equal(t, want, [2]string{id, secret}, "kind %q", kind)
	}
}

func TestPrincipalContext(t *testing.T) {
	_, ok := PrincipalFrom(ctx)
	require.False(t, ok)
	p := Principal{UserID: 1, SessionID: 2, Subject: "alice", Kind: KindDevice, DeviceName: "Laptop"}
	got, ok := PrincipalFrom(WithPrincipal(ctx, p))
	require.True(t, ok)
	require.Equal(t, p, got)
}

func TestLimiter(t *testing.T) {
	t0 := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
	l := newLimiter(60, 2)
	require.True(t, l.allow(t0))
	require.True(t, l.allow(t0))
	require.False(t, l.allow(t0))
	require.False(t, l.allow(t0.Add(500*time.Millisecond)), "half a token is not enough")
	require.True(t, l.allow(t0.Add(time.Second)))
	require.False(t, l.allow(t0.Add(time.Second)))

	later := t0.Add(time.Hour)
	require.True(t, l.allow(later))
	require.True(t, l.allow(later))
	require.False(t, l.allow(later), "the bucket holds at most the burst")
}

func TestLimiterClockStepBackAddsNothingAndTakesNothing(t *testing.T) {
	t0 := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
	l := newLimiter(60, 3)
	require.True(t, l.allow(t0))
	back := t0.Add(-time.Hour)
	require.True(t, l.allow(back), "a negative elapsed time must not drain the bucket")
	require.True(t, l.allow(back))
	require.False(t, l.allow(back))
}
