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

- `scripts/dev/steps/ui-alignment.js` — opens `versions.txt`'s metadata and checks the version-history layout: dates share one left edge, the actions row sits below each row's facts, the actions fit inside the list, and the seeded v1–v12 badges really do differ in width. It throws on a regression.
- `scripts/dev/steps/list-alignment.js` — opens Activity and Account and checks right edges: the time and size columns share one edge across activity rows; across device rows the metadata cells share one right edge, and each Revoke button sits at its row's content edge. It throws and prints the measurements on a mismatch.
- `scripts/dev/steps/icon-geometry.js` — opens a folder and measures every file-row icon button: the SVG must be square, 14/16/20 px, non-zero and centred in its button. Catches an icon that is present in the DOM but squeezed to nothing by padding.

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
`{ name, timeoutMs, run(t) }`; `name` must equal the file base name. `t` is a
`SmokeClient` (`scripts/dev/smoke/client.js`): page eval and waits, real
`docs/api.md` calls to the fake server, and the flow's files and engine index
on disk. Auto-backup is switched off and verified before each flow.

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
| `signout-signin` | signs out from the avatar menu, then signs in again | sign-out sends `POST auth/logout` (the old token answers 401), the app reports signed out then signed in, and the old token stays 401 |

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
| any cloud-button flow | drop its button from the `padding: 0` rule | `icon geometry: <class>: icon is 0xN` (`cloud-archive-btn` in `move-to-cloud`, `cloud-download-btn` in `download`, `cloud-delete-btn` in `delete-cloud`) |

## What the fake server holds

Folder **Documents** (server folder `7`, linked to `scripts/dev/.harness/files`):

| Item | On the PC | On the server |
|---|---|---|
| `readme.txt` | yes | 3 versions (one from `alicomputer`) |
| `versions.txt` | yes | 12 versions (`v1`–`v12`; `v5` has no device name) |
| `notes/todo.md` | yes | yes |
| `notes/long name with spaces.doc.txt` | yes | yes |
| `empty folder/` | yes (empty) | yes |
| `archive/` | no | yes |
| `old empty folder/` | no | yes, marked missing |
| `server only.txt` | no | yes (cloud-only) |

## Limits

- The fake server keeps data in memory; uploads last for one run.
- It implements the routes the desktop uses, not all of `docs/api.md`
  (no bin, no account deletion, no rate limits).
- It is a development tool. Do not use it as a contract test; the Jest and Go
  suites own that.
