# Architecture

The server is one Go program, `cmd/server`. It keeps metadata in a SQLite file and file content in a
folder of blob files. No client works with this server yet. The desktop app and the web page come
in later updates.

---

## Packages and data layout

| Package | Role |
|---------|------|
| `cmd/server` | Starts the server, checks the data directory and runs housekeeping |
| `internal/api` | HTTP routes, request checks and responses |
| `internal/auth` | Sign-in with account-manager, sessions and revocation |
| `internal/store` | SQLite metadata, versions, scans and the bin |
| `internal/blobstore` | Blob files: receive, hash, commit and remove |
| `internal/config` | Reads and checks the environment |

The data directory holds:

```
<DATA_DIR>/
├── db.sqlite                       metadata
├── blobs/<userID>/ab/cd/<sha256>   one file per distinct content
└── tmp/                            uploads in progress
```

`tmp/` is emptied at every start. A blob file is named by its SHA-256 and never changes.

---

## Deletion rules

- Scans and uploads never delete a row or a file.
- Only a user request deletes file data. It moves the data to the bin first.
- A scan that finds a file missing sets `missing_since` on the file row. The file and its content
  stay.
- Blob files are removed only by a purge or by an empty bin. Both run blob GC afterwards.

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

---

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

---

## Data protection

- The data directory is mode 0700. Every directory in it is mode 0700 and every file is mode 0600.
- The database holds the account-manager refresh tokens of the sessions. A copy of the data
  directory holds the same tokens. Protect every copy like a password.
