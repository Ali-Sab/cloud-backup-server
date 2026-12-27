'use strict';

const crypto = require('crypto');
const path = require('path');
const { EngineError, TransportError } = require('./errors');
const { isUploadablePath, TEMP_MARK } = require('./paths');
const { statEntry } = require('./scanner');
const {
  bodyError, checkDetails, hashError, isSessionFailure, isTemporary, isVersionShape, pickTarget,
} = require('./engine-common');
const { indexBase, localIndexEntry, syncedIndexEntry } = require('./sync-state');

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

async function download(engine, id, relPath, target, dest, notFound, link = null, abs = null, signal = null) {
  const url = engine._url(id, `file/content?path=${encodeURIComponent(relPath)}&version_id=${target.id}`);
  let res;
  try {
    res = await engine._call(async () => {
      // Checked before each attempt, also after a busy wait.
      if (signal && signal.aborted) throw new EngineError('cancelled');
      if (link) await confineSame(engine, link.root, relPath, abs);
      engine._guard(id, link);
      return engine.transport.download(url, dest, {
        maxBytes: target.size,
        signal,
        headers: { 'X-Exclusion-Case': await engine.exclusionCase(id) },
      });
    }, signal);
  } catch (err) {
    if (!(err instanceof TransportError)) throw err;
    if (err.code === 'signed_out' || err.code === 'no_server') throw engine._fromTransport(err);
    if (err.code === 'cancelled') throw new EngineError('cancelled');
    throw new EngineError('download_failed', { cause: err });
  }
  if (res.status === 200) {
    if (res.sha256 !== target.sha256) throw new EngineError('download_failed');
    return;
  }
  if (isTemporary(res)) throw engine._temporary(res);
  if (res.status === 403 && bodyError(res.body, 'excluded')) throw new EngineError('excluded');
  if (res.status === 404 || isSessionFailure(res)) {
    throw await engine._httpFailure(res, id, notFound, link);
  }
  throw new EngineError('download_failed', { status: res.status });
}

// Uploads the restored content. Failures are swallowed: the local restore already succeeded,
// and the marker left behind makes the next backup send it again.
async function uploadRestored(engine, id, relPath, link) {
  try {
    await engine._backupFileUnlocked(id, relPath, link);
    return true;
  } catch (err) {
    return false;
  }
}

// Marks the restore as pending, then uploads. The marker is saved to disk before the upload
// because _backupFileUnlocked re-reads the index from disk (_indexFor → loadIndex), so an
// unsaved marker never reaches uploadHeaders.
async function uploadWithPendingMarker(engine, id, index, relPath, target, link) {
  index.pendingRestore[relPath] = { versionId: target.id, sha256: target.sha256 };
  engine._save(id, index);
  return uploadRestored(engine, id, relPath, link);
}

// Re-loads the index from disk (the upload kept its own copy), records the synced target,
// clears any pending marker for the path and saves. Call only after a successful upload or
// when the local copy already equals the server current version.
async function markRestoreSynced(engine, id, link, relPath, localStat, targetSha) {
  const index = engine._indexFor(id, link);
  if (localStat) index.entries[relPath] = syncedIndexEntry(localStat, targetSha);
  else delete index.entries[relPath];
  delete index.pendingRestore[relPath];
  engine._save(id, index);
}

// A disk that ignores case finds "a.jpg" for "A.jpg". Only a listing shows the stored names.
async function hasExactName(engine, root, relPath) {
  let dir = root;
  for (const seg of relPath.split('/')) {
    let names;
    try {
      names = await engine.fs.promises.readdir(dir);
    } catch (err) {
      throw new EngineError('read_failed', { cause: err });
    }
    if (!names.includes(seg)) return false;
    dir = path.join(dir, seg);
  }
  return true;
}

// A disk that ignores case puts "Photos/a" into "photos". An exact folder or a new one is safe.
async function parentsClash(engine, root, relPath) {
  const segments = relPath.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const parent = segments.slice(0, i).join('/');
    if (!(await engine._statLocal(path.join(root, parent)))) return false;
    if (!(await hasExactName(engine, root, parent))) return true;
  }
  return false;
}

// What link() gives on a file system without hard links. Windows gives EISDIR on FAT and exFAT.
const NO_HARD_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR']);

// Gives the temp file its name only when the name is free. A rename would replace a file
// that appeared after the last check. Returns false when this disk has no hard links.
async function linkNew(engine, tmp, abs) {
  try {
    await engine.fs.promises.link(tmp, abs);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') throw new EngineError('local_changed', { cause: err });
    if (NO_HARD_LINK.has(err.code)) return false;
    throw renameError(err);
  }
}

// onlyMissing: write the file only when nothing is at its path. expectLink: the link the caller began with.
async function restoreUnlocked(engine, id, relPath, versionId, {
  onlyMissing = false, replaceNewer = false, expectLink = null, signal = null, exclusions = null,
} = {}) {
  const stopIfCancelled = () => {
    if (signal && signal.aborted) throw new EngineError('cancelled');
  };
  stopIfCancelled();
  const link = engine._linkOrThrow(id);
  if (expectLink && (expectLink.serverUrl !== link.serverUrl || expectLink.root !== link.root)) {
    throw new EngineError('not_linked');
  }
  if (!isUploadablePath(relPath)) throw new EngineError('invalid_local_name');
  const ex = exclusions || await engine._getExclusionsUnlocked(id);
  if (ex.match(relPath, false)) throw new EngineError('excluded');
  const abs = await engine._confineOrThrow(link.root, relPath);

  const details = await engine._request(id, () => {
    engine._guard(id, link);
    return engine.transport.json('GET', engine._url(id, `file?path=${encodeURIComponent(relPath)}`));
  }, 200, checkDetails, 'file_not_found', link);
  engine._checkLink(id, link);
  const target = pickTarget(details, versionId);
  if (!target) throw new EngineError('version_not_found');
  // The current version is the restored content by definition, so it needs no upload.
  const isCurrent = target.id === details.file.current.id;

  let before = null;
  let preserved = false;
  const local = await engine._statLocal(abs);
  if (local) {
    if (local.kind !== 'file') {
      if (replaceNewer) throw new EngineError('local_changed');
      throw new EngineError('local_not_file');
    }
    if (onlyMissing) {
      return { status: (await hasExactName(engine, link.root, relPath)) ? 'exists' : 'name_clash' };
    }
    before = await engine._hashLocal(abs);
    if (replaceNewer) {
      // target is always details.file.current here (versionId is null), so no isCurrent check.
      // The candidate list used cached hashes; prove losslessness again on the re-read bytes.
      if (before.sha256 === target.sha256) {
        await markRestoreSynced(engine, id, link, relPath, before, target.sha256);
        return { status: 'already', preserved: false, uploaded: true };
      }
      const index = engine._indexFor(id, link);
      const entry = index.entries[relPath];
      const base = indexBase(entry);
      const listed = details.versions.some((v) => isVersionShape(v) && v.sha256 === before.sha256);
      // Local content must exist in live history (lossless) and still equal the index base if known.
      if (!listed || (base !== null && before.sha256 !== base)) throw new EngineError('local_changed');
    } else {
      if (before.sha256 === target.sha256 && isCurrent) {
        // The current version is the restored content, so no upload runs. Clear any stale marker.
        await markRestoreSynced(engine, id, link, relPath, before, target.sha256);
        return { status: 'already', preserved: false, uploaded: true };
      }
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
      if (before.sha256 === target.sha256) {
        // Older target whose content is already local: nothing to write, but it must become current.
        const index = engine._indexFor(id, link);
        const uploaded = await uploadWithPendingMarker(engine, id, index, relPath, target, link);
        if (uploaded) await markRestoreSynced(engine, id, link, relPath, before, target.sha256);
        return { status: 'already', preserved, uploaded };
      }
    }
  } else if (replaceNewer) {
    throw new EngineError('local_changed');
  }

  if (onlyMissing && (await parentsClash(engine, link.root, relPath))) return { status: 'name_clash' };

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
  let tmpGone = false;
  try {
    await download(engine, id, relPath, target, tmp, 'file_not_found', link, abs, signal);
    // Before the publish steps: a cancel here leaves the local file as it is.
    stopIfCancelled();
    const now = await recheckLocal(engine, link.root, relPath, before);
    // A replace must not recreate a file that was deleted during the download.
    if (replaceNewer && now === null) throw new EngineError('local_changed');
    if (now) await engine.fs.promises.chmod(tmp, now.mode & 0o777).catch(() => {});
    if (target.mtime_ms > 0) {
      await engine.fs.promises.utimes(tmp, new Date(), new Date(target.mtime_ms)).catch(() => {});
    }
    await confineSame(engine, link.root, relPath, abs);
    await engine._checkLocalStat(abs, now);
    engine._checkLink(id, link);
    if (onlyMissing && (await linkNew(engine, tmp, abs))) {
      tmpGone = await engine.fs.promises.unlink(tmp).then(() => true, () => false);
    } else {
      // Without hard links, check again: the failed link call took time.
      if (onlyMissing) await engine._checkLocalStat(abs, null);
      try {
        await engine.fs.promises.rename(tmp, abs);
      } catch (err) {
        throw renameError(err);
      }
      tmpGone = true;
    }

    const index = engine._indexFor(id, link);
    let st = null;
    try {
      st = await statEntry(abs, { fs: engine.fs });
      index.entries[relPath] = localIndexEntry(st, target.sha256, null);
    } catch (err) {
      // Without an entry, the next backup hashes the file again.
      delete index.entries[relPath];
    }
    if (isCurrent && !preserved) {
      // The restored content is already the server's current version. No upload, and clear
      // any stale marker so an earlier failed restore does not survive.
      await markRestoreSynced(engine, id, link, relPath, st, target.sha256);
      return { status: 'restored', preserved, uploaded: true };
    }
    const uploaded = await uploadWithPendingMarker(engine, id, index, relPath, target, link);
    if (uploaded) await markRestoreSynced(engine, id, link, relPath, st, target.sha256);
    return { status: 'restored', preserved, uploaded };
  } finally {
    // Always remove our own temp file, also if a parent is now a link, so that no copy stays behind.
    if (!tmpGone) await engine.fs.promises.unlink(tmp).catch(() => {});
  }
}

module.exports = { restoreUnlocked, download };
