/**
 * Multi-folder dashboard — shows all folders with stats.
 *
 * Depends on:
 *   window.electronAPI  (selectDirectory, getFolderLinks, linkFolder,
 *                        unlinkFolder, backupFolder, onBackupProgress)
 *   window.API          (getFolders, addFolder, renameFolder, deleteFolder)
 *   window.Files        (show, engineSummaryToast)
 *   window.UI           (toast)
 *   window.PhoneImport  (init, reset, render, refresh)
 *
 * Exposes: window.Dashboard = { show, hide }
 */

'use strict';

/**
 * Compute folder health status from the last backup and the missing count.
 * Pure function — no DOM or IPC dependencies.
 * @param {number|null} lastBackupAt  Unix ms (folders.last_backup_at)
 * @param {number} [missingCount]    folders.missing_count
 * @returns {'green'|'amber'|'red'}  red when null; green within 24 h and
 *   nothing missing; else amber
 */
function folderHealthStatus(lastBackupAt, missingCount) {
  if (!lastBackupAt) return 'red';
  if (missingCount > 0) return 'amber';
  const ageMs = Date.now() - lastBackupAt;
  if (ageMs < 24 * 60 * 60 * 1000) return 'green';
  return 'amber';
}

/**
 * Compute backup freshness as a 5–100 percentage for the progress bar.
 * Returns 0 for null input (never backed up), 5 (minimum visible fill) for
 * 7 days or older, and up to 100 for a backup within the last minute.
 * Pure function — no DOM or IPC dependencies.
 * @param {number|null} lastBackupAt  Unix ms
 * @returns {number}
 */
function folderFreshnessPercent(lastBackupAt) {
  if (!lastBackupAt) return 0;
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const ageMs = Date.now() - lastBackupAt;
  if (ageMs >= sevenDaysMs) return 5;
  return Math.round(100 - (ageMs / sevenDaysMs) * 95);
}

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

if (typeof module !== 'undefined') {
  module.exports = { folderHealthStatus, folderFreshnessPercent, mergeFolderLinks };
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

  // Scheduler state per folder, from backup-scheduler-state + the snapshot.
  const liveStates = new Map();   // folderId -> last record
  const liveProgress = new Map(); // folderId -> last engine progress event
  const TERMINAL_STATES = new Set(['done', 'error']);
  const TERMINAL_RELOAD_DEBOUNCE_MS = 500;
  let _terminalReloadTimer = null;
  // Progress events arrive per file; the line only needs to keep up by eye.
  const PROGRESS_LINE_COALESCE_MS = 100;
  const _progressLineTimers = new Map(); // folderId -> { timer, lastAt }

  // folder-state-text.js may be missing (older install); the card must not
  // throw. Guards every call into the shared mapping.
  function folderText(fn, ...args) {
    return window.FolderStateText && typeof window.FolderStateText[fn] === 'function'
      ? window.FolderStateText[fn](...args) : null;
  }

  // The live record overrides the age-based dot colour for failure states;
  // anything else restores the baseline drawn at card build time.
  function liveHealth(record) {
    if (!record || typeof record.state !== 'string') return null;
    if (record.state === 'error' || record.state === 'watch_failed') return 'red';
    if (record.state === 'paused') return 'amber';
    return null;
  }

  function applyLiveHealth(dot, record, liveText) {
    const live = liveHealth(record);
    if (live) {
      dot.className = 'folder-health-dot health-' + live;
      dot.title = liveText || live;
    } else {
      dot.className = 'folder-health-dot ' + (dot.dataset.baselineHealth || 'health-red');
      if (dot.dataset.baselineTitle) dot.title = dot.dataset.baselineTitle;
      else dot.removeAttribute('title');
    }
  }

  function dashboardVisible() {
    const el = document.getElementById('dashboard');
    return !!el && !el.classList.contains('hidden');
  }

  function updateLiveLine(folderId) {
    const id = Number(folderId);
    if (!Number.isSafeInteger(id)) return;
    const line = document.querySelector('.folder-live-line[data-folder-id="' + id + '"]');
    if (!line) return;
    // A manual Backup owns the card's progress text while it runs; the shared
    // line stays out of the way.
    const record = activeBackups.has(id) ? null : liveStates.get(id);
    const text = record ? folderText('folderLiveLine', record, liveProgress.get(id)) : null;
    line.textContent = text || '';
    line.dataset.state = record && record.state ? record.state : '';
    line.classList.toggle('hidden', !text);
    const card = line.closest('.folder-card');
    const dot = card && card.querySelector('.folder-health-dot');
    if (dot) applyLiveHealth(dot, record, text);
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

    const summary = make('div', undefined, { id: 'dashboard-summary', class: 'dashboard-summary hidden' });
    const list = make('div', undefined, { id: 'folder-list', class: 'folder-list' });
    list.appendChild(buildSkeletonCards(3));

    card.appendChild(header);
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
      renderFolderList(mergeFolderLinks(data.folders || [], links.data.links));
    } catch {
      renderFolderListError();
    }
  }

  function renderFolderListError() {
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

    renderSummaryStrip(folders);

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
    const lastTimes = folders.map(function (f) { return f.last_backup_at; }).filter(Boolean);
    const lastMs = lastTimes.length
      ? lastTimes.reduce(function (a, b) { return a > b ? a : b; })
      : null;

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

    const lastBox = make('div', undefined, { class: 'summary-stat', id: 'summary-last-backup-stat' });
    const lastVal = make('div', undefined, {
      class: 'summary-stat-value summary-stat-value--sm', id: 'summary-last-backup-val',
    });
    if (lastMs) lastVal.appendChild(buildRelTimeButton(lastMs));
    else lastVal.textContent = 'Never';
    lastBox.appendChild(lastVal);
    lastBox.appendChild(make('div', 'Last backup', { class: 'summary-stat-label' }));
    el.appendChild(lastBox);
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
    const health = folderHealthStatus(folder.last_backup_at, missingCount);
    // The freshness bar shows the backup age only; a missing item must not
    // paint a recent folder amber at full width. The dot carries that state.
    const freshnessHealth = folderHealthStatus(folder.last_backup_at, 0);
    const freshPct = folderFreshnessPercent(folder.last_backup_at);

    // The age words come from the shared mapping (folder-state-text.js);
    // the missing wording stays local because it is built from the count.
    // Null when the module is missing (older install): the dot then has no
    // title, like the live line has no text.
    const healthTitle = missingCount > 0
      ? missingLabel(missingCount)
      : folderText('folderAgeWord', health);

    const card = make('div', undefined, { class: 'folder-card' });
    card.dataset.folderId = folder.id;

    const row = make('div', undefined, { class: 'folder-card-row' });
    const body = make('div', undefined, { class: 'folder-card-body' });

    body.appendChild(make('span', '📁', { class: 'folder-card-icon' }));

    const info = make('div', undefined, { class: 'folder-card-info' });
    const nameRow = make('div', undefined, { class: 'folder-card-name-row' });
    const nameDiv = make('div', name, { class: 'folder-card-name', title: linked ? folder.path : name });
    nameRow.appendChild(nameDiv);
    const healthDot = make('span', undefined, { class: 'folder-health-dot health-' + health });
    // Null must not reach setAttribute, which would render the string "null".
    if (healthTitle) healthDot.title = healthTitle;
    // The live record can override the colour; the baseline restores it.
    healthDot.dataset.baselineHealth = 'health-' + health;
    healthDot.dataset.baselineTitle = healthTitle || '';
    nameRow.appendChild(healthDot);
    info.appendChild(nameRow);

    info.appendChild(make('div', linked ? folder.path : 'Not linked on this PC', {
      class: 'folder-card-path',
    }));

    const statsEl = make('div', undefined, { class: 'folder-card-stats', id: 'folder-stats-' + folder.id });
    const count = folder.file_count || 0;
    statsEl.appendChild(document.createTextNode(
      formatSize(folder.total_bytes || 0) + ' · ' + count + ' file' + (count === 1 ? '' : 's') + ' · ',
    ));
    if (folder.last_backup_at) {
      statsEl.appendChild(document.createTextNode('Last successful backup '));
      statsEl.appendChild(buildRelTimeButton(folder.last_backup_at));
    } else {
      statsEl.appendChild(document.createTextNode('Never backed up'));
    }
    info.appendChild(statsEl);

    // The live line reports the current run state; the stats row above stays
    // the last successful backup.
    const liveLine = make('div', undefined, { class: 'folder-live-line hidden' });
    liveLine.dataset.folderId = folder.id;
    const liveRecord = activeBackups.has(folder.id) ? null : liveStates.get(folder.id);
    const liveText = liveRecord
      ? folderText('folderLiveLine', liveRecord, liveProgress.get(folder.id)) : null;
    if (liveText) {
      liveLine.textContent = liveText;
      liveLine.dataset.state = liveRecord.state;
      liveLine.classList.remove('hidden');
    }
    info.appendChild(liveLine);
    applyLiveHealth(healthDot, liveRecord, liveText);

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

    const removeBtn = make('button', 'Remove', { class: 'remove-folder-btn' });
    // Read the visible name at click time: an inline rename updates nameDiv.textContent,
    // so the modal title, typed-name rule and confirm_name use the live name.
    removeBtn.addEventListener('click', function () { handleRemoveFolder(folder.id, nameDiv.textContent); });
    actions.appendChild(removeBtn);

    row.appendChild(actions);
    card.appendChild(row);

    // The 4 px strip states the age in colour alone; the word gives it a
    // name that does not rely on colour. It is the dot's age word: the
    // stats row already words the age in full, so the bar must not add a
    // third status. Null without folder-state-text.js — the strip keeps
    // today's look and simply stays unnamed.
    const barLabel = folderText('folderAgeWord', freshnessHealth);
    const barAttrs = { class: 'folder-freshness-bar' };
    if (barLabel) {
      barAttrs.role = 'img';
      barAttrs['aria-label'] = barLabel;
      barAttrs.title = barLabel;
    }
    const bar = make('div', undefined, barAttrs);
    const fill = make('div', undefined, { class: 'folder-freshness-fill health-' + freshnessHealth });
    fill.style.width = freshPct + '%';
    bar.appendChild(fill);
    card.appendChild(bar);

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
      updateLiveLine(id);
      if (TERMINAL_STATES.has(record.state)) scheduleTerminalReload();
    });
  }

  async function handleBackupFolder(folder, card) {
    const btn = card.querySelector('.backup-folder-btn');
    const originalText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Backing up…'; }
    activeBackups.set(folder.id, btn);

    let r;
    try {
      r = await electronAPI.backupFolder(folder.id);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }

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

    if (data.state === 'done') {
      liveStates.set(folder.id, { folderId: folder.id, state: 'done', at: Date.now() });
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

  // ---- Helpers ------------------------------------------------------------

  function openFolderView(folder) {
    hide();
    window.Files.show(folder.id, folder.path, folder.name);
  }

  function missingLabel(count) {
    return count + ' item' + (count === 1 ? '' : 's') + ' missing on this PC';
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

  window.Dashboard = { show, hide };

})();
