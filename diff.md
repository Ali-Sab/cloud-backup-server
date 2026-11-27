# Working Directory Changes

## Overview

This branch (`feat/store-files`) adds file backup storage on top of the existing metadata sync, migrates authentication from Bearer-only to cookie-first (with Bearer as fallback), and wires up a MinIO object store. The Electron frontend auth flow was also fixed to work from a `file://` origin.

---

## Infrastructure

### `docker-compose.yml`
- Removed obsolete `version: "3.8"` top-level key.
- Added **MinIO** service (object storage), a health-checked `minio` container and a one-shot `createbuckets` init container that creates the bucket on first startup.
- Backend service now depends on MinIO being healthy before starting, and receives five new env vars (`MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET`, `MINIO_USE_SSL`).
- Added `minio_data` named volume.

**Behaviour change:** `make up` now also starts MinIO. The backend will fail to start if MinIO is unreachable.

### `.env.example`
- Added MinIO configuration block with sensible dev defaults.

### `backend/Dockerfile`
- Bumped base image from `golang:1.23-alpine` to `golang:1.25-alpine`.

### `Makefile`
- Added `test-e2e` target that runs Playwright smoke tests via `npm run test:e2e`.

### `.gitignore`
- Added `backend/server` (compiled binary).
- Added Playwright output dirs: `frontend/e2e-report/` and `frontend/test-results/`.

---

## New: Object Storage Package

### `backend/internal/storage/storage.go` *(new file)*
A thin MinIO wrapper. Defines the `Backend` interface used by all handlers so tests can inject an in-memory fake without hitting a real server.

| Method | What it does |
|---|---|
| `PutObject` | Streams a reader into MinIO under a given key |
| `GetObject` | Returns a streaming reader + size for a key |
| `DeleteObject` | Removes a single object |
| `DeleteUserObjects` | Removes all objects prefixed `{userID}/` — used when a user changes their watched path |

Object keys follow the format `{userID}/{relativePath}` (e.g. `42/photos/2024/img.jpg`), scoping each user's backups in a flat namespace.

---

## New: Database Migration

### `backend/migrations/00008_create_file_backups.sql` *(new file)*
Creates the `file_backups` table with columns `(id, user_id, relative_path, size, checksum_sha256, object_key, backed_up_at)`. Unique constraint on `(user_id, relative_path)` so every user has at most one backup record per relative path.

---

## Backend: Go module

### `backend/go.mod` / `backend/go.sum`
- Bumped `go` directive to `1.25`.
- Added `github.com/minio/minio-go/v7 v7.0.100` and its transitive dependencies (`crc64nvme`, `md5-simd`, `cpuid/v2`, `msgp`, etc.).
- Minor version bumps for existing dependencies (`testify` 1.8→1.9, `golang.org/x/crypto`, `sync`, `sys`, `text`).

---

## Backend: Core Changes

### `backend/cmd/server/main.go`
- Initialises a `storage.Client` from env vars at startup; fatal if MinIO is unreachable.
- Passes the storage client to `api.NewRouter`.
- **Removed `ReadTimeout` and `WriteTimeout`** from the HTTP server — these would kill long-running uploads/downloads. `ReadHeaderTimeout` (10s) is kept to guard against Slowloris.

**Behaviour change:** The server no longer enforces a hard read/write deadline on individual requests. File uploads and downloads can now take as long as needed.

### `backend/internal/models/user.go`
- Added `FileBackup` struct: `(ID, UserID, RelativePath, Size, ChecksumSHA256, ObjectKey, BackedUpAt)`.

### `backend/internal/db/db.go`
- `SetWatchedPath` now returns `(wp, pathChanged, err)` — `pathChanged` is `true` when an existing row had a different path. Callers use this to trigger object-storage cleanup without re-querying.
- Added three new DB functions:
  - `UpsertFileBackup` — insert-or-update on `(user_id, relative_path)`; returns the assigned `id` and `backed_up_at`.
  - `GetFileBackup` — fetch a single backup record by `(user_id, relative_path)`.
  - `DeleteFileBackupsByUserID` — bulk-delete all backup records for a user (called on path change).

### `backend/internal/api/router.go`
- `NewRouter` now accepts a `storage.Backend` argument and passes it to `NewHandler`.
- Registered two new authenticated routes:
  - `PUT /api/files/backup/*` → `PutFileBackup`
  - `GET /api/files/backup/*` → `GetFileBackup`

### `backend/internal/api/handlers.go`

**Auth cookie support (all auth endpoints):**
- `GetSession` now accepts the access token from the `access_token` cookie (fallback when no Bearer header is present).
- `PostLogin` and `PostRegister` now call `setAuthCookies` after issuing tokens — sets `access_token` (`Path=/`) and `refresh_token` (`Path=/api/auth/refresh`) as `HttpOnly`, `SameSite=Lax` cookies in addition to returning them in the JSON body.
- `PostRefresh` now reads the refresh token from the JSON body **or** the `refresh_token` cookie. On auth failure it calls `clearAuthCookies` to wipe client cookies. On success it rotates the cookies.
- `PostLogout` now reads the refresh token from the JSON body **or** cookie; revokes it if present and always calls `clearAuthCookies`. The request body is now entirely optional — logout is fully idempotent.

**`SameSite=Strict` → `SameSite=Lax`:** Changed on all cookie writes. `Strict` prevented Electron (loading from `file://`) from attaching cookies to cross-origin requests to `localhost:8080`. Note: Electron's renderer still can't use cookies due to the `file://` scheme (see Frontend section); cookies work normally in browser clients such as Insomnia.

**`PutWatchedPath` — path-change cleanup:**  
When `SetWatchedPath` reports `pathChanged=true`, the handler now also deletes the user's objects from MinIO and their `file_backups` DB records. Both are best-effort (failures are logged, not returned to the client) because the DB record is the source of truth — if MinIO deletion partially fails, the next upload of the same path will overwrite.

**New backup handlers:**

`PutFileBackup` (`PUT /api/files/backup/*`):
1. Extracts the `relative_path` from the chi wildcard and rejects paths containing `..`.
2. Requires `X-Checksum-SHA256` and `X-File-Size` headers.
3. If a record already exists with the same checksum, returns `{ skipped: true }` without reading the body — efficient for unchanged files.
4. Otherwise streams the request body into MinIO and upserts the DB record.

`GetFileBackup` (`GET /api/files/backup/*`):
1. Looks up the DB record for `(userID, relativePath)`.
2. Streams the object from MinIO to the response with `Content-Disposition: attachment`.
3. Returns 500 if the DB record exists but the object is missing (orphaned record).

**`PostForgotPassword` — dev mode anti-enumeration disabled:**
Previously returned a generic `200` for unknown emails (to prevent enumeration). Now returns `404 "no account found with that email"` so misconfigured dev accounts are obvious. A comment marks where to re-enable the safe behaviour before production.

**`extractBearerToken` moved** from `handlers.go` to `middleware.go` (it is used by both `requireAuth` and `GetSession`).

### `backend/internal/api/middleware.go`
- `extractBearerToken` moved here from handlers.go; simplified to use `strings.HasPrefix`.
- `corsMiddleware` now **reflects the request `Origin`** header rather than setting `Access-Control-Allow-Origin: *`. This is required for `credentials: 'include'` to work — browsers reject credentialed cross-origin requests against a wildcard origin. Falls back to `http://localhost:5173` if no `Origin` is sent.
- Added `Access-Control-Allow-Credentials: true` header.
- `requireAuth` now accepts the access token from the `access_token` cookie as a fallback to the Bearer header, mirroring the `GetSession` change.
- Added `X-Checksum-SHA256` and `X-File-Size` to `Access-Control-Allow-Headers` (required for upload preflight).

### `backend/api/openapi.yaml`
- Updated `info.description` to document cookie auth and the dual-transport (cookie + Bearer) approach.
- Version bumped to `0.2.4`.
- `forgot-password` description updated to reflect the dev-mode 404 behaviour; added `404` response to the spec.
- `RefreshRequest.refresh_token` and `LogoutRequest.refresh_token` marked optional (both endpoints now accept either the JSON field or the cookie).
- Added `Backup` tag and full spec for `PUT /api/files/backup/{relative_path}` and `GET /api/files/backup/{relative_path}` including `UploadFileResponse` schema.
- Added `CookieAuth` security scheme alongside `BearerAuth`.

---

## Backend: Tests

### `backend/internal/api/handlers_test.go`
- `newTestRouter` / `newTestRouterWithSvc` updated to pass `nil` storage to `NewRouter`.
- Session tests (`TestGetSession_*`) switched from `Authorization: Bearer` header to `access_token` cookie, reflecting that the primary auth mechanism is now cookies.
- `TestGetSession_MalformedAuthHeader` renamed to `TestGetSession_NoCookie` — verifies a bare Bearer header (no cookie) returns `logged_in: false`.
- `TestCORSPreflightRequest` updated: expected origin is now `"http://localhost:3000"` (reflected from request) and `Access-Control-Allow-Credentials: true` is asserted.
- Added upload/download validation tests (no DB/storage needed): missing checksum header, missing file-size header, path traversal (upload and download), empty path.
- Backup endpoints added to `TestFileEndpoints_RequireAuth`.

### `backend/internal/api/integration_test.go`

**Test infrastructure changes:**
- Added in-memory `memStore` implementing `storage.Backend` — used instead of real MinIO in integration tests. Thread-safe; tests can inspect `store.objects` directly.
- `setupTestServer` now delegates to `setupTestEnv` which returns `(server, store, pool)`. Two helper wrappers added: `setupTestServer` (server only) and `setupTestServerWithStore` (server + store). Tests that need direct DB access use `setupTestEnv`.
- `registerAndLogin` now returns `*http.Client` with a cookie jar instead of a raw access token string. All subsequent requests go through the jar so auth cookies are handled automatically.
- `authGet` / `authPut` signatures changed: take `*http.Client` instead of `token string` — no manual `Authorization` header injection.
- `postJSONWithClient` added for authenticated POSTs through a jar.
- `postRefresh` / `postRefreshWithCookie` / `postLogout` helpers added. `postRefreshWithCookie` bypasses the jar to inject a specific token value — used for theft-detection and expiry tests that need to replay a revoked token.
- `cookieValue` helper extracts a named cookie from a response.
- Cleanup truncation now includes `file_backups`.

**Auth test changes:**
- `TestIntegration_Register` / `TestIntegration_LoginSuccess`: now assert cookies are set rather than tokens in body.
- `TestIntegration_RefreshTokenRotation`: rotates via cookie jar; asserts the cookie changes.
- `TestIntegration_TheftDetection`: uses `postRefreshWithCookie` to re-present the revoked token from outside the jar.
- `TestIntegration_Logout`: after logout the jar has no cookie, so a refresh attempt gets `400` (no token) rather than `401`.
- `TestIntegration_ForgotPasswordUnknownUser`: updated to expect `404` instead of `200`.

**New backup integration tests:**
- `TestIntegration_UploadFile_HappyPath` — upload lands in store; response has correct fields.
- `TestIntegration_UploadFile_SkipsIfChecksumMatches` — second upload with same checksum returns `skipped: true`; store has only one object.
- `TestIntegration_UploadFile_OverwritesOnChecksumChange` — changed checksum causes a real upload.
- `TestIntegration_DownloadFile_HappyPath` — bytes round-trip correctly.
- `TestIntegration_DownloadFile_NotFound` — 404 when no record exists.
- `TestIntegration_ChangingPath_CleansUpBackups` — changing watched path wipes both the store object and the DB record; download returns 404 afterwards.
- `TestIntegration_BackupsIsolatedPerUser` — user B cannot download user A's file.
- `TestIntegration_UploadFile_ZeroBytes` — empty files are accepted.
- `TestIntegration_UploadFile_EmptyPath` — trailing-slash path returns 400.
- `TestIntegration_DownloadFile_PathTraversal` — `..` paths return 400.
- `TestIntegration_DownloadFile_OrphanedRecord` — DB record exists but object is gone; returns 500.
- `TestIntegration_RefreshToken_Expired` — inserts an already-expired token directly into the DB; refresh returns 401 with "expired" message.
- `TestIntegration_ResetToken_Expired` — same pattern for password-reset tokens.

---

## Frontend

### `frontend/src/main.js`
- **Removed** in-memory token store (`accessToken`/`refreshToken` vars) and the four IPC handlers that managed them (`get-access-token`, `get-refresh-token`, `set-tokens`, `clear-tokens`).
- Added `upload-file` IPC handler. Streams a file from disk to the backend backup endpoint using Node's `http`/`https` modules (not `fetch`) to support streaming with a known `Content-Length`. Computes SHA-256 by streaming (no buffering). Auth is now via `Authorization: Bearer <accessToken>` passed as a parameter rather than reading from Electron's cookie store.
- `session` removed from Electron imports (no longer needed).
- Added `E2E_SELECT_DIR` env var bypass in the directory picker for E2E tests.

### `frontend/src/preload.js`
- **Removed** `getAccessToken`, `getRefreshToken`, `setTokens`, `clearTokens` IPC bridges (corresponding to the removed main-process handlers).
- Added `uploadFile(rootPath, relativePath, apiBaseUrl, accessToken)` — passes `accessToken` through to the main process.

### `frontend/src/renderer/api-client.js`
**Root problem being fixed:** Electron loads the renderer from `file://`. Cookies set by `http://localhost:8080` are never stored or sent by Electron's Chromium because the scheme differs — `SameSite=Lax` or `Strict` both fail. The Electron-specific code that read/wrote tokens via IPC was also removed from the main process, leaving `TokenStore` calling methods that no longer exist (`window.electronAPI.getAccessToken()` → `TypeError` on startup → "Connection Error" banner).

**Changes:**
- `TokenStore` now uses an in-memory object `_mem` in Electron instead of calling the removed IPC methods. In non-Electron contexts (tests, browser) it still uses `localStorage`.
- `_isElectron()` guard uses `'electronAPI' in window` instead of `!!window.electronAPI` (safer, suppresses TypeScript hint).
- `APIClient.post()` now captures `access_token` / `refresh_token` from any successful response body (in Electron only) and stores them via `TokenStore.store()` before returning to the caller. This means tokens from login/register/refresh are available immediately for the next `_doRequest`.
- `_doRefresh` simplified — no longer needs special Electron handling; sends `refresh_token` from memory in the JSON body, same as before.
- `credentials: 'include'` added to all three fetch sites (`post`, `_doRequest`, `_doRefresh`).

**Behaviour change:** In Electron, auth tokens live in JS memory for the process lifetime (cleared on logout or session expiry). Sessions do not survive app restarts. In browser/test contexts behaviour is unchanged — `localStorage` is used.

### `frontend/src/renderer/api.js`
- Added `uploadFile` method was removed from here (it moved to IPC via `main.js`). *(Check exact diff if needed — minor wiring changes.)*

### `frontend/src/renderer/auth.js`
- Minor wiring changes to accommodate cookie-based session flow.

### `frontend/src/renderer/files.js`
- `uploadFiles` now reads `window.TokenStore.getAccessToken()` and passes the token to `electronAPI.uploadFile(...)` as the fourth argument.

### `frontend/__tests__/files.test.js` *(new file)*
Unit tests for the files renderer module.

### `frontend/package.json` / `frontend/package-lock.json`
- Added `@playwright/test` and `playwright` as dev dependencies.
- Added npm scripts: `test:e2e`, `test:e2e:headed`, `test:e2e:debug`.

### `frontend/e2e/` *(new directory)*
Playwright E2E smoke tests for the Electron app. Requires `make up` (backend running).

### `frontend/playwright.config.js` *(new file)*
Playwright configuration for Electron E2E tests.
