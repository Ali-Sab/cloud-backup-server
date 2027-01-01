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
	require.NotContains(t, src, "innerHTML")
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
		// Delete outcomes are a toast that names what moved.
		"'Moved ' + name + ' to the bin.'",
		"'Moved ' + folder.name + ' to the bin.'",
		// Restore provenance is a version number, never the version row id.
		"'Restored from v' + src.version",
		"'Restored from an earlier version'",
		// Endpoints and request fields.
		"confirm_name",
		"'/account/data'",
		"'/versions/'",
		"'/bin/'",
		"'/restore'",
		"'/auth/logout'",
		"'/file/content?path='",
		"'/file/preview?path='",
		"'/releases/latest'",
		"'/backup/api/releases/files/'",
	} {
		require.Contains(t, src, want)
	}
}

// TestAppJSRestoreProvenanceUsesVersionNumber pins the wiring, not just the wording:
// the version row that is looked up by id supplies the number printed after "v".
func TestAppJSRestoreProvenanceUsesVersionNumber(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "byID.get(v.restored_from_version_id)")
	require.Contains(t, src, "'Restored from v' + src.version")
	// A raw version id printed after "v" would pass the literal scan but be wrong.
	require.NotRegexp(t, `'Restored from v'\s*\+\s*v\.`, src)
}

// TestAppJSTypedConfirmsMatchTheirRequests asserts that each fixed-phrase confirmation
// is the one attached to its endpoint, so a swapped or null expected value fails.
func TestAppJSTypedConfirmsMatchTheirRequests(t *testing.T) {
	src := readStatic(t, "static/app.js")

	account := appSection(t, src, "deleteAllButton.addEventListener('click'", "panel.appendChild(deleteAllButton)")
	require.Regexp(t, `field:\s*\{confirm:\s*'DELETE ALL'\}[\s\S]*api\('DELETE', '/account/data', \{confirm: 'DELETE ALL'\}\)`, account)
	require.NotContains(t, account, "EMPTY BIN")

	empty := appSection(t, src, "emptyButton.addEventListener('click'", "danger.appendChild(emptyButton)")
	require.Regexp(t, `field:\s*\{confirm:\s*'EMPTY BIN'\}[\s\S]*api\('DELETE', '/bin', \{confirm: 'EMPTY BIN'\}\)`, empty)
	require.NotContains(t, empty, "DELETE ALL")
}

// TestAppJSFolderDeleteConfirmsWithTypedName pins confirm_name to the folder name the
// dialog checks, so the folder name cannot be dropped from either side.
func TestAppJSFolderDeleteConfirmsWithTypedName(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "deleteButton.addEventListener('click'", "function loadDayInto(")
	require.Regexp(t, `field:\s*\{confirm:\s*folder\.name\}[\s\S]*api\('DELETE', '/folders/' \+ id, \{confirm_name: folder\.name\}\)`, block)
	// This flow is confirmed by the typed folder name, not a fixed phrase.
	require.NotRegexp(t, `confirm:\s*'`, block)
}

// TestAppJSTypedConfirmLabelsTheInput pins the label that says what to type, the trimmed
// comparison, and the button state that follows the input.
func TestAppJSTypedConfirmLabelsTheInput(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "fill(label, ['Type ', codeEl(opts.field.confirm), ' to confirm'])")
	require.Contains(t, src, "straightQuotes(value.trim()) === straightQuotes(opts.field.confirm)")

	dialog := appSection(t, src, "function askDialog(", "/* ---------- folder cache")
	require.Contains(t, dialog, "getElementById('dialog')")
	require.Contains(t, dialog, "title.id = 'dlgTitle'")
	require.Contains(t, dialog, "desc.id = 'dlgDesc'")
	require.Contains(t, dialog, "input.id = 'dlgInput'")
	require.Contains(t, dialog, "err.id = 'dlgErr'")
	require.Contains(t, dialog, "addEventListener('input', update)")
	require.Contains(t, dialog, "removeEventListener('input', update)")
	require.Contains(t, dialog, "ok.disabled = !result.ok")
	// The button is only a hint: the click handler still checks the value.
	require.Regexp(t, `function onOkClick\(\)[\s\S]*var result = validate\(\)[\s\S]*if \(!result\.ok\)`, dialog)
	// Typed text fields are not capitalised or corrected by phone keyboards.
	for _, want := range []string{"input.autocomplete = 'off'", "setAttribute('autocapitalize', 'none')", "setAttribute('autocorrect', 'off')", "input.spellcheck = false"} {
		require.Contains(t, dialog, want)
	}

	css := readStatic(t, "static/style.css")
	// A long folder name must wrap in the message and the label too.
	require.Regexp(t, `\.dlg-desc\s*\{[^}]*overflow-wrap:\s*anywhere`, css)
	require.Regexp(t, `\.dlg-field label\s*\{[^}]*overflow-wrap:\s*anywhere`, css)
	require.Regexp(t, `\.dlg-title\s*\{[^}]*overflow-wrap:\s*anywhere`, css)
	// The dialog becomes a bottom sheet on a phone.
	require.Regexp(t, `@media \(max-width: 600px\)[\s\S]*\.dlg\s*\{[^}]*border-radius:\s*22px 22px 0 0`, css)
}

func TestIndexHTMLConfirmInput(t *testing.T) {
	src := readStatic(t, "static/index.html")
	require.Contains(t, src, `<dialog class="dlg" id="dialog" aria-labelledby="dlgTitle" aria-describedby="dlgDesc"></dialog>`)
	app := readStatic(t, "static/app.js")
	require.Contains(t, app, "input.id = 'dlgInput'")
	require.Contains(t, app, "aria-label")
}

// TestIndexHTMLShell pins the accessible shell landmarks the design depends on.
func TestIndexHTMLShell(t *testing.T) {
	src := readStatic(t, "static/index.html")
	for _, want := range []string{
		`<a class="skip" href="#view">Skip to content</a>`,
		`id="topbar"`,
		`id="mainNav"`,
		`aria-label="Main"`,
		`id="themeBtn"`,
		`aria-expanded="false"`,
		`aria-controls="themePanel"`,
		`id="signoutBtn"`,
		`id="themePanel"`,
		`<main id="view" tabindex="-1"></main>`,
		`id="tabbar"`,
		`aria-labelledby="dlgTitle"`,
		`aria-describedby="dlgDesc"`,
		`id="toast"`,
		`role="status"`,
		`id="announcer"`,
		`viewport-fit=cover`,
	} {
		require.Contains(t, src, want)
	}
}

// TestAppJSFolderActionsOnlyAtTheTop keeps Rename and Delete, which act on the whole backup
// folder, off the pages of its subfolders.
func TestAppJSFolderActionsOnlyAtTheTop(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Regexp(t, `if \(isTop\) \{[\s\S]*manageFolderPanel\(token, id, folder\)`, src)
	// The definition and the two guarded calls (a folder with files, an empty folder): no
	// other path can add the buttons.
	require.Equal(t, 3, strings.Count(src, "manageFolderPanel("))

	tree := appSection(t, src, "function renderTreeInto(", "function manageFolderPanel(")
	require.NotContains(t, tree, "'Rename'")
	require.NotContains(t, tree, "'Delete from server")

	actions := appSection(t, src, "function manageFolderPanel(", "function loadDayInto(")
	require.Contains(t, actions, "'Rename'")
	require.Contains(t, actions, "'Delete from server\\u2026'")
	require.Contains(t, actions, "The folder and its ")
	require.Contains(t, actions, "folder.file_count === 1 ? '1 file'")
	require.Contains(t, actions, "'Move to bin'")
	require.NotContains(t, actions, "warn:")

	rename := appSection(t, src, "renameButton.addEventListener('click'", "deleteButton.addEventListener('click'")
	require.Contains(t, rename, "title: 'Rename folder'")
	require.Contains(t, rename, "label: ['Folder name']")
	require.Contains(t, rename, "'Enter a name of 1 to 100 characters.'")
	require.NotContains(t, rename, "route()")
}

// TestAppJSDeleteVersionWarnsAndRequestsVersionDelete proves the PLAN-30 warning is
// referenced in the delete-version flow too, and that the stale-route guard is before
// the version request.
func TestAppJSDeleteVersionWarnsAndRequestsVersionDelete(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "function deleteVersion(", "function bulkDeleteVersions(")

	require.Contains(t, block, "'This is the only remaining version. The whole file goes to the bin.'")
	// The current version gets the warning that fits the devices of all the versions.
	require.Regexp(t, `file\.current\.id === v\.id[\s\S]*warns\.push\(computerWarning\(versions\)\)`, block)

	require.Contains(t, block, "api('DELETE', '/folders/' + id + '/versions/' + v.id)")
	requireInOrder(t, block, "token !== routeToken", "api('DELETE', '/folders/' + id + '/versions/' + v.id)")
	// Untyped confirmation: a fixed phrase here would need typed input.
	require.NotContains(t, block, "{confirm:")
}

// TestAppJSVersionChecklistMarkupAndState pins the checkbox column and select-all toolbar
// of the Versions panel: only multi-version files get it, select-all leaves the current
// row alone, and the bulk button follows the selection.
func TestAppJSVersionChecklistMarkupAndState(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "var versionsPanel = el('section', 'panel fversions')", "var frail = el('aside'")

	require.Contains(t, block, "var pickable = versions.length > 1;")
	require.Contains(t, block, "if (pickable) {")
	require.Contains(t, block, "'vselbar'")
	require.Contains(t, block, "'Select all except current'")
	require.Contains(t, block, "'Move selected to bin\\u2026'")
	require.Contains(t, block, "'vselcount'")
	require.Contains(t, block, "setAttribute('aria-live', 'polite')")
	require.Contains(t, block, "'Select version ' + v.version")
	require.Contains(t, block, "' (current)'")
	require.GreaterOrEqual(t, strings.Count(block, "vid === current.id"), 2,
		"select-all must leave the current row out")
	require.Contains(t, block, "allBox.indeterminate = oldPicked > 0 && oldPicked < oldCount;")
	require.Contains(t, block, "bulkButton.disabled = selected.size === 0;")
	require.Contains(t, block, "deleteVersion(token, id, file, versions, v, back, deleteVersionButton)")
	require.Contains(t, block, "aria-label', 'Delete version")
}

// TestAppJSBulkVersionDeleteDialogAndRequests pins the bulk confirmation, the sequential
// oldest-first deletes, the whole-file outcome and the partial-failure banner.
func TestAppJSBulkVersionDeleteDialogAndRequests(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "function bulkDeleteVersions(", "function viewSearch(")

	require.NotContains(t, block, "This is the only remaining version")
	require.Contains(t, block, "'All ' + versions.length + ' versions are selected. The whole file goes to the bin.'")
	require.Contains(t, block, "trigger.lastChild.nodeValue = 'Moving selected\\u2026';")
	require.Contains(t, block, "trigger.lastChild.nodeValue = 'Move selected to bin\\u2026';")
	require.Regexp(t, `file\.missing_since === null[\s\S]*warns\.push\(computerWarning\(versions\)\)`, block)
	require.Contains(t, block, "currentPicked")
	require.Contains(t, block, "title: title")
	require.Contains(t, block, "ok: 'Move to bin'")
	require.Contains(t, block, "api('DELETE', '/folders/' + id + '/versions/' + versionID)")
	requireInOrder(t, block, "token !== routeToken", "api('DELETE', '/folders/' + id + '/versions/' + versionID)")
	require.NotContains(t, block, "Promise.all")
	require.Contains(t, block, "next();")
	require.Contains(t, block, "resp && resp.kind === 'file'")
	require.Contains(t, block, "toast('Moved ' + name + ' to the bin.')")
	require.Contains(t, block, "navigate(back)")
	require.Contains(t, block, "reloadCurrent();")
	require.Contains(t, block, "showBanner(bulkPartialMessage(err, done, count))")
	requireInOrder(t, block, "route();", "showBanner(")
	require.Contains(t, block, "if (done === 0) {")
	require.Contains(t, block, "if (err && err.signedOut) {")
	require.NotContains(t, block, "{confirm:")
}

// TestAppJSBulkPartialFailureMessage pins both branches of the partial-failure banner.
func TestAppJSBulkPartialFailureMessage(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "function bulkPartialMessage(", "\n  }\n")

	require.Contains(t, block, "var moved = 'Moved ' + done + ' of ' + total + ' versions to the bin. ';")
	require.Regexp(t, `if \(status === 0\) \{\s*return moved \+ 'Then the connection was lost\.';\s*\}\s*return moved \+ 'Then the server answered HTTP ' \+ status \+ '\.';`, block)
}

// TestAppJSVersionChecklistCSS pins the toolbar, checkbox and mobile touch-target rules.
func TestAppJSVersionChecklistCSS(t *testing.T) {
	css := readStatic(t, "static/style.css")

	require.Regexp(t, `\.vselbar\s*\{[^}]*display:\s*flex`, css)
	require.Regexp(t, `\.vselbar\s*\{[^}]*flex-wrap:\s*wrap`, css)
	require.Regexp(t, `\.vselbar \.vselgo\s*\{[^}]*margin-left:\s*auto`, css)
	require.Regexp(t, `\.vpick\s*\{[^}]*min-width:\s*30px`, css)
	require.Regexp(t, `\.vmeta\s*\{[^}]*flex:\s*1 1 170px`, css)
	require.Regexp(t, `@media \(max-width: 879px\) \{[^@]*\.vselbar \.vselgo \{[^}]*width:\s*100%[^@]*\.vpick \{[^}]*min-width:\s*44px`, css)
}

// TestAppJSDeleteFileWarnsAndRequestsFileDelete pins the still-on-a-computer warning to
// the file delete flow and the stale-route guard to the file request.
func TestAppJSDeleteFileWarnsAndRequestsFileDelete(t *testing.T) {
	src := readStatic(t, "static/app.js")
	block := appSection(t, src, "deleteFileButton.addEventListener('click'", "function deleteVersion(")

	require.Regexp(t, `file\.missing_since === null[\s\S]*warns\.push\(computerWarning\(versions\)\)`, block)
	require.Contains(t, block, "api('DELETE', '/folders/' + id + '/file?path=' + encodeURIComponent(file.path))")
	requireInOrder(t, block, "token !== routeToken", "api('DELETE', '/folders/' + id + '/file?path=' + encodeURIComponent(file.path))")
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
	require.Equal(t, "phone import", importer.DeviceName)
}

// TestAppJSBinRestoreAndPurgeWiring pairs each bin request with its own action: Restore is
// direct (no dialog), and Delete forever still goes through a dialog and the purge route.
func TestAppJSBinRestoreAndPurgeWiring(t *testing.T) {
	src := readStatic(t, "static/app.js")

	restore := appSection(t, src, "restoreButton.addEventListener('click'", "acts.appendChild(restoreButton)")
	require.Contains(t, restore, "api('POST', '/bin/' + item.id + '/restore')")
	requireInOrder(t, restore, "token !== routeToken", "api('POST', '/bin/' + item.id + '/restore')")
	require.NotContains(t, restore, "api('DELETE'")
	require.NotContains(t, restore, "askDialog(")

	purge := appSection(t, src, "purgeButton.addEventListener('click'", "acts.appendChild(purgeButton)")
	require.Contains(t, purge, "api('DELETE', '/bin/' + item.id)")
	requireInOrder(t, purge, "token !== routeToken", "api('DELETE', '/bin/' + item.id)")
	require.NotContains(t, purge, "/restore")
	require.Contains(t, purge, "askDialog(")
}

// TestAppJSEmptyBinGuarded proves the Empty bin panel is only built when items exist.
func TestAppJSEmptyBinGuarded(t *testing.T) {
	src := readStatic(t, "static/app.js")
	bin := appSection(t, src, "function viewBin(", "/* ---------- global events")
	requireInOrder(t, bin, "if (items.length === 0) {", "var emptyButton = el('button', 'btn danger')")
	require.Contains(t, bin, "'The bin is empty'")
	require.Contains(t, bin, "'Empty the bin'")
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
			"function loadDayInto(",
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
			"function bulkDeleteVersions(",
			"api('DELETE', '/folders/' + id + '/versions/' + v.id)",
		},
		{
			"bulk version delete",
			"function bulkDeleteVersions(",
			"function viewSearch(",
			"api('DELETE', '/folders/' + id + '/versions/' + versionID)",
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
			"panel.appendChild(deleteAllButton)",
			"api('DELETE', '/account/data', {confirm: 'DELETE ALL'})",
		},
		{
			"empty bin",
			"emptyButton.addEventListener('click'",
			"danger.appendChild(emptyButton)",
			"api('DELETE', '/bin', {confirm: 'EMPTY BIN'})",
		},
		{
			"purge",
			"purgeButton.addEventListener('click'",
			"acts.appendChild(purgeButton)",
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
	require.Regexp(t, `location\.hash === hash\)\s*\{\s*route\(\);\s*return;\s*\}`, block)
}

// TestAppJSTreeDirShowsMissingBadge pins the label on a missing directory row and on the
// textContent sink that addText provides.
func TestAppJSTreeDirShowsMissingBadge(t *testing.T) {
	src := readStatic(t, "static/app.js")
	dirRow := appSection(t, src, "function dirRowNode(", "function fileRowNode(")

	require.Contains(t, dirRow, "entry.missing_since !== null")
	require.Contains(t, dirRow, "entry.missing_since !== undefined")
	requireInOrder(t, dirRow, "entry.missing_since !== undefined", "Not on computer")
	require.NotRegexp(t, `innerHTML`, dirRow, "the badge text is never HTML")

	sink := appSection(t, src, "function el(tag", "function link(")
	require.Contains(t, sink, "node.textContent = text;")
}

// TestAppJSNotOnComputerWording pins the words for a file that is not on the computer and
// the list of such files.
func TestAppJSNotOnComputerWording(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "missing: {title: 'Not on computer', one: 'File', empty: 'No files are missing from the computer. Empty folders may be.'}")
	require.NotContains(t, src, "addText(row, 'missing', 'span', 'badge')", "every badge says Not on computer")
	// The count line of that list, and the folder badge, count files only.
	require.Contains(t, src, "(rows.length === 1 ? 'file' : 'files') + ' not on computer'")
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
	index := readStatic(t, "static/index.html")
	// The nav containers start empty and are rendered from the session state, so a
	// signed-out page cannot offer Sign out and Sign in together.
	require.Contains(t, index, `<nav class="navpills" id="mainNav" aria-label="Main"></nav>`)
	require.Contains(t, index, `<nav class="tabbar" id="tabbar" aria-label="Main"></nav>`)
	require.Contains(t, src, "function setSignedIn(on)")
	require.Contains(t, src, "nav.textContent = '';")
	requireInOrder(t, src, "function viewSignIn()", "setSignedIn(false)")
	requireInOrder(t, src, "setSignedIn(false)", "'You are signed out.'")
	requireInOrder(t, src, "res.status === 200", "setSignedIn(true)")
	require.Contains(t, readStatic(t, "static/style.css"), `body[data-signedout="1"] .signout`)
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
	signIn := appSection(t, src, "function viewSignIn()", "/* ---------- navigation shell")
	require.Contains(t, signIn, "siblings = null;")
	require.Contains(t, signIn, "lastFile = null;")
	require.Contains(t, signIn, "media = null;")
	require.Contains(t, signIn, "state.folders = null;")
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
		"Loading\\u2026",
		"'The connection was lost. Reload the page to try again.'",
		"'The motion could not be played here.'",
		"'This video could not be played here. Use Download to get the file.'",
		"'This browser cannot show HEIC photos. The picture below is from the motion clip. Use Download to get the photo.'",
		"'This browser cannot play its motion either.'",
	} {
		require.Contains(t, src, want)
	}

	player := appSection(t, src, "function showVideo(", "\n  }\n")
	require.Contains(t, player, "video.preload = 'metadata';")
	require.Contains(t, player, "setAttribute('playsinline', '')")
	require.NotContains(t, player, "muted")

	live := appSection(t, src, "function addLiveMotion(", "\n  }\n")
	require.Contains(t, live, "video.muted = true;")
	require.Contains(t, live, "video.preload = 'auto';")
	require.Contains(t, live, "video.preload = 'metadata';")
	require.Contains(t, live, "setAttribute('playsinline', '')")
	require.NotContains(t, live, "controls")

	for _, banned := range []string{
		"autoplay", "contextmenu", "pointerdown", "pointermove", "pointerup", "pointercancel",
		"pointerleave",
	} {
		require.NotContains(t, src, banned)
	}

	// The swipe only watches touches and must not take scroll, zoom or the long press away.
	swipe := appSection(t, src, "function addSwipe(", "\n  }\n")
	require.NotContains(t, swipe, "preventDefault")
	require.Contains(t, swipe, "'touchstart'")
	require.Contains(t, swipe, "'touchend'")
	require.Regexp(t, `passive:\s*true`, swipe)

	// A detached video still downloads, so both paths that empty the view stop it first.
	clearing := appSection(t, src, "function clearView(", "function fmtBytes(")
	requireInOrder(t, clearing, "stopMedia();", "view.textContent = '';")
	signIn := appSection(t, src, "function viewSignIn()", "/* ---------- navigation shell")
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
	signIn := appSection(t, src, "function viewSignIn()", "/* ---------- navigation shell")
	require.Contains(t, signIn, "media = null;")
	require.Contains(t, signIn, "state.folders = null;")
	request := appSection(t, src, "function api(", "function recall(")
	require.Regexp(t, `method !== 'GET'[\s\S]*media = null;`, request)
	require.Regexp(t, `method !== 'GET'[\s\S]*state\.folders = null;`, request)
}

func TestStyleCSSHasThemeTokens(t *testing.T) {
	src := readStatic(t, "static/style.css")
	require.NotEmpty(t, src)
	for _, want := range []string{
		`[data-theme="aurora"]`,
		`[data-theme="paper"]`,
		`--bg: #0a0e19`,
		`--bg: #f7f5f0`,
		`[data-theme="aurora"][data-scheme="nebula"]`,
		`[data-theme="paper"][data-scheme="forest"]`,
		`--accent-text: #a78bfa`,
		`--accent-text: #2f6d4f`,
		`prefers-reduced-motion: reduce`,
		`@font-face`,
		`url("/backup/fonts/inter-latin-wght-normal.woff2")`,
		`url("/backup/fonts/jetbrains-mono-latin-wght-normal.woff2")`,
		`@media (max-width: 879px)`,
		`@media (max-width: 1019px)`,
		`@media (max-width: 600px)`,
	} {
		require.Contains(t, src, want)
	}
	// The old global theme switch is gone; family attributes own the palette.
	require.NotContains(t, src, "prefers-color-scheme: dark")
}

// TestAppJSThemeContract pins the theme keys and panel wiring that theme.js owns.
func TestAppJSThemeContract(t *testing.T) {
	theme := readStatic(t, "static/theme.js")
	for _, want := range []string{
		"var KEY = 'theme';",
		"store('theme-' + next.family, next.scheme);",
		"'homelabthemechange'",
		"lastSchemeFor: lastSchemeFor",
	} {
		require.Contains(t, theme, want)
	}
	src := readStatic(t, "static/app.js")
	for _, want := range []string{
		"window.homelabTheme",
		"homelabthemechange",
		"famcard",
		"data-family",
		"data-scheme",
		"aria-expanded",
		"themePanel",
	} {
		require.Contains(t, src, want)
	}
}

// TestAppJSRouteLifecycle pins title updates, h1 focus, announcer and the hash routes.
func TestAppJSRouteLifecycle(t *testing.T) {
	src := readStatic(t, "static/app.js")
	for _, want := range []string{
		"document.title =",
		"h1.focus({preventScroll: true})",
		"h1.tabIndex = -1",
		"'#/bin'",
		"'#/search'",
		"'#/history'",
		"'#/devices'",
		"hashchange",
		"history.replaceState(null, '', '#/search?f='",
		"#/f/' + id + '/type?kind='",
		"#/f/' + id + '/file?path='",
		"getElementById('announcer')",
	} {
		require.Contains(t, src, want)
	}
}

// TestAppJSCalendarMarkup pins the backup calendar hooks and keyboard grid.
func TestAppJSCalendarMarkup(t *testing.T) {
	src := readStatic(t, "static/app.js")
	for _, want := range []string{
		"Backup calendar",
		"'Backup calendar'",
		"cal-panel",
		"cal-month",
		"role', 'grid'",
		"setAttribute('role', 'gridcell')",
		"setAttribute('aria-current', 'date')",
		"no backup",
		"dayLong(dd.key) + ' \\u2014 open this day'",
		"'ArrowRight'",
		"'ArrowLeft'",
		"'Home'",
		"'End'",
		"tabindex",
	} {
		require.Contains(t, src, want)
	}
}

// TestAppJSStatesAndDialogs pins the loading/empty/error builders and modal behaviour.
func TestAppJSStatesAndDialogs(t *testing.T) {
	src := readStatic(t, "static/app.js")
	for _, want := range []string{
		"function skeletonRows(",
		"function stateBlock(",
		"function errorBlock(",
		"aria-busy",
		"Cannot reach the server.",
		"The server could not answer (HTTP ",
		"Check that this device is online, then try again.",
		"'Try again'",
		"'No folders yet'",
		"'This folder is empty'",
		"'No backups yet'",
		"'No devices are signed in'",
		"showModal",
		"opener.focus()",
		"e.target === dlg",
		"dlgTitle",
		"dlgDesc",
		"dlgInput",
		"dlgCancel",
		"dlgOk",
		"historyGroupLabel",
		"Today \\u00b7 ",
		"Yesterday \\u00b7 ",
		"fuseBlock",
		"Due for purge",
		"role', 'img'",
		"BIN_RETENTION = 90",
		"Array.from(query).length > 200",
		"input.value.trim()",
		"function cachedFolder(",
		"cachedFolder(id)",
	} {
		require.Contains(t, src, want)
	}
}

// TestAppJSSwipesBetweenPhotos keeps the swipe on a photo page.
func TestAppJSSwipesBetweenPhotos(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "addSwipe(photoBox, pnav);")
}

// TestAppJSAllFineTitleCountsUploads keeps the all-fine title that counts an upload as
// well as a check.
func TestAppJSAllFineTitleCountsUploads(t *testing.T) {
	src := readStatic(t, "static/app.js")
	require.Contains(t, src, "checked or updated in the last 7 days.")
}
