'use strict';

/**
 * Downloads the server-only files of a linked folder, or of one folder in it,
 * along with newer server files that can safely replace the local copy.
 * One job at a time, one file at a time.
 */

const { AppError } = require('./errors');
const { EVENTS } = require('./ipc');
const { isUploadablePath } = require('./paths');
const { toId } = require('./engine-common');

const SPACE_MARGIN = 200 * 1024 * 1024;
const MAX_FAILURES_IN_A_ROW = 5;
const MAX_KEPT_FAILURES = 20;
// Each later file would fail the same way.
const STOP_CODES = new Set(['signed_out', 'folder_in_bin', 'folder_deleted', 'not_linked',
  'root_unavailable', 'auth_unavailable']);
// Refusals of one path. They say nothing about the next file, so they do not count in a row.
const PATH_CODES = new Set(['invalid_local_name', 'local_not_file', 'symlink_target', 'outside_root',
  'unsupported_path', 'local_changed', 'file_in_use', 'file_not_found', 'version_not_found', 'excluded']);
const FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);

/** @typedef {{path:string, size:number, replace?:true}} DownloadFile */

/** @typedef {{folderId:number, prefix:string, state:'running'|'done'|'cancelled'|'stopped'|'disk_full',
 *   reason:string|null, total:number, done:number, failed:number, bytesTotal:number, bytesDone:number,
 *   failures:{path:string, code:string}[]}} DownloadState */

function isDiskFull(err) {
  const cause = err && err.cause;
  return Boolean(cause) && (FULL_CODES.has(cause.fsCode) || FULL_CODES.has(cause.code));
}

const copy = (state) => state && { ...state, failures: state.failures.map((f) => ({ ...f })) };

function createDownloader({ engine, getConfig, send, fs = require('fs') }) {
  // The reserved job, from the start call to its end.
  let job = null;
  // The state of the last job that has one.
  let last = null;

  function publish(own, state) {
    if (!own.forgotten) send(EVENTS.DOWNLOAD_PROGRESS, copy(state));
  }

  function end(own, state, result, reason = null) {
    state.state = result;
    state.reason = reason;
    // Released before the event, so the receiver can start the next job.
    job = null;
    publish(own, state);
  }

  async function run(own, state, files, link, exclusions) {
    let inARow = 0;
    for (const file of files) {
      if (own.cancelled) return end(own, state, 'cancelled');
      let failure = null;
      try {
        const opts = { signal: own.abort.signal, exclusions };
        const { status } = file.replace === true
          ? await engine.downloadServerNewer(state.folderId, file.path, link, opts)
          : await engine.downloadMissing(state.folderId, file.path, link, opts);
        if (status === 'name_clash') failure = 'name_clash';
        else {
          state.done += 1;
          state.bytesDone += file.size;
          inARow = 0;
        }
      } catch (err) {
        if (isDiskFull(err)) return end(own, state, 'disk_full');
        const code = (err && typeof err.code === 'string') ? err.code : 'internal_error';
        // The file that was cut is neither done nor failed.
        if (code === 'cancelled') return end(own, state, 'cancelled');
        if (STOP_CODES.has(code)) {
          // A cancel (sign-out, unlink) can be the reason for this error.
          if (own.cancelled) return end(own, state, 'cancelled');
          return end(own, state, 'stopped', code);
        }
        failure = code;
        if (!PATH_CODES.has(code)) inARow += 1;
      }
      if (failure !== null) {
        state.failed += 1;
        if (state.failures.length < MAX_KEPT_FAILURES) state.failures.push({ path: file.path, code: failure });
        if (inARow >= MAX_FAILURES_IN_A_ROW) return end(own, state, 'stopped', 'too_many_errors');
      }
      publish(own, state);
    }
    return end(own, state, 'done');
  }

  /** Returns the numeric folder id, or throws invalid_argument. */
  function target(folderId, prefix) {
    const id = toId(folderId);
    if (id === null || (prefix !== '' && !isUploadablePath(prefix))) throw new AppError('invalid_argument');
    return id;
  }

  /** The set that a download of this view fetches. `list` and `start` both read it here.
   * @returns {Promise<{exclusions:object, files:DownloadFile[]}>} */
  async function missing(id, prefix) {
    // One fetch of the rules: localStatus and every download use the same list.
    const exclusions = await engine.getExclusions(id);
    const status = await engine.localStatus(id, { exclusions });
    if (status.rootOk === false) throw new AppError('root_unavailable');
    const below = (p) => prefix === '' || p.startsWith(prefix + '/');
    const files = status.cloudOnly.filter((f) => below(f.path))
      .map((f) => ({ path: f.path, size: f.current.size }));
    // replaceable is a candidate list from cached hashes: a file may have changed locally since
    // the list was made; downloadServerNewer re-hashes and fails safely with local_changed.
    const replace = (status.replaceable || []).filter((f) => below(f.path))
      .map((f) => ({ path: f.path, size: f.size, replace: true }));
    const all = files.concat(replace);
    // A bad size from the server would make the space check pass.
    if (!all.every((f) => Number.isSafeInteger(f.size) && f.size >= 0)) {
      throw new AppError('server_unavailable');
    }
    return { exclusions, files: all };
  }

  /** @returns {Promise<{files:DownloadFile[]}>} */
  async function list(folderId, prefix) {
    const id = target(folderId, prefix);
    const { files } = await missing(id, prefix);
    return { files };
  }

  async function prepare(own, id, prefix) {
    const config = getConfig() || {};
    const folder = config.folders && config.folders[String(id)];
    // Taken before the first await: a later change of the link or the server stops the job.
    const link = { serverUrl: config.serverUrl, root: folder && folder.localPath };

    const { exclusions, files } = await missing(id, prefix);
    if (files.length === 0) return { started: false, reason: 'nothing' };

    const bytesTotal = files.reduce((sum, f) => sum + f.size, 0);
    const need = bytesTotal + SPACE_MARGIN;
    let free = null;
    try {
      const space = await fs.promises.statfs(link.root);
      free = space.bavail * space.bsize;
    } catch (err) {
      // Not every file system reports its space. A full disk still stops the job.
    }
    if (free !== null && need > free) return { started: false, reason: 'not_enough_space', need, free };

    const state = {
      folderId: id, prefix, state: 'running', reason: null, total: files.length, done: 0, failed: 0,
      bytesTotal, bytesDone: 0, failures: [],
    };
    if (!own.forgotten) last = state;
    const result = { started: true, state: copy(state) };
    if (own.cancelled) {
      end(own, state, 'cancelled');
      result.state = copy(state);
    } else {
      run(own, state, files, link, exclusions).catch(() => end(own, state, 'stopped', 'internal_error'));
    }
    return result;
  }

  async function start(folderId, prefix) {
    if (job) throw new AppError('download_running');
    const id = target(folderId, prefix);
    const own = { folderId: id, cancelled: false, forgotten: false, abort: new AbortController() };
    job = own;
    try {
      const result = await prepare(own, id, prefix);
      if (!result.started) job = null;
      return result;
    } catch (err) {
      job = null;
      throw err;
    }
  }

  function cancel() {
    if (job) {
      job.cancelled = true;
      job.abort.abort();
    }
  }

  function cancelFolder(folderId) {
    if (job && job.folderId === toId(folderId)) cancel();
  }

  /** Drops the state, which holds file names. keepRunning leaves the state of a job that still runs. */
  function forget({ keepRunning = false } = {}) {
    if (job && keepRunning) return;
    if (job) job.forgotten = true;
    last = null;
  }

  /** True while a job runs. */
  function isRunning() {
    return job !== null;
  }

  return { start, list, cancel, cancelFolder, forget, isRunning, state: () => copy(last) };
}

module.exports = { createDownloader };
