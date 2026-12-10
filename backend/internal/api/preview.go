package api

import (
	"bytes"
	"errors"
	"io"
	"log"
	"net/http"
	"slices"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// mediaType gives the media type that the first bytes of a file show, or "" when they are not
// a JPEG, PNG, HEIC, QuickTime or MP4. The file name plays no part.
func mediaType(head []byte) string {
	switch {
	case bytes.HasPrefix(head, []byte{0xFF, 0xD8, 0xFF}):
		return "image/jpeg"
	case bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")):
		return "image/png"
	case isHEIC(head):
		return "image/heic"
	}
	return videoType(head)
}

// maxFtypSize is the largest ftyp box accepted: its size must fit in one byte.
const maxFtypSize = 255

// ftypBrand gives the main brand of an ftyp box of size 16 to 255 at the start of head. The three
// zero bytes of the box size stop a file that starts like another image format, such as BMP or TIFF.
func ftypBrand(head []byte) (string, bool) {
	if len(head) < 12 || head[0] != 0 || head[1] != 0 || head[2] != 0 || head[3] < 16 || string(head[4:8]) != "ftyp" {
		return "", false
	}
	return string(head[8:12]), true
}

// hasCompatibleBrand reports whether the ftyp box lists one of brands. Call it after ftypBrand.
func hasCompatibleBrand(head []byte, brands ...string) bool {
	for i := 16; i+4 <= min(int(head[3]), len(head)); i += 4 {
		if slices.Contains(brands, string(head[i:i+4])) {
			return true
		}
	}
	return false
}

// isHEIC reports whether head starts an ISO media file with a HEIC still-image main brand and no
// AVIF compatible brand. AVIF and video files use the same box layout with other brands.
func isHEIC(head []byte) bool {
	brand, ok := ftypBrand(head)
	// A browser can decode a file as AVIF from a compatible brand alone.
	return ok && (brand == "heic" || brand == "heix") && !hasCompatibleBrand(head, "avif", "avis")
}

// videoType gives "video/quicktime", "video/mp4" or "".
func videoType(head []byte) string {
	brand, ok := ftypBrand(head)
	// A still-image brand in the list could let a browser decode the file as a picture.
	if !ok || hasCompatibleBrand(head, "avif", "avis", "heic", "heix", "mif1", "msf1") {
		return ""
	}
	switch brand {
	case "qt  ":
		return "video/quicktime"
	case "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ":
		return "video/mp4"
	}
	return ""
}

// preview streams one stored version for an <img> or <video> element, only when
// its bytes are a JPEG, PNG, HEIC, QuickTime or MP4.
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
	ctype := mediaType(head[:n])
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
