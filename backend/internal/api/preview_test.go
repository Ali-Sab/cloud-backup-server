package api

import (
	"fmt"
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
	heicBytes = "\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heicdata"
	notAPhoto = "not_a_photo"
)

// ftyp gives a HEIC header: an ftyp box of the given size with these compatible brands. The
// bytes follow the size byte even when it does not match their count.
func ftyp(size byte, major string, compatible ...string) string {
	return "\x00\x00\x00" + string([]byte{size}) + "ftyp" + major + "\x00\x00\x00\x00" + strings.Join(compatible, "")
}

// lateAVIF has "avif" as the last whole brand of a long box, at offset 248.
func lateAVIF() string {
	return ftyp(252, "heic", strings.Repeat("mif1", 58), "avif")
}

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

func requireMedia(t *testing.T, r *result, ctype, name, body string) {
	t.Helper()
	requireStatus(t, r, http.StatusOK)
	require.Equal(t, body, string(r.body))
	requirePreviewHeaders(t, r, ctype, name)
}

func TestMediaType(t *testing.T) {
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
		{"heic", "\x00\x00\x00\x18ftypheic", "image/heic"},
		{"heic, box size 36", "\x00\x00\x00\x24ftypheic", "image/heic"},
		{"heix", "\x00\x00\x00\x1cftypheix", "image/heic"},
		{"heic, smallest box", "\x00\x00\x00\x10ftypheic", "image/heic"},
		{"heic, largest box", "\x00\x00\x00\xffftypheic", "image/heic"},
		{"avif brand", "\x00\x00\x00\x18ftypavif", ""},
		{"avis brand", "\x00\x00\x00\x18ftypavis", ""},
		{"mif1 brand", "\x00\x00\x00\x18ftypmif1", ""},
		{"msf1 brand", "\x00\x00\x00\x18ftypmsf1", ""},
		{"hevc brand", "\x00\x00\x00\x18ftyphevc", ""},
		{"hevx brand", "\x00\x00\x00\x18ftyphevx", ""},
		{"quicktime brand", "\x00\x00\x00\x18ftypqt  ", "video/quicktime"},
		{"mp42 brand", "\x00\x00\x00\x18ftypmp42", "video/mp4"},
		{"isom brand", "\x00\x00\x00\x18ftypisom", "video/mp4"},
		{"raw brand", "\x00\x00\x00\x18ftypcrx ", ""},
		{"upper case brand", "\x00\x00\x00\x18ftypHEIC", ""},
		{"eleven heic bytes", "\x00\x00\x00\x18ftyphei", ""},
		{"box size 15", "\x00\x00\x00\x0fftypheic", ""},
		{"icon signature", "\x00\x00\x01\x00ftypheic", ""},
		{"box size 280", "\x00\x00\x01\x18ftypheic", ""},
		{"box size 65560", "\x00\x01\x00\x18ftypheic", ""},
		{"bmp", "BM\x00\x18ftypheic", ""},
		{"tiff", "MM\x00*ftypheic", ""},
		{"not an ftyp box", "\x00\x00\x00\x18freeheic", ""},
		{"first size byte set", "\x01\x00\x00\x18ftypheic", ""},
		{"ordinary compatible brands", ftyp(40, "heic", "mif1", "MiHE", "MiPr", "miaf", "MiHB", "heic"), "image/heic"},
		{"avif first compatible brand", ftyp(24, "heic", "avif", "mif1"), ""},
		{"avif second compatible brand", ftyp(24, "heic", "mif1", "avif"), ""},
		{"avis compatible brand", ftyp(24, "heic", "mif1", "avis"), ""},
		{"heix with avif", ftyp(24, "heix", "mif1", "avif"), ""},
		{"heix with avis", ftyp(24, "heix", "avis", "mif1"), ""},
		{"avif late in a long box", lateAVIF(), ""},
		{"avif late in the largest box", ftyp(255, "heic", strings.Repeat("mif1", 58), "avif", "mif"), ""},
		{"avif as the minor version", "\x00\x00\x00\x18ftypheicavifmif1heic", "image/heic"},
		{"avif after the box end", ftyp(24, "heic", "mif1", "heic", "avif"), "image/heic"},
		{"avif after a box with no compatible brands", ftyp(16, "heic", "avif"), "image/heic"},
		{"avif cut by the box end", ftyp(22, "heic", "mif1", "avif"), "image/heic"},
		{"avif across two brands", ftyp(24, "heic", "mqav", "ifzz"), "image/heic"},
		{"box cut short after avif", ftyp(40, "heic", "mif1", "avif"), ""},
		{"box cut short inside a brand after avif", ftyp(40, "heic", "avif", "mi"), ""},
		{"box cut short inside avif", ftyp(40, "heic", "mif1", "avi"), "image/heic"},
		{"box cut short with ordinary brands", ftyp(40, "heic", "mif1", "he"), "image/heic"},
		{"quicktime with its compatible brand", ftyp(20, "qt  ", "qt  "), "video/quicktime"},
		{"quicktime, smallest box", ftyp(16, "qt  "), "video/quicktime"},
		{"iso2 brand", ftyp(20, "iso2", "mp41"), "video/mp4"},
		{"iso3 brand", ftyp(20, "iso3", "mp41"), "video/mp4"},
		{"iso4 brand", ftyp(20, "iso4", "mp41"), "video/mp4"},
		{"iso5 brand", ftyp(20, "iso5", "mp41"), "video/mp4"},
		{"iso6 brand", ftyp(20, "iso6", "mp41"), "video/mp4"},
		{"mp41 brand", ftyp(20, "mp41", "isom"), "video/mp4"},
		{"avc1 brand", ftyp(20, "avc1", "isom"), "video/mp4"},
		{"M4V brand", ftyp(20, "M4V ", "isom"), "video/mp4"},
		{"audio brand", ftyp(20, "M4A ", "M4A "), ""},
		{"audio brand with a video compatible brand", ftyp(24, "M4A ", "isom", "mp42"), ""},
		{"3gp brand", ftyp(20, "3gp4", "isom"), ""},
		{"upper case quicktime brand", ftyp(20, "QT  ", "qt  "), ""},
		{"eleven quicktime bytes", "\x00\x00\x00\x18ftypqt ", ""},
		{"video with avif", ftyp(24, "isom", "mp42", "avif"), ""},
		{"video with avis", ftyp(24, "isom", "mp42", "avis"), ""},
		{"video with heic", ftyp(24, "isom", "mp42", "heic"), ""},
		{"video with heix", ftyp(24, "isom", "mp42", "heix"), ""},
		{"video with mif1", ftyp(24, "isom", "mp42", "mif1"), ""},
		{"video with msf1", ftyp(24, "isom", "mp42", "msf1"), ""},
		{"quicktime with avif", ftyp(20, "qt  ", "avif"), ""},
		{"still brand late in a long video box", ftyp(252, "isom", strings.Repeat("mp42", 58), "mif1"), ""},
		{"video box cut short after a still brand", ftyp(40, "isom", "mp42", "mif1"), ""},
		{"still brand after the video box end", ftyp(20, "isom", "mp42", "mif1"), "video/mp4"},
		{"still brand as the video minor version", "\x00\x00\x00\x14ftypisomavifmp42", "video/mp4"},
		{"quicktime, box size 15", ftyp(15, "qt  "), ""},
		{"quicktime, box size 280", "\x00\x00\x01\x18ftypqt  ", ""},
		{"quicktime brand in another box", "\x00\x00\x00\x18moovqt  ", ""},
		{"bmp with a video brand", "BM\x00\x18ftypisom", ""},
	} {
		var got string
		require.NotPanics(t, func() { got = mediaType([]byte(tc.head)) }, tc.name)
		require.Equal(t, tc.want, got, tc.name)
	}
}

func TestPreviewOfJPEG(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.jpg", jpegBytes)
	requireMedia(t, a.preview(fid, "a.jpg", 0), "image/jpeg", "a.jpg", jpegBytes)

	const name = `my photo "q"; é 日.JPG`
	big := "\xff\xd8\xff\xe1" + strings.Repeat("0123456789", 20000)
	a.put(fid, "some dir/"+name, big)
	requireMedia(t, a.preview(fid, "some dir/"+name, 0), "image/jpeg", name, big)

	// The download route does not change.
	dl := a.content(fid, "a.jpg", 0)
	requireStatus(t, dl, http.StatusOK)
	require.Equal(t, "application/octet-stream", dl.header.Get("Content-Type"))
	require.True(t, strings.HasPrefix(dl.header.Get("Content-Disposition"), "attachment;"))
	require.Equal(t, shaOf([]byte(jpegBytes)), dl.header.Get("X-Checksum-SHA256"))
}

func TestPreviewOfHEIC(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.heic", heicBytes)
	a.put(fid, "b.jpg", heicBytes)
	requireMedia(t, a.preview(fid, "a.heic", 0), "image/heic", "a.heic", heicBytes)
	requireMedia(t, a.preview(fid, "b.jpg", 0), "image/heic", "b.jpg", heicBytes)

	for name, content := range map[string]string{
		"brands.heic":    ftyp(40, "heic", "mif1", "MiHE", "MiPr", "miaf", "MiHB", "heic") + "data",
		"after-box.heic": ftyp(24, "heic", "mif1", "heic") + "avifavis",
		"long-box.heic":  ftyp(252, "heic", strings.Repeat("mif1", 59)) + "avif" + strings.Repeat("d", 1000),
		"cut-box.heic":   ftyp(40, "heix", "mif1"),
	} {
		a.put(fid, name, content)
		requireMedia(t, a.preview(fid, name, 0), "image/heic", name, content)
	}
}

func TestPreviewTypeComesFromTheBytes(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "b.jpg", pngBytes)
	a.put(fid, "c.bin", jpegBytes)
	a.put(fid, "only-signature.txt", "\x89PNG\r\n\x1a\n")
	requireMedia(t, a.preview(fid, "b.jpg", 0), "image/png", "b.jpg", pngBytes)
	requireMedia(t, a.preview(fid, "c.bin", 0), "image/jpeg", "c.bin", jpegBytes)
	requireMedia(t, a.preview(fid, "only-signature.txt", 0), "image/png", "only-signature.txt", "\x89PNG\r\n\x1a\n")

	// A polyglot is served, but never as a document.
	const polyglot = "\xff\xd8\xff<script>alert(1)</script>"
	a.put(fid, "poly.html", polyglot)
	requireMedia(t, a.preview(fid, "poly.html", 0), "image/jpeg", "poly.html", polyglot)
}

func TestPreviewRefusesOtherContent(t *testing.T) {
	_, a, fid := setupFolder(t)
	for _, tc := range []struct{ path, content string }{
		{"x.jpg", "<!doctype html><script>alert(1)</script>"},
		{"x2.jpg", `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`},
		{"x3.png", `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>`},
		{"g.png", "GIF89a\x01\x00\x01\x00"},
		{"a.heic", "\x00\x00\x00\x1cftypavif\x00\x00\x00\x00mif1"},
		{"x.mov", "<!doctype html><script>alert(1)</script>"},
		{"m4a.mp4", ftyp(20, "M4A ", "M4A ")},
		{"still.mp4", ftyp(24, "isom", "mif1", "avif")},
		{"m.heic", "\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic"},
		{"html.heic", "<!doctype html><script>alert(1)</script>"},
		{"compat-avif.heic", ftyp(24, "heic", "mif1", "avif") + "data"},
		{"compat-avis.heic", ftyp(24, "heix", "mif1", "avis") + "data"},
		{"compat-late.heic", lateAVIF() + "data"},
		{"compat-cut.heic", ftyp(40, "heic", "mif1", "avif")},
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

	requireMedia(t, a.preview(fid, "a.jpg", v1), "image/jpeg", "a.jpg", jpegBytes)
	requireMedia(t, a.preview(fid, "a.jpg", v2), "image/png", "a.jpg", pngBytes)
	requireMedia(t, a.preview(fid, "a.jpg", 0), "image/png", "a.jpg", pngBytes)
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
	requireMedia(t, get(web, "/file/preview"), "image/jpeg", "a.jpg", jpegBytes)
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

// largeVideo gives a QuickTime header and 1 MiB of data in which each 8-byte block is
// different, so that a wrong offset cannot give the expected bytes.
func largeVideo() string {
	var b strings.Builder
	b.WriteString(ftyp(20, "qt  ", "qt  "))
	for i := 0; i < 1<<17; i++ {
		fmt.Fprintf(&b, "%07d;", i)
	}
	return b.String()
}

func TestPreviewOfVideo(t *testing.T) {
	_, a, fid := setupFolder(t)
	mov := largeVideo()
	mp4 := ftyp(24, "mp42", "isom", "mp42") + "data"
	a.put(fid, "Live/IMG_1.MOV", mov)
	a.put(fid, "clip.mp4", mp4)
	a.put(fid, "a.jpg", mov)

	r := a.preview(fid, "Live/IMG_1.MOV", 0)
	requireMedia(t, r, "video/quicktime", "IMG_1.MOV", mov)
	require.Equal(t, "bytes", r.header.Get("Accept-Ranges"))
	requireMedia(t, a.preview(fid, "clip.mp4", 0), "video/mp4", "clip.mp4", mp4)
	// The name plays no part.
	requireMedia(t, a.preview(fid, "a.jpg", 0), "video/quicktime", "a.jpg", mov)
}

// A video player, and Safari most of all, reads a video in ranges.
func TestPreviewVideoRanges(t *testing.T) {
	_, a, fid := setupFolder(t)
	mov := largeVideo()
	n := len(mov)
	a.put(fid, "v.MOV", mov)
	target := fp(fid, "/file/preview", "path", "v.MOV")

	for _, tc := range []struct {
		ask      string
		from, to int // the half-open part of the file that the answer holds
	}{
		{"bytes=0-1", 0, 2},
		{"bytes=500000-500099", 500000, 500100},
		{"bytes=-4", n - 4, n},
		{fmt.Sprintf("bytes=%d-", n-100), n - 100, n},
	} {
		r := a.do("GET", target, nil, map[string]string{"Range": tc.ask})
		require.Equal(t, http.StatusPartialContent, r.code, "%s: %.200s", tc.ask, r.body)
		require.Equal(t, fmt.Sprintf("bytes %d-%d/%d", tc.from, tc.to-1, n), r.header.Get("Content-Range"), tc.ask)
		require.Equal(t, mov[tc.from:tc.to], string(r.body), tc.ask)
		requirePreviewHeaders(t, r, "video/quicktime", "v.MOV")
	}

	past := a.do("GET", target, nil, map[string]string{"Range": fmt.Sprintf("bytes=%d-", n)})
	require.Equal(t, http.StatusRequestedRangeNotSatisfiable, past.code)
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
