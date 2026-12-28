/**
 * Settings panel. General: appearance, backups, notifications, server. About:
 * version, updates, help, source and licence.
 *
 * Depends on: ui.js (window.UI), auth.js (window.Auth)
 *
 * The server URL is read from and written to the main process only. It is
 * set with .value, never as HTML.
 *
 * Exposes: window.Settings = { show(tab, { check }), hide, migrateAutoBackup }
 */

'use strict';

(function () {

  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const SERVER_WARNING = 'Changing the server signs you out and unlinks folders on this PC.';

  // Only the old, renderer-side key. Migration reads and removes it once.
  const LEGACY_AUTO_BACKUP_KEY = 'settings_auto_backup';

  // The update phases the main process can send, and the text each shows.
  const UPDATE_PHASES = new Set(['unsupported','idle','checking','available','downloading','downloaded','not-available','error']);
  const UPDATE_TEXT = {
    unsupported: 'Updates are not available in this build.',
    idle: 'Check for the newest version.',
    checking: 'Checking for updates…',
    available: 'A new version is ready to download.',
    downloading: 'Downloading…',
    downloaded: 'The update is ready to install.',
    'not-available': 'Cloud Backup is up to date.',
    error: 'Could not check for updates.',
  };
  // A version is shown as text, so it may hold only these characters.
  const UPDATE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
  const MAX_UPDATE_VERSION = 64;
  const REPO_LABEL = /^[A-Za-z0-9._/-]{1,100}$/;
  // The fixed error codes the main process can send.
  const UPDATE_ERROR_CODES = new Set(['network', 'signature', 'checksum', 'signed_out', 'no_release', 'update_failed']);

  let _returnToFiles = false;
  // The last auto-backup value the main process confirmed, for rollback on a failed write.
  let _autoBackupSaved = false;
  let _notificationsSaved = true;
  let _startAtLoginSaved = false;
  let _closeActionSaved = 'tray';
  // The last update state shown, and the unsubscribe of the pushed states.
  let _updateState = null;
  let _updateOff = null;
  // Counts every render, so an awaited reply cannot replace a newer pushed state.
  let _updateGeneration = 0;

  // The applied theme lives on documentElement, not in a stored key: a boot
  // theme from prefers-color-scheme is already applied there.
  function appliedTheme() {
    const family = document.documentElement.getAttribute('data-theme') || 'aurora';
    const scheme = document.documentElement.getAttribute('data-scheme') || 'nebula';
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    return cap(family) + ' · ' + cap(scheme);
  }

  // ---- Render ----------------------------------------------------------------

  function aboutRow(id, link, label, hint, hintId) {
    const attr = link ? ` data-link="${link}"` : '';
    return `<button type="button" class="about-row" id="${id}"${attr}>
              <span class="about-row-text"><span class="about-row-label">${label}</span><span class="settings-row-hint"${hintId ? ` id="${hintId}"` : ''}>${hint}</span></span>
            </button>`;
  }

  // close is { action, mac }, or null where closing the window cannot keep the app running.
  function closeSection(close) {
    if (!close) return '';
    const tray = close.mac
      ? ['Keep Cloud Backup running', 'It stays in the Dock and the menu bar. Quit with Cmd+Q.']
      : ['Keep running in the tray', 'Backups can still run. To quit, use the tray icon.'];
    const option = (value, label, hint) => `
            <label class="close-option">
              <input type="radio" name="close-action" id="close-action-${value}" value="${value}" ${close.action === value ? 'checked' : ''}>
              <span class="close-option-text"><span>${label}</span>
                <span class="settings-row-hint">${hint}</span></span>
            </label>`;
    return `
        <section class="settings-section" id="close-action-section">
          <fieldset class="close-action">
            <legend class="settings-section-title">When I close the window</legend>${option('tray', tray[0], tray[1])}${
  option('quit', 'Quit Cloud Backup', 'No backups run until you open it again.')}
          </fieldset>
        </section>`;
  }

  // startAtLogin is null where the system has no support.
  function render(autoBackupOn, notificationsOn, startAtLogin, close) {
    const el = document.getElementById('settings');

    const startAtLoginRow = startAtLogin === null ? '' : `
          <div class="settings-row">
            <div class="settings-row-label">
              <span>Start Cloud Backup when I sign in to this computer</span>
              <span class="settings-row-hint">Starts hidden; open it from its icon. Backups run by themselves only if auto-backup is on</span>
            </div>
            <label class="settings-switch" aria-label="Start Cloud Backup at sign-in">
              <input type="checkbox" id="start-at-login-toggle" ${startAtLogin ? 'checked' : ''} />
              <span class="settings-switch-track"></span>
            </label>
          </div>`;

    el.innerHTML = `
      <div class="settings-panel">
        <div class="view-header settings-panel-header">
          <button id="settings-close-btn" class="view-back-btn" aria-label="Close settings">Back</button>
          <h2 class="view-title">Settings</h2>
        </div>

        <div class="settings-tabs" role="tablist">
          <button type="button" class="settings-tab" role="tab" id="settings-tab-general" aria-controls="settings-general">General</button>
          <button type="button" class="settings-tab" role="tab" id="settings-tab-about" aria-controls="settings-about">About</button>
        </div>

        <div id="settings-general" role="tabpanel" aria-labelledby="settings-tab-general">
        <section class="settings-section">
          <h3 class="settings-section-title">Appearance</h3>
          <div class="settings-row">
            <div class="settings-row-label">
              <span>Theme</span>
              <span class="settings-row-hint" id="theme-current">${appliedTheme()}</span>
            </div>
            <button class="settings-toggle-btn" id="theme-open-btn" aria-controls="theme-panel" aria-expanded="false">Change</button>
          </div>
        </section>

        <section class="settings-section">
          <h3 class="settings-section-title">Backups</h3>
          <div class="settings-row">
            <div class="settings-row-label">
              <span>Auto-backup on file change</span>
              <span class="settings-row-hint">Upload changed files in every linked folder automatically a few seconds after they change</span>
            </div>
            <label class="settings-switch" aria-label="Enable auto-backup">
              <input type="checkbox" id="auto-backup-toggle" ${autoBackupOn ? 'checked' : ''} />
              <span class="settings-switch-track"></span>
            </label>
          </div>${startAtLoginRow}
        </section>
${closeSection(close)}

        <section class="settings-section">
          <h3 class="settings-section-title">Notifications</h3>
          <div class="settings-row">
            <div class="settings-row-label">
              <span>Desktop notifications</span>
              <span class="settings-row-hint">Tell me if automatic backup of a folder keeps failing</span>
            </div>
            <label class="settings-switch" aria-label="Enable desktop notifications">
              <input type="checkbox" id="notifications-toggle" ${notificationsOn ? 'checked' : ''} />
              <span class="settings-switch-track"></span>
            </label>
          </div>
        </section>

        <section class="settings-section">
          <h3 class="settings-section-title">Server</h3>
          <div class="settings-row settings-row--column">
            <div class="settings-row-label">
              <span>Backend URL</span>
              <span class="settings-row-hint">Address of the Cloud Backup Server instance</span>
            </div>
            <div class="settings-server-url-row">
              <input type="url" id="server-url-input" class="settings-url-input" placeholder="https://…" />
              <button id="server-url-save-btn" class="settings-save-btn">Save</button>
            </div>
            <div class="form-error" id="server-url-error"></div>
            <p class="settings-row-hint settings-restart-note">${SERVER_WARNING}</p>
          </div>
        </section>

        </div>

        <div id="settings-about" role="tabpanel" aria-labelledby="settings-tab-about">
        <section class="settings-section">
          <h3 class="about-name">Cloud Backup</h3>
          <p id="about-version" class="about-version"><span class="about-version-label">Version </span><span id="about-version-number" class="about-version-number">…</span></p>
          <span id="about-runtime" class="settings-row-hint about-runtime" hidden></span>
          <div class="about-update">
            <span id="update-mark" class="about-mark" data-tone="neutral" aria-hidden="true"></span>
            <div class="about-update-text">
              <span class="about-update-line">
                <span id="update-status" role="status" aria-live="polite"></span>
                <span id="update-percent" aria-hidden="true" hidden></span>
              </span>
              <span id="update-note" class="about-update-note" hidden></span>
              <button type="button" id="update-notes-btn" class="about-notes" hidden>What's new</button>
            </div>
            <button id="update-action-btn" class="about-update-btn" type="button" disabled>Check for updates</button>
            <progress id="update-progress" class="about-progress" max="100" value="0" aria-label="Download progress" hidden></progress>
          </div>
        </section>

        <section class="settings-section">
          <h3 class="settings-section-title">Help</h3>
          <div class="about-rows">
            ${aboutRow('about-link-issues', 'issues', 'Report a problem', 'Opens a new GitHub issue with your version and system')}
            ${aboutRow('about-show-log', null, 'Show log', 'Opens the folder with the log file. Read it before you share it.')}
          </div>
        </section>

        <section class="settings-section">
          <h3 class="settings-section-title">Source and licence</h3>
          <div class="about-rows">
            ${aboutRow('about-link-source', 'source', 'Source code', '', 'about-source-hint')}
            ${aboutRow('about-link-licence', 'licence', 'Licence', 'GNU AGPL v3')}
          </div>
          <span class="settings-row-hint about-copyright">Copyright © 2022-2026 Alison Sabuwala. Free software under the GNU AGPL v3, with no warranty.</span>
        </section>
        </div>
      </div>
    `;

    document.getElementById('settings-close-btn').addEventListener('click', hide);
    document.getElementById('theme-open-btn').addEventListener('click', function () {
      if (window.ThemePicker) window.ThemePicker.open();
    });
    document.getElementById('notifications-toggle').addEventListener('change', async function (e) {
      const toggle = e.target;
      const wanted = toggle.checked;
      if (!(await window.UI.call(() => window.electronAPI.setSettings({ notifications: wanted }), 'Could not save the setting.'))) {
        toggle.checked = _notificationsSaved;
        return;
      }
      _notificationsSaved = wanted;
    });
    document.getElementById('auto-backup-toggle').addEventListener('change', async function (e) {
      const toggle = e.target;
      const wanted = toggle.checked;
      if (!(await window.UI.call(() => window.electronAPI.setSettings({ autoBackup: wanted }), 'Could not save the setting.'))) {
        // Show the saved value again: the write never reached the main process.
        toggle.checked = _autoBackupSaved;
        return;
      }
      _autoBackupSaved = wanted;
    });
    if (startAtLogin !== null) {
      document.getElementById('start-at-login-toggle').addEventListener('change', async function (e) {
        const toggle = e.target;
        const wanted = toggle.checked;
        if (!(await window.UI.call(() => window.electronAPI.setSettings({ startAtLogin: wanted }), 'Could not save the setting.'))) {
          toggle.checked = _startAtLoginSaved;
          return;
        }
        _startAtLoginSaved = wanted;
      });
    }
    document.querySelectorAll('input[name="close-action"]').forEach(function (radio) {
      radio.addEventListener('change', async function () {
        const wanted = radio.value;
        if (!(await window.UI.call(() => window.electronAPI.setSettings({ closeAction: wanted }),
          'Could not save the setting.'))) {
          document.getElementById('close-action-' + _closeActionSaved).checked = true;
          return;
        }
        _closeActionSaved = wanted;
      });
    });
    document.getElementById('server-url-save-btn').addEventListener('click', saveServerUrl);
    document.getElementById('update-action-btn').addEventListener('click', runUpdateAction);
    bindTabs();
    bindAbout();
  }

  // ---- Tabs ------------------------------------------------------------------

  const TABS = ['general', 'about'];

  function tabButton(name) {
    return document.getElementById('settings-tab-' + name);
  }

  /** Shows one panel. An unknown name means General. */
  function selectTab(name) {
    const chosen = TABS.includes(name) ? name : 'general';
    for (const each of TABS) {
      const selected = each === chosen;
      tabButton(each).setAttribute('aria-selected', String(selected));
      tabButton(each).tabIndex = selected ? 0 : -1;
      document.getElementById('settings-' + each).hidden = !selected;
    }
    return tabButton(chosen);
  }

  function bindTabs() {
    for (const name of TABS) {
      const other = name === 'general' ? 'about' : 'general';
      tabButton(name).addEventListener('click', function () { selectTab(name); });
      tabButton(name).addEventListener('keydown', function (e) {
        const to = { ArrowLeft: other, ArrowRight: other, Home: 'general', End: 'about' }[e.key];
        if (!to) return;
        e.preventDefault();
        selectTab(to).focus();
      });
    }
  }

  // ---- About -----------------------------------------------------------------

  function bindAbout() {
    const notes = document.getElementById('update-notes-btn');
    if (window.Icons) {
      notes.appendChild(window.Icons.icon('external-link', 'sm'));
      document.querySelectorAll('#settings-about .about-row').forEach(function (row) {
        row.appendChild(window.Icons.icon(row.id === 'about-show-log' ? 'folder-open' : 'external-link', 'md'));
      });
    }
    notes.addEventListener('click', function () {
      window.UI.call(() => window.electronAPI.openReleaseNotes(), 'Could not open the link.');
    });
    document.querySelectorAll('#settings-about [data-link]').forEach(function (row) {
      row.addEventListener('click', function () {
        window.UI.call(() => window.electronAPI.openLink(row.dataset.link), 'Could not open the link.');
      });
    });
    document.getElementById('about-show-log').addEventListener('click', async function (e) {
      const row = e.currentTarget;
      row.disabled = true;
      await window.UI.call(() => window.electronAPI.showLog(), 'Could not open the log.');
      row.disabled = false;
    });
  }

  async function loadAbout() {
    let r;
    try {
      r = await window.electronAPI.getAppInfo();
    } catch {
      r = null;
    }
    const data = r && r.ok && r.data ? r.data : {};
    const version = cleanVersion(data.version) || 'unknown';
    const number = document.getElementById('about-version-number');
    number.textContent = version;
    number.classList.toggle('is-long', version.length > 16);

    const parts = [];
    if (cleanVersion(data.electron)) parts.push('Electron ' + data.electron);
    if (cleanVersion(data.chromium)) parts.push('Chromium ' + data.chromium);
    const word = /^[a-z0-9_]+$/;
    if (typeof data.platform === 'string' && word.test(data.platform)) {
      const system = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[data.platform] || data.platform;
      const arch = typeof data.arch === 'string' && word.test(data.arch) ? ` (${data.arch})` : '';
      parts.push(system + arch);
    }
    const repo = typeof data.repo === 'string' && REPO_LABEL.test(data.repo) ? data.repo : '';
    document.getElementById('about-source-hint').textContent = repo;

    const runtime = document.getElementById('about-runtime');
    runtime.textContent = parts.join(' · ');
    runtime.hidden = parts.length === 0;
  }

  /** The saved server URL, or null when none is set or the state is unreadable. */
  async function currentServer() {
    try {
      const state = await window.electronAPI.getAppState();
      return state.ok ? state.data.serverUrl : null;
    } catch {
      return null;
    }
  }

  async function saveServerUrl() {
    const input   = document.getElementById('server-url-input');
    const errorEl = document.getElementById('server-url-error');
    errorEl.textContent = '';

    const val = input.value.trim();
    if (!val) {
      errorEl.textContent = 'URL cannot be empty';
      return;
    }

    let r;
    try {
      r = await window.electronAPI.setServerUrl(val);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }
    // The main process asks the user. A declined change restores the saved address.
    if (!r.ok && r.error.code === 'cancelled') {
      const saved = await currentServer();
      if (saved !== null) input.value = saved;
      return;
    }
    // Another change is already waiting for an answer.
    if (!r.ok && r.error.code === 'server_change_pending') return;
    if (!r.ok) {
      errorEl.textContent = r.error.code === 'invalid_server_url'
        ? 'Enter a server address that starts with https://.'
        : 'Could not save the server address.';
      return;
    }
    if (r.data.changed) window.Auth.checkSession();
  }

  // ---- Updates ---------------------------------------------------------------

  /** A version the main process sent, or null when it is not a plain version. */
  function cleanVersion(value) {
    if (typeof value !== 'string' || value.length > MAX_UPDATE_VERSION) return null;
    return UPDATE_VERSION.test(value) ? value : null;
  }

  // Keep only the fixed fields; the main process can send anything.
  function cleanUpdateState(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    let percent = null;
    if (typeof s.percent === 'number' && Number.isFinite(s.percent)) {
      percent = Math.min(100, Math.max(0, Math.round(s.percent)));
    }
    return {
      phase: UPDATE_PHASES.has(s.phase) ? s.phase : 'error',
      version: cleanVersion(s.version),
      percent,
      errorCode: UPDATE_ERROR_CODES.has(s.errorCode) ? s.errorCode : null,
      canInstall: s.canInstall === true,
    };
  }

  function isSignedOut() {
    return !!(window.Auth && window.Auth.isSignedIn && !window.Auth.isSignedIn());
  }

  // The button for the current state: { label, run }, or null for none.
  function updateAction(state) {
    if (!state || state.phase === 'unsupported') return null;
    if (state.phase === 'downloading') return { label: 'Downloading…', run: null };
    // The updater drops every action without a sign-in.
    if (isSignedOut()) return null;
    const bridge = window.electronAPI;
    switch (state.phase) {
      case 'checking':
        return { label: 'Checking…', run: null };
      case 'available':
        return state.canInstall
          ? { label: 'Download', run: () => bridge.downloadUpdate(), primary: true }
          : { label: 'Open download page', run: () => bridge.openReleasePage(), primary: true };
      case 'downloaded':
        return state.canInstall
          ? { label: 'Install and restart', run: () => bridge.installUpdate(), primary: true }
          : { label: 'Open download page', run: () => bridge.openReleasePage(), primary: true };
      case 'error':
        return { label: 'Try again', run: () => bridge.checkForUpdates() };
      default:
        return { label: 'Check for updates', run: () => bridge.checkForUpdates() };
    }
  }

  /** The mark icon, its tone and the status text. state is null before the first one. */
  function updateView(state) {
    const view = (icon, tone, text) => ({ icon, tone, text });
    if (!state) return view('info', 'neutral', '');
    const { phase, version, errorCode } = state;
    if (phase === 'unsupported') return view('circle-slash', 'neutral', UPDATE_TEXT.unsupported);
    if (phase === 'downloading') return view('cloud-download', 'accent', UPDATE_TEXT.downloading);
    if (isSignedOut()) return view('info', 'neutral', 'Sign in to check for updates.');
    switch (phase) {
      case 'idle':
        return view('info', 'neutral', UPDATE_TEXT.idle);
      case 'checking':
        return view('spinner', 'neutral', UPDATE_TEXT.checking);
      case 'not-available':
        return view('circle-check', 'success', UPDATE_TEXT[phase]);
      case 'available':
        return view('cloud-download', 'accent',
          version ? `Version ${version} is ready to download.` : UPDATE_TEXT.available);
      case 'downloaded':
        return view('circle-check', 'accent',
          version ? `Version ${version} is ready to install.` : UPDATE_TEXT.downloaded);
      default:
        break;
    }
    if (errorCode === 'signed_out') {
      return view('alert-triangle', 'error',
        'Your server did not accept your sign-in. Sign out, then sign in again.');
    }
    if (errorCode === 'no_release') return view('info', 'neutral', 'Your server has no release yet.');
    const failed = version ? `Could not update to version ${version}.` : UPDATE_TEXT.error;
    return view('alert-triangle', 'error',
      errorCode === 'network' ? failed + ' Check your connection.' : failed);
  }

  // Replaces the glyph only when the icon changes, so it animates once.
  function setMark(mark, name) {
    const old = mark.firstElementChild;
    if (old && old.dataset.icon === name) return;
    const glyph = document.createElement('span');
    glyph.className = old ? 'about-mark-glyph is-entering' : 'about-mark-glyph';
    glyph.dataset.icon = name;
    if (name === 'spinner') {
      const spinner = document.createElement('span');
      spinner.className = 'btn-spinner';
      glyph.appendChild(spinner);
    } else if (window.Icons) {
      glyph.appendChild(window.Icons.icon(name, 'lg'));
    }
    mark.replaceChildren(glyph);
  }

  // Writes the version card from a cleaned state, or null before the first one.
  function paintUpdate(state) {
    const btn = document.getElementById('update-action-btn');
    if (!btn) return;
    const view = updateView(state);
    const mark = document.getElementById('update-mark');
    setMark(mark, view.icon);
    mark.dataset.tone = view.tone;
    const status = document.getElementById('update-status');
    // Set only on a change, so that a screen reader says it once.
    if (status.textContent !== view.text) status.textContent = view.text;

    const downloading = !!state && state.phase === 'downloading';
    const percent = document.getElementById('update-percent');
    const progress = document.getElementById('update-progress');
    const value = downloading && state.percent !== null ? state.percent : 0;
    percent.textContent = downloading ? `${value}%` : '';
    percent.hidden = !downloading;
    progress.value = value;
    progress.hidden = !downloading;

    const signedIn = !isSignedOut();
    const offered = !!state && (state.phase === 'available' || state.phase === 'downloaded');
    const note = document.getElementById('update-note');
    const selfInstall = signedIn && offered && !state.canInstall;
    note.textContent = selfInstall ? 'On this computer, download it and install it yourself.' : '';
    note.hidden = !selfInstall;
    const notes = document.getElementById('update-notes-btn');
    const hasNotes = signedIn && (offered || downloading) && !!state.version;
    notes.hidden = !hasNotes;
    if (hasNotes) notes.setAttribute('aria-label', `What's new in version ${state.version}`);

    // Before the first state the button shows, but it cannot act.
    const action = state ? updateAction(state) : { label: 'Check for updates', run: null };
    btn.hidden = !action;
    btn.disabled = !action || !action.run;
    btn.classList.toggle('is-primary', !!(action && action.primary));
    if (action) btn.textContent = action.label;
  }

  function renderUpdate(raw) {
    _updateGeneration += 1;
    // Another view hid Settings: the pushed states must stop too.
    const panel = document.getElementById('settings');
    if (panel && panel.classList.contains('hidden')) {
      stopUpdate();
      return;
    }
    _updateState = cleanUpdateState(raw);
    paintUpdate(_updateState);
  }

  /** Runs the current button, disabled while it waits, and renders the result. */
  async function runUpdateAction() {
    const btn = document.getElementById('update-action-btn');
    const action = updateAction(_updateState);
    if (!btn || !action || !action.run) return;
    const hadFocus = document.activeElement === btn;
    // A disabled button loses the focus; give it back if nothing else took it.
    const refocus = () => {
      if (hadFocus && document.activeElement === document.body) btn.focus();
    };
    btn.disabled = true;
    const generation = _updateGeneration;
    let r;
    try {
      r = await action.run();
    } catch {
      r = null;
    }
    // A newer state is on screen, or Settings was closed or reopened.
    if (_updateGeneration !== generation) {
      refocus();
      return;
    }
    if (!r || !r.ok) {
      window.UI.toast('Could not reach the updater.', 'error');
      renderUpdate(_updateState);
    } else {
      renderUpdate(r.data && r.data.phase ? r.data : _updateState);
    }
    refocus();
  }

  /** The check that the menu or tray asked for. */
  function checkNow() {
    if (isSignedOut() || !_updateState) return;
    if (['idle', 'not-available', 'error'].includes(_updateState.phase)) runUpdateAction();
  }

  // Subscribes to pushed states, then reads the current one.
  async function loadUpdate() {
    stopUpdate();
    const bridge = window.electronAPI;
    if (bridge && typeof bridge.onUpdateState === 'function') {
      _updateOff = bridge.onUpdateState(renderUpdate);
    }
    const generation = _updateGeneration;
    let r;
    try {
      r = await bridge.getUpdateState();
    } catch {
      r = null;
    }
    // A pushed state arrived while waiting: it is newer than this reply.
    if (_updateGeneration !== generation) return;
    renderUpdate(r && r.ok ? r.data : null);
  }

  // Unsubscribes from pushed states.
  function stopUpdate() {
    if (typeof _updateOff === 'function') {
      try {
        _updateOff();
      } catch {
        // Already gone: nothing to release.
      }
    }
    _updateOff = null;
    // No stale action may run while the next state loads.
    _updateState = null;
    _updateGeneration += 1;
  }

  // ---- Public interface ------------------------------------------------------

  async function show(tab = 'general', { check = false } = {}) {
    // Already open: change the tab only, so that Back still returns to the same view.
    if (!document.getElementById('settings').classList.contains('hidden')) {
      selectTab(tab).focus();
      if (check) checkNow();
      return;
    }
    _returnToFiles = !document.getElementById('file-browser').classList.contains('hidden');
    ['session-status', 'dashboard', 'file-browser', 'history', 'account'].forEach(function (id) {
      document.getElementById(id).classList.add('hidden');
    });
    let data = null;
    try {
      const state = await window.electronAPI.getAppState();
      if (state && state.ok) data = state.data;
    } catch {
      data = null;
    }
    const autoBackupOn = !!(data && data.autoBackup === true);
    _autoBackupSaved = autoBackupOn;
    const notificationsOn = !data || data.notifications !== false;
    _notificationsSaved = notificationsOn;
    const startAtLogin = data && data.startAtLoginSupported ? data.startAtLogin === true : null;
    _startAtLoginSaved = startAtLogin === true;
    const close = data && data.closeActionSupported
      ? { action: data.closeAction === 'quit' ? 'quit' : 'tray', mac: data.platform === 'darwin' }
      : null;
    _closeActionSaved = close ? close.action : 'tray';
    render(autoBackupOn, notificationsOn, startAtLogin, close);
    document.getElementById('server-url-input').value = (data && data.serverUrl) || '';
    document.getElementById('settings').classList.remove('hidden');
    paintUpdate(null);
    selectTab(tab).focus();
    loadAbout();
    await loadUpdate();
    if (check) checkNow();
  }

  /**
   * One-time move of the old renderer setting into the main config.
   * A present key is removed only after the commit; a failed IPC keeps it.
   */
  async function migrateAutoBackup() {
    let data;
    try {
      const state = await window.electronAPI.getAppState();
      if (!state || !state.ok) return;
      data = state.data;
    } catch {
      return;
    }
    if (!data || data.autoBackupMigrated !== false) return;

    let legacy;
    try {
      legacy = localStorage.getItem(LEGACY_AUTO_BACKUP_KEY);
    } catch {
      return;
    }

    try {
      if (legacy === null) {
        await window.electronAPI.setSettings({ autoBackupMigrated: true });
        return;
      }
      const r = await window.electronAPI.setSettings({
        autoBackup: legacy !== 'false',
        autoBackupMigrated: true,
      });
      if (!r || !r.ok) return;
    } catch {
      // The key stays for the next launch.
      return;
    }
    try {
      localStorage.removeItem(LEGACY_AUTO_BACKUP_KEY);
    } catch {
      // A failed remove is harmless: the migrated flag skips the next attempt.
    }
  }

  function hide() {
    stopUpdate();
    document.getElementById('settings').classList.add('hidden');
    // An error card is not "signed out", but it has no session to return to either.
    if (window.Auth && window.Auth.hasSession && !window.Auth.hasSession()) {
      window.Auth.checkSession();
      return;
    }
    const cur = window.Files.getCurrent();
    if (_returnToFiles && cur.folderId != null) {
      window.Files.show(cur.folderId, cur.folderPath, cur.folderName);
    } else {
      window.Dashboard.show();
    }
  }

  window.Settings = { show, hide, migrateAutoBackup };

}());
