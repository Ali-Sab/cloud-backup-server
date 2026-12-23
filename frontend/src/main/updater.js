'use strict';

/**
 * Update state machine for the main process.
 * The renderer only asks for fixed actions and receives fixed state:
 * no updater string or path crosses the boundary.
 */

const RELEASES_URL = 'https://github.com/Ali-Sab/cloud-backup-server/releases/latest';
const PHASES = Object.freeze([
  'unsupported', 'idle', 'checking', 'available', 'downloading', 'downloaded',
  'not-available', 'error',
]);

// A version is shown in the renderer, so it may hold only these characters.
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
const MAX_VERSION = 64;
// A check is allowed from these phases only.
const CHECKABLE = new Set(['idle', 'available', 'not-available', 'error']);
// Only these errnos mean the update feed could not be reached.
const NETWORK_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH',
]);

/**
 * The version in info when it matches /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/, else null.
 * The version is shown in the renderer, so it must not carry any other content.
 */
function safeVersion(info) {
  if (!info || typeof info !== 'object') return null;
  const version = info.version;
  if (typeof version !== 'string' || version.length > MAX_VERSION) return null;
  return VERSION.test(version) ? version : null;
}

/** A whole percent between 0 and 100; 0 when the value is not a finite number. */
function safePercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** A fixed code for an error (network, signature, checksum or update_failed), never its message. */
function errorCodeOf(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const message = err && typeof err.message === 'string' ? err.message : '';
  const text = `${code} ${message}`;
  if (/signature/i.test(text)) return 'signature';
  if (/checksum|sha512|sha256/i.test(text)) return 'checksum';
  if (NETWORK_CODES.has(code)) return 'network';
  return 'update_failed';
}

const UNSUPPORTED_STATE = Object.freeze({
  phase: 'unsupported',
  version: null,
  percent: null,
  errorCode: null,
  canInstall: false,
  currentVersion: '',
});

/**
 * Creates the updater.
 * Options:
 * - autoUpdater: electron-updater's autoUpdater, or null (updates are unsupported).
 * - app: the Electron app object (isPackaged, getVersion).
 * - platform: process.platform by default.
 * - isPackaged: app.isPackaged by default.
 * - send: sends an event to the renderer.
 * - openExternal: opens a URL in the user's browser.
 * - releasesUrl: the release page; a constant by default.
 * - log: console by default.
 * - allowMacInstall: allows install on macOS; false by default, because the build is unsigned.
 *
 * Returns { state, check, download, install, openReleasePage, start, stop }.
 * The state is { phase, version, percent, errorCode, canInstall, currentVersion },
 * always a frozen copy.
 */
function createUpdater({
  autoUpdater = null, app, platform = process.platform, isPackaged = app.isPackaged,
  send = () => {}, openExternal = async () => {}, releasesUrl = RELEASES_URL, log = console,
  allowMacInstall = false,
} = {}) {
  const supported = Boolean(isPackaged && autoUpdater);
  const canInstall = platform === 'win32' || allowMacInstall;
  const currentVersion = supported && app && typeof app.getVersion === 'function'
    ? safeVersion({ version: app.getVersion() }) || ''
    : '';

  let current = supported
    ? { phase: 'idle', version: null, percent: null, errorCode: null, canInstall, currentVersion }
    : { ...UNSUPPORTED_STATE };

  /** A frozen copy of the state, so a caller cannot change the machine. */
  function state() {
    return Object.freeze({ ...current });
  }

  /** One transition: every send gets its own frozen snapshot. */
  function set(patch) {
    current = { ...current, ...patch };
    send('update-state', Object.freeze({ ...current }));
  }

  /** A fixed error code, never the raw message: it can hold a path. */
  function fail(err) {
    const code = errorCodeOf(err);
    log.error(`[updater] ${code}`);
    // No stalled progress bar on an error; the version stays for the message.
    set({ phase: 'error', errorCode: code, percent: null });
  }

  const events = {
    'checking-for-update': () => set({ phase: 'checking', errorCode: null }),
    'update-available': (info) => set({
      phase: 'available', version: safeVersion(info), percent: null, errorCode: null,
    }),
    'update-not-available': () => set({
      phase: 'not-available', version: null, percent: null, errorCode: null,
    }),
    'download-progress': (progress) => set({
      phase: 'downloading', percent: safePercent(progress && progress.percent), errorCode: null,
    }),
    'update-downloaded': (info) => set({
      phase: 'downloaded',
      version: safeVersion(info) || current.version,
      percent: 100,
      errorCode: null,
    }),
    error: (err) => fail(err),
  };

  function check() {
    if (!supported || !CHECKABLE.has(current.phase)) return state();
    set({ phase: 'checking', errorCode: null });
    try {
      const pending = autoUpdater.checkForUpdates();
      if (pending && typeof pending.then === 'function') {
        pending.then((result) => {
          // A null result leaves the phase as it was: the user can retry.
          if (result === null && current.phase === 'checking') {
            set({ phase: 'not-available', version: null, percent: null, errorCode: null });
          }
        }, (err) => fail(err));
      }
    } catch (err) {
      fail(err);
    }
    return state();
  }

  function download() {
    // A download needs an offered update and an install this platform allows.
    if (!supported || current.phase !== 'available' || !current.canInstall) return state();
    set({ phase: 'downloading', percent: 0, errorCode: null });
    try {
      const pending = autoUpdater.downloadUpdate();
      if (pending && typeof pending.catch === 'function') pending.catch((err) => fail(err));
    } catch (err) {
      fail(err);
    }
    return state();
  }

  function install() {
    // Install only a completed download, never one the renderer claims.
    if (!supported || current.phase !== 'downloaded' || !current.canInstall) return state();
    try {
      autoUpdater.quitAndInstall(false, true);
    } catch (err) {
      fail(err);
    }
    return state();
  }

  function openReleasePage() {
    try {
      const pending = openExternal(releasesUrl);
      if (pending && typeof pending.catch === 'function') pending.catch((err) => fail(err));
    } catch (err) {
      fail(err);
    }
    return state();
  }

  function start() {
    if (!supported) return false;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    for (const [name, handler] of Object.entries(events)) autoUpdater.on(name, handler);
    return true;
  }

  function stop() {
    if (!supported) return;
    for (const [name, handler] of Object.entries(events)) autoUpdater.removeListener(name, handler);
  }

  return { state, check, download, install, openReleasePage, start, stop };
}

module.exports = {
  createUpdater, errorCodeOf, safeVersion, safePercent, PHASES, RELEASES_URL, UNSUPPORTED_STATE,
};
