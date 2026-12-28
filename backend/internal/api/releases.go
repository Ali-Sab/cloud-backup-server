package api

import (
	"errors"
	"log"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/releases"
)

// SetReleases turns release mirroring on. Call it before the server takes requests.
func (s *Server) SetReleases(m *releases.Mirror) { s.releases = m }

func (s *Server) latestRelease(w http.ResponseWriter, r *http.Request) {
	var rel *releases.Release
	if s.releases != nil {
		if latest, ok := s.releases.Latest(); ok {
			rel = &latest
		}
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"release": rel})
}

func (s *Server) releaseFile(w http.ResponseWriter, r *http.Request) {
	if s.releases == nil {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	name := chi.URLParam(r, "name")
	f, modTime, err := s.releases.Open(name)
	if errors.Is(err, releases.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if err != nil {
		log.Printf("error: release file: %s", blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, serverErrMsg)
		return
	}
	defer f.Close()
	contentType := "application/octet-stream"
	if strings.HasSuffix(name, ".yml") {
		contentType = "text/yaml; charset=utf-8"
	}
	w.Header().Set("Content-Type", contentType)
	// Open accepts only the four names of the release, so the name is safe in a header.
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "", modTime, f)
}
