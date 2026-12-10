package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

const nameMsg = "name must be 1 to 100 characters"

func TestFolderCreateListRename(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	require.Equal(t, "[]", rawField(t, a.get("/backup/api/folders"), "folders"))

	r := a.call("POST", "/backup/api/folders", map[string]string{"name": "  Photos  "})
	created := decode[folderJSON](t, r, http.StatusCreated)
	require.Equal(t, "Photos", created.Name, "the name is trimmed")
	require.Positive(t, created.CreatedAt)
	require.Zero(t, created.FileCount)
	require.Zero(t, created.TotalBytes)
	require.Zero(t, created.MissingCount)
	require.Nil(t, created.LastBackupAt)
	require.Contains(t, string(r.body), `"last_backup_at":null`)
	require.Equal(t, []folderJSON{created}, a.folders())

	a.put(created.ID, "a.txt", "1234")
	a.put(created.ID, "d/b.txt", "123456")
	list := a.folders()
	require.Len(t, list, 1)
	require.Equal(t, int64(2), list[0].FileCount)
	require.Equal(t, int64(10), list[0].TotalBytes)
	require.NotNil(t, list[0].LastBackupAt)

	scan := a.startScan(created.ID)
	a.entries(created.ID, scan, scanEntry("a.txt", "1234"))
	a.finish(created.ID, scan, true)
	require.Equal(t, int64(1), a.folders()[0].MissingCount)

	requireStatus(t, a.call("PATCH", fp(created.ID, ""), map[string]string{"name": " Pictures "}), http.StatusNoContent)
	require.Equal(t, "Pictures", a.folders()[0].Name)
}

func TestFolderNameRule(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("keep")
	for _, bad := range []string{"", "    ", strings.Repeat("é", 101)} {
		requireError(t, a.call("POST", "/backup/api/folders", map[string]string{"name": bad}), http.StatusBadRequest, nameMsg)
		requireError(t, a.call("PATCH", fp(fid, ""), map[string]string{"name": bad}), http.StatusBadRequest, nameMsg)
	}
	list := a.folders()
	require.Len(t, list, 1)
	require.Equal(t, "keep", list[0].Name)

	long := strings.Repeat("é", 100)
	require.Equal(t, long, decode[folderJSON](t, a.call("POST", "/backup/api/folders", map[string]string{"name": " " + long + " "}), http.StatusCreated).Name)
	requireStatus(t, a.call("PATCH", fp(fid, ""), map[string]string{"name": long}), http.StatusNoContent)
	a.mkFolder("x")
}

func TestFolderDeleteNeedsExactName(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("Photos")
	for _, bad := range []string{"", "photos", "Photos ", "Photo"} {
		requireError(t, a.call("DELETE", fp(fid, ""), map[string]string{"confirm_name": bad}),
			http.StatusBadRequest, "confirm_name does not match")
	}
	require.Len(t, a.folders(), 1)
	require.Zero(t, e.count("SELECT COUNT(*) FROM trash"))
	a.trashFolder(fid, "Photos")
	require.Empty(t, a.folders())
}

// ---- Paths ----

// longPath is a valid path of exactly n bytes, for n from 769 to 1023 + 256.
func longPath(n int) string {
	seg := strings.Repeat("s", 255)
	p := seg + "/" + seg + "/" + seg + "/"
	rest := n - len(p)
	if rest <= 255 {
		return p + strings.Repeat("t", rest)
	}
	return p + strings.Repeat("t", rest-2) + "/t"
}

var badPaths = []struct{ name, path, msg string }{
	{"over 1024 bytes", longPath(1025), "path is too long"},
	{"too long comes before characters", longPath(1025) + "\\", "path is too long"},
	{"invalid UTF-8", "a\xff", "path is not valid UTF-8"},
	{"UTF-8 comes before characters", "a\xff\\", "path is not valid UTF-8"},
	{"NUL", "a\x00b", "path contains a forbidden character"},
	{"newline", "a\nb", "path contains a forbidden character"},
	{"unit separator", "a\x1f", "path contains a forbidden character"},
	{"DEL", "a\x7f", "path contains a forbidden character"},
	{"backslash", `a\b`, "path contains a forbidden character"},
	{"characters come before leading slash", "/a\x00", "path contains a forbidden character"},
	{"leading slash", "/a", "path must be relative"},
	{"root", "/", "path must be relative"},
	{"double slash", "a//b", "path must be in canonical form"},
	{"trailing slash", "a/", "path must be in canonical form"},
	{"leading dot segment", "./a", "path must be in canonical form"},
	{"inner dot segment", "a/./b", "path must be in canonical form"},
	{"inner dot dot", "a/../b", "path must be in canonical form"},
	{"dot", ".", "invalid path segment"},
	{"dot dot", "..", "invalid path segment"},
	{"parent", "../a", "invalid path segment"},
	{"256 byte segment", strings.Repeat("a", 256), "path segment is too long"},
	{"256 bytes in 128 runes", "d/" + strings.Repeat("é", 128), "path segment is too long"},
}

func TestValidatePath(t *testing.T) {
	_, err := ValidatePath("")
	require.EqualError(t, err, "path is required")
	for _, tc := range badPaths {
		_, err := ValidatePath(tc.path)
		require.EqualError(t, err, tc.msg, tc.name)
	}
	require.Len(t, longPath(1024), 1024)
	for _, good := range []string{
		"a", "a/b c.txt", "é/日本.txt", "..a", "a..", ".hidden", "a/...", "a:b;c\"d", " a ",
		strings.Repeat("a", 255), longPath(1024),
	} {
		got, err := ValidatePath(good)
		require.NoError(t, err, "%q", good)
		require.Equal(t, good, got)
	}
}

func TestEveryPathInputIsValidated(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	scan := a.startScan(fid)
	content := []byte("x")
	routes := []struct {
		name, method, suffix string
		hdr                  map[string]string
		body                 []byte
	}{
		{name: "file", method: "GET", suffix: "/file"},
		{name: "delete file", method: "DELETE", suffix: "/file"},
		{name: "download", method: "GET", suffix: "/file/content"},
		{name: "head", method: "HEAD", suffix: "/file/content"},
		{name: "preview", method: "GET", suffix: "/file/preview"},
		{name: "upload", method: "PUT", suffix: "/file/content", hdr: uploadHeaders(content), body: content},
	}
	paths := append(slices.Clone(badPaths), struct{ name, path, msg string }{"empty", "", "path is required"})
	for _, route := range routes {
		t.Run(route.name, func(t *testing.T) {
			targets := map[string]string{"no path parameter": fp(fid, route.suffix)}
			msgs := map[string]string{"no path parameter": "path is required"}
			for _, p := range paths {
				targets[p.name], msgs[p.name] = fp(fid, route.suffix, "path", p.path), p.msg
			}
			for name, target := range targets {
				var r *result
				if route.body != nil {
					r = a.do(route.method, target, bytes.NewReader(route.body), route.hdr)
				} else {
					r = a.do(route.method, target, nil, nil)
				}
				require.Equal(t, http.StatusBadRequest, r.code, "%s: %.200s", name, r.body)
				if route.method != http.MethodHead {
					want, err := json.Marshal(errorResp{Error: msgs[name]})
					require.NoError(t, err)
					require.JSONEq(t, string(want), string(r.body), name)
				}
			}
		})
	}
	t.Run("tree dir", func(t *testing.T) {
		for _, p := range badPaths {
			requireError(t, a.get(fp(fid, "/tree", "dir", p.path)), http.StatusBadRequest, p.msg)
		}
		requireStatus(t, a.get(fp(fid, "/tree")+"?dir="), http.StatusOK)
	})
	t.Run("scan entries", func(t *testing.T) {
		for _, p := range paths {
			// json.Marshal cannot carry invalid UTF-8; a later test sends the raw bytes.
			if strings.Contains(p.msg, "UTF-8") {
				continue
			}
			r := a.sendEntries(fid, scan, scanEntry(p.path, "x"))
			require.Equal(t, http.StatusBadRequest, r.code, "%s: %.200s", p.name, r.body)
		}
	})
	require.Zero(t, e.count("SELECT COUNT(*) FROM files"))
	e.requireTmpEmpty()
}

// ---- Text that JSON decoding would change ----

const badBody = "invalid request body"

// u gives the six characters of one JSON \u escape.
func u(hex string) string { return `\u` + hex }

// entryBody puts path into a scan entries body as it is, with no JSON encoding.
func entryBody(path string) string {
	return `{"entries":[{"path":"` + path + `","sha256":"` + shaOf([]byte("x")) + `","size":1,"mtime_ms":1}]}`
}

// The JSON decoder replaces invalid UTF-8, so the server must check the bytes that it receives.
func TestScanEntryWithInvalidUTF8IsRefused(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	a.put(fid, "seed.txt", "x")
	scan := a.startScan(fid)
	r := a.do("POST", fp(fid, "/scans/"+itoa(scan)+"/entries"), strings.NewReader(entryBody("a\xff")), nil)
	requireError(t, r, http.StatusBadRequest, badBody)
	require.Equal(t, 1, e.count("SELECT COUNT(*) FROM files"))
}

func TestScanEntryWithLoneSurrogateEscapeIsRefused(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	a.put(fid, "seed.txt", "x") // so an accepted entry would be linked
	scan := a.startScan(fid)
	target := fp(fid, "/scans/"+itoa(scan)+"/entries")
	before := e.snapshot(a.uid)
	for name, path := range map[string]string{
		"low alone":                     u("dcff"),
		"first low value":               u("dc00"),
		"last low value":                u("dfff"),
		"high at the end":               u("d800"),
		"last high value":               u("dbff"),
		"high then a letter":            u("d800") + "x",
		"high then A":                   u("d800") + "A",
		"high then another escape":      u("d800") + u("0041"),
		"high then high":                u("d800") + u("d800"),
		"high then a short escape":      u("d800") + `\n`,
		"low before high":               u("dcbb") + u("d83d"),
		"upper case digits":             u("DCFF"),
		"after a literal backslash":     `\\` + u("dcff"),
		"after a valid pair":            u("d83d") + u("dcbb") + u("dcff"),
		"after an ordinary escape":      u("0041") + u("d800"),
		"inside an otherwise fine path": "dir/a" + u("dcff") + ".txt",
	} {
		r := a.do("POST", target, strings.NewReader(entryBody(path)), nil)
		require.Equal(t, http.StatusBadRequest, r.code, "%s: %.200s", name, r.body)
		require.JSONEq(t, `{"error":"`+badBody+`"}`, string(r.body), name)
	}
	require.Equal(t, before, e.snapshot(a.uid), "nothing is applied")
}

func TestFolderNameWithLoneSurrogateEscapeIsRefused(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	send := func(method, target, name string) *result {
		return a.do(method, target, strings.NewReader(`{"name":"`+name+`"}`), nil)
	}
	requireError(t, send("POST", "/backup/api/folders", "a"+u("dcff")), http.StatusBadRequest, badBody)
	require.Zero(t, e.count("SELECT COUNT(*) FROM folders"), "no folder is created")

	fid := a.mkFolder("keep")
	requireError(t, send("PATCH", fp(fid, ""), u("d800")), http.StatusBadRequest, badBody)
	require.Equal(t, "keep", a.folders()[0].Name)
}

// Input that stops in the middle of an escape is a client error. A 500 would mean a panic.
func TestCutOffEscapeIsRefused(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	for _, tail := range []string{
		`\`, `\u`, `\ud`, u("d80"), u("d800"), u("d800") + `\`, u("d800") + `\u`, u("d800") + u("dc0"),
		u("zzzz"), u("d800") + u("zzzz"),
	} {
		r := a.do("POST", "/backup/api/folders", strings.NewReader(`{"name":"`+tail), nil)
		require.Equal(t, http.StatusBadRequest, r.code, "%q: %.200s", tail, r.body)
		require.JSONEq(t, `{"error":"`+badBody+`"}`, string(r.body), "%q", tail)
	}
	require.Zero(t, e.count("SELECT COUNT(*) FROM folders"))
}

// Valid text that only looks like a problem is kept as sent.
func TestFolderNameThatIsValidTextIsKept(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	for _, tc := range []struct{ name, sent, want string }{
		{"escaped surrogate pair", "pc " + u("d83d") + u("dcbb"), "pc \U0001F4BB"},
		{"upper case pair", u("D83D") + u("DCBB"), "\U0001F4BB"},
		{"pair as plain bytes", "\U0001F4BB", "\U0001F4BB"},
		{"literal backslash before udcff", `\\udcff`, `\udcff`},
		{"replacement character as bytes", "a\uFFFDb", "a\uFFFDb"},
		{"replacement character as an escape", "a" + u("fffd") + "b", "a\uFFFDb"},
		{"values beside the surrogate range", u("d7ff") + u("e000"), "\uD7FF\uE000"},
	} {
		r := a.do("POST", "/backup/api/folders", strings.NewReader(`{"name":"`+tc.sent+`"}`), nil)
		require.Equal(t, http.StatusCreated, r.code, "%s: %.200s", tc.name, r.body)
		got := decode[folderJSON](t, r, http.StatusCreated)
		require.Equal(t, tc.want, got.Name, tc.name)
		list := a.folders()
		require.Equal(t, tc.want, list[len(list)-1].Name, "%s: stored", tc.name)
	}
}

// U+FFFD is an ordinary character in a path.
func TestReplacementCharacterIsAValidPath(t *testing.T) {
	const path = "a\uFFFDb.txt"
	got, err := ValidatePath(path)
	require.NoError(t, err)
	require.Equal(t, path, got)

	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	a.put(fid, path, "x")
	scan := a.startScan(fid)
	require.Equal(t, []scanResultJSON{{Path: path, Status: "unchanged"}}, a.entries(fid, scan, scanEntry(path, "x")))
}

func TestInvalidIDs(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	for _, bad := range []string{"abc", "0", "-1", "1.5", "99999999999999999999"} {
		for _, route := range []struct{ method, target, body string }{
			{"GET", "/backup/api/folders/" + bad + "/tree", ""},
			{"DELETE", fp(fid, "/versions/"+bad), ""},
			{"POST", fp(fid, "/scans/"+bad+"/entries"), `{"entries":[{"path":"a","sha256":"` + shaOf(nil) + `","size":0,"mtime_ms":1}]}`},
			{"POST", fp(fid, "/scans/"+bad+"/finish"), `{"complete":true}`},
			{"DELETE", "/backup/api/devices/" + bad, ""},
			{"POST", "/backup/api/bin/" + bad + "/restore", ""},
			{"DELETE", "/backup/api/bin/" + bad, ""},
		} {
			requireError(t, a.do(route.method, route.target, strings.NewReader(route.body), nil),
				http.StatusBadRequest, "invalid id")
		}
	}
}

// ---- Request bodies ----

func TestRequestBodyRules(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	a.put(fid, "a.txt", "x")
	a.trashFile(fid, "a.txt")
	scan := a.startScan(fid)
	entry := `{"path":"b.txt","sha256":"` + shaOf([]byte("x")) + `","size":1,"mtime_ms":1}`
	const small, large = 4 << 10, 2 << 20
	routes := []struct {
		method, target, good string
		limit                int
	}{
		{"POST", "/backup/api/folders", `{"name":"n"}`, small},
		{"PATCH", fp(fid, ""), `{"name":"docs"}`, small},
		{"DELETE", fp(fid, ""), `{"confirm_name":"docs"}`, small},
		{"POST", fp(fid, "/scans/"+itoa(scan)+"/entries"), `{"entries":[` + entry + `]}`, large},
		{"POST", fp(fid, "/scans/"+itoa(scan)+"/finish"), `{"complete":false}`, small},
		{"DELETE", "/backup/api/account/data", `{"confirm":"DELETE ALL"}`, small},
		{"DELETE", "/backup/api/bin", `{"confirm":"EMPTY BIN"}`, small},
	}
	before := e.snapshot(a.uid)
	send := func(method, target, body string) *result {
		return a.do(method, target, strings.NewReader(body), map[string]string{"Content-Type": "application/json"})
	}
	for _, route := range routes {
		name := route.method + " " + route.target
		for kind, body := range map[string]string{
			"unknown field":  strings.TrimSuffix(route.good, "}") + `,"extra":1}`,
			"second value":   route.good + ` {}`,
			"trailing text":  route.good + `x`,
			"not JSON":       `nope`,
			"empty":          ``,
			"wrong top type": `[]`,
		} {
			r := send(route.method, route.target, body)
			require.Equal(t, http.StatusBadRequest, r.code, "%s, %s: %.200s", name, kind, r.body)
			require.JSONEq(t, `{"error":"invalid request body"}`, string(r.body), "%s, %s", name, kind)
		}
		// Padding keeps the JSON valid, so only the size is wrong.
		huge := strings.Replace(route.good, "{", "{"+strings.Repeat(" ", route.limit), 1)
		requireError(t, send(route.method, route.target, huge), http.StatusRequestEntityTooLarge, "request body too large")
	}
	require.Equal(t, before, e.snapshot(a.uid), "a refused body changes nothing")

	// Scan entries have the larger limit.
	padded := strings.Replace(`{"entries":[`+entry+`]}`, "{", "{"+strings.Repeat(" ", 1<<20), 1)
	requireStatus(t, send("POST", routes[3].target, padded), http.StatusOK)
}

// ---- Reads ----

type treeResp struct {
	Dir       string          `json:"dir"`
	Entries   []treeEntryJSON `json:"entries"`
	Truncated bool            `json:"truncated"`
}

func TestTree(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	require.Equal(t, "[]", rawField(t, a.get(fp(fid, "/tree")), "entries"))

	a.put(fid, "b.txt", "bee")
	a.put(fid, "a/x.txt", "ex")
	a.put(fid, "a/y/z.txt", "zed")

	r := a.get(fp(fid, "/tree"))
	root := decode[treeResp](t, r, http.StatusOK)
	require.Equal(t, "", root.Dir)
	require.False(t, root.Truncated)
	require.Len(t, root.Entries, 2)
	require.Equal(t, treeEntryJSON{Name: "a", Type: "dir"}, root.Entries[0])
	require.Equal(t, "b.txt", root.Entries[1].Name)
	require.Equal(t, "file", root.Entries[1].Type)
	require.NotNil(t, root.Entries[1].File)
	require.Equal(t, "b.txt", root.Entries[1].File.Path)
	require.Equal(t, shaOf([]byte("bee")), root.Entries[1].File.Current.SHA256)
	require.Equal(t, 1, strings.Count(string(r.body), `"file":`), "a directory entry has no file key")

	sub := decode[treeResp](t, a.get(fp(fid, "/tree", "dir", "a")), http.StatusOK)
	require.Equal(t, "a", sub.Dir)
	require.Len(t, sub.Entries, 2)
	require.Equal(t, "y", sub.Entries[0].Name)
	require.Equal(t, "a/x.txt", sub.Entries[1].File.Path)
	require.Equal(t, "[]", rawField(t, a.get(fp(fid, "/tree", "dir", "none")), "entries"))
}

type filesResp struct {
	Files     []fileJSON `json:"files"`
	NextAfter string     `json:"next_after"`
}

func filePaths(files []fileJSON) []string {
	out := []string{}
	for _, f := range files {
		out = append(out, f.Path)
	}
	return out
}

func TestFilesPaging(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	require.Equal(t, "[]", rawField(t, a.get(fp(fid, "/files")), "files"))
	for _, p := range []string{"c", "a", "e", "b", "d/f"} {
		a.put(fid, p, p)
	}
	page := func(kv ...string) filesResp {
		return decode[filesResp](t, a.get(fp(fid, "/files", kv...)), http.StatusOK)
	}
	var got []string
	after := ""
	for _, wantNext := range []string{"b", "d/f", ""} {
		p := page("limit", "2", "after", after)
		require.Equal(t, wantNext, p.NextAfter)
		got = append(got, filePaths(p.Files)...)
		after = p.NextAfter
	}
	require.Equal(t, []string{"a", "b", "c", "d/f", "e"}, got)

	exact := page("limit", "5")
	require.Equal(t, "e", exact.NextAfter, "a full page has a next_after")
	last := page("limit", "5", "after", "e")
	require.Empty(t, last.Files)
	require.Empty(t, last.NextAfter)

	require.Len(t, page().Files, 5)
	require.Len(t, page("limit", "1000").Files, 5)
	for _, bad := range []string{"0", "-1", "1001", "x", "1.5"} {
		requireStatus(t, a.get(fp(fid, "/files", "limit", bad)), http.StatusBadRequest)
	}
}

// seed records n versions of distinct files without blob files. The list routes need no content.
func seed(t *testing.T, e *env, uid, fid int64, n int) {
	t.Helper()
	for i := range n {
		_, err := e.st.RecordVersion(ctx, store.NewVersion{
			UserID: uid, FolderID: fid, Path: fmt.Sprintf("seed/%04d.txt", i),
			SHA256: shaOf([]byte("seed")), Size: 4, Now: int64(1000 + i),
		})
		require.NoError(t, err)
	}
}

func TestSearch(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	require.Equal(t, "[]", rawField(t, a.get(fp(fid, "/search", "q", "zzz")), "files"))
	a.put(fid, "x/Report.txt", "r")
	a.put(fid, "other.txt", "o")
	search := func(kv ...string) []fileJSON {
		return decode[filesResp](t, a.get(fp(fid, "/search", kv...)), http.StatusOK).Files
	}
	require.Equal(t, []string{"x/Report.txt"}, filePaths(search("q", "report")))

	seed(t, e, a.uid, fid, 205)
	require.Len(t, search("q", "seed/"), 50, "the default limit")
	require.Len(t, search("q", "seed/", "limit", "200"), 200)
	require.Len(t, search("q", "seed/", "limit", "3"), 3)
	require.Empty(t, search("q", strings.Repeat("é", 200)))

	for _, kv := range [][]string{
		nil, {"q", ""}, {"q", strings.Repeat("é", 201)},
		{"q", "a", "limit", "0"}, {"q", "a", "limit", "201"}, {"q", "a", "limit", "x"}, {"q", "a", "limit", "-1"},
	} {
		requireStatus(t, a.get(fp(fid, "/search", kv...)), http.StatusBadRequest)
	}
}

func TestFileDetails(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	v1 := a.put(fid, "a.txt", "one")
	v2 := a.put(fid, "a.txt", "three")
	require.Equal(t, 1, v1.Version)
	require.Equal(t, 2, v2.Version)

	got := a.file(fid, "a.txt")
	require.Equal(t, "a.txt", got.File.Path)
	require.Nil(t, got.File.MissingSince)
	require.Len(t, got.Versions, 2)
	require.Equal(t, got.File.Current, got.Versions[0], "newest first")
	require.Equal(t, v2.VersionID, got.Versions[0].ID)
	require.Equal(t, shaOf([]byte("three")), got.Versions[0].SHA256)
	require.Equal(t, int64(5), got.Versions[0].Size)
	require.Equal(t, "PC", got.Versions[0].DeviceName)
	require.Positive(t, got.Versions[0].CreatedAt)
	require.Equal(t, v1.VersionID, got.Versions[1].ID)
	requireError(t, a.get(fp(fid, "/file", "path", "no.txt")), http.StatusNotFound, notFound)
}

func TestHistoryPaging(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	require.Equal(t, "[]", rawField(t, a.get("/backup/api/history"), "items"))
	one, two := a.mkFolder("one"), a.mkFolder("two")
	v1 := a.put(one, "a.txt", "1").VersionID
	v2 := a.put(two, "b.txt", "22").VersionID
	v3 := a.put(one, "a.txt", "333").VersionID

	history := func(kv ...string) []historyJSON {
		return decode[historyResp](t, a.get(withQuery("/backup/api/history", kv...)), http.StatusOK).Items
	}
	ids := func(items []historyJSON) []int64 {
		out := []int64{}
		for _, i := range items {
			out = append(out, i.VersionID)
		}
		return out
	}
	all := history()
	require.Equal(t, []int64{v3, v2, v1}, ids(all))
	require.Equal(t, historyJSON{
		VersionID: v3, FolderID: one, FolderName: "one", Path: "a.txt", Version: 2, Size: 3,
		CreatedAt: all[0].CreatedAt, DeviceName: "PC",
	}, all[0])
	require.Positive(t, all[0].CreatedAt)
	first := history("limit", "2")
	require.Equal(t, []int64{v3, v2}, ids(first))
	require.Equal(t, []int64{v1}, ids(history("limit", "2", "before_id", itoa(first[1].VersionID))))
	require.Empty(t, history("before_id", itoa(v1)))
	require.Equal(t, []int64{v3, v1}, ids(history("folder_id", itoa(one))))
	require.Equal(t, []int64{v1}, ids(history("folder_id", itoa(one), "before_id", itoa(v3))))

	seed(t, e, a.uid, two, 205)
	require.Len(t, history(), 50, "the default limit")
	require.Len(t, history("limit", "200"), 200)
	for _, kv := range [][]string{
		{"limit", "0"}, {"limit", "201"}, {"limit", "x"}, {"folder_id", "0"}, {"folder_id", "-1"},
		{"folder_id", "x"}, {"before_id", "0"}, {"before_id", "x"},
	} {
		requireStatus(t, a.get(withQuery("/backup/api/history", kv...)), http.StatusBadRequest)
	}
}
