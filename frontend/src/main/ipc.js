'use strict';

/**
 * IPC surface between the main process and the renderer.
 * The preload file writes these channel strings itself, because a sandboxed preload
 * cannot load local modules. A test compares them with this file.
 */

const { EngineError, TransportError, AppError } = require('./errors');
const { SignInError } = require('./signin');
const { isPlainObject } = require('./file-util');
const { toId } = require('./engine-common');
const { UNSUPPORTED_STATE } = require('./updater');
const { appInfo, linkUrl, releaseNotesUrl } = require('./app-info');
const { BACKGROUNDS } = require('./window-state');

const CHANNELS = Object.freeze({
  getAppState: 'app:get-state',
  setServerUrl: 'server:set-url',
  signIn: 'auth:sign-in',
  cancelSignIn: 'auth:cancel-sign-in',
  signOut: 'auth:sign-out',
  apiRequest: 'api:request',
  selectDirectory: 'folders:select-directory',
  linkFolder: 'folders:link',
  unlinkFolder: 'folders:unlink',
  getFolderLinks: 'folders:links',
  exclusionsPreview: 'exclusions:preview',
  setSkipFile: 'folders:skip',
  readDirectory: 'local:read-directory',
  openFile: 'local:open',
  readFilePreview: 'local:preview',
  backupFolder: 'engine:backup-folder',
  backupFile: 'engine:backup-file',
  moveToCloudOnly: 'engine:move-to-cloud-only',
  restoreVersion: 'engine:restore',
  cancelRestore: 'engine:cancel-restore',
  localStatus: 'engine:local-status',
  readServerPreview: 'engine:server-preview',
  openMedia: 'media:open',
  closeMedia: 'media:close',
  setSettings: 'settings:set',
  getSchedulerState: 'scheduler:state',
  downloadAll: 'download:start',
  downloadList: 'download:list',
  cancelDownload: 'download:cancel',
  getDownload: 'download:state',
  changesGet: 'changes:get',
  changesRefresh: 'changes:refresh',
  getUpdateState: 'updates:get-state',
  checkForUpdates: 'updates:check',
  downloadUpdate: 'updates:download',
  installUpdate: 'updates:install',
  openReleasePage: 'updates:release-page',
  getUpdatePrompt: 'updates:prompt',
  answerUpdatePrompt: 'updates:answer',
  getAppInfo: 'app:info',
  openLink: 'app:open-link',
  takeNavigation: 'app:take-navigation',
  showLog: 'app:show-log',
  openReleaseNotes: 'app:open-release-notes',
  setWindowBackground: 'window:set-background',
});

const EVENTS = Object.freeze({
  AUTH_EXPIRED: 'auth-expired',
  BACKUP_PROGRESS: 'backup-progress',
  DIRECTORY_CHANGED: 'directory-changed',
  BACKUP_SCHEDULER_STATE: 'backup-scheduler-state',
  DOWNLOAD_PROGRESS: 'download-progress',
  FOLDER_CHANGES: 'folder-changes',
  UPDATE_STATE: 'update-state',
  UPDATE_PROMPT: 'update-prompt',
  NAVIGATE: 'navigate',
});

const API_PREFIX = '/backup/api/';
const MAX_API_PATH = 8192;
const ID = '[1-9][0-9]*';
const API_ROUTES = new Map([
  ['GET', new RegExp(`^(session|devices|folders|history|import|folders/${ID}/(tree|files|search|file|exclusions))$`)],
  ['POST', /^(folders|import)$/],
  ['PATCH', new RegExp(`^folders/${ID}$`)],
  ['PUT', new RegExp(`^folders/${ID}/exclusions$`)],
  ['DELETE', new RegExp(`^(devices/${ID}|folders/${ID}|folders/${ID}/file|folders/${ID}/exclusions|folders/${ID}/versions/${ID}|account/data)$`)],
]);

/** True only for a method and path on the API allow list. */
function isAllowedApiRequest(method, path) {
  if (typeof method !== 'string' || typeof path !== 'string') return false;
  const routes = API_ROUTES.get(method);
  if (!routes) return false;
  if (path.length > MAX_API_PATH || !path.startsWith(API_PREFIX) || path.includes('#')) return false;
  // The URL parser resolves dot segments and backslashes; a change in the path means a bypass.
  const raw = path.split('?')[0];
  let url;
  try {
    url = new URL(path, 'http://x.invalid');
  } catch (err) {
    return false;
  }
  if (url.origin !== 'http://x.invalid' || url.pathname !== raw) return false;
  return routes.test(raw.slice(API_PREFIX.length));
}

/** Returns the error object of an IPC result: {code, ...}. */
function toIpcError(err) {
  if (err instanceof EngineError) {
    const out = { code: err.code };
    if (typeof err.status === 'number') out.status = err.status;
    if (typeof err.retryAfterMs === 'number') out.retryAfterMs = err.retryAfterMs;
    if (err.cause && typeof err.cause.code === 'string') out.cause = err.cause.code;
    return out;
  }
  if (err instanceof TransportError) return { code: err.code };
  if (err instanceof SignInError || (err && err.name === 'SignInError')) return { code: err.code };
  if (err instanceof AppError) {
    const out = { code: err.code };
    if (typeof err.size === 'number') out.size = err.size;
    return out;
  }
  // Other messages can hold paths, so only the fixed code is sent.
  return { code: 'internal_error' };
}

function invalidArgument() {
  return new AppError('invalid_argument');
}

// One key per file. A newline cannot be part of a folder id, so two keys never join.
function restoreKey(folderId, path) {
  return `${toId(folderId) ?? String(folderId)}\n${path}`;
}

function plainArgument(arg) {
  if (!isPlainObject(arg)) throw invalidArgument();
  return arg;
}

const API_REQUEST_KEYS = new Set(['method', 'path', 'body']);

async function apiRequest(transport, arg) {
  if (!isPlainObject(arg) || Object.keys(arg).some((key) => !API_REQUEST_KEYS.has(key))) {
    throw invalidArgument();
  }
  const { method, path, body } = arg;
  if (!isAllowedApiRequest(method, path)) throw invalidArgument();
  if (method === 'GET' ? body !== undefined : body !== undefined && !isPlainObject(body)) {
    throw invalidArgument();
  }
  const result = await transport.json(method, path, body);
  return { status: result.status, body: result.body };
}

const NO_LOGIN_ITEM = Object.freeze({ supported: false, isEnabled: () => false, set() {} });

const NO_DOWNLOADER = Object.freeze({
  start: async () => ({ started: false, reason: 'nothing' }),
  cancel() {},
  cancelFolder() {},
  forget() {},
  state: () => null,
});

const NO_CHANGE_SCAN = Object.freeze({
  refresh() {},
  refreshAll() {},
  reset() {},
  snapshot: () => ({}),
});

// Updates are off unless the app passes a real updater.
const NO_UPDATER = Object.freeze({
  state: () => UNSUPPORTED_STATE,
  check() {},
  download() {},
  install() {},
  openReleasePage: () => ({}),
});

// No question is asked unless the app passes a real prompt.
const NO_PROMPT = Object.freeze({
  pending: () => null,
  answer: () => UNSUPPORTED_STATE,
});

/** Starts a scan of one folder without waiting for it; its failure is ignored. */
function refreshChanges(changeScan, folderId) {
  if (folderId === null) return;
  try {
    const pending = changeScan.refresh(folderId);
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (err) {
    // Ignored: the card only loses its count.
  }
}

function refreshAllChanges(changeScan, maxAgeMs) {
  try {
    const pending = changeScan.refreshAll({ maxAgeMs });
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (err) {
    // Ignored: the card only loses its count.
  }
}

/** Returns {[channel]: async (...args) => data}. */
function createHandlers({
  appState, localFiles, engine, scheduler, transport, dialog, getWindow, media,
  loginItem = NO_LOGIN_ITEM, trackRun = () => () => {}, downloader = NO_DOWNLOADER,
  changeScan = NO_CHANGE_SCAN, updater = NO_UPDATER,
  updatePrompt = NO_PROMPT,
  getAppInfo = () => appInfo({ version: '' }), openExternal = async () => {},
  takeNavigation = () => null, showLog = () => {},
  setWindowBackground = () => {},
  windowInfo = () => ({ closeActionSupported: false, platform: process.platform }),
}) {
  // Single-file downloads that run now. A cancel, a sign-out or an account change aborts them.
  const restores = new Map();
  const abortRestores = () => {
    for (const controller of restores.values()) controller.abort();
  };

  return {
    [CHANNELS.getAppState]: async () => ({
      ...appState.getState(),
      ...windowInfo(),
      startAtLoginSupported: loginItem.supported,
      startAtLogin: loginItem.isEnabled(),
    }),

    [CHANNELS.setServerUrl]: async (url) => {
      const result = await appState.setServerUrl(url);
      if (result.changed) {
        abortRestores();
        downloader.cancel();
        downloader.forget({ keepRunning: true });
        changeScan.reset();
        scheduler.stop();
        await media.releaseAll();
      }
      return result;
    },

    [CHANNELS.signIn]: async () => {
      const result = await appState.signIn();
      abortRestores();
      // The new account must not see the file names of an earlier download.
      downloader.forget();
      changeScan.reset();
      scheduler.start();
      return result;
    },

    [CHANNELS.cancelSignIn]: async () => {
      appState.cancelSignIn();
      return {};
    },

    [CHANNELS.signOut]: async () => {
      // The scheduler stops before the wait for the server, so no run starts during sign-out.
      abortRestores();
      downloader.cancel();
      scheduler.stop();
      await media.releaseAll();
      try {
        await appState.signOut();
      } finally {
        downloader.forget();
        changeScan.reset();
        // The renderer can open a new address during the wait for the server.
        await media.releaseAll();
      }
      return {};
    },

    [CHANNELS.apiRequest]: async (arg) => apiRequest(transport, arg),

    [CHANNELS.selectDirectory]: async () => {
      // Read before the dialog opens, so a change made while it is open refuses this pick.
      const epoch = appState.getSelectionEpoch();
      const result = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory'] });
      if (result.canceled || result.filePaths.length === 0) return { path: null };
      const picked = result.filePaths[0];
      if (!appState.approvePath(picked, epoch)) return { path: null };
      return { path: picked };
    },

    [CHANNELS.linkFolder]: async (folderId, localPath) => {
      appState.linkFolder(folderId, localPath);
      scheduler.refresh();
      return {};
    },

    [CHANNELS.unlinkFolder]: async (folderId) => {
      appState.unlinkFolder(folderId);
      downloader.cancelFolder(folderId);
      scheduler.removeFolder(folderId);
      return {};
    },

    [CHANNELS.getFolderLinks]: async () => ({ links: appState.getFolderLinks() }),

    [CHANNELS.exclusionsPreview]: async (folderId) => engine.previewExclusions(folderId),

    [CHANNELS.setSkipFile]: async (folderId, relPath, skipped) => {
      try {
        return await appState.setSkipped(folderId, relPath, skipped);
      } finally {
        refreshChanges(changeScan, toId(folderId));
      }
    },

    [CHANNELS.readDirectory]: async (folderId) => localFiles.readDirectory(folderId),

    [CHANNELS.openFile]: async (folderId, relPath) => {
      await localFiles.openFile(folderId, relPath);
      return {};
    },

    [CHANNELS.readFilePreview]: async (folderId, relPath) => ({
      buffer: await localFiles.readPreview(folderId, relPath),
    }),

    // Manual runs bypass the scheduler, so their result is reported to it here.
    [CHANNELS.backupFolder]: async (folderId) => {
      const done = trackRun(folderId);
      let summary;
      try {
        summary = await engine.backupFolder(folderId);
      } catch (err) {
        done({ state: err && err.code });
        refreshChanges(changeScan, toId(folderId));
        throw err;
      }
      done(summary);
      refreshChanges(changeScan, toId(folderId));
      return summary;
    },

    [CHANNELS.backupFile]: async (folderId, relPath) => {
      try {
        return await engine.backupFile(folderId, relPath);
      } finally {
        refreshChanges(changeScan, toId(folderId));
      }
    },

    [CHANNELS.moveToCloudOnly]: async (folderId, relPath) => {
      try {
        return await engine.moveToCloudOnly(folderId, relPath);
      } finally {
        refreshChanges(changeScan, toId(folderId));
      }
    },

    [CHANNELS.restoreVersion]: async (arg) => {
      const { folderId, path, versionId } = plainArgument(arg);
      const key = restoreKey(folderId, path);
      if (restores.has(key)) throw new AppError('download_running');
      const controller = new AbortController();
      restores.set(key, controller);
      try {
        return await engine.restore({ folderId, path, versionId, signal: controller.signal });
      } finally {
        if (restores.get(key) === controller) restores.delete(key);
        refreshChanges(changeScan, toId(folderId));
      }
    },

    [CHANNELS.cancelRestore]: async (arg) => {
      const { folderId, path } = plainArgument(arg);
      if (toId(folderId) === null || typeof path !== 'string') throw invalidArgument();
      const controller = restores.get(restoreKey(folderId, path));
      if (!controller) return { cancelled: false };
      controller.abort();
      return { cancelled: true };
    },

    [CHANNELS.localStatus]: async (folderId) => {
      const status = await engine.localStatus(folderId);
      return {
        ...status,
        statuses: Object.keys(status.statuses).map((path) => ({ path, status: status.statuses[path] })),
      };
    },

    [CHANNELS.readServerPreview]: async (arg) => {
      const { folderId, path, versionId } = plainArgument(arg);
      const result = await engine.readServerPreview({ folderId, path, versionId });
      if (result.error) throw new AppError(result.error);
      return { buffer: result.buffer };
    },

    [CHANNELS.openMedia]: async (arg) => {
      const { folderId, path, versionId, source } = plainArgument(arg);
      return media.open({ folderId, path, versionId, source });
    },

    [CHANNELS.closeMedia]: async (url) => {
      await media.close(url);
      return {};
    },

    [CHANNELS.setSettings]: async (arg) => {
      const settings = plainArgument(arg);
      // The operating system is the only record of this one, so the config is not written.
      if (Object.keys(settings).length === 1 && typeof settings.startAtLogin === 'boolean') {
        loginItem.set(settings.startAtLogin);
        if (loginItem.supported && loginItem.isEnabled() !== settings.startAtLogin) {
          throw new AppError('login_item_failed');
        }
        return {};
      }
      const result = appState.setSettings(settings);
      scheduler.onSettingsSet();
      return result;
    },

    [CHANNELS.getSchedulerState]: async () => scheduler.snapshot(),

    [CHANNELS.downloadAll]: async (folderId, prefix) => {
      try {
        return await downloader.start(folderId, prefix);
      } finally {
        refreshChanges(changeScan, toId(folderId));
      }
    },

    [CHANNELS.downloadList]: async (folderId, prefix) => downloader.list(folderId, prefix),

    [CHANNELS.cancelDownload]: async () => {
      downloader.cancel();
      return {};
    },

    [CHANNELS.getDownload]: async () => downloader.state(),

    [CHANNELS.changesGet]: async () => changeScan.snapshot(),

    // null scans every folder; the scan runs in the background.
    [CHANNELS.changesRefresh]: async (folderId) => {
      if (folderId === null) {
        refreshAllChanges(changeScan, 20000);
        return {};
      }
      const id = toId(folderId);
      if (id === null) throw invalidArgument();
      refreshChanges(changeScan, id);
      return {};
    },

    // The updater takes no argument from the renderer: only fixed actions.
    [CHANNELS.getUpdateState]: async () => updater.state(),

    [CHANNELS.checkForUpdates]: async () => updater.check(),

    [CHANNELS.downloadUpdate]: async () => updater.download(),

    [CHANNELS.installUpdate]: async () => updater.install(),

    [CHANNELS.openReleasePage]: async () => updater.openReleasePage(),

    [CHANNELS.getUpdatePrompt]: async () => updatePrompt.pending(),

    [CHANNELS.answerUpdatePrompt]: async (choice) => {
      if (choice !== 'update' && choice !== 'later' && choice !== 'never') throw invalidArgument();
      return updatePrompt.answer(choice);
    },

    [CHANNELS.getAppInfo]: async () => getAppInfo(),

    // The renderer sends no URL, version or path: main builds or holds each one.
    [CHANNELS.openLink]: async (id) => {
      const url = linkUrl(id, getAppInfo());
      if (!url) throw invalidArgument();
      await openExternal(url);
      return {};
    },

    [CHANNELS.openReleaseNotes]: async () => {
      const url = releaseNotesUrl(updater.state().version);
      if (!url) throw invalidArgument();
      await openExternal(url);
      return {};
    },

    [CHANNELS.setWindowBackground]: async (colour) => {
      if (!BACKGROUNDS.includes(colour)) throw invalidArgument();
      setWindowBackground(colour);
      return {};
    },

    [CHANNELS.takeNavigation]: async () => takeNavigation(),

    [CHANNELS.showLog]: async () => {
      showLog();
      return {};
    },
  };
}

/** Registers every handler with ipcMain. Untrusted senders get 'forbidden'. */
function registerIpc({ ipcMain, handlers, isTrustedSender, onError = () => {} }) {
  for (const channel of Object.keys(handlers)) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isTrustedSender(event)) return { ok: false, error: { code: 'forbidden' } };
      try {
        return { ok: true, data: await handlers[channel](...args) };
      } catch (err) {
        const error = toIpcError(err);
        // Only the code or the name is logged, because the message can hold a path.
        if (error.code === 'internal_error') {
          console.error('[ipc]', channel, err && (err.code || err.name));
          onError(channel, err && (err.code || err.name));
        }
        return { ok: false, error };
      }
    });
  }
}

module.exports = { CHANNELS, EVENTS, isAllowedApiRequest, toIpcError, createHandlers, registerIpc };
