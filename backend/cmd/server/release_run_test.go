//go:build unix

package main

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// loopbackOnly refuses every request that leaves this host and records it.
type loopbackOnly struct {
	next  http.RoundTripper
	mu    sync.Mutex
	hosts []string
}

func (l *loopbackOnly) RoundTrip(r *http.Request) (*http.Response, error) {
	if ip := net.ParseIP(r.URL.Hostname()); ip != nil && ip.IsLoopback() {
		return l.next.RoundTrip(r)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.hosts = append(l.hosts, r.URL.Hostname())
	return nil, errors.New("no network in this test")
}

func (l *loopbackOnly) refused() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.hosts...)
}

// blockNetwork changes the default transport until the end of the test. Call it before
// startRun, so that the server stops before the transport is restored.
func blockNetwork(t *testing.T) *loopbackOnly {
	t.Helper()
	prev := http.DefaultTransport
	l := &loopbackOnly{next: prev}
	http.DefaultTransport = l
	t.Cleanup(func() { http.DefaultTransport = prev })
	return l
}

// accountManager serves the keys and the refresh grant, so that the start check of a
// stored session succeeds.
func accountManager(t *testing.T, subject string, uid int64) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	jwks, err := json.Marshal(map[string]any{"keys": []map[string]any{{
		"kty": "RSA", "use": "sig",
		"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
		"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}}})
	require.NoError(t, err)
	access, err := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"iss": "test-issuer", "aud": auth.Audience, "sub": subject, "uid": uid, "admin": true,
		"exp": time.Now().Add(time.Hour).Unix(),
	}).SignedString(key)
	require.NoError(t, err)
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/jwks.json", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(jwks) })
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": access, "refresh_token": "next"})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv.URL
}

// seedSession stores a device session and returns its bearer token.
func seedSession(t *testing.T, dataDir, subject string, uid int64) string {
	t.Helper()
	st, err := store.Open(filepath.Join(dataDir, dbFileName))
	require.NoError(t, err)
	defer func() { require.NoError(t, st.Close()) }()
	now := time.Now().UnixMilli()
	u, err := st.UpsertUser(ctx, subject, uid, now)
	require.NoError(t, err)
	raw, hash, err := auth.NewToken()
	require.NoError(t, err)
	_, err = st.CreateSession(ctx, u.ID, auth.KindDevice, "PC", hash, "rt", now, now, now+auth.DeviceSessionTTL.Milliseconds())
	require.NoError(t, err)
	return raw
}

// seedRelease writes a mirrored release 1.2.3 as an earlier run leaves it.
func seedRelease(t *testing.T, dataDir string) {
	t.Helper()
	files := map[string]string{
		"CloudBackup-1.2.3-win-setup.exe": "windows installer",
		"CloudBackup-1.2.3-mac.dmg":       "mac installer",
		"latest.yml":                      "version: 1.2.3\n",
		"latest-mac.yml":                  "version: 1.2.3\n",
		"manifest.json": `{"version":"1.2.3","published_at":1797760800000,"files":[` +
			`{"platform":"windows","name":"CloudBackup-1.2.3-win-setup.exe","size":17},` +
			`{"platform":"mac","name":"CloudBackup-1.2.3-mac.dmg","size":13}]}`,
	}
	dir := filepath.Join(dataDir, "releases", "1.2.3")
	require.NoError(t, os.MkdirAll(dir, 0o700))
	for name, body := range files {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600))
	}
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "releases", "current"), []byte("1.2.3"), 0o600))
}

func getAs(t *testing.T, token, url string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return resp.StatusCode, string(body)
}

func TestRunServesTheMirroredRelease(t *testing.T) {
	keepUmask(t)
	logs := captureLog(t)
	network := blockNetwork(t)
	dir := t.TempDir()
	token := seedSession(t, dir, "alice", 7)
	seedRelease(t, dir)
	vars := runVars(t, dir)
	vars["ACCOUNT_MANAGER_URL"] = accountManager(t, "alice", 7)
	vars["RELEASE_REPO"] = "own/name"
	base, stop := startRun(t, vars)

	// The session is usable only after the start check, which runs beside the listener.
	var code int
	var body string
	require.Eventually(t, func() bool {
		code, body = getAs(t, token, base+"/backup/api/releases/latest")
		return code != http.StatusServiceUnavailable
	}, 5*time.Second, 20*time.Millisecond)
	require.Equal(t, http.StatusOK, code, body)
	require.JSONEq(t, `{"release":{"version":"1.2.3","published_at":1797760800000,"files":[
		{"platform":"windows","name":"CloudBackup-1.2.3-win-setup.exe","size":17},
		{"platform":"mac","name":"CloudBackup-1.2.3-mac.dmg","size":13}]}}`, body)
	code, body = getAs(t, token, base+"/backup/api/releases/files/CloudBackup-1.2.3-mac.dmg")
	require.Equal(t, http.StatusOK, code, body)
	require.Equal(t, "mac installer", body)

	// The server also looks for a newer release, and a failure keeps the stored one.
	require.Eventually(t, func() bool { return len(network.refused()) > 0 }, 5*time.Second, 20*time.Millisecond)
	stop()
	require.Equal(t, []string{"api.github.com"}, network.refused())
	require.Contains(t, logs.String(), "error: release:")
}
