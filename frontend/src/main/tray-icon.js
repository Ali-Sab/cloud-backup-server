'use strict';

/**
 * The tray icon and its menu. The app keeps running after the window closes, so
 * the user needs a way back in and a way out.
 *
 * A headless test host may have no tray host at all. Creation must never throw,
 * because the app still runs without a tray (the window close then quits).
 *
 * deps: { electron, icon, tooltip, onOpen, onQuit }
 */
function createTray({ electron, icon, tooltip, onOpen, onQuit }) {
  try {
    const { Tray, Menu } = electron || {};
    if (typeof Tray !== 'function' || !Menu || typeof Menu.buildFromTemplate !== 'function') {
      return null;
    }
    const tray = new Tray(icon);
    if (typeof tooltip === 'string' && tooltip) tray.setToolTip(tooltip);
    const open = () => {
      if (typeof onOpen === 'function') onOpen();
    };
    const quit = () => {
      if (typeof onQuit === 'function') onQuit();
    };
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Cloud Backup', click: open },
      { type: 'separator' },
      { label: 'Quit', click: quit },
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
