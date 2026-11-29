package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"math"

	"github.com/golang-jwt/jwt/v5"
)

type Claims struct {
	Subject string
	UID     int64
	Admin   bool
}

// Audience is the aud claim. Both AM clients (web and device) issue it.
const Audience = "cloud-backup"

// logoutEvent is the event claim key of a back-channel logout token.
const logoutEvent = "http://schemas.openid.net/event/backchannel-logout"

func VerifyAccessToken(tok string, keys KeyProvider, issuer, audience string) (*Claims, error) {
	// An empty expected value would switch its check off, so it is refused.
	if issuer == "" || audience == "" {
		return nil, errors.New("issuer or audience not configured")
	}
	pub := keys.PublicKey()
	if pub == nil {
		return nil, errors.New("no key loaded")
	}
	claims := jwt.MapClaims{}
	_, err := jwt.ParseWithClaims(tok, claims, func(*jwt.Token) (any, error) { return pub, nil },
		jwt.WithValidMethods([]string{"RS256"}), jwt.WithIssuer(issuer), jwt.WithAudience(audience),
		jwt.WithExpirationRequired())
	if err != nil {
		return nil, err
	}
	sub, _ := claims["sub"].(string)
	if sub == "" {
		return nil, errors.New("missing sub")
	}
	f, ok := claims["uid"].(float64)
	if !ok || f <= 0 || f != math.Trunc(f) || f > 1<<53 {
		return nil, errors.New("missing uid")
	}
	admin, _ := claims["admin"].(bool)
	return &Claims{Subject: sub, UID: int64(f), Admin: admin}, nil
}

// VerifyLogoutToken returns the subject and the "reason" claim ("" when absent or not a string).
func VerifyLogoutToken(tok string, keys KeyProvider, issuer string) (subject, reason string, err error) {
	if issuer == "" {
		return "", "", errors.New("issuer not configured")
	}
	pub := keys.PublicKey()
	if pub == nil {
		return "", "", errors.New("no key loaded")
	}
	claims := jwt.MapClaims{}
	// AM logout tokens carry no aud, so there is no audience check.
	_, err = jwt.ParseWithClaims(tok, claims, func(*jwt.Token) (any, error) { return pub, nil },
		jwt.WithValidMethods([]string{"RS256"}), jwt.WithIssuer(issuer), jwt.WithExpirationRequired())
	if err != nil {
		return "", "", err
	}
	events, _ := claims["events"].(map[string]any)
	if _, ok := events[logoutEvent]; !ok {
		return "", "", errors.New("not a logout token")
	}
	sub, _ := claims["sub"].(string)
	if sub == "" {
		return "", "", errors.New("missing sub")
	}
	reason, _ = claims["reason"].(string)
	return sub, reason, nil
}

func NewToken() (raw, hash string, err error) { // 32 random bytes, base64.RawURLEncoding (43 chars); hash = hex(sha256(raw))
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", "", err
	}
	raw = base64.RawURLEncoding.EncodeToString(b)
	return raw, HashToken(raw), nil
}

func HashToken(raw string) string { // hex(sha256(raw))
	h := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(h[:])
}

func S256(verifier string) string { // base64.RawURLEncoding(sha256(verifier))
	h := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(h[:])
}
