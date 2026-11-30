package config

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"strconv"
	"strings"
)

// DefaultDataDir is the data directory when DATA_DIR is not set.
const DefaultDataDir = "/data"

type Config struct {
	Addr, DataDir, PublicOrigin                  string
	AccountManagerURL, AccountManagerInternalURL string
	JWTIssuer                                    string
	OAuthClientID, OAuthClientSecret             string
	OAuthDeviceClientID, OAuthDeviceClientSecret string
	AllowedUsers                                 []string
	CookieSecure                                 bool
	MinFreeBytes, MaxUploadBytes                 int64
}

// Load reads and validates the configuration. An error names the variable and never contains its value.
func Load(getenv func(string) string) (*Config, error) {
	var err error
	req := func(name string) string {
		v := getenv(name)
		if v == "" && err == nil {
			err = fmt.Errorf("required env var %s is not set", name)
		}
		return v
	}
	opt := func(name, def string) string {
		if v := getenv(name); v != "" {
			return v
		}
		return def
	}

	c := &Config{
		Addr:                    opt("LISTEN_ADDR", ":8085"),
		DataDir:                 opt("DATA_DIR", DefaultDataDir),
		PublicOrigin:            req("PUBLIC_ORIGIN"),
		AccountManagerURL:       req("ACCOUNT_MANAGER_URL"),
		JWTIssuer:               req("JWT_ISSUER"),
		OAuthClientID:           opt("OAUTH_CLIENT_ID", "cloud-backup"),
		OAuthClientSecret:       req("OAUTH_CLIENT_SECRET"),
		OAuthDeviceClientID:     opt("OAUTH_DEVICE_CLIENT_ID", "cloud-backup-device"),
		OAuthDeviceClientSecret: req("OAUTH_DEVICE_CLIENT_SECRET"),
		CookieSecure:            getenv("COOKIE_SECURE") != "false",
	}
	if err != nil {
		return nil, err
	}

	if c.PublicOrigin, err = checkPublicOrigin(c.PublicOrigin); err != nil {
		return nil, invalid("PUBLIC_ORIGIN", err)
	}
	if c.AccountManagerURL, err = checkAccountManagerURL(c.AccountManagerURL); err != nil {
		return nil, invalid("ACCOUNT_MANAGER_URL", err)
	}
	c.AccountManagerInternalURL = c.AccountManagerURL
	if v := getenv("ACCOUNT_MANAGER_INTERNAL_URL"); v != "" {
		if c.AccountManagerInternalURL, err = checkAccountManagerURL(v); err != nil {
			return nil, invalid("ACCOUNT_MANAGER_INTERNAL_URL", err)
		}
	}
	if c.OAuthDeviceClientID == c.OAuthClientID {
		return nil, invalid("OAUTH_DEVICE_CLIENT_ID", errors.New("must differ from OAUTH_CLIENT_ID"))
	}

	for _, u := range strings.Split(getenv("ALLOWED_USERS"), ",") {
		if u = strings.TrimSpace(u); u != "" {
			c.AllowedUsers = append(c.AllowedUsers, u)
		}
	}
	if c.MinFreeBytes, err = intVar(getenv, "MIN_FREE_BYTES", 1073741824, 0, math.MaxInt64); err != nil {
		return nil, err
	}
	if c.MaxUploadBytes, err = intVar(getenv, "MAX_UPLOAD_BYTES", 10737418240, 1, 1<<50); err != nil {
		return nil, err
	}
	return c, nil
}

func invalid(name string, err error) error {
	return fmt.Errorf("invalid env var %s: %w", name, err)
}

// intVar reads an integer in [lo, hi]. The error never holds the value.
func intVar(getenv func(string) string, name string, def, lo, hi int64) (int64, error) {
	v := getenv(name)
	if v == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < lo || n > hi {
		return 0, invalid(name, fmt.Errorf("must be an integer from %d to %d", lo, hi))
	}
	return n, nil
}

// checkPublicOrigin trims one trailing slash and then requires a bare origin in lowercase.
// Browsers omit the default port in Origin, so :443 with https and :80 with http are rejected.
func checkPublicOrigin(v string) (string, error) {
	v = strings.TrimSuffix(v, "/")
	u, err := url.Parse(v)
	if err != nil || v != strings.ToLower(v) {
		return "", errors.New("must be an origin such as https://host:port in lowercase")
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", errors.New("must use http or https and have a host")
	}
	if u.User != nil || u.Path != "" || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || strings.Contains(v, "#") {
		return "", errors.New("must not have user info, a path, a query or a fragment")
	}
	if (u.Scheme == "https" && u.Port() == "443") || (u.Scheme == "http" && u.Port() == "80") {
		return "", errors.New("must not give the default port")
	}
	return v, nil
}

// checkAccountManagerURL trims one trailing slash and requires http or https with a host.
func checkAccountManagerURL(v string) (string, error) {
	v = strings.TrimSuffix(v, "/")
	u, err := url.Parse(v)
	if err != nil {
		return "", errors.New("must be a valid URL")
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", errors.New("must use http or https and have a host")
	}
	if u.User != nil || u.RawQuery != "" || u.ForceQuery || strings.Contains(v, "#") {
		return "", errors.New("must not have user info, a query or a fragment")
	}
	return v, nil
}
