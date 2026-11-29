package auth

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const (
	CheckEvery       = 5 * time.Minute
	CheckAfter       = 45 * time.Minute
	CheckDeadline    = 60 * time.Minute
	FutureSkew       = time.Minute
	MaxChecksPerPass = 500
)

// Vars, not consts, so a test can shorten them.
var (
	RefreshTimeout = 15 * time.Second // the AM HTTP call only
	SaveTimeout    = 5 * time.Second  // DB writes after the call; a new context started after the call returns
)

type refreshResult int

const (
	refreshOK refreshResult = iota + 1
	refreshRevoked
	refreshTransient
)

// refresh exchanges the stored AM refresh token. A rotated token comes back as newRefresh.
func (o *OAuth) refresh(ctx context.Context, kind, amRefresh string) (newRefresh, accessToken string, res refreshResult) {
	id, secret := o.cfg.creds(kind)
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {amRefresh},
		"client_id":     {id},
		"client_secret": {secret},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.cfg.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", "", refreshTransient
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := o.http.Do(req)
	if err != nil {
		return "", "", refreshTransient
	}
	defer resp.Body.Close()
	var tok tokenResponse
	decErr := json.NewDecoder(io.LimitReader(resp.Body, maxBodyBytes)).Decode(&tok)

	switch {
	case resp.StatusCode == http.StatusOK && decErr == nil && tok.RefreshToken != "" && tok.AccessToken != "":
		return tok.RefreshToken, tok.AccessToken, refreshOK
	case resp.StatusCode == http.StatusBadRequest && decErr == nil && tok.Error == "invalid_grant":
		return "", "", refreshRevoked
	case resp.StatusCode == http.StatusUnauthorized && decErr == nil && tok.Error == "invalid_client":
		// A config error, not a revoked session: keep the session and try again later.
		log.Printf("error: account-manager rejected the client credentials")
		return "", "", refreshTransient
	default:
		return "", "", refreshTransient
	}
}

// due reports whether a session needs an AM check now.
func (o *OAuth) due(c store.SessionCheck) bool {
	nowMs := o.now().UnixMilli()
	if nowMs-c.AMCheckedAt > CheckAfter.Milliseconds() {
		return true
	}
	if c.AMCheckedAt > nowMs+FutureSkew.Milliseconds() {
		return true
	}
	o.mu.Lock()
	m, ok := o.sessChecked[c.ID]
	o.mu.Unlock()
	if !ok {
		return true
	}
	return o.mono()-m > CheckAfter
}

// checkOne refreshes one session. The HTTP call and the DB writes each get their own timeout.
func (o *OAuth) checkOne(ctx context.Context, c store.SessionCheck) {
	sentWall, sentMono := o.now().UnixMilli(), o.mono()
	hctx, hcancel := context.WithTimeout(context.WithoutCancel(ctx), RefreshTimeout)
	newRT, access, res := o.refresh(hctx, c.Kind, c.AMRefreshToken)
	hcancel()

	// Started after the call returns, so a late reply still gets the full SaveTimeout.
	dctx, dcancel := context.WithTimeout(context.WithoutCancel(ctx), SaveTimeout)
	defer dcancel()

	switch res {
	case refreshRevoked:
		if err := o.st.DeleteSessionByID(dctx, c.ID); err != nil {
			log.Printf("error: deleting revoked session failed: %v", err)
		}
		o.mu.Lock()
		delete(o.sessChecked, c.ID)
		o.mu.Unlock()
		return
	case refreshTransient:
		log.Printf("warn: session check deferred")
		return
	}

	// Save the rotated token first. If the later steps fail, the next check still has a usable token.
	if err := o.st.SaveSessionRefreshToken(dctx, c.ID, newRT); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return
		}
		// The rotated token is lost, so the next check gets invalid_grant and ends the session.
		log.Printf("error: saving refreshed session token failed: %v", err)
		return
	}
	claims, err := VerifyAccessToken(access, o.keys, o.cfg.Issuer, Audience)
	if err != nil {
		// The new token stays saved and the session stays due.
		log.Printf("warn: session check: access token rejected: %v", err)
		return
	}
	if claims.UID != c.AMUID || !o.allowed(claims) {
		if err := o.st.DeleteSessionByID(dctx, c.ID); err != nil {
			log.Printf("error: deleting session failed: %v", err)
		}
		o.mu.Lock()
		delete(o.sessChecked, c.ID)
		o.mu.Unlock()
		return
	}
	// The send time is the conservative stamp: it is never later than the real check.
	if err := o.st.MarkSessionChecked(dctx, c.ID, sentWall); err != nil {
		log.Printf("error: marking session checked failed: %v", err)
		return
	}
	o.mu.Lock()
	o.sessChecked[c.ID] = sentMono
	o.mu.Unlock()
}

// CheckDueSessions runs one pass over up to MaxChecksPerPass sessions.
func (o *OAuth) CheckDueSessions(ctx context.Context) {
	list, err := o.st.ListSessionChecks(ctx, MaxChecksPerPass)
	if err != nil {
		log.Printf("error: listing sessions for AM check failed: %v", err)
		return
	}
	for _, c := range list {
		if !o.due(c) {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		o.checkOne(ctx, c)
	}
}

// RunSessionChecks runs a pass now and then every CheckEvery until ctx is done.
func (o *OAuth) RunSessionChecks(ctx context.Context) {
	o.CheckDueSessions(ctx)
	t := time.NewTicker(o.checkEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			o.CheckDueSessions(ctx)
		}
	}
}
