package api

import (
	"math"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/config"
)

func basePtr(s string) *string { return &s }

func scanEntryBase(path, content string, base *string) scanEntryJSON {
	e := scanEntry(path, content)
	e.BaseSHA256 = base
	return e
}

func TestFolderJSONConflictCheck(t *testing.T) {
	_, a, _ := setupFolder(t)

	createdResp := a.call("POST", apiBase+"/folders", map[string]string{"name": "second"})
	created := decode[folderJSON](t, createdResp, http.StatusCreated)
	require.True(t, created.ConflictCheck)
	require.Contains(t, string(createdResp.body), `"conflict_check":true`)

	listResp := a.get(apiBase + "/folders")
	list := decode[struct {
		Folders []folderJSON `json:"folders"`
	}](t, listResp, http.StatusOK).Folders
	require.Len(t, list, 2)
	for _, f := range list {
		require.True(t, f.ConflictCheck, f.Name)
	}
	require.Contains(t, string(listResp.body), `"conflict_check":true`)
}

func TestScanBaseCurrentAllowsUploadOrLink(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "upload.txt", "old")
	a.put(fid, "link.txt", "old")
	a.put(fid, "seed.bin", "shared new") // makes the blob present
	current := basePtr(shaOf([]byte("old")))
	scan := a.startScan(fid)

	res := a.entries(fid, scan,
		scanEntryBase("upload.txt", "brand new", current),
		scanEntryBase("link.txt", "shared new", current),
	)
	require.Len(t, res, 2)
	require.Equal(t, scanResultJSON{Path: "upload.txt", Status: "upload"}, res[0])
	require.Equal(t, scanResultJSON{Path: "link.txt", Status: "linked"}, res[1])
}

func TestScanStaleBaseIsConflict(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "one")
	stale := basePtr(shaOf([]byte("one")))
	a.put(fid, "a.txt", "two!") // the server current changes
	serverCurrent := a.file(fid, "a.txt").File.Current
	versionsBefore := len(a.file(fid, "a.txt").Versions)
	blobsBefore := e.count("SELECT COUNT(*) FROM blobs")
	scan := a.startScan(fid)

	res := a.entries(fid, scan, scanEntryBase("a.txt", "three", stale))
	require.Len(t, res, 1)
	require.Equal(t, "conflict", res[0].Status)
	require.Equal(t, "a.txt", res[0].Path)
	require.False(t, res[0].InBin)
	require.NotNil(t, res[0].Current)
	require.Equal(t, serverCurrent, *res[0].Current)
	require.Equal(t, int64(scan), e.lastSeen(fid, "a.txt"))

	require.Equal(t, versionsBefore, len(a.file(fid, "a.txt").Versions), "a conflict adds no version")
	require.Equal(t, blobsBefore, e.count("SELECT COUNT(*) FROM blobs"), "a conflict adds no blob row")
	require.Equal(t, 1, e.count("SELECT COUNT(*) FROM files WHERE folder_id=? AND path='a.txt'", fid))
	a.requireContent(fid, "a.txt", "two!")

	require.Zero(t, a.finish(fid, scan, true), "a conflicted file is seen, not missing")
	require.Nil(t, a.file(fid, "a.txt").File.MissingSince)
}

func TestScanBaseEmpty(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "live.txt", "old")
	serverCurrent := a.file(fid, "live.txt").File.Current
	scan := a.startScan(fid)

	res := a.entries(fid, scan,
		scanEntryBase("live.txt", "new", basePtr("")),
		scanEntryBase("fresh.txt", "new", basePtr("")),
	)
	require.Len(t, res, 2)
	require.Equal(t, "conflict", res[0].Status)
	require.NotNil(t, res[0].Current)
	require.Equal(t, serverCurrent, *res[0].Current)
	require.Equal(t, "upload", res[1].Status)
	require.Nil(t, res[1].Current)
}

func TestScanBaseWithNoLiveRow(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "binned-same.txt", "binned same")
	a.trashFile(fid, "binned-same.txt")
	a.put(fid, "binned-new.txt", "binned old")
	a.trashFile(fid, "binned-new.txt")
	stale := basePtr(shaOf([]byte("not current anywhere")))
	scan := a.startScan(fid)

	res := a.entries(fid, scan,
		scanEntryBase("binned-same.txt", "binned same", stale),
		scanEntryBase("binned-new.txt", "fresh content", stale),
		scanEntryBase("never-seen.txt", "another fresh", stale),
	)
	require.Len(t, res, 3)
	require.Equal(t, scanResultJSON{Path: "binned-same.txt", Status: "linked", InBin: true}, res[0])
	require.Equal(t, scanResultJSON{Path: "binned-new.txt", Status: "upload", InBin: true}, res[1])
	require.Equal(t, scanResultJSON{Path: "never-seen.txt", Status: "upload"}, res[2])
}

func TestScanEntrySHAEqualsCurrentWithStaleBase(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "one")
	a.put(fid, "a.txt", "same")
	stale := basePtr(shaOf([]byte("one")))
	scan := a.startScan(fid)

	res := a.entries(fid, scan, scanEntryBase("a.txt", "same", stale))
	require.Equal(t, []scanResultJSON{{Path: "a.txt", Status: "unchanged"}}, res)
}

func TestScanOldClientNoBaseCompat(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "link.txt", "old link")
	a.put(fid, "upload.txt", "old upload")
	a.put(fid, "seed.bin", "shared content")
	scan := a.startScan(fid)

	res := a.entries(fid, scan,
		scanEntry("link.txt", "shared content"), // no base_sha256
		scanEntry("upload.txt", "brand new upload"),
	)
	require.Len(t, res, 2)
	require.Equal(t, "linked", res[0].Status)
	require.Nil(t, res[0].Current)
	require.Equal(t, "upload", res[1].Status)
	require.Nil(t, res[1].Current)
}

func TestScanBaseValidation(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "seed.txt", "seed")
	scan := a.startScan(fid)
	const invalidDir = "invalid dir entry"
	const invalidBase = "invalid base_sha256"

	for name, base := range map[string]*string{
		"empty":  basePtr(""),
		"64-hex": basePtr(shaOf([]byte("seed"))),
	} {
		entry := scanEntryJSON{Path: "a-dir", Kind: "dir", BaseSHA256: base}
		r := a.sendEntries(fid, scan, entry)
		requireError(t, r, http.StatusBadRequest, invalidDir)
		require.Equal(t, 0, e.count("SELECT COUNT(*) FROM dirs"), name)
	}

	good := scanEntry("linked.txt", "seed")
	for name, base := range map[string]string{
		"letters":     "abc",
		"63 chars":    strings.Repeat("a", 63),
		"65 chars":    strings.Repeat("a", 65),
		"non-hex":     strings.Repeat("g", 64),
		"word absent": "absent",
	} {
		bad := scanEntry("bad.txt", "new")
		bad.BaseSHA256 = basePtr(base)
		r := a.sendEntries(fid, scan, good, bad)
		requireError(t, r, http.StatusBadRequest, invalidBase)
		require.Equal(t, 1, e.count("SELECT COUNT(*) FROM files"), "%s: nothing is applied", name)
	}

	upper := strings.ToUpper(shaOf([]byte("seed")))
	res := a.entries(fid, scan, scanEntryBase("seed.txt", "changed", basePtr(upper)))
	require.Len(t, res, 1)
	require.Equal(t, "upload", res[0].Status)
	require.Nil(t, res[0].Current)
}

func TestUploadBaseMatchesCurrent(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "old")
	r := a.upload(fid, "a.txt", []byte("new"), map[string]string{"X-Base-Sha256": shaOf([]byte("old"))})
	up := decode[uploadResp](t, r, http.StatusOK)
	require.Equal(t, uploadResp{VersionID: up.VersionID, Version: 2, Created: true}, up)
	a.requireContent(fid, "a.txt", "new")
	require.Len(t, a.file(fid, "a.txt").Versions, 2)
}

func TestUploadBaseAbsentConflictsWithLiveFile(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "server newer")
	before := e.snapshot(a.uid)
	versionsBefore := len(a.file(fid, "a.txt").Versions)

	r := a.upload(fid, "a.txt", []byte("client older"), map[string]string{"X-Base-Sha256": "absent"})
	requireError(t, r, http.StatusConflict, "version_conflict")
	require.Equal(t, before, e.snapshot(a.uid), "a conflict changes no data")
	require.Equal(t, versionsBefore, len(a.file(fid, "a.txt").Versions))
	require.False(t, e.hasBlob(a.uid, "client older"))
	require.Zero(t, e.count("SELECT COUNT(*) FROM versions WHERE sha256=?", shaOf([]byte("client older"))))
	require.Zero(t, e.count("SELECT COUNT(*) FROM blobs WHERE sha256=?", shaOf([]byte("client older"))))
	require.NotContains(t, string(r.body), shaOf([]byte("server newer")))
	e.requireTmpEmpty()
	a.requireContent(fid, "a.txt", "server newer")
}

func TestUploadBaseAbsentAllowsNewOrBinnedPath(t *testing.T) {
	_, a, fid := setupFolder(t)
	up := decode[uploadResp](t, a.upload(fid, "fresh.txt", []byte("fresh"), map[string]string{"X-Base-Sha256": "absent"}), http.StatusOK)
	require.True(t, up.Created)
	require.False(t, up.InBin)
	a.requireContent(fid, "fresh.txt", "fresh")

	a.put(fid, "binned.txt", "old binned")
	a.trashFile(fid, "binned.txt")
	up = decode[uploadResp](t, a.upload(fid, "binned.txt", []byte("readded"), map[string]string{"X-Base-Sha256": "absent"}), http.StatusOK)
	require.True(t, up.Created)
	require.True(t, up.InBin)
	a.requireContent(fid, "binned.txt", "readded")
}

func TestUploadStaleBase(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "v1")
	a.put(fid, "a.txt", "v2")
	stale := shaOf([]byte("v1"))

	// Stale base with different body content is refused.
	r := a.upload(fid, "a.txt", []byte("v3"), map[string]string{"X-Base-Sha256": stale})
	requireError(t, r, http.StatusConflict, "version_conflict")
	require.Len(t, a.file(fid, "a.txt").Versions, 2)
	a.requireContent(fid, "a.txt", "v2")

	// Stale base when the body already equals the current version is an idempotent retry.
	current := a.file(fid, "a.txt").File.Current
	r = a.upload(fid, "a.txt", []byte("v2"), map[string]string{"X-Base-Sha256": stale})
	up := decode[uploadResp](t, r, http.StatusOK)
	require.False(t, up.Created)
	require.Equal(t, current.ID, up.VersionID)
	require.Equal(t, current.Version, up.Version)
	require.Len(t, a.file(fid, "a.txt").Versions, 2)
	a.requireContent(fid, "a.txt", "v2")
}

func TestUploadBaseHeaderValidation(t *testing.T) {
	e, a, fid := setupFolder(t)
	a.put(fid, "a.txt", "old")
	before := e.snapshot(a.uid)

	for name, value := range map[string]string{
		"xyz":        "xyz",
		"abc":        "abc",
		"63 chars":   strings.Repeat("a", 63),
		"65 chars":   strings.Repeat("a", 65),
		"non-hex":    strings.Repeat("g", 64),
		"upper word": "ABSENT",
	} {
		r := a.upload(fid, "a.txt", []byte("new"), map[string]string{"X-Base-Sha256": value})
		requireError(t, r, http.StatusBadRequest, "invalid X-Base-Sha256")
		require.Equal(t, before, e.snapshot(a.uid), "%s: changes nothing", name)
		e.requireTmpEmpty()
	}

	// Uppercase hex is accepted.
	upper := strings.ToUpper(shaOf([]byte("old")))
	r := a.upload(fid, "a.txt", []byte("new upper"), map[string]string{"X-Base-Sha256": upper})
	up := decode[uploadResp](t, r, http.StatusOK)
	require.True(t, up.Created)
	a.requireContent(fid, "a.txt", "new upper")

	// The header is parsed before the free-space check.
	_, fullA, fullFID := setupFolder(t, func(c *config.Config) { c.MinFreeBytes = math.MaxInt64 })
	r = fullA.upload(fullFID, "a.txt", []byte("new"), map[string]string{"X-Base-Sha256": "xyz"})
	requireError(t, r, http.StatusBadRequest, "invalid X-Base-Sha256")
}

func TestUploadWithoutOrEmptyBaseHeaderStillOverwrites(t *testing.T) {
	_, a, fid := setupFolder(t)
	a.put(fid, "absent.txt", "old")
	up := decode[uploadResp](t, a.upload(fid, "absent.txt", []byte("new1"), nil), http.StatusOK)
	require.True(t, up.Created)
	a.requireContent(fid, "absent.txt", "new1")

	a.put(fid, "empty.txt", "old")
	up = decode[uploadResp](t, a.upload(fid, "empty.txt", []byte("new2"), map[string]string{"X-Base-Sha256": ""}), http.StatusOK)
	require.True(t, up.Created)
	a.requireContent(fid, "empty.txt", "new2")
}

func TestConflictCheckDoesNotBypassSessionGate(t *testing.T) {
	t.Run("upload", func(t *testing.T) {
		e, a, fid := setupFolder(t)
		a.put(fid, "a.txt", "old")
		// Positive control: with a live session the same request shape succeeds.
		up := decode[uploadResp](t, a.upload(fid, "a.txt", []byte("allowed"), map[string]string{"X-Base-Sha256": shaOf([]byte("old"))}), http.StatusOK)
		require.True(t, up.Created)
		before := e.snapshot(a.uid)
		hook := hookGate(e, func() error { return deleteSession(a) })

		r := a.upload(fid, "a.txt", []byte("new"), map[string]string{"X-Base-Sha256": shaOf([]byte("allowed"))})
		requireError(t, r, http.StatusUnauthorized, authRequired)
		hook.requireOnce(t)
		require.Equal(t, before, e.snapshot(a.uid), "nothing changes")
		require.False(t, e.hasBlob(a.uid, "new"))
		e.requireTmpEmpty()
	})

	t.Run("scan entries", func(t *testing.T) {
		e, a, fid := setupFolder(t)
		a.put(fid, "a.txt", "old")
		scan := a.startScan(fid)
		// Positive control: with a live session the same request shape is accepted.
		res := a.entries(fid, scan, scanEntryBase("a.txt", "old", basePtr(shaOf([]byte("old")))))
		require.Equal(t, []scanResultJSON{{Path: "a.txt", Status: "unchanged"}}, res)
		before := e.snapshot(a.uid)
		hook := hookGate(e, func() error { return deleteSession(a) })

		r := a.sendEntries(fid, scan, scanEntryBase("a.txt", "new", basePtr(shaOf([]byte("old")))))
		requireError(t, r, http.StatusUnauthorized, authRequired)
		hook.requireOnce(t)
		require.Equal(t, before, e.snapshot(a.uid), "nothing changes")
		require.False(t, e.hasBlob(a.uid, "new"))
	})
}

func TestConflictCheckOnAnotherUsersFolderIs404(t *testing.T) {
	u := newTwoUsers(t)
	// Positive control: the owner can use the header on the same folder.
	up := decode[uploadResp](t, u.a.upload(u.aFolder, sharedAt, []byte("alice v3"), map[string]string{"X-Base-Sha256": shaOf([]byte(aNew))}), http.StatusOK)
	require.True(t, up.Created)
	before := u.e.snapshot(u.a.uid)

	// aOld is stale in Alice's folder, so a missing ownership check could answer 409 instead of 404.
	r := u.b.upload(u.aFolder, sharedAt, []byte("bob overwrite"), map[string]string{"X-Base-Sha256": shaOf([]byte(aOld))})
	requireError(t, r, http.StatusNotFound, notFound)
	require.NotContains(t, string(r.body), "alice")
	require.Equal(t, before, u.e.snapshot(u.a.uid))
	require.False(t, u.e.hasBlob(u.b.uid, "bob overwrite"))
	u.e.requireTmpEmpty()
}

func TestConflictCheckUsesCallersOwnFolderAndPath(t *testing.T) {
	e := newEnv(t)
	alice := e.bearer("alice", 7)
	bob := e.bearer("bob", 8)
	aFolder := alice.mkFolder("alice-docs")
	bFolder := bob.mkFolder("bob-docs")
	const path = "docs/report.txt"
	alice.put(aFolder, path, "shared v1")
	bob.put(bFolder, path, "shared v1")
	alice.put(aFolder, path, "alice v2")

	// Bob's base matches Bob's own current at the path, though Alice has a newer one.
	up := decode[uploadResp](t, bob.upload(bFolder, path, []byte("bob v2"), map[string]string{"X-Base-Sha256": shaOf([]byte("shared v1"))}), http.StatusOK)
	require.True(t, up.Created)
	bob.requireContent(bFolder, path, "bob v2")

	// Alice's current sha is stale for Bob's same relative path.
	r := bob.upload(bFolder, path, []byte("bob v3"), map[string]string{"X-Base-Sha256": shaOf([]byte("alice v2"))})
	requireError(t, r, http.StatusConflict, "version_conflict")
	bob.requireContent(bFolder, path, "bob v2")

	// A base from another path is not used for this path, which has no live row.
	up = decode[uploadResp](t, bob.upload(bFolder, "other.txt", []byte("other"), map[string]string{"X-Base-Sha256": shaOf([]byte("shared v1"))}), http.StatusOK)
	require.True(t, up.Created)
	bob.requireContent(bFolder, "other.txt", "other")
	alice.requireContent(aFolder, path, "alice v2")
}

func TestScanConflictCheckUsesCallersOwnFolderAndPath(t *testing.T) {
	e := newEnv(t)
	alice := e.bearer("alice", 7)
	bob := e.bearer("bob", 8)
	aFolder := alice.mkFolder("alice-docs")
	bFolder := bob.mkFolder("bob-docs")
	const path = "same.txt"
	alice.put(aFolder, path, "alice v1")
	alice.put(aFolder, path, "alice v2")
	alice.put(aFolder, "only-alice.txt", "alice only")
	bob.put(bFolder, path, "bob v1")
	scan := bob.startScan(bFolder)

	res := bob.entries(bFolder, scan,
		scanEntryBase(path, "bob next", basePtr(shaOf([]byte("alice v2")))),
		scanEntryBase("only-alice.txt", "bob new", basePtr(shaOf([]byte("alice only")))),
	)
	require.Len(t, res, 2)
	require.Equal(t, "conflict", res[0].Status)
	require.NotNil(t, res[0].Current)
	require.Equal(t, shaOf([]byte("bob v1")), res[0].Current.SHA256)
	require.Equal(t, "upload", res[1].Status)
	require.Nil(t, res[1].Current)
}

func TestScanConflictExposesOwnCurrentVersion(t *testing.T) {
	e := newEnv(t)
	alice := e.bearer("alice", 7)
	bob := e.bearer("bob", 8)
	aFolder := alice.mkFolder("alice-docs")
	bFolder := bob.mkFolder("bob-docs")
	const path = "same.txt"
	alice.put(aFolder, path, "alice v1")
	aliceV2 := alice.put(aFolder, path, "alice v2")
	bob.put(bFolder, path, "bob v1")
	bob.put(bFolder, path, "bob v2")
	aliceCurrent := alice.file(aFolder, path).File.Current
	bobCurrent := bob.file(bFolder, path).File.Current
	require.NotEqual(t, aliceCurrent.SHA256, bobCurrent.SHA256)
	scan := alice.startScan(aFolder)

	res := alice.entries(aFolder, scan, scanEntryBase(path, "alice next", basePtr(shaOf([]byte("alice v1")))))
	require.Len(t, res, 1)
	require.Equal(t, "conflict", res[0].Status)
	require.NotNil(t, res[0].Current)
	require.Equal(t, aliceCurrent, *res[0].Current)
	require.Equal(t, aliceV2.VersionID, res[0].Current.ID)
	require.Equal(t, aliceV2.Version, res[0].Current.Version)
	require.NotEqual(t, bobCurrent, *res[0].Current)
	require.NotEqual(t, shaOf([]byte("alice v1")), res[0].Current.SHA256)
	bob.requireContent(bFolder, path, "bob v2")
}
