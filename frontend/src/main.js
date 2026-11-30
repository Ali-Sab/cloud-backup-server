'use strict';

const electron = require('electron');
const path = require('path');

if (!electron.app.isPackaged && process.env.NODE_ENV === 'development') {
  require('electron-reload')(__dirname, {
    electron: path.join(__dirname, '..', 'node_modules', '.bin', 'electron'),
  });
}

require('./main/app').startApp(electron).catch((err) => {
  console.error('[main] start failed:', err && (err.code || err.name));
  electron.app.quit();
});
