package api

import (
	"mime"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
)

const (
	jpegBytes = "\xff\xd8\xff\xe0data"
	pngBytes  = "\x89PNG\r\n\x1a\ndata"
	notAPhoto = "not_a_photo"
)

func (a *actor) preview(fid int64, path string, versionID int64) *result {
	a.e.t.Helper()
	kv := []string{"path", path}
	if versionID != 0 {
		kv = append(kv, "version_id", itoa(versionID))
	}
	return a.get(fp(fid, "/file/preview", kv...))
}

// requirePreviewHeaders checks every header that keeps uploaded bytes from acting as a document.
func requirePreviewHeaders(t *testing.T, r *result, ctype, name string) {
	t.Helper()
	require.Equal(t, []string{ctype}, r.header.Values("Content-Type"))
	disposition, params, err := mime.ParseMediaType(r.header.Get("Content-Disposition"))
	require.NoError(t, err, r.header.Get("Content-Disposition"))
	require.Equal(t, "attachment", disposition)
	require.Equal(t, name, params["filename"])
	require.True(t, strings.HasPrefix(r.header.Get("Content-Disposition"), "attachment; filename*=UTF-8''"))
	require.Equal(t, []string{"sandbox; default-src 'none'"}, r.header.Values("Content-Security-Policy"))
	require.Equal(t, "private, no-store", r.header.Get("Cache-Control"))
	require.Equal(t, "same-origin", r.header.Get("Cross-Origin-Resource-Policy"))
	require.Equal(t, "nosniff", r.header.Get("X-Content-Type-Options"))
}

func requirePhoto(t *testing.T, r *result, ctype, name, body string) {
	t.Helper()
	requireStatus(t, r, http.StatusOK)
	require.Equal(t, body, string(r.body))
	requirePreviewHeaders(t, r, ctype, name)
}

func TestPhotoType(t *testing.T) {
	for _, tc := range []struct{ name, head, want string }{
		{"jpeg", "\xff\xd8\xff\xdb\x00\x00\x00\x00", "image/jpeg"},
		{"jpeg, three bytes", "\xff\xd8\xff", "image/jpeg"},
		{"png", "\x89PNG\r\n\x1a\n", "image/png"},
		{"nothing", "", ""},
		{"two jpeg bytes", "\xff\xd8", ""},
		{"seven png bytes", "\x89PNG\r\n\x1a", ""},
		{"jpeg signature after one byte", " \xff\xd8\xff", ""},
		{"gif", "GIF89a\x00\x00", ""},
		{"html", "<!doctyp", ""},
	} {
		var got string
		require.NotPanics(t, func() { got = photoType([]byte(tc.head)) }, tc.name)
		require.Equal(t, tc.want, got, tc.name)
	}
}

func TestPreviewOfJPEG(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.jpg", jpegBytes)
	requirePhoto(t, a.preview(fid, "a.jpg", 0), "image/jpeg", "a.jpg", jpegBytes)

	const name = `my photo "q"; é 日.JPG`
	big := "\xff\xd8\xff\xe1" + strings.Repeat("0123456789", 20000)
	a.put(fid, "some dir/"+name, big)
	requirePhoto(t, a.preview(fid, "some dir/"+name, 0), "image/jpeg", name, big)

	// The download route does not change.
	dl := a.content(fid, "a.jpg", 0)
	requireStatus(t, dl, http.StatusOK)
	require.Equal(t, "application/octet-stream", dl.header.Get("Content-Type"))
	require.True(t, strings.HasPrefix(dl.header.Get("Content-Disposition"), "attachment;"))
	require.Equal(t, shaOf([]byte(jpegBytes)), dl.header.Get("X-Checksum-SHA256"))
}

func TestPreviewTypeComesFromTheBytes(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "b.jpg", pngBytes)
	a.put(fid, "c.bin", jpegBytes)
	a.put(fid, "only-signature.txt", "\x89PNG\r\n\x1a\n")
	requirePhoto(t, a.preview(fid, "b.jpg", 0), "image/png", "b.jpg", pngBytes)
	requirePhoto(t, a.preview(fid, "c.bin", 0), "image/jpeg", "c.bin", jpegBytes)
	requirePhoto(t, a.preview(fid, "only-signature.txt", 0), "image/png", "only-signature.txt", "\x89PNG\r\n\x1a\n")

	// A polyglot is served, but never as a document.
	const polyglot = "\xff\xd8\xff<script>alert(1)</script>"
	a.put(fid, "poly.html", polyglot)
	requirePhoto(t, a.preview(fid, "poly.html", 0), "image/jpeg", "poly.html", polyglot)
}

func TestPreviewRefusesOtherContent(t *testing.T) {
	_, a, fid := setupFolder(t)
	for _, tc := range []struct{ path, content string }{
		{"x.jpg", "<!doctype html><script>alert(1)</script>"},
		{"x2.jpg", `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`},
		{"x3.png", `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>`},
		{"g.png", "GIF89a\x01\x00\x01\x00"},
		{"h.jpg", "\x00\x00\x00\x18ftypheic\x00\x00\x00\x00"},
		{"empty.jpg", ""},
		{"short.jpg", "\xff\xd8"},
		{"short.png", "\x89PNG\r\n\x1a"},
	} {
		a.put(fid, tc.path, tc.content)
		r := a.preview(fid, tc.path, 0)
		requireError(t, r, http.StatusUnsupportedMediaType, notAPhoto)
		require.Empty(t, r.header.Get("Content-Disposition"), tc.path)
		require.Equal(t, "nosniff", r.header.Get("X-Content-Type-Options"), tc.path)
	}
}

func TestPreviewByVersion(t *testing.T) {
	_, a, fid := setupFolder(t)
	v1 := a.put(fid, "a.jpg", jpegBytes).VersionID
	v2 := a.put(fid, "a.jpg", pngBytes).VersionID
	other := a.put(fid, "b.jpg", jpegBytes+"b").VersionID
	text := a.put(fid, "c.jpg", "plain text").VersionID
	a.put(fid, "c.jpg", jpegBytes+"c")

	requirePhoto(t, a.preview(fid, "a.jpg", v1), "image/jpeg", "a.jpg", jpegBytes)
	requirePhoto(t, a.preview(fid, "a.jpg", v2), "image/png", "a.jpg", pngBytes)
	requirePhoto(t, a.preview(fid, "a.jpg", 0), "image/png", "a.jpg", pngBytes)
	// The gate reads the version that is asked for, not the current one.
	requireError(t, a.preview(fid, "c.jpg", text), http.StatusUnsupportedMediaType, notAPhoto)

	requireError(t, a.preview(fid, "a.jpg", other), http.StatusNotFound, notFound)
	requireError(t, a.preview(fid, "b.jpg", v1), http.StatusNotFound, notFound)
	requireError(t, a.preview(fid, "a.jpg", 99999), http.StatusNotFound, notFound)
	requireError(t, a.preview(fid, "no.jpg", 0), http.StatusNotFound, notFound)
	for _, bad := range []string{"", "0", "-1", "x"} {
		r := a.get(fp(fid, "/file/preview", "path", "a.jpg", "version_id", bad))
		require.Equal(t, http.StatusBadRequest, r.code, "version_id %q: %.200s", bad, r.body)
	}

	requireStatus(t, a.sendTrashVersion(fid, v1), http.StatusOK)
	requireError(t, a.preview(fid, "a.jpg", v1), http.StatusNotFound, notFound)
}

func TestPreviewWithWebCookie(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.jpg", jpegBytes)
	get := func(who *actor, suffix string) *result {
		// A same-origin <img> sends the cookie and no Origin header.
		return e.do("GET", fp(fid, suffix, "path", "a.jpg"), nil,
			map[string]string{"Cookie": auth.CookieSession + "=" + who.token})
	}
	web := e.session("alice", 7, auth.KindWeb, "", true)
	requirePhoto(t, get(web, "/file/preview"), "image/jpeg", "a.jpg", jpegBytes)
	dl := get(web, "/file/content")
	requireStatus(t, dl, http.StatusOK)
	require.Equal(t, jpegBytes, string(dl.body))

	other := e.session("bob", 8, auth.KindWeb, "", true)
	requireError(t, get(other, "/file/preview"), http.StatusNotFound, notFound)
}

func TestPreviewRangeAndMethods(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.jpg", jpegBytes)
	target := fp(fid, "/file/preview", "path", "a.jpg")

	part := a.do("GET", target, nil, map[string]string{"Range": "bytes=0-2"})
	requireStatus(t, part, http.StatusPartialContent)
	require.Equal(t, "\xff\xd8\xff", string(part.body))
	requirePreviewHeaders(t, part, "image/jpeg", "a.jpg")

	// The type comes from the start of the file, not from the start of the range.
	tail := a.do("GET", target, nil, map[string]string{"Range": "bytes=4-7"})
	requireStatus(t, tail, http.StatusPartialContent)
	require.Equal(t, "data", string(tail.body))
	requirePreviewHeaders(t, tail, "image/jpeg", "a.jpg")

	requireStatus(t, a.do("HEAD", target, nil, nil), http.StatusMethodNotAllowed)
}

func TestPreviewInBinnedFolder(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.jpg", jpegBytes)
	a.trashFolder(fid, "docs")
	requireError(t, a.preview(fid, "a.jpg", 0), http.StatusGone, inBin)
}

func TestPreviewOfRemovedBlob(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "private-name-marker.jpg", jpegBytes)
	e.removeBlobFile(a.uid, jpegBytes)
	logs := captureLog(t)
	r := a.preview(fid, "private-name-marker.jpg", 0)
	requireError(t, r, http.StatusInternalServerError, "stored content is missing")
	require.NotEmpty(t, logs.String(), "the server logs the problem")
	require.NotContains(t, logs.String(), "private-name-marker")
	require.NotContains(t, logs.String(), shaOf([]byte(jpegBytes)))
}
