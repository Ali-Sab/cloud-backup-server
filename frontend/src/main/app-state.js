'use strict';

const path = require('path');
const {
  loadConfig, saveConfig, normalizeServerUrl, defaults, MAX_SKIPPED_PER_FOLDER, CLOSE_ACTIONS,
} = require('./config');
const { AppError } = require('./errors');
const { toId } = require('./engine-common');
const { isUploadablePath } = require('./paths');
const { isPlainObject } = require('./file-util');

/**
 * Owns the app config, sign-in flow, token lifetime and folder links.
 * All config writes go through one commit step.
 */

// `fs` is the injected module; the default is used only at call time.
function createAppState({ configPath, indexDir, tokenStore, getTransport, startSignIn, postJson,
  openExternal, hostname, onAuthExpired, confirmServerChange, logoutTimeoutMs = 10000, fs = require('fs') }) {
  let config;
  // A damaged config file is never overwritten, so changes stay off until it is fixed.
  let broken = false;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    if (!err || err.code !== 'config_unreadable') throw err;
    broken = true;
    config = defaults();
  }
  // Set once at start, so a config with links but no server still asks before a change.
  const hadLinksAtStart = Object.keys(config.folders).length > 0;
  let generation = 0;
  let flow = null;
  let changePending = false;
  let selectionEpoch = 0;
  const approved = new Set();

  // A failed clear must not stop startup.
  if (!broken && (!config.serverUrl || !config.account)) {
    try {
      tokenStore.clear();
    } catch (err) {
      // Ignored: the app still starts.
    }
  }

  function assertReadable() {
    if (broken) throw new AppError('config_unreadable');
  }

  function commit(next) {
    assertReadable();
    saveConfig(configPath, next);
    config = next;
  }

  function removeIndex() {
    try {
      fs.rmSync(indexDir, { recursive: true, force: true });
    } catch (err) {
      // Ignored: a stale index is rebuilt by the next scan.
    }
  }

  function getConfig() {
    return config;
  }

  function getState() {
    return {
      serverUrl: config.serverUrl,
      account: config.account ? config.account.name : null,
      signedIn: !!tokenStore.get(),
      signingIn: flow !== null,
      persistent: tokenStore.persistent,
      configError: broken,
      autoBackup: config.autoBackup,
      autoBackupMigrated: config.autoBackupMigrated,
      notifications: config.notifications,
      closeAction: config.closeAction,
    };
  }

  function getFolderLinks() {
    const links = {};
    for (const key of Object.keys(config.folders)) links[key] = config.folders[key].localPath;
    return links;
  }

  function cancelSignIn() {
    generation++;
    if (flow) flow.cancel();
    flow = null;
  }

  // Picks made before this point are no longer valid.
  function dropSelections() {
    approved.clear();
    selectionEpoch++;
  }

  function getSelectionEpoch() {
    return selectionEpoch;
  }

  async function setServerUrl(url) {
    assertReadable();
    let next;
    try {
      next = normalizeServerUrl(url);
    } catch (err) {
      throw new AppError('invalid_server_url');
    }
    if (next === config.serverUrl) return { serverUrl: next, changed: false };
    if (changePending) throw new AppError('server_change_pending');
    if (config.serverUrl !== null || hadLinksAtStart) {
      changePending = true;
      let accepted = false;
      try {
        accepted = (await confirmServerChange(next, config.serverUrl)) === true;
      } catch (err) {
        accepted = false;
      } finally {
        changePending = false;
      }
      if (!accepted) throw new AppError('cancelled');
    }
    // No await below: the config is read again here, after the answer.
    dropSelections();
    cancelSignIn();
    // The token is cleared before the new URL is saved, so no token sits next to another server.
    try {
      tokenStore.clear();
    } catch (err) {
      throw new AppError('token_store_failed');
    }
    commit({ ...config, serverUrl: next, account: null, folders: Object.create(null) });
    removeIndex();
    return { serverUrl: next, changed: true };
  }

  async function signIn() {
    assertReadable();
    if (flow) throw new AppError('sign_in_in_progress');
    if (!config.serverUrl) throw new AppError('no_server');
    if (tokenStore.get()) throw new AppError('already_signed_in');

    const server = config.serverUrl;
    const gen = generation;
    const current = startSignIn({ serverUrl: server, deviceName: hostname(), openExternal, postJson });
    flow = current;

    let result;
    try {
      result = await current.promise;
    } catch (err) {
      if (gen !== generation) throw new AppError('cancelled');
      throw err;
    } finally {
      if (flow === current) flow = null;
    }
    if (gen !== generation || config.serverUrl !== server) throw new AppError('cancelled');

    // Links are cleared before the new token is stored.
    let linksCleared = false;
    if (config.account === null || config.account.id !== result.accountId) {
      linksCleared = Object.keys(config.folders).length > 0;
      dropSelections();
      commit({
        ...config,
        account: { id: result.accountId, name: result.subject },
        folders: Object.create(null),
      });
      removeIndex();
    } else if (config.account.name !== result.subject) {
      commit({ ...config, account: { id: config.account.id, name: result.subject } });
    }

    try {
      tokenStore.set(result.token);
    } catch (err) {
      throw new AppError('token_store_failed');
    }
    return { subject: result.subject, linksCleared };
  }

  // The logout request may hang, so it is raced against a timer.
  async function postLogout() {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, logoutTimeoutMs);
    });
    try {
      await Promise.race([getTransport().json('POST', '/backup/api/auth/logout'), timeout]);
    } catch (err) {
      // Ignored: the local sign-out goes on either way.
    } finally {
      clearTimeout(timer);
    }
  }

  async function signOut() {
    assertReadable();
    dropSelections();
    cancelSignIn();
    const token = tokenStore.get();
    if (token) await postLogout();
    // A token stored during the logout is a new sign-in, so it is kept.
    const now = tokenStore.get();
    if (now === token || now === null) {
      try {
        tokenStore.clear();
      } catch (err) {
        throw new AppError('token_store_failed');
      }
    }
  }

  function handleUnauthorized() {
    dropSelections();
    if (!broken) {
      try {
        tokenStore.clear();
      } catch (err) {
        // Ignored: the expiry is still reported below.
      }
    }
    onAuthExpired();
  }

  function approvePath(dir, epoch) {
    if (epoch !== selectionEpoch) return false;
    approved.add(dir);
    return true;
  }

  function linkFolder(folderId, localPath) {
    assertReadable();
    const id = toId(folderId);
    if (id === null) throw new AppError('invalid_argument');
    if (!tokenStore.get()) throw new AppError('signed_out');
    if (typeof localPath !== 'string' || !approved.has(localPath)) {
      throw new AppError('path_not_selected');
    }
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(localPath).isDirectory();
    } catch (err) {
      isDirectory = false;
    }
    if (!isDirectory) throw new AppError('root_unavailable');

    const folders = Object.assign(Object.create(null), config.folders);
    folders[String(id)] = { localPath };
    commit({ ...config, folders });
    approved.delete(localPath);
  }

  function unlinkFolder(folderId) {
    assertReadable();
    const id = toId(folderId);
    if (id === null) throw new AppError('invalid_argument');
    const folders = Object.assign(Object.create(null), config.folders);
    delete folders[String(id)];
    commit({ ...config, folders });
    try {
      fs.rmSync(path.join(indexDir, `${id}.json`), { force: true });
    } catch (err) {
      // Ignored: a stale index file is harmless once the link is gone.
    }
  }

  /** Adds or removes one path from a folder's skip list. */
  function setSkipped(folderId, relPath, skipped) {
    assertReadable();
    const id = toId(folderId);
    if (id === null || typeof skipped !== 'boolean' || typeof relPath !== 'string') {
      throw new AppError('invalid_argument');
    }
    const entry = config.folders[String(id)];
    if (!entry) throw new AppError('not_linked');
    if (!isUploadablePath(relPath)) throw new AppError('unsupported_path');
    let list = Array.isArray(entry.skipped) ? entry.skipped.slice() : [];
    if (skipped) {
      if (list.indexOf(relPath) === -1) {
        if (list.length >= MAX_SKIPPED_PER_FOLDER) throw new AppError('skip_limit_reached');
        list.push(relPath);
      }
    } else {
      list = list.filter((p) => p !== relPath);
    }
    const folders = Object.assign(Object.create(null), config.folders);
    folders[String(id)] = list.length ? { ...entry, skipped: list } : { localPath: entry.localPath };
    commit({ ...config, folders });
    return {};
  }

  /** Sets the app settings in one atomic commit. The migration flag is one-way. */
  function setSettings(settings) {
    assertReadable();
    if (!isPlainObject(settings)) throw new AppError('invalid_argument');
    const keys = Object.keys(settings);
    if (keys.length === 0) throw new AppError('invalid_argument');
    for (const key of keys) {
      if (key === 'closeAction') {
        if (!CLOSE_ACTIONS.includes(settings[key])) throw new AppError('invalid_argument');
        continue;
      }
      if (key !== 'autoBackup' && key !== 'autoBackupMigrated' && key !== 'notifications') {
        throw new AppError('invalid_argument');
      }
      if (typeof settings[key] !== 'boolean') throw new AppError('invalid_argument');
    }
    if (settings.autoBackupMigrated === false && config.autoBackupMigrated === true) {
      throw new AppError('invalid_argument');
    }
    const next = { ...config };
    if (keys.includes('autoBackup')) next.autoBackup = settings.autoBackup;
    if (keys.includes('autoBackupMigrated')) next.autoBackupMigrated = settings.autoBackupMigrated;
    if (keys.includes('notifications')) next.notifications = settings.notifications;
    if (keys.includes('closeAction')) next.closeAction = settings.closeAction;
    commit(next);
    return {};
  }

  /** Saves the answer to the update question. The renderer state does not hold it. */
  function setUpdatePrompt(value) {
    commit({ ...config, updatePrompt: value });
  }

  return {
    getConfig,
    getState,
    setServerUrl,
    signIn,
    cancelSignIn,
    signOut,
    handleUnauthorized,
    approvePath,
    getSelectionEpoch,
    linkFolder,
    unlinkFolder,
    getFolderLinks,
    setSkipped,
    setSettings,
    setUpdatePrompt,
  };
}

module.exports = { createAppState };
