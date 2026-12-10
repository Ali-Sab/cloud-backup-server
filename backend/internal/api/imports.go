package api

import (
	"errors"
	"net/http"
	"sync"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/importer"
)

// BlobLock is the lock that orders blob commits and links against blob GC.
func (s *Server) BlobLock() sync.Locker { return &s.blobMu }

// SetImporter turns the import routes on. Call it before the server serves.
func (s *Server) SetImporter(imp *importer.Importer) { s.imports = imp }

// importOwner allows only the owner of the target folder. It writes the error response when it
// refuses.
func (s *Server) importOwner(w http.ResponseWriter, r *http.Request) (auth.Principal, bool) {
	p, _ := auth.PrincipalFrom(r.Context())
	if s.imports == nil {
		writeError(w, http.StatusNotFound, "not found")
		return p, false
	}
	if _, err := s.st.GetFolder(r.Context(), p.UserID, s.imports.FolderID()); err != nil {
		writeStoreError(w, "get import folder", err)
		return p, false
	}
	return p, true
}

func (s *Server) writeImportStatus(w http.ResponseWriter, code int) {
	st := s.imports.Status()
	out := importStatusJSON{
		FolderID: s.imports.FolderID(), Running: st.Running,
		Ingested: st.Ingested, Bytes: st.Bytes, Skipped: st.Skipped,
		Changing: st.Changing, Ignored: st.Ignored, Failed: st.Failed,
		Failures: make([]importFailureJSON, 0, len(st.Failures)), Error: st.Error,
	}
	if st.StartedAt != 0 {
		out.StartedAt = &st.StartedAt
	}
	if st.FinishedAt != 0 {
		out.FinishedAt = &st.FinishedAt
	}
	for _, f := range st.Failures {
		out.Failures = append(out.Failures, importFailureJSON{Path: f.Path, Error: f.Error})
	}
	httpjson.Write(w, code, out)
}

func (s *Server) importStatus(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.importOwner(w, r); ok {
		s.writeImportStatus(w, http.StatusOK)
	}
}

func (s *Server) startImport(w http.ResponseWriter, r *http.Request) {
	p, ok := s.importOwner(w, r)
	if !ok {
		return
	}
	var startErr error
	if !s.mutate(w, r, p, "start import", func() error {
		startErr = s.imports.Start(p.UserID)
		return nil
	}) {
		return
	}
	switch {
	case errors.Is(startErr, importer.ErrRunning):
		writeError(w, http.StatusConflict, "import_running")
	case startErr != nil:
		writeError(w, http.StatusServiceUnavailable, "server is busy")
	default:
		s.writeImportStatus(w, http.StatusAccepted)
	}
}
