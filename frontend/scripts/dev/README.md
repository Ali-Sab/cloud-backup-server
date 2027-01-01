# Desktop harness

Runs the real desktop app against a local fake server, so a change can be
looked at, clicked and screenshotted without a Windows PC or a real account.

The app code is the shipping code. Only two things are substituted:

- the remote server (a fake that follows `docs/api.md`), and
- the account-manager sign-in (a browser round trip is not available here).

## Start it

```sh
cd frontend
npm run harness            # add xvfb-run -a before `npm run` on a headless machine
```

It seeds a demo folder, starts the fake server on a free port, writes a config
and signs in. State lives in `scripts/dev/.harness/`; delete that folder to
start from scratch.

`HARNESS_WINDOW=900x520 npm run harness` sets the window size (default
`1280x900`); `HARNESS_DEBUG_PORT` changes the debug port (default `9222`).

## Drive it

`scripts/dev/drive.js` speaks the Chrome DevTools Protocol to the page:

```sh
node scripts/dev/drive.js eval "document.title"
node scripts/dev/drive.js click ".folder-card"
node scripts/dev/drive.js wait "document.querySelector('#file-list li')"
node scripts/dev/drive.js shot /tmp/opencode/shot.png
node scripts/dev/drive.js run scripts/dev/steps/example.js
```

A `steps` file is a CommonJS array of `{eval|click|wait|shot|sleep}` objects.
`run` executes them in order and prints each `eval` result.

- `scripts/dev/steps/ui-alignment.js` — opens `versions.txt`'s metadata and checks the version-history layout: dates share one left edge, the actions row sits below each row's facts, the actions fit inside the list, and the seeded v1–v12 badges really do differ in width, and the Current pill sits beside the badge on the same line, unclipped, with the badge group owning the badge column (computed `gridColumnStart === '1'`) and never overlapping the date. It throws on a regression.
- `scripts/dev/steps/list-alignment.js` — opens Activity and Account and checks right edges: the time and size columns share one edge across activity rows, the event column shares one right edge, and each header label lines up with the row cell it names; across device rows the metadata cells share one right edge, and each Revoke button sits at its row's content edge. It throws and prints the measurements on a mismatch.
- `scripts/dev/steps/narrow-layout.js` — checks a narrow window keeps content
  readable: a folder card's body is not crushed and does not overlap its
  action row, the folder name keeps width, the summary stats and the overall status
  line stay inside their box, a device row's last-used meta neither runs under the Revoke
  button nor clips, and in the folder view the title stays readable and the
  search box takes a full line without overlapping the sort control. Run it at
  `HARNESS_WINDOW=560x520` and `320x520` (the minimum window width is 320 px); it
  also passes at the default size. It throws and names the card or row index.
- `scripts/dev/steps/icon-geometry.js` — opens a folder and measures every file-row icon button and status slot: the SVG must be square, 14/16/20 px, non-zero and centred in its box. It also checks the list, row and action overflow: the file list and each row do not scroll sideways, the actions stay inside the row, and no action button clips its content. Catches an icon that is present in the DOM but squeezed to nothing by padding.

## Web page harness

`web-run.js` opens the shipping web page (`backend/internal/web/`) in a browser
window, served by the fake server, with a session cookie in place of sign-in and
generated photos and videos. No live server is used. The folders are
`Phone photos`, `Camera` (day folders with photos, Live Photo clips and videos,
set local file times and one missing file) and `Papers` (one text file). From `frontend/`:

```sh
xvfb-run -a npx electron scripts/dev/web-run.js
```

## Smoke suite

`npm run smoke` runs the end-to-end smoke flows. Each flow starts its own
Electron process against its own fake server and its own folder root, drives
the real renderer over CDP, and fails loudly. One Electron runs at a time.

```sh
npm run smoke                     # every flow
npm run smoke -- --flow backup    # one flow
npm run smoke -- --list           # names only
```

Flows live in `scripts/dev/smoke/flows/<name>.js` and export
`{ name, timeoutMs, run(t) }`; `name` must equal the file base name. A flow may
also export `env` (an object merged into the harness environment), so one flow
can start with a different seed without changing another, and `keepAlive: true`
(the harness then boots with a tray and keeps the app alive when its window
closes), and `web: true` (the runner starts `web-run.js`, the web page, in place
of the desktop app). `run(t, harness)` receives the spawn handles too, so a flow can wait for
the child to exit. `t` is a `SmokeClient` (`scripts/dev/smoke/client.js`): page
eval and waits, real `docs/api.md` calls to the fake server, and the flow's files
and engine index on disk.

The harness seeds two linked folders: **Documents** (server folder `7`,
`<root>/files`) and **Projects** (server folder `8`, `<root>/files2`). Two
folders make the selector sweep testable: every flow scopes its dashboard
selector to `data-folder-id`, and `t.folderId()` resolves Documents by name.
`t.secondFolderId()`, `t.writeSecondLocal()` and `t.readSecondLocal()` reach the
second folder.

`HARNESS_THIRD_FOLDER=1` (used by `dashboard-live-state`) additionally seeds
**Notebook** (server folder `9`, `<root>/files3`) and links it in the config.
The seed is fully conditional, so every other flow boots with the same server
and config shape as before. `t.thirdFolderId()` resolves Notebook by name;
`t.writeLocalAt('files3', …)` writes into it.

The harness seeds `autoBackup: false` into the config, so every flow
starts with auto-backup off; a flow that needs it turns it on through Settings
or `setSettings`. `HARNESS_MIGRATE_SEED=on` (used by `auto-backup-migrate`)
instead seeds `autoBackup: true, autoBackupMigrated: false`, writes
`notes/migrate-preboot.txt` before boot and seeds the token, so the scheduler
must hold the catch-up until the renderer migrates.

`HARNESS_FAKE_UPDATER=1` puts `fake-updater.js` in place of the updater. It offers
9.9.9 (installed: 0.1.0). Write `<root>/update-offer.json` as `{version?, canInstall?}`
to change the next offer. Each check writes `{count}` to `<root>/update-checks.json`,
install writes `update-install.json`, and the download page writes `release-page.json`.

With the fake on, `HARNESS_UPDATE_PROMPT=1` turns on the automatic check (first after
0.5 s, then every second), so the "Update available" dialog opens by itself. Without it
there is no automatic check. `HARNESS_REMIND_MS` sets how long "Remind me later" waits
(default one day).

The harness never adds a real login entry: `run.js` passes a stand-in
`loginItem` that keeps its state in `<root>/login-item.json`.

`HARNESS_AGED_FOLDER=1` (used by `backup-summary`, together with
`HARNESS_THIRD_FOLDER=1`) seeds one server-only file `aged-notebook.txt` into
Notebook whose version is ten days old, so `GET folders` reports Notebook's
`last_backup_at` ten days back and the dashboard shows the folder as one that
needs attention. The file is server-only like `server only.txt`: with auto-backup off
nothing scans it, so it is not reported missing. `HARNESS_AGED_FOLDER` implies
`HARNESS_THIRD_FOLDER`; the seed is fully conditional.

`HARNESS_PHONE_IMPORT=1` (used by `phone-import`) turns on the fake's import
routes, with **Projects** as the import folder and `consts.PHONE_FILES` as the
staged phone files. Without it the routes answer 404.

`HARNESS_PHONE_FOLDERS=1` (used by `server-folders`) adds
`consts.SERVER_DAY_FILES` to **Projects** on the server only: two day folders,
each with a photo and a `Live` clip, and nothing of them on the PC.

`HARNESS_FAST_RETRY=1` (used by `backup-failure-notice`) sets the scheduler's
retry delay to 500 ms. The harness always writes each system notification as one
JSON line to `<root>/notifications.log` in place of showing it.

`HARNESS_RELEASE=1` (web harness, used by `web-app-download`) sets release
`9.9.9` with a fake Windows and a fake Mac installer.

`HARNESS_QUOTE_FOLDERS=1` (web harness, used by `web-folder-actions`) adds two
empty folders with quotes in their names, one straight and one curly.

`HARNESS_DELETE_WARNINGS=1` (used by `web-delete-warning` in the web harness and
`delete-warning` in the desktop harness) adds the folder `Warnings` in the web
harness with files that only phone import added, a computer added, or both, and
one missing file; in the desktop harness it seeds `consts.DELETE_WARNING_FILES`
into **Documents** (`warn-phone.txt`, `warn-mixed.txt`, `warn-computer.txt`,
two versions each).

`HARNESS_VERSIONS_CHECKLIST=1` (used by `web-version-checklist` in the web
harness) adds the folder `Versions` with `many.txt` (5 versions), `single.txt`
(1), `allsel.txt` (2), `partial.txt` (3) and `missing.txt` (2, marked missing
from the computer).

State lives in `scripts/dev/.smoke/`: the suite writes `results.json` there,
and each flow gets its own `scripts/dev/.smoke/<flow>/` for `shots/` and the
harness root, which is git-ignored. A failing flow leaves a screenshot at
`scripts/dev/.smoke/<flow>/shots/<flow>-failure.png`.

Each flow prints one line, `[smoke] <name>: PASS` or
`[smoke] <name>: FAIL — <error>`. A flow that fails before the app is ready
also prints a `[smoke] harness output tail:` block. The command exits non-zero
when any flow failed (and `2` for an unknown `--flow`).

The runner's early-exit path (Electron dies before the debug port opens) has no
automated test; it is checked by hand. To exercise it, break the harness start
and confirm the run reports the exit status instead of stalling for the full
start timeout.

Most flows assert on the DOM, the server, the local files and the engine index;
the table says which surfaces each one proves. A flow that cannot fail on a
real regression is a defect in the flow.

`t.pressKey(key)` sends a real `Input.dispatchKeyEvent` keyDown/keyUp pair
(Enter, Space) through the page's input pipeline, so the renderer's keydown
listeners and the browser's default activation both see it; and
`t.focusKeyboardControl(js, what)` asserts focus, `:focus-visible` and the 2px
DR-16 ring — verified on this harness 2026-12-09.

### Flows

| Flow | What it does | What it proves |
|---|---|---|
| `backup` | writes a normal file and a 0-byte file, clicks Backup | the upload reaches the server with the right sha and size, the empty file is a real 0-byte version, `last_backup_at` moves, the status mark is drawn and square |
| `preview` | previews v1 of `readme.txt` | the modal shows that version's bytes from the server, not the current file |
| `restore` | restores v1 of `readme.txt` | local bytes, a new server version with `restored_from_version_id`, the cleared `pendingRestore` marker and the reloaded modal all agree |
| `download` | downloads the cloud-only `server only.txt` | the bytes are written locally, the row stops being cloud-only, no restore marker is left |
| `move-to-cloud` | archives a new local `smoke-move.txt` | the server holds the captured sha **before** the local copy is gone |
| `delete-cloud` | deletes `readme.txt` from the cloud | the API answers 404, the row turns local-only, the local bytes are untouched |
| `revoke-device` | revokes `old-laptop` from Account | both tokens answer before the click; afterwards the device list has one row, `old-laptop` answers 401 and the current token still answers 200 |
| `delete-all-data` | opens Account, refuses the wrong confirm word, fails the DELETE once (scenario 500, with a `get-folders` delay so the reconcile read leaves a hit marker), loses the DELETE once (scenario `reset`, socket destroyed, no state change), retries in the same modal, then deletes all server data, goes Back, and reopens the panel | the gate stays disabled until the exact `DELETE ALL` (spaces trimmed), a refused delete says "Nothing was deleted." only after reading the server and deletes nothing, a lost delete says only that it could not confirm and deletes nothing, the success empties the server folders (folder routes 410 `folder_in_bin`, history empty) while the session, the devices and the local files stay, the app drops its folder links and the scheduler list, the dashboard shows the honest empty state and offers "Copy server page link", and a second visit to the panel says "No live server data" and disables the action |
| `signout-signin` | signs out from the avatar menu, then signs in again | sign-out sends `POST auth/logout` (the old token answers 401), the app reports signed out then signed in, and the old token stays 401 |
| `quota-507` | the fake answers 507 to a new file's upload, then the quota clears | the storage-full toast, no server version, a local-only row with no marker, then a normal upload with the right sha/size and a later `last_backup_at` |
| `version-gone-restore` | v1 is in the open history but hidden from `get-file` | the "could not find this version" toast, unchanged local bytes, no marker, then v2 restores on the same modal |
| `version-current` | opens `readme.txt`'s history, hides the current version from `get-file`, restores v1, then bins the new current | the current row is marked `Current` in a word and offers no Restore (Preview and Move to bin stay), older rows keep every action, the mark follows the server's `file.current` and not the first row (a hidden current marks nothing), after a restore the pill moves to the new v4 and the old current v3 regains Restore, and binning the current rolls the server's current back to v3 without touching the local bytes |
| `checksum-mismatch-download` | v1's download body is corrupted by one byte | the download-error toast, unchanged local bytes, no `.cbtmp-` file, no marker, then a clean v1 restore as v4 with its sha and provenance |
| `unreachable-mid-restore` | the server drops the socket on the restore's re-upload | the "not backed up yet" toast, restored local bytes, a surviving `pendingRestore` marker, the server still at three versions, then one backup restores the provenance |
| `double-click-backup` | two Backup clicks in one synchronous eval | the disabled button delivers one click, and the server has one version and one history item |
| `large-file` | a 5 MiB deterministic file is backed up (180 s budget) | one version with the exact size and sha; a dropped chunk fails the fake's checksum |
| `empty-folder` | a new empty local directory is backed up | it is a live server dir (`missing_since` null), a "Folder backed up" row, no file entry and an unchanged file count |
| `folder-status` | edits `notes/todo.md` locally, then backs up | the `notes` row turns `outdated` from its changed child, returns to `done` after the upload, and the server holds the new sha |
| `file-status-words` | opens Documents, writes `smoke-status.txt`, expands `notes` through its real tree toggle, edits `notes/todo.md`, skips the new file through the context menu, backs up | every per-file state reads as a full, unclipped word beside its mark (`Backed up` / `Not backed up` / `Out of date` / `Skipped` / `Cloud only`, folders included), the not-backed-up mark clears 3:1, the `Not backed up` and `Out of date` words and the now-unfaded skipped word clear 4.5:1, the cloud-only name keeps full text colour, the status slot is a span not a button, the details button rests readable, and a skipped file never reaches the server |
| `missing-files` | deletes the backed-up `versions.txt`, then backs up from the dashboard | the server reports `missing_count` above its pre-delete baseline and a check, the card still says `Checked …` (auto-backup is off) with no dot or bar, and the attention control opens the file browser for that folder |
| `exclusions` | writes Minecraft-like files and puts an old file on the server at an excluded path, adds `session.lock` and `**/DistantHorizons.sqlite-wal` in the desktop editor, reorders and removes rules, sees Preview off while dirty and a refused save's message, previews, backs up, then adds `!saves/world-one/session.lock` and backs up again | the preview lists exactly the three local matches and not `level.dat`, the summary says `3 excluded`, the server file routes answer 404 for the three and 200 for `level.dat`, the held old file has `missing_since` null and no file on this PC is marked missing, the content route answers 403 for it, the real IPC restore returns `excluded`, and after the negation the re-included file is 200 while the other is still 404 (last match wins) |
| `backup-summary` | `HARNESS_THIRD_FOLDER=1`, `HARNESS_AGED_FOLDER=1`, `keepAlive: true`: reads the three seeded cards, backs up into a full server (507), visits the folder, reloads, backs up each folder, refuses one folder list read from the card (then reloads, closes the window and opens it with the tray Open handler) and from `Backup Now`, adds a file with a backslash in its name, turns auto-backup on, unlinks Notebook, and removes a link while the folder list fails | each card and the overall line say the state in words that match the server's `last_backup_at` and `last_checked_at`; a recent upload with no clean check never says `Up to date` or `Checked`; a failed manual run stays `Backup failed` after leaving and returning, a page reload and a new window, also when the server still holds the last check; a left-out file name clears the check; no folder says `Up to date` with auto-backup off or without a link; the stats name the check time `Last checked …`; the stats do not repeat the status words; a failed list has no overall line |
| `start-at-login` | turns the Settings switch on, reopens Settings, removes `login-item.json`, then turns the switch on and off | the switch writes and reads the system record (the stand-in file), and the config does not save `startAtLogin` |
| `web-app-download` | `web: true`, phone viewport, `HARNESS_RELEASE=1`: reads the Desktop app panel on the folders page, fetches each link, opens a folder, reloads there and follows the header link, reloads with no release, deletes every folder and reloads | the panel has the version, the two links (Windows first) to the release routes and the note, each link gives the seeded bytes, the header link shows after a load on a folder, lands on the panel heading in view and is absent with no release, and the empty state has the panel too |
| `web-folders-status` | `web: true`, phone viewport, `HARNESS_STATUS_EXTRAS=1`: reads the folders page, finishes scans without and with `clean` and then without again, uploads into the old and empty folders, taps Camera's warning chip, uses Back and Forward, opens a file, a list of one and an empty list, uses the filter chips of the table, then opens the page with no session and after Sign out | each table row and the hero title match the server fields, only a newest clean scan says `Checked`, the chip counts missing files only (no chip for a missing dir), it is its own tap target, the count line reads `N files not on computer` with the size, in the colour of the line under the heading, and Back returns; each filter lists its folders, a page with no session starts sign-in once, and never after Sign out |
| `auto-backup` | writes from the dashboard, in a subfolder, and after leaving the folder; rewrites a file during its upload; skips a file while a sibling uploads; clicks Backup during an auto run | every linked folder uploads without the folder open, a mid-run rewrite makes two versions, a skipped file stays local, and the manual click joins one scan and one version |
| `auto-backup-off` | writes with auto-backup off for 15 s, then turns it on in Settings | no server version during the window, then one catch-up version with the right sha and size |
| `auto-backup-migrate` | boots with `HARNESS_MIGRATE_SEED=on`: token and pre-migration config seeded, `notes/migrate-preboot.txt` written before boot | the renderer reports migrated and on, the scheduler then uploads the pre-boot file once with its bytes and a settled index |
| `auto-backup-second-folder` | Documents is open; a file is written only under the second linked folder, Projects | the file reaches folder 8 with the right size, and the same name answers 404 in Documents |
| `background-backup` | `keepAlive: true`: turns auto-backup on, closes the window, writes in both folders, then asks the real tray Open and Quit handlers to act | no page target after the close, the harness process alive, both folders upload with no renderer, tray Open rebuilds a window that shows the dashboard, tray Quit ends the process |
| `card-changes` | `keepAlive: true`, tray probe: edits a synced file with auto-backup off, then writes a file with auto-backup on, then makes the file list fail | the card says `Out of date · 1 file to back up` (warn) and the overall line `1 folder needs attention · automatic backup is off`; the tray says `Automatic backup is off · 1 file to back up`; the scan hashes nothing and writes no index entry, and the server still holds the old sha and the local bytes are unchanged; Backup now ends in `Checked …` with the new version on the server; with auto-backup on `Out of date · 1 file waiting to back up` shows before `Backing up` and the end is `Up to date`; the Out of date card keeps its check time as `Last checked …` and never a bare `Checked`; a failed scan never says `Up to date` and the tray says `Cloud Backup` |
| `dashboard-live-state` | `HARNESS_THIRD_FOLDER=1`, `keepAlive: true`: runs two folders at once behind delays, then deletes a local file, parks Notebook behind the two-slot gate, fails one upload once, and reads the tray tooltip through the probe | each card shows the scheduler's own state with honest times (waiting, running with real counts, failed with a retry clock) and the line never repeats the status words, the line hides on done, the terminal run reloads the server counts and the missing line, the gate queues Notebook, and the tooltip reports running/up to date/error/auto-backup off through the same mapping |
| `activity-log` | opens Activity from the header, reads the seeded feed, toggles `server only.txt`'s time, and switches the folder filter to Projects and back | the header row names the columns and leads the list (a static first row, not sticky), every row states `Backup` or `Restore` matching the real history route in order, the seeded restore keeps its provenance title, the device column shows (and a version without one shows no cell), the time toggle round-trips without reflowing the Event header, and the empty state shows no header |
| `keyboard-controls` | opens Documents, focuses the `notes` folder name and presses Enter, then opens Activity, focuses the `server only.txt` time cell and presses Space then Enter | both formerly mouse-only controls are real tab stops that show the DR-16 focus ring and activate from real key events — the folder name opens its folder (breadcrumb names `notes` and `todo.md` reads as a visible row), the time cell toggles relative/absolute — each press follows a poll that the focused element is still `document.activeElement`, while their click behaviour is unchanged (pinned by `activity-log` and Jest `S5`/`A5b`) |
| `date-format` | opens the dashboard, fails one Documents backup so that the card shows its last upload, toggles the Last upload time on the Documents card, toggles `server only.txt`'s activity time, reads Account's `old-laptop` line, then opens `readme.txt`'s details | every user-visible timestamp renders through the one shared format — both toggles land on the same absolute string, Account's "Last used" drops seconds and the numeric month, and the details "Last backed up" row and v3 history row both equal the helper's output for the server's `created_at`; every expected string is computed in the page by `window.DateFormat` from the real server value |
| `header-account-contrast` | reads the boot theme, opens the avatar dropdown and sweeps all three menu items while it is open, opens Account through the real menu item, sweeps every header and Account text pair, flips the real theme toggle, reopens the dropdown and sweeps its items and the Account pairs again, then opens Settings from the avatar menu, reads `#theme-current`, flips the theme family from the header while Settings stays open, and reads `#theme-current` again | the avatar initials (the seeded subject's, 1-2 characters, still 32px round), the brand title, the Activity button, all three dropdown menu items (measured while the dropdown is open), both Account section titles ("Devices" and "Server data"), both seeded device rows' names and meta, the description note and the restore note (the `/backup/.` line) as separate pairs, the This device pill, labels, Revoke, the copy link and Delete all server data buttons, Sign out — clear 4.5:1 in BOTH themes (the icon-only theme toggle clears the 3:1 non-text bar); the audit's "dark avatar ~3.2:1" was the pre-fill-token value and must not return; the Settings theme hint follows the header toggle and matches `Theme.name(Theme.get())` both when Settings opens and after the family flips |
| `phone-import` | `HARNESS_PHONE_IMPORT=1`: imports from the Projects card, imports again, then backs up a new local file from this PC | the button is only on the import folder's card, a run reports progress and its result, the server holds one version per phone file with its sha (also after the second run), the card counts move, and the backup leaves `missing_count` at 0 |
| `web-photo` | `web: true`, phone viewport: opens a JPG on the web page, steps with Previous and Next through the folder, opens HTML and SVG content named `.jpg`, goes up through the breadcrumb, swipes a photo, steps onto a HEIC file, opens a photo far down the list, opens the HEIC file again with faked HEIC support (first with its own bytes, then with a JPG address), opens a text file, reloads a photo page, and opens the photo in a one-photo folder | the image loads the listed version with the server's bytes under the page CSP, the count and the disabled ends are right, other content shows the error, runs nothing and answers 415, one Back returns to the list and scrolls to the last row, a HEIC file that the browser cannot show gives the HEIC message and no preview request, the preview route answers `image/heic` with the server's bytes, with faked support the page asks once for the listed version and a decoded picture fits its box on a short screen, leaving that page takes the HEIC source out of its picture, a text file page has no photo parts, a direct load still gets the step buttons, no loading line stays after a photo loads, after a Next tap the picture panel is at the top of the viewport and Next has focus, a swipe steps to the next photo, a first open and a reload leave the page at the top with the focus on the heading, a step onto the last photo puts focus on Previous, and a one-photo folder shows no step buttons |
| `web-video` | `web: true`, phone viewport: opens Live Photos (a clip with the photo extension in its name, one without, none, and a broken one) and plays the motion with a tap and with the button, opens MOV and MP4 videos, a broken video and HTML content named `.mp4`, opens a HEIC photo that has a clip and one that has a broken clip, opens the HEIC photo with the metadata event held back and then loses its connection, steps onto it with Next and with Previous on a short screen, holds the Live listing back past a page change and past an error, answers Delete with 500 and 503 on a video page, holds the Live listing back past a delete answered 503, and fakes a lost connection | the clip is the listed version and the server gives its bytes and ranges, the motion is muted and idle until a tap, a second tap stops it, one button click toggles once, the natural end puts the still back, nothing covers the still or takes its long press, leaving a page takes the source out of its video, a photo with no clip has no motion parts, a broken clip or video shows its message, and a video has a player that waits for the user; the button reads `Loading…` until the motion plays and a second tap then stops, the button sits above the picture, centred, and never covers it, the note sits at the top centre of the picture, the video leaves no empty box, a Delete answered 500 shows a banner and keeps the video, one answered 503 takes its source away, a HEIC photo that cannot show gets the clip as its picture (metadata only, no download of the still, the button between the note and the video, the video named with the file path and not hidden from screen readers) and plays it, before the metadata arrives there is no button and a click does nothing, a lost connection on that page takes the clip away and says so, a step onto that page puts the step buttons at the top and an open from the list does not scroll, a HEIC photo with a broken clip says that the motion cannot play and has no motion parts, a late listing attaches nothing, an error that empties the page takes the source out of its video, and a lost connection says so and keeps Download |
| `web-browse` | `web: true`, mostly phone viewport: changes the sort order on the top of a folder and in a day folder, reloads, opens the Live Photos, Photos and Videos lists (the first from a `files` route cut into pages of 2), steps and goes Back from files of a list, deletes a version (faked) and a file, fails a list with 500, opens unknown kinds in the address and a folder with no video | the newest day is first by default, the order is kept after a reload and the step buttons follow it, the lists hold the right files from every page and match the server, a Live Photo clip is not a video, Previous, Next, Back and a delete stay in the list, Back scrolls to the row, a step to a video keeps the step buttons on screen and in focus, the file list is read once for the type lists and again after the folder page, a failed read is not kept, a type list has the same top as By day (heading, then the view buttons), a folder top has its path, Sort is above the rows and Rename and Delete from server are below them, the view buttons are in one line on a phone and on a desktop, a failed list keeps the view buttons, the date of a folder wins over the file time, equal times sort by the number in the name, a missing file says so, a new order on a type list reaches the steps of a day folder, a delete with a lost reply reads the file list again, and no page scrolls sideways |
| `media-preview` | writes recorded H.264 clips and JPGs, one video over 60 MiB, into Documents: previews a video, a JPG and a HEIC Live Photo, a JPG with no clip and a broken video; then moves the video and one clip to cloud only and previews them again | the video plays from a `cbmedia:` address with no temporary copy, the motion plays muted only after a press, a broken video says so, a cloud file plays from one temporary copy with the server's bytes, and close removes it |
| `web-folder-actions` | `web: true`, phone viewport: opens a day folder of Camera, then the top, opens and cancels the delete, opens the empty folder, deletes Camera with the typed name, opens Rename and Delete on Papers, types the names of two folders with quotes and deletes one, then Delete all my data and Revoke | only the top of a backup folder (also an empty one) has Rename and Delete from server, the delete names the folder and its file count, each dialog has its title, text and input label, OK stays disabled until the exact name (also after a reopen; curly and straight quotes match each other), the server drops only the confirmed folders, the empty state and the Manage panel do not touch (phone and 1280, where the buttons stay in the rail), Rename opens ready, and a dialog with no input is not left disabled |
| `web-delete-warning` | `web: true`, phone viewport: opens and cancels the file and version delete dialogs of the `Warnings` files and reads their titles and warning boxes | a file that only phone import added gets the conditional warning, a file that a computer sent a version of gets the computer warning, a missing file (`gone.txt`, its file delete and its version 1) and an older version get none, and Cancel leaves the files on the server |
| `web-version-checklist` | `web: true`, phone viewport, `HARNESS_VERSIONS_CHECKLIST=1`: checks the Versions panel of `single.txt`, selects rows and uses select-all on `many.txt`, reads each bulk dialog and cancels it, checks the missing file dialog, fails the second delete of `partial.txt` with a 500, moves two versions of `many.txt`, then selects every version of `allsel.txt` and confirms, checking the phone (390), narrow (320) and desktop (1280) layouts | a one-version file has no checklist and keeps its single Delete, the select-all label and count are right, select-all skips the current row, the box is checked/indeterminate as the rows change, the dialog names the count, file, what stays and the computer/all-selected warnings, Cancel leaves the server untouched, a partial failure reloads and names how many moved before the HTTP 500, a normal move leaves the expected versions, and the whole-file move goes back to the folder with the toast while another file stays live |
| `delete-warning` | `HARNESS_DELETE_WARNINGS=1`: opens Documents, writes the matching local copies, opens and cancels the file and version delete dialogs of `warn-phone.txt`, `warn-mixed.txt`, `warn-computer.txt` | a file whose versions all came from `phone import` gets the conditional warning, a mixed file and a computer file keep the computer warning, an older version gets none, and Cancel leaves all six versions on the server |
| `web-day-browse` | `web: true`, phone viewport, `HARNESS_DAY_EXTRAS=1`: reads the month headings of Camera and jumps to months with the month chips, focuses and clicks a day row, opens days, steps across days with the buttons and with touch events, deletes two files from a day, opens files from Search and from unknown day addresses, signs out | days have readable names under month headings that follow the sort, the jump scrolls to its month, puts the focus on the heading and marks its chip, a row is tappable and has its focus ring across its width, a day shows its photos, videos and clips with no photo (not `Live`, `Video` or clips of a photo), Previous and Next cross days with a count for each day, only a flat one-finger swipe of 60 px or more, under 800 ms, away from the screen edges and the video controls steps, a delete returns to the day, and the folder top returns to the day once and not after a sign-out; the folder top path is `Folders` and the folder name, and a day page path adds the day; in day browsing the step row has the day over the count, and the line under the heading has the day with or without a step row; a kept file list that lacks the file is read once more; a step onto a file that is gone gives Back and a new list; and a failed video takes a swipe anywhere in its box |
| `server-folders` | `HARNESS_PHONE_FOLDERS=1`: opens Projects, expands one day and its `Live`, redraws, opens a day, searches for the other day, opens it from the result and deletes its photo | a server-only parent is a `Cloud only` folder row, each level of the open tree is 20 px further in with its 16x16 arrow in the body text colour visible and the actions on one right edge, two folders with one name expand one by one, a search keeps the folder and offers no backup, a name click clears the search, and the delete confirm has only the base sentence and the server answers 404; then both days open, sorted by Size and Modified in both directions | and the top-level day rows read in the order worked out from the files: a folder sorts by the sum of the sizes and the newest date inside it |
| `download-folder` | `HARNESS_PHONE_FOLDERS=1`: downloads one server-only day from its folder, then starts the rest from the top, holds the first file, leaves and reopens the folder, cancels, and downloads again | the button counts the files of the view, the list dialog names the size and place, only that day is written with the server's bytes and one version each, the reopened folder shows the progress, Cancel stops after the held file, and the next run gets the rest with no `.cbtmp-` file; the downloaded day and `Live` folders read `Backed up`, a changed file in `Live` turns its day to changes not backed up, and a new file turns the other day to not backed up yet |
| `download-list` | 61 server-only files in `list-set`, then a 62nd added after the view loaded: opens `Download 61 files`, scrolls the list, searches `NEEDLE` and `zzz`, clicks Cancel, opens it again, searches, clicks the clear button, searches, presses Escape twice with real keys, opens it again and downloads | the dialog lists all 62 files, the late one too; the list scrolls to its last row; search changes only the rows shown and the count line, and the button still reads `Download 62 files`; Cancel writes nothing and starts no job; a new dialog has an empty search; the clear button shows only with text and gives back every row and the focus; the first Escape empties the search and keeps the dialog, the second closes it; all 62 files are written with their content |
| `download-newer` | backs up Documents, puts newer server versions (`putServerFile` with `mtimeMs`) on base-backed `notes/todo.md` and legacy `readme.txt` (no `serverSha256`), edits `versions.txt` locally, opens the list from the card's `Download newer files` button and cancels, edits the listed legacy `readme.txt` to unlisted content and downloads, restores it and downloads the legacy entry, holds a download of a deleted `notes/long name with spaces.doc.txt` with a `stall` rule, downloads clean newer files, sets a local/server conflict on the long-name file plus a newer `todo.md`, holds a mid-job edit of `todo.md`, cancels a held `readme.txt` replacement and retries | the card says `Newer on server · 2 files` (warn) and the button opens the modal listing only cloud-only and newer files with `Newer on server` tags, the exact summary and order, and no outdated or conflict rows; Cancel changes no local bytes, server records or index; the unlisted edit fails `local_changed` with `The file changed on this PC during the download. It was not changed.` while the other files succeed and nothing is uploaded; a local file deleted during a held download fails `local_changed` and stays absent; clean confirms write bytes and mtime within 1 ms, update the index base and clear `pendingRestore` with no server version, `.cbtmp-` file or upload; the conflict file is excluded; a mid-job edit fails `local_changed` and keeps the old base; Cancel preserves the old bytes and base with one closed connection, and the retry succeeds; the legacy entry is replaced and its index base set |
| `cancel-download` | a server-only 300 KiB file whose response stalls after 64 KiB (`stall` rule): clicks the cloud icon of its row, waits for `Cancel` and `Downloading…`, clicks Cancel, downloads it again with no stall; then opens a folder of three files stalled on the second, clicks Download and Cancel in the bar, and runs it again | the row turns to `Cancel` (title `Cancel download`) and back with the toast `Download cancelled` and no red toast, the fake counts one closed download connection well before the 25 s stall ends, no file and no `.cbtmp-` name stays on the PC, the server record is unchanged, the plain download matches the server sha and drops the cloud icon; the bar says `Cancelled. 1 of 3 downloaded.` at once, the job record reads `done` 1, `failed` 0 and no failures, only the finished file exists, and the rerun gets the other two; Cancel clicks on the row repeat until the row takes one, as the row ignores a click in its first 400 ms |
| `backup-failure-notice` | `HARNESS_FAST_RETRY=1`: auto-backup on, fails two uploads of `notify.txt`, turns the Notifications switch off in Settings, fails two uploads of `notify2.txt` | two failed runs give one notice that names the folder, the recovery gives no second one, the switch is saved to the config and read back, and with it off two failed runs give no notice |
| `update-settings` | `HARNESS_FAKE_UPDATER=1`: opens Settings, About tab, checks for updates, downloads and installs the fake 9.9.9, then closes and reopens Settings | the version and the idle text show first; Check offers 9.9.9; the percent passes 50%; Install writes `update-install.json`; the ready state survives a reopen |
| `about-page` | `HARNESS_TRAY_PROBE=1`, `HARNESS_FAKE_UPDATER=1`: opens About from the application menu, uses each link and Show log, runs Check for Updates and Settings from the menu, then closes the window and opens About again, then signs out and opens About | the version is the package version; the URLs in `opened-links.log` are the fixed ones; the shown file is `userdata/logs/main.log` with no token or path; one check; a menu item with no window opens one on About; signed out, no update button, and Back shows the sign-in card |
| `window-state` | `HARNESS_TRAY_PROBE=1`, `keepAlive`: picks the Paper Violet theme, closes the window, opens it from the tray handler, closes it again | `window-state.json` holds the size and `#f7f5f0`; the next window has that size and colour and is visible; one still-running notice in `notifications.log` |
| `text-context-menu` | right-clicks the server address field with real mouse events | the logged menu has `cut`, `copy`, `paste` and `selectAll` |
| `quit-warning` | `HARNESS_TRAY_PROBE=1`, `HARNESS_FAKE_UPDATER=1`, `keepAlive`: chooses Quit on close, holds one upload open, then installs an update, closes the window and uses Quit in the menu | each asks once with its kind; a no installs nothing and keeps the window; a yes writes `update-install.json` and ends the process |
| `narrow-window` | `HARNESS_WINDOW=320x400`: visits every view and dialog; `HARNESS_TRAY_PROBE=1`, `keepAlive` for the close card | no sideways scroll; no dialog or button leaves the window; the header is one row; the three update buttons are in view; the download list has 80 px or more and shows its first file |
| `update-prompt` | `HARNESS_FAKE_UPDATER=1`, `HARNESS_UPDATE_PROMPT=1`, `HARNESS_REMIND_MS=4000`: waits for the dialog, answers "Remind me later", then "Don't ask again", then changes `<root>/update-offer.json`, answers "Update", revokes its own device with the dialog open, signs in again and answers "Update" | the dialog opens with no click for 9.9.9 over 0.1.0; later is saved in `config.json` with a time at most 4 s ahead and no question follows the next checks; it asks again after that time; a skipped version is not asked again; a newer version is; without install, Update writes `release-page.json`; an expired sign-in closes the dialog, and the next sign-in asks again; with install, `update-install.json` names the version the feed has at the click, not the one in the dialog |
| `newer-server-conflict` | backs up Documents, writes a newer `notes/todo.md` on the server, scans changes, downloads it from the row, edits `readme.txt` and `versions.txt` locally with newer server versions, backs up each, and resolves the conflicts keep-local then use-server | a newer server file is offer-only (card `Newer on server · 1 file` in `warn`, nothing uploaded, local bytes and index base unchanged until the download click, then local bytes and server `mtime_ms` match the server); a two-sided edit stops the backup with the toast `1 file changed here and on the server`, card `Conflict · 1 file changed here and on the server` in `warn`, unchanged server current/count and local bytes, and the index keeps the baseline base; the modal shows the local size and Modified date, the server version, size and Modified date, labels both `On this PC` and `On the server`, and offers `Keep this PC's version` and `Use the server version`; keep-local uploads this PC's version as the new current and keeps the old server version in history; use-server restores the server version locally with its mtime, keeps the local edit as a version, and updates the index base with no `pendingRestore` |

### Tray probe

The tray icon cannot be shown under xvfb. A flow with `keepAlive: true` sets
`HARNESS_TRAY_PROBE=1`, and the harness then polls `<root>/tray-probe.json`
every 250 ms. Writing `{ "action": "open" | "quit", "nonce": 1 }` makes the
harness call the same handler the tray menu uses and write
`<root>/tray-probe-result.json` with that nonce. Writing
`{ "action": "tooltip", "nonce": 1 }` is read-only: the harness answers with
the text the app last computed for the tray (the `trayTooltip` handler), with
no tray host and no app handler called; the result carries `text`. This is the
recorded Definition-of-Done exception; Jest pins the Menu wiring in
`main-app.test.js`.

The harness also passes `keepAliveWithoutTray: true`, because a headless host
has no tray host: the real app quits when it has no tray (an app with no window
and no Quit is a bug), while the harness keeps the process alive so the probe
can drive the handlers.

`close` closes the window. `menu` clicks the application menu item named by
`label`, also in a submenu. Both answer `{action, nonce, done}` before they act;
`done` is false when there is no window or no such item. `info` is read-only and
also answers `background` (the window colour) and `visible`.

The tray and app icons in `frontend/assets/` come from the drawings in
`scripts/dev/art/`, which are not packaged.

### Stand-ins for dialogs and menus

A native dialog or menu cannot be used under xvfb. The harness appends each
quit or install question to `<root>/quit-asked.log` and answers it from
`<root>/quit-answer.json` (`{"quit": true}`; unreadable means no). It appends
each context-menu template to `<root>/context-menu.log`.

### Stand-ins for the browser and the file manager

Neither opens under xvfb. The harness appends each link URL to
`<root>/opened-links.log` and each shown file to `<root>/shown-items.log`.

### Failure injection

A flow can make the fake server fail on purpose with `<HARNESS_ROOT>/scenario.json`
(written by `t.writeScenario(rules)`, removed by `t.clearScenario()`). The fake
re-reads the file on every request and keeps the use count in memory, so one
rule fires `count` times (default 1) and no new HTTP route is added. The web
harness (`web-run.js`) gives the fake server the same `<HARNESS_ROOT>/scenario.json`.

```json
{
  "rules": [
    {
      "match": { "route": "put-file-content", "path": "smoke-quota.txt" },
      "count": 1,
      "action": { "type": "respond", "status": 507, "error": "insufficient storage" }
    }
  ]
}
```

`match` may name `route`, `path` and, for `get-file-content` and
`delete-version`, `version_id`; every field that is present must match. Routes
are `put-file-content`, `get-file-content`, `get-file`, `delete-account-data`,
`get-folders`, `list-files` (the paginated file list of one folder, which the
card scan reads) and `delete-version` (a version delete, with the version id in
`version_id`).

| `action.type` | Fields | Effect |
|---|---|---|
| `respond` | `status`, `error` | answers `status` with `{error}` and changes no state; on PUT it runs before `addVersion` |
| `reset` | — | reads the whole body, then destroys the socket (the client sees a network error, not a response) |
| `delay` | `ms` | writes `scenario.json.hit`, waits `ms` (capped at 30 s) after the body is read, then serves normally; used to hold an upload open while a flow rewrites the file. The hit file proves the server holds the request body |
| `corrupt` | — | answers the download with the body's middle byte flipped |
| `hideVersions` | `ids` | removes those ids from the `versions` array of `get-file`; `file.current` is untouched |

A missing or unparseable scenario file means "no rules, serve normally". A rule
that names an impossible status (or an unknown action) is ignored and the
request is served normally; the scenario channel never crashes the harness.


### Token model

The fake server holds two devices: `harness-pc` (`consts.TOKEN`) and
`old-laptop` (`consts.OLD_LAPTOP_TOKEN`). A request is authorised by membership
in the live token set; a revoked token is simply removed from it. The first
harness sign-in receives `TOKEN`, and every later sign-in calls the fake's
`issueToken()`, which mints a random token and a new device session. That
mirrors the real `POST device/token` closely enough: here a session is a device
row, so the real server's session id and the device id are one value.
`issueToken` is a factory member only, never an HTTP route.

Revoking a device removes its token. `POST auth/logout` revokes the caller's own
token and removes that device row, as the real server deletes the session it
named. The auth flows therefore prove the negative case (old token 401) as well
as the positive one (current token 200).

### Negative checks

Every flow must be shown to fail. Mutate, run the flow, confirm the named
assert fires, revert. All of these are recorded here.

| Flow | Mutation | Expected failure |
|---|---|---|
| `web-version-checklist` | `backend/internal/web/static/app.js`: remove the `if (vid === current.id) { return; }` skip in the select-all handler | `timed out waiting for: (document.querySelector('#view .vselcount') || {}).textContent === "4 selected"` |
| `web-version-checklist` | `backend/internal/web/static/app.js`: remove `showBanner(bulkPartialMessage(err, done, count));` from the `bulkDeleteVersions` catch | `timed out waiting for: (document.querySelector('#view .banner p') || {}).textContent === "Moved 1 of 2 versions to the bin. Then the server answered HTTP 500."` |
| `web-version-checklist` | `frontend/scripts/dev/fake-server.js`: return `kind: 'version'` unconditionally on version delete | `timed out waiting for: location.hash === "#/f/12?dir="` |
| `backup` | return the wrong sha for the empty file in the fake | `smoke-empty.bin sha is …` |
| `preview` | make the engine return an empty preview buffer | `preview text is "", expected "12 bytes txt"` |
| `preview` | force `version_not_found` from the engine | `preview showed an error: "…Could not find this version on the server."` |
| `restore` | skip the upload after the local write | `readme.txt has 3 versions on the server, expected 4` |
| `restore` | remove the `pendingRestore` delete after upload | `timed out waiting for index pendingRestore[readme.txt] to clear` |
| `download` | write a 0-byte file instead of the downloaded bytes | `local server only.txt is "", expected "This file is on the server, not on this PC.\n"` |
| `move-to-cloud` | upload nothing, only unlink the local file | `GET smoke-move.txt answered 404` |
| `delete-cloud` | show the toast without calling `API.deleteFile` | `GET readme.txt answered 200, expected 404` |
| `revoke-device` | return from `revoke` before `API.revokeDevice` | `timed out waiting for the server to drop old-laptop` |
| `signout-signin` | make `signOut` skip `postLogout` | `session with the signed-out token answered 200, expected 401` |
| `signout-signin` | make `fakeSignIn` always return `TOKEN` | `timed out waiting for: (() => { … dashboard … })()` (the revoked token cannot serve the session) |
| `quota-507` | create the version before answering the 507 in the fake | `GET smoke-quota.txt answered 200 after a 507, expected 404` |
| `version-gone-restore` | save a `pendingRestore` marker before `pickTarget` | `timed out waiting for index pendingRestore[readme.txt] to clear` |
| `checksum-mismatch-download` | remove the temp-file `unlink` in `restoreUnlocked` | `restore temp file left behind: …/.readme.txt.cbtmp-…` |
| `checksum-mismatch-download` | remove the download sha check in `download()` | `readme.txt local bytes changed after a corrupt download` |
| `unreachable-mid-restore` | skip the marker save in `uploadWithPendingMarker` | `timed out waiting for index pendingRestore[readme.txt]` |
| `double-click-backup` | remove the synchronous `btn.disabled = true` in `backupNow` | `the backup button delivered 2 clicks, expected 1` |
| `large-file` | drop the first PUT chunk in the fake's `readBody` | `timed out waiting for: (Array.from(document.querySelectorAll('#file-list li.file-item')).find(…).querySelector('.backup-status.done')` |
| `empty-folder` | drop dir entries from the fake's scan batch | `smoke-empty-folder is not in the server dirs list` |
| `folder-status` | derive the folder mark from the folder's own dir row only | `timed out waiting for: … .querySelector('.backup-status.done')` (the seeded `notes` dir row is not live until a backup) |
| `file-status-words` | revert `.backup-status.local-only` to `var(--color-border)` | `not-backed-up mark contrast is 1.47:1, expected at least 3:1` (the harness runs the light theme; dark reads 1.31:1) |
| `file-status-words` | restore the cloud-only name dimming (`opacity: 0.6`, `.file-name` back in the selector) | `timed out waiting for: … getComputedStyle(a).color === getComputedStyle(b).color` |
| `file-status-words` | drop `buildStatusText` from the row builders | `timed out waiting for: … el.textContent !== "Backed up" …` (`waitRowStatusText`) |
| `file-status-words` | set `STATUS_VIEWS.outdated.text` to `''` | `timed out waiting for: … el.textContent !== "Out of date" …` |
| `file-status-words` | build the slot as `make('button', …, { type: 'button', tabindex: '-1' })` again | `status slot is a BUTTON, expected SPAN` |
| `file-status-words` | restore `opacity: 0.35` on `.file-info-btn` | `details button at rest contrast is 1.67:1, expected at least 3:1` |
| `file-status-words` | drop the `aria-label` from `buildStatusSlot` | `timed out waiting for: … .querySelector('.backup-status[aria-label="Backed up"]')` (Jest `expectStatusMark` also fails) |
| `file-status-words` | make the engine's `_skipSet` return an empty set | `timed out waiting for: … classList.contains("skipped-file")` — the engine also reports no skipped path, so the row never turns skipped. The upload-side skip is guarded separately: see the next row. |
| `file-status-words` | make the fake server answer 200 to `get-file` for a path it does not hold | `GET smoke-status.txt answered 200, expected 404 (skipped)` |
| `file-status-words` | make the `notes` tree toggle listener a no-op | `timed out waiting for: … !row.closest('.tree-children.hidden')` |
| `file-status-words` | shrink the `.file-actions` first track to `40px` (clips the word) | `timed out waiting for: … el.scrollWidth <= el.clientWidth + 1` (the clip check rejects the cut word) |
| `file-status-words` | restore `.file-item.skipped-file { opacity: 0.45 }` | `skipped word contrast is 1.96:1, expected at least 4.5:1` (Jest `F2c` also fails: `Expected pattern: not /\.file-item\.skipped-file\s*\{[^}]*opacity/`) |
| `file-status-words` | remove `.file-status-text.local-only { color: var(--color-text) }` | Jest `F2c`: `Expected pattern: /\.file-status-text\.local-only\s*\{[^}]*color:\s*var\(--color-text\)/` |
| `file-status-words` | set `.file-status-text.outdated` to `var(--color-muted)` | Jest `F2c`: `Expected pattern: /\.file-status-text\.outdated\s*\{[^}]*color:\s*var\(--color-warning\)/` (the flow's contrast still passes: muted is darker than warning) |
| `auto-backup-off` | remove the `enabled` check from the scheduler's event and pump gates | `GET auto-off.txt answered 200 after 15 s with auto-backup off` |
| `auto-backup` | make the scheduler's `onEvent` return before it debounces | `timed out waiting for 1 version(s) of auto-dash.txt` |
| `auto-backup` | ignore the rerun flag when a run finishes | `timed out waiting for 2 version(s) of auto-rerun.txt` |
| `auto-backup` | make `_skipSet` return an empty set | `skipped auto-skip.txt answered 200, expected 404` |
| `auto-backup` | remove the engine's in-flight `_runs` dedupe | `manual Backup made 2 scanning runs, expected 1` |
| `auto-backup-second-folder` | make the fake server share one tree for every folder | `second-folder.txt answered 200 in Documents, expected 404` |
| `auto-backup-second-folder` | return only the first linked folder from the scheduler's `linkedFolders()` | `timed out waiting for second-folder.txt to upload to Projects` |
| `background-backup` | make `keepsRunning()` return false (drop keep-alive/tray) | `the harness quit after its window closed` |
| `background-backup` | make `trayOpen` a no-op | `timed out waiting for the reopened window to show the dashboard` |
| `background-backup` | make `trayQuit` a no-op | `the harness did not exit after the tray Quit handler` |
| `background-backup` Jest | make `keepsRunning()` ignore `keepAliveWithoutTray` (`keepAlive && tray !== null`) | `keepAliveWithoutTray keeps the app alive with no tray host` — `Expected number of calls: 0, Received number of calls: 1` |
| `main.js` Jest W9 | drop `{ keepAlive: true }` from the shipped entry | `W9: only starts the app module, with keep-alive on` — `Expected pattern: /startApp\(\s*electron\s*,\s*\{\s*keepAlive:\s*true\s*\}\s*\)/` |
| `auto-backup-migrate` | force `held = true` in the scheduler's settings handler | `timed out waiting for the pre-boot file on the server` |
| `main-scheduler` Jest | force `held = true` in the scheduler's settings handler | `S2: the migration hold queues the catch-up until the settings commit` — `Expected: 7` |
| `main-scheduler` Jest | emit `watch_failed` on every failed watch retry | `S19: one watch_failed per failure streak, reset by a successful watch` — `Expected length: 1, Received length: 2` |
| `auto-backup-migrate` | return from `migrateAutoBackup` when the legacy key is absent | `timed out waiting for the migrated, on setting` |
| `auto-backup-setting` | make the toggle handler write `localStorage` only (drop `setSettings`) | `GET settings-on.txt answered 404` (flow removed in DR-2 slice 1b) |
| `version-current` | mark the first row instead of `file.current` (`isCurrent = v.id === data.versions[0].id`) | `timed out waiting for:` the hidden-current poll (it requires zero pills while a first-row mark paints v1) |
| `version-current` | drop the `if (!isCurrent)` guard so the current row offers Restore again | `timed out waiting for:` the first current-row poll (`!row.querySelector('.version-restore-btn')`) |
| `version-current` | make `isCurrent` true for every row | `timed out waiting for:` the first current-row poll (`pills.length !== 1` never turns true) |
| `version-current` | remove the `version-current` pill append | `timed out waiting for:` the first pill poll (`pills.length !== 1`) |
| `version-current` | relabel the pill to `Latest` | `timed out waiting for:` the first pill poll (`pill.textContent !== 'Current'`) |
| `version-current` | build the pill as `make('button', …)` | `timed out waiting for:` the first pill poll (`pill.tagName !== 'SPAN'`) |
| `version-current` | set `.version-current { color: var(--color-border) }` | `current version pill contrast is 1.47:1, expected at least 4.5:1` |
| `version-current` | make `deleteVersion` skip `reloadVersionList` | `timed out waiting for:` the post-bin DOM poll (the stale list still shows the binned v4) |
| `version-current` | skip `API.deleteVersion` in the renderer but still toast (a synthetic ok response) | `timed out waiting for readme.txt to have 3 versions after the bin` |
| `version-current` | make the fake's version-delete answer 200 without splicing the version out | `timed out waiting for readme.txt to have 3 versions after the bin` |
| `version-current` | make the fake's version-delete leave `file.current` pointing at the removed id | `server current after the bin is id 19, expected v3 (id 3)` (ids differ per run) |
| `date-format` | `account.js`: back to `'Last used ' + new Date(d.last_used_at).toLocaleString()` | `old-laptop "Last used" reads "Last used 08/12/2026, 02:59:45", expected "Last used 8 Dec 2026, 02:59"` |
| `date-format` | `history.js`: toggle and `title` back to `ts.toLocaleString()` | `timed out waiting for:` the `server only.txt` absolute poll ending `…querySelector('.history-item-time').textContent === "9 Dec 2026, 02:59"` |
| `date-format` | `dashboard.js`: `absLabel` back to `new Date(ms).toLocaleString()` | `the card time toggle shows "09/12/2026, 03:00:16", expected "9 Dec 2026, 03:00"` |
| `date-format` | `files.js`: `formatDate` back to a bare `toLocaleString()` body | `"Last backed up" reads "09/12/2026, 03:00:23", expected "9 Dec 2026, 03:00"` |
| `date-format` | drop `<script src="date-format.js">` from `index.html` | `timed out waiting for: document.querySelector('.folder-card')`; Jest `U7` also fails: `the page loads exactly the fourteen listed scripts, in order` (`Expected` holds `date-format.js`, `Received` does not) |
| Jest DF4 | remove the ≥30-day fallback from `date-format.js` (`return days + 'd ago'`) | `DF4: at 30 days the absolute form takes over` — `Expected: "9 Nov 2026, 03:00", Received: "30d ago"`; `D11b` and `A14` also fire (`Received: <button class="rel-time-btn" …>45d ago</button>` / `Expected: "25 Oct 2026, 04:00", Received: "45d ago"`) |
| Jest DF2 | add `second: '2-digit'` to the helper's options | `DF2: is exactly the one options-based format` — `Expected: "14 Nov 2023, 17:13", Received: "14 Nov 2023, 17:13:20"` |
| Jest DF5 | restore a local `_relativeTime` in `history.js` with the old `toLocaleDateString` fallback | `DF5: no renderer source but the owner and the retry clock formats a date itself` — `Expected` `["history.js", false]`, `Received` `["history.js", true]` |
| Jest DF5 | `dashboard.js`: `absLabel` back to the old inline `toLocaleString(undefined, {…})` options | `DF5: no renderer source but the owner and the retry clock formats a date itself` — `Expected` `["dashboard.js", false]`, `Received` `["dashboard.js", true]` |
| Jest A14 | unscoped the cursor back onto the base rule (`styles.css`: `.history-item-time { cursor: pointer; … }`) | `A14: an activity time older than 30 days is plain text with no toggle` — `Expected pattern: not /\.history-item-time\s*\{[^}]*cursor\s*:\s*pointer/` |
| Jest DF3b | changed the minute boundary from `< 60` to `<= 60` (`date-format.js`) | `DF3b: each unit boundary rounds down exactly…` — `Expected: "1m ago", Received: "just now"` at `relativeTime(now - 60_000)` |
| `narrow-layout` (560x520) | remove the `@media (max-width: 700px)` folder-card rule | `card 0 body is crushed to 0 px` |
| `narrow-layout` (320x520) | remove the `@media (max-width: 400px)` device rule | `device row 1 meta runs under the Revoke button` |
| `narrow-layout` (320x520) | remove the `@media (max-width: 400px)` summary rule | `summary stats overflow: 338 > 197` |
| `ui-alignment` | re-pin `.backup-history-item > .version-badge-group` to `1 / 2` in `styles.css` | `badge group gridColumnStart is 2, expected 1` |
| `ui-alignment` | remove `.backup-history-item > .version-badge-group { grid-area: 1 / 1 }` | `badge group gridColumnStart is auto, expected 1`; Jest `V8`: `Expected pattern: /\.backup-history-item\s*>\s*\.version-badge-group\s*\{[^}]*grid-area\s*:\s*1\s*\/\s*1/` |
| Jest `V8` | restore the light `--color-success` to `#059669` | `Expected pattern: /html\[data-theme="light"\]\s*\{[^}]*--color-success\s*:\s*#047857/` |
| `dashboard-live-state` | make `folderLiveLine` return `null` for every record | `timed out waiting for the Documents running live line with counts` |
| `dashboard-live-state` | remove the `emit(id, 'done')` from the scheduler's `applyResult` | `timed out waiting for the boot catch-up to settle` |
| `dashboard-live-state` | remove the `scheduleTerminalReload()` call in `dashboard.js`'s scheduler listener | `timed out waiting for the Projects card to report 1 file` |
| `dashboard-live-state` | make `folderLiveLine` return `'Backed up · 14:32'` for `done` | `timed out waiting for the Documents live line to hide on done` |
| `dashboard-live-state` | make `trayTooltipText` return `'Cloud Backup'` for every snapshot | `tooltip read "Cloud Backup", expected "Backing up 2 folders"` |
| `dashboard-live-state` | make the up-to-date branch of `trayTooltipText` return `'Cloud Backup'` | `tooltip read "Cloud Backup", expected "All folders up to date"` |
| `dashboard-live-state` | drop the `9` link from the THIRD_FOLDER config seed in `run.js` | `timed out waiting for: (() => { … })()` (the card's `open-folder-btn`; an unlinked card has none) |
| `dashboard-live-state` | remove the gate-closed `noteQueued` emit (the `enqueue` call site and the `pump` sweep) | `timed out waiting for:` the Notebook card poll for `Waiting to back up` |
| `dashboard-live-state` (alt.) | raise `maxConcurrentFolders` in the scheduler `DEFAULTS` to 8 | `timed out waiting for:` the Notebook card poll for `Waiting to back up` |
| `dashboard-live-state` | drop `retryAt` from the scheduler's error emit in `applyResult` | `timed out waiting for the Documents failed live line with a retry time` |
| `dashboard-live-state` | remove the error branch from `trayTooltipText` | `tooltip read "Cloud Backup", expected "Last error in files"` |
| `dashboard-live-state` | remove the `started && !enabled` 'Auto-backup off' branch from `trayTooltipText` | `tooltip read "All folders up to date", expected "Auto-backup off"` |
| `backup-summary` | `folderCardStatus`: ignore `last_checked_at` and the age (any `last_backup_at` is `Up to date`) | `Documents says {"words":"Up to date","tone":"ok",…}` |
| `backup-summary` | `folderCardStatus`: drop the `error` / `watch_failed` branch | `timed out waiting for:` the Documents card poll for `Backup failed` |
| `backup-summary` | fake server: count a `complete` scan without `clean` as a check | `a run with a file error counts as a check: <ms>` |
| `web-app-download` | `app.js` `appendAppPanel`: the path prefix to `/backup/api/release/files/` | `with folders: the hrefs are ["/backup/api/release/files/CloudBackup-9.9.9-win-setup.exe","/backup/api/release/files/CloudBackup-9.9.9-mac.dmg"]` |
| `web-app-download` | `app.js` `appendAppPanel`: drop the `goToAppPanel()` call for `appWanted` | `timed out waiting for: location.hash === '#/' && document.activeElement.id === 'appTitle'` |
| `web-app-download` | `app.js`: remove the startup `releases/latest` fetch | `timed out waiting for: !document.getElementById('appLink').hidden` |
| `web-folders-status` | fake server: count a `complete` scan without `clean` as a check | `after a run with errors, Papers reads "PapersFiles1Size2 BLast backupChecked just nowNewest fileSun 27 Dec 2026"` |
| `web-folders-status` | `app.js` `backupStatus`: ignore `last_checked_at` | `Phone photos reads {"text":"Phone photosFiles63Size202.9 KiBLast backupLast upload just nowNewest fileSun 27 Dec 2026","backup":"Last upload just now","newest":"Sun 27 Dec 2026","warn":[],"b …` |
| `web-folders-status` | `app.js` `filterMedia`: keep every file for `missing` | `the missing list is ["IMG_0004.JPG.MOV","IMG_0004.JPG","IMG_0005.JPG","VID_0002.MP4","VID_0001.MOV","IMG_0003.MOV","IMG_0003.JPG","BURST_10.JPG","BURST_2.JPG","IMG_0002.JPG","IMG_0001.JPG.MO …` |
| `web-folders-status` | `app.js` `renderLedgerRows`: the warning chip uses `missing_count` | `the Camera badges are [["3 not on computer","#/f/8/type?kind=missing"]]` |
| `web-folders-status` | `app.js` `renderTypeInto`: no special count line for `missing` | `timed out waiting for:` `/^2 files not on computer · [\d.]+ (B\|KiB\|MiB)$/.test((document.querySelector('#view .countline') \|\| {}).textContent \|\| '')` |
| `web-folders-status` | fake server: take the newest clean scan, not the newest finished scan | `after a clean run and then errors, Papers reads "PapersFiles1Size2 BLast backupChecked just nowNewest fileSun 27 Dec 2026"` |
| `web-folders-status` | `app.js` `renderLedgerRows` ignores the chip | `Needs attention lists ["Camera","Never used","Old","Papers","Phone photos"]` |
| `web-folders-status` | `app.js` `viewSignIn`: ignore `cb-signed-out` | `timed out waiting for:` `((document.querySelector('#view') \|\| {}).textContent \|\| '').startsWith('You are signed out.')` |
| `web-folders-status` | `app.js` `heroBlock`: the all-fine title says `checked in the last 7 days` | `the summary is "All 5 folders checked in the last 7 days.", expected "All 5 folders checked or updated in the last 7 days."` |
| `start-at-login` | `ipc.js`: remove the `loginItem.set` call | `timed out waiting for login-item.json to say true` |
| `update-settings` | `settings.js`: make `renderUpdate` return early | `timed out waiting for: document.getElementById('update-status').textContent === 'Check for the newest version.'` |
| `about-page` | `settings.js`: remove the signed-out branch in `hide()` | `timed out waiting for:` the visible `sign-in-btn`, after Back |
| `about-page` | `renderer/app.js`: remove `if (canNavigate) await openPending();` | `timed out waiting for the new window to open on About` |
| `about-page` | `main/app-info.js`: remove `repo` from `appInfo` | `timed out waiting for:` the `about-source-hint` text |
| `window-state` | `main/app.js`: replace `...windowState.options()` with 1024x768 | `reopened 1024x768, expected 900x640` |
| `text-context-menu` | `main/app.js`: remove the `context-menu` listener | `timed out waiting for a line in context-menu.log` |
| `quit-warning` | `main/engine.js`: make `transferKinds` return both false | `timed out waiting for the question install` |
| `narrow-window` | `styles.css`: remove `.app-header { flex-wrap: wrap; }` from the narrow-window fixes | `update dialog: the page scrolls sideways: 335 > 305` |
| `narrow-window` | `styles.css`: remove `position: sticky;` from `.update-dialog-actions` | `update dialog buttons not in view:` |
| `update-prompt` | `update-prompt.js` (main) `onState`: remove the `skip === version` return | `the dialog came back after "Don't ask again"` |
| `update-prompt` | `update-prompt.js` (renderer) `init`: remove the `onAuthExpired` line | `timed out waiting for: !document.getElementById('update-dialog')` |
| `update-prompt` | `app.js` `onAuthExpired`: remove the `updatePrompt.pending()` call | `timed out waiting for:` the dialog for 9.9.11 after the second sign-in |
| `update-prompt` | `fake-updater.js` `updateNow`: call `download()` in place of the fresh check | `installed "9.9.11", expected 9.9.12` |
| `main-updater` Jest | `updater.js` `NET_ERROR`: also match `CERT_` errors | `errorCodeOf › a bad certificate` — `Expected: "update_failed"`, received `"network"` |
| `main-updater` Jest | `updater.js` `errorCodeOf`: match a bare `401` | `errorCodeOf › 401 in a file name` — `Expected: "update_failed"`, received `"signed_out"` |
| `dashboard-live-state` | `folderCardStatus`: drop the `running` / `queued` branch | `timed out waiting for:` the card poll for `Backing up` |
| `missing-files` | `folderCardStatus`: let `missing_count` change the status | `timed out waiting for:` the card poll for `Checked …` |
| `backup-summary` | `app.js`: do not pass `trackRun` to `createHandlers` | `timed out waiting for:` the Documents card poll for `Backup failed` |
| `backup-summary` | `dashboard.js`: `syncLiveStates` does not read `unclean` | `timed out waiting for:` the Documents card poll for `Backup failed` (after the reload) |
| `backup-summary` | `app.js`: stop and start the scheduler when the window closes | `after a failed run and a new window, the card says {"words":"Checked just now",…}` |
| `backup-summary` | `app.js`: stop and start the scheduler from the second page reload on | `after a failed run and a page reload, the card says {"words":"Checked just now",…}` |
| `backup-summary` | `engine.js`: an `unsupported_name` skip stays clean | `timed out waiting for the run with a left-out name to clear the check` |
| `backup-summary` | `folderCardStatus`: drop `autoBackup === false` from the `Checked` branch | `timed out waiting for folder 7 to say /^Checked …/ (info)` |
| `backup-summary` | `folderCardStatus`: drop `folder.path === null` from the `Checked` branch | `timed out waiting for folder 9 to say /^Checked …/ (info)` |
| `card-changes` | `engine.js`: `countChanges` returns `changed: 0` | `timed out waiting for:` the Docs card poll for `Out of date · 1 file to back up` |
| `card-changes` | `app.js`: drop `changes:` from the tray `getSnapshot` | `timed out waiting for the tray tooltip "Automatic backup is off · 1 file to back up" (last read "Auto-backup off")` |
| `card-changes` | `folderCardStatus`: drop `\|\| !scanned` so a failed scan says `Up to date` | `timed out waiting for the card to leave Up to date after a failed scan` |
| `card-changes` | `scheduler.js`: move the `onFolderChange` call after the `!enabled` return | `timed out waiting for:` the Docs card poll for `Out of date · 1 file to back up` (the auto-off half fails first) |
| `card-changes` (alt.) | `scheduler.js`: call `onFolderChange` only when auto-backup is off | `the card never said Out of date: ["Up to date","Waiting to back up","Backing up","Up to date"]` (the auto-on "before Backing up" assert) |
| `backup-summary` | `renderFolderListError`: keep `_folders` and the overall line | `with no folder list the overall line is {"text":"No folder needs attention","shown":true}` |
| `backup-summary` | `paintCard`: show the last time also when the status says it | `Documents says its upload twice: …` |
| `card-changes` | `dashboard.js` `paintCard`: set `label` back to `'Checked '` | `the Out of date card does not say when it was last checked: "286 B · 5 files · Checked just now"` |
| `backup-summary` | `dashboard.js` `paintCard`: remove the `Checked ` branch from `said` | `Documents says its check twice: {"words":"Checked just now","tone":"info","stats":"… · Last checked just now"}` |
| `backup-summary` | in the flow: one extra `get-folders` before the last click, with the old last rule (no `count`, so it fires once) | `timed out waiting for: document.querySelector('#folder-list').textContent.includes('Could not load folders')`; with `count: 1000` the same run passes |
| `dashboard-live-state` | `liveDetail`: return the whole line | `timed out waiting for the Documents running live line with counts` |
| `missing-files` | `missingLabel`: back to `missing on this PC` | `timed out waiting for:` the attention control poll |
| `start-at-login` | `settings.js`: change the switch hint | `the switch hint reads …` |
| `main-scheduler` Jest | remove `unclean.clear()` from `stop()` | `U13: stop drops every mark` |
| `main-scheduler` Jest | remove the epoch check in `trackRun` | `U14: a manual run that outlives stop() marks nothing, also after a new start` |
| `main-scheduler` Jest | `trackRun`: remove the `isLinked` check | `M10: a failed manual run that ends after the unlink leaves no mark` |
| `main-scheduler` Jest | `trackRun`: never replace the error record | `M1: a good manual run replaces the error record with done` |
| `main-scheduler` Jest | `trackRun`: do not reset `attempts` | `M3: a good manual run starts the retry delays again` |
| `main-scheduler` Jest | `trackRun`: keep the pending retry | `M2: a good manual run cancels the retry and sets the next check` |
| `main-scheduler` Jest | `trackRun`: emit `idle` in place of `done` | `M4: a good manual run starts the failure-notice count again` |
| `main-scheduler` Jest | `trackRun`: ignore the file errors of a `done` run | `M7: a manual run with a file error keeps the error record and the retry` |
| `main-scheduler` Jest | remove `unclean.delete(id)` from `dropFolder` | `U12: an unlink seen by removeFolder drops the mark` |
| `folder-state-text` Jest | `trayTooltipText`: drop `&& !unclean[id]` | `left-out files are no error and never up to date` — received `"All folders up to date"` |
| `folder-state-text` Jest | `trayTooltipText`: ignore failed marks | `a failed mark is an error…` — `Expected: "Last error in Projects"`, received `"Cloud Backup"` |
| `main-ipc` Jest | remove the `done(…)` call in the `catch` of the backup handler | `a run that throws reports its code and still throws` |
| `main-app` Jest | do not pass `trackRun` to `createHandlers` | `a failed manual backup reaches the tray…` — `Expected: "Last error in Documents"`, received `"Cloud Backup"` |
| `renderer-ui` Jest | `syncLiveStates` does not read `unclean` | `a page that starts again reads the failure from the main process` |
| `main-app` Jest | make `startApp` pass a no-op `onState` | `W11: scheduler records reach the tray tooltip…` — `Expected: "Backing up 1 folder"`, received `"Waiting to back up 1 folder"` |
| `main-app` Jest | remove the `trayStatus.update()` after the tray is created | `W11: the tooltip updates as the tray is created…` — `Expected: "Auto-backup off"`, received `"Cloud Backup"` |
| `main-app` Jest | make `stop()` skip `notify('stopped')` | `W11: stop clears the tooltip…` — `Expected: "Cloud Backup"`, received `"Backing up 1 folder"` |
| `main-engine` Jest `H1` | `engine.js`: `CHEAP_HASH_CAP = 100000` | `H1: 201 files that need a hash give ok:false…` — `Expected: false`, received `true` |
| `main-engine` Jest `B2` | `engine.js`: `isBusy` returns `false` | `B2: a running backup makes the folder busy…` — `Expected: true`, received `false` |
| `main-app` Jest `CA8` | `app.js`: drop `if (engine.isBusy(id)) return true;` | `CA8: a folder the engine holds is not scanned…` — `countChanges` called for folder 7 |
| `main-app` Jest `CA5` | `app.js`: drop `changeScanForIpc.reset()` from `onAuthExpired` | `CA5: an expired sign-in clears the results and the tray tooltip` — tooltip stays `2 files to back up` |
| `main-ipc` Jest `CS3` | `ipc.js`: `changes:refresh` uses the raw id, not `toId` | `CS3: changes:refresh with "7" scans folder 7` — `refresh` not called |
| `main-ipc` Jest `CS2` | `ipc.js`: `refreshAllChanges(changeScan, 0)` | `CS2: changes:refresh with null passes a 20 second maximum age` |
| `main-ipc` Jest `CS7` | `ipc.js`: drop the `finally` refresh from `backupFile`, `setSkipFile`, `moveToCloudOnly`, `restoreVersion` or `downloadAll` (one at a time) | the matching `CS7: <action> refreshes the scan…` tests |
| `main-change-scan` Jest `CW1` | `change-scan.js`: `MAX_WAIT_MS` set to 20000 | `CW1: a steady stream of changes still scans 10 seconds after the first` |
| `main-change-scan` Jest `CU2` | `change-scan.js`: drop `&& !rootChanged(id)` from `refreshAll` | `CU2: a new root is scanned again inside the age limit` |
| `main-change-scan` Jest `CU1` | `change-scan.js`: drop the result prune in `prune()` | `CU1: a folder that is unlinked loses its result at the next refresh` |
| `folder-state-text` Jest | `folderCardStatus`: always `' to back up'` | `changed files say Out of date, with auto-backup true` and the consistency table |
| `folder-state-text` Jest | `overallStatus`: drop the `· automatic backup is off` suffix | `says so when auto-backup is off` (six cases) |
| `main-scheduler` Jest | remove the queued-`lastStates` cleanup in the off branch of `onSettingsSet` | `S27: the off edge clears a parked queued record…` — `Expected: undefined`, received a queued record for folder 9 |
| `main-scheduler` Jest | make `snapshot()` always list `running` (`running: [...running.keys()]`) | `S30: a stopped scheduler reports no running folder…` — `Expected: []`, received `[7]` |
| `main-scheduler` Jest | drop the `if (!started \|\| held \|\| !enabled) return;` gate from `noteQueued` | `S29: a link made while auto-backup is off emits no queued record` — `Expected: []`, received a queued record for folder 9 |
| `activity-log` | remove the `ul.appendChild(_buildHeaderRow())` call in `_loadPage` | `timed out waiting for:` the header-leads poll (`firstElementChild !== head`) |
| `activity-log` | label the event column `Action` in `_buildHeaderRow` | `timed out waiting for:` the same poll (the cell-text JSON compare) |
| `activity-log` | make `_eventWord` return `'Backup'` unconditionally | `readme.txt v3 event is "Backup", expected "Restore"` |
| `activity-log` | make the fake server's history route null out `restored_from_version_id` | `readme.txt v3 event is "Backup", expected "Restore"` (the DOM word assert fires before the server-honesty block) |
| `activity-log` | append the header on the empty state too | `timed out waiting for:` the Projects empty poll (it requires no `.history-header-row`) |
| `activity-log` | drop the `device_name` cell from `_buildRow` | `timed out waiting for:` the `alicomputer` device poll |
| `activity-log` | make the time-toggle listener a no-op | `timed out waiting for:` the `textContent === title` poll |
| `activity-log` | revert the 4th `.history-list` track to `auto` (drop the reserved time width) | `the Event header moved -78.13px when the time toggled; the time track must reserve the absolute width` |
| `activity-log` | set the `:is` meta rule's `color` to `var(--color-border)` | `restore event word contrast is 1.47:1, expected at least 4.5:1` |
| `activity-log` Jest `A7` | remove `.history-header-row { display: none; }` from the 600px block | `Expected pattern: /\.history-header-row\s*\{[^}]*display\s*:\s*none/` |
| `activity-log` Jest `A7` | move the narrow `.history-item-event` pin off the name line (`grid-area: 2 / 2`) | `Expected pattern: /\.history-item\s*>\s*\.history-item-event[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*3/` |
| `activity-log` Jest `A6` | swap the base `.history-item-event` pin to `1 / 4` | `Expected pattern: /\.history-item\s*>\s*\.history-item-event[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*3/` |
| `activity-log` Jest `A9` | drop `.history-item-event` from the `:is` rule | `Expected substring: ".history-item-event"` |
| `activity-log` Jest `H1` | make `_loadPage` append the header on every page | `expect(received).toHaveLength(expected)` — `Expected length: 1, Received length: 2` (needs the `before_id` route so the second page renders) |
| `activity-log` `list-alignment` | re-pin `.history-head-event` to `1 / 4` in the base header block | `.history-head-event right 1020 does not line up with .history-item-event right 958.8` |
| `keyboard-controls` | drop the `tabindex` set in `buildDirectoryRow` | `the notes folder name did not take focus (tabindex missing?)` |
| `keyboard-controls` | queue a `renderView()` microtask from the folder name's `focus` event (steal focus after the focus assert) | `timed out waiting for:` the `activeElement === el` focus poll |
| `keyboard-controls` | make the folder-name keydown listener a no-op | `timed out waiting for:` the breadcrumb + visible-`todo.md` poll |
| `keyboard-controls` Jest `S5` | accept only `Enter` in the folder-name keydown (drop `' '`) | `Expected: false, Received: true` (the Space dispatch-return assert fires first) |
| `keyboard-controls` Jest `S5` | drop `e.preventDefault()` in the folder-name keydown | `Expected: false, Received: true` |
| `keyboard-controls` Jest `S5` | drop the click listener's `navigateInto` call | `Expected value: "photos"` / `Received array: ["Docs"]` |
| `keyboard-controls` Jest `S5` | drop the `role` set in `buildDirectoryRow` | `Expected: "button", Received: null` |
| `keyboard-controls` Jest `S6` | drop the `if (entry)` guard around the folder name's role/tabindex/keydown | `expect(received).toBeNull()` — `Received: "button"` (the intermediate `x` row) |
| `keyboard-controls` | drop the `tabindex` set on the time cell | `the server only.txt time cell did not take focus (tabindex missing?)` |
| `keyboard-controls` | make the time-cell keydown listener a no-op | `timed out waiting for:` the `textContent === title` poll |
| `keyboard-controls` | accept only `' '` in the time-cell keydown (drop `Enter`) | `timed out waiting for:` the final departure-from-absolute poll |
| `keyboard-controls` Jest `A13` | drop `e.preventDefault()` in the time-cell keydown | `Expected: false, Received: true` |
| `keyboard-controls` | remove `[tabindex]` from the DR-16 focus rule | `the notes folder name keyboard ring is "auto 1px", expected "solid 2px"` (the UA default ring still shows; with that assert bypassed the time cell fails the same way) |
| `keyboard-controls` | make `pressKey` send nothing and return | `timed out waiting for:` the breadcrumb poll |
| `delete-all-data` | make the gate's `matches()` accept every word | `timed out waiting for: document.querySelector('.modal-overlay--confirm .modal-action-danger').disabled === true` |
| `delete-all-data` | return from the delete click before `window.API.deleteAccountData(...)` | `timed out waiting for:` the `Could not delete server data. Nothing was deleted.` toast (the 500 leg) |
| `delete-all-data` | close the modal before the response resolves (any answer) | `timed out waiting for: !!document.querySelector('.modal-overlay--confirm')` |
| `delete-all-data` | toast `DELETE_FAILED` in the lost-request branch (drop the neutral branch) | `timed out waiting for:` the `Could not confirm the delete. Check the server before retrying.` toast |
| `delete-all-data` | skip the `unlinkLinkedFolders()` call when the delete is known | `timed out waiting for the app to drop its folder links` |
| `delete-all-data` | make the fake answer 200 without setting the trash flags | `timed out waiting for the server to drop every folder` |
| `delete-all-data` | keep binned folders in the fake's `GET folders` | `timed out waiting for the server to drop every folder` |
| `delete-all-data` | answer 404 instead of 410 on a binned folder route | `GET folders/7/tree answered 404 "not found", expected 410 folder_in_bin` |
| `delete-all-data` | unlink before awaiting the delete's answer | `a failed delete dropped a folder link` |
| Jest `U8` | make `reconcileAfterDelete()` return `'kept'` without reading the server | `account panel › U8: a 404 with no live folder says there is nothing left and closes` — `expect(received).toBeGreaterThan(expected)` `Expected: > 2`, `Received: 2` |
| Jest `U7` | treat a failed reconcile read as `'kept'` and drop `answered` from the kept guard | `account panel › U7: a lost request with folders still live …` and `… with the read also fails …` — `Expected  - 1` / `Received  + 1` |
| Jest `U8` | close on a 404 without reading the server | `account panel › U8: a 404 with folders still live claims nothing and keeps the modal open` |
| Jest `U6` | make `unlinkLinkedFolders()` return `false` when the link read fails | `account panel › U6: a failed link read reports the unlink failure and never unlinks` |
| Jest `U6` | pass the link key to `unlinkFolder` without `Number()` | `account panel › U6: the exact word sends DELETE account/data, unlinks every link by numeric id and closes` — `Expected: 1` / `Received: "1"` |
| Jest `U7` | skip the reconcile and toast `DELETE_FAILED` on every non-2xx and thrown case | `account panel › U7: a lost request that reconciles to an empty server is treated as committed` (and the other lost legs) |
| Jest `main-ipc` / `api` | drop `account/data` from the ipc.js DELETE allowlist | `N1: allows DELETE account/data` — `Expected: true, Received: false`; `C4: every request that api.js makes is on the main-process allow list` |
| Jest `main-ipc` | add `account/data` to the GET alternation in `ipc.js` | `N1: refuses GET account/data` — `Expected: false, Received: true` |
| Jest `dev-fake-server` | make the fake accept any confirm string | `account data deletion › a wrong confirm answers 400 and deletes nothing` — `Expected: 400, Received: 200` |
| Jest `U7` | accept a 2xx body without `kind: 'all'` or a numeric `trash_id` as confirmed | `account panel › U7: a 2xx with a body without kind is unconfirmed, reads the server and never unlinks` — `expect(received).toBeGreaterThan(expected)` `Expected: > 2`, `Received: 2` (the gate skipped the reconcile) |
| Jest `U7` / `delete-all-data` | make `reconcileAfterDelete()` return `'kept'` without calling `getFolders` | Jest `U7: a 500 with an empty server is treated as committed and unlinks` — `Expected: > 2`, `Received: 2`; the flow's `timed out waiting for: the reconcile read of the server` (the `get-folders` delay rule never fires) |
| Jest `F2` / `delete-all-data` | drop the `canClose` guard from the modal's Escape and overlay handlers | `account panel › F2: while deleting, Escape and the overlay do nothing and the controls change` — `expect(received).toBeTruthy()`, `Received: null` (the modal closed mid-request) |
| Jest `F2` | keep the button label and Cancel enabled while busy | `account panel › F2: while deleting, Escape and the overlay do nothing and the controls change` — `Expected: "Deleting…"` / `Received: "Delete all server data"` |
| `delete-all-data` | skip the panel's `GET folders` when it opens | `timed out waiting for: document.querySelector('#delete-server-data-btn').disabled === true` (the second visit) |
| `delete-all-data` | label the dashboard empty-state button `Restore from the server bin` again | `the dashboard does not offer the copy link path after the delete` |
| Jest `U5` | drop `type: 'button'` from the account modal's Cancel | `account panel › U5: the typed gate refuses a wrong word and Cancel sends nothing` — `Expected: "button", Received: "submit"` |
| Jest `F6` | remove `markEmpty()` from the panel's empty read | `account panel › F6: empty folders disable the action and say so` — `Expected: true, Received: false` |
| any cloud-button flow | drop its button from the `padding: 0` rule | `icon geometry: <class>: icon is 0xN` (`cloud-archive-btn` in `move-to-cloud`, `cloud-download-btn` in `download`, `cloud-delete-btn` in `delete-cloud`) |
| `header-account-contrast` | revert `.header-avatar` background to `var(--color-primary)` | `dark avatar initials contrast is 3.21:1, expected at least 4.5:1` (the light sweep passes — light `--color-primary` is the same `#2563eb` as the fill token; the dark sweep fires) |
| `header-account-contrast` | set `.header-avatar { color: var(--color-muted) }` | `light avatar initials contrast is 1.16:1, expected at least 4.5:1` (the boot-theme sweep fires first) |
| `header-account-contrast` | revert the light `--color-success` to `#059669` | `light This device pill contrast is 3.77:1, expected at least 4.5:1` (Jest `V8` also fires) |
| `header-account-contrast` | set `.device-current { color: var(--color-border) }` | `light This device pill contrast is 1.47:1, expected at least 4.5:1` |
| `header-account-contrast` | make the theme toggle's click listener a no-op | `timed out waiting for:` the theme-change poll |
| `header-account-contrast` | make `setHeaderUser` write `''` into the avatar | `avatar initials are "", expected 1-2 characters from the subject` |
| `header-account-contrast` | set `.header-avatar { width: 24px; height: 24px }` | `avatar is {"w":"24px","h":"24px","r":"50%"}, expected 32x32 with 50% radius` |
| `header-account-contrast` | revert root `--color-primary-fill` to `#4f8ef7` | `dark avatar initials contrast is 3.21:1, expected at least 4.5:1` (Jest `HC1` also fires) |
| `header-account-contrast` | add `.account-note:nth-of-type(3) { color: var(--color-border) }` (dims only the restore note, not the description note) | `light restore note contrast is 1.47:1, expected at least 4.5:1` (proves the pair measures the `/backup/.` note, not the first `.account-note`) |
| `header-account-contrast` | add `.avatar-dropdown:not(.hidden) .avatar-dropdown-item { color: var(--color-border) }` (dims the items only while the dropdown is open) | `light Account menu item contrast is 1.47:1, expected at least 4.5:1` (proves a dropdown item is measured while the dropdown is open, not from the hidden menu) |
| `header-account-contrast` | `auth.js` `sync()`: remove the `#theme-current` update (`if (hint) hint.textContent = THEME.name(cur);`) | `settings theme hint is "Aurora · Nebula", expected "Paper · Violet" (was "Aurora · Nebula")` (the toggled read fires; the opened check passes because Settings renders the current name) |
| `header-account-contrast` | `auth.js`: remove `THEME.onChange(sync)` | `settings theme hint is "Aurora · Nebula", expected "Paper · Violet" (was "Aurora · Nebula")` (the toggled read fires) |
| `phone-import` | drop the `data-folder-id` filter in `render()` (`phone-import.js`), so the block goes on the first card | `the Documents card shows the import block` |
| `phone-import` | drop the `schedule()` call in `apply()` (`phone-import.js`) | `timed out waiting for:` the poll ending `.includes('1 file added so far')` |
| `phone-import` | drop the `imported` condition from the fake's scan finish | `missing_count is 2 after a backup, expected 0` |
| `download-folder` | replace the prefix filter in `download-all.js` with `.filter(() => true)` | `timed out waiting for:` the bar poll ending `.includes("Downloaded 2 files.")` |
| `download-folder` | pass no signal to `downloadMissing` in `download-all.js` (`signal: undefined`), so Cancel waits for the held file | `timed out waiting for:` the bar poll ending `.includes("Cancelled. 0 of 2 downloaded.")` (re-run 2026-12-11) |
| Jest `download-all` | remove the `if (own.cancelled)` check at the top of the file loop in `download-all.js` (the smoke flows no longer fail: the `cancelled` catch ends the job first) | `cancel › the current file finishes and counts; no later file starts`; `a job after a cancelled one runs to the end` |
| `download-folder` | `files.js` `folderStatus`: `const byContents = false && …`, so a folder needs its server record again | `timed out waiting for:` the `2026-03-15` row poll for `Folder backed up` |
| `download-folder` | `files.js` `folderStatus`: a folder with files counts as done and its files are not read (`if (byContents) { hasContent = true; continue; }`) | `timed out waiting for:` the `2026-03-16` row poll for `Folder has changes not backed up` |
| `download-list` | `list` in `download-all.js` returns `files.slice(0, 50)` | `timed out waiting for: Array.from(document.querySelectorAll('#download-modal .download-list li')).length === 62` |
| `download-list` | remove the `input.addEventListener('input', apply)` line in `files.js` | `timed out waiting for:` the poll ending `shown[0].querySelector('.download-name').textContent === 'sub/needle.txt'` |
| `download-list` | add `overflow-y: hidden` to `.download-card .modal-body` in `styles.css` | `the list does not scroll: {"overflowY":"hidden","scrollHeight":2102,"clientHeight":316,…}` |
| `download-list` | remove the `input.addEventListener('keydown', …)` `stopPropagation` line of the download search in `files.js` | `timed out waiting for:` the poll that starts `!!document.getElementById('download-modal') && …#download-search').value === ''` (dialog open, search empty, 62 rows): the first Escape closed the dialog |
| `download-list` | the same line stops every Escape (`if (e.key === 'Escape') e.stopPropagation();`) | `timed out waiting for: !document.getElementById('download-modal')` |
| `download-list` | remove `input.dispatchEvent(new Event('input'))` from the clear button click | `timed out waiting for:` the poll that starts `!!document.getElementById('download-modal') && …#download-search').value === ''` (dialog open, search empty, 62 rows) |
| `download-list` | remove the `clearBtn.classList.toggle('hidden', !input.value)` line | `no clear button with search text` |
| `download-list` | remove `input.focus()` from the clear button click | `the search box lost the focus on clear` |
| `download-list` | the clear button starts without the `hidden` class | `the clear button shows with an empty search` |
| `download-list` | remove `confirmBtn.disabled = false` in the dialog `fill` | `timed out waiting for:` the `.download-confirm-btn` poll of `waitDownloadList` |
| Jest `the list dialog` | remove `window.Files.hide()` from `showSignedOut` in `auth.js` | `an expired sign-in closes the dialog, and a late answer does nothing` |
| `cancel-download` | remove the `signal.addEventListener('abort', onAbort, …)` line in `transport.download` | `timed out waiting for:` the poll for the row's `.cloud-download-btn` after the Cancel click (the request is never stopped, so the row stays on `Cancel`) |
| `cancel-download` | remove the `finally` unlink in `restoreUnlocked` and the `unlink` of `destPath` in `transport.download` (`if (false && err && created)`) | `a temp file stays after Cancel: [".smoke-stall.bin.cbtmp-…"]` |
| `cancel-download` | make `engine:cancel-restore` in `ipc.js` a no-op (drop `controller.abort()`) | `timed out waiting for:` the poll for the row's `.cloud-download-btn` after the Cancel click |
| `cancel-download` | remove the `code === 'cancelled'` catch in `download-all.js` (the line `if (code === 'cancelled') return end(own, state, 'cancelled');`) | `the folder job after Cancel is {…"done":1,"failed":1,"failures":[{"path":"stall-set/2-second.bin","code":"cancelled"}]}`: the loop-top `own.cancelled` check still ends the job as `cancelled`, so only the failed count shows the cut file (re-run 2026-12-11, flow read of `getDownload()` added) |
| `cancel-download` | pass no signal to `downloadMissing` in `download-all.js` (`signal: undefined`), so the folder Cancel waits for the stalled file | `timed out waiting for:` the bar poll ending `.includes("Cancelled. 1 of 3 downloaded.")` |
| Jest `renderer-ui` | `CANCEL_GRACE_MS = 0` in `files.js` | `a click on Cancel in the first 400 ms is ignored (a double click on the icon)`; `the grace time counts from the start of each download` |
| Jest `renderer-ui` | remove `fileCancelling.add(key)` in `cancelCloudDownload` | `after Cancel the row shows a disabled Cancelling… until the call settles` |
| Jest `main-engine` | remove the `signal.aborted` check after `send()` in `_call` | `an abort while send() settles is not lost, even when the answer is a success`; `… with a busy answer does not wait or send again` |
| Jest `main-engine` | remove `clearTimeout(timer)` in `defaultSleep` | `an abort during the wait clears the timer, so no 60 s timer stays` |
| Jest `download-all` | publish with `rename` and not `link` (`engine-restore.js`) | `downloadMissing … a file that appears after the last check keeps its bytes` |
| Jest `download-all` | remove the `_checkLocalStat(abs, null)` before the fallback rename | `without hard links (…), a file that appears during the link call keeps its bytes` |
| Jest `download-all` | remove `EISDIR` from `NO_HARD_LINK`; remove the `EEXIST` line | `a disk without hard links (EISDIR) still gets the file`; `a file that appears after the last check keeps its bytes` |
| Jest `download-all` | skip `parentsClash` | `parent folders on a case-blind disk … is "name_clash"` |
| Jest `download-all` | skip the listing size check; count `PATH_CODES` in a row (`download-all.js`) | `listing sizes …`; `refusals of one path …` |
| Jest `download-all` | drop either `downloader.forget()` of sign-in and sign-out, or send for a forgotten job | `sign-in and sign-out forget the job …` |
| Jest `download-all` | `files.js`: no list read with the statuses during a job, or only while the job still runs | `statuses that arrive during a job …` |
| Jest `download-all` | `folderStatus`: judge by contents also an empty folder or an incomplete list; count a folder with files as done unread | `the status of a folder with files …` (the empty, incomplete and every-mix tests) |
| Jest `download-all` | `files.js`: revert the headline, failure texts, `too_many_errors` sentence, `Getting ready…`, other-folder line, space bar, one slash kind, `and N more` (one at a time) | the matching `download a whole folder` test for each |
| Go `store` | remove the `NOT EXISTS` clause on `import_ledger` from `FinishScan` | `TestCompleteScanDoesNotLabelAnImportedFileMissing` — `expected: 1, actual: 2`; `TestAnImportedPathStaysUnlabelledAfterANewerUpload` also fails (`Should be zero, but was 1`) |
| `web-photo` | `web.go`: CSP `img-src 'self' data:` to `img-src data:` | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === "IMG_0001.JPG" && (() => { const img = document.querySelector('img.photo'); return img !== …` |
| `web-photo` | swap the paths of the Previous and Next step buttons (`renderPhotoNav`) | `Photo 1 of 46: [prev, next] disabled is [false,true], expected [true,false]` |
| `web-photo` | `stepButton` sets `location.hash` instead of calling `location.replace` | `timed out waiting for:` `document.querySelector('.crumbs') && location.hash.startsWith('#/f/') && !location.hash.includes('/file')` |
| `web-photo` | `renderTreeInto` does not call `returnToList` | `timed out waiting for:` `(() => { const a = Array.from(document.querySelectorAll('#view a')) .find((a) => a.textContent === "IMG_0130.JPG" && a.getClientRects().length > 0); i …` |
| `web-photo` | remove the `.focus(...)` call in `renderPhotoNav` | `timed out waiting for:` `document.activeElement !== null && document.activeElement.id === "photo-next"` |
| `web-photo` | remove the `stagePanel.scrollIntoView` of the photo load in `renderFileInto` | `timed out waiting for:` `window.scrollY > 0 && Math.abs(document.querySelector('.stagepanel').getBoundingClientRect().top) <= 1 && (() => { const r = document.activeElement.ge …` |
| `web-photo` | remove `status.remove()` in `showPhoto` | `timed out waiting for:` `!document.querySelector('.photo-box p') && document.querySelector('.photo-box').textContent === ''` |
| `web-photo` | remove `\|\| paths.length < 2` in `renderPhotoNav` | `a one-photo folder shows 3 step elements` |
| `web-photo` | remove the `stepped !== null` guard of the photo scroll in `renderFileInto` | `the first open of a photo scrolled the page to 234 px` |
| `web-photo` | `renderPhotoNav` focuses `focusID \|\| 'photo-next'` with no `focusID !== null` guard | `the first open of a photo moved the focus from the heading to "photo-next"` |
| `web-photo` | remove the `if (target.disabled)` fallback in `renderPhotoNav` | `timed out waiting for:` `document.activeElement !== null && document.activeElement.id === 'photo-prev'` |
| `web-photo` | remove `source.type = 'image/heic';` in `showPhoto` | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === "IMG_0006.HEIC" && document.querySelector('.photo-unsupported')` |
| `web-photo` | remove `\|heic` from `isPhotoName` | `timed out waiting for:` `(document.querySelector('.pnav .pcount') \|\| {}).textContent === "Photo 1 of 46"` |
| `web-photo` | remove the `.photo-box picture` rule in `style.css` | **passes, no effect to guard in Chromium:** the photo has the same rect with and without the rule at five viewports with a wide, a tall and a small image. Not checked in Safari, the browser that reads the HEIC source |
| `web-photo` | remove the HEIC branch in `fake-server.js` | `preview of IMG_0006.HEIC answered 415 application/json` |
| `web-photo` | remove the `source.remove()` call in `clearView` | `the HEIC source stays in its picture after the page is left` |
| `web-photo` | remove the photo `addSwipe` in `renderFileInto` | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === "IMG_0003.PNG" && (() => { const img = document.querySelector('img.photo'); return img !== …` |
| `web-video` | remove the `'qt  '` mapping in `fake-server.js` | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === "IMG_0201.JPG" && (() => { const img = document.querySelector('.photo-box img.photo'); retu …` |
| `web-video` | remove the stem name from `clipNames` | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === "IMG_0202.JPG" && (() => { const img = document.querySelector('.photo-box img.photo'); retu …` |
| `web-video` | in `addLiveMotion`, replace `box.parentNode.insertBefore(button, box)` with `box.appendChild(button)` | `TypeError: Cannot read properties of null (reading 'getBoundingClientRect') at <anonymous>:2:40 at Array.map (<anonymous>) at <anonymous>:1:56` |
| `web-video` | remove the `stopMedia()` call in `clearView` | `the clip keeps its source after the page is left` |
| `web-video` | remove `video.controls = true;` in `showVideo` | `video page: controls is false, expected true` |
| `web-video` | `web.go`: add `media-src 'none';` to the CSP | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === "IMG_0201.JPG" && (() => { const img = document.querySelector('.photo-box img.photo'); retu …` |
| `web-video` | remove the box `click` listener in `addLiveMotion` | `timed out waiting for:` `document.querySelector('.photo-box').classList.contains('playing') && document.querySelector('.photo-box.live video.live-video').currentTime > 0 && !d …` |
| `web-video` | add a second `click` listener on the button, so that one click toggles twice | `a button click did not toggle once to playing: {"paused":true,"time":0,"label":"Play motion"}` |
| `web-video` | set the label to `Stop` in `start` instead of `Loading…` | `before the motion showed, the button said ["Stop"]` |
| `web-video` | the box click listener tests `.playing` instead of `wanted` | `a second tap on the photo while loading did not stop: {"paused":true,"time":0,"label":"Loading…"}` |
| `web-video` | add `.playing` to the box in `start` | `while the clip loads, [label, playing, still visibility] is ["Loading…",true,"hidden"]` |
| `web-video` | `showVideo`: never use the connection-lost message | `a lost video connection says "This video could not be played here. Use Download to get the file."` |
| `web-video` | `addLiveMotion`: never use the connection-lost message | `IMG_0205.HEIC: the clip note is "This browser cannot play its motion either.", expected "The connection was lost. Reload the page to try again."` |
| `web-video` | `showVideo`: on a network error, also point the Download link at `#` | `Download is not usable after a lost connection: #` |
| `web-video` | remove `onDone(true);` in `showPhoto` | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === "IMG_0205.HEIC" && document.querySelector('.photo-box.clip-only > button.live-button') && d …` |
| `web-video` | `addLiveMotion`: in clip-only mode, add the button before `loadedmetadata` and do not remove it in `fail` | `IMG_0206.HEIC keeps motion elements with no clip to show` |
| `web-video` | `style.css`: remove the `.photo-box.clip-only .live-video` rule | `clip as the picture: opacity is "0", expected "1"` |
| `web-video` | `addLiveMotion`: `box.appendChild(button)` instead of `box.insertBefore(button, video)` | `the phone HEIC motion page: the button is not between the note and the clip: {"note":{"top":247.21875,"bottom":301.59375,"height":54.375},"button":{"top":542.59375,"bottom":586.59375,"height …` |
| `web-video` | remove the `stagePanel.scrollIntoView` in the `onPicture` callback of `renderFileInto` | `Next onto a clip picture: the step buttons are not at the top: {"scrolled":0,"top":234.21875}` |
| `web-video` | scroll in that callback also when `stepped` is null | `an open from the list scrolled the clip picture page to 234 px` |
| `web-video` | remove `behavior: 'instant'` in the `onPicture` step scroll | `Next onto a clip picture: the step buttons are not at the top: {"scrolled":106,"top":128.21875}` |
| `web-photo` | remove `behavior: 'instant'` in the photo load step scroll | **passes, not guarded:** `web-photo` and `web-video` both passed; `web-photo` polls for the step buttons, and no `web-video` step reaches this scroll |
| `web-video` | `addLiveMotion`: remove `video.setAttribute('aria-label', label);` | `clip as the picture: label is null, expected "2026-12/IMG_0205.HEIC"` |
| `web-video` | `addLiveMotion`: remove `video.removeAttribute('aria-hidden');` | `clip as the picture: hidden is "true", expected null` |
| `web-video` | remove both the `routeToken` and the `isConnected` guard before `addLiveMotion` (one alone covers a page change) | `a late Live listing attached motion to a page that was left` |
| `web-video` | remove only the `isConnected` guard | `a late Live listing attached motion to a photo box that an error removed` |
| `web-video` | remove the `stopMedia()` call in the `auth_check_unavailable` branch | `after HTTP 503, the removed video keeps its source` |
| `web-video` | `style.css`: give `.video-box` a height of `60vh` | `the phone video page leaves a gap around the video: {"width":344,"height":258,"box":506.390625,"limit":506.4}` |
| `web-video` | `style.css`: remove `max-height` from `.video` | `the desktop video page leaves a gap around the video: {"width":784,"height":588,"box":588,"limit":540}` |
| `web-video` | `style.css`: remove `-webkit-tap-highlight-color` from `.photo-box.live` | `idle Live Photo: tapColor is "rgba(51, 181, 229, 0.4)", expected "rgba(0, 0, 0, 0)"` |
| `web-video` | `style.css`: `.live-button` `margin: 0` | `the Play motion button is not above the picture, centred: {"mark":{"left":23,"right":124.453125,"top":245.21875,"bottom":289.21875},"img":{"left":23,"right":367,"top":289.21875,"bottom":547. …` |
| `web-video` | `style.css`: `.live-button` on the left in a desktop-only media query | `the desktop Play motion button is not above the picture, centred: {"mark":{"left":73.5,"right":170.125,"top":264.78125,"bottom":298.78125},"img":{"left":145.5,"right":785.5,"top":306.78125," …` |
| `web-video` | `style.css`: put `.live-note` on the left | `the motion error note is not at the top centre of the picture: {"mark":{"left":31,"right":267.21875,"top":19.21875,"bottom":45.34375},"img":{"left":23,"right":367,"top":11.21875,"bottom":269 …` |
| `web-video` | the button click listener tests `.playing` instead of `wanted` | `a second tap while loading did not stop: "Loading…"` |
| `web-browse` | `sortEntries` always returns `entries.slice()` | `rows are ["2026-01-05","2026-02-10","2026-03-15","Extras","old.png"], expected ["Extras","2026-03-15","2026-02-10","2026-01-05","old.png"]` |
| `web-browse` | `saveSort` does not call `setItem` | `rows are ["IMG_0004.JPG","IMG_0005.JPG","VID_0002.MP4"], expected ["VID_0002.MP4","IMG_0005.JPG","IMG_0004.JPG"]` |
| `web-browse` | `listFiles` ignores `next_after` | `rows are [], expected ["IMG_0004.JPG","IMG_0003.JPG","IMG_0001.JPG"]` |
| `web-browse` | remove the stem name from `clipNames` | `rows are ["IMG_0004.JPG","IMG_0001.JPG"], expected ["IMG_0004.JPG","IMG_0003.JPG","IMG_0001.JPG"]` |
| `web-browse` | remove `!inLiveDir(f.path)` for videos in `filterMedia` | `rows are ["IMG_0004.JPG.MOV","VID_0002.MP4","VID_0001.MOV","IMG_0003.MOV","IMG_0001.JPG.MOV","IMG_0099.MOV"], expected ["VID_0002.MP4","VID_0001.MOV"]` |
| `web-browse` | `stepButton` omits `kind` | `timed out waiting for:` `(document.querySelector('.pnav .pcount') \|\| {}).textContent === "Sunday 15 March 20263 of 3"` |
| `web-browse` | `backHash` returns the folder of the file for type kinds | `timed out waiting for:` `location.hash === "#/f/8/type?kind=videos"` |
| `web-browse` | remove `returnToList` in `renderTypeInto` | `timed out waiting for:` `(() => { const a = Array.from(document.querySelectorAll('#view a')) .find((a) => a.textContent === "old.png" && a.getClientRects().length > 0); if (!a …` |
| `web-browse` | `dropMedia` in `api()` does nothing | `rows are ["IMG_0004.JPG","IMG_0003.JPG","IMG_0001.JPG"], expected ["IMG_0004.JPG","IMG_0001.JPG"]` |
| `web-browse` | in `api()`, keep only the `dropMedia()` call after the answer | `a type list after a lost delete: the page read the file list 0 times, expected 1` |
| `web-browse` | `renderTreeInto` appends `manageFolderPanel` to `body` before the grid | `the folder page has the wrong page order: {"buttons":["Rename","Delete from server…","Rename","Delete from server…"],"inPanel":true,"sortBelowTop":true,"rowsBelowSort":true,"buttonsBelowRows …` |
| `web-browse` | `viewType`: `setHead(head, info.title, [info.title])` | `the line under Live Photos is "Live Photos", expected "Camera"` |
| `web-browse` | `renderTypeInto` appends a `p` before the type-page `.subbar` | `the top of a type list is 48, the top of By day is 12` |
| `web-browse` | `style.css`: remove `flex-wrap: nowrap` from `.kinds` | `the type buttons on a phone are in lines of [4,1]` |
| `web-browse` | `style.css`: add `.kinds { max-width: 200px; }` outside media queries | `the type buttons on a desktop are in lines of [2,2,1]` |
| `web-browse` | remove `siblings = null` in `saveSort` | `timed out waiting for:` `(document.querySelector('.pnav .pcount') \|\| { lastChild: {} }).lastChild.textContent === "Photo 1 of 2"` |
| `web-browse` | `dayOf` ignores the date in the folder name | `Sunday 15 March 20263 of 3: [prev, next] disabled is [false,false], expected [false,true]` |
| `web-browse` | the collator has `numeric: false` | `rows are ["IMG_0004.JPG","IMG_0005.JPG","IMG_0003.JPG","BURST_2.JPG","BURST_10.JPG","IMG_0002.JPG","IMG_0001.JPG","old.png"], expected ["IMG_0004.JPG","IMG_0005.JPG","IMG_0003.JPG","BURST_10 …` |
| `web-browse` | `renderTypeInto` adds no warning chip | `the badges of the Photos list are []` |
| `web-browse` | remove the `errorBar` of `viewType` | `timed out waiting for:` `document.querySelector('#view .kinds a.kp')` |
| `web-browse` | `viewFile` does not set `lastFile` before the reads | `Back from a file that still loads left the list at 0 px` |
| `web-day-browse` | `loadPhotoNav` uses the `tree.entries` order for `siblings` | `timed out waiting for:` `(document.querySelector('#view h1') \|\| {}).textContent === 'b.jpg' && (document.querySelector('.pnav .pcount') \|\| {}).textContent === 'Photo 1 of 2'` |
| `web-day-browse` | remove the two `addSwipe` calls | `expected ["2026-03-15/VID_0002.MP4",["VID_0002.MP4",true,{"strong":["Sunday 15 March 2026","block"],"count":"3 of 3"}]], the page has ["#/f/8/file?path=2026-03-15%2FIMG_0005.JPG&type=day","I …` |
| `web-day-browse` | `dayFiles` keeps only the day of the last file in its input | `expected ["2026-01-05/Live/IMG_0099.MOV",["IMG_0099.MOV",true,{"strong":["Monday 5 January 2026","block"],"count":"3 of 3"}]], the page has ["#/f/8/file?path=2026-01-05%2FLive%2FIMG_0099.MOV …` |
| `web-day-browse` | `dayFiles` drops every file of `Live` (no rule for a clip with no photo) | `rows are ["IMG_0002.JPG","IMG_0001.JPG"], expected ["IMG_0002.JPG","IMG_0001.JPG","IMG_0099.MOV"]` |
| `web-day-browse` | `style.css`: remove the `.rowlink::after` rule | `the folder top: ["Extras: a tap at 374,397.21875 misses the link","Extras: a tap at 19,420.21875 misses the link","Extras: a tap at 371,374.21875 misses the link","Sunday: a tap at 374,422.2 …` |
| `web-day-browse` | `renderTreeInto` adds a third crumb on the folder top | `the path line of the folder top is [["Folders","A",null],["Camera","A",null],["Camera","SPAN","page"]]` |
| `web-day-browse` | drop the folder crumb in `renderDayInto` | `timed out waiting for:` `Array.from(document.querySelectorAll('#view a')) .find((a) => a.textContent === "Camera" && a.getClientRects().length > 0)` |
| `web-day-browse` | `style.css`: remove `outline-offset` of the row focus ring | `the focus ring of a row is {"visible":true,"link":"none","row":["solid","3px","0px","0px","0px"]}` |
| `web-day-browse` | `renderFileInto` leaves the day out of `.sub` | `expected ["2026-01-05/Live/IMG_0099.MOV",["IMG_0099.MOV",true,{"strong":["Monday 5 January 2026","block"],"count":"3 of 3"}]], the page has ["#/f/8/file?path=2026-01-05%2FLive%2FIMG_0099.MOV …` |
| `web-day-browse` | `style.css`: remove `display: block` of `.pnav .pcount strong` | `expected ["2026-01-05/Live/IMG_0099.MOV",["IMG_0099.MOV",true,{"strong":["Monday 5 January 2026","block"],"count":"3 of 3"}]], the page has ["#/f/8/file?path=2026-01-05%2FLive%2FIMG_0099.MOV …` |
| `web-day-browse` | `loadPhotoNav` never reads a kept list again | `expected ["2026-03-15/IMG_0005.JPG",["IMG_0005.JPG",true,{"strong":["Sunday 15 March 2026","block"],"count":"2 of 3"}]], the page has ["#/f/8/file?path=2026-03-15%2FIMG_0005.JPG&type=day","I …` |
| `web-day-browse` | `loadPhotoNav` reads again also when the list was just read (no `cached` test) | `a file that no list has: the page read the file list 34 times, expected 3` |
| `web-day-browse` | the 404 branch of `viewFile` keeps `media` | `expected ["2026-01-05/IMG_0002.JPG",[…,"count":"1 of 2"}]], the page has […,"Monday 5 January 20261 of 3"]` |
| `web-day-browse` | remove `backBtn` from the 404 actions | `TypeError: Cannot read properties of undefined (reading 'getAttribute') at <anonymous>:2:86` |
| `web-day-browse` | `addSwipe` keeps the lowest 80 px also with no `video` in the box | `expected ["2026-03-15/VID_0002.MP4",["VID_0002.MP4",true,{"strong":["Sunday 15 March 2026","block"],"count":"3 of 3"}]], the page has ["#/f/8/file?path=2026-02-10%2FVideo%2FVID_0001.MOV&type …` |
| `web-day-browse` | `style.css`: remove the `.mhead` `scroll-margin-top` rules | `after a jump to 2026-01: {"scrolled":true,"top":16,"strip":61,"atEnd":false,"focused":true,"current":"true"}` |
| `web-day-browse` | `renderTreeInto` takes the months from `entries`, not `sorted` | `the month jump is {"chips":[["BUTTON","2026-01","Jan 2026","true"],["BUTTON","2026-02","Feb 2026",null],["BUTTON","2026-03","Mar 2026",null]],"aboveList":true}, expected {"chips":[["BUTTON", …` |
| `web-day-browse` | remove the `lastDay` branch of `renderTreeInto` | `timed out waiting for:` `(() => { const a = document.querySelector('#view .drow[data-day="2026-02-10"] a.rowlink'); if (!a \|\| window.scrollY <= 0) return false; const r = a.ge …` |
| `web-day-browse` | remove `lastDay = null` in `viewSignIn` | `after a sign-out the folder top still scrolls to the day` |
| `web-day-browse` | remove `behavior: 'instant'` in `returnToRow` | **passes, not guarded:** 3 of 3 runs passed; no reliable guard for the instant scroll |
| `web-day-browse` | remove `behavior: 'instant'` in the video step `scrollIntoView` | **passes, not guarded:** 2 runs passed, 1 stopped at the month jump; no reliable guard |
| `media-preview` | remove `media-src cbmedia:` from `index.html` | `the video failed: "VID_0001.MP4This video could not be played here.Open on this PC"` |
| `media-preview` | remove the stem name from `findLiveClip` | `timed out waiting for: document.getElementById('preview-modal')` (the `IMG_0002.HEIC` preview) |
| `media-preview` | remove the `closeMedia` loop in `closePreviewModal` | `timed out waiting for media-tmp to be empty after close` |
| `media-preview` | `media.open` refuses a local file over 50 MiB | `the video failed: "VID_0001.MP4File is too large to preview (60.0 MB)"` |
| `media-preview` | `styles.css`: remove the `.preview-stage.clip-only .preview-live-video` rule | `the HEIC motion has height 0` |
| `web-folder-actions` | append `manageFolderPanel` in `renderDayInto` | `a day folder has the folder buttons ["Rename","Delete from server…"]` |
| `web-folder-actions` | remove the empty-branch panel in `renderTreeInto` | `the folder buttons of an empty folder are []` |
| `web-folder-actions` | `renderTreeInto`: append the empty state and the Manage panel to `body`, with no `foldergrid` and `rail` | `on a phone, the empty state and the Manage panel touch: {…}` |
| `web-folder-actions` | `style.css`: one column for `.foldergrid` from 1020 px | `on a desktop, the folder buttons are wider than the rail: [1102,1102]` |
| `web-folder-actions` | remove the first `update()` call in `askDialog` | `the delete dialog is {"title":"Move \"Camera\" to the bin?","desc":"The folder and its 15 files go to the bin. You can restore them from the bin.","label":"Type Camera to confirm","value":"" …` |
| `web-folder-actions` | `askDialog`: compare without `straightQuotes` | `with "Dad's files" typed, OK disabled is true, expected false` |
| `server-folders` | remove the `cloudOnlyDirEntries` push in `combinedEntries` | `timed out waiting for: … "2026-03-15" … el.textContent !== "Cloud only"` (`waitRowStatusText`) |
| `backup-failure-notice` | remove the `isEnabled()` check in `failure-notifier.js` | `with notifications off: the notices are [two notices], expected [one notice]` |
| `missing-files` | revert both `.folder-attention` selectors to `button[type="button"].folder-attention` | `attention control border-top-style is "solid", expected "none"` |
| `missing-files` | `styles.css`: `.folder-attention` `text-decoration: none` | `attention control text-decoration is "none", expected "underline"` |
| `server-folders` | `styles.css`: remove the `.tree-children .file-item > .file-name` indent rule | `2026-03-15/Live name indent is 0 px, expected 20` |
| `server-folders` | `styles.css`: hide the nested `.tree-toggle` | `2026-03-15/Live arrow is not visible` |
| `server-folders` | `nodeTotals` in `src/renderer/files.js` returns `{size:0,modified:0}` for a folder | `sorted by size asc the day rows read ["2026-03-15","2026-03-16"], expected ["2026-03-16","2026-03-15"]` |
| `web-delete-warning` | `computerWarning` in the web `app.js` always returns `stillOnComputerWarning` | `the phone.txt file delete dialog is ["Move this file to the bin?","This file was on a computer at the last backup. A computer that still has it copies it back on its next backup, and the bin …` |
| `web-delete-warning` | `computerWarning`: `every` → `some` | `the mixed.txt file delete dialog is ["Move this file to the bin?","Phone import added this file. If a computer has a copy, it copies the file back on its next backup, and the binned copy sta …` |
| `delete-warning` | `addedByPhoneImport` uses `versions.some` | `warn-mixed.txt file delete dialog is "Move \"warn-mixed.txt\" and all its versions to the server bin? It is kept for 90 days. Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete it there too.", expected "Move \"warn-mixed.txt\" and all its versions to the server bin? It is kept for 90 days. This file was on a computer at the last backup. The next backup will copy it again unless you delete it there too."` |
| `delete-warning` | `deleteCloudBackup` skips the phone branch (always the computer sentence) | `warn-phone.txt file delete dialog is "Move \"warn-phone.txt\" and all its versions to the server bin? It is kept for 90 days. This file was on a computer at the last backup. The next backup will copy it again unless you delete it there too.", expected "Move \"warn-phone.txt\" and all its versions to the server bin? It is kept for 90 days. Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete it there too."` |
| `delete-warning` | `deleteVersion` always uses the computer sentence | `warn-phone.txt v2 delete dialog is "Move v2 to the server bin? It is kept for 90 days. This version is the file's current version, and the file was on a computer at the last backup. The next backup will copy it again unless you delete the file there too.", expected "Move v2 to the server bin? It is kept for 90 days. This version is the file's current version. Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete the file there too."` |
| `backup-failure-notice` | `app.js`: `nameOf: folderDisplayName` | `after two failures: the notices are [… "files" …], expected [… "Documents" …]` |
| `exclusions` | `frontend/src/main/exclusions.js`: make `match` return `false` | `[smoke] exclusions: FAIL — timed out waiting for: (() => { const el = document.querySelector("#exclusions-modal .exclusion-preview-summary"); return !!el && el.textContent.includes('3 paths would be skipped'); })()` |
| `exclusions` | `dashboard.js`: remove the `clearPreview()` call from the add-rule handler | `[smoke] exclusions: FAIL — timed out waiting for: (() => { const summary = document.querySelector("#exclusions-modal .exclusion-preview-summary"); return !!summary && summary.textContent === '' && document.querySelectorAll("#exclusions-modal .exclusion-preview-item").length === 0; })()` |
| `icon-geometry` | remove the `.file-actions [data-tooltip]::after` rule | `file row overflow: file-list scrolls 1187 > 1174; empty folder file-info-btn scrolls 38 > 22; notes file-info-btn scrolls 38 > 22; readme.txt row scrolls 1187 > 1174; readme.txt file-info-btn scrolls 38 > 22; readme.txt file-preview-btn scrolls 40 > 22; server only.txt row scrolls 1187 > 1174; server only.txt file-info-btn scrolls 38 > 22; server only.txt file-preview-btn scrolls 40 > 22; versions.txt row scrolls 1187 > 1174; versions.txt file-info-btn scrolls 38 > 22; versions.txt file-preview-btn scrolls 40 > 22` |
| `narrow-layout` (320) | remove `.file-search-wrap { flex: 1 1 100% }` from the media block | `folder search box is 90.4 px wide, expected at least 200` |
| `narrow-layout` (320) | remove `.file-browser-header .breadcrumb-area { flex: 1 1 100% }` | `folder title overflows its area: 145 > 129` |
| `server-folders` | revert the chevron icon size to 'sm' | `2026-03-15 arrow is 14x14, expected 16x16` |
| `server-folders` | revert `.tree-toggle` colour to `var(--color-muted)` | `2026-03-15 arrow colour is rgb(110, 102, 88), expected the text colour rgb(40, 36, 29)` |
| `newer-server-conflict` | `frontend/src/main/sync-state.js`: make the `server_newer` branch return `outdated` | `timed out waiting for: (() => { … return !!span && span.textContent === "Newer on server · 1 file" && span.dataset.tone === "warn"; })()` |
| `newer-server-conflict` | `frontend/src/main/sync-state.js`: make the `conflict` branch return `outdated` | `timed out waiting for: Array.from(document.querySelectorAll('#toast-container .toast')).some((el) => el.textContent.includes("1 file changed here and on the server"))` |
| `download-newer` | `frontend/src/renderer/files.js`: make `downloadModalSummary` ignore `newerCount` (always `Files already on this PC are not changed.`) | `the download dialog reads {"title":"Download 3 files?","summary":"108 B into /home/alison/Projects/temp/wt-cbs-newer-sync/frontend/scripts/dev/.smoke/download-newer/files. Files already on this PC are not changed.","confirm":"Download 3 files"}, expected title Download 3 files?, summary "108 B into …/files. 2 newer files replace the local copies only if they did not change here."` |
| `download-newer` | `frontend/src/renderer/dashboard.js`: card button calls `openFolderView(folder)` with no `{ download: true }` | `timed out waiting for: document.getElementById('download-modal')` |
| `download-newer` | `frontend/src/main/engine-restore.js`: remove the live-history `listed` check from the `replaceNewer` guard in `restoreUnlocked` | `the download bar reads "Downloaded 3 files.", expected "Downloaded 2 of 3 files. 1 could not be downloaded."` |
| `download-newer` | `frontend/src/main/engine-restore.js`: remove `if (replaceNewer && now === null) throw new EngineError('local_changed')` before the publish | `the download bar reads "Downloaded 1 file.", expected "Downloaded 0 of 1 file. 1 could not be downloaded."` |
| `download-newer` | `frontend/src/main/engine.js`: drop `base === null ||` from the `replaceable` push in `localStatus` (legacy base-less entries excluded) | `the download dialog reads {"title":"Download 2 files?","summary":"75 B into /home/alison/Projects/temp/wt-cbs-newer-sync/frontend/scripts/dev/.smoke/download-newer/files. 1 newer file replaces the local copy only if it did not change here.","confirm":"Download 2 files"}, expected title Download 3 files?, summary "108 B into …/files. 2 newer files replace the local copies only if they did not change here."` |
| `download-newer` | `frontend/src/main/download-all.js`: route `replace === true` files to `engine.downloadMissing` instead of `engine.downloadServerNewer` | `the download bar reads "Downloaded 3 files.", expected "Downloaded 2 of 3 files. 1 could not be downloaded."` |
| `download-newer` | `frontend/src/main/engine-restore.js`: drop the `utimes` block (`if (target.mtime_ms > 0) …`) in `restoreUnlocked` | `notes/todo.md mtime is 1798410440086.3435 ms, expected 1798410439234 ms (within 1 ms)` |
| `app-window` | reloads the dashboard with a `securitypolicyviolation` collector, opens Documents, adds one inline style as a probe, then makes an `RTCPeerConnection` in the page with STUN and TURN servers on an external IPv4 address of this computer, counted by a TCP server and a UDP socket | the window shows `cbapp://app/index.html`; the load and the folder view report no content policy violation and the probe style reports one; the TCP and UDP counts stay 0 |
| `app-window` | remove `await ui.setProxy(CLOSED_PROXY)` in `app.js` | `the window reached the probe: 1 TCP connections, 0 UDP datagrams` |
| `app-window` | add `style="color:red"` to the `header` in `index.html` | `content policy violations: [{"directive":"style-src-attr","blocked":"inline",…}]` |

Defensive, not mutation-provable: the `probeResult` nonce+action guard in
`dashboard-live-state.js` prevents a result from another probe action
satisfying a wait. No current flow reuses a nonce across actions (each flow's
root is wiped and its nonces are unique), so there is no mutation that makes
the guard fire. It is verified by review of the helper, not by a flow run.

## What the fake server holds

Folder **Documents** (server folder `7`, linked to `scripts/dev/.harness/files`):

| Item | On the PC | On the server |
|---|---|---|
| `readme.txt` | yes | 3 versions (one from `alicomputer`; v3 is a restore of v1) |
| `versions.txt` | yes | 12 versions (`v1`–`v12`; `v5` has no device name) |
| `notes/todo.md` | yes | yes |
| `notes/long name with spaces.doc.txt` | yes | yes |
| `empty folder/` | yes (empty) | yes |
| `archive/` | no | yes |
| `old empty folder/` | no | yes, marked missing |
| `server only.txt` | no | yes (cloud-only) |

Folder **Projects** (server folder `8`, linked to `scripts/dev/.harness/files2`):

| Item | On the PC | On the server |
|---|---|---|
| (nothing seeded) | empty dir | empty tree |

The server keeps one tree per folder, so the same relative path can exist in
Documents and Projects with different bytes and its own missing state.

With `HARNESS_THIRD_FOLDER=1` the harness also seeds **Notebook** (server
folder `9`, linked to `scripts/dev/.harness/files3`), empty until a flow
writes into it. With `HARNESS_AGED_FOLDER=1` it holds one server-only file
`aged-notebook.txt` whose version is three days old: it is never on the PC
and, with auto-backup off, nothing scans it, so Notebook's `missing_count`
stays 0 while its `last_backup_at` reads three days back.

## Limits

- The fake server keeps data in memory; uploads last for one run.
- It implements the routes the desktop uses, not all of `docs/api.md`
  (the bin list is served empty and there are no other bin routes, no rate
  limits; account-data deletion marks folders binned and answers 410 on their
  routes).
- It also serves the web page files and the preview route (photos, video and
  Range), for the `web-photo`, `web-video`, `web-browse` and `web-day-browse`
  flows.
- Chromium cannot decode HEIC, so the `web-photo` flow does not prove that a
  HEIC picture shows.
- The `web-video` clip is H.264 that Chromium records in the harness. Chromium
  cannot play HEVC and does not apply the iOS rules for long press, permission
  to play or inline playback. So `web-video` does not prove that an iPhone Live
  Photo moves. Its lost-connection case sets `MediaError` code 2 by hand.
  It proves the HEIC photo with the clip as its picture with H.264 only.
- The `media-preview` flow uses short H.264 clips made on Linux. It does not
  prove HEVC, real iPhone files, seek in a long video, or Windows file
  behaviour.
- Only Jest checks that `media.handle` sends every chunk of a file. With the
  stream closed after the first chunk, the `media-preview` flow still passed;
  `main-media.test.js` then fails, first `a file of 2.5 MiB reads back exactly,
  in several chunks with no handle kept open`.
- import routes: the run advances one file per status read, not on a timer.
- It advertises `conflict_check: true` on folders and implements `base_sha256`,
  the `X-Base-Sha256` request header, conflict responses and the `x-mtime-ms`
  upload header (`putServerFile` is the smoke client helper, which sends
  `x-mtime-ms` from its `mtimeMs` option).
- It is a development tool. Do not use it as a contract test; the Jest and Go
  suites own that.
