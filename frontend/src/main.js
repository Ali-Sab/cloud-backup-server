'use strict';

const electron = require('electron');
const path = require('path');
const { pinUserDataPath } = require('./main/app-identity');

// First, so every later read of userData gets the pinned folder.
pinUserDataPath(electron.app);

if (!electron.app.isPackaged && process.env.NODE_ENV === 'development') {
  require('electron-reload')(__dirname, {
    electron: path.join(__dirname, '..', 'node_modules', '.bin', 'electron'),
  });
}

// Must run before the app is ready.
require('./main/app-scheme').registerSchemes(electron.protocol);

// The shipped app keeps running after the window closes: the tray is the way
// back in, and auto-backup runs with no window. The harness overrides this.
require('./main/app').startApp(electron, {
  keepAlive: true,
  // The login entry passes this flag.
  startHidden: process.argv.includes('--hidden'),
  electronUpdater: require('electron-updater'),
}).catch((err) => {
  console.error('[main] start failed:', err && (err.code || err.name));
  electron.app.quit();
});
