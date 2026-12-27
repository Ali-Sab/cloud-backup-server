'use strict';

// Keeps the "how many files are not backed up" count of every linked folder
// in the main process, so the tray can read it with the window closed.
// Counts only: no paths are kept or sent.

const CHANGES_EVENT = 'folder-changes';
const DEFAULT_INTERVAL_MS = 300000;
const DEBOUNCE_MS = 2000;
// A steady stream of file events must not postpone the scan forever.
const MAX_WAIT_MS = 10000;
// A folder skipped as busy is tried again after this delay, a few times at most.
const BUSY_RETRY_MS = 2000;
const MAX_BUSY_RETRIES = 30;

function createChangeScan({
  engine, getLinked, isBusy, send, onResult,
  // Optional: the folder's local root, so a re-link to another folder is scanned again.
  getRoot = () => null,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  intervalMs = DEFAULT_INTERVAL_MS,
}) {
  const results = new Map();
  const queued = new Set();
  const debounces = new Map();
  const firstNote = new Map();
  const roots = new Map();
  let running = false;
  let epoch = 0;
  let interval = null;
  const retryTimers = new Map();
  const retryCounts = new Map();

  const isLinked = (id) => getLinked().includes(id);

  // A stored result of an unlinked folder goes; a folder with a new root is scanned again.
  function rootChanged(id) {
    return roots.has(id) && roots.get(id) !== getRoot(id);
  }

  function prune() {
    const linked = getLinked();
    for (const id of [...results.keys()]) {
      if (!linked.includes(id)) results.delete(id);
    }
    for (const id of [...roots.keys()]) {
      if (!linked.includes(id)) roots.delete(id);
    }
  }

  async function scanOne(id) {
    let r;
    try {
      r = await engine.countChanges(id);
    } catch {
      r = { ok: false };
    }
    return r && r.ok
      ? {
        ok: true,
        changed: Number(r.changed) || 0,
        conflicts: Number(r.conflicts) || 0,
        serverNewer: Number(r.serverNewer) || 0,
      }
      : { ok: false, changed: 0, conflicts: 0, serverNewer: 0 };
  }

  function scheduleRetry(id) {
    if (retryTimers.has(id)) return;
    const n = (retryCounts.get(id) || 0) + 1;
    if (n > MAX_BUSY_RETRIES) {
      retryCounts.delete(id);
      return;
    }
    retryCounts.set(id, n);
    const t = setTimer(() => {
      retryTimers.delete(id);
      refresh(id);
    }, BUSY_RETRY_MS);
    if (t && t.unref) t.unref();
    retryTimers.set(id, t);
  }

  function clearRetries() {
    for (const t of retryTimers.values()) clearTimer(t);
    retryTimers.clear();
    retryCounts.clear();
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queued.size > 0) {
        const id = queued.values().next().value;
        queued.delete(id);
        if (!isLinked(id)) continue;
        if (isBusy(id)) {
          scheduleRetry(id);
          continue;
        }
        retryCounts.delete(id);
        const startEpoch = epoch;
        const root = getRoot(id);
        const r = await scanOne(id);
        // A reset or an unlink during the scan voids the result.
        if (startEpoch !== epoch || !isLinked(id) || getRoot(id) !== root) continue;
        roots.set(id, root);
        const entry = {
          ok: r.ok, changed: r.changed, conflicts: r.conflicts, serverNewer: r.serverNewer, at: now(),
        };
        results.set(id, entry);
        try { send(CHANGES_EVENT, { folderId: id, ...entry }); } catch { /* window gone */ }
        try { onResult(); } catch { /* ignore */ }
      }
    } finally {
      running = false;
    }
  }

  function refresh(id) {
    prune();
    if (!isLinked(id)) return;
    queued.add(id);
    pump().catch(() => {});
  }

  function refreshAll({ maxAgeMs } = {}) {
    prune();
    for (const id of getLinked()) {
      const old = results.get(id);
      if (maxAgeMs && old && old.ok && now() - old.at < maxAgeMs && !rootChanged(id)) continue;
      refresh(id);
    }
  }

  function noteChange(id) {
    const t = now();
    if (debounces.has(id)) clearTimer(debounces.get(id));
    else firstNote.set(id, t);
    // Wait 2 s after the last event, but never more than 10 s after the first.
    const wait = Math.max(0, Math.min(DEBOUNCE_MS, firstNote.get(id) + MAX_WAIT_MS - t));
    debounces.set(id, setTimer(() => {
      debounces.delete(id);
      firstNote.delete(id);
      refresh(id);
    }, wait));
  }

  function start() {
    if (interval) return;
    interval = setInterval(() => refreshAll(), intervalMs);
    if (interval.unref) interval.unref();
  }

  function stop() {
    if (interval) clearInterval(interval);
    interval = null;
    clearRetries();
  }

  function reset() {
    epoch += 1;
    results.clear();
    queued.clear();
    for (const t of debounces.values()) clearTimer(t);
    debounces.clear();
    firstNote.clear();
    roots.clear();
    clearRetries();
  }

  function get(id) {
    const r = results.get(id);
    return r && isLinked(id) ? { ...r } : undefined;
  }

  function snapshot() {
    const out = {};
    const linked = getLinked();
    for (const [id, r] of results) if (linked.includes(id)) out[id] = { ...r };
    return out;
  }

  return { refresh, refreshAll, noteChange, start, stop, reset, get, snapshot };
}

module.exports = { createChangeScan, CHANGES_EVENT };
