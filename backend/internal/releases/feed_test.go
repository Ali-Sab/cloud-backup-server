package releases

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const winFeed = `version: 1.2.3
files:
  - url: CloudBackup-1.2.3-win-setup.exe
    sha512: dGhpcyBpcyBub3QgYSByZWFsIGRpZ2VzdCBvZiBhbnkgZmlsZSsv+AB==
    size: 85123456
path: CloudBackup-1.2.3-win-setup.exe
sha512: dGhpcyBpcyBub3QgYSByZWFsIGRpZ2VzdCBvZiBhbnkgZmlsZSsv+AB==
releaseDate: '2026-12-20T10:00:00.000Z'
`

const macFeed = `version: 1.2.3
files:
  - url: CloudBackup-1.2.3-mac.zip
    sha512: q83vEjRWeJA=
    size: 91000000
    blockMapSize: 95000
  - url: CloudBackup-1.2.3-mac.dmg
    sha512: q83vEjRWeJA=
    size: 95000000
path: CloudBackup-1.2.3-mac.zip
sha512: q83vEjRWeJA=
releaseDate: '2026-12-20T10:00:00.000Z'
`

var (
	winAllowed = []string{"CloudBackup-1.2.3-win-setup.exe"}
	macAllowed = []string{"CloudBackup-1.2.3-mac.dmg", "CloudBackup-1.2.3-mac.zip"}
)

func TestValidateFeedAcceptsBuilderFeeds(t *testing.T) {
	require.NoError(t, validateFeed([]byte(winFeed), "1.2.3", winAllowed))
	require.NoError(t, validateFeed([]byte(macFeed), "1.2.3", macAllowed))
	require.NoError(t, validateFeed([]byte(strings.ReplaceAll(winFeed, "\n", "\r\n")), "1.2.3", winAllowed))
}

func TestValidateFeedRejects(t *testing.T) {
	const exe = "CloudBackup-1.2.3-win-setup.exe"
	url := "  - url: " + exe + "\n"
	swap := func(old, new string) func(string) string {
		return func(s string) string {
			out := strings.Replace(s, old, new, 1)
			if out == s {
				panic("the case changes nothing: " + old)
			}
			return out
		}
	}
	for name, change := range map[string]func(string) string{
		"https url":               swap(url, "  - url: https://evil.test/"+exe+"\n"),
		"scheme-relative url":     swap(url, "  - url: //evil/x\n"),
		"scheme-relative path":    swap("path: "+exe, "path: //evil/x"),
		"flow style":              swap("files:\n", "files: [{url: //evil}]\n"),
		"unknown url name":        swap(url, "  - url: other.exe\n"),
		"unknown path name":       swap("path: "+exe, "path: other.exe"),
		"url with a query":        swap(url, "  - url: "+exe+"?x=1\n"),
		"quoted url":              swap(url, "  - url: '"+exe+"'\n"),
		"other version":           swap("version: 1.2.3", "version: 1.2.4"),
		"two version lines":       swap("files:\n", "version: 1.2.3\nfiles:\n"),
		"no version line":         swap("version: 1.2.3\n", ""),
		"no url line":             swap(url+"    sha512: dGhpcyBpcyBub3QgYSByZWFsIGRpZ2VzdCBvZiBhbnkgZmlsZSsv+AB==\n    size: 85123456\n", ""),
		"unknown key":             swap("files:\n", "stagingPercentage: 10\nfiles:\n"),
		"unknown nested key":      swap("    size: 85123456\n", "    isAdminRightsRequired: true\n"),
		"size not a number":       swap("size: 85123456", "size: many"),
		"deeper indentation":      swap("    size:", "      size:"),
		"text after the url":      swap(url, "  - url: "+exe+" extra\n"),
		"leading space on a key":  swap("path:", " path:"),
		"address in a date":       swap("'2026-12-20T10:00:00.000Z'", "'http://evil.test'"),
		"comment with an address": func(s string) string { return s + "# http://evil.test\n" },
	} {
		require.NoError(t, validateFeed([]byte(winFeed), "1.2.3", winAllowed), "positive control")
		require.Error(t, validateFeed([]byte(change(winFeed)), "1.2.3", winAllowed), name)
	}
}

func TestValidateFeedErrorNamesTheLineNotItsText(t *testing.T) {
	require.NoError(t, validateFeed([]byte(winFeed), "1.2.3", winAllowed))
	// The bad line is line 4.
	bad := strings.Replace(winFeed, "  - url: CloudBackup-1.2.3-win-setup.exe\n",
		"  - url: CloudBackup-1.2.3-win-setup.exe\nsecretMarker: hunter2\n", 1)
	err := validateFeed([]byte(bad), "1.2.3", winAllowed)
	require.Error(t, err)
	require.Regexp(t, `\b4\b`, err.Error())
	require.NotContains(t, err.Error(), "secretMarker")
	require.NotContains(t, err.Error(), "hunter2")
}
