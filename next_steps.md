# Next Steps

## File download (Electron)

Auth works end-to-end but there is no save-to-disk functionality yet.

- Add a `download-file` IPC handler in `frontend/src/main.js` that streams the
  HTTP response body to a local path using `fs.createWriteStream`, mirroring how
  upload uses `fs.createReadStream`.
- Add the corresponding `downloadFile` bridge in `frontend/src/preload.js`.
- Wire up download UI in `frontend/src/renderer/files.js` — per-file download
  button or context menu that calls `electronAPI.downloadFile(...)`.

## Persistent sessions across app restarts

Tokens live in `_mem` which is cleared when the Electron process exits. Users
must log in again every time they relaunch the app.

Options (pick one):
- **`safeStorage` API** — Electron's built-in encrypted credential store
  (uses OS keychain). Store the refresh token there on login, read it back on
  startup, attempt a silent refresh before showing the login form.
- **Accept the limitation** — acceptable if the app is expected to run
  continuously (e.g. as a background agent that never fully quits).

## Production hardening for forgot-password

Two dev-mode behaviours to reverse before shipping:

1. `POST /api/auth/forgot-password` currently returns `404` when the email is
   not found. Should return a generic `200` to prevent email enumeration.
2. `reset_token` is returned directly in the response body. Should be removed
   from the response and delivered by email instead.

Both locations are marked with `// DEV MODE` comments in
`backend/internal/api/handlers.go`.
