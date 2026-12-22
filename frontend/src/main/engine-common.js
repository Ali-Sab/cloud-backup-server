'use strict';

const path = require('path');
const { EngineError } = require('./errors');
const { codeOf } = require('./error-code');

const BATCH_SIZE = 500;
const UPLOAD_CONCURRENCY = 2;
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 5000;
const MAX_RETRY_MS = 60000;
const MAX_CONSECUTIVE_UPLOAD_FAILURES = 3;
const DEFAULT_PREVIEW_BYTES = 20 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;
// States that stop a folder run. Each one is also a BackupSummary state.
const RUN_STATES = new Set(['not_linked', 'folder_in_bin', 'folder_deleted', 'signed_out',
  'auth_unavailable', 'server_unavailable']);

function isSafeId(v) {
  return Number.isSafeInteger(v) && v > 0;
}

/** positive safe integer or '^[1-9][0-9]*$' string -> number, else null */
function toId(v) {
  if (typeof v === 'number') return isSafeId(v) ? v : null;
  if (typeof v === 'string' && /^[1-9][0-9]*$/.test(v)) {
    const n = Number(v);
    return isSafeId(n) ? n : null;
  }
  return null;
}

function bodyError(body, text) {
  return Boolean(body && typeof body === 'object' && body.error === text);
}

/** 408, or 503 'server is busy' */
function isTemporary(res) {
  return res.status === 408 || (res.status === 503 && bodyError(res.body, 'server is busy'));
}

/** 503 'auth_check_unavailable' */
function isAuthDown(res) {
  return res.status === 503 && bodyError(res.body, 'auth_check_unavailable');
}

/** status 401 or 410, or isAuthDown(res). Returns a boolean. */
function isSessionFailure(res) {
  return res.status === 401 || res.status === 410 || isAuthDown(res);
}

function isVersionShape(v) {
  return Boolean(v && typeof v === 'object' && isSafeId(v.id) && isSafeId(v.version)
    && Number.isSafeInteger(v.size) && v.size >= 0 && SHA256_HEX.test(v.sha256));
}

function isUploadShape(b) {
  return Boolean(b && typeof b === 'object' && isSafeId(b.version_id) && isSafeId(b.version)
    && typeof b.created === 'boolean' && typeof b.in_bin === 'boolean');
}

function checkDetails(b) {
  return Boolean(b && b.file && isVersionShape(b.file.current) && Array.isArray(b.versions));
}

function pickTarget(details, versionId) {
  if (versionId === null) return details.file.current;
  return details.versions.find((v) => isVersionShape(v) && v.id === versionId) || null;
}

function isRunState(err) {
  return err instanceof EngineError && RUN_STATES.has(err.code);
}

function hashError(err) {
  if (err.code === 'ENOENT') return new EngineError('local_missing', { cause: err });
  if (err.code === 'not_a_file' || err.code === 'ENOTDIR') return new EngineError('local_not_file', { cause: err });
  if (err.code === 'changed_during_read') return new EngineError('changed_during_read', { cause: err });
  return new EngineError('read_failed', { cause: err });
}

function uploadHeaders(index, relPath, h) {
  const headers = {
    'X-Checksum-SHA256': h.sha256,
    'X-File-Size': String(h.size),
    'X-Mtime-Ms': String(h.mtimeMs),
  };
  const pending = index.pendingRestore[relPath];
  if (pending && pending.sha256 === h.sha256) headers['X-Restored-From-Version-Id'] = String(pending.versionId);
  return headers;
}

/** Exactly {size, mtimeMs, ino, sha256} from a stat. */
function indexEntry(stat, sha256) {
  return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, sha256 };
}

/**
 * True when the volume holding root folds case: flipping the case of root's last
 * component still resolves to the same real path. A name with no letters, or a flipped
 * name that does not exist, falls back to sensitive. When root itself cannot be
 * resolved, it rejects, so the caller can retry instead of caching "sensitive".
 */
async function caseInsensitiveRoot(root, { fs = require('fs') } = {}) {
  const abs = path.resolve(root);
  const parts = abs.split(path.sep);
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    const base = parts[i];
    const flipped = [...base]
      .map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('');
    if (flipped === base) continue;
    const other = [...parts.slice(0, i), flipped, ...parts.slice(i + 1)].join(path.sep) || path.sep;
    // An unresolvable root is not an answer: the volume may be absent right now.
    const a = await fs.promises.realpath(abs);
    let b;
    try {
      b = await fs.promises.realpath(other);
    } catch { /* this component has no counterpart: try the parent */
      continue;
    }
    return a === b;
  }
  return false;
}

module.exports = {
  BATCH_SIZE, UPLOAD_CONCURRENCY, MAX_ATTEMPTS, DEFAULT_RETRY_MS, MAX_RETRY_MS,
  MAX_CONSECUTIVE_UPLOAD_FAILURES, DEFAULT_PREVIEW_BYTES, SHA256_HEX, RUN_STATES,
  isSafeId, toId, bodyError, isTemporary, isAuthDown, isSessionFailure, isVersionShape, isUploadShape,
  checkDetails, pickTarget, codeOf, isRunState, hashError, uploadHeaders, indexEntry,
  caseInsensitiveRoot,
};
