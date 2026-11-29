package auth

import (
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net/http"
	"sync"
	"time"
)

// maxBodyBytes caps bodies read from account-manager and back-channel requests.
const maxBodyBytes = 64 << 10

var httpClient = &http.Client{Timeout: 15 * time.Second} // JWKS fetches only

type KeyProvider interface{ PublicKey() *rsa.PublicKey }

type StaticKey struct{ Key *rsa.PublicKey }

func (s StaticKey) PublicKey() *rsa.PublicKey { return s.Key }

// JWKSProvider fetches the key at startup (with retries) and refreshes it hourly.
type JWKSProvider struct {
	url string
	mu  sync.RWMutex
	key *rsa.PublicKey
}

func NewJWKSProvider(url string, attempts int, delay time.Duration) (*JWKSProvider, error) {
	p := &JWKSProvider{url: url}
	var err error
	for i := 1; i <= attempts; i++ {
		if err = p.refresh(); err == nil {
			go p.refreshLoop()
			return p, nil
		}
		log.Printf("auth: JWKS fetch %d/%d failed: %v", i, attempts, err)
		if i < attempts {
			time.Sleep(delay)
		}
	}
	return nil, fmt.Errorf("could not fetch JWKS from %s: %w", url, err)
}

func (p *JWKSProvider) PublicKey() *rsa.PublicKey {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.key
}

func (p *JWKSProvider) refresh() error {
	resp, err := httpClient.Get(p.url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	key, err := parseJWKS(io.LimitReader(resp.Body, maxBodyBytes))
	if err != nil {
		return err
	}
	p.mu.Lock()
	p.key = key
	p.mu.Unlock()
	return nil
}

func (p *JWKSProvider) refreshLoop() {
	for range time.Tick(time.Hour) {
		if err := p.refresh(); err != nil {
			log.Printf("auth: JWKS refresh failed (keeping old key): %v", err)
		}
	}
}

func parseJWKS(r io.Reader) (*rsa.PublicKey, error) {
	var doc struct {
		Keys []struct {
			Kty, Use, N, E string
		} `json:"keys"`
	}
	if err := json.NewDecoder(r).Decode(&doc); err != nil {
		return nil, fmt.Errorf("decode JWKS: %w", err)
	}
	for _, k := range doc.Keys {
		if k.Kty != "RSA" || (k.Use != "" && k.Use != "sig") {
			continue
		}
		nb, err1 := base64.RawURLEncoding.DecodeString(k.N)
		eb, err2 := base64.RawURLEncoding.DecodeString(k.E)
		if err1 != nil || err2 != nil || len(eb) == 0 {
			continue
		}
		e := new(big.Int).SetBytes(eb)
		if !e.IsInt64() || e.Int64() < 3 || e.Int64() > 1<<31-1 {
			continue
		}
		n := new(big.Int).SetBytes(nb)
		if n.Sign() == 0 {
			continue
		}
		return &rsa.PublicKey{N: n, E: int(e.Int64())}, nil
	}
	return nil, errors.New("no RSA signing key in JWKS")
}
