package api

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
)

const binDayMs = int64(86_400_000)

// binDaysLeft rounds up the days left before a purge, and is never below 0.
func binDaysLeft(agedMs int64) int64 {
	left := BinRetention.Milliseconds() - agedMs
	if left <= 0 {
		return 0
	}
	return (left + binDayMs - 1) / binDayMs
}

func (s *Server) listBin(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	items, err := s.st.ListTrash(r.Context(), p.UserID)
	if err != nil {
		writeStoreError(w, "list bin", err)
		return
	}
	out := make([]trashItemJSON, 0, len(items))
	var total int64
	for _, it := range items {
		total += it.Size
		out = append(out, trashItemJSON{
			ID: it.ID, Kind: it.Kind, FolderID: it.FolderID, FolderName: it.FolderName, Path: it.Path,
			Version: it.Version, Label: it.Label, DeletedAt: it.DeletedAt, DaysLeft: binDaysLeft(it.AgedMs),
			Size: it.Size, Conflict: it.Conflict,
		})
	}
	httpjson.Write(w, http.StatusOK, binResp{Items: out, TotalSize: total})
}

func (s *Server) restoreBin(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	id, ok := parseID(w, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	var kind, path string
	if !s.mutate(w, r, p, "restore bin entry", func() error {
		var err error
		kind, path, err = s.st.RestoreTrash(r.Context(), p.UserID, id, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusOK, restoreResp{Kind: kind, Path: path})
}

// purgeBin deletes one bin entry for good. Its blobs are freed by GC after the delete commits.
func (s *Server) purgeBin(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	id, ok := parseID(w, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if !s.mutate(w, r, p, "purge bin entry", func() error {
		return s.st.PurgeTrash(r.Context(), p.UserID, id)
	}) {
		return
	}
	s.GCBlobs(context.WithoutCancel(r.Context()), p.UserID)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) emptyBin(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	var body struct {
		Confirm string `json:"confirm"`
	}
	if !decodeJSON(w, r, &body, maxJSONBody, s.jsonTimeout) {
		return
	}
	if body.Confirm != "EMPTY BIN" {
		writeError(w, http.StatusBadRequest, "confirm does not match")
		return
	}
	if !s.mutate(w, r, p, "empty bin", func() error {
		return s.st.EmptyTrash(r.Context(), p.UserID)
	}) {
		return
	}
	s.GCBlobs(context.WithoutCancel(r.Context()), p.UserID)
	w.WriteHeader(http.StatusNoContent)
}
