package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/releases"
)

const (
	relExe   = "CloudBackup-1.2.3-win-setup.exe"
	relDmg   = "CloudBackup-1.2.3-mac.dmg"
	relFiles = "/backup/api/releases/files/"
)

func releaseContent() map[string]string {
	feed := func(name string) string {
		return "version: 1.2.3\nfiles:\n  - url: " + name + "\n    sha512: q83vEjRWeJA=\n    size: 10\npath: " + name +
			"\nsha512: q83vEjRWeJA=\nreleaseDate: '2026-12-20T10:00:00.000Z'\n"
	}
	return map[string]string{
		relExe:           "0123456789 windows installer",
		relDmg:           "mac installer",
		"latest.yml":     feed(relExe),
		"latest-mac.yml": feed(relDmg),
	}
}

// filledMirror mirrors release 1.2.3 from a fake GitHub into dir.
func filledMirror(t *testing.T, dir string) *releases.Mirror {
	t.Helper()
	content := releaseContent()
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/repos/own/name/releases/latest" {
			_, _ = io.WriteString(w, content[strings.TrimPrefix(r.URL.Path, "/dl/")])
			return
		}
		var assets []map[string]any
		for name, body := range content {
			assets = append(assets, map[string]any{
				"name": name, "size": len(body), "digest": "sha256:" + shaOf([]byte(body)), "state": "uploaded",
				"browser_download_url": srv.URL + "/dl/" + name,
			})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v1.2.3", "published_at": "2026-12-20T10:00:00Z", "assets": assets,
		})
	}))
	t.Cleanup(srv.Close)
	m, err := releases.New(releases.Options{
		Repo: "own/name", DataDir: dir, APIBase: srv.URL, AssetPrefix: srv.URL + "/dl/",
		Free: func() (uint64, error) { return 1 << 40, nil },
		Logf: func(string, ...any) {},
	})
	require.NoError(t, err)
	require.NoError(t, m.Refresh(ctx))
	return m
}

func TestReleasesMirrorOff(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	require.Equal(t, "null", rawField(t, a.get("/backup/api/releases/latest"), "release"))
	for _, name := range []string{relExe, "latest.yml"} {
		requireError(t, a.get(relFiles+name), http.StatusNotFound, notFound)
	}
}

func TestReleasesNothingMirroredYet(t *testing.T) {
	e := newEnv(t)
	m, err := releases.New(releases.Options{Repo: "own/name", DataDir: e.dir, Logf: func(string, ...any) {}})
	require.NoError(t, err)
	e.s.SetReleases(m)
	a := e.bearer("alice", 7)
	require.Equal(t, "null", rawField(t, a.get("/backup/api/releases/latest"), "release"))
	requireError(t, a.get(relFiles+"latest.yml"), http.StatusNotFound, notFound)
}

func TestLatestRelease(t *testing.T) {
	e := newEnv(t)
	e.s.SetReleases(filledMirror(t, e.dir))
	a := e.bearer("alice", 7)
	type body struct {
		Release struct {
			Version     string           `json:"version"`
			PublishedAt int64            `json:"published_at"`
			Files       []map[string]any `json:"files"`
		} `json:"release"`
	}
	got := decode[body](t, a.get("/backup/api/releases/latest"), http.StatusOK).Release
	require.Equal(t, "1.2.3", got.Version)
	require.Equal(t, int64(1797760800000), got.PublishedAt, "2026-12-20T10:00:00Z")
	require.ElementsMatch(t, []map[string]any{
		{"platform": "windows", "name": relExe, "size": float64(len(releaseContent()[relExe]))},
		{"platform": "mac", "name": relDmg, "size": float64(len(releaseContent()[relDmg]))},
	}, got.Files)
}

func TestReleaseFileDownload(t *testing.T) {
	e := newEnv(t)
	e.s.SetReleases(filledMirror(t, e.dir))
	a := e.bearer("alice", 7)
	web := e.session("bob", 8, auth.KindWeb, "", true)
	cookie := map[string]string{"Cookie": auth.CookieSession + "=" + web.token}

	for name, want := range releaseContent() {
		ctype := "application/octet-stream"
		if strings.HasSuffix(name, ".yml") {
			ctype = "text/yaml; charset=utf-8"
		}
		for who, r := range map[string]*result{
			"bearer": a.get(relFiles + name),
			"cookie": e.do("GET", relFiles+name, nil, cookie),
		} {
			requireStatus(t, r, http.StatusOK)
			require.Equal(t, want, string(r.body), "%s %s", who, name)
			require.Equal(t, ctype, r.header.Get("Content-Type"), name)
			require.Equal(t, `attachment; filename="`+name+`"`, r.header.Get("Content-Disposition"))
			require.Equal(t, "no-store", r.header.Get("Cache-Control"))
			require.Equal(t, "nosniff", r.header.Get("X-Content-Type-Options"))
		}

		head := a.do("HEAD", relFiles+name, nil, nil)
		requireStatus(t, head, http.StatusOK)
		require.Equal(t, strconv.Itoa(len(want)), head.header.Get("Content-Length"), name)
		require.Empty(t, head.body)
	}

	part := a.do("GET", relFiles+relExe, nil, map[string]string{"Range": "bytes=2-5"})
	requireStatus(t, part, http.StatusPartialContent)
	require.Equal(t, "2345", string(part.body))
	require.Equal(t, "bytes 2-5/"+strconv.Itoa(len(releaseContent()[relExe])), part.header.Get("Content-Range"))
}

func TestReleaseFileRefusals(t *testing.T) {
	e := newEnv(t)
	e.s.SetReleases(filledMirror(t, e.dir))
	a := e.bearer("alice", 7)
	requireStatus(t, a.get(relFiles+relExe), http.StatusOK) // positive control

	for _, name := range []string{"manifest.json", "current", "..%2Fcurrent", "other.exe", "CloudBackup-1.2.3-mac.zip"} {
		requireError(t, a.get(relFiles+name), http.StatusNotFound, notFound)
	}
	requireStatus(t, e.do("GET", relFiles+relExe, nil, nil), http.StatusUnauthorized)
	requireStatus(t, e.do("GET", "/backup/api/releases/latest", nil, nil), http.StatusUnauthorized)
	for _, target := range []string{relFiles + relExe, "/backup/api/releases/latest"} {
		funnel := a.do("GET", target, nil, map[string]string{"Tailscale-Funnel-Request": "?1"})
		requireStatus(t, funnel, http.StatusNotFound)
		require.Contains(t, funnel.header.Get("Content-Type"), "text/plain")
	}
}

func TestReleaseFileUnreadableIsHidden(t *testing.T) {
	e := newEnv(t)
	e.s.SetReleases(filledMirror(t, e.dir))
	a := e.bearer("alice", 7)
	require.NoError(t, os.Remove(filepath.Join(e.dir, "releases", "1.2.3", relDmg)))
	logs := captureLog(t)
	requireError(t, a.get(relFiles+relDmg), http.StatusInternalServerError, "server_error")
	require.Contains(t, logs.String(), "error: ")
	require.NotContains(t, logs.String(), e.dir)
	require.NotContains(t, logs.String(), a.token)
}
