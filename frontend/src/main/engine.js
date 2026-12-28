'use strict';

const os = require('os');
const path = require('path');
const { EngineError, TransportError } = require('./errors');
const { confine, confineStrict, isUploadablePath, isIgnoredName } = require('./paths');
const { emptyIndex, loadIndex, saveIndex } = require('./index-cache');
const { statEntry } = require('./scanner');
const { compileExclusions } = require('./exclusions');
const { isPlainObject } = require('./file-util');
const {
  BATCH_SIZE, UPLOAD_CONCURRENCY, MAX_ATTEMPTS, DEFAULT_RETRY_MS, MAX_RETRY_MS,
  MAX_CONSECUTIVE_UPLOAD_FAILURES, DEFAULT_PREVIEW_BYTES, SHA256_HEX,
  isSafeId, toId, bodyError, isTemporary, isAuthDown, checkDetails, pickTarget, codeOf, isRunState,
  hashError, isVersionShape, caseInsensitiveRoot,
} = require('./engine-common');
const { decideEntry, indexBase, localIndexEntry, syncedIndexEntry } = require('./sync-state');
const { uploadAll, backupFileUnlocked } = require('./engine-upload');
const { restoreUnlocked, download } = require('./engine-restore');

const RESULT_STATUSES = new Set(['unchanged', 'linked', 'upload', 'created', 'conflict']);

/** @typedef {{state:'done'|'unavailable'|'not_linked'|'folder_deleted'|'folder_in_bin'|'signed_out'|'auth_unavailable'|'server_unavailable',
 *   complete:boolean, uploaded:number, added:number, updated:number, linked:number, unchanged:number, conflicts:number,
 *   serverNewer:number, dirsCreated:number, missing:number,
 *   inBinReadded:number, excluded:number,
 *   errors:{path:string,code:string}[], skipped:{path:string,reason:string}[],
 *   warning?:'folder_empty', retryAfterMs?:number}} BackupSummary */

// The index trusts a match only when size, mtime and a real inode are all equal.
function sameStat(entry, st) {
  return Boolean(entry) && entry.size === st.size && entry.mtimeMs === st.mtimeMs
    && entry.ino !== null && st.ino !== null && entry.ino === st.ino;
}

function setState(run, err) {
  run.state = err.code;
  if (err.retryAfterMs !== undefined) run.retryAfterMs = err.retryAfterMs;
}

function newSummary() {
  return {
    state: 'done', complete: false, uploaded: 0, added: 0, updated: 0, linked: 0, unchanged: 0,
    conflicts: 0, serverNewer: 0, dirsCreated: 0,
    missing: 0, inBinReadded: 0, excluded: 0, errors: [], skipped: [],
  };
}

function baseEntry(h) {
  return { path: h.path, sha256: h.sha256, size: h.size, mtime_ms: h.mtimeMs };
}

// Clears any pending restore that does not match the sha that is sent.
// A directory entry carries only its path and kind.
function dirEntry(h) {
  return { path: h.path, kind: 'dir' };
}

function fileEntry(h, capable, restoreMarker) {
  const entry = baseEntry(h);
  if (restoreMarker !== null && restoreMarker !== undefined) {
    entry.restored_from_version_id = restoreMarker;
  }
  if (capable === true) entry.base_sha256 = typeof h.baseSha === 'string' ? h.baseSha : '';
  return entry;
}

function entryBody(index, h, capable) {
  let restoreMarker = null;
  const pending = index.pendingRestore[h.path];
  if (pending) {
    if (pending.sha256 === h.sha256) restoreMarker = pending.versionId;
    else delete index.pendingRestore[h.path];
  }
  return fileEntry(h, capable, restoreMarker);
}

// The server must answer each path of this batch exactly once. Checked before any part is used.
function validResults(body, byPath) {
  if (!body || !Array.isArray(body.results) || body.results.length !== byPath.size) return false;
  const seen = new Set();
  for (const r of body.results) {
    if (!r || typeof r !== 'object' || !byPath.has(r.path) || seen.has(r.path)) return false;
    if (!RESULT_STATUSES.has(r.status) || typeof r.in_bin !== 'boolean') return false;
    if (r.status === 'conflict' && !isVersionShape(r.current)) return false;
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

// A server file item must have a path and a current version with a valid sha256.
function isFileItem(f) {
  return isPlainObject(f) && typeof f.path === 'string' && isPlainObject(f.current)
    && SHA256_HEX.test(f.current.sha256);
}

// A server dir item must have a path and a missing_since value (null while it is live).
function isDirItem(d) {
  return isPlainObject(d) && typeof d.path === 'string'
    && (d.missing_since === null || typeof d.missing_since === 'number');
}

// Most files a cheap change scan hashes before it gives up.
const CHEAP_HASH_CAP = 200;

const defaultSleep = (ms, signal) => new Promise((resolve) => {
  const done = () => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  if (signal) signal.addEventListener('abort', done, { once: true });
});

class BackupEngine {
  /** deps: { transport, getConfig, indexDir, scanFolder, hashFile, emit,
   *          fs = require('fs'), tmpdir = os.tmpdir() (a string), sleep = (ms) => Promise<void>,
   *          platform = process.platform } */
  constructor(deps) {
    const {
      transport, getConfig, indexDir, scanFolder, hashFile, emit,
      fs = require('fs'), tmpdir = os.tmpdir(),
      sleep = defaultSleep,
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
    // Running uploads and downloads. Scans and previews are not counted.
    this._uploads = 0;
    this._downloads = 0;
    // The last promise of each folder queue. It never rejects, so one failure does not stop the queue.
    this._tails = new Map();
    // Queued or running backupFolder calls, by folder key.
    this._runs = new Map();
    // The run object of each folder backup that is executing right now.
    this._activeRuns = new Map();
    // Incremented by a cancel. A run queued before the cancel starts stopped.
    this._cancelGen = 0;
    // Compiled exclusion rules are reused inside one folder operation only.
    this._ruleTurns = new Set();
    this._ruleCache = new Map();
    // Probed case mode of each folder root, as promises.
    this._caseCache = new Map();
  }

  /** @returns {Promise<BackupSummary>} */
  backupFolder(folderId) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    const key = String(id);
    if (this._runs.has(key)) return this._runs.get(key);
    const gen = this._cancelGen;
    const run = this._transfer('_uploads', this._withFolder(id, () => this._backupFolderUnlocked(id, gen)));
    this._runs.set(key, run);
    const clear = () => {
      if (this._runs.get(key) === run) this._runs.delete(key);
    };
    run.then(clear, clear);
    return run;
  }

  _transfer(counter, promise) {
    this[counter] += 1;
    const done = () => { this[counter] -= 1; };
    promise.then(done, done);
    return promise;
  }

  /** @returns {{backup:boolean, download:boolean}} The kinds of transfer that run now. */
  transferKinds() {
    return { backup: this._uploads > 0, download: this._downloads > 0 };
  }

  /**
   * Stops every folder backup before its next upload. A request already sent may
   * still finish; the run then ends as signed_out instead of done.
   */
  cancelAll() {
    this._cancelGen += 1;
    for (const run of this._activeRuns.values()) {
      if (!run.stop) run.stop = new EngineError('signed_out');
    }
  }

  /** @returns {Promise<{status:'uploaded'|'unchanged', version:number, sha256:string, inBin:boolean}>} */
  backupFile(folderId, relPath) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._transfer('_uploads', this._withFolder(id, () => {
      checkPublicPath(relPath);
      const link = this._linkOrThrow(id);
      return this._backupFileUnlocked(id, relPath, link);
    }));
  }

  /** @returns {Promise<{status:'moved'}>} */
  moveToCloudOnly(folderId, relPath) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._transfer('_uploads', this._withFolder(id, () => {
      checkPublicPath(relPath);
      return this._moveUnlocked(id, relPath);
    }));
  }

  /** @returns {Promise<{status:'restored'|'already', preserved:boolean, uploaded:boolean}>} */
  restore({ folderId, path: relPath, versionId, signal }) {
    const id = toId(folderId);
    const hasVersion = versionId !== null && versionId !== undefined;
    const vid = hasVersion ? toId(versionId) : null;
    if (id === null || (hasVersion && vid === null)) return Promise.reject(new EngineError('invalid_argument'));
    return this._transfer('_downloads',
      this._withFolder(id, () => restoreUnlocked(this, id, relPath, vid, { signal })));
  }

  /**
   * Writes the current version of a file that is not on this PC. Never changes a file.
   * Each file takes its own turn in the folder queue, so other work runs between two files.
   * @returns {Promise<{status:'restored'|'exists'|'name_clash'}>}
   */
  downloadMissing(folderId, relPath, link, { signal, exclusions } = {}) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._transfer('_downloads', this._withFolder(id, async () => {
      const { status } = await restoreUnlocked(this, id, relPath, null, {
        onlyMissing: true, expectLink: link, signal, exclusions,
      });
      return { status };
    }));
  }

  /**
   * Writes the server's current version over a local file only when the local
   * content is in live server history and still equals its index base when known
   * (candidate was server_newer). Never uploads.
   * @returns {Promise<{status:'restored'|'already'}>}
   */
  downloadServerNewer(folderId, relPath, link, { signal, exclusions } = {}) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._transfer('_downloads', this._withFolder(id, async () => {
      const { status } = await restoreUnlocked(this, id, relPath, null, {
        replaceNewer: true, expectLink: link, signal, exclusions,
      });
      return { status };
    }));
  }

  /** True while the folder queue has work (a run, a file action or a scan). */
  isBusy(folderId) {
    const id = toId(folderId);
    return id !== null && this._tails.has(String(id));
  }

  /** @returns {Promise<{rootOk:boolean, complete:boolean, statuses:Object<string,'done'|'outdated'|'new'|'server_newer'|'conflict'>, cloudOnly:object[], replaceable:{path:string, size:number, sha256:string}[], skippedPaths:string[]}>} */
  localStatus(folderId, { exclusions = null } = {}) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._withFolder(id, () => this._localStatusUnlocked(id, { exclusions }));
  }

  /** The folder's compiled exclusion rules. Runs in the folder queue. */
  getExclusions(folderId) {
    const id = toId(folderId);
    if (id === null) return Promise.reject(new EngineError('invalid_argument'));
    return this._withFolder(id, () => this._getExclusionsUnlocked(id));
  }

  /** The rules for a turn that already owns the folder queue. */
  async _getExclusionsUnlocked(id) {
    const key = String(id);
    const cached = this._ruleTurns.has(key) ? this._ruleCache.get(key) : undefined;
    if (cached) return cached;
    const link = this._linkOrThrow(id);
    const body = await this._request(id, () => {
      this._guard(id, link);
      return this.transport.json('GET', this._url(id, 'exclusions'));
    }, 200, (b) => Boolean(b && Array.isArray(b.patterns) && b.patterns.every((p) => typeof p === 'string')),
    'server_unavailable', link);
    const compiled = compileExclusions(body.patterns, { caseInsensitive: await this.caseInsensitiveFor(link.root) });
    // Nested work in one operation (a restore's uploads) uses the same rules without a new fetch.
    if (this._ruleTurns.has(key)) this._ruleCache.set(key, compiled);
    return compiled;
  }

  /** True when the folder's volume folds case. Probed once per root and cached. */
  caseInsensitiveFor(root) {
    if (this.platform === 'win32') return Promise.resolve(true);
    const key = String(root);
    if (!this._caseCache.has(key)) {
      // Only a definitive answer is kept: after an error the next turn probes again,
      // so a volume that mounts later is still seen.
      const probe = caseInsensitiveRoot(root, { fs: this.fs }).catch(() => {
        this._caseCache.delete(key);
        return false;
      });
      this._caseCache.set(key, probe);
    }
    return this._caseCache.get(key);
  }

  /** The X-Exclusion-Case value for a folder's downloads, from its volume. */
  async exclusionCase(folderId) {
    const link = this._link(toId(folderId));
    if (!link) return 'sensitive';
    return (await this.caseInsensitiveFor(link.root)) ? 'insensitive' : 'sensitive';
  }

  /** @returns {Promise<{count:number, paths:string[], truncated:boolean}>} */
  async previewExclusions(folderId) {
    const id = toId(folderId);
    if (id === null) throw new EngineError('invalid_argument');
    return this._withFolder(id, async () => {
      const link = this._linkOrThrow(id);
      const exclusions = await this._getExclusionsUnlocked(id);
      const scan = await this.scanFolder(link.root, { fs: this.fs, exclusions, collectExcluded: true });
      if (!scan.rootOk) throw new EngineError('unavailable');
      return {
        count: scan.excludedCount,
        paths: scan.excludedPaths,
        truncated: scan.excludedCount > scan.excludedPaths.length,
      };
    });
  }

  /**
   * Cheap scan for the folder card. A file is hashed only when decideEntry says
   * 'unknown' (for example, its stat changed and the size did not decide), and the
   * scan stops as incomplete after CHEAP_HASH_CAP hashes. No directory list or
   * cloud-only list is built. changed counts outdated + new; conflicts and
   * serverNewer are counted separately.
   * @returns {Promise<{ok:boolean, changed:number, outdated:number, fresh:number,
   *   conflicts:number, serverNewer:number, code?:string}>}
   */
  async countChanges(folderId) {
    const none = { changed: 0, outdated: 0, fresh: 0, conflicts: 0, serverNewer: 0 };
    const id = toId(folderId);
    if (id === null) return { ok: false, ...none, code: 'invalid_argument' };
    try {
      const r = await this._withFolder(id, () => this._localStatusUnlocked(id, { cheap: true }));
      if (!r.rootOk || !r.complete) return { ok: false, ...none };
      let outdated = 0;
      let fresh = 0;
      let added = 0;
      let conflicts = 0;
      let serverNewer = 0;
      for (const s of Object.values(r.statuses)) {
        if (s === 'done') fresh += 1;
        else if (s === 'outdated') outdated += 1;
        else if (s === 'new') added += 1;
        else if (s === 'conflict') conflicts += 1;
        else if (s === 'server_newer') serverNewer += 1;
      }
      return { ok: true, changed: outdated + added, outdated, fresh, conflicts, serverNewer };
    } catch (err) {
      return { ok: false, ...none, code: codeOf(err) };
    }
  }

  // The checks before a preview download. -> {id, target} | {error, size?}
  async _previewTarget({ folderId, path: relPath, versionId, maxBytes }, defaultMax) {
    const id = toId(folderId);
    const hasVersion = versionId !== null && versionId !== undefined;
    const vid = hasVersion ? toId(versionId) : null;
    if (id === null || (hasVersion && vid === null)) return { error: 'invalid_argument' };
    const max = maxBytes === null || maxBytes === undefined ? defaultMax : maxBytes;
    if (!Number.isSafeInteger(max) || max < 0) return { error: 'invalid_argument' };
    if (!isUploadablePath(relPath)) return { error: 'unsupported_path' };

    const details = await this._request(id, () => this.transport.json('GET',
      this._url(id, `file?path=${encodeURIComponent(relPath)}`)), 200, checkDetails, 'file_not_found');
    const target = pickTarget(details, vid);
    if (!target) return { error: 'version_not_found' };
    if (target.size > max) return { error: 'too_large', size: target.size };
    return { id, target };
  }

  /** Does not lock. Never throws: every outcome is a result. @returns {Promise<{buffer:ArrayBuffer}|{error:string}>} */
  async readServerPreview({ folderId, path: relPath, versionId, maxBytes }) {
    try {
      const t = await this._previewTarget({ folderId, path: relPath, versionId, maxBytes }, DEFAULT_PREVIEW_BYTES);
      if (t.error) return { error: t.error };

      let dir = null;
      try {
        dir = await this.fs.promises.mkdtemp(path.join(this.tmpdir, 'cb-preview-'));
        const file = path.join(dir, 'preview');
        await download(this, t.id, relPath, t.target, file, 'file_not_found');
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

  /** Streams one version to dest and checks its checksum. Never throws. @returns {Promise<{size:number}|{error:string, size?:number}>} */
  async saveServerPreview({ folderId, path: relPath, versionId, maxBytes, dest }) {
    try {
      const t = await this._previewTarget({ folderId, path: relPath, versionId, maxBytes }, DEFAULT_PREVIEW_BYTES);
      if (t.error) return t;
      await download(this, t.id, relPath, t.target, dest, 'file_not_found');
      return { size: t.target.size };
    } catch (err) {
      // A partial or wrong file must not stay.
      await this.fs.promises.rm(dest, { force: true }).catch(() => {});
      if (err instanceof EngineError) return { error: err.code };
      return { error: 'download_failed' };
    }
  }

  // Runs fn after the folder's earlier work. A rejection does not break the queue.
  _withFolder(id, fn) {
    const key = String(id);
    const prev = this._tails.get(key) || Promise.resolve();
    let tail = null;
    // Clear the entry before the caller's await resumes, so isBusy is false at once.
    const run = prev.then(async () => {
      this._ruleTurns.add(key);
      try {
        return await fn();
      } finally {
        this._ruleTurns.delete(key);
        this._ruleCache.delete(key);
        if (this._tails.get(key) === tail) this._tails.delete(key);
      }
    });
    tail = run.then(() => {}, () => {});
    this._tails.set(key, tail);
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

  // The folder's skip list, with any non-string entry dropped.
  _skipSet(id) {
    const config = this.getConfig();
    const folder = config && config.folders ? config.folders[String(id)] : undefined;
    return new Set(Array.isArray(folder && folder.skipped)
      ? folder.skipped.filter((p) => typeof p === 'string') : []);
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
  // With a signal, an abort ends the call at once, also during the wait.
  async _call(send, signal = null) {
    for (let attempt = 1; ; attempt++) {
      if (signal && signal.aborted) throw new EngineError('cancelled');
      const res = await send();
      // The abort can come while send() settles: do not go on with its answer.
      if (signal && signal.aborted) throw new EngineError('cancelled');
      if (!isTemporary(res) || attempt >= MAX_ATTEMPTS) return res;
      const ms = Math.min(res.retryAfterMs ?? DEFAULT_RETRY_MS, MAX_RETRY_MS);
      // The real sleep clears its timer on an abort. An injected sleep is called as before.
      const wait = signal && this.sleep === defaultSleep ? defaultSleep(ms, signal) : this.sleep(ms);
      if (!signal) {
        await wait;
      } else {
        let onAbort;
        const aborted = new Promise((resolve) => {
          onAbort = resolve;
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          await Promise.race([wait, aborted]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      }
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
      c = await confineStrict(root, relPath, { platform: this.platform, fs: this.fs });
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

  // Stats the file again and compares it with the hashed content (null when none was there).
  // A removed file passes, so the caller keeps its own handling. This does not close every race.
  async _checkLocalStat(abs, want) {
    let st;
    try {
      st = await statEntry(abs, { fs: this.fs });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw hashError(err);
    }
    if (want === null) throw new EngineError('local_changed');
    if (st.kind !== 'file' || st.size !== want.size || st.mtimeMs !== want.mtimeMs || st.ino !== want.ino) {
      throw new EngineError('local_changed');
    }
  }

  // Reads every page of a paged list in path order.
  async _listAll(id, segment, key, validate) {
    const all = [];
    let after = '';
    for (;;) {
      const body = await this._request(id, () => this.transport.json('GET',
        this._url(id, `${segment}?after=${encodeURIComponent(after)}&limit=1000`)), 200,
      (b) => Boolean(b && Array.isArray(b[key]) && typeof b.next_after === 'string'
        && b[key].every(validate)));
      all.push(...body[key]);
      const next = body.next_after;
      if (next === '') return all;
      // The server sorts by UTF-8 bytes, so the cursor must move up in byte order. This also stops a loop.
      if (Buffer.compare(Buffer.from(next, 'utf8'), Buffer.from(after, 'utf8')) <= 0) {
        throw new EngineError('server_unavailable');
      }
      after = next;
    }
  }

  _listAllFiles(id) {
    return this._listAll(id, 'files', 'files', isFileItem);
  }

  _listAllDirs(id) {
    return this._listAll(id, 'dirs', 'dirs', isDirItem);
  }

  async _backupFolderUnlocked(id, gen) {
    const link = this._link(id);
    if (!link) return { ...newSummary(), state: 'not_linked' };
    const run = {
      id, link, summary: newSummary(), index: null, hashed: [], total: 0, complete: false,
      state: null, saveDue: false, uploads: [], uploadDone: 0, scanId: null, stop: null,
      failStreak: 0, inBin: new Set(), retryAfterMs: undefined,
      skip: this._skipSet(id), held: [], heldPaths: new Set(), synced: new Set(), matcher: null,
    };
    const key = String(id);
    this._activeRuns.set(key, run);
    // A cancel that landed while this run was still queued stops it before its first upload.
    if (gen !== undefined && gen < this._cancelGen) run.stop = new EngineError('signed_out');
    try {
      await this._runFolder(run);
    } catch (err) {
      if (!isRunState(err)) throw err;
      setState(run, err);
    } finally {
      if (this._activeRuns.get(key) === run) this._activeRuns.delete(key);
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
    run.matcher = await this._getExclusionsUnlocked(id);
    const scan = await this.scanFolder(link.root, { fs: this.fs, exclusions: run.matcher });
    // A skipped path's read failure is the run's choice to ignore.
    summary.errors = scan.errors.filter((e) => !run.skip.has(e.path));
    summary.skipped = scan.skipped.slice();
    if (!scan.rootOk) {
      this.emit({ folderId: id, phase: 'unavailable', done: 0, total: 0 });
      run.state = 'unavailable';
      return;
    }
    summary.excluded = scan.excludedCount;
    // A skipped path's scan error is already ignored; only other errors mark the run incomplete.
    // A scanner that reports an incomplete scan without an error stays incomplete too.
    run.complete = scan.complete
      || (scan.errors.length > 0 && scan.errors.every((e) => run.skip.has(e.path)));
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
      if (run.skip.has(e.path)) continue;
      const c = confine(link.root, e.path, { platform: this.platform });
      if (c.error) {
        summary.errors.push({ path: e.path, code: c.error });
        run.complete = false;
        continue;
      }
      // A directory is confined like a file but has no content to hash.
      if (e.kind === 'dir') {
        run.hashed.push(dirEntry(e));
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

    run.capable = folder.conflict_check === true;

    this._checkLink(id, run.link);
    const remote = await this._listAllFiles(id);
    const remoteBy = new Map(remote.map((f) => [f.path, f]));
    const index = run.index;

    const kept = [];
    const moved = [];
    for (const h of run.hashed) {
      if (h.kind === 'dir') { kept.push(h); continue; }
      const f = remoteBy.get(h.path);
      const server = f && f.current
        ? { sha256: f.current.sha256, size: f.current.size, mtime_ms: f.current.mtime_ms } : null;
      const pending = index.pendingRestore[h.path];
      const r = decideEntry({
        entry: index.entries[h.path] || null,
        local: { sha256: h.sha256, size: h.size, mtimeMs: h.mtimeMs, ino: h.ino },
        server,
        forceUpload: Boolean(pending && pending.sha256 === h.sha256),
      });
      if (r.state === 'server_newer' || r.state === 'conflict') {
        if (r.state === 'server_newer') summary.serverNewer++;
        else summary.conflicts++;
        moved.push({ path: h.path, sha256: f.current.sha256, size: f.current.size,
          mtimeMs: f.current.mtime_ms, baseSha: f.current.sha256 });
        continue;
      }
      h.state = r.state;
      h.baseSha = r.expectedServerSha;
      kept.push(h);
    }
    run.hashed = kept;

    // Held entries carry the server's own live row, never a local or index sha.
    // A path without a live row gets no entry: an entry could un-bin or revert it.
    run.held = [];
    run.heldPaths = new Set();
    // A path is sent once per run. A hashed path is never held again.
    const sent = new Set(run.hashed.map((h) => h.path));
    const hold = (h) => {
      if (sent.has(h.path)) return;
      sent.add(h.path);
      run.held.push(h);
      run.heldPaths.add(h.path);
    };
    for (const h of moved) hold(h);
    for (const p of run.skip) {
      if (!summary.skipped.some((s) => s.path === p)) summary.skipped.push({ path: p, reason: 'user' });
    }
    for (const f of remote) {
      if (!f.current || !(run.skip.has(f.path) || run.matcher.match(f.path, false))) continue;
      hold({ path: f.path, sha256: f.current.sha256, size: f.current.size, mtimeMs: f.current.mtime_ms,
        baseSha: f.current.sha256 });
    }
    // An excluded server dir is held too, so that finish keeps it live and not missing.
    if (run.matcher.count > 0) {
      for (const d of await this._listAllDirs(id)) {
        if (!run.matcher.match(d.path, true)) continue;
        hold({ path: d.path, kind: 'dir' });
      }
    }

    if (run.hashed.length === 0 && run.held.length === 0 && run.complete && summary.excluded === 0
      && (folder.file_count || 0) - (folder.missing_count || 0) > 0) {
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
    if (run.uploads.length > 0) await uploadAll(this, run);
    if (run.stop) {
      setState(run, run.stop);
      return;
    }

    try {
      this._checkLink(id, run.link);
      const body = { complete: run.complete };
      // An older server rejects a field that it does not know.
      if ('last_checked_at' in folder) {
        // A file whose name the server cannot hold is not backed up.
        body.clean = run.complete && summary.errors.length === 0
          && !summary.skipped.some((s) => s.reason === 'unsupported_name');
      }
      const fin = await this._request(id, () => {
        this._guard(id, run.link);
        return this.transport.json('POST', this._url(id, `scans/${run.scanId}/finish`), body);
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
    await this._sendBatchList(run, run.hashed);
    // Held rows are re-read after the hashed batches, so a row that changed meanwhile is not sent stale.
    if (run.held.length > 0) {
      await this._refreshHeld(run);
      await this._sendBatchList(run, run.held);
    }
  }

  async _sendBatchList(run, list) {
    const { id, summary, index } = run;
    for (let start = 0; start < list.length; start += BATCH_SIZE) {
      const batch = list.slice(start, start + BATCH_SIZE);
      // A held entry is exactly the server's own row: no restore marker is added.
      // A directory entry carries only its path and kind.
      const entries = batch.map((h) => {
        if (h.kind === 'dir') return dirEntry(h);
        return run.heldPaths.has(h.path)
          ? fileEntry(h, run.capable, null) : entryBody(index, h, run.capable);
      });
      const byPath = new Map(batch.map((h) => [h.path, h]));
      const url = this._url(id, `scans/${run.scanId}/entries`);
      this._checkLink(id, run.link);
      const body = await this._request(id, () => {
        this._guard(id, run.link);
        return this.transport.json('POST', url, { entries });
      }, 200, (b) => validResults(b, byPath), 'server_unavailable', run.link);
      for (const r of body.results) {
        if (run.skip.has(r.path) || run.heldPaths.has(r.path)) continue;
        const h = byPath.get(r.path);
        // A directory is never uploaded: count a newly created one and keep no restore marker.
        if (h.kind === 'dir') {
          if (r.status === 'created') summary.dirsCreated++;
          continue;
        }
        if (r.status === 'conflict') {
          summary.conflicts++;
          continue;
        }
        if (r.status === 'upload') {
          run.uploads.push({ h, inBin: r.in_bin, added: h.state === 'new', base: run.capable ? h.baseSha : null });
          continue;
        }
        if (r.status === 'linked') {
          summary.linked++;
          if (r.in_bin) run.inBin.add(h.path);
          run.synced.add(h.path);
        } else {
          summary.unchanged++;
          run.synced.add(h.path);
        }
        delete index.pendingRestore[h.path];
      }
    }
  }

  // A held row is only safe while it is still the server's row: a stale file row could
  // revert or resurrect a version, and a deleted dir row would be recreated. A dir that
  // is only missing is still held, as before.
  async _refreshHeld(run) {
    const { id } = run;
    const files = new Map();
    if (run.held.some((h) => h.kind !== 'dir')) {
      for (const f of await this._listAllFiles(id)) if (f.current) files.set(f.path, f.current);
    }
    const dirs = run.held.some((h) => h.kind === 'dir')
      ? new Set((await this._listAllDirs(id)).map((d) => d.path)) : null;
    const kept = [];
    for (const h of run.held) {
      if (h.kind === 'dir') {
        if (dirs.has(h.path)) kept.push(h);
        continue;
      }
      const cur = files.get(h.path);
      if (!cur) continue; // binned or deleted: an entry could resurrect it
      kept.push({ path: h.path, sha256: cur.sha256, size: cur.size, mtimeMs: cur.mtime_ms,
        baseSha: cur.sha256 });
    }
    run.held = kept;
  }

  _saveFolderIndex(run) {
    const { index } = run;
    for (const h of run.hashed) {
      // A directory has no sha, so it has no index entry.
      if (h.kind === 'dir') continue;
      if (run.synced.has(h.path)) index.entries[h.path] = syncedIndexEntry(h, h.sha256);
    }
    // Only a complete, finished scan may drop entries. Otherwise a missing file may just be unscanned.
    if (run.state === 'done' && run.complete) {
      const present = new Set(run.hashed.map((h) => h.path));
      // A skipped path with an index entry keeps it: nothing else may drop it.
      for (const p of run.skip) if (index.entries[p]) present.add(p);
      // A path held by the rules is still on the server, so it needs no rehash when the rule is removed.
      for (const p of run.heldPaths) if (index.entries[p]) present.add(p);
      for (const key of Object.keys(index.entries)) {
        if (!present.has(key)) delete index.entries[key];
      }
    }
    this._save(run.id, index);
  }

  // Runs the single-file backup. Implementation in engine-upload.js.
  _backupFileUnlocked(id, relPath, link) {
    return backupFileUnlocked(this, id, relPath, link);
  }

  async _moveUnlocked(id, relPath) {
    const link = this._linkOrThrow(id);
    const done = await this._backupFileUnlocked(id, relPath, link);
    const abs = await this._confineOrThrow(link.root, relPath);
    const h = await this._hashLocal(abs);
    if (h.sha256 !== done.sha256) throw new EngineError('local_changed');
    // Confined again after the hash, before the stat check. It must still be the path that was hashed.
    if ((await this._confineOrThrow(link.root, relPath)) !== abs) throw new EngineError('local_changed');
    await this._checkLocalStat(abs, h);
    this._checkLink(id, link);
    try {
      await this.fs.promises.unlink(abs);
    } catch (err) {
      if (err.code === 'ENOENT') return { status: 'moved' };
      throw new EngineError('file_in_use', { cause: err });
    }
    return { status: 'moved' };
  }

  // cheap: no directory list, no cloud-only list, and a file is hashed only when its stat
  // changed and its size equals the server's. Files that stay unhashed leave no index entry.
  async _localStatusUnlocked(id, { cheap = false, exclusions = null } = {}) {
    const link = this._linkOrThrow(id);
    const ex = exclusions || await this._getExclusionsUnlocked(id);
    const scan = await this.scanFolder(link.root, {
      fs: this.fs, exclusions: ex, collectExcluded: Number.MAX_SAFE_INTEGER,
    });
    if (!scan.rootOk) {
      return {
        rootOk: false, complete: false, statuses: {}, cloudOnly: [], replaceable: [],
        skippedPaths: [...this._skipSet(id)],
      };
    }

    const remote = await this._listAllFiles(id);
    const serverBy = new Map(remote.map((f) => [f.path, f]));
    const remoteDirs = cheap ? [] : await this._listAllDirs(id);
    // A directory that is still live has a row with no missing_since.
    const liveDirs = new Set(remoteDirs.filter((d) => d.missing_since === null).map((d) => d.path));
    const skip = this._skipSet(id);
    const index = this._indexFor(id, link);
    // Null prototype, so a file named like an Object property gets its own key.
    const statuses = Object.create(null);
    const replaceable = [];
    let complete = scan.complete;
    let indexChanged = false;
    let hashes = 0;

    for (const e of scan.entries) {
      if (skip.has(e.path)) continue;
      // A directory has no content: it is done when the server has a live dir row.
      if (e.kind === 'dir') {
        if (cheap) continue;
        statuses[e.path] = liveDirs.has(e.path) ? 'done' : 'new';
        continue;
      }
      const c = confine(link.root, e.path, { platform: this.platform });
      if (c.error) {
        complete = false;
        continue;
      }
      const server = serverBy.get(e.path) && serverBy.get(e.path).current
        ? {
          sha256: serverBy.get(e.path).current.sha256,
          size: serverBy.get(e.path).current.size,
          mtime_ms: serverBy.get(e.path).current.mtime_ms,
        } : null;
      const old = index.entries[e.path] || null;
      const pending = index.pendingRestore[e.path];
      let local = { sha256: null, size: e.size, mtimeMs: e.mtimeMs, ino: e.ino ?? null };
      let hashed = false;
      if (sameStat(old, e)) {
        local = { sha256: old.sha256, size: e.size, mtimeMs: e.mtimeMs, ino: e.ino ?? null };
        hashed = true;
      }
      let r = decideEntry({
        entry: old, local, server,
        forceUpload: Boolean(pending && hashed && pending.sha256 === local.sha256),
      });
      // A cheap scan that has no base and an equal-size server row cannot trust the mtime
      // rule: hash the file so identical content is not reported as server_newer.
      const cheapEqualSizeNoBase = cheap && local.sha256 === null
        && (!old || !old.serverSha256) && server !== null && server.size === e.size;
      // Full status hashes every changed file; a cheap scan hashes only when content is unknown
      // or a no-base equal-size server match may hide identical content.
      if (!hashed && (!cheap || r.state === 'unknown' || cheapEqualSizeNoBase)) {
        if (cheap && (hashes += 1) > CHEAP_HASH_CAP) {
          complete = false;
          break;
        }
        let h;
        try {
          h = await this.hashFile(c.absPath, { fs: this.fs });
        } catch (err) {
          complete = false;
          continue;
        }
        local = { sha256: h.sha256, size: h.size, mtimeMs: h.mtimeMs, ino: h.ino };
        hashed = true;
        r = decideEntry({
          entry: old, local, server,
          forceUpload: Boolean(pending && pending.sha256 === local.sha256),
        });
        if (!cheap) {
          index.entries[e.path] = localIndexEntry(
            local, local.sha256, old && old.serverSha256 ? old.serverSha256 : null,
          );
          indexChanged = true;
        }
      }
      statuses[e.path] = r.state;
      // Candidate list only: cached local hash can be stale; replace-time re-checks losslessness.
      // Legacy entries with no serverSha256 (v1 / mtime-only server_newer) are included.
      const base = indexBase(old);
      if (!cheap && r.state === 'server_newer' && server && local.sha256 !== null
        && (base === null || (local.sha256 === base && server.sha256 !== base))) {
        replaceable.push({ path: e.path, size: server.size, sha256: server.sha256 });
      }
      if (!cheap && r.indexPatch && local.sha256 !== null) {
        const baseEntry = index.entries[e.path] || localIndexEntry(local, local.sha256, null);
        index.entries[e.path] = { ...baseEntry, ...r.indexPatch };
        indexChanged = true;
      }
    }
    if (indexChanged) this._save(id, index);

    // Excluded paths are not backed up on purpose, so the tree must not count them as
    // unbacked (a file with no status made its folder read "Not backed up").
    const skippedPaths = [...skip, ...(scan.excludedPaths || [])];
    if (cheap) return { rootOk: true, complete, statuses, cloudOnly: [], replaceable: [], skippedPaths };

    const localPaths = new Set(scan.entries.map((e) => e.path));
    const blocked = new Set([...scan.errors.map((e) => e.path), ...scan.skipped.map((s) => s.path)]);
    // Ignored names never appear in a scan, so they are never "cloud only".
    const cloudOnly = remote.filter((f) => !localPaths.has(f.path)
      && !f.path.split('/').some(isIgnoredName)
      && !isUnder(f.path, blocked)
      && !ex.match(f.path, false));

    return { rootOk: true, complete, statuses, cloudOnly, replaceable, skippedPaths };
  }
}

module.exports = { BackupEngine, BATCH_SIZE, UPLOAD_CONCURRENCY, MAX_ATTEMPTS, DEFAULT_RETRY_MS, MAX_RETRY_MS,
  MAX_CONSECUTIVE_UPLOAD_FAILURES, DEFAULT_PREVIEW_BYTES };
