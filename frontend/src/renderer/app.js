/**
 * Boot — entry point for the renderer.
 *
 * Waits for the DOM to be ready, then hands off to Auth.
 * All UI logic lives in auth.js (and future feature modules).
 */

'use strict';

(function () {

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', async function () {
      if (window.UpdatePrompt) window.UpdatePrompt.init();
      // The setting must be migrated before the first session check can start a backup.
      try {
        await window.Settings.migrateAutoBackup();
      } finally {
        // A failed migration must not leave the window blank.
        window.Auth.checkSession();
      }
    });
  }

})();
