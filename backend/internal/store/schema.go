package store

// schemaV1 is the first schema. Every row ID uses AUTOINCREMENT, so an ID is never reused.
const schemaV1 = `
CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, am_uid INTEGER NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE INDEX users_subject ON users(subject);
CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
token_hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('web','device')), device_name TEXT NOT NULL DEFAULT '',
am_refresh_token TEXT NOT NULL, am_checked_at INTEGER NOT NULL,
created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_check ON sessions(am_checked_at);
CREATE TABLE device_grants (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
challenge TEXT NOT NULL, device_name TEXT NOT NULL, port INTEGER NOT NULL, dstate TEXT NOT NULL,
am_refresh_token TEXT NOT NULL, am_checked_at INTEGER NOT NULL,
approve_hash TEXT NOT NULL UNIQUE, code_hash TEXT UNIQUE, expires_at INTEGER NOT NULL);
CREATE INDEX device_grants_user ON device_grants(user_id);
CREATE TABLE trash (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
kind TEXT NOT NULL CHECK (kind IN ('file','version','folder','all')),
folder_id INTEGER, file_id INTEGER, version_id INTEGER, label TEXT NOT NULL,
deleted_at INTEGER NOT NULL, aged_ms INTEGER NOT NULL DEFAULT 0);
CREATE INDEX trash_user ON trash(user_id);
CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
name TEXT NOT NULL, created_at INTEGER NOT NULL, trash_id INTEGER REFERENCES trash(id));
CREATE INDEX folders_user ON folders(user_id);
CREATE INDEX folders_trash ON folders(trash_id);
CREATE TABLE blobs (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, sha256 TEXT NOT NULL,
size INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, sha256)) WITHOUT ROWID;
CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
path TEXT NOT NULL, current_version_id INTEGER, next_version INTEGER NOT NULL DEFAULT 1,
last_seen_scan_id INTEGER, missing_since INTEGER, trash_id INTEGER REFERENCES trash(id));
CREATE UNIQUE INDEX files_live_path ON files(folder_id, path) WHERE trash_id IS NULL;
CREATE INDEX files_path ON files(folder_id, path);
CREATE INDEX files_trash ON files(trash_id);
CREATE TABLE versions (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
version INTEGER NOT NULL, user_id INTEGER NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
mtime_ms INTEGER NOT NULL, created_at INTEGER NOT NULL,
restored_from_version_id INTEGER REFERENCES versions(id) ON DELETE SET NULL,
device_name TEXT NOT NULL DEFAULT '', trash_id INTEGER REFERENCES trash(id),
UNIQUE (file_id, version),
FOREIGN KEY (user_id, sha256) REFERENCES blobs(user_id, sha256));
CREATE INDEX versions_blob ON versions(user_id, sha256);
CREATE INDEX versions_user_id ON versions(user_id, id DESC);
CREATE INDEX versions_trash ON versions(trash_id);
CREATE INDEX versions_restored_from ON versions(restored_from_version_id);
CREATE TABLE scans (id INTEGER PRIMARY KEY AUTOINCREMENT, folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
started_at INTEGER NOT NULL, finished_at INTEGER, complete INTEGER);
`

// schemaV2 adds a random account ID. It stays with the user row for the life of the row.
const schemaV2 = `
ALTER TABLE users ADD COLUMN account_id TEXT NOT NULL DEFAULT '';
UPDATE users SET account_id = lower(hex(randomblob(16)));
CREATE UNIQUE INDEX users_account_id ON users(account_id);
`

// schemaV3 adds dir rows, so the web can list empty directories. A dir row is never binned.
// scans.saw_dirs records whether a scan carried dir entries, so a files-only client never
// labels dirs missing.
const schemaV3 = `
CREATE TABLE dirs (id INTEGER PRIMARY KEY AUTOINCREMENT, folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
path TEXT NOT NULL, last_seen_scan_id INTEGER, missing_since INTEGER);
CREATE UNIQUE INDEX dirs_folder_path ON dirs(folder_id, path);
ALTER TABLE scans ADD COLUMN saw_dirs INTEGER NOT NULL DEFAULT 0;
`

// schemaV4 adds the import ledger. version_id has no foreign key, so a purge is never blocked.
// An 'ok' row means that the content was imported, not that the server still holds it.
const schemaV4 = `
CREATE TABLE import_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT,
folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
source_path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
version_id INTEGER, ingested_at INTEGER NOT NULL,
status TEXT NOT NULL CHECK (status IN ('ok','failed')), error TEXT NOT NULL DEFAULT '',
UNIQUE (folder_id, source_path, sha256));
`

// schemaV5 adds per-folder exclusion rules and the rules copy of each scan.
// UNIQUE(folder_id, position) already indexes the folder_id prefix.
const schemaV5 = `
CREATE TABLE source_exclusions (id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  position INTEGER NOT NULL, pattern TEXT NOT NULL,
  UNIQUE (folder_id, position));
ALTER TABLE scans ADD COLUMN rules TEXT NOT NULL DEFAULT '';
`

// ImportLedgerSchema is the first schema version that has the import ledger.
const ImportLedgerSchema = 4

var migrations = []string{schemaV1, schemaV2, schemaV3, schemaV4, schemaV5}
