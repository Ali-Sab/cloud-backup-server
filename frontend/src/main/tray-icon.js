'use strict';

/**
 * The tray icon and its menu. The app keeps running after the window closes, so
 * the user needs a way back in and a way out.
 *
 * A headless test host may have no tray host at all. Creation must never throw,
 * because the app still runs without a tray (the window close then quits).
 *
 * deps: { electron, icon, tooltip, onOpen, onCheckUpdates, onSettings, onAbout, onQuit }
 */
function createTray({
  electron, icon, tooltip, onOpen, onCheckUpdates, onSettings, onAbout, onQuit,
}) {
  try {
    const { Tray, Menu } = electron || {};
    if (typeof Tray !== 'function' || !Menu || typeof Menu.buildFromTemplate !== 'function') {
      return null;
    }
    const tray = new Tray(icon);
    if (typeof tooltip === 'string' && tooltip) tray.setToolTip(tooltip);
    const call = (handler) => () => {
      if (typeof handler === 'function') handler();
    };
    const open = call(onOpen);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Cloud Backup', click: open },
      { type: 'separator' },
      { label: 'Check for Updates…', click: call(onCheckUpdates) },
      { label: 'Settings…', click: call(onSettings) },
      { label: 'About Cloud Backup', click: call(onAbout) },
      { type: 'separator' },
      { label: 'Quit', click: call(onQuit) },
    ]));
    // A left click is the common way to ask for the window again.
    if (typeof tray.on === 'function') tray.on('click', open);
    return tray;
  } catch (err) {
    // No tray host, a bad icon or a platform refusal: run without a tray.
    return null;
  }
}

module.exports = { createTray };
