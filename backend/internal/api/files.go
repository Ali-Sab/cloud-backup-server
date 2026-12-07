package api

import (
	"log"
	"net/http"
	"net/url"
	"path"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

func versionJSONOf(v store.VersionInfo) versionJSON {
	return versionJSON{
		ID: v.ID, Version: v.Version, SHA256: v.SHA256, Size: v.Size, MtimeMs: v.MtimeMs,
		CreatedAt: v.CreatedAt, RestoredFromVersionID: v.RestoredFromVersionID, DeviceName: v.DeviceName,
	}
}

func fileJSONOf(f store.FileInfo) fileJSON {
	return fileJSON{Path: f.Path, MissingSince: f.MissingSince, Current: versionJSONOf(f.Current)}
}

func (s *Server) tree(w http.ResponseWriter, r *http.Request, _ auth.Principal, f *store.Folder) {
	dir := r.URL.Query().Get("dir")
	if dir != "" {
		if _, err := ValidatePath(dir); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	entries, truncated, err := s.st.ListDir(r.Context(), f.ID, dir, 5000)
	if err != nil {
		writeStoreError(w, "list dir", err)
		return
	}
	out := make([]treeEntryJSON, 0, len(entries))
	for _, e := range entries {
		if e.IsDir || e.File == nil {
			out = append(out, treeEntryJSON{Name: e.Name, Type: "dir", MissingSince: e.DirMissingSince})
			continue
		}
		fj := fileJSONOf(*e.File)
		out = append(out, treeEntryJSON{Name: e.Name, Type: "file", File: &fj})
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"dir": dir, "entries": out, "truncated": truncated})
}

// listDirs lists the folder's dir rows, in path order, with a cursor like listFiles.
func (s *Server) listDirs(w http.ResponseWriter, r *http.Request, _ auth.Principal, f *store.Folder) {
	limit, ok := queryInt(w, r, "limit", 1000, 1, 1000)
	if !ok {
		return
	}
	after := r.URL.Query().Get("after")
	dirs, err := s.st.ListDirs(r.Context(), f.ID, after, limit)
	if err != nil {
		writeStoreError(w, "list dirs", err)
		return
	}
	out := make([]dirJSON, 0, len(dirs))
	for _, d := range dirs {
		out = append(out, dirJSON{Path: d.Path, MissingSince: d.MissingSince})
	}
	next := ""
	if len(dirs) == limit {
		next = dirs[len(dirs)-1].Path
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"dirs": out, "next_after": next})
}

func (s *Server) listFiles(w http.ResponseWriter, r *http.Request, _ auth.Principal, f *store.Folder) {
	limit, ok := queryInt(w, r, "limit", 1000, 1, 1000)
	if !ok {
		return
	}
	after := r.URL.Query().Get("after")
	files, err := s.st.ListFiles(r.Context(), f.ID, after, limit)
	if err != nil {
		writeStoreError(w, "list files", err)
		return
	}
	out := make([]fileJSON, 0, len(files))
	for _, fi := range files {
		out = append(out, fileJSONOf(fi))
	}
	next := ""
	if len(files) == limit {
		next = files[len(files)-1].Path
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"files": out, "next_after": next})
}

func (s *Server) search(w http.ResponseWriter, r *http.Request, _ auth.Principal, f *store.Folder) {
	q := r.URL.Query().Get("q")
	if n := utf8.RuneCountInString(q); n < 1 || n > 200 {
		writeError(w, http.StatusBadRequest, "q must be 1 to 200 characters")
		return
	}
	limit, ok := queryInt(w, r, "limit", 50, 1, 200)
	if !ok {
		return
	}
	files, err := s.st.SearchFiles(r.Context(), f.ID, q, limit)
	if err != nil {
		writeStoreError(w, "search files", err)
		return
	}
	out := make([]fileJSON, 0, len(files))
	for _, fi := range files {
		out = append(out, fileJSONOf(fi))
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"files": out})
}

func (s *Server) fileDetails(w http.ResponseWriter, r *http.Request, _ auth.Principal, f *store.Folder) {
	rel, ok := queryPath(w, r)
	if !ok {
		return
	}
	fi, err := s.st.GetFile(r.Context(), f.ID, rel)
	if err != nil {
		writeStoreError(w, "get file", err)
		return
	}
	versions, err := s.st.ListVersions(r.Context(), fi.ID)
	if err != nil {
		writeStoreError(w, "list versions", err)
		return
	}
	out := make([]versionJSON, 0, len(versions))
	for _, v := range versions {
		out = append(out, versionJSONOf(v))
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"file": fileJSONOf(*fi), "versions": out})
}

func (s *Server) deleteFile(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	rel, ok := queryPath(w, r)
	if !ok {
		return
	}
	var id int64
	if !s.mutate(w, r, p, "trash file", func() error {
		var err error
		id, err = s.st.TrashFile(r.Context(), p.UserID, f.ID, rel, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusOK, trashedResp{TrashID: id, Kind: "file"})
}

func (s *Server) deleteVersion(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	versionID, ok := parseID(w, chi.URLParam(r, "versionID"))
	if !ok {
		return
	}
	var id int64
	var kind string
	if !s.mutate(w, r, p, "trash version", func() error {
		var err error
		id, kind, err = s.st.TrashVersion(r.Context(), p.UserID, f.ID, versionID, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusOK, trashedResp{TrashID: id, Kind: kind})
}

// content streams one stored version, given by version_id, or the current version of the file.
func (s *Server) content(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	rel, ok := queryPath(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	var sha string
	var createdAt int64
	if q.Has("version_id") {
		versionID, ok := parseID(w, q.Get("version_id"))
		if !ok {
			return
		}
		v, vPath, err := s.st.GetVersion(r.Context(), f.ID, versionID)
		if err != nil {
			writeStoreError(w, "get version", err)
			return
		}
		if vPath != rel {
			writeError(w, http.StatusNotFound, "not found")
			return
		}
		sha, createdAt = v.SHA256, v.CreatedAt
	} else {
		fi, err := s.st.GetFile(r.Context(), f.ID, rel)
		if err != nil {
			writeStoreError(w, "get file", err)
			return
		}
		sha, createdAt = fi.Current.SHA256, fi.Current.CreatedAt
	}

	file, err := s.blobs.Open(p.UserID, sha)
	if err != nil {
		// ErrorText removes the blob path from the log line.
		log.Printf("error: open stored blob: %s", blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, "stored content is missing")
		return
	}
	defer file.Close()

	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(path.Base(rel)))
	h.Set("X-Checksum-SHA256", sha)
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	h.Set("Cache-Control", "private, no-store")
	// ServeContent streams the file and handles Range and HEAD.
	http.ServeContent(w, r, "", time.UnixMilli(createdAt), file)
}

func (s *Server) history(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.PrincipalFrom(r.Context())
	q := r.URL.Query()
	var folderID, beforeID int64
	var ok bool
	if q.Has("folder_id") {
		if folderID, ok = parseID(w, q.Get("folder_id")); !ok {
			return
		}
	}
	if q.Has("before_id") {
		if beforeID, ok = parseID(w, q.Get("before_id")); !ok {
			return
		}
	}
	limit, ok := queryInt(w, r, "limit", 50, 1, 200)
	if !ok {
		return
	}
	items, err := s.st.History(r.Context(), p.UserID, folderID, beforeID, limit)
	if err != nil {
		writeStoreError(w, "history", err)
		return
	}
	out := make([]historyJSON, 0, len(items))
	for _, it := range items {
		out = append(out, historyJSON{
			VersionID: it.VersionID, FolderID: it.FolderID, FolderName: it.FolderName, Path: it.Path,
			Version: it.Version, Size: it.Size, CreatedAt: it.CreatedAt, DeviceName: it.DeviceName,
			RestoredFromVersionID: it.RestoredFromVersionID,
		})
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"items": out})
}
