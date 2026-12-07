package api

// Empty directories: the /dirs read route, tree labels, and dir scan entries.

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"
)

func dirEntryJSON(path string) scanEntryJSON { return scanEntryJSON{Path: path, Kind: "dir"} }

type dirsResp struct {
	Dirs      []dirJSON `json:"dirs"`
	NextAfter string    `json:"next_after"`
}

func (a *actor) dirs(fid int64, kv ...string) dirsResp {
	a.e.t.Helper()
	return decode[dirsResp](a.e.t, a.get(fp(fid, "/dirs", kv...)), http.StatusOK)
}

func dirInfoPaths(dirs []dirJSON) []string {
	out := []string{}
	for _, d := range dirs {
		out = append(out, d.Path)
	}
	return out
}

func TestDirsPaging(t *testing.T) {
	_, a, fid := setupFolder(t)
	require.Equal(t, "[]", rawField(t, a.get(fp(fid, "/dirs")), "dirs"))

	scan := a.startScan(fid)
	a.entries(fid, scan, dirEntryJSON("a"), dirEntryJSON("b/c"), dirEntryJSON("b/d"), dirEntryJSON("e"))
	a.finish(fid, scan, true)

	var got []string
	after := ""
	for _, wantNext := range []string{"b/c", "e", ""} {
		p := a.dirs(fid, "limit", "2", "after", after)
		require.Equal(t, wantNext, p.NextAfter)
		got = append(got, dirInfoPaths(p.Dirs)...)
		after = p.NextAfter
	}
	require.Equal(t, []string{"a", "b/c", "b/d", "e"}, got)

	exact := a.dirs(fid, "limit", "4")
	require.Equal(t, "e", exact.NextAfter, "a full page has a next_after")
	last := a.dirs(fid, "limit", "4", "after", "e")
	require.Empty(t, last.Dirs)
	require.Empty(t, last.NextAfter)

	require.Len(t, a.dirs(fid).Dirs, 4)
	require.Len(t, a.dirs(fid, "limit", "1000").Dirs, 4)
	for _, bad := range []string{"0", "-1", "1001", "x", "1.5"} {
		requireStatus(t, a.get(fp(fid, "/dirs", "limit", bad)), http.StatusBadRequest)
	}
}

func TestDirsMissingSinceAndCount(t *testing.T) {
	_, a, fid := setupFolder(t)
	scan := a.startScan(fid)
	a.entries(fid, scan, dirEntryJSON("a"), dirEntryJSON("b"), dirEntryJSON("e"))
	a.finish(fid, scan, true)
	for _, d := range a.dirs(fid).Dirs {
		require.Nil(t, d.MissingSince, d.Path)
	}

	next := a.startScan(fid)
	a.entries(fid, next, dirEntryJSON("e"))
	require.Equal(t, int64(2), a.finish(fid, next, true))

	dirs := a.dirs(fid).Dirs
	require.Equal(t, []string{"a", "b", "e"}, dirInfoPaths(dirs))
	require.NotNil(t, dirs[0].MissingSince)
	require.NotNil(t, dirs[1].MissingSince)
	require.Equal(t, *dirs[0].MissingSince, *dirs[1].MissingSince)
	require.Nil(t, dirs[2].MissingSince, "e was seen")
	require.Equal(t, int64(2), a.folders()[0].MissingCount, "the folder count adds dirs to files")

	// A missing dir keeps the "missing_since" key, so the web can read it as a time.
	require.Contains(t, string(a.get(fp(fid, "/dirs")).body), `"missing_since":`)
}

func TestTreeDirMissingSince(t *testing.T) {
	_, a, fid := setupFolder(t)
	scan := a.startScan(fid)
	a.entries(fid, scan, dirEntryJSON("d"))
	a.finish(fid, scan, true)

	body := a.get(fp(fid, "/tree"))
	tree := decode[treeResp](t, body, http.StatusOK)
	require.Len(t, tree.Entries, 1)
	require.Equal(t, treeEntryJSON{Name: "d", Type: "dir"}, tree.Entries[0])
	require.NotContains(t, string(body.body), `"missing_since"`, "a seen dir carries no label key")

	next := a.startScan(fid)
	a.entries(fid, next, dirEntryJSON("keep"))
	require.Equal(t, int64(1), a.finish(fid, next, true))

	tree = decode[treeResp](t, a.get(fp(fid, "/tree")), http.StatusOK)
	require.Equal(t, []string{"d", "keep"}, []string{tree.Entries[0].Name, tree.Entries[1].Name})
	require.NotNil(t, tree.Entries[0].MissingSince)
	require.Equal(t, "dir", tree.Entries[0].Type)
	require.Nil(t, tree.Entries[0].File)
	require.Nil(t, tree.Entries[1].MissingSince)
}

func TestScanDirEntries(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "one")
	scan := a.startScan(fid)

	res := a.entries(fid, scan, dirEntryJSON("empty"), dirEntryJSON("x"))
	require.Equal(t, []scanResultJSON{
		{Path: "empty", Status: "created"},
		{Path: "x", Status: "created"},
	}, res)
	require.Equal(t, 1, e.count("SELECT saw_dirs FROM scans WHERE id=?", scan),
		"a batch with a dir entry sets saw_dirs")
	require.Equal(t, []scanResultJSON{
		{Path: "empty", Status: "unchanged"},
	}, a.entries(fid, scan, dirEntryJSON("empty")))

	// A dir batch stores no file, and the tree lists the empty dir.
	require.Equal(t, 2, e.count("SELECT COUNT(*) FROM dirs"))
	require.Equal(t, 1, e.count("SELECT COUNT(*) FROM files"))
	tree := decode[treeResp](t, a.get(fp(fid, "/tree")), http.StatusOK)
	require.Equal(t, []string{"empty", "x", "a.txt"},
		[]string{tree.Entries[0].Name, tree.Entries[1].Name, tree.Entries[2].Name})
	require.Equal(t, "dir", tree.Entries[0].Type)
	require.Equal(t, "dir", tree.Entries[1].Type)

	// kind:"file" names a file entry, exactly like no kind.
	file := scanEntryJSON{Path: "a.txt", Kind: "file", SHA256: shaOf([]byte("one")), Size: 3, MtimeMs: 42}
	require.Equal(t, []scanResultJSON{{Path: "a.txt", Status: "unchanged"}}, a.entries(fid, scan, file))

	// An old client sends no kind at all, and is still accepted unchanged.
	require.Equal(t, []scanResultJSON{{Path: "a.txt", Status: "unchanged"}},
		a.entries(fid, scan, scanEntry("a.txt", "one")))
}

func TestScanDirEntryWithFileFieldsIsRefused(t *testing.T) {
	e, a, fid := setupFolder(t)
	seed := a.put(fid, "seed.txt", "seed")
	scan := a.startScan(fid)
	sha := shaOf([]byte("x"))

	cases := map[string]scanEntryJSON{
		"sha":      {Path: "d", Kind: "dir", SHA256: sha},
		"size":     {Path: "d", Kind: "dir", Size: 5},
		"mtime":    {Path: "d", Kind: "dir", MtimeMs: 5},
		"restored": {Path: "d", Kind: "dir", RestoredFromVersionID: &seed.VersionID},
	}
	for name, entry := range cases {
		t.Run(name, func(t *testing.T) {
			requireError(t, a.sendEntries(fid, scan, entry), http.StatusBadRequest, "invalid dir entry")
		})
	}
	require.Zero(t, e.count("SELECT COUNT(*) FROM dirs"))
	require.Equal(t, 1, e.count("SELECT COUNT(*) FROM files"), "no entry was applied")

	for _, kind := range []string{"folder", "DIR", "file "} {
		t.Run("kind "+kind, func(t *testing.T) {
			entry := scanEntryJSON{Path: "d", Kind: kind, SHA256: sha, Size: 1, MtimeMs: 1}
			requireError(t, a.sendEntries(fid, scan, entry), http.StatusBadRequest, "invalid kind")
		})
	}
	require.Equal(t, 1, e.count("SELECT COUNT(*) FROM scans WHERE id=? AND finished_at IS NULL", scan),
		"the scan is still open")

	// The same scan accepts a clean dir entry and a clean file entry together.
	res := a.entries(fid, scan, dirEntryJSON("d"), scanEntry("seed.txt", "seed"))
	require.Equal(t, []scanResultJSON{
		{Path: "d", Status: "created"},
		{Path: "seed.txt", Status: "unchanged"},
	}, res)
	require.Equal(t, 1, e.count("SELECT COUNT(*) FROM dirs"))
}
