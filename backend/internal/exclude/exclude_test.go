package exclude

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// fixtureCase is one shared case from testdata/exclusions-cases.json.
type fixtureCase struct {
	Patterns        []string `json:"patterns"`
	CaseInsensitive bool     `json:"caseInsensitive"`
	Path            string   `json:"path"`
	IsDir           bool     `json:"isDir"`
	Excluded        bool     `json:"excluded"`
}

// loadCases reads the shared fixture from backend/testdata, two levels above this package
// (backend/internal/exclude). runtime.Caller finds the source file, so the test also runs from
// any working directory. The fixture stays under backend/ because make test-backend-pi mounts
// only backend/ into the container. Jest reads backend/testdata directly, since a Windows
// checkout may not materialize a symlink at the repo root.
func loadCases(t *testing.T) []fixtureCase {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	require.True(t, ok, "runtime.Caller")
	path := filepath.Join(filepath.Dir(file), "..", "..", "testdata", "exclusions-cases.json")
	raw, err := os.ReadFile(path)
	require.NoError(t, err, path)
	var cases []fixtureCase
	require.NoError(t, json.Unmarshal(raw, &cases), path)
	require.NotEmpty(t, cases)
	return cases
}

// TestSharedCases runs the one table that the Go and the JS matcher must both satisfy.
// Both sides normalize before matching: a backslash is a separator on every OS.
func TestSharedCases(t *testing.T) {
	for i, tc := range loadCases(t) {
		patterns := make([]string, len(tc.Patterns))
		for j, p := range tc.Patterns {
			patterns[j] = Normalize(p)
		}
		got := Compile(patterns, tc.CaseInsensitive).Match(Normalize(tc.Path), tc.IsDir)
		require.Equal(t, tc.Excluded, got,
			"case %d: patterns %q path %q isDir %v", i, tc.Patterns, tc.Path, tc.IsDir)
	}
}

// TestManyWildcardRulesOnDeepPath pins the rolling DP (SEC-1): the pattern alternates
// ** and a literal, so consecutive ** cannot collapse and segs stays over 300 long.
// 200 such rules against a 512-segment path must stay correct and allocate under 1 MB
// per Match; the former (segments+1)x(maxPrefix+1) memo allocated tens of MB.
func TestManyWildcardRulesOnDeepPath(t *testing.T) {
	deep := strings.Repeat("a/", 511) + "a"
	require.Equal(t, 512, len(strings.Split(deep, "/")))
	repeat := func(pattern string) []string {
		out := make([]string, 200)
		for i := range out {
			out[i] = pattern
		}
		return out
	}
	hit := strings.Repeat("**/a/", 170) + "**"
	miss := strings.Repeat("**/a/", 170) + "**/b"
	for _, pattern := range []string{hit, miss} {
		require.Empty(t, ValidatePattern(pattern), "the pattern is accepted")
	}
	require.Greater(t, len(Compile([]string{miss}, false).rules[0].segs), 300,
		"alternating literals cannot collapse")

	require.True(t, Compile(repeat(hit), false).Match(deep, false), "alternating wildcards match the deep path")
	require.False(t, Compile(repeat(miss), false).Match(deep, false), "a missing literal does not match")
	// Controls for the one-segment branch.
	require.True(t, Compile([]string{"a"}, false).Match(deep, false))
	require.False(t, Compile([]string{"b"}, false).Match(deep, false))

	m := Compile(repeat(hit), false)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	m.Match(deep, false)
	runtime.ReadMemStats(&after)
	require.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(1<<20), "one Match allocates less than 1 MB")
}

// TestSegmentTokens pins the SEC-3 optimization: a wildcard-free segment compiles to a
// literal, so a revert to a regexp-like token for every segment would fail.
func TestSegmentTokens(t *testing.T) {
	first := func(pattern string) *seg {
		return Compile([]string{pattern}, false).rules[0].segs[0]
	}
	plain := first("plain")
	require.False(t, plain.wild, "a literal segment is not a wildcard")
	require.Equal(t, "plain", plain.text)
	require.True(t, first("a*b").wild, "* makes a wildcard")
	require.True(t, first("a?b").wild, "? makes a wildcard")
}

// BenchmarkWildcardHeavyRule measures the SEC-3 worst case: 200 rules of 511 "*"
// segments against a 512-segment path. It is measured, never asserted.
func BenchmarkWildcardHeavyRule(b *testing.B) {
	pattern := "**/" + strings.Repeat("*/", 510) + "*"
	require.Empty(b, ValidatePattern(pattern), "the pattern is accepted")
	deep := strings.Repeat("a/", 511) + "a"
	patterns := make([]string, 200)
	for i := range patterns {
		patterns[i] = pattern
	}
	m := Compile(patterns, false)
	require.True(b, m.Match(deep, false), "the heavy rule matches")
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		m.Match(deep, false)
	}
}

func TestNormalize(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{`a\b\c`, "a/b/c"},
		{`cache\`, "cache/"},
		{"a/b", "a/b"},
		{"", ""},
	} {
		require.Equal(t, tc.want, Normalize(tc.in), "%q", tc.in)
	}
}

func TestCount(t *testing.T) {
	require.Zero(t, Compile(nil, false).Count(), "no rules")
	require.Equal(t, 3, Compile([]string{"a", "!b", "c/"}, true).Count())
}

func TestValidatePattern(t *testing.T) {
	for _, valid := range []string{
		"a/**/b?", "cache/", "!keep", "*.txt", "a/b", "?", "**", `a\b`, "😀",
		strings.Repeat("a", MaxPatternBytes), // exactly at the limit
	} {
		require.Empty(t, ValidatePattern(valid), "%q is valid", valid)
	}

	for _, tc := range []struct{ pattern, msg string }{
		{"", "pattern is required"},
		{"!", "pattern is required"},
		{"/", "pattern is required"},
		{"!/", "pattern is required"},
		{"a//b", "pattern has an empty segment"},
		{"//", "pattern has an empty segment"},
		{"a/\x00b", "pattern contains a forbidden character"},
		{"a\nb", "pattern contains a forbidden character"},
		{"a\x7fb", "pattern contains a forbidden character"},
		{strings.Repeat("a", MaxPatternBytes+1), "pattern is too long"},
		{strings.Repeat("é", MaxPatternBytes), "pattern is too long"}, // 2048 bytes
	} {
		require.Equal(t, tc.msg, ValidatePattern(tc.pattern), "%q", tc.pattern)
	}
}
