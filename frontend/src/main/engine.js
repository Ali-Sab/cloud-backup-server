'use strict';

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { EngineError, TransportError } = require('./errors');
const { confine, confineReal, isUploadablePath, isIgnoredName } = require('./paths');
const { emptyIndex, loadIndex, saveIndex } = require('./index-cache');
const { statEntry } = require('./scanner');

const BATCH_SIZE = 500;
const UPLOAD_CONCURRENCY = 2;
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 5000;
const MAX_RETRY_MS = 60000;
const MAX_CONSECUTIVE_UPLOAD_FAILURES = 3;
const DEFAULT_PREVIEW_BYTES = 20 * 1024 * 1024;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const RESULT_STATUSES = new Set(['unchanged', 'linked', 'upload']);
// States that stop a folder run. Each one is also a BackupSummary state.
const RUN_STATES = new Set([
  'not_linked', 'folder_in_bin', 'folder_deleted', 'signed_out', 'auth_unavailable', 'server_unavailable',
]);

/** @typedef {{state:'done'|'unavailable'|'not_linked'|'folder_deleted'|'folder_in_bin'|'signed_out'|'auth_unavailable'|'server_unavailable',
 *   complete:boolean, uploaded:number, linked:number, unchanged:number, missing:number, inBinReadded:number,
 *   errors:{path:string,code:string}[], skipped:{path:string,reason:string}[],
 *   warning?:'folder_empty', retryAfterMs?:number}} BackupSummary */

function isSafeId(v) {
  return Number.isSafeInteger(v) && v > 0;
}

// Accepts a safe positive integer or a decimal string. Returns null for anything else.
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

function isTemporary(res) {
  return res.status === 408 || (res.status === 503 && bodyError(res.body, 'server is busy'));
}

function isAuthDown(res) {
  return res.status === 503 && bodyError(res.body, 'auth_check_unavailable');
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

// The index trusts a match only when size, mtime and a real inode are all equal.
function sameStat(entry, st) {
  return Boolean(entry) && entry.size === st.size && entry.mtimeMs === st.mtimeMs
    && entry.ino !== null && st.ino !== null && entry.ino === st.ino;
}

function codeOf(err) {
  return (err && err.code) || 'read_failed';
}

function isRunState(err) {
  return err instanceof EngineError && RUN_STATES.has(err.code);
}

function setState(run, err) {
  run.state = err.code;
  if (err.retryAfterMs !== undefined) run.retryAfterMs = err.retryAfterMs;
}

function newSummary() {
  return {
    state: 'done', complete: false, uploaded: 0, linked: 0, unchanged: 0, missing: 0,
    inBinReadded: 0, errors: [], skipped: [],
  };
}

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

function hashError(err) {
  if (err.code === 'ENOENT') return new EngineError('local_missing', { cause: err });
  if (err.code === 'not_a_file' || err.code === 'ENOTDIR') return new EngineError('local_not_file', { cause: err });
  if (err.code === 'changed_during_read') return new EngineError('changed_during_read', { cause: err });
  return new EngineError('read_failed', { cause: err });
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

// Clears any pending restore that does not match the sha that is sent.
function entryBody(index, h) {
  const entry = { path: h.path, sha256: h.sha256, size: h.size, mtime_ms: h.mtimeMs };
  const pending = index.pendingRestore[h.path];
  if (pending) {
    if (pending.sha256 === h.sha256) entry.restored_from_version_id = pending.versionId;
    else delete index.pendingRestore[h.path];
  }
  return entry;
}

// The server must answer each path of this batch exactly once. Checked before any part is used.
function validResults(body, byPath) {
  if (!body || !Array.isArray(body.results) || body.results.length !== byPath.size) return false;
  const seen = new Set();
  for (const r of body.results) {
    if (!r || typeof r !== 'object' || !byPath.has(r.path) || seen.has(r.path)) return false;
    if (!RESULT_STATUSES.has(r.status) || typeof r.in_bin !== 'boolean') return false;
    seen.add(r.path);
  }
  return true;
}

// True when p equals a blocked path or lies under one.
function isUnder(p, blocked) {
  let cur = '';
  for (const seg of p.split('/')) {
    cur = cur === '' ? seg : `${cur}/${seg}`;
    if (blocked.has(cur)) return true;
  }
  return false;
}

// Public single-file calls refuse names the scanner never lists.
function checkPublicPath(relPath) {
  if (!isUploadablePath(relPath) || relPath.split('/').some(isIgnoredName)) {
    throw new EngineError('unsupported_path');
  }
}

function pickTarget(details, versionId) {
  if (versionId === null) return details.file.current;
  return details.versions.find((v) => isVersionShape(v) && v.id === versionId) || null;
}

class BackupEngine {
  /** deps: { transport, getConfig, indexDir, scanFolder, hashFile, emit,
   *          fs = require('fs'), tmpdir = os.tmpdir() (a string), sleep = (ms) => Promise<void>,
   *          platform = process.platform } */
  constructor(deps) {
    const {
      transport, getConfig, indexDir, scanFolder, hashFile, emit,
      fs = require('fs'), tmpdir = os.tmpdir(),
      sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      platform = process.platform,
    } = deps;
    this.transport = transport;
    this.getConfig = getConfig;
    this.indexDir = indexDir;
    this.scanFolder = scanFolder;
    this.hashFile = hashFile;
    this.emit = emit;
    this.fs = fs;
    this.tmpdir = tmpdir;
    this.sleep = sleep;
    this.platform = platform;
    // The last promise of each folder queue. It never rejects, so one failure does not stop the queue.
    this._tails = new Map();
    // Queued or running backupFolder calls, by folder key.
    this._runs = new Map();
  }

  /** @returns {Promise<BackupSummary>} */
  backupFolder(folderId) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    const key = String(id);
    if (this._runs.has(key)) return this._runs.get(key);
    const run = this._withFolder(id, () => this._backupFolderUnlocked(id));
    this._runs.set(key, run);
    const clear = () => {
      if (this._runs.get(key) === run) this._runs.delete(key);
    };
    run.then(clear, clear);
    return run;
  }

  /** @returns {Promise<{status:'uploaded'|'unchanged', version:number, sha256:string, inBin:boolean}>} */
  backupFile(folderId, relPath) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._withFolder(id, () => {
      checkPublicPath(relPath);
      const link = this._linkOrThrow(id);
      return this._backupFileUnlocked(id, relPath, link);
    });
  }

  /** @returns {Promise<{status:'moved'}>} */
  moveToCloudOnly(folderId, relPath) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._withFolder(id, () => {
      checkPublicPath(relPath);
      return this._moveUnlocked(id, relPath);
    });
  }

  /** @returns {Promise<{status:'restored'|'already', preserved:boolean}>} */
  restore({ folderId, path: relPath, versionId }) {
    const id = toId(folderId);
    const hasVersion = versionId !== null && versionId !== undefined;
    const vid = hasVersion ? toId(versionId) : null;
    if (id === null || (hasVersion && vid === null)) return Promise.reject(new EngineError('invalid_argument'));
    return this._withFolder(id, () => this._restoreUnlocked(id, relPath, vid));
  }

  /** @returns {Promise<{rootOk:boolean, complete:boolean, statuses:Object<string,'done'|'outdated'|'new'>, cloudOnly:object[]}>} */
  localStatus(folderId) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._withFolder(id, () => this._localStatusUnlocked(id));
  }

  /** Does not lock. Never throws: every outcome is a result. @returns {Promise<{buffer:ArrayBuffer}|{error:string}>} */
  async readServerPreview({ folderId, path: relPath, versionId, maxBytes }) {
    try {
      const id = toId(folderId);
      const hasVersion = versionId !== null && versionId !== undefined;
      const vid = hasVersion ? toId(versionId) : null;
      if (id === null || (hasVersion && vid === null)) return { error: 'invalid_argument' };
      const max = maxBytes === null || maxBytes === undefined ? DEFAULT_PREVIEW_BYTES : maxBytes;
      if (!Number.isSafeInteger(max) || max < 0) return { error: 'invalid_argument' };
      if (!isUploadablePath(relPath)) return { error: 'unsupported_path' };

      const details = await this._request(id, () => this.transport.json('GET',
        this._url(id, `file?path=${encodeURIComponent(relPath)}`)), 200, checkDetails, 'file_not_found');
      const target = pickTarget(details, vid);
      if (!target) return { error: 'version_not_found' };
      if (target.size > max) return { error: 'too_large' };

      let dir = null;
      try {
        dir = await this.fs.promises.mkdtemp(path.join(this.tmpdir, 'cb-preview-'));
        const file = path.join(dir, 'preview');
        await this._download(id, relPath, target, file, 'file_not_found');
        const data = await this.fs.promises.readFile(file);
        return { buffer: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
      } finally {
        if (dir !== null) await this.fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (err) {
      if (err instanceof EngineError) return { error: err.code };
      return { error: 'download_failed' };
    }
  }

  // Runs fn after the folder's earlier work. A rejection does not break the queue.
  _withFolder(id, fn) {
    const key = String(id);
    const prev = this._tails.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(() => {}, () => {});
    this._tails.set(key, tail);
    tail.then(() => {
      if (this._tails.get(key) === tail) this._tails.delete(key);
    });
    return run;
  }

  // Returns the folder link, or null. Link checks compare against this value.
  _link(id) {
    const config = this.getConfig();
    const folder = config && config.folders ? config.folders[String(id)] : undefined;
    const root = folder && typeof folder.localPath === 'string' ? folder.localPath : '';
    const serverUrl = config && typeof config.serverUrl === 'string' ? config.serverUrl : '';
    if (root === '' || serverUrl === '') return null;
    return { serverUrl, root };
  }

  _linkOrThrow(id) {
    const link = this._link(id);
    if (!link) throw new EngineError('not_linked');
    return link;
  }

  _checkLink(id, link) {
    const now = this._link(id);
    if (!now || now.serverUrl !== link.serverUrl || now.root !== link.root) {
      throw new EngineError('not_linked');
    }
  }

  _url(id, rest) {
    return `/backup/api/folders/${id}/${rest}`;
  }

  _indexPath(id) {
    return path.join(this.indexDir, `${id}.json`);
  }

  _indexFor(id, link) {
    const index = loadIndex(this._indexPath(id));
    if (index.serverUrl === link.serverUrl && index.root === link.root) return index;
    const fresh = emptyIndex();
    fresh.serverUrl = link.serverUrl;
    fresh.root = link.root;
    return fresh;
  }

  _save(id, index) {
    try {
      saveIndex(this._indexPath(id), index);
    } catch (err) {
      // A failed save never fails the operation.
    }
  }

  // Runs one request. Temporary answers (408, busy 503) are tried again, up to MAX_ATTEMPTS.
  async _call(send) {
    for (let attempt = 1; ; attempt++) {
      const res = await send();
      if (!isTemporary(res) || attempt >= MAX_ATTEMPTS) return res;
      await this.sleep(Math.min(res.retryAfterMs ?? DEFAULT_RETRY_MS, MAX_RETRY_MS));
    }
  }

  // Returns the expected body, or throws an EngineError. A folder route 404 runs the probe.
  // The caller's send checks the link before each attempt. The link is passed on for the probe.
  async _request(id, send, expectStatus, check, notFound = 'server_unavailable', link = null) {
    let res;
    try {
      res = await this._call(send);
    } catch (err) {
      throw this._fromTransport(err);
    }
    if (res.status === expectStatus && check(res.body)) return res.body;
    if (res.status >= 200 && res.status < 300) throw new EngineError('server_unavailable', { status: res.status });
    throw await this._httpFailure(res, id, notFound, link);
  }

  // A null link means the call is not guarded. Only read-only preview calls pass null.
  _guard(id, link) {
    if (link) this._checkLink(id, link);
  }

  _fromTransport(err) {
    if (!(err instanceof TransportError)) throw err;
    if (err.code === 'signed_out') return new EngineError('signed_out');
    if (err.code === 'no_server') return new EngineError('not_linked');
    return new EngineError('server_unavailable');
  }

  _temporary(res) {
    return new EngineError('server_unavailable', { retryAfterMs: res.retryAfterMs ?? DEFAULT_RETRY_MS });
  }

  // Maps a failed response to an EngineError. id null means no folder route, so no probe.
  async _httpFailure(res, id, notFound = 'server_unavailable', link = null) {
    if (res.status === 401) return new EngineError('signed_out');
    if (isAuthDown(res)) return new EngineError('auth_unavailable');
    if (res.status === 410 && bodyError(res.body, 'folder_in_bin')) return new EngineError('folder_in_bin');
    if (res.status === 404 && id !== null) {
      const probe = await this._probe(id, link);
      return probe || new EngineError(notFound);
    }
    if (isTemporary(res)) return this._temporary(res);
    return new EngineError('server_unavailable', { status: res.status });
  }

  // Returns null when the folder exists, else the EngineError that says why not.
  async _probe(id, link = null) {
    let res;
    try {
      res = await this._call(() => {
        this._guard(id, link);
        return this.transport.json('GET', this._url(id, 'files?limit=1'));
      });
    } catch (err) {
      return this._fromTransport(err);
    }
    if (res.status === 200) return null;
    if (res.status === 404 && bodyError(res.body, 'not found')) return new EngineError('folder_deleted');
    return this._httpFailure(res, null);
  }

  async _confineOrThrow(root, relPath) {
    let c;
    try {
      c = await confineReal(root, relPath, { platform: this.platform, fs: this.fs });
    } catch (err) {
      throw new EngineError('read_failed', { cause: err });
    }
    if (c.error) throw new EngineError(c.error);
    return c.absPath;
  }

  // Returns the stat of a local path, or null when nothing is there.
  async _statLocal(abs) {
    try {
      return await statEntry(abs, { fs: this.fs });
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      if (err.code === 'ENOTDIR') throw new EngineError('local_not_file', { cause: err });
      throw new EngineError('read_failed', { cause: err });
    }
  }

  async _hashLocal(abs) {
    try {
      return await this.hashFile(abs, { fs: this.fs });
    } catch (err) {
      throw hashError(err);
    }
  }

  // Checks the local path again before a rename. Returns its stat, or null when it is gone.
  async _recheckLocal(root, relPath, before) {
    const abs = await this._confineOrThrow(root, relPath);
    const st = await this._statLocal(abs);
    if (st === null) return null;
    if (st.kind !== 'file') throw new EngineError('local_not_file');
    if (before === null) throw new EngineError('local_changed');
    let now;
    try {
      now = await this.hashFile(abs, { fs: this.fs });
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      if (err.code === 'changed_during_read') throw new EngineError('local_changed', { cause: err });
      throw hashError(err);
    }
    if (now.sha256 !== before.sha256) throw new EngineError('local_changed');
    return st;
  }

  async _download(id, relPath, target, dest, notFound, link = null) {
    const url = this._url(id, `file/content?path=${encodeURIComponent(relPath)}&version_id=${target.id}`);
    let res;
    try {
      res = await this._call(() => {
        this._guard(id, link);
        return this.transport.download(url, dest, { maxBytes: target.size });
      });
    } catch (err) {
      if (!(err instanceof TransportError)) throw err;
      if (err.code === 'signed_out' || err.code === 'no_server') throw this._fromTransport(err);
      throw new EngineError('download_failed', { cause: err });
    }
    if (res.status === 200) {
      if (res.sha256 !== target.sha256) throw new EngineError('download_failed');
      return;
    }
    if (isTemporary(res)) throw this._temporary(res);
    if (res.status === 401 || res.status === 404 || res.status === 410 || isAuthDown(res)) {
      throw await this._httpFailure(res, id, notFound, link);
    }
    throw new EngineError('download_failed', { status: res.status });
  }

  async _listAllFiles(id) {
    const all = [];
    let after = '';
    for (;;) {
      const body = await this._request(id, () => this.transport.json('GET',
        this._url(id, `files?after=${encodeURIComponent(after)}&limit=1000`)), 200,
      (b) => Boolean(b && Array.isArray(b.files) && typeof b.next_after === 'string'));
      all.push(...body.files);
      const next = body.next_after;
      if (next === '') return all;
      // The server sorts by UTF-8 bytes, so the cursor must move up in byte order. This also stops a loop.
      if (Buffer.compare(Buffer.from(next, 'utf8'), Buffer.from(after, 'utf8')) <= 0) {
        throw new EngineError('server_unavailable');
      }
      after = next;
    }
  }

  async _backupFolderUnlocked(id) {
    const link = this._link(id);
    if (!link) return { ...newSummary(), state: 'not_linked' };
    const run = {
      id, link, summary: newSummary(), index: null, hashed: [], total: 0, complete: false,
      state: null, saveDue: false, uploads: [], uploadDone: 0, scanId: null, stop: null,
      failStreak: 0, inBin: new Set(), retryAfterMs: undefined,
    };
    try {
      await this._runFolder(run);
    } catch (err) {
      if (!isRunState(err)) throw err;
      setState(run, err);
    } finally {
      // Saved on every exit after the hashing step.
      if (run.saveDue) this._saveFolderIndex(run);
    }
    const summary = run.summary;
    summary.state = run.state;
    summary.complete = run.state === 'done' && run.complete;
    summary.inBinReadded = run.inBin.size;
    if (run.retryAfterMs !== undefined) summary.retryAfterMs = run.retryAfterMs;
    if (run.state === 'done') this.emit({ folderId: id, phase: 'done', done: run.total, total: run.total });
    return summary;
  }

  async _runFolder(run) {
    const { id, link, summary } = run;
    this.emit({ folderId: id, phase: 'scanning', done: 0, total: 0 });
    const scan = await this.scanFolder(link.root, { fs: this.fs });
    summary.errors = scan.errors.slice();
    summary.skipped = scan.skipped.slice();
    if (!scan.rootOk) {
      this.emit({ folderId: id, phase: 'unavailable', done: 0, total: 0 });
      run.state = 'unavailable';
      return;
    }
    run.complete = scan.complete;
    run.total = scan.entries.length;
    run.index = this._indexFor(id, link);
    run.saveDue = true;
    await this._hashEntries(run, scan.entries);
    await this._sendFolder(run);
  }

  async _hashEntries(run, entries) {
    const { id, link, summary, index } = run;
    let done = 0;
    for (const e of entries) {
      done++;
      this.emit({ folderId: id, phase: 'hashing', done, total: entries.length });
      const c = confine(link.root, e.path, { platform: this.platform });
      if (c.error) {
        summary.errors.push({ path: e.path, code: c.error });
        run.complete = false;
        continue;
      }
      const old = index.entries[e.path];
      if (sameStat(old, e)) {
        run.hashed.push({ path: e.path, size: e.size, mtimeMs: e.mtimeMs, ino: e.ino, sha256: old.sha256 });
        continue;
      }
      try {
        const h = await this.hashFile(c.absPath, { fs: this.fs });
        run.hashed.push({ path: e.path, size: h.size, mtimeMs: h.mtimeMs, ino: h.ino, sha256: h.sha256 });
      } catch (err) {
        summary.errors.push({ path: e.path, code: codeOf(err) });
        run.complete = false;
      }
    }
  }

  // Steps 4 to 8: the folder list, the scan, the entries, the uploads and the finish.
  async _sendFolder(run) {
    const { id, summary } = run;
    this._checkLink(id, run.link);
    const list = await this._request(null, () => {
      this._guard(id, run.link);
      return this.transport.json('GET', '/backup/api/folders');
    }, 200, (b) => Boolean(b && Array.isArray(b.folders)), 'server_unavailable', run.link);
    const folder = list.folders.find((f) => f && f.id === id);
    if (!folder) {
      const probe = await this._probe(id, run.link);
      throw probe || new EngineError('server_unavailable');
    }
    if (run.hashed.length === 0 && run.complete && (folder.file_count || 0) - (folder.missing_count || 0) > 0) {
      run.complete = false;
      summary.warning = 'folder_empty';
    }

    this._checkLink(id, run.link);
    const scanBody = await this._request(id, () => {
      this._guard(id, run.link);
      return this.transport.json('POST', this._url(id, 'scans'));
    }, 201, (b) => Boolean(b && isSafeId(b.scan_id)), 'server_unavailable', run.link);
    run.scanId = scanBody.scan_id;

    await this._sendBatches(run);
    if (run.uploads.length > 0) await this._uploadAll(run);
    if (run.stop) {
      setState(run, run.stop);
      return;
    }

    try {
      this._checkLink(id, run.link);
      const fin = await this._request(id, () => {
        this._guard(id, run.link);
        return this.transport.json('POST', this._url(id, `scans/${run.scanId}/finish`), { complete: run.complete });
      }, 200, (b) => Boolean(b && Number.isSafeInteger(b.missing) && b.missing >= 0), 'server_unavailable', run.link);
      summary.missing = fin.missing;
      run.state = 'done';
    } catch (err) {
      if (!isRunState(err)) throw err;
      setState(run, err);
      run.complete = false;
    }
  }

  async _sendBatches(run) {
    const { id, summary, index } = run;
    for (let start = 0; start < run.hashed.length; start += BATCH_SIZE) {
      const batch = run.hashed.slice(start, start + BATCH_SIZE);
      const entries = batch.map((h) => entryBody(index, h));
      const byPath = new Map(batch.map((h) => [h.path, h]));
      const url = this._url(id, `scans/${run.scanId}/entries`);
      this._checkLink(id, run.link);
      const body = await this._request(id, () => {
        this._guard(id, run.link);
        return this.transport.json('POST', url, { entries });
      }, 200, (b) => validResults(b, byPath), 'server_unavailable', run.link);
      for (const r of body.results) {
        const h = byPath.get(r.path);
        if (r.status === 'upload') {
          run.uploads.push({ h, inBin: r.in_bin });
          continue;
        }
        if (r.status === 'linked') {
          summary.linked++;
          if (r.in_bin) run.inBin.add(h.path);
        } else {
          summary.unchanged++;
        }
        delete index.pendingRestore[h.path];
      }
    }
  }

  async _uploadAll(run) {
    const { id } = run;
    this.emit({ folderId: id, phase: 'uploading', done: 0, total: run.uploads.length });
    let next = 0;
    const worker = async () => {
      while (!run.stop && next < run.uploads.length) {
        const item = run.uploads[next++];
        try {
          await this._uploadOne(run, item);
        } catch (err) {
          if (!isRunState(err)) throw err;
          this._stop(run, err);
        }
        run.uploadDone++;
        this.emit({ folderId: id, phase: 'uploading', done: run.uploadDone, total: run.uploads.length });
      }
    };
    const count = Math.min(UPLOAD_CONCURRENCY, run.uploads.length);
    await Promise.all(Array.from({ length: count }, worker));
  }

  // Confines and stats the local file for one upload attempt. Returns {abs}, or {error} for a file error.
  async _uploadLocal(link, h) {
    let abs;
    try {
      const c = await confineReal(link.root, h.path, { platform: this.platform, fs: this.fs });
      if (c.error) return { error: c.error };
      abs = c.absPath;
    } catch (err) {
      return { error: codeOf(err) };
    }

    let st;
    try {
      st = await statEntry(abs, { fs: this.fs });
    } catch (err) {
      return { error: codeOf(err) };
    }
    if (st.kind !== 'file' || st.size !== h.size || st.mtimeMs !== h.mtimeMs || st.ino !== h.ino) {
      return { error: 'changed_during_upload' };
    }
    return { abs };
  }

  // One upload. A file error is recorded and the run goes on. A run-level result is thrown.
  async _uploadOne(run, item) {
    const { id, link, index } = run;
    const h = item.h;
    this._checkLink(id, link);

    const url = this._url(id, `file/content?path=${encodeURIComponent(h.path)}&scan_id=${run.scanId}`);
    let res;
    try {
      res = await this._call(async () => {
        // A local error is returned, not thrown, so the retry layer does not count it as a transport error.
        const local = await this._uploadLocal(link, h);
        // A stop wins over a local error, so a stopped run adds no file error. No await sits after this check.
        if (run.stop) return { stopped: true };
        if (local.error) return { local };
        this._checkLink(id, link);
        return this.transport.upload(url, local.abs, uploadHeaders(index, h.path, h));
      });
    } catch (err) {
      this._uploadTransportFailure(run, h.path, err);
      return;
    }
    if (res.stopped) return;
    if (res.local) {
      this._fileError(run, h.path, res.local.error);
      return;
    }

    if (res.status >= 200 && res.status < 300) {
      // A wrong success answer may come from another service, so the run stops.
      if (res.status !== 200 || !isUploadShape(res.body)) {
        throw new EngineError('server_unavailable', { status: res.status });
      }
      run.failStreak = 0;
      if (res.body.created) run.summary.uploaded++;
      else run.summary.unchanged++;
      delete index.pendingRestore[h.path];
      if (item.inBin || res.body.in_bin) run.inBin.add(h.path);
      return;
    }
    if (res.status === 400 && bodyError(res.body, 'checksum or size mismatch')) {
      this._fileError(run, h.path, 'changed_during_upload');
      return;
    }
    if (res.status === 404) {
      const probe = await this._probe(id, link);
      if (probe) throw probe;
      this._fileError(run, h.path, 'upload_404');
      return;
    }
    if (res.status === 401 || res.status === 410 || isAuthDown(res)) {
      throw await this._httpFailure(res, id, 'server_unavailable', link);
    }
    if (isTemporary(res)) {
      if (res.status === 408) {
        // The file is missing from the server, so the scan is no longer complete.
        run.complete = false;
        this._fileError(run, h.path, 'upload_408');
        return;
      }
      throw this._temporary(res);
    }
    this._fileError(run, h.path, `upload_${res.status}`);
    if (res.status === 502 || res.status === 503 || res.status === 504) this._breaker(run);
  }

  _uploadTransportFailure(run, relPath, err) {
    if (!(err instanceof TransportError)) throw err;
    if (err.code === 'signed_out' || err.code === 'no_server') throw this._fromTransport(err);
    if (err.code === 'local_read') {
      this._fileError(run, relPath, err.fsCode || 'read_failed');
      return;
    }
    if (err.code === 'network' || err.code === 'timeout') {
      this._fileError(run, relPath, `upload_${err.code}`);
      this._breaker(run);
      return;
    }
    this._fileError(run, relPath, 'server_unavailable');
  }

  _fileError(run, relPath, code) {
    run.summary.errors.push({ path: relPath, code });
  }

  // Counts consecutive failures. A success resets the count.
  _breaker(run) {
    run.failStreak++;
    if (run.failStreak >= MAX_CONSECUTIVE_UPLOAD_FAILURES) {
      this._stop(run, new EngineError('server_unavailable'));
    }
  }

  // The first run-level result wins.
  _stop(run, err) {
    if (!run.stop) run.stop = err;
  }

  _saveFolderIndex(run) {
    const { index } = run;
    for (const h of run.hashed) {
      index.entries[h.path] = { size: h.size, mtimeMs: h.mtimeMs, ino: h.ino, sha256: h.sha256 };
    }
    // Only a complete, finished scan may drop entries. Otherwise a missing file may just be unscanned.
    if (run.state === 'done' && run.complete) {
      const present = new Set(run.hashed.map((h) => h.path));
      for (const key of Object.keys(index.entries)) {
        if (!present.has(key)) delete index.entries[key];
      }
    }
    this._save(run.id, index);
  }

  // Re-checks the local file before each upload attempt. Throws an EngineError if it no longer matches the hash.
  async _backupLocal(link, relPath, h) {
    const abs = await this._confineOrThrow(link.root, relPath);
    let st;
    try {
      st = await statEntry(abs, { fs: this.fs });
    } catch (err) {
      if (err.code === 'ENOENT') throw new EngineError('local_missing', { cause: err });
      throw new EngineError('read_failed', { cause: err });
    }
    if (st.kind !== 'file') throw new EngineError('local_not_file');
    if (st.size !== h.size || st.mtimeMs !== h.mtimeMs || st.ino !== h.ino) {
      throw new EngineError('changed_during_read');
    }
    return abs;
  }

  async _backupFileUnlocked(id, relPath, link) {
    if (!isUploadablePath(relPath)) throw new EngineError('unsupported_path');
    const h = await this._hashLocal(await this._confineOrThrow(link.root, relPath));
    const index = this._indexFor(id, link);
    const headers = uploadHeaders(index, relPath, h);
    this._checkLink(id, link);

    const url = this._url(id, `file/content?path=${encodeURIComponent(relPath)}`);
    let res;
    try {
      res = await this._call(async () => {
        // A local error is returned, not thrown, so the retry layer does not count it as a transport error.
        let abs;
        try {
          abs = await this._backupLocal(link, relPath, h);
        } catch (err) {
          return { local: err };
        }
        this._checkLink(id, link);
        return this.transport.upload(url, abs, headers);
      });
    } catch (err) {
      if (!(err instanceof TransportError)) throw err;
      if (err.code === 'local_read') throw new EngineError('read_failed', { cause: err });
      throw this._fromTransport(err);
    }
    if (res.local) throw res.local;

    if (res.status >= 200 && res.status < 300) {
      if (res.status !== 200 || !isUploadShape(res.body)) {
        throw new EngineError('server_unavailable', { status: res.status });
      }
      index.entries[relPath] = { size: h.size, mtimeMs: h.mtimeMs, ino: h.ino, sha256: h.sha256 };
      delete index.pendingRestore[relPath];
      this._save(id, index);
      return {
        status: res.body.created ? 'uploaded' : 'unchanged',
        version: res.body.version,
        sha256: h.sha256,
        inBin: res.body.in_bin,
      };
    }
    if (res.status === 404) {
      const probe = await this._probe(id, link);
      if (probe) throw probe;
      throw new EngineError('upload_failed', { status: 404 });
    }
    if (res.status === 401 || res.status === 410 || isAuthDown(res)) {
      throw await this._httpFailure(res, id, 'server_unavailable', link);
    }
    if (isTemporary(res)) throw this._temporary(res);
    throw new EngineError('upload_failed', { status: res.status });
  }

  async _moveUnlocked(id, relPath) {
    const link = this._linkOrThrow(id);
    const done = await this._backupFileUnlocked(id, relPath, link);
    const abs = await this._confineOrThrow(link.root, relPath);
    const h = await this._hashLocal(abs);
    if (h.sha256 !== done.sha256) throw new EngineError('local_changed');
    this._checkLink(id, link);
    try {
      await this.fs.promises.unlink(abs);
    } catch (err) {
      if (err.code === 'ENOENT') return { status: 'moved' };
      throw new EngineError('file_in_use', { cause: err });
    }
    return { status: 'moved' };
  }

  async _restoreUnlocked(id, relPath, versionId) {
    const link = this._linkOrThrow(id);
    if (!isUploadablePath(relPath)) throw new EngineError('invalid_local_name');
    const abs = await this._confineOrThrow(link.root, relPath);

    const details = await this._request(id, () => {
      this._guard(id, link);
      return this.transport.json('GET', this._url(id, `file?path=${encodeURIComponent(relPath)}`));
    }, 200, checkDetails, 'file_not_found', link);
    this._checkLink(id, link);
    const target = pickTarget(details, versionId);
    if (!target) throw new EngineError('version_not_found');

    let before = null;
    let preserved = false;
    const local = await this._statLocal(abs);
    if (local) {
      if (local.kind !== 'file') throw new EngineError('local_not_file');
      before = await this._hashLocal(abs);
      if (before.sha256 === target.sha256) return { status: 'already', preserved: false };
      // Local content that no version has is uploaded first, so the restore does not lose it.
      const listed = details.versions.some((v) => isVersionShape(v) && v.sha256 === before.sha256);
      if (!listed) {
        try {
          await this._backupFileUnlocked(id, relPath, link);
        } catch (err) {
          throw new EngineError('preserve_failed', { cause: err });
        }
        preserved = true;
      }
    }

    const dir = path.dirname(abs);
    try {
      await this.fs.promises.mkdir(dir, { recursive: true });
    } catch (err) {
      if (err.code === 'ENOTDIR' || err.code === 'EEXIST') throw new EngineError('local_not_file', { cause: err });
      throw new EngineError('download_failed', { cause: err });
    }

    const tmp = path.join(dir,
      `.${cutUtf8(path.basename(abs), 200)}.cbtmp-${crypto.randomBytes(4).toString('hex')}`);
    let renamed = false;
    try {
      await this._download(id, relPath, target, tmp, 'file_not_found', link);
      const now = await this._recheckLocal(link.root, relPath, before);
      if (now) await this.fs.promises.chmod(tmp, now.mode & 0o777).catch(() => {});
      if (target.mtime_ms > 0) {
        await this.fs.promises.utimes(tmp, new Date(), new Date(target.mtime_ms)).catch(() => {});
      }
      this._checkLink(id, link);
      try {
        await this.fs.promises.rename(tmp, abs);
      } catch (err) {
        throw renameError(err);
      }
      renamed = true;

      const index = this._indexFor(id, link);
      try {
        const st = await statEntry(abs, { fs: this.fs });
        index.entries[relPath] = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256: target.sha256 };
      } catch (err) {
        // Without an entry, the next backup hashes the file again.
        delete index.entries[relPath];
      }
      // Saved to disk, so the pending restore survives a restart.
      index.pendingRestore[relPath] = { versionId: target.id, sha256: target.sha256 };
      this._save(id, index);
      return { status: 'restored', preserved };
    } finally {
      if (!renamed) await this.fs.promises.unlink(tmp).catch(() => {});
    }
  }

  async _localStatusUnlocked(id) {
    const link = this._linkOrThrow(id);
    const scan = await this.scanFolder(link.root, { fs: this.fs });
    if (!scan.rootOk) return { rootOk: false, complete: false, statuses: {}, cloudOnly: [] };

    const remote = await this._listAllFiles(id);
    const serverBy = new Map(remote.map((f) => [f.path, f]));
    const index = this._indexFor(id, link);
    // Null prototype, so a file named like an Object property gets its own key.
    const statuses = Object.create(null);
    let complete = scan.complete;
    let indexChanged = false;

    for (const e of scan.entries) {
      const c = confine(link.root, e.path, { platform: this.platform });
      if (c.error) {
        complete = false;
        continue;
      }
      let sha;
      const old = index.entries[e.path];
      if (sameStat(old, e)) {
        sha = old.sha256;
      } else {
        try {
          const h = await this.hashFile(c.absPath, { fs: this.fs });
          sha = h.sha256;
          index.entries[e.path] = { size: h.size, mtimeMs: h.mtimeMs, ino: h.ino, sha256: h.sha256 };
          indexChanged = true;
        } catch (err) {
          complete = false;
          continue;
        }
      }
      const server = serverBy.get(e.path);
      if (!server) statuses[e.path] = 'new';
      else statuses[e.path] = server.current && server.current.sha256 === sha ? 'done' : 'outdated';
    }
    if (indexChanged) this._save(id, index);

    const localPaths = new Set(scan.entries.map((e) => e.path));
    const blocked = new Set([...scan.errors.map((e) => e.path), ...scan.skipped.map((s) => s.path)]);
    // Ignored names never appear in a scan, so they are never "cloud only".
    const cloudOnly = remote.filter((f) => !localPaths.has(f.path)
      && !f.path.split('/').some(isIgnoredName)
      && !isUnder(f.path, blocked));

    return { rootOk: true, complete, statuses, cloudOnly };
  }
}

module.exports = { BackupEngine, BATCH_SIZE, UPLOAD_CONCURRENCY, MAX_ATTEMPTS, DEFAULT_RETRY_MS, MAX_RETRY_MS,
  MAX_CONSECUTIVE_UPLOAD_FAILURES, DEFAULT_PREVIEW_BYTES };
