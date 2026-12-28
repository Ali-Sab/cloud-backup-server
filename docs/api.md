# API

Base URL on the local machine: `http://127.0.0.1:8085`. All paths start with `/backup`.

---

## Authentication

Two kinds of credentials work on the API routes:

- **Bearer token** (desktop app). Send `Authorization: Bearer <token>`. The token comes from the
  device sign-in flow.
- **Session cookie** (web page). The `cb_session` cookie is set by the web sign-in.

**Origin rule for cookies.** A request that uses the cookie and that is not `GET` or `HEAD` must
send an `Origin` header equal to `PUBLIC_ORIGIN`. Otherwise the server answers 403.
A bearer request does not need this header.

A session whose last account-manager check is too old answers 503 `auth_check_unavailable`.

A change (upload, PUT, POST, PATCH or DELETE) checks its session again just before it is saved.
If the session has ended, the change answers 401 `authentication required`. If its check has
gone stale, it answers 503 `auth_check_unavailable`. In both cases the change is not saved.

---

## Routes

Session means a bearer token or a valid cookie.

| Method and path | Auth | Input | Success |
|-----------------|------|-------|---------|
| GET `/backup/healthz` | none | | 200 `ok` |
| GET `/backup/oauth/start` | none | query | 302 to account-manager |
| GET `/backup/oauth/callback` | none | query | 302 to `/backup/` for a web sign-in. A desktop sign-in shows an approval page |
| POST `/backup/oauth/device-approve` | approval cookie | form | 302 to the desktop loopback |
| GET `/backup` | none | | 301 to `/backup/` |
| GET `/backup/` | none | | Page file (`text/html`, CSP, `no-cache`) |
| GET `/backup/app.js` | none | | Page file (`text/javascript`, CSP, `no-cache`) |
| GET `/backup/theme.js` | none | | Page file (`text/javascript`, CSP, `no-cache`) |
| GET `/backup/style.css` | none | | Page file (`text/css`, CSP, `no-cache`) |
| GET `/backup/fonts/inter-latin-wght-normal.woff2` | none | | Font file (`font/woff2`, CSP, cached for a year) |
| GET `/backup/fonts/jetbrains-mono-latin-wght-normal.woff2` | none | | Font file (`font/woff2`, CSP, cached for a year) |
| POST `/backup/api/device/token` | none | `{code, code_verifier}` | `{token, session_id, subject, account_id, device_name}` |
| POST `/backup/api/auth/backchannel-logout` | logout token | form | 200 |
| GET `/backup/api/session` | session | | `{subject, account_id, kind, device_name, session_id}` |
| POST `/backup/api/auth/logout` | session | | 204 |
| GET `/backup/api/devices` | session | | `{devices}` |
| DELETE `/backup/api/devices/{sessionID}` | session | | 204 |
| GET `/backup/api/folders` | session | | `{folders}` |
| POST `/backup/api/folders` | session | `{name}` | 201 folder |
| PATCH `/backup/api/folders/{id}` | session | `{name}` | 204 |
| DELETE `/backup/api/folders/{id}` | session | `{confirm_name}` | 200 `{trash_id, kind}` |
| GET `/backup/api/folders/{id}/tree` | session | `?dir=` | `{dir, entries, truncated}` |
| GET `/backup/api/folders/{id}/files` | session | `?after=&limit=` | `{files, next_after}` |
| GET `/backup/api/folders/{id}/dirs` | session | `?after=&limit=` | `{dirs, next_after}` |
| GET `/backup/api/folders/{id}/exclusions` | session | | `{patterns}` |
| PUT `/backup/api/folders/{id}/exclusions` | session | `{patterns}` | `{patterns}` |
| DELETE `/backup/api/folders/{id}/exclusions` | session | | 204 |
| GET `/backup/api/folders/{id}/search` | session | `?q=&limit=` | `{files}` |
| GET `/backup/api/folders/{id}/file` | session | `?path=` | `{file, versions}` |
| DELETE `/backup/api/folders/{id}/file` | session | `?path=` | 200 `{trash_id, kind}` |
| GET, HEAD `/backup/api/folders/{id}/file/content` | session | `?path=&version_id=` | file bytes |
| GET `/backup/api/folders/{id}/file/preview` | session | `?path=&version_id=` | JPEG, PNG, HEIC, QuickTime or MP4 bytes. Other content answers 415 |
| PUT `/backup/api/folders/{id}/file/content` | session | `?path=&scan_id=`, headers, body | 200 upload result |
| DELETE `/backup/api/folders/{id}/versions/{versionID}` | session | | 200 `{trash_id, kind}` |
| POST `/backup/api/folders/{id}/scans` | session | | 201 `{scan_id}` |
| POST `/backup/api/folders/{id}/scans/{scanID}/entries` | session | `{entries}` | 200 `{results}` |
| POST `/backup/api/folders/{id}/scans/{scanID}/finish` | session | `{complete, clean?}` | 200 `{missing}` |
| GET `/backup/api/history` | session | `?folder_id=&before_id=&limit=` | `{items}` |
| DELETE `/backup/api/account/data` | session | `{confirm}` | 200 `{trash_id, kind}` |
| GET `/backup/api/bin` | session | | `{items, total_size}` |
| POST `/backup/api/bin/{id}/restore` | session | | 200 `{kind, path}` |
| DELETE `/backup/api/bin/{id}` | session | | 204 |
| DELETE `/backup/api/bin` | session | `{confirm}` | 204 |
| GET `/backup/api/import` | session (owner of the import folder) | | 200 import status |
| POST `/backup/api/import` | session (owner of the import folder) | | 202 import status |
| GET `/backup/api/releases/latest` | session | | `{release}`, see [Releases](#releases) |
| GET `/backup/api/releases/files/{name}` | session | optional `Range` | the file bytes |
| HEAD `/backup/api/releases/files/{name}` | session | | headers of the file |

Any other path under `/backup/` answers 404.

The `/backup/oauth/*` pages and the `/backup/` page files are for people. The download and preview
routes return file bytes. The other routes return JSON. Every JSON response has `Cache-Control: no-store`.

---

## Folders

- `name` is trimmed. It must be 1 to 100 characters.
- `DELETE` a folder needs `confirm_name` equal to the folder name. The folder goes to the bin.
- A folder in the bin answers 410 `folder_in_bin` on every folder route. Another user's folder
  answers 404, also when it is in the bin.

---

## Directories

`GET /backup/api/folders/{id}/dirs` lists the folder's directories in path order. It uses the same
session auth and folder scoping as the files route: another user's folder answers 404, and a folder
in the bin answers 410 `folder_in_bin`.

Use `after` with the path of the last directory to get the next page. `limit` is 1 to 1000, default
1000. The response is `{"dirs":[{"path","missing_since"}],"next_after"}`. Each directory has `path`
string and `missing_since` (int, nullable, always sent). `next_after` is the path of the last
directory of a full page, or `""` when the page is not full.

---

## Source exclusions

Each folder has one ordered list of exclusion patterns. The server refuses to send the bytes of an
excluded file on the download and the preview routes. It does not delete the file: the file stays
on the server and is served again when the rule is removed. The desktop app also uses the list to
skip files on backup and on restore. The web page has no editor for it.

Patterns are globs, matched against the path relative to the folder root, with `/` as the separator
on every OS:

- `*` matches within one path segment.
- `**` matches any depth, including none. It counts only as a whole segment.
- `?` matches one character.
- A pattern with no `/` matches a file or folder name at any depth. For example, `session.lock`.
- A leading `!` re-includes a path. Rules are tested in order and the last match wins, like
  `.gitignore`.
- A trailing `/` matches folders only. The folder and everything under it is excluded.
- A backslash `\` is stored as `/`.

A rule that matches a folder also matches everything under it, so `cache/` excludes
`cache/a/b.txt`. A rule that matches nothing excludes nothing.

Case-insensitive matching folds ASCII letters (A-Z) only; other characters compare exactly. Matching
treats a backslash as `/` and ignores empty path segments. Patterns and paths are compared after
Unicode NFC normalization, so a rule typed in composed form matches a name stored decomposed (as
macOS does). Case folding is ASCII only and happens after it.

- `GET /backup/api/folders/{id}/exclusions` returns `{"patterns":[...]}` in order. An empty list is `[]`.
- `PUT /backup/api/folders/{id}/exclusions` with `{"patterns":[...]}` replaces the list and returns
  the saved list, with each backslash stored as `/`.
- `DELETE /backup/api/folders/{id}/exclusions` clears the list and answers 204.

The body of a `PUT` may be up to 413696 bytes, which is larger than the limit for other JSON bodies.
The limits are 200 patterns and 1024 bytes per pattern. A pattern is checked in this order: it must
not be empty, must be at most 1024 bytes, must hold no character below 0x20 and no 0x7f, must not be
only `!`, must not be only `/` after a leading `!`, and must have no empty segment. The first
failure answers 400 with its message.

### Case on content and preview

`GET` and `HEAD` on `.../file/content`, and `GET` on `.../file/preview`, take an optional
`X-Exclusion-Case` header with `sensitive` or `insensitive`. The desktop app sends the folder
volume's real case mode in `X-Exclusion-Case`; the web page sends nothing, and the server then
matches without case. An absent or unknown value means `insensitive`. An excluded path answers
403 `excluded`, and no stored content is opened.

---

## Paths

A file path is checked in this order. The first failure gives the message.

| Check | Message |
|-------|---------|
| empty | `path is required` |
| more than 1024 bytes | `path is too long` |
| not valid UTF-8 | `path is not valid UTF-8` |
| a character below 0x20, 0x7f or `\` | `path contains a forbidden character` |
| starts with `/` | `path must be relative` |
| not in canonical form | `path must be in canonical form` |
| an empty, `.` or `..` segment | `invalid path segment` |
| a segment of more than 255 bytes | `path segment is too long` |

The `dir` parameter of the tree route uses the same checks, and an empty `dir` is allowed.

---

## Uploads

`PUT /backup/api/folders/{id}/file/content?path=<path>` stores the request body as a new version of
the file.

| Header or query | Required | Meaning |
|-----------------|----------|---------|
| `X-Checksum-SHA256` | yes | SHA-256 of the body, hex. Upper case is accepted |
| `X-File-Size` | yes | Exact body size in bytes |
| `X-Mtime-Ms` | no | Modification time in ms. Default 0 |
| `X-Restored-From-Version-Id` | no | Version that this upload restores. Ignored when it is not a version of the same file |
| `X-Base-Sha256` | no | Expected current version sha. `absent` means this upload expects no live current version. Hex, upper case is accepted. Absent or empty means no check |
| `scan_id` (query) | no | Open scan of this folder. An unknown or closed scan is ignored |

Chunked bodies work when `X-File-Size` is given. A body that is longer than `X-File-Size` answers
413 `request body too large`. A body that is shorter answers 400 `checksum or size mismatch`.

`X-Base-Sha256` guards the upload against a newer current version. When the header is a sha, the
upload is accepted only when the live file at the path has no current version, or its current sha
equals the header, or its current sha equals the body sha (an idempotent retry). When the header is
`absent`, the upload is accepted only when the path has no live current version. Otherwise the
response is 409 `version_conflict`; the body is discarded, no blob is stored and no version row is
made. A path with no live file, including a binned path, accepts any base.

The response is `{version_id, version, created, in_bin}`. `created` is true when a new version
row was made. `in_bin` is true when the same path or content has a binned version.

Uploads are limited to four at a time. A fifth waits for a slot. If no slot is free before the
request ends, the response is 503 `server is busy`.

An upload body has a 2 min idle limit. If no bytes arrive for 2 min, the response is 408
`request body timeout` and the connection closes. A slow upload that keeps sending has no total
time limit.

---

## Downloads

`GET` and `HEAD` return the bytes as an attachment. `version_id` selects a version. Without it,
the current version is returned. `Range` requests work.

Each response has `X-Checksum-SHA256`, `Content-Disposition: attachment`, a sandbox
`Content-Security-Policy` and `Cache-Control: private, no-store`.

A path that the folder's exclusion rules match answers 403 `excluded`. The optional
`X-Exclusion-Case` header sets the case mode (see **Source exclusions**).

## Preview

`GET /backup/api/folders/{id}/file/preview?path=&version_id=` returns the bytes of one version for an
`<img>` or `<video>` element. It takes the same auth and folder checks as the download route (401, 404, 410).
A path that the folder's exclusion rules match answers 403 `excluded`. The optional
`X-Exclusion-Case` header sets the case mode (see **Source exclusions**).
`version_id` selects a version. Without it, the current version is returned. There is no `HEAD`.

The server reads a maximum of 255 bytes from the start of the file. These pass:

- A JPEG (`FF D8 FF`) or a PNG signature.
- A HEIC header: an `ftyp` box (size 16 to 255) with the main brand `heic` or `heix`.
- A QuickTime header: an `ftyp` box with the main brand `qt  `. Type `video/quicktime`.
- An MP4 header: an `ftyp` box with a main brand `isom`, `iso2` to `iso6`, `mp41`, `mp42`, `avc1`
  or `M4V `. Type `video/mp4`.

The compatible brands are the 4-byte entries from offset 16 to the end of the box. If one of them is
`avif`, `avis`, `heic`, `heix`, `mif1` or `msf1`, a video header does not pass, because a browser could
decode the file as a still image. A HEIC header with `avif` or `avis` in its compatible brands does not pass
either. AVIF files use the same box layout with other main brands, so they do not pass. The file name does
not count. The response has:

- `Content-Type`: `image/jpeg`, `image/png`, `image/heic`, `video/quicktime` or `video/mp4`, from the bytes.
- `Content-Disposition: attachment`, so that opening the URL does not render a document.
- `Content-Security-Policy: sandbox; default-src 'none'`.
- `Cache-Control: private, no-store`.
- `Cross-Origin-Resource-Policy: same-origin`.
- `X-Content-Type-Options: nosniff`.

Any other content, including an empty file and content that is not a video, answers 415
`{"error": "not_a_photo"}`. A file that starts with a passing signature but is not a valid image or video is
still sent with that type. The browser decodes it.

Range requests work, and video players need them.

---

## Scans

A scan has three steps:

1. `POST .../scans` gives `scan_id`.
2. `POST .../scans/{scanID}/entries` sends 1 to 1000 entries. Each entry has `path`, `sha256`,
   `size`, `mtime_ms` and optionally `restored_from_version_id`, `base_sha256` and `kind`. `kind`
   is `""` or `"file"` for a file (the default) and `"dir"` for a directory. Old clients can leave
   it out. A dir entry carries only `path`; a dir entry with `sha256`, `size`, `mtime_ms`,
   `restored_from_version_id` or `base_sha256` answers 400 `invalid dir entry`, and an unknown
   `kind` answers 400 `invalid kind`.

   `base_sha256` is optional and guards a file entry against a newer current version. Left out
   means no check. `""` means the client expects no live current version at the path. A 64-hex
   string (upper case is accepted) is the sha the client expects as the current version. Any other
   value answers 400 `invalid base_sha256`. The check passes when the path has no live current
   version, or the entry sha equals the current sha (unchanged), or the current sha equals
   `base_sha256`. Otherwise the file result is `conflict` with a `current` version, and the scan
   makes no version row and stores no blob. A conflict result still marks the file as seen, so
   `finish` does not mark it missing.

   A file result is `unchanged`, `linked`, `upload` or `conflict`. A dir result is `unchanged`
   or `created`. A file result has `in_bin` when the path or content is binned. A conflict result
   has `current`, the server's current version of the file. One bad entry refuses the whole
   request.

   The body must arrive within 2 min, or the response is 408 `request body timeout`. The server
   processes at most 2 scan requests at once. A scan request that waits more than 30 s for a slot
   answers 503 `server is busy` with `Retry-After: 5`, and the body is not read.
3. `POST .../scans/{scanID}/finish` with `complete` and, optionally, `clean`. Send `clean` true only
   when no file had an error or was left out. A scan with both `complete` and `clean` true sets the
   folder's `last_checked_at`; a later finished scan without both clears it. A server whose folder list has no `last_checked_at` refuses `clean`. When `complete` is true, every file that the
   scan did not see gets `missing_since`. Dirs that the scan did not see get `missing_since` only
   when the scan carried dir entries; a files-only scan does not label dirs. The response is
   `{missing}`, the count of files and dirs marked missing by this scan. A file with an `ok` row in
   the import ledger (added by the phone import) is never marked missing.

A scan of another folder, a finished scan or an unknown scan answers 409 `scan is closed`.

---

## Bin

- `GET /backup/api/bin` lists the items. `days_left` is the number of days before the purge.
  `total_size` is the sum of the item sizes.
- `POST .../restore` restores an item. A restored file that conflicts with a live file gets a new
  name, and the response has that path. A version needs its file to be live (409
  `restore_file_first`). A file needs its folder to be live (409 `restore_folder_first`).
- `DELETE .../bin/{id}` deletes one item for good and frees its blobs that no other version uses.
- `DELETE /backup/api/bin` with `{"confirm": "EMPTY BIN"}` deletes every item for good.

---

## Import

The import reads the staging directory set by `IMPORT_STAGING_DIR` and adds its files to the
folder set by `IMPORT_FOLDER_ID`. It runs only when `IMPORT_ENABLED=true`. Otherwise every
import route answers 404 `not found`.

- Only the owner of the import folder can call the routes. Another user gets 404.
- The desktop app has an **Import phone photos** button on the card of that folder. The button
  appears only when these routes answer 200. The run happens on the server; the desktop app only
  shows its status.
- `POST /backup/api/import` starts a run and answers 202 at once with the status. A run that is
  already going answers 409 `import_running`. A binned folder answers 410 `folder_in_bin`.
- `GET /backup/api/import` returns the status of the current or the last run. The status is kept
  in memory. It resets when the server restarts.
- A run imports one file at a time. It stops early on a folder error or a full disk. Then `error`
  holds one of: `folder_in_bin`, `folder_not_found`, `storage_full`, `staging_unreadable`,
  `interrupted` (the server is stopping), `server_error`. It is `""` when the run finished.
- `failures` holds the first 20 failed files. `failed` counts all of them. Each entry has a path
  and an error text.
- A file that is already imported counts in `skipped`. A file that changes while it is read
  counts in `changing`. It is not imported in that run.
- Staging is read only. The importer does not delete or change files there.
- Files whose names start with `.syncthing.`, and the names `.stfolder`, `.stversions` and
  `.stignore`, are counted in `ignored`. Symbolic links and other files that are not regular
  files are also ignored. A name such as `photo.sync-conflict-x.jpg` is imported.

```
await (await fetch('/backup/api/import', {method: 'POST'})).json()   // start a run
await (await fetch('/backup/api/import')).json()                     // status
```

Run these in the browser console while signed in. The second call is the same as the first without
`method`.

---

## Releases

The server mirrors the newest published release when `RELEASE_REPO` is set.

`GET /backup/api/releases/latest` answers `{"release": null}` when mirroring is off or nothing is
mirrored yet. Else:

```json
{"release": {"version": "1.2.3", "published_at": 1797760800000,
  "files": [{"platform": "windows", "name": "CloudBackup-1.2.3-win-setup.exe", "size": 1},
            {"platform": "mac", "name": "CloudBackup-1.2.3-mac.dmg", "size": 1}]}}
```

`GET` and `HEAD /backup/api/releases/files/{name}` serve the file, or answer 404
`{"error":"not found"}`. For version V the valid names are `latest.yml`, `latest-mac.yml`,
`CloudBackup-V-win-setup.exe` and `CloudBackup-V-mac.dmg`.

The server checks each file against the SHA-256 that GitHub gives. This protects against
corruption, not against a compromised GitHub account or server. The builds are unsigned.

---

## Limits

| Item | Limit |
|------|-------|
| JSON request body | 4 KiB, read within 30 s |
| Scan entries body | 2 MiB, read within 2 min |
| Upload body | No total limit. No more than 2 min without data |
| Scan requests processed at once | 2. A wait of more than 30 s for a slot answers 503 |
| Entries per scan request | 1 to 1000 |
| Folder name | 1 to 100 characters |
| Path | 1024 bytes; each segment 255 bytes |
| `limit` for files | 1 to 1000, default 1000 |
| `limit` for dirs | 1 to 1000, default 1000 |
| `limit` for search | 1 to 200, default 50 |
| `limit` for history | 1 to 200, default 50 |
| Tree entries | 5000 per response |
| Search query | 1 to 200 characters |
| Exclusion patterns per folder | 200 |
| Exclusion pattern | 1024 bytes |
| Exclusions body | 413696 bytes, read within 30 s |
| Upload size | `MAX_UPLOAD_BYTES` |

An ID in a path must be a positive integer. Any other value answers 400 `invalid id`.

Every JSON array is sent as `[]` when it is empty, never as `null`.

---

## JSON shapes

Times are Unix milliseconds. A field marked "nullable" is always sent, as `null` when it has no value.

**Session** (`GET /backup/api/session`): `subject` string, `account_id` string, `kind` (`web` or `device`), `device_name`
string, `session_id` int.

**Import status** (`GET` and `POST /backup/api/import`): `folder_id` int, `running` bool, `started_at` and
`finished_at` (nullable), `ingested`, `bytes`, `skipped`, `changing`, `ignored`, `failed` int, `failures`
(`path` and `error` strings, at most 20), `error` string.

`account_id` is 32 lowercase hex characters. It is set for each account when the account is first
seen, and it does not change when the account is renamed. A new account gets a new `account_id`,
also when it has the same name as an old one. To detect another account, compare `account_id`, not
`subject`.

**Device** (one item of `devices`): `id` int, `device_name` string, `created_at` int,
`last_used_at` int, `current` bool (true for the session that made the request).

**Folder** (one item of `folders`, and the body of 201): `id` int, `name` string, `created_at` int,
`file_count` int, `total_bytes` int, `missing_count` int, `last_backup_at` int, nullable,
`last_checked_at` int, nullable, `newest_file_at` int, nullable, `missing_file_count` int,
`conflict_check` bool. `conflict_check` is always `true` on this server; a client checks it to
know that the server enforces `base_sha256` and `X-Base-Sha256`. The 201
response sends the counts as 0 and the three times as `null`. `last_checked_at` is when the newest
finished scan finished, if that scan was `complete` and `clean`; otherwise it is `null`. The server
keeps finished scans for 7 days, so an older check can become `null`. `newest_file_at` is the latest `mtime_ms` of the current versions of the live files; a
`mtime_ms` of 0 does not count. `missing_count` counts missing files
and missing dirs; `missing_file_count` counts missing files only. `file_count` and `total_bytes` count files only.

**Version**: `id` int, `version` int, `sha256` string, `size` int, `mtime_ms` int, `created_at` int,
`restored_from_version_id` int, nullable, `device_name` string.

**File**: `path` string, `missing_since` int, nullable, `current` (a version).

**Dir** (one item of `dirs`): `path` string, `missing_since` int, nullable.

**Tree entry** (one item of `entries`): `name` string, `type` (`dir` or `file`), `file` (a file).
`file` is left out for a `dir` entry. A `dir` entry carries `missing_since` int when the server has
labelled it missing; the field is left out otherwise.

**Tree, dirs, files, file and history lists**:

| Response | Fields |
|----------|--------|
| tree | `dir` string, `entries` (tree entries), `truncated` bool |
| dirs | `dirs` (dirs), `next_after` string |
| files | `files` (files), `next_after` string |
| search | `files` (files) |
| file | `file` (a file), `versions` (versions) |
| history | `items` (history items) |

`next_after` is the path of the last item of a full page. Send it as `after` to get the next page.
It is `""` when the page is not full.

**History item** (one item of `items`): `version_id` int, `folder_id` int, `folder_name` string,
`path` string, `version` int, `size` int, `created_at` int, `device_name` string,
`restored_from_version_id` int, nullable.

**Upload result**: `version_id` int, `version` int, `created` bool, `in_bin` bool.

**Exclusions** (`GET` and `PUT /backup/api/folders/{id}/exclusions`): `patterns`, an array of strings
in rule order. It is `[]` when there are none.

**Scan entry** (one item of `entries` in the scan request): `path` string, `kind` string (optional;
`""` or `"file"` for a file, `"dir"` for a directory), `sha256` string, `size` int, `mtime_ms` int.
`restored_from_version_id` int is optional and can be left out. `base_sha256` string is optional
and can be left out; `""` expects no live current version, and a 64-hex string expects that sha as
the current version. A dir entry carries only `path`; the other fields must be left out or empty.

**Scan result** (one item of `results`): `path` string, `status` (`unchanged`, `linked`, `upload`
or `conflict` for files; `unchanged` or `created` for dirs), `in_bin` bool. A `conflict` result
also has `current` (a version); the field is left out for other statuses.

**Missing** (the finish response): `{missing}`, an int count of the files and dirs that the scan
marked.

**Trash result** (delete responses): `trash_id` int, `kind` (`file`, `version`, `folder` or `all`).

**Bin** (`GET /backup/api/bin`): `items` (bin items) and `total_size` int.

**Bin item** (one item of `items`): `id` int, `kind` (`file`, `version`, `folder` or `all`),
`folder_id` int, `folder_name` string, `path` string, `version` int, `label` string, `deleted_at`
int, `days_left` int, `size` int, `conflict` bool.

**Restore result**: `kind` string, `path` string. `path` is the new name when the restore renamed
the file.

---

## Errors

Errors are JSON: `{"error": "<message>"}`.

| Status | Message | Meaning |
|--------|---------|---------|
| 400 | `invalid request body` | Body is not one valid JSON object of known fields, or the text is not valid |
| 400 | `invalid dir entry` | A dir entry carries `sha256`, `size`, `mtime_ms`, `restored_from_version_id` or `base_sha256` |
| 400 | `invalid kind` | Scan entry `kind` is not `""`, `"file"` or `"dir"` |
| 400 | `invalid base_sha256` | Scan entry `base_sha256` is not `""` and not 64 hex characters |
| 400 | `invalid X-Base-Sha256` | Upload header `X-Base-Sha256` is not `absent` and not 64 hex characters |
| 400 | `checksum or size mismatch` | Upload body does not match its headers |
| 400 | `confirm does not match` | A confirmation text is wrong |
| 400 | `patterns must be an array of strings` | The exclusions body has no `patterns` array |
| 400 | `too many patterns` | The exclusions body has more than 200 patterns |
| 400 | `pattern is required` | An exclusion pattern is empty, or is only `!` or `/` |
| 400 | `pattern is too long` | An exclusion pattern is over 1024 bytes |
| 400 | `pattern contains a forbidden character` | An exclusion pattern has a character below 0x20 or 0x7f |
| 400 | `pattern has an empty segment` | An exclusion pattern has two `/` in a row |
| 401 | `authentication required` | No valid session, or the session ended during a change |
| 403 | `cross-origin request rejected` | Cookie request with a wrong `Origin` |
| 403 | `excluded` | The path matches the folder's exclusion rules |
| 404 | `not found` | Unknown item, or another user's item |
| 409 | `scan is closed` | Scan is finished, unknown or of another folder |
| 409 | `version_conflict` | Upload base expectation does not match the live current version |
| 409 | `blob size mismatch` | Stored blob has another size |
| 409 | `restore_folder_first` | File restore while its folder is in the bin |
| 409 | `restore_file_first` | Version restore while its file is in the bin |
| 409 | `import_running` | An import run is already in progress |
| 410 | `folder_in_bin` | The folder is in the bin |
| 408 | `request body timeout` | JSON body not received within 30 s (scan entries: 2 min), or upload idle for 2 min |
| 413 | `request body too large` | Body is over its limit, or an upload body is longer than `X-File-Size` |
| 413 | `file is too large` | Upload is over `MAX_UPLOAD_BYTES` or over its size header |
| 503 | `auth_check_unavailable` | Session has no recent account-manager check, or its check went stale during a change |
| 503 | `server is busy` | No upload slot, or no scan slot within 30 s. Scan responses send `Retry-After: 5` |
| 507 | `server storage is full; empty the bin on the web page to free space` | Free space is below `MIN_FREE_BYTES` plus the upload size, or below `MIN_FREE_BYTES` alone when a scan starts |
| 500 | `stored content is missing` | A blob file that the database expects is not on disk |
| 500 | `server_error` | Any other server error |
