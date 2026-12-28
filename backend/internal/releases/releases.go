// Package releases keeps a verified copy of the newest published GitHub release.
package releases

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/fsutil"
	"github.com/ali-sab/cloudbackupserver/backend/internal/reponame"
)

const refreshEvery = time.Hour

const (
	maxAssetBytes int64 = 500 << 20
	maxFeedBytes  int64 = 64 << 10
	maxAPIBytes   int64 = 1 << 20
	assetTimeout        = 30 * time.Minute
)

const (
	apiTimeout   = 30 * time.Second
	maxRedirects = 5
	winFeedName  = "latest.yml"
	macFeedName  = "latest-mac.yml"
	manifestName = "manifest.json"
	currentName  = "current"
)

var (
	versionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
	digestPattern  = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

var ErrNotFound = errors.New("release file not found")

type Options struct {
	Repo         string // "owner/name"
	DataDir      string
	Free         func() (uint64, error)
	MinFreeBytes int64
	APIBase      string               // "" means https://api.github.com
	AssetPrefix  string               // "" means https://github.com/<Repo>/releases/download/
	Client       *http.Client         // nil means a new client
	Logf         func(string, ...any) // nil means log.Printf
}

type File struct {
	Platform string `json:"platform"` // "mac" or "windows"
	Name     string `json:"name"`
	Size     int64  `json:"size"`
}

type Release struct {
	Version     string `json:"version"`
	PublishedAt int64  `json:"published_at"` // Unix ms
	Files       []File `json:"files"`        // the two installers only
}

type Mirror struct {
	o         Options
	dir       string // <DataDir>/releases
	refreshMu sync.Mutex
	mu        sync.RWMutex // guards rel, and keeps its files in place while Open uses them
	rel       *Release     // nil until a release is mirrored
}

type asset struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Digest string `json:"digest"`
	State  string `json:"state"`
	URL    string `json:"browser_download_url"`
}

func winInstaller(v string) string { return "CloudBackup-" + v + "-win-setup.exe" }
func macInstaller(v string) string { return "CloudBackup-" + v + "-mac.dmg" }
func macArchive(v string) string   { return "CloudBackup-" + v + "-mac.zip" }

func isFeed(name string) bool { return name == winFeedName || name == macFeedName }

// fileNames are the files that the mirror keeps for version v.
func fileNames(v string) []string {
	return []string{winInstaller(v), macInstaller(v), winFeedName, macFeedName}
}

func ValidRepo(repo string) bool {
	return reponame.Valid(repo)
}

func New(o Options) (*Mirror, error) {
	if !ValidRepo(o.Repo) {
		return nil, errors.New("release repository must be owner/name")
	}
	if o.APIBase == "" {
		o.APIBase = "https://api.github.com"
	}
	if o.AssetPrefix == "" {
		o.AssetPrefix = "https://github.com/" + o.Repo + "/releases/download/"
	}
	if o.Logf == nil {
		o.Logf = log.Printf
	}
	client := http.Client{}
	if o.Client != nil {
		client = *o.Client
	}
	client.CheckRedirect = checkRedirect
	o.Client = &client

	m := &Mirror{o: o, dir: filepath.Join(o.DataDir, "releases")}
	leftovers, err := filepath.Glob(filepath.Join(m.dir, ".tmp-*"))
	if err != nil {
		return nil, err
	}
	for _, p := range leftovers {
		if err := os.RemoveAll(p); err != nil {
			o.Logf("warn: release: remove a partial download: %v", err)
		}
	}
	rel, err := m.load()
	if err != nil {
		o.Logf("warn: release: the stored release is not usable: %v", err)
	}
	m.rel = rel
	return m, nil
}

// checkRedirect allows another host, because GitHub serves downloads from one.
func checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) > maxRedirects {
		return errors.New("too many redirects")
	}
	if via[0].URL.Scheme == "https" && req.URL.Scheme != "https" {
		return errors.New("redirect from https to another scheme")
	}
	return nil
}

// load reads the stored release. It returns nil and no error when there is none.
func (m *Mirror) load() (*Release, error) {
	data, err := os.ReadFile(filepath.Join(m.dir, currentName))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	v := strings.TrimSpace(string(data))
	if !versionPattern.MatchString(v) {
		return nil, errors.New("current does not hold a version")
	}
	dir := filepath.Join(m.dir, v)
	data, err = os.ReadFile(filepath.Join(dir, manifestName))
	if err != nil {
		return nil, err
	}
	var rel Release
	if err := json.Unmarshal(data, &rel); err != nil {
		return nil, err
	}
	if rel.Version != v || len(rel.Files) != 2 {
		return nil, errors.New("manifest does not match current")
	}
	sizes := map[string]int64{}
	for _, f := range rel.Files {
		sizes[f.Name] = f.Size
	}
	for _, name := range fileNames(v) {
		info, err := os.Lstat(filepath.Join(dir, name))
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("%s is not a regular file", name)
		}
		if name == winInstaller(v) || name == macInstaller(v) {
			if size, ok := sizes[name]; !ok || size != info.Size() {
				return nil, fmt.Errorf("%s has the wrong size", name)
			}
		}
	}
	return &rel, nil
}

// Refresh mirrors the newest published release when it differs from the one held.
func (m *Mirror) Refresh(ctx context.Context) error {
	m.refreshMu.Lock()
	defer m.refreshMu.Unlock()

	latest, err := m.fetchLatest(ctx)
	if err != nil || latest == nil || latest.Draft || latest.Prerelease {
		return err
	}
	v, ok := strings.CutPrefix(latest.Tag, "v")
	if !ok || !versionPattern.MatchString(v) {
		return errors.New("release tag is not v<major>.<minor>.<patch>")
	}
	if held, ok := m.Latest(); ok && held.Version == v {
		return nil
	}
	assets, err := m.pick(v, latest.Assets)
	if err != nil {
		return err
	}
	var total uint64
	for _, a := range assets {
		total += uint64(a.Size)
	}
	free, err := m.o.Free()
	if err != nil {
		return fmt.Errorf("free space: %w", err)
	}
	if free < total+uint64(m.o.MinFreeBytes) {
		return errors.New("not enough free space for the release")
	}

	if err := os.MkdirAll(m.dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(m.dir, ".tmp-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	// The feeds come first, so a bad feed stops the refresh before the large files.
	if err := m.downloadAll(ctx, tmp, assets, isFeed); err != nil {
		return err
	}
	for name, allowed := range map[string][]string{
		winFeedName: {winInstaller(v)},
		macFeedName: {macInstaller(v), macArchive(v)},
	} {
		data, err := os.ReadFile(filepath.Join(tmp, name))
		if err != nil {
			return err
		}
		if err := validateFeed(data, v, allowed); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
	}
	if err := m.downloadAll(ctx, tmp, assets, func(name string) bool { return !isFeed(name) }); err != nil {
		return err
	}

	rel := Release{Version: v, PublishedAt: latest.PublishedAt.UnixMilli()}
	for _, a := range assets {
		switch a.Name {
		case winInstaller(v):
			rel.Files = append(rel.Files, File{Platform: "windows", Name: a.Name, Size: a.Size})
		case macInstaller(v):
			rel.Files = append(rel.Files, File{Platform: "mac", Name: a.Name, Size: a.Size})
		}
	}
	if err := m.store(tmp, rel); err != nil {
		return err
	}
	m.mu.Lock()
	m.rel = &rel
	m.mu.Unlock()
	m.prune(v)
	m.o.Logf("release: mirrored %s", v)
	return nil
}

type githubRelease struct {
	Tag         string    `json:"tag_name"`
	Draft       bool      `json:"draft"`
	Prerelease  bool      `json:"prerelease"`
	PublishedAt time.Time `json:"published_at"`
	Assets      []asset   `json:"assets"`
}

// fetchLatest returns nil and no error when nothing is published.
func (m *Mirror) fetchLatest(ctx context.Context) (*githubRelease, error) {
	ctx, cancel := context.WithTimeout(ctx, apiTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.o.APIBase+"/repos/"+m.o.Repo+"/releases/latest", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "cloud-backup-server")
	res, err := m.o.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("latest release: status %d", res.StatusCode)
	}
	var out githubRelease
	if err := json.NewDecoder(io.LimitReader(res.Body, maxAPIBytes)).Decode(&out); err != nil {
		return nil, fmt.Errorf("latest release: %w", err)
	}
	return &out, nil
}

// pick returns the four assets of version v. One missing or doubtful asset refuses the release.
func (m *Mirror) pick(v string, all []asset) ([]asset, error) {
	var out []asset
	for _, name := range fileNames(v) {
		i := slices.IndexFunc(all, func(a asset) bool { return a.Name == name })
		if i < 0 {
			return nil, fmt.Errorf("release has no asset %s", name)
		}
		a, limit := all[i], maxAssetBytes
		if isFeed(name) {
			limit = maxFeedBytes
		}
		if a.State != "uploaded" || a.Size <= 0 || a.Size > limit ||
			!digestPattern.MatchString(a.Digest) || !hasPrefixFold(a.URL, m.o.AssetPrefix) {
			return nil, fmt.Errorf("release asset %s is not acceptable", name)
		}
		out = append(out, a)
	}
	return out, nil
}

// hasPrefixFold ignores case, because GitHub names are not case-sensitive.
func hasPrefixFold(s, prefix string) bool {
	return len(s) >= len(prefix) && strings.EqualFold(s[:len(prefix)], prefix)
}

// downloadAll downloads to dir the assets whose names want accepts.
func (m *Mirror) downloadAll(ctx context.Context, dir string, assets []asset, want func(string) bool) error {
	for _, a := range assets {
		if !want(a.Name) {
			continue
		}
		if err := m.download(ctx, a, filepath.Join(dir, a.Name)); err != nil {
			return fmt.Errorf("%s: %w", a.Name, err)
		}
	}
	return nil
}

// download streams one asset to path and checks its length and digest.
func (m *Mirror) download(ctx context.Context, a asset, path string) error {
	ctx, cancel := context.WithTimeout(ctx, assetTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.URL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "cloud-backup-server")
	res, err := m.o.Client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d", res.StatusCode)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	sum := sha256.New()
	// One byte over the size shows that the body is too long.
	n, err := io.CopyBuffer(io.MultiWriter(f, sum), io.LimitReader(res.Body, a.Size+1), make([]byte, 1<<20))
	if err != nil {
		return err
	}
	if n != a.Size {
		return errors.New("wrong length")
	}
	if "sha256:"+hex.EncodeToString(sum.Sum(nil)) != a.Digest {
		return errors.New("wrong digest")
	}
	if err := f.Sync(); err != nil {
		return err
	}
	return f.Close()
}

// store moves the downloads in tmp into place and then points current at them.
func (m *Mirror) store(tmp string, rel Release) error {
	manifest, err := json.Marshal(rel)
	if err != nil {
		return err
	}
	if err := writeSynced(filepath.Join(tmp, manifestName), manifest); err != nil {
		return err
	}
	dir := filepath.Join(m.dir, rel.Version)
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.Rename(tmp, dir); err != nil {
		return err
	}
	if err := fsutil.SyncPath(m.dir); err != nil {
		return err
	}
	next := filepath.Join(m.dir, ".tmp-current")
	if err := writeSynced(next, []byte(rel.Version)); err != nil {
		return err
	}
	if err := os.Rename(next, filepath.Join(m.dir, currentName)); err != nil {
		return err
	}
	return fsutil.SyncPath(m.dir)
}

func writeSynced(path string, data []byte) error {
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return err
	}
	return fsutil.SyncPath(path)
}

// prune removes every release directory but keep.
func (m *Mirror) prune(keep string) {
	entries, err := os.ReadDir(m.dir)
	if err != nil {
		m.o.Logf("warn: release: prune: %v", err)
		return
	}
	for _, e := range entries {
		if !e.IsDir() || e.Name() == keep {
			continue
		}
		if err := os.RemoveAll(filepath.Join(m.dir, e.Name())); err != nil {
			m.o.Logf("warn: release: prune: %v", err)
		}
	}
}

// Run refreshes now and then every refreshEvery, until ctx is done.
func (m *Mirror) Run(ctx context.Context) {
	ticker := time.NewTicker(refreshEvery)
	defer ticker.Stop()
	for {
		if err := m.Refresh(ctx); err != nil && ctx.Err() == nil {
			m.o.Logf("error: release: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Latest returns a copy of the mirrored release.
func (m *Mirror) Latest() (Release, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.rel == nil {
		return Release{}, false
	}
	rel := *m.rel
	rel.Files = slices.Clone(rel.Files)
	return rel, true
}

// Open opens one file of the mirrored release. The caller closes it.
func (m *Mirror) Open(name string) (*os.File, time.Time, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.rel == nil || !slices.Contains(fileNames(m.rel.Version), name) {
		return nil, time.Time{}, ErrNotFound
	}
	f, err := os.Open(filepath.Join(m.dir, m.rel.Version, name))
	if err != nil {
		return nil, time.Time{}, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, time.Time{}, err
	}
	return f, info.ModTime(), nil
}
