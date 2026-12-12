'use strict';

/**
 * Auto-backup scheduler. It watches every linked folder and runs the engine
 * through a concurrency gate, independent of which folder the renderer shows.
 *
 * deps: { getConfig, getToken, backupFolder, send, fs = require('fs'),
 *         now = () => Date.now(), onFolderChange = () => {}, opts = {} }
 * opts overrides the timings in DEFAULTS and may hold `onState`.
 */

const DEFAULTS = Object.freeze({
  debounceMs: 5000,
  maxWaitMs: 30000,
  maxConcurrentFolders: 2,
  retryDelaysMs: Object.freeze([30000, 60000, 120000, 300000]),
  watchRetryMs: 300000,
  recheckMs: 24 * 60 * 60 * 1000,
});

const STATE_CHANNEL = 'backup-scheduler-state';
const DIRECTORY_CHANGED = 'directory-changed';
// A folder that is gone, not linked or in the server bin gets no retry.
const DROPPED_STATES = new Set(['not_linked', 'folder_deleted', 'folder_in_bin']);
const UNAVAILABLE_RETRY_MS = 300000;

function createScheduler(deps) {
  const {
    getConfig, getToken, backupFolder, send = () => {}, cancelAll = () => {},
    fs = require('fs'), now = () => Date.now(), opts = {}, onFolderChange = () => {},
  } = deps;
  const settings = {
    ...DEFAULTS,
    ...opts,
    retryDelaysMs: Array.isArray(opts.retryDelaysMs)
      ? opts.retryDelaysMs.slice() : DEFAULTS.retryDelaysMs,
  };

  let epoch = 0;
  let started = false;
  let held = true;
  let enabled = false;
  let seenMigrated = false;
  let tracked = new Set();

  const watchers = new Map(); // folderId -> { watcher }
  const pending = new Map(); // folderId -> { firstAt, lastAt, timer }
  const retries = new Map(); // folderId -> timer
  const watchRetries = new Map(); // folderId -> timer
  const attempts = new Map(); // folderId -> consecutive failures
  const rerun = new Set(); // folders that changed during a run
  const queue = []; // folders ready to dispatch, FIFO
  const running = new Map(); // folderId -> run
  const lastStates = new Map(); // folderId -> last emitted record
  const watchFailing = new Set(); // folders whose current watch failure streak was reported
  // Folders whose last run, automatic or manual, was not clean. In memory only:
  // an app restart forgets it, and the start catch-up runs each folder again.
  const unclean = new Map(); // folderId -> { failed, at }

  function timer(fn, ms) {
    const handle = setTimeout(fn, ms);
    // A scheduled backup must not keep the process alive on its own.
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  function clearTimer(map, id) {
    const handle = map.get(id);
    if (handle) clearTimeout(handle);
    map.delete(id);
  }

  function linkedFolders() {
    const config = getConfig();
    if (!config || !config.folders) return [];
    return Object.keys(config.folders)
      .map(Number)
      .filter((id) => Number.isSafeInteger(id));
  }

  function isLinked(id) {
    const config = getConfig();
    return Boolean(config && config.folders && config.folders[String(id)]);
  }

  function emit(id, state, extra) {
    const record = { folderId: id, state, at: now(), ...extra };
    lastStates.set(id, record);
    try {
      send(STATE_CHANNEL, record);
    } catch (err) {
      // Ignored: a gone renderer must not stop a run.
    }
    if (typeof settings.onState === 'function') {
      try {
        settings.onState(record);
      } catch (err) {
        // Ignored: an observer cannot stop a run.
      }
    }
    return record;
  }

  /** Main-process-only notification. Lets the app refresh the tray when the
   *  scheduler itself emits no folder record. */
  function notify(state) {
    if (typeof settings.onState !== 'function') return;
    try { settings.onState({ state }); } catch (err) { /* ignored */ }
  }

  // ---- Watchers -------------------------------------------------------------

  function closeWatcher(id) {
    const entry = watchers.get(id);
    if (!entry) return;
    watchers.delete(id);
    try {
      entry.watcher.close();
    } catch (err) {
      // Ignored: the watcher is already gone.
    }
  }

  function closeAllWatchers() {
    for (const id of [...watchers.keys()]) closeWatcher(id);
  }

  function scheduleWatchRetry(id) {
    clearTimer(watchRetries, id);
    const at = epoch;
    watchRetries.set(id, timer(() => {
      watchRetries.delete(id);
      if (at !== epoch || !started) return;
      addWatcher(id);
    }, settings.watchRetryMs));
  }

  function handleWatchFailure(id) {
    closeWatcher(id);
    // One toast per failure streak; a later 5-minute retry must not repeat it.
    if (!watchFailing.has(id)) {
      watchFailing.add(id);
      emit(id, 'watch_failed');
    }
    scheduleWatchRetry(id);
  }

  function addWatcher(id) {
    if (!isLinked(id)) return;
    const config = getConfig();
    const link = config.folders[String(id)];
    const root = link && link.localPath;
    if (typeof root !== 'string' || root === '') return;
    const existing = watchers.get(id);
    if (existing) {
      if (existing.root === root) return;
      // A re-link to a new path must watch the new root, not the old one.
      closeWatcher(id);
      enqueue(id);
    }
    let watcher;
    try {
      watcher = fs.watch(root, { persistent: false, recursive: true }, () => onEvent(id));
    } catch (err) {
      handleWatchFailure(id);
      return;
    }
    const entry = { watcher, root };
    watchers.set(id, entry);
    // A successful watch ends the failure streak, so a later failure is reported again.
    watchFailing.delete(id);
    // A recovered watch must not leave the old failure on the card. 'idle'
    // renders no line and no tooltip entry, so it only clears. A running or
    // queued folder has a newer line; idle would hide it.
    const last = lastStates.get(id);
    if (last && last.state === 'watch_failed'
      && !running.has(id) && queue.indexOf(id) === -1) emit(id, 'idle');
    watcher.on('error', () => {
      // A late event from a closed watcher has no entry any more.
      if (watchers.get(id) === entry) handleWatchFailure(id);
    });
  }

  function onEvent(id) {
    // The open-folder view refreshes at once; only the upload is debounced.
    try {
      send(DIRECTORY_CHANGED, { folderId: id });
    } catch (err) {
      // Ignored: the renderer may be gone.
    }
    // Before the checks below: the change scan also runs with automatic backup off.
    try {
      onFolderChange(id);
    } catch (err) {
      // Ignored: a failing hook must not stop the backup.
    }
    if (!started || held || !enabled || !isLinked(id)) return;
    // A new change wins over a pending backoff.
    clearTimer(retries, id);
    if (running.has(id)) rerun.add(id);
    scheduleDebounce(id);
  }

  // ---- Debounce and queue ---------------------------------------------------

  function scheduleDebounce(id) {
    const at = now();
    let entry = pending.get(id);
    if (!entry) {
      entry = { firstAt: at, lastAt: at, timer: null };
      pending.set(id, entry);
    }
    entry.lastAt = at;
    // The run starts at min(last change + debounce, first change + max wait).
    // At max wait a file can still be written: the engine uploads a consistent
    // snapshot and its re-stat guards reject a file that changes during
    // hash/read/upload, so the file lands in errors and converges on retry or
    // the next event. A momentarily stable intermediate can be one version.
    const startAt = Math.min(entry.lastAt + settings.debounceMs,
      entry.firstAt + settings.maxWaitMs);
    if (entry.timer) clearTimeout(entry.timer);
    const atEpoch = epoch;
    entry.timer = timer(() => {
      if (atEpoch !== epoch) return;
      if (pending.get(id) === entry) pending.delete(id);
      if (running.has(id)) {
        rerun.add(id);
        return;
      }
      enqueue(id);
      pump();
    }, Math.max(0, startAt - at));
  }

  function enqueue(id) {
    if (!isLinked(id)) return;
    if (pending.has(id) || queue.indexOf(id) !== -1) return;
    queue.push(id);
    // A folder waiting for a slot is reported once; dispatch repeats 'queued'
    // before 'running', which is harmless.
    if (running.size >= settings.maxConcurrentFolders) noteQueued(id);
  }

  // A folder waiting for a slot is reported once; dispatch repeats 'queued'
  // before 'running', which is harmless.
  function noteQueued(id) {
    if (!started || held || !enabled) return;
    if (running.has(id)) return;
    const last = lastStates.get(id);
    if (last && last.state === 'queued') return;
    emit(id, 'queued');
  }

  function catchUpAll() {
    for (const id of linkedFolders()) enqueue(id);
  }

  function clearScheduled() {
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pending.clear();
    for (const handle of retries.values()) clearTimeout(handle);
    retries.clear();
    queue.length = 0;
    rerun.clear();
  }

  function dropFolder(id) {
    closeWatcher(id);
    const entry = pending.get(id);
    if (entry && entry.timer) clearTimeout(entry.timer);
    pending.delete(id);
    clearTimer(retries, id);
    clearTimer(watchRetries, id);
    attempts.delete(id);
    rerun.delete(id);
    watchFailing.delete(id);
    lastStates.delete(id);
    unclean.delete(id);
    const at = queue.indexOf(id);
    if (at !== -1) queue.splice(at, 1);
  }

  // ---- Dispatch and results -------------------------------------------------

  /** `failed` is false when the run ended well but left files out. */
  function noteResult(id, summary) {
    const state = typeof summary.state === 'string' ? summary.state : 'error';
    if (state === 'signed_out') return;
    if (DROPPED_STATES.has(state)) {
      unclean.delete(id);
      return;
    }
    const failed = state !== 'done' || (summary.errors || []).length > 0;
    const leftOut = summary.complete === false
      || (summary.skipped || []).some((s) => s.reason === 'unsupported_name');
    if (failed || leftOut) unclean.set(id, { failed, at: now() });
    else unclean.delete(id);
  }

  /** Call before a manual run; give the result to the returned function. */
  function trackRun(folderId) {
    const id = Number(folderId);
    const at = epoch;
    return (summary) => {
      // A run that outlived stop() says nothing about the next account.
      // A folder unlinked during the run leaves no mark, as in finish().
      if (at !== epoch || !isLinked(id)) return;
      const result = summary || {};
      noteResult(id, result);
      const last = lastStates.get(id);
      // A good manual run ends an earlier failure. A running or queued folder
      // gets its own result. The 'done' record also resets the notice count.
      if (result.state === 'done' && (result.errors || []).length === 0
        && last && last.state === 'error' && !running.has(id) && queue.indexOf(id) === -1) {
        attempts.delete(id);
        clearTimer(retries, id);
        emit(id, 'done');
        scheduleRetry(id, now() + settings.recheckMs);
        return;
      }
      notify('manual_run');
    };
  }

  function pump() {
    if (!started || held || !enabled) return;
    const waiting = [];
    while (running.size < settings.maxConcurrentFolders && queue.length > 0) {
      const id = queue.shift();
      // A run from an earlier epoch still holds the slot; try it again on completion.
      if (running.has(id)) {
        waiting.push(id);
        continue;
      }
      if (!isLinked(id)) continue;
      dispatch(id);
    }
    if (waiting.length > 0) queue.unshift(...waiting);
    for (const id of queue) noteQueued(id);
  }

  function dispatch(id) {
    emit(id, 'queued');
    const run = { folderId: id, epoch };
    running.set(id, run);
    emit(id, 'running');
    let result;
    try {
      result = Promise.resolve(backupFolder(id));
    } catch (err) {
      result = Promise.reject(err);
    }
    result.then(
      (summary) => finish(run, summary || {}),
      (err) => finish(run, { state: 'error', errors: [{ path: '', code: (err && err.code) || 'internal_error' }] }),
    );
  }

  function nextRetryAt(id) {
    const index = attempts.get(id) || 0;
    const delays = settings.retryDelaysMs;
    const delay = delays[Math.min(index, delays.length - 1)];
    attempts.set(id, index + 1);
    return now() + delay;
  }

  function scheduleRetry(id, retryAt) {
    if (!started || held || !enabled || !isLinked(id)) return;
    clearTimer(retries, id);
    const at = epoch;
    retries.set(id, timer(() => {
      if (at !== epoch) return;
      retries.delete(id);
      enqueue(id);
      pump();
    }, Math.max(0, retryAt - now())));
  }

  // Returns false when the result removed the folder, so no rerun can follow.
  function applyResult(id, summary, rerunPending) {
    const state = typeof summary.state === 'string' ? summary.state : 'error';

    if (DROPPED_STATES.has(state)) {
      dropFolder(id);
      return false;
    }
    noteResult(id, summary);
    if (state === 'signed_out') {
      attempts.delete(id);
      emit(id, 'paused', { reason: 'signed_out' });
      return true;
    }
    if (state === 'done') {
      const errors = Array.isArray(summary.errors) ? summary.errors : [];
      if (errors.length === 0) {
        attempts.delete(id);
        emit(id, 'done');
        // Keeps the last check time current for a folder that does not change.
        if (!rerunPending) scheduleRetry(id, now() + settings.recheckMs);
        return true;
      }
      const retryAt = nextRetryAt(id);
      emit(id, 'error', { errors, retryAt });
      if (!rerunPending) scheduleRetry(id, retryAt);
      return true;
    }
    if (state === 'auth_unavailable') {
      const retryAt = nextRetryAt(id);
      emit(id, 'paused', { reason: 'auth_unavailable', retryAt });
      if (!rerunPending) scheduleRetry(id, retryAt);
      return true;
    }
    // unavailable, server_unavailable and an unexpected failure.
    const retryAt = now() + UNAVAILABLE_RETRY_MS;
    emit(id, 'error', {
      ...(Array.isArray(summary.errors) ? { errors: summary.errors } : {}),
      retryAt,
    });
    if (!rerunPending) scheduleRetry(id, retryAt);
    return true;
  }

  function finish(run, summary) {
    const id = run.folderId;
    // A completion always frees its slot, including one that outlived stop().
    if (running.get(id) === run) running.delete(id);
    const current = run.epoch === epoch;
    // A folder unlinked while its run was in flight leaves no stale state behind.
    if (current && !isLinked(id)) {
      dropFolder(id);
      pump();
      return;
    }
    const rerunPending = current && rerun.delete(id);
    const kept = current ? applyResult(id, summary, rerunPending) : false;
    // A dropped folder gets no rerun, even when it changed during the run.
    if (rerunPending && kept) enqueue(id);
    pump();
  }

  // ---- Public API -----------------------------------------------------------

  function reconcile() {
    const ids = linkedFolders();
    const current = new Set(ids);
    for (const id of ids) addWatcher(id);
    for (const id of [...watchers.keys()]) {
      if (!current.has(id)) closeWatcher(id);
    }
    for (const id of [...tracked]) {
      if (!current.has(id)) dropFolder(id);
    }
    for (const id of ids) {
      if (!tracked.has(id)) enqueue(id);
    }
    tracked = current;
  }

  function start() {
    let token = null;
    try {
      token = getToken();
    } catch (err) {
      token = null;
    }
    if (!token) return;

    const config = getConfig() || {};
    seenMigrated = config.autoBackupMigrated === true;
    held = !seenMigrated;
    enabled = config.autoBackup === true;

    if (started) {
      reconcile();
      pump();
      return;
    }
    started = true;
    epoch += 1;
    reconcile();
    pump();
  }

  function stop() {
    epoch += 1;
    started = false;
    held = false;
    enabled = false;
    seenMigrated = false;
    tracked = new Set();
    closeAllWatchers();
    clearScheduled();
    for (const handle of watchRetries.values()) clearTimeout(handle);
    watchRetries.clear();
    attempts.clear();
    watchFailing.clear();
    lastStates.clear();
    unclean.clear();
    // An in-flight run stops before its next upload. Its completion still frees the slot.
    cancelAll();
    notify('stopped');
  }

  function refresh() {
    if (!started) return;
    reconcile();
    pump();
  }

  function removeFolder(folderId) {
    const id = Number(folderId);
    if (!Number.isSafeInteger(id)) return;
    dropFolder(id);
    tracked.delete(id);
  }

  function onSettingsSet() {
    const config = getConfig() || {};
    const migrated = config.autoBackupMigrated === true;
    const becameMigrated = migrated && !seenMigrated;
    seenMigrated = migrated;
    held = !migrated;
    const wasEnabled = enabled;
    enabled = config.autoBackup === true;

    // Fail safe: a still-unset migration flag keeps every run queued.
    if (held) return;
    if (becameMigrated) {
      // The catch-ups were queued at start; nothing else to add.
      pump();
      return;
    }
    if (enabled === wasEnabled) {
      pump();
      return;
    }
    if (enabled) {
      catchUpAll();
      pump();
      return;
    }
    // Off edge: watchers stay, but nothing new is dispatched or retried.
    clearScheduled();
    // Off edge: watchers stay, but a parked folder must not keep a
    // 'Waiting to back up' record in the snapshot.
    for (const id of [...lastStates.keys()]) {
      if (lastStates.get(id).state === 'queued') lastStates.delete(id);
    }
    notify('disabled');
  }

  function snapshot() {
    const states = {};
    for (const [id, record] of lastStates) states[id] = record;
    return {
      started,
      held,
      enabled,
      // A stopped scheduler still holds cancelled runs until they settle, but
      // they are not running any more: the tooltip must not claim a backup.
      running: started ? [...running.keys()] : [],
      queued: queue.slice(),
      linked: linkedFolders(),
      states,
      unclean: Object.fromEntries(unclean),
    };
  }

  return { start, stop, refresh, removeFolder, onSettingsSet, snapshot, trackRun };
}

module.exports = { createScheduler, DEFAULTS };
