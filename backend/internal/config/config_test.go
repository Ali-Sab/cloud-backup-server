package config

import (
	"maps"
	"strconv"
	"testing"

	"github.com/stretchr/testify/require"
)

const (
	webSecret    = "SECRET-MARKER-web"
	deviceSecret = "SECRET-MARKER-device"
)

var requiredVars = []string{
	"PUBLIC_ORIGIN", "ACCOUNT_MANAGER_URL", "JWT_ISSUER", "OAUTH_CLIENT_SECRET", "OAUTH_DEVICE_CLIENT_SECRET",
}

// required gives only the required variables.
func required() map[string]string {
	return map[string]string{
		"PUBLIC_ORIGIN":              "https://cb.example",
		"ACCOUNT_MANAGER_URL":        "https://am.example",
		"JWT_ISSUER":                 "https://issuer.example",
		"OAUTH_CLIENT_SECRET":        webSecret,
		"OAUTH_DEVICE_CLIENT_SECRET": deviceSecret,
	}
}

func load(vars map[string]string, over map[string]string) (*Config, error) {
	m := maps.Clone(vars)
	maps.Copy(m, over)
	return Load(func(k string) string { return m[k] })
}

func loadOK(t *testing.T, over map[string]string) *Config {
	t.Helper()
	c, err := load(required(), over)
	require.NoError(t, err)
	require.NotNil(t, c)
	return c
}

// requireInvalid checks that the error names the variable and holds no value or secret.
func requireInvalid(t *testing.T, name, value string, over map[string]string) {
	t.Helper()
	c, err := load(required(), over)
	require.Error(t, err, "%s=%q must be rejected", name, value)
	require.Nil(t, c)
	require.Contains(t, err.Error(), "invalid env var "+name+": ")
	require.NotContains(t, err.Error(), webSecret)
	require.NotContains(t, err.Error(), deviceSecret)
	// A very short value can occur in any text by chance.
	if len(value) > 3 {
		require.NotContains(t, err.Error(), value)
	}
}

func TestLoadDefaults(t *testing.T) {
	c := loadOK(t, nil)
	require.Empty(t, c.AllowedUsers)
	c.AllowedUsers = nil
	require.Equal(t, &Config{
		Addr: ":8085", DataDir: "/data", PublicOrigin: "https://cb.example",
		AccountManagerURL: "https://am.example", AccountManagerInternalURL: "https://am.example",
		JWTIssuer:     "https://issuer.example",
		OAuthClientID: "cloud-backup", OAuthClientSecret: webSecret,
		OAuthDeviceClientID: "cloud-backup-device", OAuthDeviceClientSecret: deviceSecret,
		CookieSecure: true, MinFreeBytes: 1073741824, MaxUploadBytes: 10737418240,
	}, c)
}

func TestLoadOverrides(t *testing.T) {
	c := loadOK(t, map[string]string{
		"LISTEN_ADDR": "127.0.0.1:9000", "DATA_DIR": "/srv/cb",
		"ACCOUNT_MANAGER_INTERNAL_URL": "http://am:3001",
		"OAUTH_CLIENT_ID":              "web-x", "OAUTH_DEVICE_CLIENT_ID": "device-x",
		"MIN_FREE_BYTES": "5", "MAX_UPLOAD_BYTES": "77",
	})
	require.Equal(t, "127.0.0.1:9000", c.Addr)
	require.Equal(t, "/srv/cb", c.DataDir)
	require.Equal(t, "http://am:3001", c.AccountManagerInternalURL)
	require.Equal(t, "https://am.example", c.AccountManagerURL)
	require.Equal(t, "web-x", c.OAuthClientID)
	require.Equal(t, "device-x", c.OAuthDeviceClientID)
	require.Equal(t, int64(5), c.MinFreeBytes)
	require.Equal(t, int64(77), c.MaxUploadBytes)
}

func TestLoadRequiredVariables(t *testing.T) {
	for _, name := range requiredVars {
		t.Run(name, func(t *testing.T) {
			vars := required()
			delete(vars, name)
			c, err := load(vars, nil)
			require.EqualError(t, err, "required env var "+name+" is not set")
			require.Nil(t, c)
		})
	}
}

func TestLoadAllowedUsers(t *testing.T) {
	for in, want := range map[string][]string{
		" a, ,b":    {"a", "b"},
		"solo":      {"solo"},
		"x,y,":      {"x", "y"},
		" , ,":      nil,
		"A b , c d": {"A b", "c d"},
	} {
		got := loadOK(t, map[string]string{"ALLOWED_USERS": in}).AllowedUsers
		if want == nil {
			require.Empty(t, got, "%q", in)
		} else {
			require.Equal(t, want, got, "%q", in)
		}
	}
}

func TestLoadCookieSecure(t *testing.T) {
	for in, want := range map[string]bool{"false": false, "0": true, "FALSE": true, "False": true, "true": true, "no": true, "": true} {
		require.Equal(t, want, loadOK(t, map[string]string{"COOKIE_SECURE": in}).CookieSecure, "%q", in)
	}
}

func TestLoadTrimsTrailingSlash(t *testing.T) {
	c := loadOK(t, map[string]string{
		"PUBLIC_ORIGIN": "https://cb.example/", "ACCOUNT_MANAGER_URL": "https://am.example/auth/",
		"ACCOUNT_MANAGER_INTERNAL_URL": "http://am:3001/",
	})
	require.Equal(t, "https://cb.example", c.PublicOrigin)
	require.Equal(t, "https://am.example/auth", c.AccountManagerURL)
	require.Equal(t, "http://am:3001", c.AccountManagerInternalURL)

	c = loadOK(t, map[string]string{"ACCOUNT_MANAGER_URL": "https://am.example/"})
	require.Equal(t, "https://am.example", c.AccountManagerInternalURL, "the default is the trimmed public URL")
}

func TestLoadAcceptsPublicOrigin(t *testing.T) {
	for _, v := range []string{
		"http://localhost:8085", "https://cb.example:8443", "https://cb.example:80",
		"http://cb.example:443", "https://192.0.2.1",
	} {
		require.Equal(t, v, loadOK(t, map[string]string{"PUBLIC_ORIGIN": v}).PublicOrigin)
	}
}

func TestLoadRejectsPublicOrigin(t *testing.T) {
	for name, v := range map[string]string{
		"path":           "https://marker-host.example/marker-path",
		"two slashes":    "https://marker-host.example//",
		"query":          "https://marker-host.example?marker=1",
		"empty query":    "https://marker-host.example?",
		"fragment":       "https://marker-host.example#marker",
		"empty fragment": "https://marker-host.example#",
		"user info":      "https://marker-user:marker-pass@marker-host.example",
		"scheme ftp":     "ftp://marker-host.example",
		"no scheme":      "marker-host.example",
		"no host":        "https://",
		"port only":      "https://:8443",
		"upper host":     "https://Marker-Host.example",
		"upper scheme":   "HTTPS://marker-host.example",
		"https 443":      "https://marker-host.example:443",
		"https 443 /":    "https://marker-host.example:443/",
		"http 80":        "http://marker-host.example:80",
		"unparsable":     "https://marker host.example:port",
	} {
		t.Run(name, func(t *testing.T) {
			requireInvalid(t, "PUBLIC_ORIGIN", v, map[string]string{"PUBLIC_ORIGIN": v})
		})
	}
}

func TestLoadRejectsAccountManagerURLs(t *testing.T) {
	for _, name := range []string{"ACCOUNT_MANAGER_URL", "ACCOUNT_MANAGER_INTERNAL_URL"} {
		for kind, v := range map[string]string{
			"no host":    "https:///marker-path",
			"no scheme":  "marker-am.example",
			"scheme ftp": "ftp://marker-am.example",
			"query":      "https://marker-am.example?marker=1",
			"fragment":   "https://marker-am.example#marker",
			"user info":  "https://marker-user:marker-pass@marker-am.example",
			"unparsable": "https://marker am.example:port",
		} {
			t.Run(name+" "+kind, func(t *testing.T) {
				requireInvalid(t, name, v, map[string]string{name: v})
			})
		}
	}
}

func TestLoadClientIDsMustDiffer(t *testing.T) {
	for _, over := range []map[string]string{
		{"OAUTH_CLIENT_ID": "marker-client", "OAUTH_DEVICE_CLIENT_ID": "marker-client"},
		{"OAUTH_CLIENT_ID": "cloud-backup-device"},
		{"OAUTH_DEVICE_CLIENT_ID": "cloud-backup"},
	} {
		c, err := load(required(), over)
		require.Error(t, err, "%v", over)
		require.Nil(t, c)
		require.Contains(t, err.Error(), "invalid env var OAUTH_DEVICE_CLIENT_ID: ")
		require.NotContains(t, err.Error(), "marker-client")
	}
}

func TestLoadByteLimits(t *testing.T) {
	require.Zero(t, loadOK(t, map[string]string{"MIN_FREE_BYTES": "0"}).MinFreeBytes)
	require.Equal(t, int64(1), loadOK(t, map[string]string{"MAX_UPLOAD_BYTES": "1"}).MaxUploadBytes)
	top := strconv.FormatInt(1<<50, 10)
	require.Equal(t, int64(1<<50), loadOK(t, map[string]string{"MAX_UPLOAD_BYTES": top}).MaxUploadBytes)

	for _, tc := range []struct{ name, value string }{
		{"MIN_FREE_BYTES", "-1"},
		{"MIN_FREE_BYTES", "x"},
		{"MIN_FREE_BYTES", "-987654321"},
		{"MIN_FREE_BYTES", "12marker"},
		{"MIN_FREE_BYTES", "99999999999999999999"},
		{"MAX_UPLOAD_BYTES", "0"},
		{"MAX_UPLOAD_BYTES", "-5"},
		{"MAX_UPLOAD_BYTES", strconv.FormatInt(1<<50+1, 10)},
		{"MAX_UPLOAD_BYTES", "10marker"},
		{"MAX_UPLOAD_BYTES", "99999999999999999999"},
	} {
		t.Run(tc.name+" "+tc.value, func(t *testing.T) {
			requireInvalid(t, tc.name, tc.value, map[string]string{tc.name: tc.value})
		})
	}
}

func TestLoadImportSettings(t *testing.T) {
	for _, off := range []map[string]string{
		nil,
		{"IMPORT_ENABLED": "false", "IMPORT_STAGING_DIR": "relative/marker", "IMPORT_FOLDER_ID": "camera-roll"},
		{"IMPORT_STAGING_DIR": "/srv/staging", "IMPORT_FOLDER_ID": "3"},
	} {
		c := loadOK(t, off)
		require.False(t, c.ImportEnabled, "%v", off)
		require.Empty(t, c.ImportStagingDir, "%v", off)
		require.Zero(t, c.ImportFolderID, "%v", off)
	}

	c := loadOK(t, map[string]string{
		"IMPORT_ENABLED": "true", "IMPORT_STAGING_DIR": "/srv//staging/./camera/", "IMPORT_FOLDER_ID": "12",
	})
	require.True(t, c.ImportEnabled)
	require.Equal(t, "/srv/staging/camera", c.ImportStagingDir)
	require.Equal(t, int64(12), c.ImportFolderID)
}

func TestLoadRejectsImportSettings(t *testing.T) {
	on := func(name, value string) map[string]string {
		m := map[string]string{"IMPORT_ENABLED": "true", "IMPORT_STAGING_DIR": "/srv/staging", "IMPORT_FOLDER_ID": "1"}
		m[name] = value
		return m
	}
	for _, name := range []string{"IMPORT_STAGING_DIR", "IMPORT_FOLDER_ID"} {
		c, err := load(required(), on(name, ""))
		require.EqualError(t, err, "required env var "+name+" is not set")
		require.Nil(t, c)
	}
	for _, tc := range []struct{ name, value string }{
		{"IMPORT_ENABLED", "yes-marker"},
		{"IMPORT_ENABLED", "TRUE"},
		{"IMPORT_ENABLED", "1"},
		{"IMPORT_STAGING_DIR", "relative/marker"},
		{"IMPORT_STAGING_DIR", "./marker"},
		{"IMPORT_FOLDER_ID", "camera-roll"},
		{"IMPORT_FOLDER_ID", "0"},
		{"IMPORT_FOLDER_ID", "-1"},
		{"IMPORT_FOLDER_ID", "99999999999999999999"},
	} {
		t.Run(tc.name+" "+tc.value, func(t *testing.T) {
			requireInvalid(t, tc.name, tc.value, on(tc.name, tc.value))
		})
	}
}

func TestLoadReleaseRepo(t *testing.T) {
	require.Empty(t, loadOK(t, nil).ReleaseRepo, "mirroring is off by default")
	for _, repo := range []string{"a/b", "Ali-Sab/cloud-backup-server"} {
		require.Equal(t, repo, loadOK(t, map[string]string{"RELEASE_REPO": repo}).ReleaseRepo)
	}
	for _, repo := range []string{"a", "a/b/c", "a/..", "https://x/y", "owner-marker/name?x"} {
		requireInvalid(t, "RELEASE_REPO", repo, map[string]string{"RELEASE_REPO": repo})
	}
}

func TestLimits(t *testing.T) {
	limits := func(m map[string]string) (int64, int64, error) {
		return Limits(func(k string) string { return m[k] })
	}
	minFree, maxUpload, err := limits(nil)
	require.NoError(t, err)
	require.Equal(t, int64(1073741824), minFree)
	require.Equal(t, int64(10737418240), maxUpload)

	minFree, maxUpload, err = limits(map[string]string{"MIN_FREE_BYTES": "0", "MAX_UPLOAD_BYTES": "77"})
	require.NoError(t, err)
	require.Zero(t, minFree)
	require.Equal(t, int64(77), maxUpload)

	for name, value := range map[string]string{"MIN_FREE_BYTES": "-1", "MAX_UPLOAD_BYTES": "0"} {
		_, _, err = limits(map[string]string{name: value})
		require.ErrorContains(t, err, "invalid env var "+name+": ")
	}
}
