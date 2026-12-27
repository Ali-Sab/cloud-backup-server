package api

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const folderNameMsg = "name must be 1 to 100 characters"

type folderHandler func(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder)

// inFolder loads the folder of the request for the caller. Another user's folder is 404, also
// when it is binned. A binned folder of the caller is 410.
//
// A folder handler gets the folder ID only from f.ID. It never reads {id} again, so every
// version, scan and file ID it uses is checked against this folder.
func (s *Server) inFolder(h folderHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := parseID(w, chi.URLParam(r, "id"))
		if !ok {
			return
		}
		p, _ := auth.PrincipalFrom(r.Context())
		f, err := s.st.GetFolder(r.Context(), p.UserID, id)
		if err != nil {
			writeStoreError(w, "get folder", err)
			return
		}
		h(w, r, p, f)
	}
}

// validFolderName reports whether name, already trimmed, is 1 to 100 runes.
func validFolderName(name string) bool {
	n := utf8.RuneCountInString(name)
	return n >= 1 && n <= 100
}

// folderJSONOf maps a folder summary to its JSON form.
func folderJSONOf(f store.FolderSummary) folderJSON {
	return folderJSON{
		ID: f.ID, Name: f.Name, CreatedAt: f.CreatedAt, FileCount: f.FileCount,
		TotalBytes: f.TotalBytes, MissingCount: f.MissingCount, LastBackupAt: f.LastBackupAt,
		LastCheckedAt: f.LastCheckedAt, NewestFileAt: f.NewestFileAt,
		MissingFileCount: f.MissingFileCount, ConflictCheck: true,
	}
}

func (s *Server) listFolders(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	list, err := s.st.ListFolders(r.Context(), p.UserID)
	if err != nil {
		writeStoreError(w, "list folders", err)
		return
	}
	out := make([]folderJSON, 0, len(list))
	for _, f := range list {
		out = append(out, folderJSONOf(f))
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"folders": out})
}

func (s *Server) createFolder(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	var body struct {
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, &body, maxJSONBody, s.jsonTimeout) {
		return
	}
	name := strings.TrimSpace(body.Name)
	if !validFolderName(name) {
		writeError(w, http.StatusBadRequest, folderNameMsg)
		return
	}
	var f *store.Folder
	if !s.mutate(w, r, p, "create folder", func() error {
		var err error
		f, err = s.st.CreateFolder(r.Context(), p.UserID, name, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusCreated, folderJSON{ID: f.ID, Name: f.Name, CreatedAt: f.CreatedAt, ConflictCheck: true})
}

func (s *Server) renameFolder(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	var body struct {
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, &body, maxJSONBody, s.jsonTimeout) {
		return
	}
	name := strings.TrimSpace(body.Name)
	if !validFolderName(name) {
		writeError(w, http.StatusBadRequest, folderNameMsg)
		return
	}
	if !s.mutate(w, r, p, "rename folder", func() error {
		return s.st.RenameFolder(r.Context(), p.UserID, f.ID, name)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// deleteFolder bins the folder. Nothing is freed yet, so no blob GC runs.
func (s *Server) deleteFolder(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	var body struct {
		ConfirmName string `json:"confirm_name"`
	}
	if !decodeJSON(w, r, &body, maxJSONBody, s.jsonTimeout) {
		return
	}
	if body.ConfirmName != f.Name {
		writeError(w, http.StatusBadRequest, "confirm_name does not match")
		return
	}
	var id int64
	if !s.mutate(w, r, p, "trash folder", func() error {
		var err error
		id, err = s.st.TrashFolder(r.Context(), p.UserID, f.ID, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusOK, trashedResp{TrashID: id, Kind: "folder"})
}
