'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** @typedef {{serverUrl:string|null, folders:Object<string,{localPath:string}>, autoBackup:boolean, startAtLogin:boolean}} AppConfig */
const DEFAULT_CONFIG = Object.freeze({
  serverUrl: null,
  folders: Object.freeze({}),
  autoBackup: true,
  startAtLogin: false,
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

function defaults() {
  return { serverUrl: null, folders: Object.create(null), autoBackup: true, startAtLogin: false };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Sync. Returns a new, mutable AppConfig. */
function loadConfig(filePath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return defaults();
  }
  if (!isPlainObject(raw)) return defaults();

  const cfg = defaults();
  try {
    cfg.serverUrl = normalizeServerUrl(raw.serverUrl);
  } catch (err) {
    cfg.serverUrl = null;
  }

  if (isPlainObject(raw.folders)) {
    for (const key of Object.keys(raw.folders)) {
      const value = raw.folders[key];
      if (!FOLDER_KEY.test(key) || !Number.isSafeInteger(Number(key))) continue;
      if (!isPlainObject(value)) continue;
      const localPath = value.localPath;
      if (typeof localPath !== 'string' || localPath === '' || !path.isAbsolute(localPath)) continue;
      cfg.folders[key] = { localPath };
    }
  }

  if (typeof raw.autoBackup === 'boolean') cfg.autoBackup = raw.autoBackup;
  if (typeof raw.startAtLogin === 'boolean') cfg.startAtLogin = raw.startAtLogin;
  return cfg;
}

/** Sync. Atomic write. */
function saveConfig(filePath, cfg) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (rmErr) {
      // Keep the original error.
    }
    throw err;
  }
}

module.exports = { normalizeServerUrl, loadConfig, saveConfig, DEFAULT_CONFIG };
