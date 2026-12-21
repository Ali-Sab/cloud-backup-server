package api

import (
	"net/http"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/exclude"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// maxExclusionsBody is the JSON body limit for the exclusions route. It fits the advertised
// maximum (MaxExclusions patterns of MaxPatternBytes) even when JSON doubles every backslash
// or quote.
const maxExclusionsBody = 2*exclude.MaxExclusions*exclude.MaxPatternBytes + (4 << 10)

// getExclusions writes the folder's exclusion patterns as exclusionsJSON.
func (s *Server) getExclusions(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	patterns, err := s.st.ListExclusions(r.Context(), f.ID)
	if err != nil {
		writeStoreError(w, "list exclusions", err)
		return
	}
	httpjson.Write(w, http.StatusOK, exclusionsJSON{Patterns: patterns})
}

// putExclusions replaces the folder's exclusion patterns.
func (s *Server) putExclusions(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	var body exclusionsJSON
	if !decodeJSON(w, r, &body, maxExclusionsBody, s.jsonTimeout) {
		return
	}
	if body.Patterns == nil {
		writeError(w, http.StatusBadRequest, "patterns must be an array of strings")
		return
	}
	if len(body.Patterns) > exclude.MaxExclusions {
		writeError(w, http.StatusBadRequest, "too many patterns")
		return
	}
	patterns := make([]string, len(body.Patterns))
	for i, raw := range body.Patterns {
		pattern := exclude.Normalize(raw)
		if msg := exclude.ValidatePattern(pattern); msg != "" {
			writeError(w, http.StatusBadRequest, msg)
			return
		}
		patterns[i] = pattern
	}
	if !s.mutate(w, r, p, "replace exclusions", func() error {
		return s.st.ReplaceExclusions(r.Context(), p.UserID, f.ID, patterns)
	}) {
		return
	}
	httpjson.Write(w, http.StatusOK, exclusionsJSON{Patterns: patterns})
}

// deleteExclusions clears the folder's exclusion patterns.
func (s *Server) deleteExclusions(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	if !s.mutate(w, r, p, "clear exclusions", func() error {
		return s.st.ClearExclusions(r.Context(), p.UserID, f.ID)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
