package config

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/ali-sab/cloudbackupserver/backend/internal/reponame"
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
	ImportEnabled                                bool
	ImportStagingDir                             string // set only when ImportEnabled
	ImportFolderID                               int64  // set only when ImportEnabled
	ReleaseRepo                                  string // "" means mirroring is off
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
	if c.MinFreeBytes, c.MaxUploadBytes, err = Limits(getenv); err != nil {
		return nil, err
	}
	if err := c.loadImport(getenv); err != nil {
		return nil, err
	}
	if err := c.loadRelease(getenv); err != nil {
		return nil, err
	}
	return c, nil
}

// loadImport reads the import settings. The other two variables count only when import is on.
func (c *Config) loadImport(getenv func(string) string) error {
	switch getenv("IMPORT_ENABLED") {
	case "", "false":
		return nil
	case "true":
	default:
		return invalid("IMPORT_ENABLED", errors.New("must be true or false"))
	}
	for _, name := range []string{"IMPORT_STAGING_DIR", "IMPORT_FOLDER_ID"} {
		if getenv(name) == "" {
			return fmt.Errorf("required env var %s is not set", name)
		}
	}
	dir := getenv("IMPORT_STAGING_DIR")
	if !filepath.IsAbs(dir) {
		return invalid("IMPORT_STAGING_DIR", errors.New("must be an absolute path"))
	}
	id, err := intVar(getenv, "IMPORT_FOLDER_ID", 0, 1, math.MaxInt64)
	if err != nil {
		return err
	}
	c.ImportEnabled, c.ImportStagingDir, c.ImportFolderID = true, filepath.Clean(dir), id
	return nil
}

// loadRelease reads RELEASE_REPO. Empty turns mirroring off.
func (c *Config) loadRelease(getenv func(string) string) error {
	v := getenv("RELEASE_REPO")
	if v != "" && !reponame.Valid(v) {
		return invalid("RELEASE_REPO", errors.New("must be owner/name"))
	}
	c.ReleaseRepo = v
	return nil
}

// Limits reads MIN_FREE_BYTES and MAX_UPLOAD_BYTES. The server and the import tool use it.
func Limits(getenv func(string) string) (minFree, maxUpload int64, err error) {
	if minFree, err = intVar(getenv, "MIN_FREE_BYTES", 1073741824, 0, math.MaxInt64); err != nil {
		return 0, 0, err
	}
	if maxUpload, err = intVar(getenv, "MAX_UPLOAD_BYTES", 10737418240, 1, 1<<50); err != nil {
		return 0, 0, err
	}
	return minFree, maxUpload, nil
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
