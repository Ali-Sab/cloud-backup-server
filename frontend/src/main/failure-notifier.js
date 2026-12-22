'use strict';

// One transient failure (a network that is not up yet) is not worth a notice.
const FAILURES_BEFORE_NOTICE = 2;
// Failures that arrive close together (several folders in one scheduler pass) give
// one notice, not one each. The window restarts with every new failing folder.
const NOTICE_WINDOW_MS = 5000;
// More names than this are summed up, so the body stays short.
const MAX_NAMES = 3;

/** @param {string[]} names @returns {string} */
function bodyFor(names) {
  if (names.length === 1) {
    return 'Automatic backup of "' + names[0] + '" keeps failing. Open Cloud Backup to check it.';
  }
  const shown = names.slice(0, MAX_NAMES).map((name) => '"' + name + '"');
  let list;
  if (names.length > MAX_NAMES) {
    list = shown.join(', ') + ' and ' + (names.length - MAX_NAMES) + ' more';
  } else if (shown.length === 2) {
    list = shown[0] + ' and ' + shown[1];
  } else {
    list = shown.slice(0, -1).join(', ') + ' and ' + shown[shown.length - 1];
  }
  return 'Automatic backup of ' + names.length + ' folders keeps failing: ' + list
    + '. Open Cloud Backup to check it.';
}

/**
 * @param {{isEnabled:()=>boolean, nameOf:(id:number)=>string,
 *          show:(notice:{title:string, body:string})=>void,
 *          setTimer?:(fn:Function, ms:number)=>any, clearTimer?:(timer:any)=>void,
 *          windowMs?:number}} deps
 * @returns {{onRecord:(record:{folderId?:number, state:string})=>void}}
 */
function createFailureNotifier({
  isEnabled, nameOf, show,
  setTimer = setTimeout, clearTimer = clearTimeout, windowMs = NOTICE_WINDOW_MS,
}) {
  const failures = new Map();
  const pending = new Set();
  let timer = null;

  function flush() {
    timer = null;
    if (pending.size === 0) return;
    if (!isEnabled()) {
      pending.clear();
      return;
    }
    const names = [...pending].map(nameOf);
    pending.clear();
    try {
      show({ title: 'Backup failed', body: bodyFor(names) });
    } catch (err) {
      // Ignored: a notice must not stop the scheduler.
    }
  }

  function schedule() {
    if (windowMs <= 0) {
      flush();
      return;
    }
    if (timer !== null) clearTimer(timer);
    timer = setTimer(flush, windowMs);
    // A pending notice must not keep the app alive.
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function onRecord(record) {
    const { folderId, state } = record;
    if (state === 'stopped' || state === 'disabled') {
      failures.clear();
      flush();
    } else if (state === 'done') {
      failures.delete(folderId);
    } else if (state === 'error') {
      const count = (failures.get(folderId) || 0) + 1;
      failures.set(folderId, count);
      if (count !== FAILURES_BEFORE_NOTICE || !isEnabled()) return;
      pending.add(folderId);
      schedule();
    }
  }

  return { onRecord };
}

module.exports = { createFailureNotifier, FAILURES_BEFORE_NOTICE, NOTICE_WINDOW_MS };
