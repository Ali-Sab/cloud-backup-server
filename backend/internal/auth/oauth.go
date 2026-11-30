package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

type Config struct {
	PublicOrigin       string // "https://host", no trailing slash
	AuthorizeURL       string // full AM /authorize URL (browser-facing)
	TokenURL           string // full AM /token URL (internal)
	Issuer             string
	ClientID           string // web client "cloud-backup"
	ClientSecret       string
	DeviceClientID     string // desktop client "cloud-backup-device"
	DeviceClientSecret string
	AllowedUsers       []string
	CookieSecure       bool
}

func (c Config) RedirectURI() string { return c.PublicOrigin + PathCallback }

// creds returns the device client for kind "device", else the web client.
func (c Config) creds(kind string) (id, secret string) {
	if kind == KindDevice {
		return c.DeviceClientID, c.DeviceClientSecret
	}
	return c.ClientID, c.ClientSecret
}

type Principal struct {
	UserID, SessionID         int64
	Subject, Kind, DeviceName string
}

type OAuth struct {
	cfg          Config
	st           *store.Store
	keys         KeyProvider
	http         *http.Client
	startLimiter *limiter             // Start
	tokenLimiter *limiter             // DeviceToken, so a flood on one endpoint does not block the other
	now          func() time.Time     // wall clock; stamps in the DB
	mono         func() time.Duration // monotonic time since New
	loginKey     []byte               // HMAC key for cb_login; random per process
	checkEvery   time.Duration        // interval of RunSessionChecks; CheckEvery unless a test changes it
	mu           sync.Mutex
	sessChecked  map[int64]time.Duration // session ID -> mono time of the AM request behind its last good check
	grantChecked map[int64]time.Duration // device grant ID -> mono time of its code exchange
	// revokeMu orders sign-ins against back-channel notices. Lock order: revokeMu, then mu.
	revokeMu   sync.Mutex
	revokedAll map[string]time.Duration // subject -> mono time of a notice that ends all sessions
	revokedWeb map[string]time.Duration // subject -> mono time of a "logout" notice
	// revokeSeam is a test hook, nil outside tests. It runs while revokeMu is held:
	// "checked" after the revoke check, "created" after the row is created.
	revokeSeam func(step string)
}

// signInCancelled is shown when a notice ended the sign-in while it was in progress.
const signInCancelled = "Sign-in was cancelled. Please sign in again."

const (
	CookieSession    = "cb_session" // Path /backup/
	CookieLogin      = "cb_login"   // Path /backup/oauth/
	CookieApprove    = "cb_approve" // Path /backup/oauth/
	KindWeb          = "web"
	KindDevice       = "device"
	WebSessionTTL    = 7 * 24 * time.Hour
	DeviceSessionTTL = 180 * 24 * time.Hour
	LoginTTL         = 10 * time.Minute // cb_login, cb_approve and pending grant
	CodeTTL          = 2 * time.Minute  // approved device code
	TouchEvery       = time.Hour
)

// URL paths of the app and its sign-in pages. The cookie paths and the router use them.
const (
	PathBase          = "/backup/"
	PathOAuth         = PathBase + "oauth/"
	PathStart         = PathOAuth + "start"
	PathCallback      = PathOAuth + "callback"
	PathDeviceApprove = PathOAuth + "device-approve"
)

var (
	deviceStateRe = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)
	challengeRe   = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	codeRe        = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	verifierRe    = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)
)

// principalKey is the context key for the Principal set by RequireSession.
type principalKey struct{}

func New(cfg Config, st *store.Store, keys KeyProvider) *OAuth {
	start := time.Now()
	loginKey := make([]byte, 32)
	// A failure here means the system has no entropy source, so the process must not run.
	if _, err := rand.Read(loginKey); err != nil {
		panic(err)
	}
	return &OAuth{
		cfg:          cfg,
		st:           st,
		keys:         keys,
		http:         &http.Client{Timeout: 15 * time.Second},
		startLimiter: newLimiter(60, 20),
		tokenLimiter: newLimiter(60, 20),
		now:          time.Now,
		mono:         func() time.Duration { return time.Since(start) },
		loginKey:     loginKey,
		checkEvery:   CheckEvery,
		sessChecked:  map[int64]time.Duration{},
		grantChecked: map[int64]time.Duration{},
		revokedAll:   map[string]time.Duration{},
		revokedWeb:   map[string]time.Duration{},
	}
}

// Prepare clears the check state of a previous run. Sessions then need a fresh AM check.
func (o *OAuth) Prepare(ctx context.Context) error {
	if err := o.st.ResetAuthChecks(ctx); err != nil {
		return err
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.sessChecked = map[int64]time.Duration{}
	o.grantChecked = map[int64]time.Duration{}
	return nil
}

// MarkChecked records a good AM check of a session made outside a pass.
func (o *OAuth) MarkChecked(ctx context.Context, sessionID int64) error {
	if err := o.st.MarkSessionChecked(ctx, sessionID, o.now().UnixMilli()); err != nil {
		return err
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.sessChecked[sessionID] = o.mono()
	return nil
}

// fresh reports whether the last good AM check of s is recent enough to serve requests.
// Both the wall clock and the monotonic clock must agree, so a clock step cannot extend it.
func (o *OAuth) fresh(s *store.Session) bool {
	nowMs := o.now().UnixMilli()
	if nowMs-s.AMCheckedAt > CheckDeadline.Milliseconds() {
		return false
	}
	if s.AMCheckedAt > nowMs+FutureSkew.Milliseconds() {
		return false
	}
	o.mu.Lock()
	m, ok := o.sessChecked[s.ID]
	o.mu.Unlock()
	if !ok {
		return false
	}
	return o.mono()-m <= CheckDeadline
}

func (o *OAuth) Start(w http.ResponseWriter, r *http.Request) {
	pageHeaders(w)
	if !o.startLimiter.allow(o.now()) {
		renderMessage(w, http.StatusTooManyRequests, "Too many sign-in attempts. Try again in a minute.")
		return
	}
	q := r.URL.Query()
	mode := q.Get("mode")
	if mode == "" {
		mode = KindWeb
	}
	ls := loginState{M: mode}
	if mode == KindDevice {
		// Atoi returns 0 on error, and the port check rejects 0.
		port, _ := strconv.Atoi(q.Get("port"))
		name, _ := cleanDeviceName(q.Get("device_name"))
		ls.P, ls.DS, ls.C, ls.N = port, q.Get("state"), q.Get("challenge"), name
	}
	if !loginFieldsOK(ls) {
		renderMessage(w, http.StatusBadRequest, "Invalid sign-in request.")
		return
	}

	// One read: 16 bytes for the AM state, 32 for the PKCE verifier.
	var rnd [48]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
		return
	}
	ls.S = hex.EncodeToString(rnd[:16])
	ls.V = base64.RawURLEncoding.EncodeToString(rnd[16:])

	enc, err := json.Marshal(ls)
	if err != nil {
		renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
		return
	}
	o.setCookie(w, CookieLogin, o.signLogin(enc), PathOAuth, int(LoginTTL.Seconds()))

	id, _ := o.cfg.creds(mode)
	authz := url.Values{
		"response_type":         {"code"},
		"client_id":             {id},
		"redirect_uri":          {o.cfg.RedirectURI()},
		"code_challenge":        {S256(ls.V)},
		"code_challenge_method": {"S256"},
		"state":                 {ls.S},
	}
	http.Redirect(w, r, o.cfg.AuthorizeURL+"?"+authz.Encode(), http.StatusFound)
}

func (o *OAuth) Callback(w http.ResponseWriter, r *http.Request) {
	pageHeaders(w)
	o.setCookie(w, CookieLogin, "", PathOAuth, -1)
	q := r.URL.Query()
	if q.Get("error") != "" {
		renderMessage(w, http.StatusForbidden, "Sign-in was cancelled.")
		return
	}

	ls, code, ok := o.loginFromRequest(r)
	if !ok {
		renderMessage(w, http.StatusBadRequest, "Sign-in expired. Try again.")
		return
	}

	// Taken before the exchange: the AM check is stamped with the time the request was sent.
	sentWall := o.now().UnixMilli()
	sentMono := o.mono()

	status, tok, decodeErr, err := o.postToken(r.Context(), ls.M, url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {o.cfg.RedirectURI()},
		"code_verifier": {ls.V},
	})
	if err != nil {
		renderMessage(w, http.StatusBadGateway, "Sign-in failed.")
		return
	}
	if status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "900")
		renderMessage(w, http.StatusServiceUnavailable, "account-manager is limiting sign-ins. Try again in 15 minutes.")
		return
	}
	if status != http.StatusOK || decodeErr != nil || tok.AccessToken == "" || tok.RefreshToken == "" {
		renderMessage(w, http.StatusBadGateway, "Sign-in failed.")
		return
	}

	claims, err := VerifyAccessToken(tok.AccessToken, o.keys, o.cfg.Issuer, Audience)
	if err != nil {
		renderMessage(w, http.StatusBadGateway, "Sign-in failed.")
		return
	}
	if !o.allowed(claims) {
		renderMessage(w, http.StatusForbidden, "This account cannot use Cloud Backup.")
		return
	}

	now := o.now()
	u, err := o.st.UpsertUser(r.Context(), claims.Subject, claims.UID, now.UnixMilli())
	if err != nil {
		renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
		return
	}

	in := signedIn{
		userID: u.ID, subject: claims.Subject, refreshToken: tok.RefreshToken,
		sentWall: sentWall, sentMono: sentMono, now: now,
	}
	if ls.M == KindWeb {
		o.finishWebSignIn(w, r, in)
		return
	}
	o.finishDeviceSignIn(w, r, ls, in)
}

// signedIn is a completed AM sign-in, ready to be stored.
type signedIn struct {
	userID                int64
	subject, refreshToken string
	sentWall              int64
	sentMono              time.Duration
	now                   time.Time
}

// loginFromRequest reads and verifies the cb_login cookie and returns the AM code. ok is false
// unless the cookie MAC, the fields and the state all match.
func (o *OAuth) loginFromRequest(r *http.Request) (ls loginState, code string, ok bool) {
	q := r.URL.Query()
	if c, err := r.Cookie(CookieLogin); err == nil {
		// No field is used until the MAC is verified.
		if raw, signed := o.openLogin(c.Value); signed && json.Unmarshal(raw, &ls) == nil {
			ok = ls.S != "" && loginFieldsOK(ls) &&
				subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(ls.S)) == 1
		}
	}
	code = q.Get("code")
	return ls, code, ok && code != ""
}

// postToken sends a form to the AM token endpoint with the client credentials of kind. The
// body is decoded up to maxBodyBytes. err covers building and sending the request only.
func (o *OAuth) postToken(ctx context.Context, kind string, form url.Values) (status int, tok tokenResponse, decodeErr, err error) {
	id, secret := o.cfg.creds(kind)
	form.Set("client_id", id)
	form.Set("client_secret", secret)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.cfg.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return 0, tokenResponse{}, nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := o.http.Do(req)
	if err != nil {
		return 0, tokenResponse{}, nil, err
	}
	defer resp.Body.Close()
	decodeErr = json.NewDecoder(io.LimitReader(resp.Body, maxBodyBytes)).Decode(&tok)
	return resp.StatusCode, tok, decodeErr, nil
}

// finishWebSignIn stores the web session and sets its cookie. revokeMu is released before the
// response is written.
func (o *OAuth) finishWebSignIn(w http.ResponseWriter, r *http.Request, in signedIn) {
	raw, hash, err := NewToken()
	if err != nil {
		renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
		return
	}
	cancelled, err := func() (bool, error) {
		o.revokeMu.Lock()
		defer o.revokeMu.Unlock()
		if o.revokedSince(in.subject, in.sentMono, true) {
			return true, nil
		}
		o.seam("checked")
		s, err := o.st.CreateSession(r.Context(), in.userID, KindWeb, "", hash, in.refreshToken,
			in.sentWall, in.now.UnixMilli(), in.now.Add(WebSessionTTL).UnixMilli())
		if err != nil {
			return false, err
		}
		o.seam("created")
		o.mu.Lock()
		o.sessChecked[s.ID] = in.sentMono
		o.mu.Unlock()
		return false, nil
	}()
	if err != nil {
		renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
		return
	}
	if cancelled {
		renderMessage(w, http.StatusForbidden, signInCancelled)
		return
	}
	o.setCookie(w, CookieSession, raw, PathBase, int(WebSessionTTL.Seconds()))
	http.Redirect(w, r, PathBase, http.StatusFound)
}

// finishDeviceSignIn stores the device grant and shows the approval page. revokeMu is released
// before the response is written.
func (o *OAuth) finishDeviceSignIn(w http.ResponseWriter, r *http.Request, ls loginState, in signedIn) {
	approveRaw, approveHash, err := NewToken()
	if err != nil {
		renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
		return
	}
	cancelled, err := func() (bool, error) {
		o.revokeMu.Lock()
		defer o.revokeMu.Unlock()
		if o.revokedSince(in.subject, in.sentMono, false) {
			return true, nil
		}
		o.seam("checked")
		grantID, err := o.st.CreateDeviceGrant(r.Context(), store.DeviceGrant{
			UserID: in.userID, Challenge: ls.C, DeviceName: ls.N, Port: ls.P, DState: ls.DS,
			AMRefreshToken: in.refreshToken, AMCheckedAt: in.sentWall, ExpiresAt: in.now.Add(LoginTTL).UnixMilli(),
		}, approveHash)
		if err != nil {
			return false, err
		}
		o.seam("created")
		o.mu.Lock()
		o.grantChecked[grantID] = in.sentMono
		o.mu.Unlock()
		return false, nil
	}()
	if err != nil {
		renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
		return
	}
	if cancelled {
		renderMessage(w, http.StatusForbidden, signInCancelled)
		return
	}
	o.setCookie(w, CookieApprove, approveRaw, PathOAuth, int(LoginTTL.Seconds()))
	renderApprove(w, ls.P, approvePage{DeviceName: ls.N, Subject: in.subject, Grant: approveGrant(approveRaw)})
}

// seam is a test hook. It runs while revokeMu is held and does nothing outside tests.
func (o *OAuth) seam(step string) {
	if o.revokeSeam != nil {
		o.revokeSeam(step)
	}
}

// loopbackOrigin is the origin of the desktop app's loopback listener on port.
func loopbackOrigin(port int) string { return "http://127.0.0.1:" + strconv.Itoa(port) }

func (o *OAuth) DeviceApprove(w http.ResponseWriter, r *http.Request) {
	pageHeaders(w)
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	// The Origin header must match exactly. A missing header or "null" fails the check.
	if !o.sameOrigin(r) {
		renderMessage(w, http.StatusForbidden, "Request rejected.")
		return
	}
	c, cookieErr := r.Cookie(CookieApprove)
	o.setCookie(w, CookieApprove, "", PathOAuth, -1)
	if cookieErr != nil || c.Value == "" {
		renderMessage(w, http.StatusBadRequest, "Sign-in expired. Try again.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	if err := r.ParseForm(); err != nil {
		renderMessage(w, http.StatusBadRequest, "Invalid sign-in request.")
		return
	}
	// Only the approval page holds the grant, so a form posted from elsewhere fails here.
	if subtle.ConstantTimeCompare([]byte(r.PostForm.Get("grant")), []byte(approveGrant(c.Value))) != 1 {
		renderMessage(w, http.StatusForbidden, "Request rejected.")
		return
	}
	approveHash := HashToken(c.Value)
	nowMs := o.now().UnixMilli()

	switch r.PostForm.Get("decision") {
	case "allow":
		codeRaw, codeHash, err := NewToken()
		if err != nil {
			renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
			return
		}
		g, err := o.st.ApproveDeviceGrant(r.Context(), approveHash, codeHash, nowMs, o.now().Add(CodeTTL).UnixMilli())
		if errors.Is(err, store.ErrNotFound) {
			renderMessage(w, http.StatusBadRequest, "Sign-in expired. Try again.")
			return
		}
		if err != nil {
			renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
			return
		}
		http.Redirect(w, r, loopbackOrigin(g.Port)+"/callback?"+
			url.Values{"code": {codeRaw}, "state": {g.DState}}.Encode(), http.StatusFound)
	case "deny":
		g, err := o.st.DenyDeviceGrant(r.Context(), approveHash, nowMs)
		if errors.Is(err, store.ErrNotFound) {
			renderMessage(w, http.StatusBadRequest, "Sign-in expired. Try again.")
			return
		}
		if err != nil {
			renderMessage(w, http.StatusInternalServerError, "Sign-in failed.")
			return
		}
		o.mu.Lock()
		delete(o.grantChecked, g.ID)
		o.mu.Unlock()
		http.Redirect(w, r, loopbackOrigin(g.Port)+"/callback?"+
			url.Values{"error": {"access_denied"}, "state": {g.DState}}.Encode(), http.StatusFound)
	default:
		renderMessage(w, http.StatusBadRequest, "Invalid sign-in request.")
	}
}

func (o *OAuth) DeviceToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "invalid_request"})
		return
	}
	if !o.tokenLimiter.allow(o.now()) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "slow_down"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var req struct {
		Code         string `json:"code"`
		CodeVerifier string `json:"code_verifier"`
	}
	if err := dec.Decode(&req); err != nil || !codeRe.MatchString(req.Code) || !verifierRe.MatchString(req.CodeVerifier) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return
	}

	status, body := o.redeemDevice(r.Context(), req.Code, req.CodeVerifier, o.now().UnixMilli())
	writeJSON(w, status, body)
}

// redeemDevice takes the grant and creates its session. It returns the status and the body.
// revokeMu spans the take and the create, so a notice either ends this redeem or finds the new
// session. It is never held during an AM call.
func (o *OAuth) redeemDevice(ctx context.Context, code, verifier string, nowMs int64) (int, any) {
	o.revokeMu.Lock()
	defer o.revokeMu.Unlock()
	invalid := map[string]string{"error": "invalid_grant"}
	serverErr := map[string]string{"error": "server_error"}

	g, err := o.st.TakeDeviceGrantByCode(ctx, HashToken(code), nowMs)
	if errors.Is(err, store.ErrNotFound) {
		return http.StatusBadRequest, invalid
	}
	if err != nil {
		return http.StatusInternalServerError, serverErr
	}
	// The grant is consumed even on a wrong verifier, so each code allows one guess.
	if subtle.ConstantTimeCompare([]byte(S256(verifier)), []byte(g.Challenge)) != 1 {
		o.forgetGrant(g.ID)
		return http.StatusBadRequest, invalid
	}

	// The subject is read from the user row now, so a rename since the exchange is seen.
	sub, err := o.st.UserSubject(ctx, g.UserID)
	if err != nil {
		o.forgetGrant(g.ID)
		return http.StatusInternalServerError, serverErr
	}
	o.mu.Lock()
	m, ok := o.grantChecked[g.ID]
	o.mu.Unlock()
	if !ok || o.revokedSince(sub, m, false) {
		o.forgetGrant(g.ID)
		return http.StatusBadRequest, invalid
	}
	o.seam("checked")

	raw, hash, err := NewToken()
	if err != nil {
		o.forgetGrant(g.ID)
		return http.StatusInternalServerError, serverErr
	}
	s, err := o.st.CreateSession(ctx, g.UserID, KindDevice, g.DeviceName, hash, g.AMRefreshToken,
		g.AMCheckedAt, nowMs, nowMs+DeviceSessionTTL.Milliseconds())
	if err != nil {
		o.forgetGrant(g.ID)
		return http.StatusInternalServerError, serverErr
	}
	o.seam("created")
	// Move the exchange stamp to the new session. Without one, the checker picks the session up.
	o.mu.Lock()
	o.sessChecked[s.ID] = m
	delete(o.grantChecked, g.ID)
	o.mu.Unlock()

	return http.StatusOK, map[string]any{
		"token": raw, "session_id": s.ID, "subject": s.Subject, "device_name": s.DeviceName,
	}
}

// forgetGrant drops the exchange stamp of a grant that can no longer be redeemed.
func (o *OAuth) forgetGrant(id int64) {
	o.mu.Lock()
	delete(o.grantChecked, id)
	o.mu.Unlock()
}

func (o *OAuth) Logout(w http.ResponseWriter, r *http.Request) {
	p, ok := PrincipalFrom(r.Context())
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	// A session that is already gone counts as logged out.
	if err := o.st.DeleteSession(r.Context(), p.UserID, p.SessionID); err != nil && !errors.Is(err, store.ErrNotFound) {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "server_error"})
		return
	}
	o.mu.Lock()
	delete(o.sessChecked, p.SessionID)
	o.mu.Unlock()
	if p.Kind == KindWeb {
		o.setCookie(w, CookieSession, "", PathBase, -1)
	}
	w.WriteHeader(http.StatusNoContent)
}

// Backchannel handles an AM back-channel logout. A "logout" reason ends web sessions only,
// so device tokens survive a plain sign-out. Any other reason, or none, ends everything.
func (o *OAuth) Backchannel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	if err := r.ParseForm(); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return
	}
	sub, reason, err := VerifyLogoutToken(r.PostForm.Get("logout_token"), o.keys, o.cfg.Issuer)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return
	}
	// A sign-in holds revokeMu too, so it sees this time and this revoke together, or neither.
	var n int64
	o.revokeMu.Lock()
	// Created after the lock, so waiting for it does not use up the 30 s.
	// The revoke outlives a cancelled request, so the AM still sees it finish.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Second)
	defer cancel()
	if reason == "logout" {
		o.revokedWeb[sub] = o.mono()
		n, err = o.st.RevokeWebSessions(ctx, sub)
	} else {
		o.revokedAll[sub] = o.mono()
		n, err = o.st.RevokeSubject(ctx, sub)
	}
	o.revokeMu.Unlock()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "server_error"})
		return
	}
	log.Printf("info: back-channel notice, reason %q, %d sessions ended", reason, n)
	w.WriteHeader(http.StatusOK)
}

// RequireSession resolves the bearer token or the session cookie to a Principal.
func (o *OAuth) RequireSession(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		var raw string
		fromCookie := false
		if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
			raw = strings.TrimPrefix(h, "Bearer ")
		} else if c, err := r.Cookie(CookieSession); err == nil {
			raw, fromCookie = c.Value, true
		}
		if raw == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
			return
		}

		nowMs := o.now().UnixMilli()
		s, err := o.st.GetSessionByTokenHash(ctx, HashToken(raw), nowMs)
		if errors.Is(err, store.ErrNotFound) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "server_error"})
			return
		}
		if !o.fresh(s) {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "auth_check_unavailable"})
			return
		}
		// Cookies are sent by the browser, so an unsafe request with one must come from our origin.
		if fromCookie && r.Method != http.MethodGet && r.Method != http.MethodHead && !o.sameOrigin(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin request rejected"})
			return
		}
		if nowMs-s.LastUsedAt > TouchEvery.Milliseconds() {
			exp := s.ExpiresAt
			if s.Kind == KindDevice {
				exp = nowMs + DeviceSessionTTL.Milliseconds()
			}
			if err := o.st.TouchSession(ctx, s.ID, nowMs, exp); errors.Is(err, store.ErrNotFound) {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
				return
			} else if err != nil {
				log.Printf("warn: session touch failed: %v", err)
			}
		}
		p := Principal{UserID: s.UserID, SessionID: s.ID, Subject: s.Subject, Kind: s.Kind, DeviceName: s.DeviceName}
		next.ServeHTTP(w, r.WithContext(WithPrincipal(ctx, p)))
	})
}

func (o *OAuth) allowed(c *Claims) bool {
	return c.Admin || slices.Contains(o.cfg.AllowedUsers, c.Subject)
}

func PrincipalFrom(ctx context.Context) (Principal, bool) {
	p, ok := ctx.Value(principalKey{}).(Principal)
	return p, ok
}

func WithPrincipal(ctx context.Context, p Principal) context.Context {
	return context.WithValue(ctx, principalKey{}, p)
}

// cleanDeviceName trims the name and drops control, format and separator characters. The
// result must be 1 to 64 runes.
func cleanDeviceName(raw string) (string, bool) {
	name := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
			return -1
		}
		return r
	}, strings.TrimSpace(raw))
	return name, deviceNameOK(name)
}

// deviceNameOK reports whether a cleaned name is 1 to 64 runes.
func deviceNameOK(name string) bool {
	n := utf8.RuneCountInString(name)
	return n >= 1 && n <= 64
}

// loginFieldsOK applies the sign-in checks to the fields of a request. Start runs it on the
// query. Callback runs it again on the signed cookie.
func loginFieldsOK(ls loginState) bool {
	switch ls.M {
	case KindWeb:
		return true
	case KindDevice:
		return ls.P >= 1024 && ls.P <= 65535 && deviceStateRe.MatchString(ls.DS) &&
			challengeRe.MatchString(ls.C) && deviceNameOK(ls.N)
	}
	return false
}

// signLogin returns payload.mac for the cb_login cookie. Both parts are base64url, and the
// MAC is HMAC-SHA256 over the JSON bytes.
func (o *OAuth) signLogin(payload []byte) string {
	m := hmac.New(sha256.New, o.loginKey)
	m.Write(payload)
	return base64.RawURLEncoding.EncodeToString(payload) + "." + base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

// openLogin returns the JSON of a cb_login value. It returns false unless the MAC is valid.
func (o *OAuth) openLogin(value string) ([]byte, bool) {
	parts := strings.Split(value, ".")
	if len(parts) != 2 {
		return nil, false
	}
	payload, err1 := base64.RawURLEncoding.DecodeString(parts[0])
	mac, err2 := base64.RawURLEncoding.DecodeString(parts[1])
	if err1 != nil || err2 != nil {
		return nil, false
	}
	m := hmac.New(sha256.New, o.loginKey)
	m.Write(payload)
	if !hmac.Equal(mac, m.Sum(nil)) {
		return nil, false
	}
	return payload, true
}

// approveGrant is the hidden form value for an approval cookie. It is a hash under its own
// label, so the page never shows the stored approval hash.
func approveGrant(approveRaw string) string { return HashToken("approve-form:" + approveRaw) }

// sameOrigin reports whether the Origin header is the configured origin. An empty value on
// either side never matches, so an empty config fails closed.
func (o *OAuth) sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	return origin != "" && origin == o.cfg.PublicOrigin
}

// revokedSince reports whether a notice for subject was handled at or after sent. A web
// sign-in also ends on a "logout" notice. The caller holds revokeMu.
func (o *OAuth) revokedSince(subject string, sent time.Duration, web bool) bool {
	if t, ok := o.revokedAll[subject]; ok && t >= sent {
		return true
	}
	t, ok := o.revokedWeb[subject]
	return web && ok && t >= sent
}

// setCookie sets a cookie with the shared attributes. A negative maxAge clears it.
func (o *OAuth) setCookie(w http.ResponseWriter, name, value, path string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: value, Path: path, MaxAge: maxAge,
		HttpOnly: true, Secure: o.cfg.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
}

// loginState is the JSON in the cb_login cookie.
type loginState struct {
	S  string `json:"s"`  // AM state
	V  string `json:"v"`  // PKCE verifier for AM
	M  string `json:"m"`  // "web" | "device"
	P  int    `json:"p"`  // device loopback port
	DS string `json:"ds"` // device state
	C  string `json:"c"`  // device PKCE challenge
	N  string `json:"n"`  // device name
}

type tokenResponse struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int    `json:"expires_in"`
	Error        string `json:"error"`
}

// writeJSON answers with a JSON body that must not be cached.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// pageHeaders sets the headers on every HTML response, redirects included. The responses
// carry one-time codes and tokens, so they must not be cached.
func pageHeaders(w http.ResponseWriter) {
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
}
