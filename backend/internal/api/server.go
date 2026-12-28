package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	chimiddleware "github.com/go-chi/chi/v5/middleware"

	"github.com/go-chi/chi/v5"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/config"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/importer"
	"github.com/ali-sab/cloudbackupserver/backend/internal/releases"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
	"github.com/ali-sab/cloudbackupserver/backend/internal/web"
)

// BinRetention is the minimum server running time that an item stays in the bin.
const BinRetention = 90 * 24 * time.Hour

var Version = "dev" // backend/Makefile sets this with -ldflags; keep the name

type Server struct {
	cfg       *config.Config
	st        *store.Store
	blobs     *blobstore.Store
	oa        *auth.OAuth
	blobMu    sync.Mutex    // orders blob commit and linking against blob GC
	uploadSem chan struct{} // capacity 4
	now       func() time.Time
	// unreferenced is st.DeleteUnreferencedBlobs. A test replaces it to return an error.
	unreferenced func(ctx context.Context, userID int64) ([]string, error)
	// recordVersion is st.RecordVersion. A test wraps it to check the blob lock.
	recordVersion func(ctx context.Context, v store.NewVersion) (*store.RecordResult, error)
	jsonTimeout   time.Duration // 30s: time to read a small JSON body
	scanTimeout   time.Duration // 2m: time to read a scan entries body
	uploadIdle    time.Duration // 2m: longest wait for the next bytes of an upload
	scanWait      time.Duration // 30s: longest wait for a scan slot
	scanSem       chan struct{} // capacity 2
	// beforeGate is a test hook, nil outside tests. It runs just before the session is checked again.
	beforeGate func()
	imports    *importer.Importer // nil when import is off
	releases   *releases.Mirror   // nil when mirroring is off
}

const (
	invalidBodyMsg = "invalid request body"
	invalidIDMsg   = "invalid id"
	serverErrMsg   = "server_error"
	// storageFullMsg tells the user what to do; the web page shows it as is.
	storageFullMsg = "server storage is full; empty the bin on the web page to free space"
	// maxJSONBody is the limit for every request body except scan entries.
	maxJSONBody = 4 << 10
	// maxScanBody is the limit for scan entries.
	maxScanBody = 2 << 20
)

func New(cfg *config.Config, st *store.Store, bs *blobstore.Store, oa *auth.OAuth) *Server {
	return &Server{
		cfg:           cfg,
		st:            st,
		blobs:         bs,
		oa:            oa,
		uploadSem:     make(chan struct{}, 4),
		now:           time.Now,
		unreferenced:  st.DeleteUnreferencedBlobs,
		recordVersion: st.RecordVersion,
		jsonTimeout:   30 * time.Second,
		scanTimeout:   2 * time.Minute,
		uploadIdle:    2 * time.Minute,
		scanWait:      30 * time.Second,
		scanSem:       make(chan struct{}, 2),
	}
}

// Routes returns the router. Register every route flat, with its full path, so chi.Walk sees them all.
func (s *Server) Routes() http.Handler {
	r := chi.NewRouter()
	r.Use(chimiddleware.Recoverer, denyFunnel, securityHeaders)

	r.Get("/backup/healthz", healthz)
	r.Get(auth.PathStart, s.oa.Start)
	r.Get(auth.PathCallback, s.oa.Callback)
	r.Post(auth.PathDeviceApprove, s.oa.DeviceApprove)
	r.Post("/backup/api/device/token", s.oa.DeviceToken)
	r.Post("/backup/api/auth/backchannel-logout", s.oa.Backchannel)

	webUI := web.Handler()
	r.Get("/backup", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/backup/", http.StatusMovedPermanently)
	})
	r.Get("/backup/", webUI.ServeHTTP)
	r.Get("/backup/app.js", webUI.ServeHTTP)
	r.Get("/backup/style.css", webUI.ServeHTTP)
	r.Get("/backup/theme.js", webUI.ServeHTTP)
	r.Get("/backup/fonts/inter-latin-wght-normal.woff2", webUI.ServeHTTP)
	r.Get("/backup/fonts/jetbrains-mono-latin-wght-normal.woff2", webUI.ServeHTTP)

	r.Group(func(r chi.Router) {
		r.Use(s.oa.RequireSession)
		r.Get("/backup/api/session", s.session)
		r.Post("/backup/api/auth/logout", s.oa.Logout)
		r.Get("/backup/api/devices", s.listDevices)
		r.Delete("/backup/api/devices/{sessionID}", s.revokeDevice)

		r.Get("/backup/api/folders", s.listFolders)
		r.Post("/backup/api/folders", s.createFolder)
		r.Patch("/backup/api/folders/{id}", s.inFolder(s.renameFolder))
		r.Delete("/backup/api/folders/{id}", s.inFolder(s.deleteFolder))
		r.Get("/backup/api/folders/{id}/tree", s.inFolder(s.tree))
		r.Get("/backup/api/folders/{id}/files", s.inFolder(s.listFiles))
		r.Get("/backup/api/folders/{id}/dirs", s.inFolder(s.listDirs))
		r.Get("/backup/api/folders/{id}/exclusions", s.inFolder(s.getExclusions))
		r.Put("/backup/api/folders/{id}/exclusions", s.inFolder(s.putExclusions))
		r.Delete("/backup/api/folders/{id}/exclusions", s.inFolder(s.deleteExclusions))
		r.Get("/backup/api/folders/{id}/search", s.inFolder(s.search))
		r.Get("/backup/api/folders/{id}/file", s.inFolder(s.fileDetails))
		r.Delete("/backup/api/folders/{id}/file", s.inFolder(s.deleteFile))
		r.Get("/backup/api/folders/{id}/file/content", s.inFolder(s.content))
		r.Head("/backup/api/folders/{id}/file/content", s.inFolder(s.content))
		r.Get("/backup/api/folders/{id}/file/preview", s.inFolder(s.preview))
		r.Put("/backup/api/folders/{id}/file/content", s.inFolder(s.putContent))
		r.Delete("/backup/api/folders/{id}/versions/{versionID}", s.inFolder(s.deleteVersion))
		r.Post("/backup/api/folders/{id}/scans", s.inFolder(s.startScan))
		r.Post("/backup/api/folders/{id}/scans/{scanID}/entries", s.inFolder(s.scanEntries))
		r.Post("/backup/api/folders/{id}/scans/{scanID}/finish", s.inFolder(s.finishScan))

		r.Get("/backup/api/import", s.importStatus)
		r.Post("/backup/api/import", s.startImport)
		r.Get("/backup/api/releases/latest", s.latestRelease)
		r.Get("/backup/api/releases/files/{name}", s.releaseFile)
		r.Head("/backup/api/releases/files/{name}", s.releaseFile)
		r.Get("/backup/api/history", s.history)
		r.Delete("/backup/api/account/data", s.deleteAccountData)
		r.Get("/backup/api/bin", s.listBin)
		r.Post("/backup/api/bin/{id}/restore", s.restoreBin)
		r.Delete("/backup/api/bin/{id}", s.purgeBin)
		r.Delete("/backup/api/bin", s.emptyBin)
	})
	return r
}

func healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte("ok"))
}

// denyFunnel refuses requests that came through Tailscale Funnel, so no public route exists.
func denyFunnel(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Tailscale-Funnel-Request") != "" {
			http.NotFound(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// securityHeaders runs before the handler, so the auth pages and downloads can replace the CSP.
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}

// GCBlobs removes the user's blob files that no version uses. It must not run while blobMu is held.
func (s *Server) GCBlobs(ctx context.Context, userID int64) {
	s.blobMu.Lock()
	defer s.blobMu.Unlock()
	shas, err := s.unreferenced(ctx, userID)
	if err != nil {
		// Without the committed list, no file is safe to remove.
		log.Printf("warn: blob gc: %s", blobstore.ErrorText(err))
		return
	}
	for _, sha := range shas {
		if err := s.blobs.Remove(userID, sha); err != nil {
			log.Printf("warn: blob gc: remove: %s", blobstore.ErrorText(err))
		}
	}
}

// ValidatePath checks a file path. An empty path is refused here; a directory may be empty.
func ValidatePath(p string) (string, error) {
	switch {
	case p == "":
		return "", errors.New("path is required")
	case len(p) > 1024:
		return "", errors.New("path is too long")
	case !utf8.ValidString(p):
		return "", errors.New("path is not valid UTF-8")
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f || r == '\\' {
			return "", errors.New("path contains a forbidden character")
		}
	}
	if strings.HasPrefix(p, "/") {
		return "", errors.New("path must be relative")
	}
	if path.Clean(p) != p {
		return "", errors.New("path must be in canonical form")
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", errors.New("invalid path segment")
		}
		if len(seg) > 255 {
			return "", errors.New("path segment is too long")
		}
	}
	return p, nil
}

func writeError(w http.ResponseWriter, status int, msg string) {
	httpjson.Write(w, status, errorResp{Error: msg})
}

// decodeJSON reads one JSON object of at most max bytes into v. It writes the error response and
// returns false when the body is not exactly one valid object. The body must arrive within timeout.
func decodeJSON(w http.ResponseWriter, r *http.Request, v any, max int64, timeout time.Duration) bool {
	rc := http.NewResponseController(w)
	// An error means this writer has no deadlines (a test recorder). The session gate still applies.
	_ = rc.SetReadDeadline(time.Now().Add(timeout))
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, max))
	if errors.Is(err, os.ErrDeadlineExceeded) {
		writeBodyTimeout(w)
		return false
	}
	if err == nil {
		// Cleared at once: an expired deadline would also cancel the request context.
		_ = rc.SetReadDeadline(time.Time{})
	}
	var tooBig *http.MaxBytesError
	if errors.As(err, &tooBig) {
		writeError(w, http.StatusRequestEntityTooLarge, "request body too large")
		return false
	}
	// encoding/json changes invalid UTF-8 and lone surrogate escapes, so both are refused here.
	if err != nil || !utf8.Valid(raw) || hasLoneSurrogateEscape(raw) {
		writeError(w, http.StatusBadRequest, invalidBodyMsg)
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		writeError(w, http.StatusBadRequest, invalidBodyMsg)
		return false
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, invalidBodyMsg)
		return false
	}
	return true
}

// hasLoneSurrogateEscape reports whether a \u escape in raw is a surrogate that has no pair.
func hasLoneSurrogateEscape(raw []byte) bool {
	for i := 0; i < len(raw); {
		if raw[i] != '\\' {
			i++
			continue
		}
		if i+1 >= len(raw) || raw[i+1] != 'u' {
			i += 2
			continue
		}
		if i+6 > len(raw) {
			i += 2
			continue
		}
		v, err := strconv.ParseUint(string(raw[i+2:i+6]), 16, 16)
		if err != nil {
			i += 2
			continue
		}
		switch {
		case v >= 0xDC00 && v <= 0xDFFF:
			return true
		case v >= 0xD800 && v <= 0xDBFF:
			if i+12 <= len(raw) && raw[i+6] == '\\' && raw[i+7] == 'u' {
				low, err := strconv.ParseUint(string(raw[i+8:i+12]), 16, 16)
				if err == nil && low >= 0xDC00 && low <= 0xDFFF {
					i += 12
					continue
				}
			}
			return true
		default:
			i += 6
		}
	}
	return false
}

// writeStoreError maps a store error to a response. op is a fixed name for the log line.
func writeStoreError(w http.ResponseWriter, op string, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "not found")
	case errors.Is(err, store.ErrInBin):
		writeError(w, http.StatusGone, "folder_in_bin")
	case errors.Is(err, store.ErrScanClosed):
		writeError(w, http.StatusConflict, "scan is closed")
	case errors.Is(err, store.ErrBlobSize):
		writeError(w, http.StatusConflict, "blob size mismatch")
	case errors.Is(err, store.ErrRestoreFolderFirst):
		writeError(w, http.StatusConflict, "restore_folder_first")
	case errors.Is(err, store.ErrRestoreFileFirst):
		writeError(w, http.StatusConflict, "restore_file_first")
	case errors.Is(err, store.ErrVersionConflict):
		writeError(w, http.StatusConflict, "version_conflict")
	default:
		log.Printf("error: %s: %s", op, blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, serverErrMsg)
	}
}

// writeMutationError answers a change that the session gate or the store refused.
func writeMutationError(w http.ResponseWriter, op string, err error) {
	switch {
	case errors.Is(err, auth.ErrSessionEnded):
		writeError(w, http.StatusUnauthorized, "authentication required")
	case errors.Is(err, auth.ErrSessionStale):
		writeError(w, http.StatusServiceUnavailable, "auth_check_unavailable")
	case errors.Is(err, syscall.ENOSPC):
		writeError(w, http.StatusInsufficientStorage, storageFullMsg)
	default:
		writeStoreError(w, op, err)
	}
}

// writeBodyTimeout answers a body that came too slowly. The connection closes, so the rest of
// the body is not read.
func writeBodyTimeout(w http.ResponseWriter) {
	w.Header().Set("Connection", "close")
	writeError(w, http.StatusRequestTimeout, "request body timeout")
}

// rejectBusyScan refuses a scan request that got no slot. A slow body is not read.
func rejectBusyScan(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "5")
	w.Header().Set("Connection", "close")
	_ = http.NewResponseController(w).SetReadDeadline(time.Now())
	writeError(w, http.StatusServiceUnavailable, "server is busy")
}

// gated runs fn only while the session of p is live. Responses are written after it returns.
func (s *Server) gated(ctx context.Context, p auth.Principal, fn func() error) error {
	if s.beforeGate != nil {
		s.beforeGate()
	}
	return s.oa.WithLiveSession(ctx, p, fn)
}

// mutate runs a change through the session gate. It writes the error response and returns false
// when the change was refused.
func (s *Server) mutate(w http.ResponseWriter, r *http.Request, p auth.Principal, op string, fn func() error) bool {
	if err := s.gated(r.Context(), p, fn); err != nil {
		writeMutationError(w, op, err)
		return false
	}
	return true
}

// parseID reads a positive ID from a path parameter. It writes the error response when it fails.
func parseID(w http.ResponseWriter, raw string) (int64, bool) {
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, invalidIDMsg)
		return 0, false
	}
	return id, true
}

// queryPath reads the required "path" query value.
func queryPath(w http.ResponseWriter, r *http.Request) (string, bool) {
	p, err := ValidatePath(r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return "", false
	}
	return p, true
}

// queryInt reads an optional integer query value in [lo, hi]. An absent value gives def.
func queryInt(w http.ResponseWriter, r *http.Request, name string, def, lo, hi int) (int, bool) {
	q := r.URL.Query()
	if !q.Has(name) {
		return def, true
	}
	n, err := strconv.Atoi(q.Get(name))
	if err != nil || n < lo || n > hi {
		writeError(w, http.StatusBadRequest, "invalid "+name)
		return 0, false
	}
	return n, true
}
