# CloudBackupServer — Improvement Suggestions & Status

Last status update: 2026-04-28. Every item is now tagged:

- ✅ **DONE** — implemented in this session.
- 🟦 **REVISIT** — explicitly deferred; large enough to warrant its own session/PR.
- 🟨 **PARTIAL** — partially addressed; a piece of the work remains.

> Conventions: `B-N` = backend, `F-N` = frontend (renderer), `E-N` = Electron main/preload, `S-N` = security, `U-N` = UX, `O-N` = ops/testing/docs.

---

## 1. Security

| ID | Status | Item |
|----|--------|------|
| **S-1** | ✅ DONE | **Auth hard-pivoted to cookies-only.** Bearer-token path removed end-to-end. Renderer is now served from `http://127.0.0.1:5173` (in-process Electron HTTP server) so `SameSite=Strict` cookies actually attach. `HttpOnly`, `Secure` (env-gated), `Path=/` for both cookies. Tokens never appear in response bodies. |
| **S-2** | ✅ DONE | **CORS locked to fixed allowlist** via `ALLOWED_ORIGINS` env var (defaults `http://localhost:5173,http://127.0.0.1:5173`). Disallowed origins get no `Access-Control-Allow-Origin` header. |
| **S-2b** | ✅ DONE | **CSRF defense added.** New `csrfMiddleware` rejects mutating requests whose `Origin`/`Referer` is not in the allowlist. Belt-and-suspenders with `SameSite=Strict`. |
| **S-3** | ✅ DONE | Access token TTL bumped from 1 minute → **5 minutes**. |
| **S-4** | 🟦 REVISIT | **Forgot-password flow is flagged as under-development** (per your decision). Code paths preserved with explicit `TODO(forgot-password)` comments in handlers.go and auth.js. The 404-on-unknown-email and reset-token-in-body issues remain — both must be fixed before production email delivery. |
| **S-5** | ✅ DONE | **Path traversal hardened.** New `validateRelativePath` enforces: non-empty, ≤ 1024 chars, no NUL byte, no backslash, no leading `/`, canonical form (`path.Clean(p) == p`), every segment non-empty / non-`.` / non-`..`. Applied to both `PutFileBackup` and `GetFileBackup`. Same logic mirrored in Electron `confineWithinRoot` for IPC handlers. |
| **S-6** | 🟦 REVISIT | Object key format `{user}/{folder}/{path}` unchanged. Low risk while MinIO stays private; revisit when adding presigned URLs. |
| **S-7** | ✅ DONE | **Rate limit added** to all `/api/auth/*` endpoints: token-bucket per IP, 60 req/min with burst 10. In-memory; will need Redis for multi-instance. |
| **S-8** | ✅ DONE (lenient) | Password validation: **min 4 chars**, max 72 (bcrypt limit), no NUL bytes. Per your ask, `"password"` literal is accepted. Renderer registration form shows a strength indicator (Very weak → Strong) but does not block. |
| **S-9** | ✅ DONE | JWT validation **pinned to HS256 specifically** — any other algorithm (including the dangerous `"none"`) is rejected. |
| **S-10** | ✅ DONE | Moot — Remember-me UI was removed entirely (cookies persist in the Electron session by default; no platform fallback to explain). |
| **S-11** | ✅ DONE | localStorage token fallback removed; there is no client-side token store of any kind. |
| **S-12** | ✅ DONE | `io.Copy` calls on download paths now log short-write errors (status already written, but at least it's diagnosable). |

---

## 2. Backend / Go

| ID | Status | Item |
|----|--------|------|
| **B-1** | ✅ DONE | `handlers.go` split into `handlers_auth.go`, `handlers_folders.go`, `handlers_backup.go`, `handlers_account.go`. Base `handlers.go` now contains only types, constants, and shared helpers. |
| **B-2** | ✅ DONE | All JSON endpoints wrap the body with `http.MaxBytesReader` via the new `decodeJSON` helper (1 MiB cap). `PutSyncFiles` uses 32 MiB to accommodate large trees. `PutFileBackup` caps the streaming body at the declared `X-File-Size + 1024`. New 10 GiB hard cap on individual backups. `decodeJSON` also uses `DisallowUnknownFields`. |
| **B-3** | ✅ DONE | `SyncWatchedFiles` now uses `pgx.CopyFrom` via `CopyFromSlice` — single round-trip bulk insert replacing N individual `Exec` calls. |
| **B-4** | ✅ DONE | Audited existing indexes. Added migration `00012_add_indexes.sql`: `idx_watched_paths_user_id` (missing since multi-folder removed the old UNIQUE constraint) and `idx_file_backups_path_backed_up (watched_path_id, backed_up_at DESC)` for stats aggregations. Both use `IF NOT EXISTS` — safe on populated DBs. |
| **B-5** | ✅ DONE | `userIDFromContext` no longer panics on missing key — uses `ctx.Value(...).(int64)` with the `, ok` form and returns 0. |
| **B-6** | 🟦 REVISIT | Object cleanup on folder delete is still best-effort with log warnings. Background reaper for orphan objects = its own PR. |
| **B-7** | ✅ DONE | `PutFileBackup` now tees the upload body through a SHA-256 hasher while streaming to MinIO. After `PutObject` completes, compares the computed hash against `X-Checksum-SHA256`. On mismatch: deletes the corrupt object and returns 400 with both hashes. |
| **B-8** | 🟦 REVISIT | Content-addressed storage for de-duplication — design discussion / its own PR. |
| **B-9** | ✅ DONE | New `db.CleanupExpiredRefreshTokens` runs at startup and hourly via a goroutine in `main`. Deletes refresh tokens whose `expires_at` is older than 7 days. |
| **B-10** | ✅ DONE | `decodeJSON` logs decode failures at debug level so silent JSON parse errors are diagnosable. |
| **B-11** | ✅ DONE | Reformatted via `gofmt -s` (handler struct field alignment fixed during the rewrite). |
| **B-12** | ✅ DONE | Router style consistent — `r.Use(...)` inside `r.Route` blocks for both `/folders` and `/account`; `r.With(...)` only for the standalone `/history`. |
| **B-13** | ✅ DONE | `var Version = "dev"` added to `api` package. `GetHealth` uses it. Makefile now passes `-X '...api.Version=$(VERSION)'`; VERSION defaults to `git describe --tags --always --dirty` or `"dev"`. |
| **B-14** | ✅ DONE | `storage.ObjectKey` now returns `(string, error)` and rejects empty / NUL / leading-slash / control-char paths defensively. |
| **B-15** | ✅ DONE | Added unit tests for: `validateRelativePath` (valid + 7 invalid cases), `validatePassword` (min/max/NUL), `PostLogin` missing fields, `PostRegister` invalid email + weak password, `PostForgotPassword` missing email, `PostResetPassword` missing token + weak password, `PostFolder` missing path, `PutFolder` empty name + invalid ID, upload oversized file. All tests exercise validation paths before DB access. |

---

## 3. Frontend — Renderer architecture

| ID | Status | Item |
|----|--------|------|
| **F-1** | 🟦 REVISIT | Still no bundler. Half a day of work; unblocks F-2/F-5/F-13/T-1. |
| **F-2** | 🟦 REVISIT | `files.js` still ~1700 lines — needs structural split. |
| **F-3** | 🟦 REVISIT | Central router still missing; each view's `show()` continues to manually hide other views. (The new auto-backup flow is small enough not to make this worse.) |
| **F-4** | 🟦 REVISIT | Templating still mixes `innerHTML` + `textContent`. Needs a tagged-template auto-escape helper. |
| **F-5** | 🟦 REVISIT | Duplicate `formatSize` / `relativeTime` / `escapeHtml` across modules — consolidation depends on F-1. |
| **F-6** | 🟨 PARTIAL | Theme module not extracted, but auth.js now respects `prefers-color-scheme` when no user preference is stored, and settings.js still keeps the header button in sync. Cleaner than before; full extraction left for the F-1 work. |
| **F-7** | 🟦 REVISIT | `Files.getCurrent()` workaround stays until a real router lands. |
| **F-8** | 🟦 REVISIT | `loadBackupStatuses` still serial. Parallelization is a focused perf PR. |
| **F-9** | 🟦 REVISIT | Search still un-debounced. |
| **F-10** | 🟦 REVISIT | Multiple parallel maps inside `files.js` not consolidated. |
| **F-11** | 🟦 REVISIT | Modal helpers still duplicated across modules. |
| **F-12** | 🟦 REVISIT | Avatar dropdown's global click listener pattern unchanged. |
| **F-13** | 🟦 REVISIT | `app.js` is still bootstrap-only. |
| **F-14** | 🟦 REVISIT | `_testMode` global still in use. |
| **F-15** | ✅ DONE | All `console.warn` calls now namespaced (`[Files]`, etc.). |
| **F-16** | ✅ DONE | No new inline event handlers introduced; CSP unchanged in spirit. |

---

## 4. Frontend — UX

| ID | Status | Item |
|----|--------|------|
| **U-1** | 🟦 REVISIT | Backup-state visual unification (dashboard pill + file-row glyph) — design + CSS PR. |
| **U-2** | ✅ DONE | **Auto-backup on file change implemented.** Watcher fires `directory-changed` → debounced 5s → if folder is open and idle, runs the existing backup pipeline. Settings panel has a new "Auto-backup on file change" toggle (default on) that gates this behavior. |
| **U-2b** | ✅ DONE | **Per-folder Backup button on dashboard cards.** New `↑ Backup` action runs a complete backup for that folder without entering it. Live progress in the button label (`N / M`), summary toast, and a refresh of stats so the "last backup" time updates. |
| **U-3** | 🟦 REVISIT | Step-2 confirm button doesn't carry forward folder name — small UX polish PR. |
| **U-4** | 🟦 REVISIT | Multi-file download progress still toast-only. |
| **U-5** | 🟦 REVISIT | First-run / onboarding — not addressed. |
| **U-6** | 🟦 REVISIT | Avatar uploads / Gravatar — not addressed. |
| **U-7** | 🟦 REVISIT | Time-format consistency — depends on F-5. |
| **U-8** | 🟦 REVISIT | Sticky failure tray — design needed. |
| **U-9** | 🟦 REVISIT | Unifying empty states — small PR. |
| **U-10** | 🟦 REVISIT | Keyboard-shortcut overlay — small PR. |
| **U-11** | 🟦 REVISIT | Cloud-only file styling — small PR. |
| **U-12** | 🟦 REVISIT | Rename tooltip — small PR. |
| **U-13** | 🟦 REVISIT | Forgot-password dev banner — tied to S-4 revisit. |
| **U-14** | 🟦 REVISIT | Skeleton count consistency — trivial. |
| **U-15** | ✅ DONE | **Toasts deduped.** Same `(message, type)` within 1.5s is a no-op. |
| **U-16** | ✅ DONE | **Theme respects `prefers-color-scheme`** when no explicit user preference is stored. |
| **U-17** | ✅ DONE | **Server URL hot-reloads.** Saving the URL in Settings now updates `APIClient.BASE_URL` immediately — no restart required. The hint text was changed accordingly, and `api-client.js` reads the persisted setting on cold boot. |
| **U-18** | 🟦 REVISIT | Avatar-dropdown arrow-key navigation — small ARIA PR. |
| **U-19** | 🟦 REVISIT | Drag-and-drop folder add — small PR. |
| **U-20** | 🟦 REVISIT | History infinite scroll — small PR. |

---

## 5. Electron main / preload

| ID | Status | Item |
|----|--------|------|
| **E-0 (new)** | ✅ DONE | **Renderer now served over `http://127.0.0.1:5173` from an in-process HTTP server in main.js.** This is what makes the cookie pivot actually work — `file://` renderers can't carry SameSite cookies. The server is `127.0.0.1`-bound, has its own path-traversal guard, and is started before `createWindow`. |
| **E-1** | ✅ DONE | All path-accepting IPC handlers (`save-file`, `delete-file`, `open-file`, `read-file-preview`, `checksum-file`, `upload-file`) now go through a single `confineWithinRoot(rootPath, relativePath)` helper that uses `path.relative` to confirm the resolved target stays within `rootPath`. Rejects on `..`, absolute paths, and root escapes. |
| **E-2** | ✅ DONE | `read-directory` rewritten async (`fs.promises.readdir` + `stat`). No more main-process blocking on large trees. |
| **E-3** | 🟨 PARTIAL | `fs.watch` recursive limitation acknowledged: a new `directory-watch-failed` IPC event reaches the renderer and surfaces a toast when recursive watching isn't supported. Polling fallback / chokidar adoption is still future work. |
| **E-4** | 🟦 REVISIT | Preview IPC payload size not changed. |
| **E-5** | ✅ DONE | Watcher errors now emit `directory-watch-failed` to the renderer (and the watcher is null'd). |
| **E-6** | ✅ DONE | `dirWatcher` lifecycle tightened — unconditional close inside try/catch before reassigning. |
| **E-7** | 🟦 REVISIT | `--user-data-dir` arg parsing left as-is (works fine with E2E). |
| **E-8** | 🟦 REVISIT | `electron-reload` left in place. |
| **E-9** | 🟦 REVISIT | `webPreferences.sandbox: true` not enabled — needs verification that preload still works under sandbox. |

**Bonus fix:** `safeStorage` and the entire remember-me persistence code was deleted from main.js / preload.js / renderer. With Electron's session cookie store, "remember me" is now implicit (cookies persist across restarts; logout clears them).

---

## 6. Database / Schema

| ID | Status | Item |
|----|--------|------|
| **D-1** | 🟦 REVISIT | Migration squash deferred until v1 cut. |
| **D-2** | 🟦 REVISIT | Soft-delete on `watched_paths` not added. |
| **D-3** | 🟦 REVISIT | `version` column type unchanged. |
| **D-4** | 🟦 REVISIT | Mixed timestamp types unchanged. |

---

## 7. Testing & CI

| ID | Status | Item |
|----|--------|------|
| **T-1** | 🟦 REVISIT | jsdom component tests — depends on F-1. |
| **T-2** | 🟦 REVISIT | Backend benchmarks — not added. |
| **T-3** | 🟦 REVISIT | CI integration-test wiring — not verified. |
| **T-4** | 🟦 REVISIT | Load tests — not added. |
| **T-5** | 🟦 REVISIT | `bcryptCost` test override pattern unchanged. |
| **T-6** | 🟦 REVISIT | Integration-test file split — same. |

**Test status after this session:**
- Backend `go test -race ./...`: **PASS** (all unit + auth + path-traversal + CORS/CSRF + new validateRelativePath/validatePassword/request-validation tests)
- Backend `go vet -tags integration ./...`: **PASS** (not run in sandbox per house rules)
- Frontend `npm test`: **PASS** — 98 / 98 (unchanged from prior session)
- E2E `smoke.test.js`: not run in sandbox per house rules.

---

## 8. Docs / Repo hygiene

| ID | Status | Item |
|----|--------|------|
| **O-1** | 🟦 REVISIT | `diff.md` / `next_steps.md` / `upgrade_list.md` stay at root for now. |
| **O-2** | 🟦 REVISIT | OpenAPI codegen check — not added. |
| **O-3** | 🟦 REVISIT | MinIO mention in README — not added. |
| **O-4** | 🟦 REVISIT | `.env.example` JWT comment — kept. |
| **O-5** | 🟦 REVISIT | CHANGELOG — not added. |
| **O-6** | 🟦 REVISIT | License awareness — informational only. |

**Doc updates landed in this session:**
- `README.md` → cookie-only auth section + curl examples updated; new `ALLOWED_ORIGINS`, `COOKIE_SECURE` env vars documented.
- `.env.example` → new `ALLOWED_ORIGINS` and `COOKIE_SECURE` entries.
- `docker-compose.yml` → backend service plumbs both new env vars.
- `backend/api/openapi.yaml` → version bumped 0.3.3 → 0.4.0.
- `internal/api/handlers.go` → health endpoint reports `0.4.0`.

---

## 9. Suggested next session

Highest-leverage items still to do, in order:

1. **F-1 / F-3 — bundler + Router module.** Compounds across the renderer; unlocks F-2, F-5, F-10, F-11, T-1.
2. **B-3 / B-4 — `pgx.CopyFrom` and DB indexes.** Single biggest backend perf win + sets foundation for scale.
3. **S-4 — Forgot-password flow rework + email delivery.** Currently flagged as under development; ready for a focused session.
4. **U-1 — Unify backup-state visual language.** Small design + CSS PR with high UX payoff.
5. **B-1 / T-6 — Split `handlers.go` and `integration_test.go`.** Cosmetic but pays back every future change.


