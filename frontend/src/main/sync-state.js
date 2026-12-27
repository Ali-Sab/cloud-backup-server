'use strict';

/** @typedef {{size:number, mtimeMs:number, ino:string|null, sha256:string, serverSha256:string|null}} IndexEntry */
/** @typedef {{sha256:string|null, size:number, mtimeMs:number, ino:string|null}} LocalRecord */

/**
 * Three-way decision for one local file.
 * @param {{localSha:string|null, localSize:number, localMtimeMs:number,
 *          baseSha:string|null,
 *          server:{sha256:string,size:number,mtime_ms:number}|null}} v
 *   localSha: null only when the caller has not hashed the local file (cheap scan).
 *   baseSha: the server sha this device last synced with (index entry serverSha256), or null.
 *   server: the server's current version, or null when there is no live file row.
 * @returns {'done'|'new'|'outdated'|'server_newer'|'conflict'|'unknown'}
 */
function classifySync({ localSha, localSize, localMtimeMs, baseSha, server }) {
  if (!server) return 'new';
  if (localSha !== null && localSha === server.sha256) return 'done';
  if (baseSha !== null) {
    if (server.sha256 === baseSha) {
      if (localSha !== null && localSha === baseSha) return 'done';
      return 'outdated';
    }
    if (localSha === null) return 'unknown';
    return localSha === baseSha ? 'server_newer' : 'conflict';
  }
  // No base: modified time decides; a tie cannot be ordered.
  const sm = Number.isFinite(server.mtime_ms) && server.mtime_ms > 0 ? server.mtime_ms : 0;
  const lm = Number.isFinite(localMtimeMs) ? localMtimeMs : 0;
  if (lm > sm) return 'outdated';
  if (sm > lm) return 'server_newer';
  if (localSha === null) return localSize === server.size ? 'done' : 'conflict';
  return 'conflict';
}

/**
 * The one decision rule both localStatus and backup runs call.
 * local is the local content record; its sha256 is null in a cheap scan that did not hash
 * (size and mtimeMs are always the current local stat).
 * forceUpload is true when index.pendingRestore[path].sha256 === local.sha256 (restore retry).
 * @returns {{state:'done'|'new'|'outdated'|'server_newer'|'conflict'|'unknown',
 *            expectedServerSha:string,
 *            indexPatch:{serverSha256:string}|null}}
 *   expectedServerSha: "" when there is no live server row; else the server current sha seen now.
 *   indexPatch: a field to merge into the index entry when state === 'done' (the server base moved).
 */
function decideEntry({ entry, local, server, forceUpload = false }) {
  const baseSha = indexBase(entry);
  const localSha = local && local.sha256 ? local.sha256 : null;
  let state;
  if (localSha !== null && forceUpload) state = server ? 'outdated' : 'new';
  else state = classifySync({ localSha, localSize: local.size, localMtimeMs: local.mtimeMs, baseSha, server });
  return {
    state,
    expectedServerSha: server ? server.sha256 : '',
    indexPatch: state === 'done' && server ? { serverSha256: server.sha256 } : null,
  };
}

/** The server sha the index entry last synced with, or null when none is known. */
function indexBase(entry) {
  return entry && typeof entry.serverSha256 === 'string' && entry.serverSha256 ? entry.serverSha256 : null;
}

/** Index entry for local content whose hash is cached and whose server base is last known. */
function localIndexEntry(local, sha256, serverSha256) {
  return { size: local.size, mtimeMs: local.mtimeMs, ino: local.ino ?? null, sha256, serverSha256: serverSha256 ?? null };
}

/** Index entry for content known to match the server's current version. */
function syncedIndexEntry(local, sha256) {
  return localIndexEntry(local, sha256, sha256);
}

module.exports = { classifySync, decideEntry, indexBase, localIndexEntry, syncedIndexEntry };
