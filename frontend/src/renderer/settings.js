/**
 * Settings panel — appearance, notifications, server configuration.
 *
 * Depends on: ui.js (window.UI), auth.js (window.Auth)
 *
 * The server URL is read from and written to the main process only. It is
 * set with .value, never as HTML.
 *
 * Exposes: window.Settings = { show, hide, migrateAutoBackup }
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
    downloading: 'Downloading the update…',
    downloaded: 'The update is ready to install.',
    'not-available': 'Cloud Backup is up to date.',
    error: 'Could not check for updates.',
  };
  // A version is shown as text, so it may hold only these characters.
  const UPDATE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
  const MAX_UPDATE_VERSION = 64;
  // The fixed error codes the main process can send.
  const UPDATE_ERROR_CODES = new Set(['network', 'signature', 'checksum', 'signed_out', 'no_release', 'update_failed']);

  let _returnToFiles = false;
  // The last auto-backup value the main process confirmed, for rollback on a failed write.
  let _autoBackupSaved = false;
  let _notificationsSaved = true;
  let _startAtLoginSaved = false;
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

  // startAtLogin is null where the system has no support.
  function render(autoBackupOn, notificationsOn, startAtLogin) {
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

        <section class="settings-section">
          <h3 class="settings-section-title">Updates</h3>
          <div class="settings-row settings-row--column">
            <div class="settings-row-label">
              <span id="update-title">Cloud Backup</span>
              <span class="settings-row-hint" id="update-status" role="status" aria-live="polite"></span>
            </div>
            <button id="update-action-btn" class="settings-save-btn" type="button" disabled>Check for updates</button>
          </div>
        </section>
      </div>
    `;

    document.getElementById('settings-close-btn').addEventListener('click', hide);
    document.getElementById('theme-open-btn').addEventListener('click', function () {
      if (window.ThemePicker) window.ThemePicker.open();
    });
    document.getElementById('notifications-toggle').addEventListener('change', async function (e) {
      const toggle = e.target;
      const wanted = toggle.checked;
      let r;
      try {
        r = await window.electronAPI.setSettings({ notifications: wanted });
      } catch {
        r = { ok: false, error: { code: 'internal_error' } };
      }
      if (!r || !r.ok) {
        toggle.checked = _notificationsSaved;
        window.UI.toast('Could not save the setting.', 'error');
        return;
      }
      _notificationsSaved = wanted;
    });
    document.getElementById('auto-backup-toggle').addEventListener('change', async function (e) {
      const toggle = e.target;
      const wanted = toggle.checked;
      let r;
      try {
        r = await window.electronAPI.setSettings({ autoBackup: wanted });
      } catch {
        r = { ok: false, error: { code: 'internal_error' } };
      }
      if (!r || !r.ok) {
        // Show the saved value again: the write never reached the main process.
        toggle.checked = _autoBackupSaved;
        window.UI.toast('Could not save the setting.', 'error');
        return;
      }
      _autoBackupSaved = wanted;
    });
    if (startAtLogin !== null) {
      document.getElementById('start-at-login-toggle').addEventListener('change', async function (e) {
        const toggle = e.target;
        const wanted = toggle.checked;
        let r;
        try {
          r = await window.electronAPI.setSettings({ startAtLogin: wanted });
        } catch {
          r = { ok: false, error: { code: 'internal_error' } };
        }
        if (!r || !r.ok) {
          toggle.checked = _startAtLoginSaved;
          window.UI.toast('Could not save the setting.', 'error');
          return;
        }
        _startAtLoginSaved = wanted;
      });
    }
    document.getElementById('server-url-save-btn').addEventListener('click', saveServerUrl);
    document.getElementById('update-action-btn').addEventListener('click', runUpdateAction);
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
      currentVersion: cleanVersion(s.currentVersion) || '',
    };
  }

  // The button for the current state: { label, run }, or null for none.
  function updateAction(state) {
    if (!state) return null;
    const bridge = window.electronAPI;
    switch (state.phase) {
      case 'unsupported':
        return null;
      case 'checking':
        return { label: 'Checking…', run: null };
      case 'downloading':
        return { label: 'Downloading…', run: null };
      case 'available':
        return state.canInstall
          ? { label: 'Download', run: () => bridge.downloadUpdate() }
          : { label: 'Open download page', run: () => bridge.openReleasePage() };
      case 'downloaded':
        return state.canInstall
          ? { label: 'Install and restart', run: () => bridge.installUpdate() }
          : { label: 'Open download page', run: () => bridge.openReleasePage() };
      case 'error':
        return { label: 'Try again', run: () => bridge.checkForUpdates() };
      default:
        return { label: 'Check for updates', run: () => bridge.checkForUpdates() };
    }
  }

  /** The hint under the title: the phase text, plus the version or progress. */
  function updateStatusText(state) {
    if (state.phase === 'error' && state.errorCode === 'signed_out') {
      return 'Sign in to check for updates.';
    }
    if (state.phase === 'error' && state.errorCode === 'no_release') {
      return 'Your server has no release yet.';
    }
    if (state.phase === 'downloading') {
      return `Downloading… ${state.percent === null ? 0 : state.percent}%`;
    }
    let text = UPDATE_TEXT[state.phase] || UPDATE_TEXT.error;
    if (state.version && (state.phase === 'available' || state.phase === 'downloaded')) {
      const verb = state.phase === 'available' ? 'download' : 'install';
      text += ` Version ${state.version} is ready to ${verb}.`;
    }
    if (state.phase === 'error' && state.errorCode === 'network') {
      text += ' Check your connection.';
    }
    return text;
  }

  // Writes the title, status and button from a state.
  function renderUpdate(raw) {
    _updateGeneration += 1;
    // Another view hid Settings: the pushed states must stop too.
    const panel = document.getElementById('settings');
    if (panel && panel.classList.contains('hidden')) {
      stopUpdate();
      return;
    }
    const state = cleanUpdateState(raw);
    _updateState = state;
    const title = document.getElementById('update-title');
    const status = document.getElementById('update-status');
    const btn = document.getElementById('update-action-btn');
    if (title) {
      title.textContent = 'Cloud Backup' + (state.currentVersion ? ' ' + state.currentVersion : '');
    }
    if (status) status.textContent = updateStatusText(state);
    if (!btn) return;
    const action = updateAction(state);
    if (!action) {
      btn.hidden = true;
      btn.disabled = true;
      return;
    }
    btn.hidden = false;
    btn.textContent = action.label;
    btn.disabled = !action.run;
  }

  /** Runs the current button, disabled while it waits, and renders the result. */
  async function runUpdateAction() {
    const btn = document.getElementById('update-action-btn');
    const action = updateAction(_updateState);
    if (!btn || !action || !action.run) return;
    btn.disabled = true;
    const generation = _updateGeneration;
    let r;
    try {
      r = await action.run();
    } catch {
      r = null;
    }
    // Settings was closed or reopened: this result belongs to an older view.
    if (_updateGeneration !== generation) return;
    if (!r || !r.ok) {
      window.UI.toast('Could not reach the updater.', 'error');
      renderUpdate(_updateState);
      return;
    }
    renderUpdate(r.data && r.data.phase ? r.data : _updateState);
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

  async function show() {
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
    render(autoBackupOn, notificationsOn, startAtLogin);
    document.getElementById('server-url-input').value = (data && data.serverUrl) || '';
    document.getElementById('settings').classList.remove('hidden');
    loadUpdate();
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
    const cur = window.Files.getCurrent();
    if (_returnToFiles && cur.folderId != null) {
      window.Files.show(cur.folderId, cur.folderPath, cur.folderName);
    } else {
      window.Dashboard.show();
    }
  }

  window.Settings = { show, hide, migrateAutoBackup };

}());
