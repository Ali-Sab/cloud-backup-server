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
// a JPEG, PNG or HEIC. The file name plays no part.
func photoType(head []byte) string {
	switch {
	case bytes.HasPrefix(head, []byte{0xFF, 0xD8, 0xFF}):
		return "image/jpeg"
	case bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")):
		return "image/png"
	case isHEIC(head):
		return "image/heic"
	}
	return ""
}

// maxFtypSize is the largest ftyp box that isHEIC accepts: its size must fit in one byte.
const maxFtypSize = 255

// isHEIC reports whether head starts an ISO media file with a HEIC still-image main brand and no
// AVIF compatible brand. AVIF and video files use the same box layout with other brands. The three zero bytes of the
// box size stop a file that starts like another image format, such as BMP or TIFF.
func isHEIC(head []byte) bool {
	if len(head) < 12 || head[0] != 0 || head[1] != 0 || head[2] != 0 || head[3] < 16 {
		return false
	}
	switch string(head[4:12]) {
	case "ftypheic", "ftypheix":
	default:
		return false
	}
	// A browser can decode a file as AVIF from a compatible brand alone.
	for i := 16; i+4 <= min(int(head[3]), len(head)); i += 4 {
		switch string(head[i : i+4]) {
		case "avif", "avis":
			return false
		}
	}
	return true
}

// preview streams one stored version for an <img> element, only when its bytes are a JPEG, PNG or HEIC.
func (s *Server) preview(w http.ResponseWriter, r *http.Request, p auth.Principal, f *store.Folder) {
	c, ok := s.openContent(w, r, p, f)
	if !ok {
		return
	}
	defer c.file.Close()

	head := make([]byte, maxFtypSize)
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
