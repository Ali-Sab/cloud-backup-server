package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func exURL(fid int64) string { return fp(fid, "/exclusions") }

// sendExclusions sends a raw body, so a test can write an exact JSON shape.
func (a *actor) sendExclusions(fid int64, body string) *result {
	a.e.t.Helper()
	return a.do("PUT", exURL(fid), strings.NewReader(body), map[string]string{"Content-Type": "application/json"})
}

func (a *actor) putExclusions(fid int64, patterns []string) *result {
	a.e.t.Helper()
	return a.call("PUT", exURL(fid), exclusionsJSON{Patterns: patterns})
}

func (a *actor) exclusions(fid int64) []string {
	a.e.t.Helper()
	return decode[exclusionsJSON](a.e.t, a.get(exURL(fid)), http.StatusOK).Patterns
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return string(b)
}

func TestExclusionsEmptyGet(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")

	r := a.get(exURL(fid))
	requireStatus(t, r, http.StatusOK)
	require.JSONEq(t, `{"patterns":[]}`, string(r.body))
	require.Equal(t, "[]", rawField(t, r, "patterns"), "an empty list is [], not null")
}

func TestExclusionsPutGetReplaceAndDelete(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")

	got := decode[exclusionsJSON](t, a.putExclusions(fid, []string{"b", "a"}), http.StatusOK)
	require.Equal(t, []string{"b", "a"}, got.Patterns)
	require.Equal(t, []string{"b", "a"}, a.exclusions(fid), "the order is kept")

	require.Equal(t, []string{"c"}, decode[exclusionsJSON](t, a.putExclusions(fid, []string{"c"}), http.StatusOK).Patterns)
	require.Equal(t, []string{"c"}, a.exclusions(fid), "a second put replaces")

	require.Empty(t, decode[exclusionsJSON](t, a.putExclusions(fid, []string{}), http.StatusOK).Patterns)
	require.Equal(t, "[]", rawField(t, a.get(exURL(fid)), "patterns"))

	requireStatus(t, a.putExclusions(fid, []string{"x"}), http.StatusOK)
	requireStatus(t, a.do("DELETE", exURL(fid), nil, nil), http.StatusNoContent)
	require.Equal(t, "[]", rawField(t, a.get(exURL(fid)), "patterns"))
}

func TestExclusionsValidation(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	many := make([]string, 201)
	for i := range many {
		many[i] = "p"
	}

	for _, tc := range []struct{ name, body, msg string }{
		{"null", `{"patterns":null}`, "patterns must be an array of strings"},
		{"absent", `{}`, "patterns must be an array of strings"},
		{"201 patterns", mustJSON(t, exclusionsJSON{Patterns: many}), "too many patterns"},
		{"empty pattern", `{"patterns":[""]}`, "pattern is required"},
		{"only a bang", `{"patterns":["!"]}`, "pattern is required"},
		{"only a slash", `{"patterns":["/"]}`, "pattern is required"},
		{"empty segment", `{"patterns":["a//b"]}`, "pattern has an empty segment"},
		{"NUL", `{"patterns":["a\u0000b"]}`, "pattern contains a forbidden character"},
		{"DEL", `{"patterns":["a\u007fb"]}`, "pattern contains a forbidden character"},
		{"1025 bytes", `{"patterns":["` + strings.Repeat("a", 1025) + `"]}`, "pattern is too long"},
		{"first failure wins", `{"patterns":["ok","a//b","!"]}`, "pattern has an empty segment"},
	} {
		requireError(t, a.sendExclusions(fid, tc.body), http.StatusBadRequest, tc.msg)
	}
	require.Equal(t, "[]", rawField(t, a.get(exURL(fid)), "patterns"), "a refused body stores nothing")
}

func TestExclusionsBodyLimits(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")

	// The advertised maximum fits: 200 patterns of 1024 bytes each.
	max := make([]string, 200)
	for i := range max {
		max[i] = strings.Repeat("a", 1024)
	}
	require.Len(t, decode[exclusionsJSON](t, a.putExclusions(fid, max), http.StatusOK).Patterns, 200)

	// The body limit is checked before the pattern count.
	big := `{"patterns":["` + strings.Repeat("a", 500<<10) + `"]}`
	requireError(t, a.sendExclusions(fid, big), http.StatusRequestEntityTooLarge, "request body too large")
}

func TestExclusionsNormalizesBackslashes(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")

	got := decode[exclusionsJSON](t, a.sendExclusions(fid, `{"patterns":["a\\b"]}`), http.StatusOK)
	require.Equal(t, []string{"a/b"}, got.Patterns)
	require.Equal(t, []string{"a/b"}, a.exclusions(fid))
}

func TestExclusionsFolderRules(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	bob := e.bearer("bob", 8)
	fid := a.mkFolder("docs")

	requireError(t, bob.putExclusions(fid, []string{"x"}), http.StatusNotFound, notFound)
	requireError(t, bob.get(exURL(fid)), http.StatusNotFound, notFound)
	requireError(t, bob.do("DELETE", exURL(fid), nil, nil), http.StatusNotFound, notFound)

	a.trashFolder(fid, "docs")
	requireError(t, a.putExclusions(fid, []string{"x"}), http.StatusGone, inBin)
	requireError(t, a.get(exURL(fid)), http.StatusGone, inBin)
}

func TestExclusionsAreCopiedToScan(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	fid := a.mkFolder("docs")
	rules := func(scanID int64) string {
		var s string
		require.NoError(t, e.db.QueryRow("SELECT rules FROM scans WHERE id=?", scanID).Scan(&s))
		return s
	}

	requireStatus(t, a.putExclusions(fid, []string{"a", "!b"}), http.StatusOK)
	scan := a.startScan(fid)
	require.Equal(t, `["a","!b"]`, rules(scan))

	requireStatus(t, a.putExclusions(fid, []string{"c"}), http.StatusOK)
	require.Equal(t, `["a","!b"]`, rules(scan), "later changes leave the old copy")

	require.Equal(t, "[]", rules(a.startScan(a.mkFolder("empty"))))
}
