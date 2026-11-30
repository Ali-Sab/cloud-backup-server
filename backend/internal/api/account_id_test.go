package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/hextest"
)

// accountIDFrom reads the field by its wire name.
func accountIDFrom(t *testing.T, r *result) string {
	t.Helper()
	body := decode[map[string]any](t, r, http.StatusOK)
	id, ok := body["account_id"].(string)
	require.True(t, ok, "no account_id string in %s", r.body)
	require.Regexp(t, hextest.ID32, id)
	return id
}

func TestSessionRouteReturnsTheAccountIDForWebAndDeviceSessions(t *testing.T) {
	e := newEnv(t)

	done := signInTo(t, e, url.Values{})
	requireStatus(t, done, http.StatusFound)
	web := findCookie(done, auth.CookieSession)
	require.NotNil(t, web)
	webID := accountIDFrom(t, e.do("GET", "/backup/api/session", nil,
		map[string]string{"Cookie": web.Name + "=" + web.Value}))

	const verifier = "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv"
	page := signInTo(t, e, url.Values{
		"mode": {"device"}, "port": {"51234"}, "state": {"desktopstate0001"},
		"challenge": {auth.S256(verifier)}, "device_name": {"Laptop"},
	})
	requireStatus(t, page, http.StatusOK)
	approve := findCookie(page, auth.CookieApprove)
	require.NotNil(t, approve)
	grant := regexp.MustCompile(`name="grant" value="([^"]+)"`).FindSubmatch(page.body)
	require.NotNil(t, grant)
	allowed := e.do("POST", "/backup/oauth/device-approve",
		bytes.NewReader([]byte(url.Values{"decision": {"allow"}, "grant": {string(grant[1])}}.Encode())),
		map[string]string{
			"Content-Type": "application/x-www-form-urlencoded", "Origin": testOrigin,
			"Cookie": approve.Name + "=" + approve.Value,
		})
	requireStatus(t, allowed, http.StatusFound)
	loopback, err := url.Parse(allowed.header.Get("Location"))
	require.NoError(t, err)
	body, err := json.Marshal(map[string]string{"code": loopback.Query().Get("code"), "code_verifier": verifier})
	require.NoError(t, err)
	redeemed := e.do("POST", "/backup/api/device/token", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	tokenID := accountIDFrom(t, redeemed)
	var token struct {
		Token string `json:"token"`
	}
	require.NoError(t, json.Unmarshal(redeemed.body, &token))

	deviceID := accountIDFrom(t, e.do("GET", "/backup/api/session", nil,
		map[string]string{"Authorization": "Bearer " + token.Token}))
	require.Equal(t, tokenID, deviceID, "the token answer and the session route agree")
	require.Equal(t, tokenID, webID, "one user, one ID")
}

// Each caller gets the ID of its own user.
func TestSessionRouteReturnsTheAccountIDOfTheCaller(t *testing.T) {
	e := newEnv(t)
	alice, bob := e.bearer("alice", 7), e.bearer("bob", 8)
	ids := map[int64]string{}
	for _, a := range []*actor{alice, bob} {
		got := accountIDFrom(t, a.get("/backup/api/session"))
		var stored string
		require.NoError(t, e.db.QueryRow("SELECT account_id FROM users WHERE id=?", a.uid).Scan(&stored))
		require.Equal(t, stored, got)
		ids[a.uid] = got
	}
	require.NotEqual(t, ids[alice.uid], ids[bob.uid])
}
