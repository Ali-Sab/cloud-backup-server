/**
 * Multi-folder dashboard — shows all folders with stats and backup status.
 *
 * Depends on:
 *   window.electronAPI  (selectDirectory, getFolderLinks, linkFolder,
 *                        unlinkFolder, backupFolder, onBackupProgress)
 *   window.API          (getFolders, addFolder, renameFolder, deleteFolder)
 *   window.Files        (show, engineSummaryToast)
 *   window.UI           (toast)
 *   window.PhoneImport  (init, reset, render, refresh)
 *
 * Exposes: window.Dashboard = { show, hide, reset, beginBackup, endBackup }
 */

'use strict';

/** Merge the server folder list with the local links.
 *  @param {Array<Object>} folders  server folders ({id, name, file_count, total_bytes,
 *                                  missing_count, last_backup_at, ...})
 *  @param {Object|null}  links     {links: {[folderId]: localPath}} data of getFolderLinks,
 *                                  or its .links object
 *  @returns {Array<Object>}  NEW array of shallow copies; each copy has
 *  path = (typeof links[String(f.id)] === 'string' ? links[String(f.id)] : null).
 *  Never mutates the inputs. Link keys without a matching folder are dropped. */
function mergeFolderLinks(folders, links) {
  const list = Array.isArray(folders) ? folders : [];
  let map = {};
  if (links && typeof links === 'object') {
    map = (links.links && typeof links.links === 'object') ? links.links : links;
  }
  return list.map(function (folder) {
    const copy = Object.assign({}, folder);
    const value = map[String(folder.id)];
    copy.path = typeof value === 'string' ? value : null;
    return copy;
  });
}

/** The result of a manual folder backup: 'ok', 'failed', or null when it says
 *  nothing about the folder (signed out, or the folder is gone or not linked). */
function backupOutcome(r) {
  const silent = ['signed_out', 'folder_deleted', 'folder_in_bin', 'not_linked'];
  if (!r || !r.ok) {
    return r && r.error && silent.includes(r.error.code) ? null : 'failed';
  }
  const data = r.data || {};
  if (silent.includes(data.state)) return null;
  return data.state === 'done' && (data.errors || []).length === 0 ? 'ok' : 'failed';
}

if (typeof module !== 'undefined') {
  module.exports = { mergeFolderLinks };
}

(function () {

  if (typeof document === 'undefined' || typeof window === 'undefined' || window._testMode) return;

  const electronAPI = window.electronAPI;

  if (window.PhoneImport) {
    window.PhoneImport.init(function () { if (dashboardVisible()) loadAndRenderFolders(); });
  }

  // Keyboard shortcut handler — stored so it can be removed on hide().
  let _keyHandler = null;

  // Buttons of the folder backups that are running now, by folder id.
  const activeBackups = new Map();

  // Manual backups, also those started in the folder view.
  const manualRuns = new Map(); // folderId -> number in progress
  // A copy of the main process record of folders whose last run failed. The
  // main process keeps it when this page reloads or the window closes.
  const failedRuns = new Set();

  // Scheduler state per folder, from backup-scheduler-state + the snapshot.
  const liveStates = new Map();   // folderId -> last record
  const liveProgress = new Map(); // folderId -> last engine progress event
  const TERMINAL_STATES = new Set(['done', 'error']);
  const TERMINAL_RELOAD_DEBOUNCE_MS = 500;
  let _terminalReloadTimer = null;
  // Progress events arrive per file; the line only needs to keep up by eye.
  const PROGRESS_LINE_COALESCE_MS = 100;
  const _progressLineTimers = new Map(); // folderId -> { timer, lastAt }

  // Files not backed up per folder, from the main process:
  // folderId -> {ok, changed, conflicts, serverNewer}.
  const changes = new Map();

  // The data behind the overall line, from the last folder list.
  let _folders = [];
  let _autoBackup;

  // folder-state-text.js may be missing (older install); the card must not
  // throw. Guards every call into the shared mapping.
  function folderText(fn, ...args) {
    return window.FolderStateText && typeof window.FolderStateText[fn] === 'function'
      ? window.FolderStateText[fn](...args) : null;
  }

  function dashboardVisible() {
    const el = document.getElementById('dashboard');
    return !!el && !el.classList.contains('hidden');
  }

  /** The record behind the card's status words. */
  function cardRecord(id) {
    if (manualRuns.has(id)) return { folderId: id, state: 'running' };
    const live = liveStates.get(id);
    if (failedRuns.has(id) && (!live || live.state === 'done' || live.state === 'idle')) {
      return { folderId: id, state: 'error' };
    }
    return live;
  }

  function cardStatus(folder, now) {
    return folderText('folderCardStatus', folder, cardRecord(folder.id), now, _autoBackup,
      changes.get(folder.id));
  }

  /** Writes the status words, the live line and the last check or upload of one card. */
  function paintCard(folder, statusEl, line, statsEl) {
    const status = cardStatus(folder, Date.now());
    showStatus(statusEl, status);
    // A manual Backup on this card shows its progress on the button.
    const record = activeBackups.has(folder.id) ? null : cardRecord(folder.id);
    const full = record ? folderText('folderLiveLine', record, liveProgress.get(folder.id)) : null;
    const text = status ? folderText('liveDetail', full, status.text) : full;
    line.textContent = text || '';
    line.dataset.state = record && record.state ? record.state : '';
    line.classList.toggle('hidden', !text);

    // The stats name where the time comes from: "Last checked …" beside
    // "Out of date" says how fresh the scan is and claims no check now.
    const at = folder.last_checked_at || folder.last_backup_at;
    const label = folder.last_checked_at ? 'Last checked ' : 'Last upload ';
    // A status that already gives this time ("Checked …", "Last upload …") is
    // not repeated in the stats.
    const said = status && (status.text.startsWith(label)
      || (!!folder.last_checked_at && status.text.startsWith('Checked ')));
    // Kept when already there, so a time toggled to the absolute date stays so.
    const last = statsEl.querySelector('.folder-last');
    if (!at || said) {
      if (last) last.remove();
    } else if (!last) {
      const span = make('span', ' · ' + label, { class: 'folder-last' });
      span.appendChild(buildRelTimeButton(at));
      statsEl.appendChild(span);
    }
  }

  function showStatus(node, status) {
    node.textContent = status ? status.text : '';
    node.dataset.tone = status ? status.tone : '';
  }

  function updateOverall() {
    const line = document.getElementById('dashboard-overall');
    if (!line) return;
    const now = Date.now();
    const statuses = _folders.map(function (f) {
      return cardStatus(f, now);
    }).filter(Boolean);
    const overall = statuses.length ? folderText('overallStatus', statuses, _autoBackup) : null;
    showStatus(line, overall);
    line.classList.toggle('hidden', !overall);
  }

  function updateLiveLine(folderId) {
    const id = Number(folderId);
    if (!Number.isSafeInteger(id)) return;
    const line = document.querySelector('.folder-live-line[data-folder-id="' + id + '"]');
    if (!line) return;
    const card = line.closest('.folder-card');
    const statusEl = card && card.querySelector('.folder-status');
    const statsEl = card && card.querySelector('.folder-card-stats');
    const folder = _folders.find(function (f) { return f.id === id; });
    if (statusEl && statsEl && folder) paintCard(folder, statusEl, line, statsEl);
    if (card && folder) paintDownloadNewer(card, folder);
    updateOverall();
  }

  function beginBackup(id) {
    manualRuns.set(id, (manualRuns.get(id) || 0) + 1);
    updateLiveLine(id);
  }

  /** Forgets everything about the folders of the signed-in account. */
  function reset() {
    manualRuns.clear();
    failedRuns.clear();
    liveStates.clear();
    liveProgress.clear();
    changes.clear();
    _folders = [];
    updateOverall();
  }

  function endBackup(id, result) {
    // A run that was forgotten by reset() says nothing about the next account.
    if (!manualRuns.has(id)) return;
    const left = manualRuns.get(id) - 1;
    if (left > 0) manualRuns.set(id, left);
    else manualRuns.delete(id);
    const outcome = backupOutcome(result);
    if (outcome === 'failed') failedRuns.add(id);
    if (outcome === 'ok') {
      failedRuns.delete(id);
      liveStates.set(id, { folderId: id, state: 'done', at: Date.now() });
    }
    // A folder that the server no longer holds must not count in the overall line.
    const gone = (result && result.ok && result.data && result.data.state)
      || (result && result.error && result.error.code);
    if (gone === 'folder_in_bin' || gone === 'folder_deleted') {
      _folders = _folders.filter(function (f) { return f.id !== id; });
      updateOverall();
    }
    updateLiveLine(id);
  }

  function cancelProgressLineTimers() {
    for (const entry of _progressLineTimers.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    _progressLineTimers.clear();
  }

  // Leading update plus a trailing one: at most one DOM write per folder every
  // PROGRESS_LINE_COALESCE_MS, but the last event always lands.
  function queueProgressLineUpdate(folderId) {
    const id = Number(folderId);
    if (!Number.isSafeInteger(id)) return;
    const entry = _progressLineTimers.get(id);
    if (entry && entry.timer) return;
    const now = Date.now();
    const lastAt = entry ? entry.lastAt : 0;
    const wait = Math.max(0, PROGRESS_LINE_COALESCE_MS - (now - lastAt));
    if (wait === 0) {
      updateLiveLine(id);
      _progressLineTimers.set(id, { timer: null, lastAt: now });
      return;
    }
    const pending = { timer: null, lastAt };
    pending.timer = setTimeout(function () {
      pending.timer = null;
      pending.lastAt = Date.now();
      updateLiveLine(id);
    }, wait);
    _progressLineTimers.set(id, pending);
  }

  // Two folders often finish within a second; one reload serves both.
  function scheduleTerminalReload() {
    if (_terminalReloadTimer) return;
    _terminalReloadTimer = setTimeout(function () {
      _terminalReloadTimer = null;
      // A hidden dashboard refetches on its next show(); never reload blind.
      if (dashboardVisible()) loadAndRenderFolders();
    }, TERMINAL_RELOAD_DEBOUNCE_MS);
  }

  /** Refills the live maps from the scheduler snapshot. Non-integer keys are
   *  skipped. A failed call still renders the dashboard. */
  async function syncLiveStates() {
    liveStates.clear();
    liveProgress.clear();
    try {
      const snap = await electronAPI.getSchedulerState();
      const states = snap && snap.ok && snap.data && typeof snap.data === 'object'
        ? snap.data.states : null;
      if (!states || typeof states !== 'object') return;
      failedRuns.clear();
      for (const [key, mark] of Object.entries(snap.data.unclean || {})) {
        if (mark.failed) failedRuns.add(Number(key));
      }
      for (const key of Object.keys(states)) {
        const id = Number(key);
        if (!Number.isSafeInteger(id)) continue; // skip non-integer keys
        const record = states[key];
        if (record && typeof record === 'object' && typeof record.state === 'string') {
          liveStates.set(id, record);
        }
      }
    } catch {
      // The next record refills; never block the dashboard on this.
    }
  }

  /** Fills the counts from the main process, then asks for a fresh scan of every
   *  folder without waiting for it. A missing or failed call leaves the cards without counts. */
  async function syncChanges() {
    changes.clear();
    if (typeof electronAPI.getChanges === 'function') {
      try {
        const res = await electronAPI.getChanges();
        const data = res && res.ok && res.data && typeof res.data === 'object' ? res.data : null;
        for (const key of Object.keys(data || {})) {
          const id = Number(key);
          const entry = data[key];
          if (Number.isSafeInteger(id) && entry && typeof entry === 'object') {
            changes.set(id, {
              ok: entry.ok === true,
              changed: Number(entry.changed) || 0,
              conflicts: Number(entry.conflicts) || 0,
              serverNewer: Number(entry.serverNewer) || 0,
            });
          }
        }
      } catch {
        // The next push event fills the count.
      }
    }
    if (typeof electronAPI.refreshChanges === 'function') {
      try {
        const pending = electronAPI.refreshChanges(null);
        if (pending && typeof pending.catch === 'function') pending.catch(function () {});
      } catch {
        // The scan is optional.
      }
    }
  }

  // ---- Public interface ---------------------------------------------------

  async function show() {
    // Ensure no sibling view is stacked behind the dashboard. Files.hide() is
    // called through the public API so it also tears down the IPC watch and
    // keyboard handler; the others are simple overlay panels with no IPC state.
    if (!document.getElementById('file-browser').classList.contains('hidden')) {
      window.Files.hide();
    }
    ['history', 'account', 'settings'].forEach(function (id) {
      document.getElementById(id).classList.add('hidden');
    });

    const el = document.getElementById('dashboard');
    el.classList.remove('hidden');
    if (window.PhoneImport) window.PhoneImport.reset();
    renderScaffold(el);
    await syncLiveStates();
    await syncChanges();
    _keyHandler = function (e) {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        handleAddFolder();
      }
    };
    document.addEventListener('keydown', _keyHandler);
    await loadAndRenderFolders();
  }

  function hide() {
    if (_keyHandler) {
      document.removeEventListener('keydown', _keyHandler);
      _keyHandler = null;
    }
    cancelProgressLineTimers();
    if (window.PhoneImport) window.PhoneImport.reset();
    const el = document.getElementById('dashboard');
    el.classList.add('hidden');
    el.innerHTML = '';
  }

  // ---- Scaffold -----------------------------------------------------------

  function make(tag, text, attrs) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    for (const name of Object.keys(attrs || {})) node.setAttribute(name, attrs[name]);
    return node;
  }

  function renderScaffold(el) {
    el.className = 'app-view dashboard';
    el.textContent = '';

    const card = make('div', undefined, { class: 'card' });

    const header = make('div', undefined, { class: 'view-header dashboard-header' });
    header.appendChild(make('h2', 'My Folders', { class: 'view-title' }));
    const addBtn = make('button', '+ Add Folder', { id: 'add-folder-btn', title: 'Add folder (A)' });
    addBtn.addEventListener('click', handleAddFolder);
    header.appendChild(addBtn);

    const overall = make('p', undefined, { id: 'dashboard-overall', class: 'dashboard-overall hidden' });
    const summary = make('div', undefined, { id: 'dashboard-summary', class: 'dashboard-summary hidden' });
    const list = make('div', undefined, { id: 'folder-list', class: 'folder-list' });
    list.appendChild(buildSkeletonCards(3));

    card.appendChild(header);
    card.appendChild(overall);
    card.appendChild(summary);
    card.appendChild(list);
    el.appendChild(card);
  }

  function buildSkeletonCards(count) {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const card = make('div', undefined, { class: 'skeleton-card' });
      card.appendChild(make('div', undefined, { class: 'skeleton skeleton-card-icon' }));
      const body = make('div', undefined, { class: 'skeleton-card-body' });
      body.appendChild(make('div', undefined, { class: 'skeleton skeleton-card-name' }));
      body.appendChild(make('div', undefined, { class: 'skeleton skeleton-card-sub' }));
      card.appendChild(body);
      fragment.appendChild(card);
    }
    return fragment;
  }

  // ---- Data loading -------------------------------------------------------

  async function loadAndRenderFolders() {
    try {
      const resp = await window.API.getFolders();
      if (!resp.ok) {
        renderFolderListError();
        return;
      }
      const data = await resp.json();
      const links = await window.electronAPI.getFolderLinks();
      if (!links || !links.ok) {
        renderFolderListError();
        return;
      }
      await readAutoBackup();
      renderFolderList(mergeFolderLinks(data.folders || [], links.data.links));
    } catch {
      renderFolderListError();
    }
  }

  // An unreadable state leaves the value unknown, which the overall line does not call off.
  async function readAutoBackup() {
    try {
      const state = await electronAPI.getAppState();
      _autoBackup = state && state.ok && state.data ? state.data.autoBackup : undefined;
    } catch {
      _autoBackup = undefined;
    }
  }

  function renderFolderListError() {
    // The overall line must not speak for a list that did not load.
    _folders = [];
    updateOverall();
    const container = document.getElementById('folder-list');
    if (!container) return;
    container.textContent = '';

    const div = make('div', undefined, { class: 'empty-state folder-list-empty' });
    div.appendChild(make('div', '⚠️', { class: 'empty-state-icon' }));
    div.appendChild(make('h3', 'Could not load folders', { class: 'empty-state-title' }));
    div.appendChild(make('p', 'Check your connection and try again.', { class: 'empty-state-body' }));
    const btn = make('button', 'Retry', { class: 'empty-state-btn' });
    btn.addEventListener('click', loadAndRenderFolders);
    div.appendChild(btn);
    container.appendChild(div);
  }

  // ---- Rendering ----------------------------------------------------------

  function renderFolderList(folders) {
    const container = document.getElementById('folder-list');
    if (!container) return;
    // The cards below are rebuilt; a pending line update would hit a dead node.
    cancelProgressLineTimers();

    _folders = folders;
    renderSummaryStrip(folders);
    updateOverall();

    container.textContent = '';
    if (folders.length === 0) {
      container.appendChild(buildEmptyState());
      return;
    }
    for (const folder of folders) {
      container.appendChild(buildFolderCard(folder));
    }
    if (window.PhoneImport) {
      window.PhoneImport.render();
      window.PhoneImport.refresh();
    }
  }

  function renderSummaryStrip(folders) {
    const el = document.getElementById('dashboard-summary');
    if (!el) return;
    el.textContent = '';
    if (folders.length === 0) { el.classList.add('hidden'); return; }

    const totalFiles = folders.reduce(function (s, f) { return s + (f.file_count || 0); }, 0);
    const totalBytes = folders.reduce(function (s, f) { return s + (f.total_bytes || 0); }, 0);
    el.classList.remove('hidden');

    function stat(value, label) {
      const box = make('div', undefined, { class: 'summary-stat' });
      box.appendChild(make('div', String(value), { class: 'summary-stat-value' }));
      box.appendChild(make('div', label, { class: 'summary-stat-label' }));
      el.appendChild(box);
    }

    stat(folders.length, 'Folder' + (folders.length === 1 ? '' : 's'));
    stat(totalFiles, 'File' + (totalFiles === 1 ? '' : 's'));
    stat(formatSize(totalBytes), 'Total size');
  }

  function buildEmptyState() {
    const div = make('div', undefined, { class: 'empty-state folder-list-empty' });
    div.appendChild(make('div', '☁️', { class: 'empty-state-icon' }));
    div.appendChild(make('h3', 'No folders backed up yet', { class: 'empty-state-title' }));
    div.appendChild(make('p', 'Add a folder to start protecting your files in the cloud.', {
      class: 'empty-state-body',
    }));
    const btn = make('button', '+ Add Your First Folder', { class: 'empty-state-btn' });
    btn.addEventListener('click', handleAddFolder);
    div.appendChild(btn);

    // Same recovery surface as the account panel: copy the web page link.
    const copyBtn = make('button', 'Copy server page link',
      { class: 'empty-state-btn empty-state-btn--neutral' });
    // The URL is only known after a state read; a missing server must not
    // leave a button that would copy "undefined/backup/".
    copyBtn.disabled = true;
    let serverPageUrl = null;
    function copyServerPage() {
      if (!serverPageUrl) return;
      try {
        if (!navigator.clipboard) throw new Error('no clipboard');
        navigator.clipboard.writeText(serverPageUrl).then(function () {
          window.UI.toast('Server page link copied.', 'success');
        }, function () {
          window.UI.toast('Could not copy the server page link.', 'error');
        });
      } catch {
        window.UI.toast('Could not copy the server page link.', 'error');
      }
    }
    window.electronAPI.getAppState().then(function (state) {
      if (!state || !state.ok || !state.data || !state.data.serverUrl) return;
      serverPageUrl = state.data.serverUrl + '/backup/';
      copyBtn.disabled = false;
    }).catch(function () {});
    copyBtn.addEventListener('click', copyServerPage);
    div.appendChild(copyBtn);
    return div;
  }

  function buildFolderCard(folder) {
    const name = folder.name || lastSegment(folder.path || '');
    const linked = typeof folder.path === 'string';
    const missingCount = folder.missing_count || 0;

    const card = make('div', undefined, { class: 'folder-card' });
    card.dataset.folderId = folder.id;

    const row = make('div', undefined, { class: 'folder-card-row' });
    const body = make('div', undefined, { class: 'folder-card-body' });

    body.appendChild(make('span', '📁', { class: 'folder-card-icon' }));

    const info = make('div', undefined, { class: 'folder-card-info' });
    const nameRow = make('div', undefined, { class: 'folder-card-name-row' });
    const nameDiv = make('div', name, { class: 'folder-card-name', title: linked ? folder.path : name });
    nameRow.appendChild(nameDiv);
    const statusEl = make('span', undefined, { class: 'folder-status' });
    nameRow.appendChild(statusEl);
    info.appendChild(nameRow);

    info.appendChild(make('div', linked ? folder.path : 'Not linked on this PC', {
      class: 'folder-card-path',
    }));

    const statsEl = make('div', undefined, { class: 'folder-card-stats', id: 'folder-stats-' + folder.id });
    const count = folder.file_count || 0;
    statsEl.appendChild(document.createTextNode(
      formatSize(folder.total_bytes || 0) + ' · ' + new Intl.NumberFormat().format(count) + ' file' + (count === 1 ? '' : 's'),
    ));
    info.appendChild(statsEl);

    // The live line adds detail on the current run to the status words.
    const liveLine = make('div', undefined, { class: 'folder-live-line hidden' });
    liveLine.dataset.folderId = folder.id;
    info.appendChild(liveLine);
    paintCard(folder, statusEl, liveLine, statsEl);

    if (linked && missingCount > 0) {
      const label = missingLabel(missingCount);
      const note = missingCount === 1
        ? 'This item is still on the server. Open the folder to restore it.'
        : 'These items are still on the server. Open the folder to restore them.';
      const attention = make('button', label, {
        class: 'folder-attention', type: 'button', title: note,
      });
      attention.setAttribute('aria-label', label + '. ' + note);
      attention.addEventListener('click', function () { openFolderView(folder); });
      info.appendChild(attention);
    }

    body.appendChild(info);
    row.appendChild(body);

    const actions = make('div', undefined, { class: 'folder-card-actions' });
    if (linked) {
      const backupBtn = make('button', 'Backup', {
        class: 'backup-folder-btn', title: 'Back up this folder now',
      });
      backupBtn.addEventListener('click', function () { handleBackupFolder(folder, card); });
      actions.appendChild(backupBtn);

      const downloadNewerBtn = make('button', 'Download newer files', {
        class: 'download-newer-btn hidden', type: 'button',
        title: 'Download newer files and files that are only on the server',
      });
      downloadNewerBtn.addEventListener('click', function () {
        openFolderView(folder, { download: true });
      });
      actions.appendChild(downloadNewerBtn);

      const openBtn = make('button', 'Open', { class: 'open-folder-btn' });
      openBtn.addEventListener('click', function () { openFolderView(folder); });
      actions.appendChild(openBtn);
    }

    if (linked) {
      const renameBtn = make('button', 'Rename', { class: 'rename-folder-btn' });
      renameBtn.addEventListener('click', function () { handleRenameFolder(folder, card); });
      actions.appendChild(renameBtn);
    } else {
      const linkBtn = make('button', 'Link folder…', { class: 'link-folder-btn' });
      linkBtn.addEventListener('click', function () { handleLinkFolder(folder); });
      actions.appendChild(linkBtn);
    }

    const exclusionsBtn = make('button', 'Exclusions', {
      class: 'exclusions-folder-btn',
      title: 'Rules for files that must never be backed up or restored',
    });
    exclusionsBtn.addEventListener('click', function () { handleEditExclusions(folder); });
    actions.appendChild(exclusionsBtn);

    const removeBtn = make('button', 'Remove', { class: 'remove-folder-btn' });
    // Read the visible name at click time: an inline rename updates nameDiv.textContent,
    // so the modal title, typed-name rule and confirm_name use the live name.
    removeBtn.addEventListener('click', function () { handleRemoveFolder(folder.id, nameDiv.textContent); });
    actions.appendChild(removeBtn);

    row.appendChild(actions);
    card.appendChild(row);
    paintDownloadNewer(card, folder);

    return card;
  }

  // ---- Backup-from-dashboard ----------------------------------------------

  // One progress listener for all cards. The engine queues per folder, so two
  // cards can run at the same time.
  if (typeof electronAPI.onBackupProgress === 'function') {
    electronAPI.onBackupProgress(function (event) {
      if (!event) return;
      const id = Number(event.folderId);
      liveProgress.set(id, event);
      queueProgressLineUpdate(id);
      const btn = activeBackups.get(event.folderId);
      if (!btn) return;
      const text = folderText('progressText', event);
      if (text) btn.textContent = text; // 'Scanning…' or '3 / 12 uploaded'
    });
  }

  // One listener for every folder's scheduler record. The numeric-id guard
  // also makes the main-process-only synthetic records a no-op here.
  if (typeof electronAPI.onSchedulerState === 'function') {
    electronAPI.onSchedulerState(function (record) {
      if (!record || !Number.isSafeInteger(Number(record.folderId))) return;
      const id = Number(record.folderId);
      // A fresh run makes old counts meaningless until the next progress event.
      if (record.state === 'running') liveProgress.delete(id);
      liveStates.set(id, record);
      if (record.state === 'done') failedRuns.delete(id);
      updateLiveLine(id);
      if (TERMINAL_STATES.has(record.state)) scheduleTerminalReload();
    });
  }

  // The main process pushes one result per scanned folder.
  if (typeof electronAPI.onFolderChanges === 'function') {
    electronAPI.onFolderChanges(function (event) {
      const id = event ? event.folderId : NaN;
      if (!Number.isSafeInteger(id)) return;
      changes.set(id, {
        ok: event.ok === true,
        changed: Number(event.changed) || 0,
        conflicts: Number(event.conflicts) || 0,
        serverNewer: Number(event.serverNewer) || 0,
      });
      updateLiveLine(id);
    });
  }

  async function handleBackupFolder(folder, card) {
    const btn = card.querySelector('.backup-folder-btn');
    const originalText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Backing up…'; }
    activeBackups.set(folder.id, btn);
    beginBackup(folder.id);

    let r;
    try {
      r = await electronAPI.backupFolder(folder.id);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }
    endBackup(folder.id, r);

    if (!r || !r.ok) {
      if (r && r.error && r.error.code === 'signed_out') {
        window.Auth.checkSession();
      } else {
        window.UI.toast('Could not back up the folder.', 'error');
      }
      finishBackup(folder.id, btn, originalText);
      return;
    }

    const data = r.data || {};
    const t = window.Files.engineSummaryToast(data);
    if (t) window.UI.toast(t.message, t.type);

    if (data.state === 'signed_out') {
      activeBackups.delete(folder.id);
      window.Auth.checkSession();
      return;
    }

    if (data.state === 'folder_deleted') {
      await handleDeletedFolder(folder, card, btn, originalText);
      return;
    }

    if (data.state === 'folder_in_bin') {
      renderFolderInBinCard(card, folder);
      activeBackups.delete(folder.id);
      // The Backup button stays disabled until the folder is handled.
      return;
    }

    if ((data.errors || []).some(function (e) { return e.code === 'upload_507'; })) {
      window.UI.toast('Server storage is full. Empty the bin to free space.', 'error');
    }

    finishBackup(folder.id, btn, originalText);

    if (data.state === 'done') loadAndRenderFolders();
  }

  function finishBackup(id, btn, originalText) {
    activeBackups.delete(id);
    if (btn) { btn.disabled = false; btn.textContent = originalText; }
    updateLiveLine(id);
  }

  async function handleDeletedFolder(folder, card, btn, originalText) {
    // Unlink only when the local link has not changed since this card was drawn.
    let unchanged = false;
    try {
      const links = await electronAPI.getFolderLinks();
      unchanged = Boolean(links && links.ok && links.data && links.data.links
        && links.data.links[String(folder.id)] === folder.path);
    } catch {
      unchanged = false;
    }
    if (unchanged) {
      try {
        await electronAPI.unlinkFolder(folder.id);
      } catch {
        // The list reload below still reports the server state.
      }
    }
    activeBackups.delete(folder.id);
    if (btn) { btn.disabled = false; btn.textContent = originalText; }
    loadAndRenderFolders();
  }

  function renderFolderInBinCard(card, folder) {
    card.textContent = '';
    card.appendChild(make('div', folder.name || lastSegment(folder.path || ''), {
      class: 'folder-card-name',
    }));
    card.appendChild(make('p',
      'This folder is in the server bin. Restore it on the web page, or stop backing it up here.',
      { class: 'folder-card-message' }));
    const stop = make('button', 'Stop backing up here', { class: 'stop-backup-btn' });
    stop.addEventListener('click', async function () {
      try {
        await electronAPI.unlinkFolder(folder.id);
      } catch {
        // Reloading still reflects the stored link state.
      }
      loadAndRenderFolders();
    });
    card.appendChild(stop);
  }

  // ---- Actions ------------------------------------------------------------

  /** The picked directory path, or null. */
  async function pickDirectory() {
    let picked;
    try {
      picked = await electronAPI.selectDirectory();
    } catch {
      window.UI.toast('Could not open folder picker', 'error');
      return null;
    }
    if (!picked || !picked.ok) {
      window.UI.toast('Could not open folder picker', 'error');
      return null;
    }
    const path = picked.data && picked.data.path;
    return typeof path === 'string' && path ? path : null;
  }

  async function handleAddFolder() {
    const picked = await pickDirectory();
    if (!picked) return;

    const name = picked.replace(/\\/g, '/').split('/').filter(Boolean).pop() || picked;

    let resp;
    try {
      resp = await window.API.addFolder(name);
    } catch {
      window.UI.toast('Could not add folder', 'error');
      return;
    }
    if (!resp.ok) {
      window.UI.toast('Could not add folder', 'error');
      return;
    }
    const folder = await resp.json();
    try {
      const r = await electronAPI.linkFolder(folder.id, picked);
      if (!r || !r.ok) window.UI.toast('Could not link the folder on this PC.', 'error');
    } catch {
      window.UI.toast('Could not link the folder on this PC.', 'error');
    }
    loadAndRenderFolders();
  }

  async function handleLinkFolder(folder) {
    const picked = await pickDirectory();
    if (!picked) return;
    try {
      const r = await electronAPI.linkFolder(folder.id, picked);
      if (!r || !r.ok) window.UI.toast('Could not link the folder on this PC.', 'error');
    } catch {
      window.UI.toast('Could not link the folder on this PC.', 'error');
    }
    loadAndRenderFolders();
  }

  // ---- Inline rename -------------------------------------------------------

  async function handleRenameFolder(folder, card) {
    const nameRow = card.querySelector('.folder-card-name-row');
    const nameDiv = card.querySelector('.folder-card-name');
    const actionsDiv = card.querySelector('.folder-card-actions');
    if (!nameRow || !nameDiv || !actionsDiv) return;

    const currentName = nameDiv.textContent;

    const input = make('input', undefined, { type: 'text', class: 'folder-rename-input' });
    input.value = currentName;
    nameDiv.replaceWith(input);
    input.focus();
    input.select();

    // Hide the card's own buttons while the input is open. They stay attached.
    const originals = Array.from(actionsDiv.querySelectorAll('button'));
    for (const btn of originals) btn.classList.add('hidden');

    const saveBtn = make('button', 'Save', { class: 'btn-primary folder-save-btn' });
    const cancelBtn = make('button', 'Cancel', { class: 'btn-secondary folder-cancel-btn' });
    actionsDiv.appendChild(saveBtn);
    actionsDiv.appendChild(cancelBtn);

    function restore() {
      input.replaceWith(nameDiv);
      saveBtn.remove();
      cancelBtn.remove();
      for (const btn of originals) btn.classList.remove('hidden');
    }

    cancelBtn.addEventListener('click', restore, { once: true });

    async function doSave() {
      const newName = input.value.trim();
      if (!newName || newName === currentName) { restore(); return; }
      saveBtn.disabled = true;
      try {
        const resp = await window.API.renameFolder(folder.id, newName);
        if (!resp.ok) {
          window.UI.toast('Could not rename folder', 'error');
          saveBtn.disabled = false;
          return;
        }
        nameDiv.textContent = newName;
        folder.name = newName;
        restore();
        window.UI.toast('Folder renamed', 'success');
      } catch {
        window.UI.toast('Could not rename folder', 'error');
        saveBtn.disabled = false;
      }
    }

    saveBtn.addEventListener('click', doSave);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); doSave(); }
      if (e.key === 'Escape') { e.preventDefault(); restore(); }
    });
  }

  // ---- Folder removal ------------------------------------------------------

  function makeModal(titleText, labelId) {
    const overlay = make('div', undefined, { class: 'modal-overlay modal-overlay--confirm' });

    const card = make('div', undefined, { class: 'modal-card', role: 'dialog' });
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', labelId);

    const header = make('div', undefined, { class: 'modal-header' });
    const titleEl = make('h3', titleText, { class: 'modal-title', id: labelId });
    header.appendChild(titleEl);

    const body = make('div', undefined, { class: 'modal-body' });
    const actions = make('div', undefined, { class: 'modal-actions' });

    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    function close() {
      document.removeEventListener('keydown', overlay._keyHandler);
      overlay.remove();
    }

    overlay._keyHandler = function (e) {
      if (e.key === 'Escape') close();
      if (e.key === 'Tab') {
        const focusable = Array.from(card.querySelectorAll(
          'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ));
        if (focusable.length === 0) { e.preventDefault(); return; }
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', overlay._keyHandler);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    requestAnimationFrame(function () { overlay.classList.add('modal-visible'); });

    return { overlay, card, body, actions, close };
  }

  function handleRemoveFolder(id, name) {
    const first = makeModal('Remove "' + name + '"?', 'rm-step1-title');
    first.body.appendChild(make('p', 'Files stay on the server.'));

    const stopBtn = make('button', 'Stop backing up on this PC', {
      class: 'modal-action-btn', type: 'button',
    });
    const deleteBtn = make('button', 'Delete from server…', {
      class: 'modal-action-btn modal-action-danger', type: 'button',
    });
    const cancelBtn = make('button', 'Cancel', { class: 'modal-action-btn', type: 'button' });

    first.actions.appendChild(stopBtn);
    first.actions.appendChild(deleteBtn);
    first.actions.appendChild(cancelBtn);

    cancelBtn.addEventListener('click', first.close);
    cancelBtn.focus();
    stopBtn.addEventListener('click', async function () {
      first.close();
      try {
        const r = await electronAPI.unlinkFolder(id);
        if (!r || !r.ok) window.UI.toast('Could not unlink the folder.', 'error');
      } catch {
        window.UI.toast('Could not unlink the folder.', 'error');
      }
      loadAndRenderFolders();
    });
    deleteBtn.addEventListener('click', function () {
      first.close();
      showDeleteFolderModal(id, name);
    });

  }

  function showDeleteFolderModal(id, name) {
    const modal = makeModal('Delete "' + name + '"?', 'rm-step2-title');
    modal.body.appendChild(make('p',
      'The folder and all its files go to the server bin for 90 days. '
      + 'Other computers that back it up will pause.'));

    const input = make('input', undefined, {
      type: 'text', class: 'folder-delete-input', placeholder: 'Type the folder name',
    });
    modal.body.appendChild(input);

    const deleteBtn = make('button', 'Delete from server', {
      class: 'modal-action-btn modal-action-danger', type: 'button',
    });
    deleteBtn.disabled = true;
    const cancelBtn = make('button', 'Cancel', { class: 'modal-action-btn', type: 'button' });

    function matches() {
      const ok = input.value.trim() === name;
      deleteBtn.disabled = !ok;
      return ok;
    }
    input.addEventListener('input', matches);
    input.addEventListener('change', matches);
    input.addEventListener('keyup', matches);

    cancelBtn.addEventListener('click', modal.close);
    deleteBtn.addEventListener('click', async function () {
      if (!matches()) return;
      let resp;
      try {
        resp = await window.API.deleteFolder(id, name);
      } catch {
        window.UI.toast('Could not delete the folder.', 'error');
        return;
      }
      if (!resp.ok) {
        window.UI.toast('Could not delete the folder.', 'error');
        return;
      }
      modal.close();
      try {
        await electronAPI.unlinkFolder(id);
      } catch {
        // The list reload below still reports the server state.
      }
      window.UI.toast('Folder moved to the server bin.', 'success');
      loadAndRenderFolders();
    });

    modal.actions.appendChild(deleteBtn);
    modal.actions.appendChild(cancelBtn);
    input.focus();
  }

  // ---- Exclusion rules -----------------------------------------------------

  function handleEditExclusions(folder) {
    showExclusionsModal(folder);
  }

  function showExclusionsModal(folder) {
    const modal = makeModal('Exclusion rules for "' + folder.name + '"', 'exclusions-title');
    modal.overlay.id = 'exclusions-modal';

    // The rules as edited now, and the list the server holds.
    let rules = [];
    let saved = null; // null until a load succeeds; no PUT while it is null
    let loadFailed = false;
    let saving = false;
    let loading = null;

    const help = make('p',
      'A file that matches a rule is never backed up or restored. '
      + 'Use * for any characters in one part of the path, ** for any folders, '
      + 'and ! at the start to include a file again.',
      { class: 'exclusion-help' });
    modal.body.appendChild(help);

    const addRow = make('div', undefined, { class: 'exclusion-add-row' });
    const input = make('input', undefined, {
      type: 'text', class: 'exclusion-input', placeholder: 'e.g. *.tmp or **/cache/',
    });
    const addBtn = make('button', 'Add', { class: 'btn-secondary exclusion-add-btn', type: 'button' });
    addRow.appendChild(input);
    addRow.appendChild(addBtn);
    modal.body.appendChild(addRow);

    const list = make('ol', undefined, { class: 'exclusion-list' });
    modal.body.appendChild(list);

    const previewBtn = make('button', 'Preview', {
      class: 'btn-secondary exclusion-preview-btn', type: 'button',
    });
    const previewSummary = make('div', undefined, { class: 'exclusion-preview-summary' });
    const previewList = make('div', undefined, { class: 'exclusion-preview-list' });
    modal.body.appendChild(previewBtn);
    modal.body.appendChild(previewSummary);
    modal.body.appendChild(previewList);

    let previewGen = 0; // bumped by every rule change and every new preview
    function clearPreview() {
      previewGen += 1;
      previewSummary.textContent = '';
      previewList.textContent = '';
    }

    const errorEl = make('div', undefined, { class: 'exclusion-error' });
    modal.body.appendChild(errorEl);
    const retryBtn = make('button', 'Retry', {
      class: 'exclusion-retry-btn btn-secondary', type: 'button',
    });
    retryBtn.hidden = true;
    modal.body.appendChild(retryBtn);

    const saveBtn = make('button', 'Save', {
      class: 'modal-action-btn exclusion-save-btn', type: 'button',
    });
    const cancelBtn = make('button', 'Cancel', {
      class: 'modal-action-btn exclusion-cancel-btn', type: 'button',
    });
    modal.actions.appendChild(saveBtn);
    modal.actions.appendChild(cancelBtn);

    function isDirty() {
      if (saved === null) return rules.length > 0;
      if (rules.length !== saved.length) return true;
      return rules.some(function (rule, i) { return rule !== saved[i]; });
    }

    function updatePreviewButton() {
      const noPath = typeof folder.path !== 'string' || folder.path === '';
      const dirty = isDirty();
      previewBtn.disabled = loadFailed || saved === null || noPath || dirty;
      previewBtn.title = noPath ? 'This folder is not linked on this PC.'
        : loadFailed ? 'The rules could not be loaded.'
          : saved === null ? 'The rules are still loading.'
            : dirty ? 'Save or discard your changes first.'
              : 'List the files these rules would skip';
    }

    function render() {
      list.textContent = '';
      if (rules.length === 0) {
        list.appendChild(make('li', 'No rules yet. Every file is backed up.',
          { class: 'exclusion-empty' }));
      }
      rules.forEach(function (pattern, index) {
        const row = make('li', undefined, { class: 'exclusion-rule' });
        // A code element keeps the spaces of a pattern visible.
        row.appendChild(make('code', pattern, { class: 'exclusion-pattern' }));

        const buttons = make('div', undefined, { class: 'exclusion-rule-actions' });
        const up = make('button', '↑', {
          class: 'exclusion-up', type: 'button', title: 'Move up',
        });
        up.disabled = index === 0;
        up.addEventListener('click', function () { moveRule(index, -1); });
        const down = make('button', '↓', {
          class: 'exclusion-down', type: 'button', title: 'Move down',
        });
        down.disabled = index === rules.length - 1;
        down.addEventListener('click', function () { moveRule(index, 1); });
        const remove = make('button', '✕', {
          class: 'exclusion-remove', type: 'button', title: 'Remove this rule',
        });
        remove.addEventListener('click', function () {
          rules.splice(index, 1);
          clearPreview();
          render();
        });
        buttons.appendChild(up);
        buttons.appendChild(down);
        buttons.appendChild(remove);
        row.appendChild(buttons);
        list.appendChild(row);
      });
      saveBtn.disabled = saving || loadFailed || !isDirty();
      addBtn.disabled = loadFailed;
      updatePreviewButton();
    }

    function moveRule(index, delta) {
      const to = index + delta;
      if (to < 0 || to >= rules.length) return;
      const moved = rules[index];
      rules[index] = rules[to];
      rules[to] = moved;
      clearPreview();
      render();
    }

    addBtn.addEventListener('click', function () {
      // The raw value: a pattern may need leading or trailing spaces.
      const value = input.value;
      if (value === '') return;
      rules.push(value);
      input.value = '';
      clearPreview();
      render();
      input.focus();
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); addBtn.click(); }
    });

    previewBtn.addEventListener('click', async function () {
      clearPreview();
      previewBtn.disabled = true;
      const gen = previewGen;
      try {
        const r = await electronAPI.previewExclusions(folder.id);
        if (gen !== previewGen) return; // a rule changed while the request ran
        if (!r || !r.ok) {
          previewSummary.textContent = 'Could not preview the excluded files.';
          return;
        }
        const data = r.data || {};
        const paths = Array.isArray(data.paths) ? data.paths : [];
        const count = Number(data.count) || 0;
        previewSummary.textContent = count + (count === 1 ? ' path' : ' paths')
          + ' would be skipped'
          + (data.truncated ? ' (showing the first ' + paths.length + ')' : '');
        for (const p of paths) {
          previewList.appendChild(make('div', p, { class: 'exclusion-preview-item' }));
        }
      } catch {
        if (gen === previewGen) previewSummary.textContent = 'Could not preview the excluded files.';
      } finally {
        if (gen === previewGen) updatePreviewButton();
      }
    });

    saveBtn.addEventListener('click', async function () {
      if (saving) return;
      saving = true;
      errorEl.textContent = '';
      render();
      try {
        // Rules added before the saved list arrived must not replace it.
        if (loading) await loading;
        // A failed load leaves saved null: nothing may be written over it.
        if (saved === null) return;
        let resp;
        try {
          resp = await window.API.putExclusions(folder.id, rules);
        } catch {
          errorEl.textContent = 'Could not save the rules.';
          return;
        }
        if (!resp || !resp.ok) {
          let data = null;
          try { data = resp ? await resp.json() : null; } catch { data = null; }
          errorEl.textContent = data && typeof data.error === 'string'
            ? data.error : 'Could not save the rules.';
          return;
        }
        modal.close();
        window.UI.toast('Exclusion rules saved.', 'success');
      } finally {
        saving = false;
        // A closed modal has nothing left to re-enable.
        if (document.body.contains(modal.overlay)) render();
      }
    });

    cancelBtn.addEventListener('click', modal.close);

    async function loadRules() {
      loadFailed = false;
      try {
        const resp = await window.API.getExclusions(folder.id);
        if (!resp || !resp.ok) throw new Error('load failed');
        const data = await resp.json();
        const patterns = data && Array.isArray(data.patterns) ? data.patterns : [];
        // Rules typed before the saved list arrived follow it in typed order,
        // but a typed rule the server already holds is not added twice.
        const typed = rules.filter(function (rule) { return !patterns.includes(rule); });
        rules = patterns.concat(typed);
        saved = patterns.slice();
        errorEl.textContent = '';
        retryBtn.hidden = true;
      } catch {
        loadFailed = true;
        errorEl.textContent = 'Could not load the rules.';
        retryBtn.hidden = false;
      }
      render();
    }

    retryBtn.addEventListener('click', function () {
      if (loading && !loadFailed) return;
      errorEl.textContent = '';
      retryBtn.hidden = true;
      loading = loadRules();
    });

    render();
    input.focus();

    loading = loadRules();
  }

  // ---- Helpers ------------------------------------------------------------

  function openFolderView(folder, options) {
    hide();
    window.Files.show(folder.id, folder.path, folder.name, options);
  }

  function paintDownloadNewer(card, folder) {
    const btn = card && card.querySelector('.download-newer-btn');
    if (!btn) return;
    const change = folder ? changes.get(folder.id) : null;
    const visible = Boolean(folder) && typeof folder.path === 'string'
      && Boolean(change && change.ok === true && Number(change.serverNewer) > 0);
    btn.classList.toggle('hidden', !visible);
  }

  function missingLabel(count) {
    return new Intl.NumberFormat().format(count) + ' item' + (count === 1 ? '' : 's') + ' not on this computer';
  }

  function lastSegment(path) {
    return path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || path;
  }

  /**
   * Build a <button class="rel-time-btn"> that toggles between relative time
   * display and the absolute date on click. A timestamp at least 30 days old
   * has no relative form left, so it is a plain <span class="rel-time">.
   * @param {number} ms  Unix milliseconds
   * @returns {HTMLButtonElement|HTMLSpanElement}
   */
  function buildRelTimeButton(ms) {
    const relLabel = window.DateFormat.relativeTime(ms);
    const absLabel = window.DateFormat.formatDateTime(ms);
    if (relLabel === absLabel) return make('span', absLabel, { class: 'rel-time' });

    const btn = make('button', undefined, { class: 'rel-time-btn', type: 'button' });
    btn.title = 'Click to toggle absolute date';

    let showingRel = true;
    btn.textContent = relLabel;

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      showingRel = !showingRel;
      btn.textContent = showingRel ? relLabel : absLabel;
    });

    return btn;
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }

  // ---- Expose -------------------------------------------------------------

  window.Dashboard = {
    show,
    hide,
    reset,
    beginBackup,
    // The folder view's run can end after the dashboard is back, so reload its data.
    endBackup: function (id, result) {
      endBackup(id, result);
      scheduleTerminalReload();
    },
  };

})();
