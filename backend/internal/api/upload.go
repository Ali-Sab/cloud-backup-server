package api

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/httpjson"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const mismatchMsg = "checksum or size mismatch"

// idleBody gives each read of an upload its own deadline, so a slow transfer has no total limit.
type idleBody struct {
	io.ReadCloser
	rc *http.ResponseController
	d  time.Duration
}

func (b idleBody) Read(p []byte) (int, error) {
	_ = b.rc.SetReadDeadline(time.Now().Add(b.d))
	n, err := b.ReadCloser.Read(p)
	if errors.Is(err, io.EOF) {
		_ = b.rc.SetReadDeadline(time.Time{})
	}
	return n, err
}

// putContent stores one upload. The order is: headers, free space, an upload slot, the body,
// then the folder check and the commit under blobMu. No database transaction is open while the
// body is read.
func (s *Server) putContent(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	rel, ok := queryPath(w, r)
	if !ok {
		return
	}
	sha := strings.ToLower(r.Header.Get("X-Checksum-SHA256"))
	if !blobstore.ValidSHA256(sha) {
		writeError(w, http.StatusBadRequest, "invalid X-Checksum-SHA256")
		return
	}
	size, err := strconv.ParseInt(r.Header.Get("X-File-Size"), 10, 64)
	if err != nil || size < 0 {
		writeError(w, http.StatusBadRequest, "invalid X-File-Size")
		return
	}
	if size > s.cfg.MaxUploadBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "file is too large")
		return
	}
	var mtime int64
	if raw := r.Header.Get("X-Mtime-Ms"); raw != "" {
		if mtime, err = strconv.ParseInt(raw, 10, 64); err != nil {
			writeError(w, http.StatusBadRequest, "invalid X-Mtime-Ms")
			return
		}
	}
	var restored *int64
	if raw := r.Header.Get("X-Restored-From-Version-Id"); raw != "" {
		id, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || id <= 0 {
			writeError(w, http.StatusBadRequest, "invalid X-Restored-From-Version-Id")
			return
		}
		restored = &id
	}
	var base *string
	if raw := r.Header.Get("X-Base-Sha256"); raw != "" {
		if raw == "absent" {
			empty := ""
			base = &empty
		} else {
			b := strings.ToLower(raw)
			if !blobstore.ValidSHA256(b) {
				writeError(w, http.StatusBadRequest, "invalid X-Base-Sha256")
				return
			}
			base = &b
		}
	}
	var scanID int64
	if q := r.URL.Query(); q.Has("scan_id") {
		if scanID, ok = parseID(w, q.Get("scan_id")); !ok {
			return
		}
	}

	free, err := s.blobs.FreeBytes()
	if err != nil {
		log.Printf("error: free space: %s", blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, serverErrMsg)
		return
	}
	if !blobstore.Fits(free, size, s.cfg.MinFreeBytes) {
		writeError(w, http.StatusInsufficientStorage, storageFullMsg)
		return
	}

	select {
	case s.uploadSem <- struct{}{}:
		defer func() { <-s.uploadSem }()
	case <-r.Context().Done():
		writeError(w, http.StatusServiceUnavailable, "server is busy")
		return
	}

	rc := http.NewResponseController(w)
	pend, err := s.blobs.Receive(http.MaxBytesReader(w, idleBody{r.Body, rc, s.uploadIdle}, size), size)
	if err != nil {
		var tooBig *http.MaxBytesError
		switch {
		case errors.Is(err, os.ErrDeadlineExceeded):
			writeBodyTimeout(w)
		case errors.As(err, &tooBig), errors.Is(err, blobstore.ErrTooLarge):
			writeError(w, http.StatusRequestEntityTooLarge, "request body too large")
		case errors.Is(err, io.ErrUnexpectedEOF):
			writeError(w, http.StatusBadRequest, mismatchMsg)
		case errors.Is(err, syscall.ENOSPC):
			writeError(w, http.StatusInsufficientStorage, storageFullMsg)
		default:
			log.Printf("error: receive upload: %s", blobstore.ErrorText(err))
			writeError(w, http.StatusInternalServerError, serverErrMsg)
		}
		return
	}
	// idleBody clears the deadline at EOF, before the file sync. This call is a guard only.
	_ = rc.SetReadDeadline(time.Time{})
	defer pend.Discard()
	if pend.Size != size || pend.SHA256 != sha {
		writeError(w, http.StatusBadRequest, mismatchMsg)
		return
	}

	// Hashing an existing blob can be slow, so it runs without blobMu.
	pre, err := s.blobs.Precheck(p.UserID, sha, size)
	if err != nil {
		log.Printf("error: precheck upload: %s", blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, serverErrMsg)
		return
	}

	res, err := s.recordUpload(r.Context(), p, f, pend, pre, store.NewVersion{
		UserID: p.UserID, FolderID: f.ID, Path: rel, SHA256: sha, Size: size, MtimeMs: mtime,
		RestoredFromVersionID: restored, DeviceName: p.DeviceName, Now: s.now().UnixMilli(),
		RawBaseSHA256: base,
	}, scanID)
	if err != nil {
		writeMutationError(w, "record upload", err)
		return
	}
	httpjson.Write(w, http.StatusOK, uploadResp{VersionID: res.VersionID, Version: res.Version, Created: res.Created, InBin: res.InBin})
}

// recordUpload commits the blob and records its version under blobMu, so GC and scan linking
// cannot overlap. The caller writes the response after the lock is released.
func (s *Server) recordUpload(ctx context.Context, p auth.Principal, f *store.Folder, pend *blobstore.Pending,
	pre blobstore.Precheck, nv store.NewVersion, scanID int64) (*store.RecordResult, error) {
	s.blobMu.Lock()
	defer s.blobMu.Unlock()

	var res *store.RecordResult
	err := s.gated(ctx, p, func() error {
		// The folder can have been binned or purged while the body was sent.
		if _, err := s.st.GetFolder(ctx, p.UserID, f.ID); err != nil {
			return err
		}
		// A scan ID that is not an open scan of this folder is ignored. The upload is still stored.
		if scanID > 0 {
			open, err := s.st.ScanOpen(ctx, f.ID, scanID)
			if err != nil {
				return err
			}
			if open {
				nv.ScanID = &scanID
			}
		}
		if nv.RawBaseSHA256 != nil {
			if err := s.st.CheckUploadBase(ctx, f.ID, nv.Path, *nv.RawBaseSHA256, nv.SHA256); err != nil {
				return err
			}
		}
		_, replaced, err := s.blobs.Commit(p.UserID, pend, pre)
		if err != nil {
			return err
		}
		if replaced {
			log.Printf("warn: replaced damaged blob")
		}
		res, err = s.recordVersion(ctx, nv)
		return err
	})
	return res, err
}
