package api

// A user can never read or change the folders, scans, versions or bin entries of another user.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const (
	aOld     = "alice private data, version one"
	aNew     = "alice private data, version two"
	aBinned  = "alice binned data"
	sharedAt = "docs/report.txt" // both users have a file here
)

type twoUsers struct {
	e          *env
	a, b       *actor
	aFolder    int64
	aName      string
	aV1, aV2   int64
	aScan      int64
	aTrash     int64
	bFolder    int64
	bVersionID int64
}

func newTwoUsers(t *testing.T) *twoUsers {
	t.Helper()
	e := newEnv(t)
	u := &twoUsers{e: e, a: e.bearer("alice", 7), b: e.bearer("bob", 8), aName: "alice folder"}
	u.aFolder = u.a.mkFolder(u.aName)
	u.aV1 = u.a.put(u.aFolder, sharedAt, aOld).VersionID
	u.aV2 = u.a.put(u.aFolder, sharedAt, aNew).VersionID
	u.a.put(u.aFolder, "gone.txt", aBinned)
	u.aTrash = u.a.trashFile(u.aFolder, "gone.txt")
	u.aScan = u.a.startScan(u.aFolder)
	u.bFolder = u.b.mkFolder("bob folder")
	u.bVersionID = u.b.put(u.bFolder, sharedAt, "bob data").VersionID
	return u
}

// dump returns the rows of a query as one text line per row.
func (e *env) dump(query string, args ...any) []string {
	e.t.Helper()
	rows, err := e.db.Query(query, args...)
	require.NoError(e.t, err, query)
	defer rows.Close()
	cols, err := rows.Columns()
	require.NoError(e.t, err)
	out := []string{}
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		require.NoError(e.t, rows.Scan(ptrs...))
		out = append(out, fmt.Sprint(vals...))
	}
	require.NoError(e.t, rows.Err())
	return out
}

// snapshot holds every stored row and blob file of one user.
func (e *env) snapshot(uid int64) map[string][]string {
	e.t.Helper()
	const mine = "(SELECT id FROM folders WHERE user_id=?)"
	return map[string][]string{
		"folders":           e.dump("SELECT * FROM folders WHERE user_id=? ORDER BY id", uid),
		"files":             e.dump("SELECT * FROM files WHERE folder_id IN "+mine+" ORDER BY id", uid),
		"versions":          e.dump("SELECT * FROM versions WHERE user_id=? ORDER BY id", uid),
		"scans":             e.dump("SELECT * FROM scans WHERE folder_id IN "+mine+" ORDER BY id", uid),
		"source_exclusions": e.dump("SELECT * FROM source_exclusions WHERE folder_id IN "+mine+" ORDER BY id", uid),
		"trash":             e.dump("SELECT * FROM trash WHERE user_id=? ORDER BY id", uid),
		"blobs":             e.dump("SELECT * FROM blobs WHERE user_id=? ORDER BY sha256", uid),
		"disk":              e.blobFiles(uid),
	}
}

func (u *twoUsers) requireScanStillOpen() {
	u.e.t.Helper()
	require.Equal(u.e.t, 1, u.e.count("SELECT COUNT(*) FROM scans WHERE id=? AND finished_at IS NULL", u.aScan))
}

type attack struct {
	method, target, body string
	hdr                  map[string]string
}

// folderAttacks gives, for each folder route, requests with otherwise valid input on A's folder.
func (u *twoUsers) folderAttacks() map[string][]attack {
	f, v, s := u.aFolder, itoa(u.aV1), itoa(u.aScan)
	content := []byte("bob writes into another folder")
	entries, err := json.Marshal(map[string]any{"entries": []scanEntryJSON{scanEntry(sharedAt, aNew)}})
	require.NoError(u.e.t, err)
	const base = "/backup/api/folders/{id}"
	one := func(method, target, body string) []attack {
		return []attack{{method: method, target: target, body: body}}
	}
	return map[string][]attack{
		"PATCH " + base:                  one("PATCH", fp(f, ""), `{"name":"taken"}`),
		"DELETE " + base:                 one("DELETE", fp(f, ""), `{"confirm_name":"`+u.aName+`"}`),
		"GET " + base + "/tree":          {{method: "GET", target: fp(f, "/tree")}, {method: "GET", target: fp(f, "/tree", "dir", "docs")}},
		"GET " + base + "/files":         one("GET", fp(f, "/files"), ""),
		"GET " + base + "/dirs":          one("GET", fp(f, "/dirs"), ""),
		"GET " + base + "/exclusions":    one("GET", fp(f, "/exclusions"), ""),
		"PUT " + base + "/exclusions":    one("PUT", fp(f, "/exclusions"), `{"patterns":["x"]}`),
		"DELETE " + base + "/exclusions": one("DELETE", fp(f, "/exclusions"), ""),
		"GET " + base + "/search":        one("GET", fp(f, "/search", "q", "report"), ""),
		"GET " + base + "/file":          one("GET", fp(f, "/file", "path", sharedAt), ""),
		"DELETE " + base + "/file":       one("DELETE", fp(f, "/file", "path", sharedAt), ""),
		"GET " + base + "/file/content": {
			{method: "GET", target: fp(f, "/file/content", "path", sharedAt)},
			{method: "GET", target: fp(f, "/file/content", "path", sharedAt, "version_id", v)},
		},
		"HEAD " + base + "/file/content": {
			{method: "HEAD", target: fp(f, "/file/content", "path", sharedAt)},
			{method: "HEAD", target: fp(f, "/file/content", "path", sharedAt, "version_id", v)},
		},
		"GET " + base + "/file/preview": {
			{method: "GET", target: fp(f, "/file/preview", "path", sharedAt)},
			{method: "GET", target: fp(f, "/file/preview", "path", sharedAt, "version_id", v)},
		},
		"PUT " + base + "/file/content": {
			{method: "PUT", target: fp(f, "/file/content", "path", sharedAt), body: string(content), hdr: uploadHeaders(content)},
			{method: "PUT", target: fp(f, "/file/content", "path", "new.txt", "scan_id", s), body: string(content), hdr: uploadHeaders(content)},
		},
		"DELETE " + base + "/versions/{versionID}": one("DELETE", fp(f, "/versions/"+v), ""),
		"POST " + base + "/scans":                  one("POST", fp(f, "/scans"), ""),
		"POST " + base + "/scans/{scanID}/entries": one("POST", fp(f, "/scans/"+s+"/entries"), string(entries)),
		"POST " + base + "/scans/{scanID}/finish":  one("POST", fp(f, "/scans/"+s+"/finish"), `{"complete":true}`),
	}
}

func (u *twoUsers) requireAllFolderRoutes404() {
	t := u.e.t
	t.Helper()
	attacks := u.folderAttacks()
	var routes []string
	for _, route := range walkRoutes(t, u.e) {
		if _, pattern, _ := strings.Cut(route, " "); strings.HasPrefix(pattern, "/backup/api/folders/{id}") {
			routes = append(routes, route)
		}
	}
	require.NotEmpty(t, routes)
	slices.Sort(routes)
	before := u.e.snapshot(u.a.uid)
	for _, route := range routes {
		require.NotEmpty(t, attacks[route], "no request case for the folder route %s", route)
		for _, c := range attacks[route] {
			var body io.Reader
			if c.body != "" {
				body = bytes.NewReader([]byte(c.body))
			}
			r := u.b.do(c.method, c.target, body, c.hdr)
			require.Equal(t, http.StatusNotFound, r.code, "%s %s: %.300s", c.method, c.target, r.body)
			if c.method != http.MethodHead {
				require.JSONEq(t, `{"error":"not found"}`, string(r.body), "%s %s", c.method, c.target)
			}
			require.NotContains(t, string(r.body), "alice")
			require.Empty(t, r.header.Get("X-Checksum-SHA256"))
		}
	}
	require.Equal(t, before, u.e.snapshot(u.a.uid))
	u.requireScanStillOpen()
	u.e.requireTmpEmpty()
}

func TestOtherUsersFolderIs404(t *testing.T) {
	u := newTwoUsers(t)
	u.requireAllFolderRoutes404()
}

func TestOtherUsersBinnedFolderIs404Not410(t *testing.T) {
	u := newTwoUsers(t)
	u.a.trashFolder(u.aFolder, u.aName)
	// The owner learns that the folder is in the bin.
	requireError(t, u.a.get(fp(u.aFolder, "/tree")), http.StatusGone, inBin)
	u.requireAllFolderRoutes404()
}

func TestOtherUsersVersionIDOnOwnFolder(t *testing.T) {
	u := newTwoUsers(t)
	before := u.e.snapshot(u.a.uid)
	for _, id := range []int64{u.aV1, u.aV2} {
		got := u.b.content(u.bFolder, sharedAt, id)
		requireError(t, got, http.StatusNotFound, notFound)
		require.NotContains(t, string(got.body), "alice")

		head := u.b.do("HEAD", fp(u.bFolder, "/file/content", "path", sharedAt, "version_id", itoa(id)), nil, nil)
		requireStatus(t, head, http.StatusNotFound)
		require.Empty(t, head.header.Get("X-Checksum-SHA256"))

		requireError(t, u.b.sendTrashVersion(u.bFolder, id), http.StatusNotFound, notFound)
	}
	require.Equal(t, before, u.e.snapshot(u.a.uid))
	require.Len(t, u.a.file(u.aFolder, sharedAt).Versions, 2)
}

func TestOtherUsersScanIDOnOwnFolder(t *testing.T) {
	u := newTwoUsers(t)
	before := u.e.snapshot(u.a.uid)
	requireError(t, u.b.sendEntries(u.bFolder, u.aScan, scanEntry(sharedAt, "bob data")), http.StatusConflict, "scan is closed")
	requireError(t, u.b.sendFinish(u.bFolder, u.aScan, true), http.StatusConflict, "scan is closed")
	u.requireScanStillOpen()

	up := decode[uploadResp](t, u.b.upload(u.bFolder, "mine.txt", []byte("bob again"), nil, "scan_id", itoa(u.aScan)), http.StatusOK)
	require.True(t, up.Created)
	require.Equal(t, 1, u.e.count("SELECT COUNT(*) FROM files WHERE folder_id=? AND path='mine.txt' AND last_seen_scan_id IS NULL", u.bFolder))
	require.Zero(t, u.e.count("SELECT COUNT(*) FROM files WHERE folder_id=? AND last_seen_scan_id=?", u.bFolder, u.aScan))
	require.Equal(t, before, u.e.snapshot(u.a.uid))
}

func TestOtherUsersRestoreSourceIsNotStored(t *testing.T) {
	u := newTwoUsers(t)
	from := map[string]string{"X-Restored-From-Version-Id": itoa(u.aV1)}
	up := decode[uploadResp](t, u.b.upload(u.bFolder, sharedAt, []byte("bob restore"), from), http.StatusOK)
	require.True(t, up.Created)
	require.Equal(t, 1, u.e.count("SELECT COUNT(*) FROM versions WHERE id=? AND restored_from_version_id IS NULL", up.VersionID))

	// The same for a version that a scan entry links.
	scan := u.b.startScan(u.bFolder)
	linked := scanEntry("copy.txt", "bob data")
	linked.RestoredFromVersionID = &u.aV1
	require.Equal(t, "linked", u.b.entries(u.bFolder, scan, linked)[0].Status)
	require.Nil(t, u.b.file(u.bFolder, "copy.txt").File.Current.RestoredFromVersionID)
}

func TestOtherUsersContentIsNeverLinked(t *testing.T) {
	u := newTwoUsers(t)
	before := u.e.snapshot(u.a.uid)
	scan := u.b.startScan(u.bFolder)
	res := u.b.entries(u.bFolder, scan, scanEntry("copy.txt", aNew), scanEntry("copy2.txt", aBinned))
	require.Len(t, res, 2)
	for _, r := range res {
		require.Equal(t, "upload", r.Status, r.Path)
		require.False(t, r.InBin, r.Path)
	}
	require.Zero(t, u.e.count("SELECT COUNT(*) FROM files WHERE folder_id=? AND path LIKE 'copy%'", u.bFolder))
	require.Equal(t, before, u.e.snapshot(u.a.uid))
}

type historyResp struct {
	Items []historyJSON `json:"items"`
}

func TestHistoryShowsOwnRowsOnly(t *testing.T) {
	u := newTwoUsers(t)
	r := u.b.get("/backup/api/history?folder_id=" + itoa(u.aFolder))
	require.Equal(t, "[]", rawField(t, r, "items"))

	items := decode[historyResp](t, u.b.get("/backup/api/history"), http.StatusOK).Items
	require.Len(t, items, 1)
	require.Equal(t, u.bVersionID, items[0].VersionID)
	require.Equal(t, u.bFolder, items[0].FolderID)
}

func TestFolderListShowsOwnFoldersOnly(t *testing.T) {
	u := newTwoUsers(t)
	list := u.b.folders()
	require.Len(t, list, 1)
	require.Equal(t, u.bFolder, list[0].ID)
}

func TestOtherUsersBinIsOutOfReach(t *testing.T) {
	u := newTwoUsers(t)
	before := u.e.snapshot(u.a.uid)

	require.Empty(t, u.b.bin().Items)
	requireError(t, u.b.sendRestore(u.aTrash), http.StatusNotFound, notFound)
	requireError(t, u.b.sendPurge(u.aTrash), http.StatusNotFound, notFound)
	requireStatus(t, u.b.sendEmptyBin(), http.StatusNoContent)
	require.Equal(t, before, u.e.snapshot(u.a.uid))

	u.b.trashed(u.b.sendDeleteAccountData(), "all")
	requireStatus(t, u.b.sendEmptyBin(), http.StatusNoContent)
	require.Equal(t, before, u.e.snapshot(u.a.uid))
	u.requireScanStillOpen()
	u.a.requireContent(u.aFolder, sharedAt, aNew)
}

func TestIDsOfAnotherOwnFolderAreRefused(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	one, two := a.mkFolder("one"), a.mkFolder("two")
	a.put(one, "x.txt", "one")
	a.put(two, "x.txt", "two old")
	v2 := a.put(two, "x.txt", "two new").VersionID
	scan2 := a.startScan(two)

	requireError(t, a.content(one, "x.txt", v2), http.StatusNotFound, notFound)
	requireStatus(t, a.do("HEAD", fp(one, "/file/content", "path", "x.txt", "version_id", itoa(v2)), nil, nil), http.StatusNotFound)
	requireError(t, a.sendTrashVersion(one, v2), http.StatusNotFound, notFound)
	require.Len(t, a.file(two, "x.txt").Versions, 2)

	requireError(t, a.sendEntries(one, scan2, scanEntry("x.txt", "one")), http.StatusConflict, "scan is closed")
	requireError(t, a.sendFinish(one, scan2, true), http.StatusConflict, "scan is closed")
	require.Equal(t, 1, e.count("SELECT COUNT(*) FROM scans WHERE id=? AND finished_at IS NULL", scan2))

	requireStatus(t, a.upload(one, "y.txt", []byte("why"), nil, "scan_id", itoa(scan2)), http.StatusOK)
	require.Zero(t, e.count("SELECT COUNT(*) FROM files WHERE folder_id=? AND last_seen_scan_id IS NOT NULL", one))
}

func TestUnknownAndPurgedFoldersAre404(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	requireError(t, a.get(fp(4242, "/tree")), http.StatusNotFound, notFound)
	fid := a.mkFolder("docs")
	id := a.trashFolder(fid, "docs")
	requireError(t, a.get(fp(fid, "/tree")), http.StatusGone, inBin)
	requireStatus(t, a.sendPurge(id), http.StatusNoContent)
	requireError(t, a.get(fp(fid, "/tree")), http.StatusNotFound, notFound)
}
