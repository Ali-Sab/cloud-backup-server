package api

import (
	"bytes"
	"errors"
	"io"
	"log"
	"net/http"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// photoType gives the media type that the first bytes of a file show, or "" when they are not
// a JPEG or PNG. The file name plays no part.
func photoType(head []byte) string {
	switch {
	case bytes.HasPrefix(head, []byte{0xFF, 0xD8, 0xFF}):
		return "image/jpeg"
	case bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")):
		return "image/png"
	}
	return ""
}

// preview streams one stored version for an <img> element, only when its bytes are a JPEG or PNG.
func (s *Server) preview(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	c, ok := s.openContent(w, r, p, f)
	if !ok {
		return
	}
	defer c.file.Close()

	head := make([]byte, 8)
	n, err := io.ReadFull(c.file, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		log.Printf("error: read stored blob: %s", blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, serverErrMsg)
		return
	}
	ctype := photoType(head[:n])
	if ctype == "" {
		writeError(w, http.StatusUnsupportedMediaType, "not_a_photo")
		return
	}
	if _, err := c.file.Seek(0, io.SeekStart); err != nil {
		log.Printf("error: read stored blob: %s", blobstore.ErrorText(err))
		writeError(w, http.StatusInternalServerError, serverErrMsg)
		return
	}

	h := w.Header()
	setStoredHeaders(h, c.rel, ctype)
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	http.ServeContent(w, r, "", time.UnixMilli(c.createdAt), c.file)
}
