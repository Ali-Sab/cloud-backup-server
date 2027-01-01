# Architecture

The server is one Go program, `cmd/server`. It keeps metadata in a SQLite file and file content in a
folder of blob files. The desktop app can sign in, manage devices and change settings, back up folders
and browse their files. The same server also serves a built-in web page.

---

## Packages and data layout

| Package | Role |
|---------|------|
| `cmd/server` | Starts the server, checks the data directory and runs housekeeping |
| `internal/api` | HTTP routes, request checks and responses |
| `internal/auth` | Sign-in with account-manager, sessions and revocation |
| `internal/store` | SQLite metadata, versions, scans and the bin |
| `internal/blobstore` | Blob files: receive, hash, commit and remove |
| `internal/importer` | Phone import: reads a staging directory and adds its files to one folder |
| `internal/releases` | Keeps a verified copy of the newest published release |
| `internal/reponame` | Checks an `owner/name` repository name |
| `internal/httpjson` | Writes JSON responses. Every JSON answer uses it |
| `internal/config` | Reads and checks the environment |
| `internal/fsutil` | Flushes files and directories to disk |
| `internal/web` | The embedded web page served on /backup/ |

The data directory holds:

```
<DATA_DIR>/
├── db.sqlite                       metadata
├── blobs/<userID>/ab/cd/<sha256>   one file per distinct content
├── tmp/                            uploads in progress
├── snapshots/                      daily copies of db.sqlite (owner-only)
├── quarantine/                     damaged blob files moved by verify
├── exports/                        folders written by export
├── releases/                       the mirrored release: current and <version>/
├── server.lock                     held while a server or a maintenance command runs
└── recovery-needed                 marker: old snapshots are kept while it exists
```

`tmp/` is emptied at every start. A blob file is named by its SHA-256 and never changes.

---

## Deletion rules

- Scans and uploads never delete a row or a file.
- Only a user request deletes file data. It moves the data to the bin first.
- A scan that finds a file missing sets `missing_since` on the file row. The file and its content
  stay.
- Blob files are removed only by a purge or by an empty bin. Both run blob GC afterwards.
- `verify --quarantine` moves damaged blob files to `quarantine/`. It deletes nothing.

---

## Bin

The bin holds the items that a user deletes on the server:

- a file,
- a version of a file,
- a folder,
- all account data.

Nothing leaves the bin on its own, except a purge after the retention time.

**Restore rules**

- A folder restore makes the folder live again.
- A file restore needs its folder to be live. Otherwise the API answers 409 `restore_folder_first`.
- A version restore needs its file to be live. Otherwise the API answers 409 `restore_file_first`.
- When a live file already uses the path, the restored file gets a new name. The new name adds
  ` (restored YYYY-MM-DD HH-MM)` before the extension, and a number when more are needed.

**Backups of a binned path**

- A file that is still on a computer is backed up again. The new copy is live. The old copy stays
  in the bin and is marked as a conflict.
- Backups of a binned folder pause. Every folder route answers 410 `folder_in_bin`.

**Retention**

- An item is purged 90 days after it was binned, in server running time. Time that the server is
  stopped does not count.
- Housekeeping runs every hour. Each run adds at most 2 hours of time to every item. The purge
  uses 90 days plus 2 hours, so an item that was binned just before a run is not purged early.

**Space**

- Moving an item to the bin frees no space.
- A purge, or an empty bin, deletes the database rows. The blob GC then removes each blob file that
  no version uses. A blob that another version still uses stays.
- The bin total size is the sum of the item sizes. An item can share a blob with another item, so
  the total is an estimate.

---

## GC and locking

- Hashing runs without the blob lock. A slow hash does not block other requests.
- The blob lock orders three things: committing an uploaded blob, recording a version or a scan
  link that uses a blob, and blob GC. So GC cannot remove a blob while a request uses it.
- GC removes a blob file only after the database commit that deletes its row. If the commit fails,
  GC removes no file.
- An upload waits for the lock only for the commit and the version insert. The body is streamed
  before the lock is taken.
- The phone import takes the blob lock in the same way as an upload. See "Phone import".

---

## Phone import

`internal/importer` copies files from a staging directory into one folder. The staging directory
is set by `IMPORT_STAGING_DIR`, and the target folder by `IMPORT_FOLDER_ID`.

- **Staging is read only.** The importer never writes, renames or deletes there. It opens files
  through a root handle, and it refuses a path that leaves the root, an absolute path, a symbolic
  link and any file that is not regular (such as a FIFO).
- **Overlap check.** Each run checks that staging and `DATA_DIR` are separate directories. The
  check also refuses staging that holds the data directory, or that is inside it. This check runs
  on every run, not only at start, so a change to the directory layout is caught.
- **Ignored names.** Names that start with `.syncthing.` and the names `.stfolder`, `.stversions`
  and `.stignore` are skipped. A sync conflict copy is imported as a normal file.
- **Identity.** A file is identified by its path in the folder and its SHA-256. The same path with
  new content adds a new version. The same content at two paths gives two files that share one blob.
- **Per file, in order:** check the name and the file type; check that size and mtime match the
  listing; hash the source; compare with the ledger, and skip if the newest imported hash matches;
  copy the source into `tmp/` and hash the copy; check that the copy did not change; place the
  blob under the blob lock and check the folder again; hash the stored blob again; record the
  version and the ledger row in one transaction.
- **Changing files are not imported.** If the size, mtime or content changes during a read, the
  file is counted as changing and skipped for this run.
- **Ledger (`import_ledger`, schema 4).** One row for each (folder, path, SHA-256). Columns:
  `folder_id`, `source_path`, `sha256`, `size`, `mtime_ms`, `version_id`, `ingested_at`, `status`
  (`ok` or `failed`) and `error`. An `ok` row means the content was imported. It does not mean that
  the server still holds the content. `version_id` has no foreign key, so a purge is not blocked.
  A file that was imported and later deleted on the server is not imported again. A `failed` row
  has an empty `sha256` when the failure happened before the file was hashed. A later success for
  the same path removes its failed rows. A failure never replaces an `ok` row.
- **One run at a time.** A second start while a run is going answers 409. The status is in memory
  and resets on restart.
- **Linking the import folder is safe.** A scan never marks an imported path as missing. A path
  with an `ok` ledger row is skipped by the missing check; a path with only `failed` rows is not.
- **Keep the phone originals.** A copy made by the import sits on the same disk as the server data.
  It is not an off-device backup. Keep the originals on the phone or another device.
- **Shutdown.** Closing the server stops a run. The run's temporary file is removed and no failed
  row is written.
- **Revocation.** The importer takes the blob lock but not the session gate. A run started before a
  sign-out continues until it ends or the server restarts.

## Access control

Every route that uses a folder ID first checks that the folder belongs to the signed-in user.

- Another user's folder answers 404, also when that folder is in the bin.
- The owner of a binned folder answers 410 `folder_in_bin`.
- Every version ID, scan ID and file path in a request is checked against the folder of the route.
  A version or scan of another folder answers 404 or 409.
- Bin, device, history and account routes use only the signed-in user's rows.
- An upload is the exception for a version or scan ID. A restored-from version that is not a
  version of the same file is ignored. A scan ID that is not an open scan of the folder is ignored.
  The upload still succeeds (200) and is stored.

Any valid session, web or desktop, can call every route.

The import routes work only for the owner of the import folder. After an account-manager data
reset the signed-in user is a new user that does not own the folder, so the routes answer 404. A
run that started before a sign-out keeps going until it ends or the server restarts. See "Phone
import".

---

## Memory bounds

- Each upload uses one 1 MiB copy buffer.
- At most 4 uploads read a body at the same time. A fifth request waits for a slot, and answers 503
  if its request ends first.
- At most 2 scan requests are processed at once. A scan request that waits more than 30 s for a
  slot answers 503 and is not read.
- Downloads stream from the blob file. The server never reads a whole file into memory.
- The SQLite cache is 2 MiB.
- Request bodies are limited: 4 KiB for most routes and 2 MiB for scan entries.

---

## Storage cost

Each changed version stores the whole file. There is no delta storage. Two versions with the same
content share one blob file.

---

## Desktop process model

- The main process holds the token and makes every request. The renderer sends no requests itself.
  Its content security policy blocks fetch, XHR and WebSocket. The app also limits the network paths
  of WebRTC. A change of server needs a confirmation in a system dialog that the main process shows.
- The renderer is sandboxed and uses a fixed preload surface. Each IPC request is checked against an
  allow list and the sender is checked.
- The window loads the packaged files through the `cbapp:` scheme, in its own session. HTTP and
  WebRTC connections from that session go to a closed local address. The main process makes all
  server requests.
- Updates come from the signed-in server (`/backup/api/releases/files/`), with the device token.
  The token goes only to the server that was checked. The main process owns the "Update available"
  question and its answers; the renderer only shows it and sends one of three fixed choices. The
  builds are unsigned, so macOS opens the web page instead of installing.
- Folder links come only from the folder dialog that the main process shows.
- The app compares the server's account ID at each sign-in. A new ID unlinks all folders. A new user
  name with the same ID keeps them.
- Sign-out, an expired sign-in or a change of server clears the token and approved picks. After
  sign-out, an expired sign-in or an account change, a folder must be picked again before it can be
  linked. A change of server also clears the links and the index.
- An unreadable settings file is left unchanged, and sign-in and linking stop.
- The app opens only listed document, image, audio, video and archive types, plus text and data
  types. Other names are blocked.
- The folder view lists links. The app does not follow a link to open, preview, back up, restore or
  move a file. A link in a parent folder inside the root also blocks these operations.
- The version list offers a preview of each version and a compare-with-current view. Compare shows a
  line diff for text, two side-by-side panes for images and PDFs, and a metadata table for everything
  else (audio and video included; there is no audio or video diff). Each side of a text diff is cut
  at 2000 lines or 512 KiB. Types shown only as metadata are not downloaded.
- The preview plays MP4, M4V and MOV videos and the motion of a Live Photo (a JPG or HEIC with its
  clip in the `Live` folder beside it). A HEIC still does not show. Whether an HEVC clip plays
  depends on the computer.
- The player reads a `cbmedia:` address that the main process makes. This scheme, not `file:` or a
  blob, lets the player read a large file in ranges while the renderer gets no file path and does
  not hold the whole file in memory.
- Each read of a local file checks the path in the linked folder again. A cloud-only file or an old
  version is first downloaded to a temporary copy in the app's data folder, up to 500 MiB. The copy
  is removed when the preview closes, at sign-out, an expired sign-in, a change of server or a
  closed window, and at the next start after a crash. A download that the user closes runs to its
  end, and then the copy is removed.
- One folder backup runs at a time for each folder. A repeated click reuses the run that is already
  in progress. A run scans the folder, hashes the files, sends the entries to the server and uploads
  the changed files. Only a complete run may label files as missing on the server.
- Each folder has a local index (version 2) with, for each entry, the file size, mtime, inode, local
  hash and the server hash it last synced with (`serverSha256`). A version 1 index loads with no
  server hash.
- The engine compares three values for each file: the index base, the local file and the server's
  current version. The status view and a backup run use the same decision (`sync-state.js`):
  `new` when the server has no live file; `done` when the local hash equals the server current
  hash (the base moves to it); `outdated` when only the local file changed; `server_newer` when
  only the server changed; `conflict` when both changed. With no base, the newer mtime decides and
  equal mtimes are a conflict.
- A backup run never uploads a `server_newer` or `conflict` file. It sends the server's current row
  instead, so the file stays live and is not marked missing. A newer server version is offered to
  the user for download; a conflict needs the user to choose a side. The run summary counts
  `added` and `updated` uploads, `conflicts` and `serverNewer` files.
- The server sets `conflict_check` on each folder. When it is true, scan file entries carry
  `base_sha256` and uploads carry `X-Base-Sha256`; a 409 `version_conflict` during an upload counts
  as a conflict without an error. Without the capability the client sends no base fields but still
  does not upload `server_newer` or `conflict` files. The server accepts old clients that send no
  base fields or header.
- An explicit single-file upload and a restore replace the server current version without a base
  check. Old versions stay on the server and a restore keeps the modified time. A successful
  restore records the restored content as the synced base and clears its pending-restore marker; a
  failed restore keeps the marker so the next backup retries the upload.
- The status view also builds a `replaceable` candidate list: `server_newer` paths with a local
  hash, either because the local hash equals the index base when `serverSha256` is known, or
  because the entry has no base (`serverSha256` null or absent, such as a version 1 index or an
  mtime-only decision). The list uses the cached local hash. The download proves safety again.
- `downloadServerNewer` writes the server current version over a local file only when the re-read
  local hash is in the live server history and still equals the index base when one is known. A
  symlink at the target path is refused earlier with `symlink_target`, before the server history
  is read. A local entry that is not a regular file and is not a symlink (for example a
  directory), a path with no local file, a local file deleted during the download, a hash not in
  live history and a hash different from the base all answer `local_changed` and leave the local
  file as it is. It never uploads a file and never sets a
  pending-restore marker. It uses the restore temp file, chmod and mtime writes, and rename, so
  the replaced file keeps the server mtime. It then records the server hash as both the local
  hash and the synced base, and clears any pending-restore marker.
- The download job lists the cloud-only files first, then the replaceable files marked
  `replace: true` (directly below the prefix). It checks the sizes of both sets, counts both in the
  disk-space check, and runs `downloadServerNewer` for a replace entry and `downloadMissing` for
  the others, with the same exclusions and cancel signal. A candidate whose local file changed
  since the list was made fails with `local_changed` and the job continues with the other files.
  Conflict and outdated files are never listed. The Files **Download N files** button and its
  modal count cloud-only and replaceable files below the current view; the dashboard **Download
  newer files** button shows when the last folder change found `serverNewer` files and opens the
  folder with the download dialog.
- A folder can hold a skip list of files in the app's `config.json`. Unlinking the folder, or a change
  of server or account, clears the list. A backup run does not upload a skipped file. For each skipped
  file with a live row on the server, the run sends the server's own current hash, so the server sees
  the file as unchanged and never labels it missing. A skipped path with no live row sends nothing.
  Open, preview, restore, move to cloud only and delete still work on skipped files.
- A restore first uploads local content that no version on the server holds. It then checks the hash
  of the download and checks the local file again before the rename. Paths through links are refused.
- `Stop backing up on this PC` unlinks the folder on this computer only. `Delete from server` moves
  the folder and its files to the server bin.

---

## Source exclusions

Each folder has one ordered list of exclusion patterns, stored on the server. The desktop app and
the server match them with the same rules: one implementation in JavaScript
(`frontend/src/main/exclusions.js`) and one in Go (`backend/internal/exclude`).

| Pattern | Matches |
|---------|---------|
| `name` | that name at any depth |
| `*` | any run within one path segment |
| `?` | one character within one path segment |
| `**` | any depth, including none |
| `dir/` | the folder and everything under it |
| `!pattern` | re-includes a path |

Rules are tested in order and the last match wins. Case is folded for A-Z only: the desktop app
folds it on Windows, and on any volume that folds case (probed once per folder root with a case
flip of the root's last component), and not otherwise. The server folds it unless the request
sends `X-Exclusion-Case: sensitive` (the web page sends nothing, so it matches case-insensitively).
Matching treats a backslash as `/` and ignores empty path segments. Patterns and paths are compared
after Unicode NFC normalization, so a rule typed in composed form matches a name stored decomposed
(as macOS does). Case folding is ASCII only and happens after it.

- A scan copies the folder's rules into `scans.rules`. This copy is audit only: it records the
  rules that produced the scan, and a later change of the list does not change an old scan.
- The desktop app skips excluded paths on backup, preview and restore, and single-file actions
  refuse them. Restore uses the folder's current rules, not the rules of the version's scan.
- A server path that is excluded is held: the app sends the server's own row for it, so finish
  keeps it live and does not mark it missing. The held rows are read from the server again after
  the hashed entries and before they are sent, so a row that changed or was deleted meanwhile is
  not sent stale. Held means kept, not deleted.
- The server refuses to send the bytes of an excluded file on the download and preview routes
  (403 `excluded`). The file stays on the server and is served again when the rule is removed.

---

## Web page

The server embeds the page files with `go:embed` and serves them on exactly `/backup/`,
`/backup/app.js`, `/backup/theme.js`, `/backup/style.css` and the two `/backup/fonts/` files.
Any other path under `/backup/` answers 404. Each page answer has `Cache-Control: no-cache` and the
page content security policy; the fonts are immutable and cached for a year. `GET /backup`
redirects to `/backup/`.

The page uses the web session cookie. Changes follow the same `Origin` rule as the API.

Destructive actions ask for a typed confirmation: the folder name, `DELETE ALL` or `EMPTY BIN`. The
delete dialogs warn when a file was on a computer at the last backup. Delete forever of a folder, or
of all data, names the items listed separately in the bin that are deleted with it.

In the Versions panel of a file page, each row has a checkbox. **Select all except current** selects
the older versions, and **Move selected to bin…** confirms once and deletes the selected versions one
at a time, oldest first. The confirmation warns when the current version or every version is selected.
A failure after some moved reloads the page and names how many moved. The single-version Delete stays.
The Bin tab lists items with Restore, Delete forever… and Empty bin… (typed `EMPTY BIN`).

The page shows JPG, PNG and HEIC photos, and MOV and MP4 videos. JPG and PNG use an `<img>` element.
Videos use a `<video>` element with controls. The server sets the type from the file signature, not
from the file name, and returns 415 for any other content, including SVG and HTML. The response stays
an attachment with a sandbox policy, so it is never a document. Browsers detect the format from the
bytes, so the signature check limits what the browser decodes to JPEG, PNG, HEIC, QuickTime and MP4.
Safari 17 or later (and any browser on iOS 17 or later) shows HEIC. The page offers it through a
`<picture>` source with the type `image/heic`, so a browser without support does not request the file
and says to download it. The server does not convert photos or videos.

A video does not start by itself. The page loads its metadata, so the first frame can show. The server
supports range requests, which the player needs for seeking.

A Live Photo shows its still picture. The page lists only the `Live` folder next to the photo, not the
whole backup folder. It pairs the photo with a `.mov` file that has the photo name with its extension
kept (`IMG_0001.HEIC.mov`) or with the extension replaced (`IMG_0001.mov`). The motion button appears
only when that clip was backed up. A tap on the photo, or the **Play motion** button, plays the clip
muted, over the still. A second tap, or **Stop**, stops it. Motion has no sound. The page loads the
clip at once, so it plays without a delay. HEVC video (common on iPhone) plays in Safari. Other
browsers may say that the video cannot be played. A video that fails shows a note that says to use Download.
If the connection is lost, the note says to reload the page.

When a browser cannot show the HEIC still, the clip is also the picture. The page reads only the
clip's metadata first. The **Play motion** button appears only when the browser reports a picture
size. This does not promise that every frame decodes; a later failure shows a note.

The type lists (Photos, Live Photos, Videos) read every file in the folder through the `files` route,
1000 per page, and follow `next_after` until the last page. They filter and sort in the browser. A
photo is in Live Photos when a `.mov` clip with the same two name forms (as above) sits in the `Live`
folder beside it. Photos includes Live stills. Videos excludes videos inside a `Live` folder. The
list is kept in memory for the folder only. The page drops it on sign-out, after any change the page
sends to the server (a non-GET request), and when the route leaves the type lists or a type file page.

The remaining risk is a flaw in the browser's image or video decoder. Other file types are downloaded
only. The desktop app previews files in its own sandboxed window without the cookie.

---

## Release mirror

With `RELEASE_REPO` set, the server asks GitHub for the newest published release at start and then
each hour. It takes the two installers and the two feed files.

- **Verification:** each file must have the size and the SHA-256 that GitHub lists. A feed may hold
  only the lines that electron-builder writes and only the names of this release, so it cannot point
  the app at another host. One missing or bad file refuses the whole release.
- **Atomic switch:** files are downloaded into a temporary directory, which is renamed into place.
  Then `releases/current` is replaced.
- **One release:** the older release is removed after the switch.
- **Limit:** the check protects against corruption, not against a compromised GitHub account or
  server. The builds are unsigned. A changed file under the same version is ignored.

---

## Sign-in and revocation

The server uses two confidential clients of account-manager:

- `OAUTH_CLIENT_ID` for web sessions,
- `OAUTH_DEVICE_CLIENT_ID` for desktop devices. A desktop device gets a revocable device token
  through a loopback redirect.

**Session checks**

- Each session keeps its own account-manager refresh token.
- A background check refreshes each session every 45 to 50 minutes.
- A session is refused with 503 `auth_check_unavailable` when its last good check is more than 60
  minutes old. Both the wall clock and the monotonic clock are used, so a clock change cannot extend
  a session.
- After a restart, every session answers 503 until its next check. Checks normally finish within
  seconds.
- A change checks its session again just before it is saved. If the session has ended or its last
  check is too old, the change is not saved.
- If account-manager is down, sessions wait. They are not ended.

**Revocation**

- A back-channel notice from account-manager ends access. A `logout` reason ends web sessions only.
  Any other reason, or no reason, ends every session of the user.
- A `logout` notice does not refuse a device sign-in in progress. A web sign-in in progress is
  refused by any notice for the user.
- A missed notice still ends access within an hour. The next session check then fails.
- A sign-in and a notice are ordered by one lock.

**Account ID**

- The server makes a random ID for each user row. The row is found by the account-manager `uid`.
- A restore keeps the IDs that are in the database copy. A user who first signed in after that copy
  gets a new ID.
- An empty replacement database gives new IDs.
- After the account-manager data reset command, the next sign-in makes a new user with a new ID.
- A copy from before schema 2 gets new IDs when it is migrated.
- The reset **Rule** in Recovery still applies. If a required re-run is skipped, the server does not
  make a new user.

---

## Data protection

- The data directory is mode 0700. Every directory in it is mode 0700 and every file is mode 0600.
- The database holds the account-manager refresh tokens of the sessions. A copy of the data
  directory holds the same tokens. Protect every copy like a password.
- Snapshots hold the same sign-in tokens as `db.sqlite`. They are mode 0600 in a mode 0700 folder.

---

## Recovery

- **Snapshots:** the server makes one per UTC day. The first check is 1 minute after start. Later checks run hourly. The server keeps 7 snapshots. It keeps all of them while `recovery-needed` exists. A snapshot holds the database only, not file content. Snapshots are on the same disk as the data. They do not protect against disk loss.
- **Lock:** one server per data directory. `after-restore` and `verify --quarantine` need the server stopped.
- **Migrations:** only the server and `after-restore` change the database schema. `verify` and `export` ask you to start the server with the new version first.
- **Schema 4 and rollback:** schema 4 adds the import ledger. The migration cannot be undone. A program older than schema 4 refuses a schema 4 database. To go back:
  1. `docker compose stop backend`.
  2. Choose the newest copy of `db.sqlite` that was made before the upgrade.
  3. Follow steps 3 to 5 of **Database lost or damaged**, with that copy in place of the snapshot. Run `after-restore` with the older program version, not the current one. The older version's `after-restore` is the one that applies.
  4. Then follow **Rule**, and start the older version.

  A copy made before the upgrade does not hold the imports. Blob files that the import added stay on disk, and `verify` counts them as orphans.
- **Schema 5 and rollback:** schema 5 adds the exclusion table and `scans.rules`. The migration cannot be undone. A program older than schema 5 refuses a schema 5 database. To go back, use the same steps as **Schema 4 and rollback**, with the newest `db.sqlite` copy from before the upgrade and the older `after-restore`. The exclusion rules and the per-scan copies are lost in the old copy. Blob files are unaffected.
- **Import dry run:** `import --dry-run --staging <dir> --folder <id>` reports what an import would import, skip or refuse. It takes no lock, never migrates, and writes nothing. It refuses a database that is schema 0 or newer than the program. It is safe beside a running server. The folder must exist first.
- **Staging prune:** `prune --staging <dir> --folder <id>` reads the staging directory and the import ledger. A file is safe to prune only when the ledger's newest ok row for its path has its SHA-256 and size, the path has a live current version with the same content, and the blob file on disk still hashes to that value. `--apply` deletes the safe files, and only if each file is unchanged since it was hashed. Without `--apply` it only reports. It opens the database read-only and changes no server data. Run it after an import finishes. The server container mounts staging read-only; give the prune container a read-write mount. The sync tool sees the deleted files as local changes in a receive-only folder, and it does not fetch them again.
- **Replacement database:** when the server starts with no database data but with stored files, it makes `recovery-needed`. It also moves new folder, file and version IDs to large numbers (about 13 digits). This stops a saved folder link from reaching another folder. While the server runs on this database, do not use delete forever or empty bin. They can remove content that the old database needs.
- **Database lost or damaged:**
  1. `docker compose stop backend`.
  2. Choose the newest file in `data/snapshots/` from **before** the problem. A later snapshot does not hold the old data.
  3. Rename `data/db.sqlite` to `data/db.sqlite.damaged`. Rename `db.sqlite-wal` and `db.sqlite-shm`, if present, to `db.sqlite.damaged-wal` and `db.sqlite.damaged-shm`. No old `-wal` or `-shm` file may stay under the old name.
     - If `db.sqlite.damaged` already exists, use new names instead, such as `db.sqlite.damaged-2`, `db.sqlite.damaged-2-wal` and `db.sqlite.damaged-2-shm`. Do not overwrite an earlier damaged copy.
  4. `cp -p data/snapshots/<file> data/db.sqlite`.
  5. Run `docker compose run --rm backend after-restore`.
     - It checks the database. If the check fails, use another snapshot.
     - It raises every ID, so no ID is used again.
     - It closes open scans.
     - It ends every sign-in.
     - It restarts the 90-day count of every bin item.
     - Then follow **Rule** before step 6.
  6. `docker compose up -d backend`.
  7. Sign in again on each computer. Run "Back up all now" (needs the desktop app update). A folder made after the snapshot shows "deleted forever on the server". This includes a folder linked while the server ran on an empty database. Link it again. Stored content that matches is used again. History after the snapshot is lost.
  8. Run `verify`.
  9. Delete `data/recovery-needed` if it exists. Delete the damaged copies when you do not need them. They hold sign-in tokens.
- **State after a restore:** items binned or deleted after the snapshot can come back. Items that were purged later can come back without content. `verify` shows them as `missing`. For those marked `(in bin)`, delete them forever. For a live one, back up again from a computer that has the file. Or delete it.
- **Rule:** run `after-restore` each time you put back an older database. This includes an off-device copy. Do not start the server first.
  - If an account-manager data reset has happened, run the reset command again after the restore. Skip it only if the database content is later than your last run of that command for the latest reset. Content time: for a snapshot, the UTC time in its file name; for a full copy, the time the server stopped for that copy (UTC). For any other copy, if you cannot show the content time, do not skip. If the command never ran for the latest reset, or you are not sure, run it.
  - Running the command again cannot match an account to another user's backups. It does have one effect. A user who signed in after an earlier run is detached. Their next sign-in makes a new, empty user, and the app no longer reaches their earlier live files and history. Those stay on disk. The server still purges that user's bin items after the 90-day count.
  - Record the time when you run the reset command, in UTC (for example, from `date -u`).
  - Then start the server with `docker compose up -d backend`.
- **All data lost (database and stored files):** the server cannot detect this. Stop the server with `docker compose stop backend` if it runs. Put back your copy before you start the server. Then follow **Rule**. If you already started the server and linked folders, unlink **all** folders on each computer after the restore. Then link them again before any backup. Stop automatic backup first.
- **No snapshot:** start on an empty database.
  1. Run `docker compose stop backend`.
  2. Rename `data/db.sqlite` and any `db.sqlite-wal` and `db.sqlite-shm` as in step 3 of "Database lost or damaged". Do not delete them. Use the new-name rule in that step.
  3. Run `docker compose up -d backend`.

  If stored files exist, the warning appears, the marker is made, and pruning stops. Sign in again, add and link folders, and back up. Old history is lost. Delete the marker when done.
- **account-manager data reset:** before anyone signs in again:
  1. Run `docker compose stop backend`.
  2. Run `docker compose run --rm --entrypoint sqlite3 backend /data/db.sqlite "DELETE FROM sessions; DELETE FROM device_grants; UPDATE users SET am_uid = -id;"`.
  3. Run `docker compose up -d backend`.

  No new account can then match an old user. Old live files and history stay on disk and cannot be reached in the app. The server still purges those users' bin items after the 90-day count. After a restore, follow **Rule** to see if you must run this again.
- **Damaged file content:**
  1. Run `docker compose stop backend`.
  2. Run `docker compose run --rm backend verify --hash --quarantine`.
  3. Run `docker compose up -d backend`.

  Then back up from a computer that still has the file.
- **Check:** run `docker compose run --rm backend verify`. Add `--hash` to read all content. It is slow. The check can run while the server runs. `run` starts a separate container, so the check does not share the server's memory limit. With a live server, the orphan count can include uploads in progress.
- **Readable copy:**
  1. Find the folder IDs: `docker compose run --rm --entrypoint sqlite3 backend /data/db.sqlite "SELECT id, name FROM folders WHERE trash_id IS NULL"`.
  2. Run `docker compose run --rm backend export --folder <id> --to /data/exports/<name>`.

  The export copies the current version of live files only. To export a binned folder, restore it first. It checks each file's hash and never overwrites a file. It lists skipped files and exits with 1. A file whose name is also a directory name is skipped. Download that file through the API. Ctrl-C removes the unfinished file. After a stopped or killed export, delete the target and run the export again. A killed process can leave part of a file. Exports use disk space. Delete them after you copy them.
- **Exit codes:** 0 means success. 1 means that problems were found or the command failed. 2 means that the command could not start: bad arguments, no database, a pending migration, or the data directory is in use.
- **Off-device backup, full (preferred):** stop the server, copy all of `data/`, and start the server. Never copy `db.sqlite` while the server runs. To restore this copy, stop the server and put back all of `data/`. Then follow **Rule** before you start the server.
- **Off-device backup, server running:** keep this order.
  1. Copy the newest `data/snapshots/db-*.sqlite` file. Do not copy a `.partial` file. Wait until the copy ends.
  2. Then copy `data/blobs/`.
  - Stored files do not change. So the copy holds what the snapshot names. The exception is content that was deleted forever or purged from the bin after the snapshot. Do not use delete forever or empty bin during the copy. Do not run `verify --quarantine` during it.
  - The copy has no changes made after the snapshot. The snapshot can be one day old.
  - To restore: put `blobs/` in an empty data directory (owner uid 1000, mode 700). Put the snapshot there as `db.sqlite`. Run `after-restore`. Then follow **Rule**. Then run `verify --hash`.
- Every copy holds sign-in tokens: keep it owner-only.
