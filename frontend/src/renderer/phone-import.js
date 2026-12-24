'use strict';

const IMPORT_POLL_MS = 2000;

const IMPORT_ERROR_TEXT = {
  folder_in_bin: 'This folder is in the server bin. Restore it on the web page, then import again.',
  folder_not_found: 'This folder is no longer on the server.',
  storage_full: 'The server is out of space. Empty the bin on the web page, then import again.',
  staging_unreadable: 'The server cannot read the phone files. Check the phone sync, then import again.',
  interrupted: 'The server was stopping. Import again to continue.',
  server_error: 'Something went wrong on the server. Import again to try once more.',
};

/** @param {number} n @returns {string} '1 file' | 'N files' */
function countFiles(n) { return new Intl.NumberFormat().format(n) + (n === 1 ? ' file' : ' files'); }

/** Words for the status line.
 *  @param {{running:boolean, started_at:number|null, finished_at:number|null, ingested:number,
 *    skipped:number, changing:number, failed:number, error:string}|null} status
 *  @param {{starting?:boolean, lost?:boolean, pollFailed?:boolean}} flags
 *  @param {(ms:number)=>string} formatDate
 *  @returns {{text:string, state:'idle'|'running'|'done'|'error'}} */
function importStatusText(status, flags, formatDate) {
  if (flags.starting) return { text: 'Starting the import…', state: 'running' };
  if (flags.pollFailed) {
    return { text: 'Cannot check the import right now. Trying again…', state: 'running' };
  }
  if (status && status.running) {
    let text = 'Importing… ' + countFiles(status.ingested) + ' added so far';
    if (status.skipped > 0) text += ', ' + status.skipped + ' already imported before';
    if (status.failed > 0) text += ', ' + status.failed + ' failed';
    return { text: text + '. You can close this app; the server keeps going.', state: 'running' };
  }
  if (flags.lost) {
    return {
      text: 'The server restarted during the import. Import again to continue. '
        + 'Files already imported are not copied twice.',
      state: 'error',
    };
  }
  if (!status || status.started_at === null) {
    return {
      text: 'Copies the photos and videos your phone sent to the server into this folder on the '
        + 'server. They are not put on this PC, and your phone is not changed.',
      state: 'idle',
    };
  }

  const { ingested, skipped, changing, failed, error } = status;
  const date = formatDate(status.finished_at);
  if (error !== '') {
    const code = Object.prototype.hasOwnProperty.call(IMPORT_ERROR_TEXT, error) ? error : 'server_error';
    let text = 'Import stopped (' + date + '). ' + IMPORT_ERROR_TEXT[code];
    if (ingested > 0) text += ' ' + countFiles(ingested) + ' added before it stopped.';
    if (failed > 0) text += ' ' + countFiles(failed) + ' could not be added.';
    return { text, state: 'error' };
  }

  let lead = 'added 0 files.';
  if (ingested > 0) lead = 'added ' + countFiles(ingested) + ' to this folder on the server.';
  else if (skipped > 0 && changing === 0 && failed === 0) lead = 'nothing new to add.';
  else if (skipped === 0 && changing === 0 && failed === 0) {
    lead = 'no phone files found on the server. Check that your phone has finished syncing.';
  }
  let text = 'Last import (' + date + '): ' + lead;
  if (skipped > 0) text += ' ' + skipped + ' already imported before.';
  if (changing > 0) text += ' ' + countFiles(changing) + ' still arriving from your phone. Import again later.';
  if (failed > 0) text += ' ' + countFiles(failed) + ' could not be added. Import again to retry them.';
  return { text, state: failed > 0 ? 'error' : 'done' };
}

if (typeof module !== 'undefined') {
  module.exports = { IMPORT_POLL_MS, countFiles, importStatusText };
}

(function () {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window._testMode) return;

  let status = null;
  let lost = false;
  let pollFailed = false;
  let starting = false;
  let epoch = 0; // changes on reset(): a late start answer is dropped
  let seq = 0; // changes on every newer request: a late read is dropped
  let timer = null;
  let onRunEnded = null;

  /** Sets the callback that reloads the folder list after a run ends. */
  function init(fn) { onRunEnded = fn; }

  function stopTimer() {
    clearTimeout(timer);
    timer = null;
  }

  /** Forgets the status, stops the timer and drops late responses. */
  function reset() {
    epoch++;
    seq++;
    stopTimer();
    status = null;
    lost = pollFailed = starting = false;
  }

  function visible() {
    const el = document.getElementById('dashboard');
    return !!el && !el.classList.contains('hidden');
  }

  function schedule() {
    stopTimer();
    timer = setTimeout(function () {
      timer = null;
      // Sign-out hides the dashboard without Dashboard.hide().
      if (visible()) refresh();
    }, IMPORT_POLL_MS);
  }

  function isStatus(b) {
    return !!b && typeof b === 'object' && Number.isSafeInteger(b.folder_id)
      && typeof b.running === 'boolean' && Array.isArray(b.failures);
  }

  function apply(body) {
    const wasRunning = Boolean(status && status.running);
    // A run that was going and now never started means that the server restarted.
    if (body.running || body.started_at !== null) lost = false;
    else if (wasRunning) lost = true;
    status = body;
    pollFailed = false;
    render();
    if (body.running) schedule();
    else if (wasRunning && onRunEnded) onRunEnded();
  }

  function pollError() {
    if (!status || !status.running) return;
    pollFailed = true;
    render();
    schedule();
  }

  /** Reads the status once; schedules the next read while a run is going. @returns {Promise<void>} */
  async function refresh() {
    if (starting) return;
    const mine = ++seq;
    stopTimer();
    let resp;
    let body;
    try {
      resp = await window.API.getImportStatus();
      body = await resp.json();
    } catch (err) {
      if (mine !== seq) return;
      if (err && err.name === 'AuthExpiredError') window.Auth.checkSession();
      else pollError();
      return;
    }
    if (mine !== seq) return;
    if (resp.status === 404) {
      status = null;
      lost = false;
      pollFailed = false;
      render();
    } else if (resp.status === 410) {
      // The folder went to the bin: more polls cannot succeed.
      const wasRunning = Boolean(status && status.running);
      status = null;
      lost = false;
      pollFailed = false;
      render();
      if (wasRunning && onRunEnded) onRunEnded();
    } else if (!resp.ok || !isStatus(body)) {
      pollError();
    } else {
      apply(body);
    }
  }

  async function start() {
    if (starting || !status || status.running) return;
    starting = true;
    seq++;
    stopTimer();
    render();
    const mine = epoch;

    let resp = null;
    let body = null;
    let failure = null;
    try {
      resp = await window.API.startImport();
      body = await resp.json();
    } catch (err) {
      failure = err;
    }
    if (mine !== epoch) return;
    starting = false;
    seq++;

    const code = failure || !resp ? 0 : resp.status;
    if (failure && failure.name === 'AuthExpiredError') {
      window.Auth.checkSession();
    } else if (code === 202 && isStatus(body)) {
      lost = false;
      apply(body);
      if (!body.running && onRunEnded) onRunEnded();
    } else if (code === 409) {
      window.UI.toast('An import is already running.', 'info');
      render();
      refresh();
    } else if (code === 410) {
      window.UI.toast(IMPORT_ERROR_TEXT.folder_in_bin, 'error');
      status = null;
      render();
      if (onRunEnded) onRunEnded();
    } else if (code === 404) {
      window.UI.toast('Phone import is turned off on the server.', 'error');
      status = null;
      render();
    } else {
      window.UI.toast('Could not start the import. Try again.', 'error');
      render();
      // Finds a run whose start answer was lost.
      refresh();
    }
  }

  function buildBlock() {
    const block = document.createElement('div');
    block.className = 'folder-import';
    const line = document.createElement('p');
    line.className = 'folder-import-status';
    line.setAttribute('role', 'status');
    // No type attribute: the button[type="button"] rule would override the variant.
    const button = document.createElement('button');
    button.className = 'import-phone-btn btn-secondary';
    button.addEventListener('click', start);
    block.appendChild(line);
    block.appendChild(button);
    return block;
  }

  function buildFailures() {
    const details = document.createElement('details');
    details.className = 'folder-import-failures';
    const summary = document.createElement('summary');
    summary.textContent = 'Show files that could not be added';
    const list = document.createElement('ul');
    const add = function (text) {
      const item = document.createElement('li');
      item.textContent = text;
      list.appendChild(item);
    };
    for (const f of status.failures) add(f.path);
    if (status.failed > status.failures.length) {
      add(`and ${status.failed - status.failures.length} more`);
    }
    details.appendChild(summary);
    details.appendChild(list);
    return details;
  }

  /** Paints the cached status into the matching card, or removes the block. */
  function render() {
    const target = status ? document.querySelector(
      '#folder-list .folder-card[data-folder-id="' + status.folder_id + '"] .folder-card-info') : null;
    for (const old of document.querySelectorAll('#folder-list .folder-import')) {
      if (old.parentElement !== target) old.remove();
    }
    if (!target) return;

    // Reused, so the live region stays the same node.
    let block = target.querySelector('.folder-import');
    if (!block) {
      block = buildBlock();
      target.appendChild(block);
    }
    const line = block.querySelector('.folder-import-status');
    const button = block.querySelector('.import-phone-btn');

    const view = importStatusText(status, { starting, lost, pollFailed }, window.DateFormat.formatDateTime);
    if (line.textContent !== view.text) {
      line.textContent = view.text;
      line.dataset.state = view.state;
    }
    button.disabled = starting || status.running;
    button.textContent = button.disabled ? 'Importing…' : 'Import phone photos';

    const old = block.querySelector('details.folder-import-failures');
    if (old) old.remove();
    if (!starting && !status.running && status.failures.length > 0) {
      block.insertBefore(buildFailures(), button);
    }
  }

  window.PhoneImport = { init, reset, render, refresh };
})();
