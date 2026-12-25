package web

import (
	"mime"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

// TestCSPMatchesApprovedString guards copy drift in the approved constant.
func TestCSPMatchesApprovedString(t *testing.T) {
	const approved = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
	require.Equal(t, approved, CSP)
}

// get serves one GET directly through Handler, without the router.
func get(t *testing.T, target string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
	return rec
}

func requireServedWithCache(t *testing.T, target, file, mediaType, cache string) {
	t.Helper()
	rec := get(t, target)
	require.Equal(t, http.StatusOK, rec.Code, target)
	mt, _, err := mime.ParseMediaType(rec.Header().Get("Content-Type"))
	require.NoError(t, err, target)
	require.Equal(t, mediaType, mt, target)
	want, err := static.ReadFile(file)
	require.NoError(t, err)
	require.Equal(t, want, rec.Body.Bytes(), target)
	require.Equal(t, CSP, rec.Header().Get("Content-Security-Policy"), target)
	require.Equal(t, cache, rec.Header().Get("Cache-Control"), target)
}

func requireServed(t *testing.T, target, file, mediaType string) {
	t.Helper()
	requireServedWithCache(t, target, file, mediaType, "no-cache")
}

func TestHandlerServesIndex(t *testing.T) {
	requireServed(t, "/backup/", "static/index.html", "text/html")
}

func TestHandlerServesAppJS(t *testing.T) {
	requireServed(t, "/backup/app.js", "static/app.js", "text/javascript")
}

func TestHandlerServesThemeJS(t *testing.T) {
	requireServed(t, "/backup/theme.js", "static/theme.js", "text/javascript")
}

func TestHandlerServesStyleCSS(t *testing.T) {
	requireServed(t, "/backup/style.css", "static/style.css", "text/css")
}

func TestHandlerServesFonts(t *testing.T) {
	const fontCache = "public, max-age=31536000, immutable"
	requireServedWithCache(t, "/backup/fonts/inter-latin-wght-normal.woff2", "static/fonts/inter-latin-wght-normal.woff2", "font/woff2", fontCache)
	requireServedWithCache(t, "/backup/fonts/jetbrains-mono-latin-wght-normal.woff2", "static/fonts/jetbrains-mono-latin-wght-normal.woff2", "font/woff2", fontCache)
}

func TestHandlerRejectsOtherPaths(t *testing.T) {
	for _, target := range []string{
		"/backup",
		"/backup/x",
		"/backup/../go.mod",
		"/backup/app.js/x",
		"/backup/index.html",
		"/backup/static/index.html",
		"/backup/%2e%2e/go.mod",
		"/backup/style.css/",
		"/backup/fonts/",
		"/backup/fonts/other.woff2",
	} {
		t.Run(target, func(t *testing.T) {
			rec := get(t, target)
			require.Equal(t, http.StatusNotFound, rec.Code, target)
			require.Equal(t, "404 page not found\n", rec.Body.String(), target)
		})
	}

	t.Run("query on the page path is ignored", func(t *testing.T) {
		rec := get(t, "/backup/?x=1")
		require.Equal(t, http.StatusOK, rec.Code)
	})
}
