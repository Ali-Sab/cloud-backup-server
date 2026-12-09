'use strict';

const { trayTooltipText } = require('../renderer/folder-state-text');

/**
 * Keeps the tray tooltip in step with the scheduler, through the same
 * mapping the dashboard card uses. deps:
 *   getSnapshot: () => scheduler snapshot or null
 *   nameOf:      (folderId) => display name (config local path segment)
 *   applyTooltip:(text) => void; may throw when no tray host exists
 */
function createTrayStatus({ getSnapshot, nameOf, applyTooltip }) {
  let lastText = 'Cloud Backup';
  function update() {
    let snapshot = null;
    try { snapshot = getSnapshot(); } catch (err) { snapshot = null; }
    lastText = trayTooltipText(snapshot, nameOf);
    try { applyTooltip(lastText); } catch (err) { /* no tray host */ }
    return lastText;
  }
  return { update, text: () => lastText };
}

module.exports = { createTrayStatus };
