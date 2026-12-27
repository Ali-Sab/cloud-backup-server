package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const maxScanEntries = 1000

// scanEntryList stops at the entry limit while it decodes, so a small body cannot use much memory.
type scanEntryList struct {
	items   []scanEntryJSON
	tooMany bool
}

func (l *scanEntryList) UnmarshalJSON(data []byte) error {
	*l = scanEntryList{}
	if string(data) == "null" {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if tok != json.Delim('[') {
		return errors.New("entries is not an array")
	}
	for dec.More() {
		if len(l.items) == maxScanEntries {
			l.tooMany = true
			return nil
		}
		var e scanEntryJSON
		if err := dec.Decode(&e); err != nil {
			return err
		}
		l.items = append(l.items, e)
	}
	_, err = dec.Token()
	return err
}

func (s *Server) startScan(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	free, err := s.blobs.FreeBytes()
	if err != nil {
		log.Printf("error: free space: %s", blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, serverErrMsg)
		return
	}
	if !blobstore.Fits(free, 0, s.cfg.MinFreeBytes) {
		writeError(w, http.StatusInsufficientStorage, storageFullMsg)
		return
	}
	var id int64
	if !s.mutate(w, r, p, "start scan", func() error {
		var err error
		id, err = s.st.StartScan(r.Context(), f.ID, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusCreated, map[string]int64{"scan_id": id})
}

func (s *Server) scanEntries(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	scanID, ok := parseID(w, chi.URLParam(r, "scanID"))
	if !ok {
		return
	}
	results, ok := s.readAndApplyScan(w, r, p, f, scanID)
	if !ok {
		return
	}
	out := make([]scanResultJSON, 0, len(results))
	for _, res := range results {
		r := scanResultJSON{Path: res.Path, Status: res.Status, InBin: res.InBin}
		if res.Current != nil {
			cur := versionJSONOf(*res.Current)
			r.Current = &cur
		}
		out = append(out, r)
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"results": out})
}

// readAndApplyScan takes a scan slot, reads and checks the entries, and applies them. It writes
// only error responses. The slot is free again before the caller writes the 200.
func (s *Server) readAndApplyScan(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder,
	scanID int64) ([]store.ScanResult, bool) {
	wait := time.NewTimer(s.scanWait)
	defer wait.Stop()
	select {
	case s.scanSem <- struct{}{}:
		defer func() { <-s.scanSem }()
	case <-wait.C:
		rejectBusyScan(w)
		return nil, false
	case <-r.Context().Done():
		rejectBusyScan(w)
		return nil, false
	}
	var body struct {
		Entries scanEntryList `json:"entries"`
	}
	if !decodeJSON(w, r, &body, maxScanBody, s.scanTimeout) {
		return nil, false
	}
	items := body.Entries.items
	if body.Entries.tooMany || len(items) < 1 {
		writeError(w, http.StatusBadRequest, "entries must be 1 to 1000")
		return nil, false
	}
	// One bad entry refuses the whole request, so nothing is applied.
	entries := make([]store.ScanEntry, 0, len(items))
	for _, e := range items {
		if _, err := ValidatePath(e.Path); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return nil, false
		}
		if e.Kind == "dir" {
			// A dir entry carries only its path.
			if e.SHA256 != "" || e.Size != 0 || e.MtimeMs != 0 || e.RestoredFromVersionID != nil || e.BaseSHA256 != nil {
				writeError(w, http.StatusBadRequest, "invalid dir entry")
				return nil, false
			}
			entries = append(entries, store.ScanEntry{Path: e.Path, Kind: "dir"})
			continue
		}
		if e.Kind != "" && e.Kind != "file" {
			writeError(w, http.StatusBadRequest, "invalid kind")
			return nil, false
		}
		sha := strings.ToLower(e.SHA256)
		if !blobstore.ValidSHA256(sha) {
			writeError(w, http.StatusBadRequest, "invalid sha256")
			return nil, false
		}
		if e.Size < 0 {
			writeError(w, http.StatusBadRequest, "invalid size")
			return nil, false
		}
		if e.RestoredFromVersionID != nil && *e.RestoredFromVersionID <= 0 {
			writeError(w, http.StatusBadRequest, "invalid restored_from_version_id")
			return nil, false
		}
		var base *string
		if e.BaseSHA256 != nil {
			b := strings.ToLower(*e.BaseSHA256)
			if b != "" && !blobstore.ValidSHA256(b) {
				writeError(w, http.StatusBadRequest, "invalid base_sha256")
				return nil, false
			}
			base = &b
		}
		entries = append(entries, store.ScanEntry{
			Path: e.Path, SHA256: sha, Size: e.Size, MtimeMs: e.MtimeMs,
			RestoredFromVersionID: e.RestoredFromVersionID, RawBaseSHA256: base,
		})
	}

	results, err := s.applyScan(r.Context(), p, f.ID, scanID, entries)
	if err != nil {
		writeMutationError(w, "apply scan entries", err)
		return nil, false
	}
	return results, true
}

// applyScan decides the entries under blobMu. A "linked" result adds a version on an existing
// blob, so it must not overlap blob GC. The blob check does not call the store.
func (s *Server) applyScan(ctx context.Context, p auth.Principal, folderID, scanID int64,
	entries []store.ScanEntry) ([]store.ScanResult, error) {
	s.blobMu.Lock()
	defer s.blobMu.Unlock()
	var results []store.ScanResult
	err := s.gated(ctx, p, func() error {
		var err error
		results, err = s.st.ApplyScanEntries(ctx, p.UserID, folderID, scanID, p.DeviceName, entries, s.now().UnixMilli(),
			func(sha string, size int64) bool { return s.blobs.Check(p.UserID, sha, size) })
		return err
	})
	return results, err
}

func (s *Server) finishScan(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	scanID, ok := parseID(w, chi.URLParam(r, "scanID"))
	if !ok {
		return
	}
	var body struct {
		Complete bool `json:"complete"`
		Clean    bool `json:"clean"`
	}
	if !decodeJSON(w, r, &body, maxJSONBody, s.jsonTimeout) {
		return
	}
	var missing int64
	if !s.mutate(w, r, p, "finish scan", func() error {
		var err error
		missing, err = s.st.FinishScanChecked(r.Context(), f.ID, scanID, body.Complete, body.Clean, s.now().UnixMilli())
		return err
	}) {
		return
	}
	httpjson.Write(w, http.StatusOK, map[string]int64{"missing": missing})
}
