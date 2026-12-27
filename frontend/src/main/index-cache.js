'use strict';

const fs = require('fs');
const { isPlainObject, writeFileAtomic } = require('./file-util');

/** @typedef {{version:2, serverUrl:string|null, root:string|null,
 *   entries:Object<string,{size:number,mtimeMs:number,ino:string|null,sha256:string,serverSha256:string|null}>,
 *   pendingRestore:Object<string,{versionId:number,sha256:string}>}} FolderIndex */

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SHA256_HEX_ANY = /^[0-9a-fA-F]{64}$/;
const INO = /^[1-9][0-9]*$/;

/** @returns {FolderIndex} serverUrl and root null; both maps are Object.create(null) */
function emptyIndex() {
  return { version: 2, serverUrl: null, root: null, entries: Object.create(null), pendingRestore: Object.create(null) };
}

function cleanEntry(raw) {
  if (!isPlainObject(raw)) return null;
  if (!Number.isSafeInteger(raw.size) || !Number.isSafeInteger(raw.mtimeMs)) return null;
  if (typeof raw.sha256 !== 'string' || !SHA256_HEX.test(raw.sha256)) return null;
  // A missing or odd inode only means the file is hashed again.
  const ino = typeof raw.ino === 'string' && INO.test(raw.ino) ? raw.ino : null;
  // A bad base only loses the base; the entry stays.
  const serverSha256 = typeof raw.serverSha256 === 'string' && SHA256_HEX_ANY.test(raw.serverSha256)
    ? raw.serverSha256.toLowerCase() : null;
  return { size: raw.size, mtimeMs: raw.mtimeMs, ino, sha256: raw.sha256, serverSha256 };
}

function cleanPending(raw) {
  if (!isPlainObject(raw)) return null;
  if (!Number.isSafeInteger(raw.versionId) || raw.versionId <= 0) return null;
  if (typeof raw.sha256 !== 'string' || !SHA256_HEX.test(raw.sha256)) return null;
  return { versionId: raw.versionId, sha256: raw.sha256 };
}

/** Sync. Returns emptyIndex() for a missing or corrupt file. */
function loadIndex(filePath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return emptyIndex();
  }
  // Version 1 entries carry no server base and load with serverSha256 null.
  if (!isPlainObject(raw) || (raw.version !== 1 && raw.version !== 2)) return emptyIndex();
  if (raw.serverUrl !== null && typeof raw.serverUrl !== 'string') return emptyIndex();
  if (raw.root !== null && typeof raw.root !== 'string') return emptyIndex();
  if (!isPlainObject(raw.entries) || !isPlainObject(raw.pendingRestore)) return emptyIndex();

  const index = emptyIndex();
  index.serverUrl = raw.serverUrl;
  index.root = raw.root;
  for (const key of Object.keys(raw.entries)) {
    const entry = cleanEntry(raw.entries[key]);
    if (!entry) continue;
    // Version 1 entries carry no server base; ignore any stray value.
    if (raw.version === 1) entry.serverSha256 = null;
    index.entries[key] = entry;
  }
  for (const key of Object.keys(raw.pendingRestore)) {
    const item = cleanPending(raw.pendingRestore[key]);
    if (item) index.pendingRestore[key] = item;
  }
  return index;
}

/** Sync. Atomic write. */
function saveIndex(filePath, index) {
  const data = {
    version: 2,
    serverUrl: index.serverUrl,
    root: index.root,
    entries: index.entries,
    pendingRestore: index.pendingRestore,
  };
  writeFileAtomic(filePath, JSON.stringify(data));
}

module.exports = { emptyIndex, loadIndex, saveIndex };
