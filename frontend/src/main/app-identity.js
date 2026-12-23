'use strict';

/**
 * The installed app's identity. electron-builder reads the same values from
 * package.json, and the data folder is pinned so a product name never moves it.
 */

const path = require('path');

const APP_ID = 'io.github.alisab.cloudbackup';
const PRODUCT_NAME = 'Cloud Backup';
const USER_DATA_NAME = 'cloud-backup-client';

// Points userData at <appData>/cloud-backup-client and returns the folder.
function pinUserDataPath(app, pathModule = path) {
  const dir = pathModule.join(app.getPath('appData'), USER_DATA_NAME);
  app.setPath('userData', dir);
  return dir;
}

module.exports = { APP_ID, PRODUCT_NAME, USER_DATA_NAME, pinUserDataPath };
