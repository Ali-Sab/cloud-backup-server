package api

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
)

func (s *Server) session(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	httpjson.Write(w, http.StatusOK, sessionResp{
		Subject: p.Subject, AccountID: p.AccountID, Kind: p.Kind, DeviceName: p.DeviceName, SessionID: p.SessionID,
	})
}

func (s *Server) listDevices(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	sessions, err := s.st.ListDeviceSessions(r.Context(), p.UserID)
	if err != nil {
		writeStoreError(w, "list devices", err)
		return
	}
	out := make([]deviceJSON, 0, len(sessions))
	for _, d := range sessions {
		out = append(out, deviceJSON{
			ID: d.ID, DeviceName: d.DeviceName, CreatedAt: d.CreatedAt, LastUsedAt: d.LastUsedAt,
			Current: d.ID == p.SessionID,
		})
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"devices": out})
}

func (s *Server) revokeDevice(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	id, ok := parseID(w, chi.URLParam(r, "sessionID"))
	if !ok {
		return
	}
	if !s.mutate(w, r, p, "revoke device", func() error {
		return s.st.DeleteSession(r.Context(), p.UserID, id)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// deleteAccountData bins every live folder of the caller. Nothing is freed yet, so no GC runs.
func (s *Server) deleteAccountData(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	var body struct {
		Confirm string `json:"confirm"`
	}
	if !decodeJSON(w, r, &body, maxJSONBody, s.jsonTimeout) {
		return
	}
	if body.Confirm != "DELETE ALL" {
		writeError(w, http.StatusBadRequest, "confirm does not match")
		return
	}
	var id int64
	if !s.mutate(w, r, p, "trash account data", func() error {
		var err error
		id, err = s.st.TrashAllUserData(r.Context(), p.UserID, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusOK, trashedResp{TrashID: id, Kind: "all"})
}
