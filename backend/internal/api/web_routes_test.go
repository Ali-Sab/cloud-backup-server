package api

import (
	"mime"
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/web"
)

// TestBackupRedirectAndWebRoutes checks the public page routes and that the /backup/
// mount shadows no API route. No cookie or Origin is needed: these routes are public.
func TestBackupRedirectAndWebRoutes(t *testing.T) {
	e := newEnv(t)

	requireMediaType := func(t *testing.T, r *result, want string) {
		t.Helper()
		mt, _, err := mime.ParseMediaType(r.header.Get("Content-Type"))
		require.NoError(t, err)
		require.Equal(t, want, mt)
	}

	t.Run("redirect", func(t *testing.T) {
		r := e.do("GET", "/backup", nil, nil)
		requireStatus(t, r, http.StatusMovedPermanently)
		require.Equal(t, "/backup/", r.header.Get("Location"))
	})

	t.Run("index", func(t *testing.T) {
		r := e.do("GET", "/backup/", nil, nil)
		requireStatus(t, r, http.StatusOK)
		requireMediaType(t, r, "text/html")
		require.Equal(t, web.CSP, r.header.Get("Content-Security-Policy"))
		require.Equal(t, "no-cache", r.header.Get("Cache-Control"))
		require.Equal(t, "nosniff", r.header.Get("X-Content-Type-Options"))
	})

	t.Run("app.js", func(t *testing.T) {
		r := e.do("GET", "/backup/app.js", nil, nil)
		requireStatus(t, r, http.StatusOK)
		requireMediaType(t, r, "text/javascript")
	})

	t.Run("style.css", func(t *testing.T) {
		r := e.do("GET", "/backup/style.css", nil, nil)
		requireStatus(t, r, http.StatusOK)
		requireMediaType(t, r, "text/css")
	})

	for path, want := range map[string]string{
		"/backup/theme.js": "text/javascript",
		"/backup/fonts/inter-latin-wght-normal.woff2":          "font/woff2",
		"/backup/fonts/jetbrains-mono-latin-wght-normal.woff2": "font/woff2",
	} {
		t.Run(path, func(t *testing.T) {
			r := e.do("GET", path, nil, nil)
			requireStatus(t, r, http.StatusOK)
			requireMediaType(t, r, want)
			require.Equal(t, web.CSP, r.header.Get("Content-Security-Policy"))
			require.NotEmpty(t, r.body)
		})
	}

	t.Run("unknown page path is not found", func(t *testing.T) {
		r := e.do("GET", "/backup/no-such-thing", nil, nil)
		requireStatus(t, r, http.StatusNotFound)
	})

	t.Run("funnel gate covers the page", func(t *testing.T) {
		r := e.do("GET", "/backup/", nil, map[string]string{"Tailscale-Funnel-Request": "?1"})
		requireStatus(t, r, http.StatusNotFound)
	})

	t.Run("API route is not shadowed", func(t *testing.T) {
		r := e.do("GET", "/backup/api/folders", nil, nil)
		requireStatus(t, r, http.StatusUnauthorized)
	})
}
