package releases

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

var bg = context.Background()

const (
	repo      = "own/name"
	published = "2026-12-20T10:00:00Z"
)

var publishedMs = time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC).UnixMilli()

func exeName(v string) string { return "CloudBackup-" + v + "-win-setup.exe" }
func dmgName(v string) string { return "CloudBackup-" + v + "-mac.dmg" }
func zipName(v string) string { return "CloudBackup-" + v + "-mac.zip" }

func fourNames(v string) []string {
	return []string{exeName(v), dmgName(v), "latest.yml", "latest-mac.yml"}
}

// feedYML is a feed file in the shape that electron-builder writes.
func feedYML(v string, names ...string) string {
	s := "version: " + v + "\nfiles:\n"
	for _, n := range names {
		s += "  - url: " + n + "\n    sha512: q83vEjRWeJA=\n    size: 123\n"
	}
	return s + "path: " + names[0] + "\nsha512: q83vEjRWeJA=\nreleaseDate: '2026-12-20T10:00:00.000Z'\n"
}

func digestOf(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

type ghAsset struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Digest string `json:"digest"`
	State  string `json:"state"`
	URL    string `json:"browser_download_url"`

	body []byte // what the download gives; it can differ from Size and Digest
	code int    // download status, 0 means 200
}

// fakeGH serves the two GitHub endpoints that the mirror reads.
type fakeGH struct {
	mu          sync.Mutex
	srv         *httptest.Server
	tag         string
	draft       bool
	prerelease  bool
	apiStatus   int // 0 means 200
	assets      []*ghAsset
	apiHeaders  http.Header
	downloads   []string // asset names, in request order
	auth        []string // Authorization of every request
	apiRequests int
	// intercept can answer a download itself. It returns false to serve the asset.
	intercept func(w http.ResponseWriter, r *http.Request, name string) bool
}

func newFakeGH(t *testing.T, tls bool) *fakeGH {
	t.Helper()
	g := &fakeGH{apiStatus: http.StatusNotFound}
	h := http.HandlerFunc(g.serve)
	if tls {
		g.srv = httptest.NewTLSServer(h)
	} else {
		g.srv = httptest.NewServer(h)
	}
	t.Cleanup(g.srv.Close)
	return g
}

func (g *fakeGH) serve(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	g.auth = append(g.auth, r.Header.Get("Authorization"))
	if r.URL.Path == "/repos/"+repo+"/releases/latest" {
		defer g.mu.Unlock()
		g.apiRequests++
		g.apiHeaders = r.Header.Clone()
		if g.apiStatus != 0 {
			w.WriteHeader(g.apiStatus)
			_, _ = io.WriteString(w, `{"message":"Not Found"}`)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": g.tag, "draft": g.draft, "prerelease": g.prerelease,
			"published_at": published, "assets": g.assets,
		})
		return
	}
	name := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
	g.downloads = append(g.downloads, name)
	var found ghAsset
	ok := false
	for _, a := range g.assets {
		if a.Name == name {
			found, ok = *a, true
		}
	}
	intercept := g.intercept
	g.mu.Unlock()
	if intercept != nil && intercept(w, r, name) {
		return
	}
	if !ok {
		http.NotFound(w, r)
		return
	}
	if found.code != 0 {
		w.WriteHeader(found.code)
	}
	_, _ = w.Write(found.body)
}

// publish makes v the latest release, with good assets.
func (g *fakeGH) publish(v string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.apiStatus, g.tag, g.draft, g.prerelease, g.assets = 0, "v"+v, false, false, nil
	for name, body := range map[string][]byte{
		exeName(v):       []byte("windows installer " + v + strings.Repeat("w", 100)),
		dmgName(v):       []byte("mac installer " + v + strings.Repeat("m", 70)),
		zipName(v):       []byte("mac zip " + v),
		"latest.yml":     []byte(feedYML(v, exeName(v))),
		"latest-mac.yml": []byte(feedYML(v, zipName(v), dmgName(v))),
	} {
		g.assets = append(g.assets, &ghAsset{
			Name: name, Size: int64(len(body)), Digest: digestOf(body), State: "uploaded",
			URL: g.srv.URL + "/dl/v" + v + "/" + name, body: body,
		})
	}
}

func (g *fakeGH) asset(name string) *ghAsset {
	for _, a := range g.assets {
		if a.Name == name {
			return a
		}
	}
	panic("no asset " + name)
}

func (g *fakeGH) body(name string) []byte {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.asset(name).body
}

// setBody replaces the bytes of an asset and keeps size and digest true.
func (g *fakeGH) setBody(name string, body []byte) {
	a := g.asset(name)
	a.body, a.Size, a.Digest = body, int64(len(body)), digestOf(body)
}

func (g *fakeGH) downloadCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.downloads)
}

// downloadsSince gives the names requested after the first n downloads.
func (g *fakeGH) downloadsSince(n int) []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string(nil), g.downloads[n:]...)
}

type logLines struct {
	mu    sync.Mutex
	lines []string
}

func (l *logLines) logf(f string, a ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, fmt.Sprintf(f, a...))
}

func (l *logLines) all() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.lines...)
}

func options(g *fakeGH, dir string) Options {
	return Options{
		Repo: repo, DataDir: dir, APIBase: g.srv.URL, AssetPrefix: g.srv.URL + "/dl/",
		Free: func() (uint64, error) { return 1 << 40, nil },
		Logf: (&logLines{}).logf,
	}
}

func newMirror(t *testing.T, o Options) *Mirror {
	t.Helper()
	m, err := New(o)
	require.NoError(t, err)
	require.NotNil(t, m)
	return m
}

func readOpen(t *testing.T, m *Mirror, name string) string {
	t.Helper()
	f, mod, err := m.Open(name)
	require.NoError(t, err, name)
	defer f.Close()
	info, err := f.Stat()
	require.NoError(t, err)
	require.True(t, mod.Equal(info.ModTime()), "%s: modification time", name)
	b, err := io.ReadAll(f)
	require.NoError(t, err)
	return string(b)
}

func requireServes(t *testing.T, m *Mirror, v string, want map[string]string) {
	t.Helper()
	rel, ok := m.Latest()
	require.True(t, ok)
	require.Equal(t, v, rel.Version)
	for name, body := range want {
		require.Equal(t, body, readOpen(t, m, name), name)
	}
}

func snapshot(g *fakeGH, v string) map[string]string {
	out := map[string]string{}
	for _, n := range fourNames(v) {
		out[n] = string(g.body(n))
	}
	return out
}

func entries(t *testing.T, dir string) []string {
	t.Helper()
	list, err := os.ReadDir(dir)
	require.NoError(t, err)
	var out []string
	for _, e := range list {
		out = append(out, e.Name())
	}
	return out
}

func currentOf(t *testing.T, dir string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "releases", "current"))
	require.NoError(t, err)
	return strings.TrimSpace(string(b))
}

// mirrored returns a mirror that holds version 1.0.0.
func mirrored(t *testing.T) (*fakeGH, string, *Mirror, map[string]string) {
	t.Helper()
	g, dir := newFakeGH(t, false), t.TempDir()
	g.publish("1.0.0")
	m := newMirror(t, options(g, dir))
	require.NoError(t, m.Refresh(bg))
	return g, dir, m, snapshot(g, "1.0.0")
}

func TestValidRepo(t *testing.T) {
	for _, tc := range []struct {
		repo string
		want bool
	}{
		{"a/b", true},
		{"Ali-Sab/cloud-backup-server", true},
		{"a/.github", true},
		{"a9/b_c.d", true},
		{"a/...", true},
		{"", false},
		{"a", false},
		{"a/", false},
		{"/b", false},
		{"a/b/c", false},
		{"a/.", false},
		{"a/..", false},
		{"a_b/c", false},
		{"a.b/c", false},
		{"a b/c", false},
		{"a/b c", false},
		{"a/b\n", false},
		{"a/b?x=1", false},
		{"https://x/y", false},
	} {
		require.Equal(t, tc.want, ValidRepo(tc.repo), "%q", tc.repo)
	}
}

func TestNewRejectsBadRepo(t *testing.T) {
	g := newFakeGH(t, false)
	newMirror(t, options(g, t.TempDir())) // positive control
	o := options(g, t.TempDir())
	o.Repo = "a/.."
	m, err := New(o)
	require.Error(t, err)
	require.Nil(t, m)
}

func TestRefreshMirrorsARelease(t *testing.T) {
	g, dir := newFakeGH(t, false), t.TempDir()
	g.publish("1.2.3")
	m := newMirror(t, options(g, dir))
	_, ok := m.Latest()
	require.False(t, ok, "nothing before the first refresh")
	require.NoError(t, m.Refresh(bg))

	rel, ok := m.Latest()
	require.True(t, ok)
	require.Equal(t, "1.2.3", rel.Version)
	require.Equal(t, publishedMs, rel.PublishedAt)
	require.ElementsMatch(t, []File{
		{Platform: "windows", Name: "CloudBackup-1.2.3-win-setup.exe", Size: int64(len(g.body(exeName("1.2.3"))))},
		{Platform: "mac", Name: "CloudBackup-1.2.3-mac.dmg", Size: int64(len(g.body(dmgName("1.2.3"))))},
	}, rel.Files)
	requireServes(t, m, "1.2.3", snapshot(g, "1.2.3"))

	require.ElementsMatch(t, fourNames("1.2.3"), g.downloads, "the zip is not downloaded")
	require.Equal(t, "application/vnd.github+json", g.apiHeaders.Get("Accept"))
	require.Equal(t, "cloud-backup-server", g.apiHeaders.Get("User-Agent"))
	for _, a := range g.auth {
		require.Empty(t, a, "no token is sent")
	}

	rdir := filepath.Join(dir, "releases")
	require.ElementsMatch(t, []string{"current", "1.2.3"}, entries(t, rdir))
	require.Equal(t, "1.2.3", currentOf(t, dir))
	vdir := filepath.Join(rdir, "1.2.3")
	require.ElementsMatch(t, append(fourNames("1.2.3"), "manifest.json"), entries(t, vdir))
	manifest, err := os.ReadFile(filepath.Join(vdir, "manifest.json"))
	require.NoError(t, err)
	var onDisk Release
	require.NoError(t, json.Unmarshal(manifest, &onDisk))
	require.Equal(t, rel, onDisk)

	for _, p := range []string{rdir, vdir, filepath.Join(vdir, exeName("1.2.3")), filepath.Join(vdir, "latest.yml")} {
		info, err := os.Stat(p)
		require.NoError(t, err)
		require.Zero(t, info.Mode().Perm()&0o077, "%s is owner-only", p)
	}
}

func TestLatestReturnsACopy(t *testing.T) {
	_, _, m, _ := mirrored(t)
	first, ok := m.Latest()
	require.True(t, ok)
	require.Len(t, first.Files, 2)
	want := first.Files[0]
	first.Files[0].Name = "changed"
	second, _ := m.Latest()
	require.Equal(t, want, second.Files[0])
}

func TestOpenRefusesOtherNames(t *testing.T) {
	_, _, m, want := mirrored(t)
	requireServes(t, m, "1.0.0", want) // positive control
	for _, name := range []string{
		"manifest.json", "current", "../current", "", ".", "..", zipName("1.0.0"), exeName("9.9.9"),
		"../1.0.0/latest.yml", "./latest.yml", "LATEST.YML",
	} {
		f, _, err := m.Open(name)
		require.ErrorIs(t, err, ErrNotFound, "%q", name)
		require.Nil(t, f, "%q", name)
	}
}

func TestOpenWithoutReleaseIsNotFound(t *testing.T) {
	m := newMirror(t, options(newFakeGH(t, false), t.TempDir()))
	_, _, err := m.Open("latest.yml")
	require.ErrorIs(t, err, ErrNotFound)
}

func TestRefreshNothingPublished(t *testing.T) {
	g, dir := newFakeGH(t, false), t.TempDir()
	m := newMirror(t, options(g, dir))
	require.NoError(t, m.Refresh(bg), "404 is not an error")
	_, ok := m.Latest()
	require.False(t, ok)
	require.Equal(t, 1, g.apiRequests)

	g.publish("1.0.0")
	require.NoError(t, m.Refresh(bg))
	g.apiStatus = http.StatusNotFound
	require.NoError(t, m.Refresh(bg))
	requireServes(t, m, "1.0.0", snapshot(g, "1.0.0"))
}

func TestRefreshReportsAPIErrors(t *testing.T) {
	g, _, m, want := mirrored(t)
	g.apiStatus = http.StatusInternalServerError
	require.ErrorContains(t, m.Refresh(bg), "500")
	g.apiStatus = http.StatusForbidden
	require.ErrorContains(t, m.Refresh(bg), "403")
	requireServes(t, m, "1.0.0", want)
}

func TestRefreshIgnoresDraftAndPrerelease(t *testing.T) {
	for _, kind := range []string{"draft", "prerelease"} {
		t.Run(kind, func(t *testing.T) {
			g, dir, m, want := mirrored(t)
			g.publish("1.1.0")
			g.draft, g.prerelease = kind == "draft", kind == "prerelease"
			before := g.downloadCount()
			require.NoError(t, m.Refresh(bg))
			require.Equal(t, before, g.downloadCount())
			requireServes(t, m, "1.0.0", want)

			// Positive control: the same release is taken when it is published.
			g.draft, g.prerelease = false, false
			require.NoError(t, m.Refresh(bg))
			require.Equal(t, "1.1.0", currentOf(t, dir))
		})
	}
}

func TestRefreshSameTagDownloadsNothing(t *testing.T) {
	g, _, m, want := mirrored(t)
	require.Equal(t, 4, g.downloadCount())
	g.setBody(exeName("1.0.0"), []byte("changed under the same tag"))
	require.NoError(t, m.Refresh(bg))
	require.Equal(t, 4, g.downloadCount())
	requireServes(t, m, "1.0.0", want)
}

func TestConcurrentRefreshDownloadsOnce(t *testing.T) {
	g, dir := newFakeGH(t, false), t.TempDir()
	g.publish("1.0.0")
	m := newMirror(t, options(g, dir))
	errs := make(chan error, 4)
	for range 4 {
		go func() { errs <- m.Refresh(bg) }()
	}
	for range 4 {
		require.NoError(t, <-errs)
	}
	require.Equal(t, 4, g.downloadCount())
	requireServes(t, m, "1.0.0", snapshot(g, "1.0.0"))
}

func TestNewerVersionReplacesTheOld(t *testing.T) {
	g, dir, m, _ := mirrored(t)
	old, _, err := m.Open(exeName("1.0.0"))
	require.NoError(t, err)
	defer old.Close()
	wantOld := string(g.body(exeName("1.0.0")))

	g.publish("1.1.0")
	// A directory that a crash left at the target must not block the switch.
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "releases", "1.1.0", "junk"), 0o700))
	require.NoError(t, m.Refresh(bg))
	want := snapshot(g, "1.1.0")
	requireServes(t, m, "1.1.0", want)
	require.ElementsMatch(t, []string{"current", "1.1.0"}, entries(t, filepath.Join(dir, "releases")))
	require.ElementsMatch(t, append(fourNames("1.1.0"), "manifest.json"), entries(t, filepath.Join(dir, "releases", "1.1.0")))
	_, _, err = m.Open(exeName("1.0.0"))
	require.ErrorIs(t, err, ErrNotFound)
	b, err := io.ReadAll(old)
	require.NoError(t, err)
	require.Equal(t, wantOld, string(b), "a download in progress finishes")

	// A new mirror loads it with no network.
	g.srv.Close()
	again := newMirror(t, options(g, dir))
	requireServes(t, again, "1.1.0", want)
	rel, _ := again.Latest()
	require.Equal(t, publishedMs, rel.PublishedAt)
	require.Len(t, rel.Files, 2)
}

func TestRefreshRefusesABadRelease(t *testing.T) {
	const v = "1.1.0"
	exe := exeName(v)
	drop := func(name string) func(*fakeGH) {
		return func(g *fakeGH) {
			for i, a := range g.assets {
				if a.Name == name {
					g.assets = append(g.assets[:i], g.assets[i+1:]...)
					return
				}
			}
		}
	}
	on := func(name string, f func(*ghAsset)) func(*fakeGH) {
		return func(g *fakeGH) { f(g.asset(name)) }
	}
	type bad struct {
		name  string
		names string // the asset that the error must name, or ""
		early bool   // refused before any download
		mod   func(*fakeGH)
	}
	// feedFault marks a case that a feed file causes: no large file may be requested.
	feedFault := func(name string) bool { return strings.Contains(name, "feed ") }
	cases := []bad{
		{"empty digest", exe, true, on(exe, func(a *ghAsset) { a.Digest = "" })},
		{"digest of another kind", exe, true, on(exe, func(a *ghAsset) { a.Digest = "sha1:" + strings.Repeat("a", 40) })},
		{"short digest", exe, true, on(exe, func(a *ghAsset) { a.Digest = "sha256:abc" })},
		{"wrong digest", "", false, on(exe, func(a *ghAsset) { a.Digest = digestOf([]byte("other")) })},
		{"short body", "", false, on(exe, func(a *ghAsset) { a.Size += 3 })},
		// The digest is true for the first Size bytes, so only a length check can see the rest.
		{"long body", "", false, on(exe, func(a *ghAsset) {
			a.Size -= 3
			a.Digest = digestOf(a.body[:a.Size])
		})},
		{"download status", "", false, on(exe, func(a *ghAsset) { a.code = http.StatusInternalServerError })},
		{"installer over the limit", exe, true, on(exe, func(a *ghAsset) { a.Size = 500<<20 + 1 })},
		{"feed over the limit", "latest.yml", true, on("latest.yml", func(a *ghAsset) { a.Size = 64<<10 + 1 })},
		{"size zero", exe, true, on(exe, func(a *ghAsset) { a.Size = 0 })},
		{"not uploaded", dmgName(v), true, on(dmgName(v), func(a *ghAsset) { a.State = "starter" })},
		{"url outside the prefix", exe, true, on(exe, func(a *ghAsset) {
			a.URL = strings.Replace(a.URL, "/dl/", "/elsewhere/", 1)
		})},
		{"version without patch", "", true, func(g *fakeGH) { g.tag = "v1.1" }},
		{"tag with a path", "", true, func(g *fakeGH) { g.tag = "v../x" }},
		{"tag without v", "", true, func(g *fakeGH) { g.tag = v }},
		{"tag with a suffix", "", true, func(g *fakeGH) { g.tag = "v1.1.0-beta.1" }},
		{"windows feed with a remote url", "", false, func(g *fakeGH) {
			g.setBody("latest.yml", []byte(feedYML(v, "https://evil.test/"+exe)))
		}},
		{"windows feed with the dmg", "", false, func(g *fakeGH) {
			g.setBody("latest.yml", []byte(feedYML(v, dmgName(v))))
		}},
		{"mac feed with the exe", "", false, func(g *fakeGH) {
			g.setBody("latest-mac.yml", []byte(feedYML(v, exe)))
		}},
		{"feed of another version", "", false, func(g *fakeGH) {
			g.setBody("latest-mac.yml", []byte(feedYML("1.0.0", dmgName(v))))
		}},
		{"windows feed with a wrong digest", "latest.yml", false, on("latest.yml", func(a *ghAsset) {
			a.Digest = digestOf([]byte("other"))
		})},
		{"mac feed download status", "latest-mac.yml", false, on("latest-mac.yml", func(a *ghAsset) {
			a.code = http.StatusInternalServerError
		})},
	}
	for _, name := range fourNames(v) {
		cases = append(cases, bad{"missing " + name, name, true, drop(name)})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g, dir, m, want := mirrored(t)
			g.publish(v)
			tc.mod(g)
			before := g.downloadCount()
			err := m.Refresh(bg)
			require.Error(t, err)
			if tc.names != "" {
				require.Contains(t, err.Error(), tc.names)
			}
			if tc.early {
				require.Equal(t, before, g.downloadCount(), "refused before any download")
			}
			if feedFault(tc.name) {
				for _, large := range []string{exeName(v), dmgName(v), zipName(v)} {
					require.NotContains(t, g.downloadsSince(before), large, "a bad feed stops before the large files")
				}
			}
			requireServes(t, m, "1.0.0", want)
			require.Equal(t, "1.0.0", currentOf(t, dir))
			require.ElementsMatch(t, []string{"current", "1.0.0"}, entries(t, filepath.Join(dir, "releases")))

			// Positive control: the good release of the same version is taken.
			g.publish(v)
			before = g.downloadCount()
			require.NoError(t, m.Refresh(bg))
			require.ElementsMatch(t, fourNames(v), g.downloadsSince(before))
			requireServes(t, m, v, snapshot(g, v))
		})
	}
}

func TestRefreshNeedsFreeSpace(t *testing.T) {
	const reserve = 1000
	g, dir := newFakeGH(t, false), t.TempDir()
	g.publish("1.0.0")
	var sum int
	for _, n := range fourNames("1.0.0") {
		sum += len(g.body(n))
	}
	free := uint64(sum + reserve - 1)
	o := options(g, dir)
	o.MinFreeBytes = reserve
	o.Free = func() (uint64, error) { return free, nil }
	m := newMirror(t, o)

	require.Error(t, m.Refresh(bg))
	require.Zero(t, g.downloadCount())
	_, ok := m.Latest()
	require.False(t, ok)

	free++
	require.NoError(t, m.Refresh(bg))
	requireServes(t, m, "1.0.0", snapshot(g, "1.0.0"))
}

func TestRefreshStopsWithItsContext(t *testing.T) {
	g, dir, m, want := mirrored(t)
	g.publish("1.1.0")
	ctx, cancel := context.WithCancel(bg)
	defer cancel()
	g.intercept = func(_ http.ResponseWriter, r *http.Request, _ string) bool {
		cancel()
		<-r.Context().Done()
		return true
	}
	require.Error(t, m.Refresh(ctx))
	requireServes(t, m, "1.0.0", want)
	require.ElementsMatch(t, []string{"current", "1.0.0"}, entries(t, filepath.Join(dir, "releases")))
}

// redirected serves every download of g through n redirects, the last one to target.
func redirected(g *fakeGH, target *httptest.Server, n int) {
	var assets sync.Map
	for _, a := range g.assets {
		assets.Store(a.Name, a.body)
	}
	g.intercept = func(w http.ResponseWriter, r *http.Request, name string) bool {
		hop, _ := strconv.Atoi(r.URL.Query().Get("hop"))
		hop++
		base := g.srv.URL
		if hop == n {
			base = target.URL
		}
		if hop <= n {
			http.Redirect(w, r, base+r.URL.Path+"?hop="+strconv.Itoa(hop), http.StatusFound)
			return true
		}
		body, _ := assets.Load(name)
		_, _ = w.Write(body.([]byte))
		return true
	}
}

// storage is a second host that serves the files of g.
func storage(t *testing.T, g *fakeGH, tls bool) *httptest.Server {
	t.Helper()
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
		_, _ = w.Write(g.body(name))
	})
	var s *httptest.Server
	if tls {
		s = httptest.NewTLSServer(h)
	} else {
		s = httptest.NewServer(h)
	}
	t.Cleanup(s.Close)
	return s
}

func TestRefreshRedirects(t *testing.T) {
	for _, tc := range []struct {
		name            string
		fromTLS, toTLS  bool
		hops            int
		wantMirroredErr bool
	}{
		{"to another host", false, false, 1, false},
		{"https to https on another host", true, true, 1, false},
		{"https to http", true, false, 1, true},
		{"five hops", false, false, 5, false},
		{"six hops", false, false, 6, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newFakeGH(t, tc.fromTLS)
			g.publish("1.0.0")
			target := storage(t, g, tc.toTLS)
			redirected(g, target, tc.hops)
			o := options(g, t.TempDir())
			if tc.fromTLS {
				o.Client = g.srv.Client() // httptest servers share one test certificate
			}
			m := newMirror(t, o)
			err := m.Refresh(bg)
			if tc.wantMirroredErr {
				require.Error(t, err)
				require.NotContains(t, err.Error(), "not implemented")
				_, ok := m.Latest()
				require.False(t, ok)
				return
			}
			require.NoError(t, err)
			requireServes(t, m, "1.0.0", snapshot(g, "1.0.0"))
		})
	}
}

type rewrite struct {
	to    string
	mu    sync.Mutex
	hosts []string
}

func (rw *rewrite) RoundTrip(r *http.Request) (*http.Response, error) {
	rw.mu.Lock()
	rw.hosts = append(rw.hosts, r.URL.Scheme+"://"+r.URL.Host)
	rw.mu.Unlock()
	to, err := url.Parse(rw.to)
	if err != nil {
		return nil, err
	}
	c := r.Clone(r.Context())
	c.URL.Scheme, c.URL.Host, c.Host = to.Scheme, to.Host, to.Host
	return http.DefaultTransport.RoundTrip(c)
}

// The defaults are api.github.com and the download URL of the configured repository.
func TestDefaultURLs(t *testing.T) {
	g := newFakeGH(t, false)
	g.publish("1.0.0")
	rw := &rewrite{to: g.srv.URL}
	o := options(g, t.TempDir())
	o.APIBase, o.AssetPrefix, o.Client = "", "", &http.Client{Transport: rw}
	m := newMirror(t, o)

	for _, a := range g.assets {
		a.URL = "https://github.com/other/name/releases/download/v1.0.0/" + a.Name
	}
	require.Error(t, m.Refresh(bg), "a download of another repository is refused")
	require.Zero(t, g.downloadCount())

	for _, a := range g.assets {
		a.URL = "https://github.com/own/name/releases/download/v1.0.0/" + a.Name
	}
	require.NoError(t, m.Refresh(bg))
	requireServes(t, m, "1.0.0", snapshot(g, "1.0.0"))
	require.Contains(t, rw.hosts, "https://api.github.com")
	require.Contains(t, rw.hosts, "https://github.com")
}

// GitHub names are not case-sensitive, and its download URLs keep the registered case.
func TestDownloadURLCaseDiffersFromRepo(t *testing.T) {
	g := newFakeGH(t, false)
	g.publish("1.0.0")
	rw := &rewrite{to: g.srv.URL}
	o := options(g, t.TempDir()) // Repo is "own/name"
	o.APIBase, o.AssetPrefix, o.Client = "", "", &http.Client{Transport: rw}
	m := newMirror(t, o)
	at := func(base string) {
		for _, a := range g.assets {
			a.URL = base + a.Name
		}
	}

	for _, base := range []string{
		"https://github.com/Other/Name/releases/download/v1.0.0/",
		"https://github.com/Own/Name-other/releases/download/v1.0.0/",
		"http://github.com/Own/Name/releases/download/v1.0.0/",
		"x", // shorter than the expected prefix
	} {
		at(base)
		require.Error(t, m.Refresh(bg), "%q", base)
		require.Zero(t, g.downloadCount(), "%q", base)
	}

	at("https://github.com/Own/Name/releases/download/v1.0.0/")
	require.NoError(t, m.Refresh(bg))
	requireServes(t, m, "1.0.0", snapshot(g, "1.0.0"))
}

func TestNewStartsEmptyOnDamagedData(t *testing.T) {
	write := func(t *testing.T, path, s string) {
		t.Helper()
		require.NoError(t, os.WriteFile(path, []byte(s), 0o600))
	}
	remove := func(name string) func(*testing.T, string) {
		return func(t *testing.T, rdir string) {
			t.Helper()
			require.NoError(t, os.Remove(filepath.Join(rdir, "1.0.0", name)))
		}
	}
	type damage struct {
		name string
		f    func(*testing.T, string)
	}
	cases := []damage{
		{"garbage in current", func(t *testing.T, r string) { write(t, filepath.Join(r, "current"), "garbage") }},
		{"a path in current", func(t *testing.T, r string) { write(t, filepath.Join(r, "current"), "../releases/1.0.0") }},
		{"empty current", func(t *testing.T, r string) { write(t, filepath.Join(r, "current"), "") }},
		{"unknown version in current", func(t *testing.T, r string) { write(t, filepath.Join(r, "current"), "2.0.0") }},
		{"broken manifest", func(t *testing.T, r string) { write(t, filepath.Join(r, "1.0.0", "manifest.json"), "{") }},
		{"short installer", func(t *testing.T, r string) { write(t, filepath.Join(r, "1.0.0", exeName("1.0.0")), "x") }},
		{"a directory for a feed", func(t *testing.T, r string) {
			p := filepath.Join(r, "1.0.0", "latest.yml")
			require.NoError(t, os.Remove(p))
			require.NoError(t, os.Mkdir(p, 0o700))
		}},
	}
	for _, n := range append(fourNames("1.0.0"), "manifest.json") {
		cases = append(cases, damage{"missing " + n, remove(n)})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g, dir, _, want := mirrored(t)
			requireServes(t, newMirror(t, options(g, dir)), "1.0.0", want) // positive control
			tc.f(t, filepath.Join(dir, "releases"))

			logs := &logLines{}
			o := options(g, dir)
			o.Logf = logs.logf
			m := newMirror(t, o)
			_, ok := m.Latest()
			require.False(t, ok)
			_, _, err := m.Open("latest.yml")
			require.ErrorIs(t, err, ErrNotFound)
			require.Len(t, logs.all(), 1)

			// The next refresh repairs it.
			require.NoError(t, m.Refresh(bg))
			requireServes(t, m, "1.0.0", want)
		})
	}
}

func TestNewRemovesLeftoverDownloads(t *testing.T) {
	g, dir, _, want := mirrored(t)
	tmp := filepath.Join(dir, "releases", ".tmp-123")
	require.NoError(t, os.MkdirAll(tmp, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(tmp, "half"), []byte("x"), 0o600))
	m := newMirror(t, options(g, dir))
	require.NoDirExists(t, tmp)
	requireServes(t, m, "1.0.0", want)
}

func TestRunRefreshesAtOnceAndStops(t *testing.T) {
	g := newFakeGH(t, false)
	g.publish("1.0.0")
	m := newMirror(t, options(g, t.TempDir()))
	ctx, cancel := context.WithCancel(bg)
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); m.Run(ctx) }()
	require.Eventually(t, func() bool { _, ok := m.Latest(); return ok }, 5*time.Second, 10*time.Millisecond)
	select {
	case <-done:
		t.Fatal("Run returned before its context ended")
	case <-time.After(100 * time.Millisecond):
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not stop")
	}
}

func TestRunLogsARefreshError(t *testing.T) {
	g := newFakeGH(t, false)
	g.apiStatus = http.StatusInternalServerError
	logs := &logLines{}
	o := options(g, t.TempDir())
	o.Logf = logs.logf
	m := newMirror(t, o)
	ctx, cancel := context.WithCancel(bg)
	done := make(chan struct{})
	go func() { defer close(done); m.Run(ctx) }()
	defer func() { cancel(); <-done }()
	require.Eventually(t, func() bool { return strings.Contains(strings.Join(logs.all(), "\n"), "500") },
		5*time.Second, 10*time.Millisecond)
}
