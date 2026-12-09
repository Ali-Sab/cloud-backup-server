'use strict';

/**
 * Electron main-process wiring: window, permissions, IPC and the backup engine.
 * Receives the Electron object as an argument, so it never requires 'electron' itself.
 */

const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const signin = require('./signin');
const { createTokenStore } = require('./token-store');
const { createTransport, createPostJson } = require('./transport');
const { createAppState } = require('./app-state');
const { createLocalFiles } = require('./local-files');
const { BackupEngine } = require('./engine');
const { scanFolder, hashFile } = require('./scanner');
const { createScheduler } = require('./scheduler');
const { CHANNELS, EVENTS, createHandlers, registerIpc } = require('./ipc');

const PERMITTED = 'clipboard-sanitized-write';

/** Starts the app. Defaults: signin.startSignIn and os.hostname. */
async function startApp(electron, {
  startSignIn = signin.startSignIn, hostname = os.hostname, seedToken = null,
} = {}) {
  const { app, BrowserWindow, ipcMain, dialog, shell, net, session } = electron;

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  let win = null;

  // Registered before the first await, so an early second instance is handled.
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  await app.whenReady();

  const userData = app.getPath('userData');
  const configPath = path.join(userData, 'config.json');
  const indexDir = path.join(userData, 'index');
  const pagePath = path.join(__dirname, '..', 'renderer', 'index.html');
  const preloadPath = path.join(__dirname, '..', 'preload.js');
  const pageHref = pathToFileURL(pagePath).href;

  // A send to a closed window or a gone renderer is dropped.
  function send(channel, payload = {}) {
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send(channel, payload);
    } catch (err) {
      // Ignored: the renderer is gone.
    }
  }

  // The sender must be the live window's main frame, on the app's own page.
  // Child frames get no preload and always fail the parent check. The CSP limits their content.
  // The navigation guards cover the main frame.
  function isTrustedSender(event) {
    if (!win || win.isDestroyed()) return false;
    if (!event || event.sender !== win.webContents) return false;
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null) return false;
    return isSamePage(frame.url, pageHref);
  }

  // Asked in the main process, so a page cannot skip or fake the answer.
  async function confirmServerChange(next, current) {
    if (!win || win.isDestroyed()) return false;
    const answer = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Change server',
      message: `Change the server to ${next}?`,
      detail: (current ? `Current server: ${current}\n` : '')
        + 'Changing the server signs you out and unlinks folders on this PC. '
        + 'Continue only if you asked for this change.',
      buttons: ['Cancel', 'Change server'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return answer.response === 1;
  }

  const tokenStore = createTokenStore({
    safeStorage: electron.safeStorage,
    filePath: path.join(userData, 'token.bin'),
  });
  const postJson = createPostJson({ net });
  const localFiles = createLocalFiles({
    getConfig: () => appState.getConfig(),
    shell,
  });
  const appState = createAppState({
    configPath,
    indexDir,
    tokenStore,
    getTransport: () => transport,
    startSignIn,
    postJson,
    openExternal: (url) => shell.openExternal(url),
    hostname,
    onAuthExpired: () => {
      send(EVENTS.AUTH_EXPIRED);
      scheduler.stop();
    },
    confirmServerChange,
  });
  const transport = createTransport({
    getServerUrl: () => appState.getConfig().serverUrl,
    getToken: () => tokenStore.get(),
    onUnauthorized: () => appState.handleUnauthorized(),
    net,
  });
  const engine = new BackupEngine({
    transport,
    getConfig: () => appState.getConfig(),
    indexDir,
    scanFolder,
    hashFile,
    emit: (progress) => send(EVENTS.BACKUP_PROGRESS, progress),
  });
  const scheduler = createScheduler({
    getConfig: () => appState.getConfig(),
    getToken: () => tokenStore.get(),
    backupFolder: (folderId) => engine.backupFolder(folderId),
    cancelAll: () => engine.cancelAll(),
    send,
  });

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === PERMITTED);
  });
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => permission === PERMITTED);

  const handlers = createHandlers({
    appState, localFiles, engine, scheduler, transport, dialog, getWindow: () => win,
  });
  registerIpc({ ipcMain, handlers, isTrustedSender });

  if (seedToken) {
    // Harness-only: start from a known token, so the scheduler runs before the
    // renderer reports a migration result.
    tokenStore.set(seedToken);
  }
  scheduler.start();

  function createWindow() {
    const w = new BrowserWindow({
      width: 1024,
      height: 768,
      title: 'Cloud Backup',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
      },
    });
    win = w;
    const contents = w.webContents;
    // Set before the page loads, so no navigation or new window gets through.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const name of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
      contents.on(name, (event) => event.preventDefault());
    }
    w.on('closed', () => {
      if (win === w) win = null;
    });
    if (!app.isPackaged && process.env.NODE_ENV === 'development') contents.openDevTools();
    // Limits the network paths that WebRTC can use.
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    w.loadFile(pagePath).catch((err) => {
      console.error('[main] page load failed:', err && (err.code || err.name));
    });
  }

  createWindow();
  app.on('activate', () => {
    if (!win || win.isDestroyed()) createWindow();
  });
  // The scheduler owns filesystem watchers and timers, so it stops with the app.
  app.on('before-quit', () => scheduler.stop());
}

/**
 * True only if the sender URL is the app's own page. The fragment is ignored.
 * A UNC share page has a host, so the host is compared too.
 */
function isSamePage(senderUrl, pageHref) {
  try {
    const u = new URL(senderUrl);
    const page = new URL(pageHref);
    return u.protocol === 'file:' && page.protocol === 'file:'
      && u.host === page.host
      && u.search === ''
      && decodeURIComponent(u.pathname) === decodeURIComponent(page.pathname);
  } catch (err) {
    return false;
  }
}

module.exports = { startApp, isSamePage };
