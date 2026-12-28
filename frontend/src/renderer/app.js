/**
 * Boot — entry point for the renderer.
 *
 * Waits for the DOM to be ready, then hands off to Auth.
 * All UI logic lives in auth.js (and future feature modules).
 */

'use strict';

(function () {

  // Opens the page that the menu or tray asked for.
  async function openPending() {
    const r = await window.electronAPI.takeNavigation();
    if (!r || !r.ok || !r.data) return;
    // A dialog stays on top; the request is dropped.
    if (document.querySelector('.modal-overlay, dialog[open]')) return;
    window.Settings.show(r.data.page === 'about' ? 'about' : 'general', { check: r.data.check === true });
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', async function () {
      const bridge = window.electronAPI;
      const canNavigate = !!(bridge && typeof bridge.onNavigate === 'function');
      let booted = false;
      // Before the session check ends, the boot itself takes the request.
      if (canNavigate) bridge.onNavigate(() => { if (booted) openPending(); });
      if (window.UpdatePrompt) window.UpdatePrompt.init();
      // The setting must be migrated before the first session check can start a backup.
      try {
        await window.Settings.migrateAutoBackup();
      } finally {
        // A failed migration must not leave the window blank.
        await window.Auth.checkSession();
        booted = true;
        if (canNavigate) await openPending();
      }
    });
  }

})();
