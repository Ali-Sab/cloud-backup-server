'use strict';

const { EngineError, TransportError } = require('./errors');
const { confineStrict, isUploadablePath } = require('./paths');
const { statEntry } = require('./scanner');
const {
  UPLOAD_CONCURRENCY, MAX_CONSECUTIVE_UPLOAD_FAILURES, bodyError, codeOf, hashError, isRunState,
  isSessionFailure, isTemporary, isUploadShape, uploadHeaders,
} = require('./engine-common');
const { syncedIndexEntry } = require('./sync-state');

// Runs the folder's uploads. A non-run error is thrown after every worker has ended.
async function uploadAll(engine, run) {
  const { id } = run;
  engine.emit({ folderId: id, phase: 'uploading', done: 0, total: run.uploads.length });
  let next = 0;
  let fatal = null;
  const worker = async () => {
    try {
      while (!run.stop && next < run.uploads.length) {
        const item = run.uploads[next++];
        try {
          await uploadOne(engine, run, item);
        } catch (err) {
          if (!isRunState(err)) throw err;
          stop(run, err);
        }
        run.uploadDone++;
        engine.emit({ folderId: id, phase: 'uploading', done: run.uploadDone, total: run.uploads.length });
      }
    } catch (err) {
      // Workers never reject. The first error is kept and the run stops.
      if (fatal === null) fatal = { err };
      stop(run, new EngineError('server_unavailable'));
    }
  };
  const count = Math.min(UPLOAD_CONCURRENCY, run.uploads.length);
  await Promise.all(Array.from({ length: count }, worker));
  if (fatal !== null) throw fatal.err;
}

// Confines and stats the local file for one upload attempt. Returns {abs}, or {error} for a file error.
async function uploadLocal(engine, link, h) {
  let abs;
  try {
    const c = await confineStrict(link.root, h.path, { platform: engine.platform, fs: engine.fs });
    if (c.error) return { error: c.error };
    abs = c.absPath;
  } catch (err) {
    return { error: codeOf(err) };
  }

  let st;
  try {
    st = await statEntry(abs, { fs: engine.fs });
  } catch (err) {
    return { error: codeOf(err) };
  }
  if (st.kind !== 'file' || st.size !== h.size || st.mtimeMs !== h.mtimeMs || st.ino !== h.ino) {
    return { error: 'changed_during_upload' };
  }
  return { abs };
}

// One upload. A file error is recorded and the run goes on. A run-level result is thrown.
async function uploadOne(engine, run, item) {
  const { id, link, index } = run;
  const h = item.h;
  engine._checkLink(id, link);

  const url = engine._url(id, `file/content?path=${encodeURIComponent(h.path)}&scan_id=${run.scanId}`);
  let res;
  try {
    res = await engine._call(async () => {
      // A local error is returned, not thrown, so the retry layer does not count it as a transport error.
      const local = await uploadLocal(engine, link, h);
      // A stop wins over a local error, so a stopped run adds no file error. No await sits after this check.
      if (run.stop) return { stopped: true };
      if (local.error) return { local };
      engine._checkLink(id, link);
      return engine.transport.upload(url, local.abs, uploadHeaders(index, h.path, h, item.base ?? null));
    });
  } catch (err) {
    uploadTransportFailure(engine, run, h.path, err);
    return;
  }
  if (res.stopped) return;
  if (res.local) {
    fileError(run, h.path, res.local.error);
    return;
  }

  if (res.status >= 200 && res.status < 300) {
    checkUploadSuccess(res);
    run.failStreak = 0;
    if (res.body.created) {
      run.summary.uploaded++;
      if (item.added) run.summary.added++;
      else run.summary.updated++;
    } else {
      run.summary.unchanged++;
    }
    run.synced.add(h.path);
    delete index.pendingRestore[h.path];
    if (item.inBin || res.body.in_bin) run.inBin.add(h.path);
    return;
  }
  if (res.status === 400 && bodyError(res.body, 'checksum or size mismatch')) {
    fileError(run, h.path, 'changed_during_upload');
    return;
  }
  if (res.status === 404) {
    const probe = await engine._probe(id, link);
    if (probe) throw probe;
    fileError(run, h.path, 'upload_404');
    return;
  }
  if (isSessionFailure(res)) {
    throw await engine._httpFailure(res, id, 'server_unavailable', link);
  }
  if (isTemporary(res)) {
    if (res.status === 408) {
      // The file is missing from the server, so the scan is no longer complete.
      run.complete = false;
      fileError(run, h.path, 'upload_408');
      return;
    }
    throw engine._temporary(res);
  }
  if (res.status === 409 && bodyError(res.body, 'version_conflict')) {
    run.summary.conflicts++;
    return;
  }
  fileError(run, h.path, `upload_${res.status}`);
  if (res.status === 502 || res.status === 503 || res.status === 504) breaker(run);
}

function uploadTransportFailure(engine, run, relPath, err) {
  if (!(err instanceof TransportError)) throw err;
  if (err.code === 'signed_out' || err.code === 'no_server') throw engine._fromTransport(err);
  if (err.code === 'local_read') {
    fileError(run, relPath, err.fsCode || 'read_failed');
    return;
  }
  if (err.code === 'network' || err.code === 'timeout') {
    fileError(run, relPath, `upload_${err.code}`);
    breaker(run);
    return;
  }
  fileError(run, relPath, 'server_unavailable');
}

function fileError(run, relPath, code) {
  run.summary.errors.push({ path: relPath, code });
}

// Counts consecutive failures. A success resets the count.
function breaker(run) {
  run.failStreak++;
  if (run.failStreak >= MAX_CONSECUTIVE_UPLOAD_FAILURES) {
    stop(run, new EngineError('server_unavailable'));
  }
}

// The first run-level result wins.
function stop(run, err) {
  if (!run.stop) run.stop = err;
}

// Re-checks the local file before each upload attempt. Throws an EngineError if it no longer matches the hash.
async function backupLocal(engine, link, relPath, h) {
  const abs = await engine._confineOrThrow(link.root, relPath);
  let st;
  try {
    st = await statEntry(abs, { fs: engine.fs });
  } catch (err) {
    throw hashError(err);
  }
  if (st.kind !== 'file') throw new EngineError('local_not_file');
  if (st.size !== h.size || st.mtimeMs !== h.mtimeMs || st.ino !== h.ino) {
    throw new EngineError('changed_during_read');
  }
  return abs;
}

async function backupFileUnlocked(engine, id, relPath, link) {
  if (!isUploadablePath(relPath)) throw new EngineError('unsupported_path');
  const exclusions = await engine._getExclusionsUnlocked(id);
  if (exclusions.match(relPath, false)) throw new EngineError('excluded');
  const h = await engine._hashLocal(await engine._confineOrThrow(link.root, relPath));
  const index = engine._indexFor(id, link);
  const headers = uploadHeaders(index, relPath, h, null);
  engine._checkLink(id, link);

  const url = engine._url(id, `file/content?path=${encodeURIComponent(relPath)}`);
  let res;
  try {
    res = await engine._call(async () => {
      // A local error is returned, not thrown, so the retry layer does not count it as a transport error.
      let abs;
      try {
        abs = await backupLocal(engine, link, relPath, h);
      } catch (err) {
        return { local: err };
      }
      engine._checkLink(id, link);
      return engine.transport.upload(url, abs, headers);
    });
  } catch (err) {
    if (!(err instanceof TransportError)) throw err;
    if (err.code === 'local_read') throw new EngineError('read_failed', { cause: err });
    throw engine._fromTransport(err);
  }
  if (res.local) throw res.local;

  if (res.status >= 200 && res.status < 300) {
    checkUploadSuccess(res);
    index.entries[relPath] = syncedIndexEntry(h, h.sha256);
    delete index.pendingRestore[relPath];
    engine._save(id, index);
    return {
      status: res.body.created ? 'uploaded' : 'unchanged',
      version: res.body.version,
      sha256: h.sha256,
      inBin: res.body.in_bin,
    };
  }
  if (res.status === 404) {
    const probe = await engine._probe(id, link);
    if (probe) throw probe;
    throw new EngineError('upload_failed', { status: 404 });
  }
  if (isSessionFailure(res)) {
    throw await engine._httpFailure(res, id, 'server_unavailable', link);
  }
  if (isTemporary(res)) throw engine._temporary(res);
  throw new EngineError('upload_failed', { status: res.status });
}

// A wrong success answer may come from another service, so the run stops.
function checkUploadSuccess(res) {
  if (res.status !== 200 || !isUploadShape(res.body)) {
    throw new EngineError('server_unavailable', { status: res.status });
  }
}

module.exports = { uploadAll, backupFileUnlocked };
