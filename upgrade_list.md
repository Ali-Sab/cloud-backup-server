# CloudBackupServer — UI Upgrade List

Audited every screen, component, and interaction in the frontend. Upgrades are ranked by
**Benefit / Difficulty ratio** — highest ROI items first. Difficulty and Benefit are scored 1–5.

---

## What the UI currently has

| Screen | Works well | Weak |
|--------|-----------|------|
| Session status | Loads quickly, shows email | No avatar, no role/plan info |
| Login / Register | Autocomplete, remember-me, forgot-password flow | No loading state on submit, no field-level errors, no password reveal |
| Forgot / Reset password | Dev token pre-fill is clever | No confirmation UX, no countdown |
| Dashboard | Stats per folder (size, count, last backup), toasts, confirmation on delete | No health indicator, no total summary, cards are visually flat |
| File browser | Breadcrumb nav, inline expand, backup status icons, metadata modal, cloud-only handling | No overall progress, no file type icons, no search/filter, info button is invisible until hover |
| Toasts | Slide-up animation, success/error types, auto-dismiss | Not dismissable by click, no icon, no queue priority |
| Metadata modal | All fields, action buttons, Escape key | Long path wraps badly, no copy button, no external link |

## What it definitely lacks

- **Global progress / status bar** — no way to see a backup running from the dashboard
- **Folder health at a glance** — have to open a folder to know if anything needs backup
- **Loading skeletons** — "Loading…" text is not a high-end pattern
- **Field-level form errors** — errors show below the form, not next to the offending input
- **Button loading states** — form submits give no feedback (button doesn't change)
- **Password reveal toggle** — missing on all password inputs
- **File type differentiation** — every file is 📄, no extension-based icons
- **Overall backup progress bar** — individual spinners but no "3 / 15 files" counter
- **Search / filter** — file browser has no way to find a specific file
- **Sort options** — files are sorted folders-first then alphabetically; no user control
- **Dismissable toasts** — toasts cannot be clicked away early
- **Copy to clipboard** — no way to copy paths, checksums, or tokens from the modal
- **Account panel** — no way to change email/password from inside the app
- **Keyboard shortcuts** — Escape works in modal; nothing else
- **Empty state quality** — plain italic text, no illustration or strong CTA
- **Drag-and-drop** — no way to drag files into or out of the browser
- **Activity / history log** — no record of past backups
- **Settings / preferences** — no backup schedule, notification, or theme controls
- **Light mode** — hardcoded dark; no toggle
- **Responsive layout** — no media queries; unusable below ~700px wide
- **Accessibility depth** — minimal ARIA; no focus trap in modal; no skip-to-content

---

## Upgrade list — ranked by Benefit ÷ Difficulty

Scale: Benefit 5 = transforms the experience / Difficulty 5 = multi-day architectural work

---

### TIER 1 — Quick wins (Difficulty ≤ 2, Benefit ≥ 3)

| # | Upgrade | Benefit | Difficulty | Files | Notes |
|---|---------|---------|------------|-------|-------|
| ✅ 1 | **Button loading states** — disable + swap text to spinner on form submit and Backup Now | 5 | 1 | auth.js, files.js, styles.css | Prevents double-submit; biggest perceived quality jump for minimal code |
| ✅ 2 | **Field-level error highlights** — red border + focus on the bad input, not just text below | 4 | 1 | auth.js, styles.css | Standard UX. Add `input.error` class, shake animation optional |
| ✅ 3 | **Password reveal toggle** — eye icon inside password inputs | 4 | 1 | auth.js, styles.css | Required for any credible auth form |
| ✅ 4 | **Dismissable toasts** — click to close early; also show a close × | 3 | 1 | ui.js, styles.css | Toasts sometimes obscure content; click-to-dismiss is expected |
| ✅ 5 | **Toast icons** — ✓ prefix for success, ✕ for error | 3 | 1 | ui.js, styles.css | Faster reading; color alone is not enough for accessibility |
| ✅ 6 | **Folder health dot on dashboard cards** — colored badge (green/amber/red) based on last-backup age | 5 | 2 | dashboard.js, styles.css | Single most useful dashboard information; tells you which folders need attention without opening them |
| ✅ 7 | **Explicit disabled-button styles** — `cursor: not-allowed`, reduced opacity, no hover effect | 3 | 1 | styles.css | Currently no explicit CSS rule; browser default is weak |
| ✅ 8 | **Backup status bar in file browser header** — "X / Y files backed up" counter | 5 | 2 | files.js, styles.css | Gives instant read on how complete a backup is without reading every row |
| ✅ 9 | **Info button always visible** — remove opacity:0 hiding; use subtle color instead | 4 | 1 | styles.css | Currently invisible until hover; users have no idea it exists |
| ✅ 10 | **Copy-to-clipboard in metadata modal** — copy button next to path and SHA-256 | 3 | 1 | files.js, styles.css | Paths and checksums are useless if you can't copy them |

---

### TIER 2 — Medium effort, high impact (Difficulty 2–3, Benefit 4–5)

| # | Upgrade | Benefit | Difficulty | Files | Notes |
|---|---------|---------|------------|-------|-------|
| ✅ 11 | **File type icons** — map extension to icon (image, video, audio, code, archive, pdf, doc, etc.) | 4 | 2 | files.js, styles.css | All files look identical today; icons are the primary visual differentiator in any file browser |
| ✅ 12 | **Overall backup progress bar** — animated bar under the header during a backup run, showing "Uploading 3 / 15 — 2 failed" | 5 | 2 | files.js, styles.css | Individual spinners per row do not give a sense of overall progress; this is a must-have for longer backups |
| ✅ 13 | **Skeleton loading states** — replace "Loading…" with animated placeholder rows | 4 | 2 | dashboard.js, files.js, styles.css | "Loading…" is a 2010-era pattern; skeletons signal responsiveness and professionalism |
| ✅ 14 | **App header with user info + sign-out** — show avatar initials, email, sign-out in the top bar | 4 | 2 | index.html, auth.js, styles.css | Currently the header is just "Cloud Backup" text; the user can only sign out from a card inside the page |
| ✅ 15 | **Dashboard summary strip** — top row showing total: folders, files, cloud storage used, last backup time | 4 | 2 | dashboard.js, api.js, styles.css | Gives the app a professional "overview at a glance" feel |
| ✅ 16 | **Folder card storage bar** — visual fill bar showing backup completeness (backed up ÷ total) | 4 | 2 | dashboard.js, styles.css | Replaces the text "142 MB · 5 files" with something you can scan in 0.2 seconds |
| ✅ 17 | **Empty state redesign** — replace italic muted text with a clear illustration area, headline, and strong primary CTA | 3 | 2 | dashboard.js, files.js, styles.css | Empty states are prime real estate for guiding new users |
| ✅ 18 | **Keyboard shortcuts** — `b` for Backup Now, `a` for Add Folder, `/` for search (when implemented), global bindings shown in tooltip | 3 | 2 | files.js, dashboard.js | Power users expect this; tooltip on button title attribute is a cheap start |
| ✅ 19 | **Focus trap in modal** — Tab cycles only within open modal | 3 | 2 | files.js | Accessibility requirement; currently Tab leaves the modal entirely |
| ✅ 20 | **Outdated-file call-out row** — visually highlight files with `outdated` status (subtle amber left border) | 4 | 2 | styles.css | Currently indistinguishable from not-backed-up at a glance; amber row is instantly readable |

---

### TIER 3 — Medium effort, medium impact (Difficulty 3, Benefit 3)

| # | Upgrade | Benefit | Difficulty | Files | Notes |
|---|---------|---------|------------|-------|-------|
| ✅ 21 | **File browser search / filter** — text input at the top of the file list that highlights and filters to matching file names | 4 | 3 | files.js, styles.css | Any folder with >50 files makes scrolling tedious |
| ✅ 22 | **Sort options in file browser** — name, size, last modified, backup status | 3 | 3 | files.js, styles.css | Pairs with search; particularly useful for finding unbackedup files |
| ✅ 23 | **Light / dark mode toggle** — CSS variable swap, persisted to localStorage / userData | 3 | 3 | styles.css, app.js | Hardcoded dark mode is an accessibility issue for some users |
| ✅ 24 | **Folder card hover actions** — show Open and Remove as icon buttons on hover rather than always-visible text buttons | 3 | 2 | dashboard.js, styles.css | Reduces visual noise on the dashboard |
| ✅ 25 | **Confirmation redesign** — replace `window.confirm()` with a proper inline modal (styled to match the app) | 3 | 3 | dashboard.js, files.js, styles.css | Native confirm dialogs break immersion and can't be styled |
| ✅ 26 | **Error boundary card** — catch unhandled errors and display a styled "Something went wrong — retry" card instead of a blank screen | 3 | 2 | app.js, styles.css | Currently an unhandled JS error leaves a blank page |
| ✅ 27 | **Folder rename** — inline edit of folder display name on dashboard | 3 | 3 | dashboard.js, api.js | Currently the name is set once (from path) and never editable |
| ✅ 28 | **Relative-to-absolute time toggle** — click "2h ago" to see the full date; click again to go back | 2 | 2 | dashboard.js, files.js | Both formats have value; toggling is a nice touch |
| ✅ 29 | **Backup history in modal** — show the last N backup timestamps for a file | 3 | 3 | files.js, api.js | Gives confidence that historical backups exist; currently only latest shown |
| ✅ 30 | **Skip backup for specific files/folders** — right-click / context menu with "Exclude from backup" | 3 | 4 | files.js, api.js, backend | Power user feature; complex but valuable for large repos or node_modules |

---

### TIER 4 — Higher effort, high impact (Difficulty 4–5, Benefit 4–5)

| # | Upgrade | Benefit | Difficulty | Files | Notes |
|---|---------|---------|------------|-------|-------|
| ✅ 31 | **Account management panel** — change email, change password, delete account, view active sessions | 4 | 4 | new account.js, api.js, styles.css | Currently users are locked out of any account control post-registration |
| ✅ 32 | **Activity / history log screen** — chronological list of backup events (success, skip, fail) per folder | 4 | 4 | new history.js, api.js, styles.css | Gives trust and auditability; "what happened to my backup last night?" |
| 33 | **Background backup with tray indicator** — show backup progress in system tray (Electron Tray API) | 5 | 4 | main.js, new tray.js | A backup client without a tray icon is unfinished; this is the biggest missing native feature |
| 34 | **Backup schedule** — let user set automatic backup interval (hourly, daily, on file change) | 4 | 4 | new settings.js, main.js, api.js | Requires background worker logic in Electron main process |
| 35 | **Multi-file selection** — checkboxes on rows, select-all, bulk Backup / Archive / Download | 4 | 4 | files.js, styles.css | Required for efficient management of large folders |
| 36 | **Desktop notifications** — native OS notification on backup success/failure via Electron's Notification API | 4 | 3 | main.js, files.js | Simple Electron API call; extremely high perceived value |
| ✅ 37 | **Settings panel** — theme, backup schedule, notification preferences, storage backend URL | 3 | 4 | new settings.js, main.js, api.js | Foundation for many other tier-4 features |

---

### TIER 5 — Complex or long-horizon (Difficulty 5, Benefit 3–4)

| # | Upgrade | Benefit | Difficulty | Files | Notes |
|---|---------|---------|------------|-------|-------|
| 38 | **Drag-and-drop add folder** — drag a folder from Finder/Explorer onto the app to add it | 3 | 3 | dashboard.js, main.js | Electron supports `will-navigate` and drag events; good power-user shortcut |
| 39 | **Responsive / compact layout** — media queries, collapsible sidebar, mobile-friendly touch targets | 3 | 4 | styles.css, index.html | Low priority for a desktop Electron app, but needed if a web client is ever planned |
| ✅ 40 | **File preview** — in-modal image/text/PDF preview for cloud-only and local files | 3 | 5 | files.js, api.js, styles.css | Nice to have; complex for binary formats; start with image and plaintext |
| ✅ 41 | **Version history browser** — UI to browse and restore previous file versions | 5 | 5 | new versions.js, api.js, backend | Backend already stores versions via `FileBackup.Version`; needs full UI and possibly a new API |
| 42 | **Bandwidth / speed graph** — upload throughput chart during backup | 2 | 5 | files.js, styles.css | Visually impressive but low informational value for a backup tool |

---

## Suggested implementation order (first sprint)

If doing a focused quality pass, this is the sequence that maximises visible improvement:

1. `#1` Button loading states — forms and Backup Now
2. `#3` Password reveal toggle
3. `#2` Field-level error highlights
4. `#6` Folder health dot — biggest dashboard win
5. `#8` Backup status bar in file browser header
6. `#9` Info button always visible
7. `#11` File type icons
8. `#13` Skeleton loading states
9. `#12` Overall backup progress bar
10. `#14` App header with user info + sign-out
11. `#4` + `#5` Toast improvements (dismiss + icon)
12. `#15` + `#16` Dashboard summary strip + folder storage bar
13. `#20` Outdated-file amber row highlight
14. `#10` Copy-to-clipboard in modal
15. `#36` Desktop notifications (Electron — small code, big perceived value)

---

## Color / visual gaps summary

| Gap | Current | Recommendation |
|-----|---------|---------------|
| No semantic color for "outdated" | ↑ in amber text | Amber left border on entire row |
| No cloud-only differentiation | Reduced opacity only | ☁ icon badge + blue-tinted row background |
| No danger color outside toasts | — | Use `--color-error` border on Remove buttons |
| No loading animation except spinner | Backup spinner only | Skeleton shimmer animation for all loading states |
| Info button invisible | `opacity: 0` until hover | Always visible at `opacity: 0.4`, full on hover |
| No icon library | Emoji only | Keep emoji for files/folders; add SVG for UI actions (copy, close, eye, check) |
