package web

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/importer"
)

func readStatic(t *testing.T, name string) string {
	t.Helper()
	b, err := static.ReadFile(name)
	require.NoError(t, err, name)
	return string(b)
}

// appSection returns the source slice from the first occurrence of start up to the next
// occurrence of end after it. It fails when either marker is missing or out of order, so
// a scan cannot silently match in the wrong flow.
func appSection(t *testing.T, src, start, end string) string {
	t.Helper()
	i := strings.Index(src, start)
	require.GreaterOrEqual(t, i, 0, "missing marker %q", start)
	j := strings.Index(src[i:], end)
	require.Greater(t, j, 0, "missing end marker %q after %q", end, start)
	return src[i : i+j]
}

// requireInOrder asserts that first occurs before second, so a scan proves the dialog
// value is the one guarding the request that follows it.
func requireInOrder(t *testing.T, src, first, second string) {
	t.Helper()
	a := strings.Index(src, first)
	require.GreaterOrEqual(t, a, 0, "missing %q", first)
	b := strings.Index(src[a:], second)
	require.Greater(t, b, 0, "%q must come before %q", first, second)
}

// TestAppJSAssignsNoHTMLFromData keeps every server string on a textContent sink.
func TestAppJSAssignsNoHTMLFromData(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.NotRegexp(t, `innerHTML\s*=\s*[^'"\x60]`, src)
	require.NotContains(t, src, "insertAdjacentHTML")
	require.NotRegexp(t, `document\.write`, src)
	require.NotRegexp(t, `outerHTML\s*=`, src)
	require.NotRegexp(t, `eval\(`, src)
	require.NotContains(t, src, "new Function")
}

// TestAppJSHasNoTemplateLiterals enforces the single-quote-only style rule, because the
// other scans match exact single-quoted strings.
func TestAppJSHasNoTemplateLiterals(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.NotContains(t, src, "`")
}

// TestAppJSUsesSafeURLOperators rejects the bare encodeURI, which does not encode the
// characters that break a query value.
func TestAppJSUsesSafeURLOperators(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.NotRegexp(t, `encodeURI\([^C]`, src)
	require.Contains(t, src, "encodeURIComponent")
}

func TestAppJSUsesSafePatterns(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "textContent")
	require.Contains(t, src, "encodeURIComponent")
	require.Contains(t, src, "credentials: 'same-origin'")
	require.True(t, strings.HasPrefix(src, "'use strict'"), "app.js starts with 'use strict'")
}

// TestAppJSContainsExactTextsAndEndpoints pins the approved warning and notice texts and
// the API subpaths the page calls.
func TestAppJSContainsExactTextsAndEndpoints(t *testing.T) {
	src := readStatic(t, "static/app.js")
	for _, want := range []string{
		// PLAN-30 still-on-a-computer warning.
		"'This file was on a computer at the last backup. A computer that still has it copies it back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.'",
		// Warning for a file that only phone import added.
		"'Phone import added this file. If a computer has a copy, it copies the file back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.'",
		// Only-version warning.
		"'This is the only remaining version. The whole file goes to the bin.'",
		// PLAN-35 delete-forever warnings.
		"'Items from this folder that are listed separately in the bin are deleted too.'",
		"'Items that are listed separately in the bin are deleted too.'",
		// One-shot notice after an automatic file-to-bin move.
		"'The file went to the bin.'",
		"setNotice(",
		// Restore provenance is a version number, never the version row id.
		"'restored from v '",
		"'restored from an earlier version'",
		// Endpoints and request fields.
		"confirm_name",
		"'/account/data'",
		"'/versions/'",
		"'/bin/'",
		"'/restore'",
		"'/auth/logout'",
	} {
		require.Contains(t, src, want)
	}
}

// TestAppJSRestoreProvenanceUsesVersionNumber pins the wiring, not just the wording:
// the version row that is looked up by id supplies the number printed after "v ".
func TestAppJSRestoreProvenanceUsesVersionNumber(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "byID.get(v.restored_from_version_id)")
	require.Contains(t, src, "'restored from v ' + src.version")
	// A raw version id printed after "v " would pass the literal scan but be wrong.
	require.NotRegexp(t, `'restored from v '\s*\+\s*v\.`, src)
}

// TestAppJSTypedConfirmsMatchTheirRequests asserts that each fixed-phrase confirmation
// is the one attached to its endpoint, so a swapped or null expected value fails.
func TestAppJSTypedConfirmsMatchTheirRequests(t *testing.T) {
	src := readStatic(t, "static/app.js")

	account := appSection(t, src, "deleteAllButton.addEventListener('click'", "actions.appendChild(deleteAllButton)")
	// The input label says what to type, so there is no second line with it.
	require.NotContains(t, account, "warn:")
	require.Regexp(t, `expected:\s*'DELETE ALL'[\s\S]*api\('DELETE', '/account/data', \{confirm: 'DELETE ALL'\}\)`, account)
	require.NotContains(t, account, "EMPTY BIN")

	empty := appSection(t, src, "emptyButton.addEventListener('click'", "actions.appendChild(emptyButton)")
	require.NotContains(t, empty, "warn:")
	require.Regexp(t, `expected:\s*'EMPTY BIN'[\s\S]*api\('DELETE', '/bin', \{confirm: 'EMPTY BIN'\}\)`, empty)
	require.NotContains(t, empty, "DELETE ALL")
}

// TestAppJSFolderDeleteConfirmsWithTypedName pins confirm_name to the folder name the
// dialog checks, so the folder name cannot be dropped from either side.
func TestAppJSFolderDeleteConfirmsWithTypedName(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "deleteButton.addEventListener('click'", "function viewTree(")
	require.Regexp(t, `expected:\s*folder\.name[\s\S]*api\('DELETE', '/folders/' \+ id, \{confirm_name: folder\.name\}\)`, block)
	// This flow is confirmed by the typed folder name, not a fixed phrase.
	require.NotRegexp(t, `expected:\s*'`, block)
}

// TestAppJSTypedConfirmLabelsTheInput pins the label that says what to type, the trimmed
// comparison, and the button state that follows the input.
func TestAppJSTypedConfirmLabelsTheInput(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, `'Type "' + expected + '" to confirm'`)
	require.Contains(t, src, "straightQuotes(value.trim()) === straightQuotes(expected)")

	dialog := appSection(t, src, "function askDialog(", "function ask(opts)")
	require.Regexp(t, `getElementById\('confirm-label'\)\.textContent = opts\.label \|\| ''`, dialog)
	require.Contains(t, dialog, "addEventListener('input', update)")
	require.Contains(t, dialog, "removeEventListener('input', update)")
	require.Contains(t, dialog, "okButton.disabled = false")
	// The button is only a hint: the click handler still checks the value.
	require.Regexp(t, `function onOk\(\)[\s\S]*!opts\.confirm\(value\)`, dialog)

	css := readStatic(t, "static/style.css")
	// A long folder name must wrap in the message too, not only in the label.
	require.Regexp(t, `#confirm-msg p\s*\{[^}]*overflow-wrap:\s*anywhere`, css)
	require.Regexp(t, `#confirm-input-row label\s*\{[^}]*display:\s*block`, css)
	require.Regexp(t, `#confirm-input-row label\s*\{[^}]*overflow-wrap:\s*anywhere`, css)
}

func TestIndexHTMLConfirmInput(t *testing.T) {
	src := readStatic(t, "static/index.html")
	require.Contains(t, src, `<label for="confirm-input" id="confirm-label"></label>`)
	// A phone keyboard must not capitalise or correct a name that must match exactly.
	for _, want := range []string{`autocapitalize="none"`, `autocorrect="off"`, `spellcheck="false"`} {
		require.Contains(t, src, want)
	}
}

// TestAppJSFolderActionsOnlyAtTheTop keeps Rename and Delete, which act on the whole backup
// folder, off the pages of its subfolders.
func TestAppJSFolderActionsOnlyAtTheTop(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Regexp(t, `dir === ''\)\s*\{\s*addFolderActions\(`, src)
	// The definition and the one guarded call: no other path can add the buttons.
	require.Equal(t, 2, strings.Count(src, "addFolderActions("))

	tree := appSection(t, src, "function renderTree(", "function addFolderActions(")
	require.NotContains(t, tree, "'Rename'")
	require.NotContains(t, tree, "'Delete from server'")

	actions := appSection(t, src, "function addFolderActions(", "function getFolder(")
	require.Contains(t, actions, "'Rename'")
	require.Contains(t, actions, "'Delete from server'")
	require.Contains(t, actions, `'Move all of "' + folder.name + '" (' + count + ') to the bin?'`)
	require.Contains(t, actions, "folder.file_count === 1 ? '1 file'")
	require.NotContains(t, actions, "warn:")

	rename := appSection(t, src, "function askRename(", "function route()")
	require.Contains(t, rename, `'Rename "' + currentName + '"'`)
	require.Contains(t, rename, "label: 'Folder name'")
}

// TestAppJSDeleteVersionWarnsAndRequestsVersionDelete proves the PLAN-30 warning is
// referenced in the delete-version flow too, and that the untyped confirm guards the
// version request rather than the file request.
func TestAppJSDeleteVersionWarnsAndRequestsVersionDelete(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "function deleteVersion(", "function renderSearchResults(")

	require.Contains(t, block, "'This is the only remaining version. The whole file goes to the bin.'")
	// The current version gets the warning that fits the devices of all the versions.
	require.Regexp(t, `file\.current\.id === v\.id[\s\S]*warns\.push\(computerWarning\(versions\)\)`, block)

	require.Contains(t, block, "api('DELETE', '/folders/' + id + '/versions/' + v.id)")
	requireInOrder(t, block, "expected: null", "api('DELETE', '/folders/' + id + '/versions/' + v.id)")
	// Untyped confirmation: a fixed phrase here would need typed input.
	require.NotContains(t, block, "{confirm:")
}

// TestAppJSDeleteFileWarnsAndRequestsFileDelete pins the still-on-a-computer warning to
// the file delete flow and the untyped confirm to the file request.
func TestAppJSDeleteFileWarnsAndRequestsFileDelete(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "deleteFileButton.addEventListener('click'", "function deleteVersion(")

	require.Regexp(t, `file\.missing_since === null[\s\S]*warns\.push\(computerWarning\(versions\)\)`, block)
	require.Contains(t, block, "api('DELETE', '/folders/' + id + '/file?path=' + encodeURIComponent(file.path))")
	requireInOrder(t, block, "expected: null", "api('DELETE', '/folders/' + id + '/file?path=' + encodeURIComponent(file.path))")
	require.NotContains(t, block, "/versions/")
}

// TestAppJSPhoneImportWarningNeedsEveryVersion pins the rule that picks the warning: every
// version must come from phone import, and an empty list gets the computer warning.
func TestAppJSPhoneImportWarningNeedsEveryVersion(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "function computerWarning(", "\n  }\n")

	require.Contains(t, block, "versions.length > 0")
	require.Contains(t, block, "versions.every(")
	require.Contains(t, block, "v.device_name === 'phone import'")
	require.Contains(t, block, "return imported ? phoneImportWarning : stillOnComputerWarning;")
	// The page matches the name that the importer stores on its versions.
	require.Equal(t, "phone import", importer.DeviceName)
}

// TestAppJSBinRestoreAndPurgeWiring pairs each bin request with its own untyped confirm
// and rejects a restore that would delete or a purge that would hit the restore route.
func TestAppJSBinRestoreAndPurgeWiring(t *testing.T) {
	src := readStatic(t, "static/app.js")

	restore := appSection(t, src, "restoreButton.addEventListener('click'", "row.appendChild(restoreButton)")
	require.Contains(t, restore, "api('POST', '/bin/' + item.id + '/restore')")
	requireInOrder(t, restore, "expected: null", "api('POST', '/bin/' + item.id + '/restore')")
	require.NotContains(t, restore, "api('DELETE'")

	purge := appSection(t, src, "purgeButton.addEventListener('click'", "row.appendChild(purgeButton)")
	require.Contains(t, purge, "api('DELETE', '/bin/' + item.id)")
	requireInOrder(t, purge, "expected: null", "api('DELETE', '/bin/' + item.id)")
	require.NotContains(t, purge, "/restore")
}

// TestAppJSDestructiveFlowsGuardAgainstStaleRoute proves each destructive continuation
// re-checks the route token before it sends the request. A dialog can resolve after the
// user navigated away; without this guard the request fires from the old view.
// Mutation check: delete any one `token !== routeToken` in these blocks and this test
// fails because the guard no longer comes before the request.
func TestAppJSDestructiveFlowsGuardAgainstStaleRoute(t *testing.T) {
	src := readStatic(t, "static/app.js")
	cases := []struct {
		name  string
		start string
		end   string
		call  string
	}{
		{
			"folder delete",
			"deleteButton.addEventListener('click'",
			"function viewTree(",
			"api('DELETE', '/folders/' + id, {confirm_name: folder.name})",
		},
		{
			"file delete",
			"deleteFileButton.addEventListener('click'",
			"function deleteVersion(",
			"api('DELETE', '/folders/' + id + '/file?path=' + encodeURIComponent(file.path))",
		},
		{
			"version delete",
			"function deleteVersion(",
			"function renderSearchResults(",
			"api('DELETE', '/folders/' + id + '/versions/' + v.id)",
		},
		{
			"device revoke",
			"revokeButton.addEventListener('click'",
			"row.appendChild(revokeButton)",
			"api('DELETE', '/devices/' + d.id)",
		},
		{
			"delete all",
			"deleteAllButton.addEventListener('click'",
			"actions.appendChild(deleteAllButton)",
			"api('DELETE', '/account/data', {confirm: 'DELETE ALL'})",
		},
		{
			"empty bin",
			"emptyButton.addEventListener('click'",
			"actions.appendChild(emptyButton)",
			"api('DELETE', '/bin', {confirm: 'EMPTY BIN'})",
		},
		{
			"purge",
			"purgeButton.addEventListener('click'",
			"row.appendChild(purgeButton)",
			"api('DELETE', '/bin/' + item.id)",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			block := appSection(t, src, c.start, c.end)
			require.Contains(t, block, c.call)
			requireInOrder(t, block, "token !== routeToken", c.call)
		})
	}
}

// TestAppJSNavigateReusesRouteForSameHash pins both branches of navigate: a request for
// the current hash must call route() itself because no hashchange fires, while a
// different hash is set so the browser emits hashchange.
func TestAppJSNavigateReusesRouteForSameHash(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "function navigate(hash)", "function viewFolders(")

	require.Contains(t, block, "location.hash === hash")
	requireInOrder(t, block, "location.hash === hash", "route()")
	requireInOrder(t, block, "route()", "location.hash = hash")
	// The equal branch must return, so it cannot fall through and assign the hash too.
	require.Regexp(t, `location\.hash === hash\)\s*\{\s*route\(\);\s*return;\s*\}`, block)
}

// TestAppJSTreeDirShowsMissingBadge pins the label on a missing directory in the tree,
// after the missing_since guard and on the textContent sink that addText provides.
func TestAppJSTreeDirShowsMissingBadge(t *testing.T) {
	src := readStatic(t, "static/app.js")
	dirBranch := appSection(t, src, "if (entry.type === 'dir') {", "} else {")

	require.Contains(t, dirBranch, "entry.missing_since !== null")
	require.Contains(t, dirBranch, "entry.missing_since !== undefined")
	requireInOrder(t, dirBranch, "entry.missing_since !== undefined", "addText(row, 'Not on computer', 'span', 'badge')")
	require.NotRegexp(t, `innerHTML`, dirBranch, "the badge text is never HTML")

	sink := appSection(t, src, "function addText(", "function clearView(")
	require.Contains(t, sink, "node.textContent = text;")
}

// TestAppJSNotOnComputerWording pins the words for a file that is not on the computer and
// the list of such files.
func TestAppJSNotOnComputerWording(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "missing: {title: 'Not on computer', one: 'File', empty: 'No files are missing from the computer. Empty folders may be.'}")
	require.NotContains(t, src, "addText(row, 'missing', 'span', 'badge')", "every badge says Not on computer")
	// The count line of that list, and the folder badge, count files only.
	require.Contains(t, src, "noun = (rows.length === 1 ? 'file' : 'files') + ' not on computer';")
	require.Contains(t, src, "if (f.missing_file_count > 0) {")
	require.NotContains(t, src, "f.missing_count", "missing_count includes dirs, which the list does not show")
}

func TestIndexHTMLIsStatic(t *testing.T) {
	src := readStatic(t, "static/index.html")
	require.Contains(t, src, `<script src="/backup/app.js" defer></script>`)
	require.NotRegexp(t, `\son[a-z]+\s*=`, src)
	require.NotContains(t, src, "<style")

	// Every script tag must load a file, so no inline script can exist.
	rest := src
	for {
		i := strings.Index(rest, "<script")
		if i < 0 {
			break
		}
		rest = rest[i:]
		end := strings.Index(rest, ">")
		require.GreaterOrEqual(t, end, 0, "unterminated script tag")
		require.Contains(t, rest[:end], " src=", "script tag without src")
		rest = rest[end:]
	}
}

func TestAppJSTogglesNavWithSession(t *testing.T) {
	src := readStatic(t, "static/app.js")
	// The nav starts hidden in index.html and is shown only after a successful
	// API call, so a signed-out page cannot offer Sign out and Sign in together.
	require.Contains(t, readStatic(t, "static/index.html"), `<nav id="main-nav" hidden>`)
	require.Contains(t, src, "nav.hidden = !on")
	requireInOrder(t, src, "function viewSignIn()", "setSignedIn(false)")
	requireInOrder(t, src, "setSignedIn(false)", "You are signed out.")
	requireInOrder(t, src, "res.status === 200", "setSignedIn(true)")
	require.Contains(t, readStatic(t, "static/style.css"), "nav[hidden]")
}

// TestAppJSPhotoPreview pins the photo view: an <img> on the preview route for the listed
// version, no blob URL or embedded document, and the download route left in place.
func TestAppJSPhotoPreview(t *testing.T) {
	src := readStatic(t, "static/app.js")
	for _, want := range []string{
		"'/file/preview?path=' + encodeURIComponent(path)",
		"'&version_id=' + versionID",
		"previewURL(id, file.path, current.id)",
		"location.replace(",
		`/\.(jpe?g|png|heic)$/i`,
		"'/file/content?path='",
	} {
		require.Contains(t, src, want)
	}
	for _, banned := range []string{"createObjectURL", "el('iframe')", "el('object')", "el('embed')"} {
		require.NotContains(t, src, banned)
	}
	// Paths of one account must not stay in the page after it signs out.
	signIn := appSection(t, src, "function viewSignIn()", "function askDialog(")
	require.Contains(t, signIn, "siblings = null;")
	require.Contains(t, signIn, "lastFile = null;")
}

// TestAppJSVideoAndLiveMotion pins the video player and the Live Photo motion: no video
// starts by itself, motion has no sound, and no hold gesture takes over the long-press menu.
func TestAppJSVideoAndLiveMotion(t *testing.T) {
	src := readStatic(t, "static/app.js")
	for _, want := range []string{
		`/\.(mov|mp4)$/i`,
		`/\.(jpe?g|heic)$/i`,
		"video.controls = true;",
		"'/Live'",
		"'Play motion'",
		"'Stop'",
		"'Loading…'",
		"'The connection was lost. Reload the page to try again.'",
		"'The motion could not be played here.'",
		"'This video could not be played here. Use Download to get the file.'",
		// A HEIC Live Photo in a browser without HEIC: the clip is the picture.
		"'This browser cannot show HEIC photos. The picture below is from the motion clip. Use Download to get the photo.'",
		"'This browser cannot play its motion either.'",
	} {
		require.Contains(t, src, want)
	}

	// A top-level function of app.js ends at the first brace with two spaces before it.
	player := appSection(t, src, "function showVideo(", "\n  }\n")
	require.Contains(t, player, "video.preload = 'metadata';")
	require.Contains(t, player, "setAttribute('playsinline', '')")
	require.NotContains(t, player, "muted")

	live := appSection(t, src, "function addLiveMotion(", "\n  }\n")
	require.Contains(t, live, "video.muted = true;")
	require.Contains(t, live, "video.preload = 'auto';")
	// With no still, the page reads only the metadata first.
	require.Contains(t, live, "video.preload = 'metadata';")
	require.Contains(t, live, "setAttribute('playsinline', '')")
	require.NotContains(t, live, "controls")

	for _, banned := range []string{
		"autoplay", "contextmenu", "pointerdown", "pointermove", "pointerup", "pointercancel",
		"pointerleave",
	} {
		require.NotContains(t, src, banned)
	}

	// The swipe only watches touches. It must not take scroll, zoom or the long press away.
	require.NotContains(t, src, "preventDefault")
	swipe := appSection(t, src, "function addSwipe(", "\n  }\n")
	require.Contains(t, swipe, "'touchstart'")
	require.Contains(t, swipe, "'touchend'")
	require.Regexp(t, `passive:\s*true`, swipe)

	// A detached video still downloads, so both paths that empty the view stop it first.
	clearing := appSection(t, src, "function clearView(", "function setNotice(")
	requireInOrder(t, clearing, "stopMedia();", "view.textContent = '';")
	signIn := appSection(t, src, "function viewSignIn()", "function askDialog(")
	requireInOrder(t, signIn, "stopMedia();", "view.textContent = '';")

	// The same for the failed sign-in check and for an error that replaces the page.
	signInCheck := appSection(t, src, "data.error === 'auth_check_unavailable'", "throw checkErr;")
	requireInOrder(t, signInCheck, "stopMedia();", "view.textContent = '';")
	failure := appSection(t, src, "function showError(", "\n  }\n")
	requireInOrder(t, failure, "stopMedia();", "container.textContent = '';")

	css := readStatic(t, "static/style.css")
	require.Regexp(t, `\.photo-box\.live\b[^{}]*\{[^}]*-webkit-tap-highlight-color:\s*transparent`, css)
	require.Regexp(t, `\.photo-box\.live\b[^{}]*\{[^}]*cursor:\s*pointer`, css)
	require.NotContains(t, css, "-webkit-touch-callout")
	require.NotContains(t, css, "user-select")
}

// TestAppJSBrowse pins when the cached file list is dropped. The web-browse smoke flow
// cannot show these: paths of one account must not stay in the page after it signs out,
// and each request that changes data makes the list stale.
func TestAppJSBrowse(t *testing.T) {
	src := readStatic(t, "static/app.js")
	signIn := appSection(t, src, "function viewSignIn()", "function askDialog(")
	require.Contains(t, signIn, "media = null;")
	request := appSection(t, src, "function api(", "function viewSignIn()")
	require.Regexp(t, `method !== 'GET'[\s\S]*media = null;`, request)
}

func TestStyleCSSHasDarkMode(t *testing.T) {
	src := readStatic(t, "static/style.css")
	require.NotEmpty(t, src)
	require.Contains(t, src, "prefers-color-scheme: dark")
}
