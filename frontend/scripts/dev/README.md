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
