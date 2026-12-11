'use strict';

/**
 * IPC surface between the main process and the renderer.
 * The preload file writes these channel strings itself, because a sandboxed preload
 * cannot load local modules. A test compares them with this file.
 */

const { EngineError, TransportError, AppError } = require('./errors');
const { SignInError } = require('./signin');
const { isPlainObject } = require('./file-util');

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
  setSkipFile: 'folders:skip',
  readDirectory: 'local:read-directory',
  openFile: 'local:open',
  readFilePreview: 'local:preview',
  backupFolder: 'engine:backup-folder',
  backupFile: 'engine:backup-file',
  moveToCloudOnly: 'engine:move-to-cloud-only',
  restoreVersion: 'engine:restore',
  localStatus: 'engine:local-status',
  readServerPreview: 'engine:server-preview',
  openMedia: 'media:open',
  closeMedia: 'media:close',
  setSettings: 'settings:set',
  getSchedulerState: 'scheduler:state',
  downloadAll: 'download:start',
  cancelDownload: 'download:cancel',
  getDownload: 'download:state',
});

const EVENTS = Object.freeze({
  AUTH_EXPIRED: 'auth-expired',
  BACKUP_PROGRESS: 'backup-progress',
  DIRECTORY_CHANGED: 'directory-changed',
  BACKUP_SCHEDULER_STATE: 'backup-scheduler-state',
  DOWNLOAD_PROGRESS: 'download-progress',
});

const API_PREFIX = '/backup/api/';
const MAX_API_PATH = 8192;
const ID = '[1-9][0-9]*';
const API_ROUTES = new Map([
  ['GET', new RegExp(`^(session|devices|folders|history|import|folders/${ID}/(tree|files|search|file))$`)],
  ['POST', /^(folders|import)$/],
  ['PATCH', new RegExp(`^folders/${ID}$`)],
  ['DELETE', new RegExp(`^(devices/${ID}|folders/${ID}|folders/${ID}/file|folders/${ID}/versions/${ID}|account/data)$`)],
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

/** Returns {[channel]: async (...args) => data}. */
function createHandlers({
  appState, localFiles, engine, scheduler, transport, dialog, getWindow, media,
  loginItem = NO_LOGIN_ITEM, trackRun = () => () => {}, downloader = NO_DOWNLOADER,
}) {
  return {
    [CHANNELS.getAppState]: async () => ({
      ...appState.getState(),
      startAtLoginSupported: loginItem.supported,
      startAtLogin: loginItem.isEnabled(),
    }),

    [CHANNELS.setServerUrl]: async (url) => {
      const result = await appState.setServerUrl(url);
      if (result.changed) {
        downloader.cancel();
        downloader.forget({ keepRunning: true });
        scheduler.stop();
        await media.releaseAll();
      }
      return result;
    },

    [CHANNELS.signIn]: async () => {
      const result = await appState.signIn();
      // The new account must not see the file names of an earlier download.
      downloader.forget();
      scheduler.start();
      return result;
    },

    [CHANNELS.cancelSignIn]: async () => {
      appState.cancelSignIn();
      return {};
    },

    [CHANNELS.signOut]: async () => {
      // The scheduler stops before the wait for the server, so no run starts during sign-out.
      downloader.cancel();
      scheduler.stop();
      await media.releaseAll();
      try {
        await appState.signOut();
      } finally {
        downloader.forget();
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

    [CHANNELS.setSkipFile]: async (folderId, relPath, skipped) =>
      appState.setSkipped(folderId, relPath, skipped),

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
        throw err;
      }
      done(summary);
      return summary;
    },

    [CHANNELS.backupFile]: async (folderId, relPath) => engine.backupFile(folderId, relPath),

    [CHANNELS.moveToCloudOnly]: async (folderId, relPath) => engine.moveToCloudOnly(folderId, relPath),

    [CHANNELS.restoreVersion]: async (arg) => {
      const { folderId, path, versionId } = plainArgument(arg);
      return engine.restore({ folderId, path, versionId });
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

    [CHANNELS.downloadAll]: async (folderId, prefix) => downloader.start(folderId, prefix),

    [CHANNELS.cancelDownload]: async () => {
      downloader.cancel();
      return {};
    },

    [CHANNELS.getDownload]: async () => downloader.state(),
  };
}

/** Registers every handler with ipcMain. Untrusted senders get 'forbidden'. */
function registerIpc({ ipcMain, handlers, isTrustedSender }) {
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
        }
        return { ok: false, error };
      }
    });
  }
}

module.exports = { CHANNELS, EVENTS, isAllowedApiRequest, toIpcError, createHandlers, registerIpc };
