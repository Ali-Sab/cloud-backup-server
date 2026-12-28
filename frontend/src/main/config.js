'use strict';

const fs = require('fs');
const path = require('path');
const { isPlainObject, writeFileAtomic } = require('./file-util');
const { isUploadablePath } = require('./paths');
const { VERSION_RULE } = require('./updater');

/**
 * @typedef {{serverUrl:string|null, account:{id:string, name:string}|null,
 *   folders:Object<string,{localPath:string, skipped?:string[]}>,
 *   autoBackup:boolean, autoBackupMigrated:boolean, startAtLogin:boolean,
 *   notifications:boolean, closeAction:'tray'|'quit', updatePrompt:{skip:string|null,
 *   later:{version:string, at:number}|null}}} AppConfig
 */
// The server's account ID: 32 lowercase hex characters.
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const MAX_SKIPPED_PER_FOLDER = 500;
const CLOSE_ACTIONS = Object.freeze(['tray', 'quit']);
const DEFAULT_CONFIG = Object.freeze({
  serverUrl: null,
  account: null,
  folders: Object.freeze({}),
  autoBackup: true,
  autoBackupMigrated: false,
  startAtLogin: false,
  notifications: true,
  closeAction: 'tray',
  updatePrompt: Object.freeze({ skip: null, later: null }),
});

const FOLDER_KEY = /^[1-9][0-9]*$/;

/** Returns the origin. Throws Error('invalid_server_url'). */
function normalizeServerUrl(input) {
  if (typeof input !== 'string') throw new Error('invalid_server_url');
  const s = input.trim();
  if (s.includes('?') || s.includes('#')) throw new Error('invalid_server_url');
  let u;
  try {
    u = new URL(s);
  } catch (err) {
    throw new Error('invalid_server_url');
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  const protocolOk = u.protocol === 'https:' || (u.protocol === 'http:' && local);
  if (!protocolOk || u.username || u.password || u.pathname !== '/') {
    throw new Error('invalid_server_url');
  }
  return u.origin;
}

// The message is fixed, so no path or parser text reaches a log or the page.
function configUnreadable() {
  return Object.assign(new Error('config_unreadable'), { code: 'config_unreadable' });
}

function defaults() {
  return {
    ...DEFAULT_CONFIG,
    folders: Object.create(null),
    updatePrompt: { ...DEFAULT_CONFIG.updatePrompt },
  };
}

function isUpdateVersion(value) {
  return typeof value === 'string' && VERSION_RULE.test(value);
}

/** Sync. Returns a new, mutable AppConfig. A missing file gives the defaults; a damaged one throws. */
function loadConfig(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return defaults();
    throw configUnreadable();
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw configUnreadable();
  }
  if (!isPlainObject(raw)) throw configUnreadable();

  const cfg = defaults();
  try {
    cfg.serverUrl = normalizeServerUrl(raw.serverUrl);
  } catch (err) {
    cfg.serverUrl = null;
  }

  const account = raw.account;
  if (isPlainObject(account) && typeof account.id === 'string' && ACCOUNT_ID.test(account.id)
    && typeof account.name === 'string' && account.name !== '') {
    cfg.account = { id: account.id, name: account.name };
  }

  if (isPlainObject(raw.folders)) {
    for (const key of Object.keys(raw.folders)) {
      const value = raw.folders[key];
      if (!FOLDER_KEY.test(key) || !Number.isSafeInteger(Number(key))) continue;
      if (!isPlainObject(value)) continue;
      const localPath = value.localPath;
      if (typeof localPath !== 'string' || localPath === '' || !path.isAbsolute(localPath)) continue;
      const skipped = value.skipped;
      const valid = Array.isArray(skipped) && skipped.length > 0
        && skipped.length <= MAX_SKIPPED_PER_FOLDER
        && skipped.every((p) => typeof p === 'string' && isUploadablePath(p));
      cfg.folders[key] = valid ? { localPath, skipped: skipped.slice() } : { localPath };
    }
  }

  if (typeof raw.autoBackup === 'boolean') cfg.autoBackup = raw.autoBackup;
  if (typeof raw.autoBackupMigrated === 'boolean') cfg.autoBackupMigrated = raw.autoBackupMigrated;
  if (typeof raw.startAtLogin === 'boolean') cfg.startAtLogin = raw.startAtLogin;
  if (typeof raw.notifications === 'boolean') cfg.notifications = raw.notifications;
  if (CLOSE_ACTIONS.includes(raw.closeAction)) cfg.closeAction = raw.closeAction;
  if (isPlainObject(raw.updatePrompt)) {
    const { skip, later } = raw.updatePrompt;
    if (isUpdateVersion(skip)) cfg.updatePrompt.skip = skip;
    if (isPlainObject(later) && isUpdateVersion(later.version)
      && Number.isFinite(later.at) && later.at >= 0) {
      cfg.updatePrompt.later = { version: later.version, at: later.at };
    }
  }
  return cfg;
}

/** Sync. Atomic write. */
function saveConfig(filePath, cfg) {
  writeFileAtomic(filePath, JSON.stringify(cfg, null, 2));
}

module.exports = {
  normalizeServerUrl,
  loadConfig,
  saveConfig,
  DEFAULT_CONFIG,
  CLOSE_ACTIONS,
  defaults,
  ACCOUNT_ID,
  MAX_SKIPPED_PER_FOLDER,
};
