'use strict';

const crypto = require('crypto');
const path = require('path');
const { EngineError, TransportError } = require('./errors');
const { isUploadablePath, TEMP_MARK } = require('./paths');
const { statEntry } = require('./scanner');
const {
  checkDetails, hashError, indexEntry, isSessionFailure, isTemporary, isVersionShape, pickTarget,
} = require('./engine-common');

// Cuts a name to at most max UTF-8 bytes, at a code point boundary.
function cutUtf8(str, max) {
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

function renameError(err) {
  if (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') {
    return new EngineError('file_in_use', { cause: err });
  }
  if (err.code === 'EISDIR' || err.code === 'ENOTDIR' || err.code === 'ENOTEMPTY') {
    return new EngineError('local_not_file', { cause: err });
  }
  return new EngineError('download_failed', { cause: err });
}

// Checks the local path again before a rename. Returns its stat, or null when it is gone.
async function recheckLocal(engine, root, relPath, before) {
  const abs = await engine._confineOrThrow(root, relPath);
  const st = await engine._statLocal(abs);
  if (st === null) return null;
  if (st.kind !== 'file') throw new EngineError('local_not_file');
  if (before === null) throw new EngineError('local_changed');
  let now;
  try {
    now = await engine.hashFile(abs, { fs: engine.fs });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'changed_during_read') throw new EngineError('local_changed', { cause: err });
    throw hashError(err);
  }
  if (now.sha256 !== before.sha256) throw new EngineError('local_changed');
  return st;
}

// Confines the path again. It must still be the path the call already uses.
// This narrows the window for a parent that became a link. It does not close every race.
async function confineSame(engine, root, relPath, abs) {
  const again = await engine._confineOrThrow(root, relPath);
  if (again !== abs) throw new EngineError('local_changed');
}

async function download(engine, id, relPath, target, dest, notFound, link = null, abs = null) {
  const url = engine._url(id, `file/content?path=${encodeURIComponent(relPath)}&version_id=${target.id}`);
  let res;
  try {
    res = await engine._call(async () => {
      // Checked before each attempt, also after a busy wait.
      if (link) await confineSame(engine, link.root, relPath, abs);
      engine._guard(id, link);
      return engine.transport.download(url, dest, { maxBytes: target.size });
    });
  } catch (err) {
    if (!(err instanceof TransportError)) throw err;
    if (err.code === 'signed_out' || err.code === 'no_server') throw engine._fromTransport(err);
    throw new EngineError('download_failed', { cause: err });
  }
  if (res.status === 200) {
    if (res.sha256 !== target.sha256) throw new EngineError('download_failed');
    return;
  }
  if (isTemporary(res)) throw engine._temporary(res);
  if (res.status === 404 || isSessionFailure(res)) {
    throw await engine._httpFailure(res, id, notFound, link);
  }
  throw new EngineError('download_failed', { status: res.status });
}

async function restoreUnlocked(engine, id, relPath, versionId) {
  const link = engine._linkOrThrow(id);
  if (!isUploadablePath(relPath)) throw new EngineError('invalid_local_name');
  const abs = await engine._confineOrThrow(link.root, relPath);

  const details = await engine._request(id, () => {
    engine._guard(id, link);
    return engine.transport.json('GET', engine._url(id, `file?path=${encodeURIComponent(relPath)}`));
  }, 200, checkDetails, 'file_not_found', link);
  engine._checkLink(id, link);
  const target = pickTarget(details, versionId);
  if (!target) throw new EngineError('version_not_found');

  let before = null;
  let preserved = false;
  const local = await engine._statLocal(abs);
  if (local) {
    if (local.kind !== 'file') throw new EngineError('local_not_file');
    before = await engine._hashLocal(abs);
    if (before.sha256 === target.sha256) return { status: 'already', preserved: false };
    // Local content that no version has is uploaded first, so the restore does not lose it.
    const listed = details.versions.some((v) => isVersionShape(v) && v.sha256 === before.sha256);
    if (!listed) {
      let sent;
      try {
        sent = await engine._backupFileUnlocked(id, relPath, link);
      } catch (err) {
        throw new EngineError('preserve_failed', { cause: err });
      }
      // The upload sent the content that the restore replaces. If it changed, stop before any change.
      if (sent.sha256 !== before.sha256) throw new EngineError('local_changed');
      preserved = true;
    }
  }

  const dir = path.dirname(abs);
  await confineSame(engine, link.root, relPath, abs);
  engine._checkLink(id, link);
  try {
    await engine.fs.promises.mkdir(dir, { recursive: true });
  } catch (err) {
    if (err.code === 'ENOTDIR' || err.code === 'EEXIST') throw new EngineError('local_not_file', { cause: err });
    throw new EngineError('download_failed', { cause: err });
  }

  const tmp = path.join(dir,
    `.${cutUtf8(path.basename(abs), 200)}${TEMP_MARK}${crypto.randomBytes(4).toString('hex')}`);
  let renamed = false;
  try {
    await download(engine, id, relPath, target, tmp, 'file_not_found', link, abs);
    const now = await recheckLocal(engine, link.root, relPath, before);
    if (now) await engine.fs.promises.chmod(tmp, now.mode & 0o777).catch(() => {});
    if (target.mtime_ms > 0) {
      await engine.fs.promises.utimes(tmp, new Date(), new Date(target.mtime_ms)).catch(() => {});
    }
    await confineSame(engine, link.root, relPath, abs);
    await engine._checkLocalStat(abs, before);
    engine._checkLink(id, link);
    try {
      await engine.fs.promises.rename(tmp, abs);
    } catch (err) {
      throw renameError(err);
    }
    renamed = true;

    const index = engine._indexFor(id, link);
    try {
      const st = await statEntry(abs, { fs: engine.fs });
      index.entries[relPath] = indexEntry(st, target.sha256);
    } catch (err) {
      // Without an entry, the next backup hashes the file again.
      delete index.entries[relPath];
    }
    // Saved to disk, so the pending restore survives a restart.
    index.pendingRestore[relPath] = { versionId: target.id, sha256: target.sha256 };
    engine._save(id, index);
    return { status: 'restored', preserved };
  } finally {
    // Always remove our own temp file, also if a parent is now a link, so that no copy stays behind.
    if (!renamed) await engine.fs.promises.unlink(tmp).catch(() => {});
  }
}

module.exports = { restoreUnlocked, download };
