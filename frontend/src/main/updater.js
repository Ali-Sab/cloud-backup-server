'use strict';

/**
 * Update state machine for the main process.
 * The renderer only asks for fixed actions and receives fixed state:
 * no updater string or path crosses the boundary.
 */

const PHASES = Object.freeze([
  'unsupported', 'idle', 'checking', 'available', 'downloading', 'downloaded',
  'not-available', 'error',
]);

// The mirrored release on the signed-in server.
const FEED_PATH = '/backup/api/releases/files/';
// A version is shown in the renderer, so it may hold only these characters.
const VERSION_RULE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
// A check is allowed from these phases only.
const CHECKABLE = new Set(['idle', 'available', 'not-available', 'error']);
// Only these errnos mean the update feed could not be reached.
const NETWORK_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH',
]);
// Chromium's names for the same failures. A certificate error is not one of them.
const NET_ERROR = /net::ERR_(CONNECTION_[A-Z_]+|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED|NETWORK_ACCESS_DENIED|ADDRESS_UNREACHABLE|TIMED_OUT|EMPTY_RESPONSE|PROXY_CONNECTION_FAILED)\b/;

/**
 * The version in info when it matches /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/, else null.
 * The version is shown in the renderer, so it must not carry any other content.
 */
function safeVersion(info) {
  if (!info || typeof info !== 'object') return null;
  const version = info.version;
  return typeof version === 'string' && VERSION_RULE.test(version) ? version : null;
}

/** A whole percent between 0 and 100; 0 when the value is not a finite number. */
function safePercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * A fixed code for an error (network, signature, checksum, signed_out, no_release
 * or update_failed), never its message.
 */
function errorCodeOf(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const message = err && typeof err.message === 'string' ? err.message : '';
  const text = `${code} ${message}`;
  // A bare 401 can be part of a file name, so the words around it must match.
  if (/HTTP_ERROR_401|\bstatus 401\b|\b401\b.*Unauthorized/.test(text)) return 'signed_out';
  if (/ERR_UPDATER_CHANNEL_FILE_NOT_FOUND/.test(text)) return 'no_release';
  if (/signature/i.test(text)) return 'signature';
  if (/checksum|sha512|sha256/i.test(text)) return 'checksum';
  if (NETWORK_CODES.has(code) || NET_ERROR.test(message)) return 'network';
  return 'update_failed';
}

const UNSUPPORTED_STATE = Object.freeze({
  phase: 'unsupported',
  version: null,
  percent: null,
  errorCode: null,
  canInstall: false,
  currentVersion: '',
  deferred: false,
});

/** One dialog at most. confirm() returns true (go now) or a promise of a boolean. */
function gateInstall({ confirm, run, defer }) {
  let asking = false;
  return () => {
    if (asking) return;
    const answer = confirm();
    if (answer === true) {
      run();
      return;
    }
    asking = true;
    Promise.resolve(answer).then(
      (yes) => {
        asking = false;
        if (yes === true) run(); else defer();
      },
      () => {
        asking = false;
        defer();
      },
    );
  };
}

/**
 * Creates the updater.
 * Options:
 * - autoUpdater: electron-updater's autoUpdater, or null (updates are unsupported).
 * - app: the Electron app object (isPackaged, getVersion).
 * - platform: process.platform by default.
 * - isPackaged: app.isPackaged by default.
 * - send: sends an event to the renderer.
 * - openExternal: opens a URL in the user's browser.
 * - getFeed: returns {serverUrl, token} of the signed-in server, or null.
 * - log: console by default.
 * - allowMacInstall: allows install on macOS; false by default, because the build is unsigned.
 * - confirmInstall: returns true (install now) or a promise of a boolean.
 *
 * Returns { state, check, download, install, updateNow, openReleasePage, start, stop }.
 * The state is { phase, version, percent, errorCode, canInstall, currentVersion, deferred },
 * always a frozen copy.
 */
function createUpdater({
  autoUpdater = null, app, platform = process.platform, isPackaged = app.isPackaged,
  send = () => {}, openExternal = async () => {}, getFeed = () => null, log = console,
  allowMacInstall = false, confirmInstall = () => true,
} = {}) {
  const supported = Boolean(isPackaged && autoUpdater);
  const canInstall = platform === 'win32' || allowMacInstall;
  const currentVersion = supported && app && typeof app.getVersion === 'function'
    ? safeVersion({ version: app.getVersion() }) || ''
    : '';

  let current = supported
    ? { phase: 'idle', version: null, percent: null, errorCode: null, canInstall, currentVersion, deferred: false }
    : { ...UNSUPPORTED_STATE };

  // The server of the last check, and whether "Update" still waits to install.
  let checkedServer = null;
  let installWhenReady = false;

  /** A frozen copy of the state, so a caller cannot change the machine. */
  function state() {
    return Object.freeze({ ...current });
  }

  /** One transition: every send gets its own frozen snapshot. */
  function set(patch) {
    current = { ...current, deferred: false, ...patch };
    send('update-state', Object.freeze({ ...current }));
  }

  /** A fixed error code, never the raw message: it can hold a path. */
  function fail(err) {
    const code = errorCodeOf(err);
    log.error(`[updater] ${code}`);
    installWhenReady = false;
    // No stalled progress bar on an error; the version stays for the message.
    set({ phase: 'error', errorCode: code, percent: null });
  }

  const events = {
    'checking-for-update': () => set({ phase: 'checking', errorCode: null }),
    'update-available': (info) => {
      set({ phase: 'available', version: safeVersion(info), percent: null, errorCode: null });
      if (installWhenReady) download();
    },
    'update-not-available': () => {
      installWhenReady = false;
      set({ phase: 'not-available', version: null, percent: null, errorCode: null });
    },
    'download-progress': (progress) => set({
      phase: 'downloading', percent: safePercent(progress && progress.percent), errorCode: null,
    }),
    'update-downloaded': (info) => {
      set({
        phase: 'downloaded',
        version: safeVersion(info) || current.version,
        percent: 100,
        errorCode: null,
      });
      if (installWhenReady) {
        installWhenReady = false;
        install();
      }
    },
    error: (err) => fail(err),
  };

  /** Asks the feed of the signed-in server. Leaves installWhenReady as it is. */
  function startCheck() {
    if (!supported || !CHECKABLE.has(current.phase)) return;
    const feed = getFeed();
    if (!feed) {
      installWhenReady = false;
      set({ phase: 'error', errorCode: 'signed_out', version: null, percent: null });
      return;
    }
    set({ phase: 'checking', errorCode: null });
    try {
      autoUpdater.setFeedURL({ provider: 'generic', url: feed.serverUrl + FEED_PATH });
      autoUpdater.requestHeaders = { Authorization: 'Bearer ' + feed.token };
      checkedServer = feed.serverUrl;
      const pending = autoUpdater.checkForUpdates();
      if (pending && typeof pending.then === 'function') {
        pending.then((result) => {
          if (result !== null) return;
          installWhenReady = false;
          // A null result leaves the phase as it was: the user can retry.
          if (current.phase === 'checking') {
            set({ phase: 'not-available', version: null, percent: null, errorCode: null });
          }
        }, (err) => fail(err));
      }
    } catch (err) {
      fail(err);
    }
  }

  function check() {
    if (!supported || !CHECKABLE.has(current.phase)) return state();
    installWhenReady = false;
    startCheck();
    return state();
  }

  /**
   * True while the app is still on the server that was checked. A token must never
   * go to another server, so a change drops the offer and the header.
   */
  function sameFeed() {
    const feed = getFeed();
    if (!feed || feed.serverUrl !== checkedServer) {
      autoUpdater.requestHeaders = null;
      installWhenReady = false;
      set({ phase: 'idle', version: null, percent: null, errorCode: null });
      return false;
    }
    // The token can change on the same server, for example after a new sign-in.
    autoUpdater.requestHeaders = { Authorization: 'Bearer ' + feed.token };
    return true;
  }

  function download() {
    // A download needs an offered update and an install this platform allows.
    if (!supported || current.phase !== 'available' || !current.canInstall) return state();
    if (!sameFeed()) return state();
    set({ phase: 'downloading', percent: 0, errorCode: null });
    try {
      const pending = autoUpdater.downloadUpdate();
      if (pending && typeof pending.catch === 'function') pending.catch((err) => fail(err));
    } catch (err) {
      fail(err);
    }
    return state();
  }

  function runInstall() {
    // Checked again: the answer to the question can come much later.
    if (current.phase !== 'downloaded' || !current.canInstall || !sameFeed()) return;
    try {
      // Silent: an update must not open the setup wizard again. Then start the app.
      autoUpdater.quitAndInstall(true, true);
    } catch (err) {
      fail(err);
    }
  }

  const gated = gateInstall({
    confirm: confirmInstall,
    run: runInstall,
    defer: () => { if (current.phase === 'downloaded') set({ deferred: true }); },
  });

  function install() {
    // Install only a completed download, never one the renderer claims.
    if (!supported || current.phase !== 'downloaded' || !current.canInstall) return state();
    if (!sameFeed()) return state();
    if (current.deferred) set({ deferred: false });
    gated();
    return state();
  }

  /** Downloads and installs what the server has now, not what an old offer named. */
  function updateNow() {
    if (!supported) return state();
    if (!current.canInstall) return openReleasePage();
    if (current.phase === 'downloaded') return install();
    // Set before the check: its events can fire at once.
    installWhenReady = true;
    if (current.phase !== 'checking' && current.phase !== 'downloading') startCheck();
    return state();
  }

  function openReleasePage() {
    const feed = getFeed();
    if (!feed) return state();
    try {
      // The web page has the download buttons and asks for sign-in if needed.
      const pending = openExternal(feed.serverUrl + '/backup/');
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
    // No blockmap files and no multi-range requests to the server.
    autoUpdater.disableDifferentialDownload = true;
    autoUpdater.disableWebInstaller = true;
    for (const [name, handler] of Object.entries(events)) autoUpdater.on(name, handler);
    return true;
  }

  function stop() {
    if (!supported) return;
    for (const [name, handler] of Object.entries(events)) autoUpdater.removeListener(name, handler);
  }

  return { state, check, download, install, updateNow, openReleasePage, start, stop };
}

module.exports = {
  createUpdater, gateInstall, errorCodeOf, safeVersion, VERSION_RULE, safePercent, PHASES, FEED_PATH, UNSUPPORTED_STATE,
};
