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

  const STORAGE_KEYS = {
    theme: 'theme',
  };

  let _returnToFiles = false;
  // The last auto-backup value the main process confirmed, for rollback on a failed write.
  let _autoBackupSaved = false;
  let _notificationsSaved = true;
  let _startAtLoginSaved = false;

  function getPref(key, defaultVal) {
    try { return localStorage.getItem(key) ?? defaultVal; } catch { return defaultVal; }
  }
  function setPref(key, val) {
    try { localStorage.setItem(key, val); } catch {}
  }

  // ---- Render ----------------------------------------------------------------

  // startAtLogin is null where the system has no support.
  function render(autoBackupOn, notificationsOn, startAtLogin) {
    const el = document.getElementById('settings');

    const currentTheme = getPref(STORAGE_KEYS.theme, 'dark');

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
              <span class="settings-row-hint">Dark or light color scheme</span>
            </div>
            <div class="settings-toggle-group" role="group" aria-label="Theme">
              <button class="settings-toggle-btn ${currentTheme !== 'light' ? 'active' : ''}" data-theme="dark" id="theme-dark-btn">Dark</button>
              <button class="settings-toggle-btn ${currentTheme === 'light' ? 'active' : ''}" data-theme="light" id="theme-light-btn">Light</button>
            </div>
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
      </div>
    `;

    document.getElementById('settings-close-btn').addEventListener('click', hide);
    document.getElementById('theme-dark-btn').addEventListener('click', function () { applyTheme('dark'); });
    document.getElementById('theme-light-btn').addEventListener('click', function () { applyTheme('light'); });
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
  }

  function applyTheme(theme) {
    if (theme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    setPref(STORAGE_KEYS.theme, theme);

    // Keep the header theme toggle button in sync.
    const headerBtn = document.getElementById('theme-toggle-btn');
    if (headerBtn) {
      if (window.Icons) window.Icons.setButtonIcon(headerBtn, theme === 'light' ? 'sun' : 'moon', 'lg');
      else headerBtn.textContent = theme === 'light' ? '☀️' : '🌙';
    }

    // Re-render the toggle buttons to reflect new active state.
    const darkBtn  = document.getElementById('theme-dark-btn');
    const lightBtn = document.getElementById('theme-light-btn');
    if (darkBtn)  darkBtn.classList.toggle('active', theme !== 'light');
    if (lightBtn) lightBtn.classList.toggle('active', theme === 'light');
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
