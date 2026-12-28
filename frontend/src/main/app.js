'use strict';

/**
 * Electron main-process wiring: window, permissions, IPC and the backup engine.
 * Receives the Electron object as an argument, so it never requires 'electron' itself.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const signin = require('./signin');
const { createTokenStore } = require('./token-store');
const { createTransport, createPostJson } = require('./transport');
const { createAppState } = require('./app-state');
const { createLocalFiles } = require('./local-files');
const { SCHEME, createMediaStore } = require('./media');
const {
  APP_SCHEME, APP_PAGE, UI_PARTITION, CLOSED_PROXY, createAppHandler, isAppPage,
} = require('./app-scheme');
const { BackupEngine } = require('./engine');
const { scanFolder, hashFile } = require('./scanner');
const { createScheduler } = require('./scheduler');
const { createTrayStatus } = require('./tray-status');
const { createTray } = require('./tray-icon');
const { createFailureNotifier } = require('./failure-notifier');
const { createLoginItem } = require('./login-item');
const { createDownloader } = require('./download-all');
const { createChangeScan } = require('./change-scan');
const { createUpdater } = require('./updater');
const { createWindowState, MIN_SIZE, DEFAULT_BACKGROUNDS } = require('./window-state');
const { contextMenuTemplate } = require('./context-menu');
const { quitDialogOptions } = require('./quit-dialog');
const { createUpdatePrompt, DAY_MS, SCHEDULE } = require('./update-prompt');
const { CHANNELS, EVENTS, createHandlers, registerIpc } = require('./ipc');
const { APP_ID, PRODUCT_NAME } = require('./app-identity');
const { appInfo, linkUrl } = require('./app-info');
const { buildMenuTemplate } = require('./app-menu');
const { createLogger } = require('./logger');

const PERMITTED = 'clipboard-sanitized-write';

function appLogger(app) {
  return createLogger({ file: path.join(app.getPath('userData'), 'logs', 'main.log') });
}

/** Starts the app. Defaults: signin.startSignIn and os.hostname. */
async function startApp(electron, options) {
  try {
    return await boot(electron, options);
  } catch (err) {
    appLogger(electron.app).error('start', { code: err && (err.code || err.name) });
    throw err;
  }
}

async function boot(electron, {
  startSignIn = signin.startSignIn, hostname = os.hostname, seedToken = null, keepAlive = false,
  keepAliveWithoutTray = false, showNotification = null, schedulerOpts = {}, noticeWindowMs,
  loginItem = null, startHidden = false, electronUpdater = null, updaterFactory = null,
  updateSchedule = SCHEDULE, updateRemindMs = DAY_MS,
  appVersion = null, openUrl = null, showItem = null,
  confirmQuit = null, popupMenu = null,
} = {}) {
  const { app, BrowserWindow, ipcMain, dialog, shell, net, session } = electron;

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  let win = null;
  // Replaced once the app state exists.
  let closeQuits = () => false;
  let quitting = false;
  let quitAsking = false;
  // The page that the menu or tray asked for, until the renderer takes it.
  let pendingPage = null;
  let tray = null;
  let booted = false;

  // With no tray there is no way back in and no way to quit, so a missing tray
  // means no keep-alive unless the caller says a headless host is fine.
  function keepsRunning() {
    return keepAlive && (tray !== null || keepAliveWithoutTray);
  }

  function trayOpen() {
    showWindow();
  }

  function trayQuit() {
    requestQuit();
  }

  // Registered before the first await, so an early second instance is handled.
  // Before the app is ready there is nothing to show yet.
  app.on('second-instance', () => {
    if (!booted) return;
    showWindow();
  });
  app.on('window-all-closed', () => {
    if (closeQuits() || (process.platform !== 'darwin' && !keepsRunning())) app.quit();
  });

  await app.whenReady();
  // Windows needs an ID to show notices. A packaged app uses the installed ID;
  // an unpackaged one has no install, so the executable is the ID.
  if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId(app.isPackaged ? APP_ID : process.execPath);
  }

  const userData = app.getPath('userData');
  const version = appVersion || (typeof app.getVersion === 'function' ? app.getVersion() : '');
  const logger = appLogger(app);
  logger.info('start', { version, platform: process.platform });
  // A monitor only watches: Electron keeps its own error box and exit.
  process.on('uncaughtExceptionMonitor', (err) => {
    logger.error('uncaught', { code: err && (err.code || err.name) });
  });
  const configPath = path.join(userData, 'config.json');
  const indexDir = path.join(userData, 'index');
  const preloadPath = path.join(__dirname, '..', 'preload.js');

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
    return isAppPage(frame.url);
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
  // One opener for the server link and the update page.
  const openExternal = openUrl || ((url) => shell.openExternal(url));
  const appState = createAppState({
    configPath,
    indexDir,
    tokenStore,
    getTransport: () => transport,
    startSignIn,
    postJson,
    openExternal,
    hostname,
    onAuthExpired: () => {
      send(EVENTS.AUTH_EXPIRED);
      // Drops an open update question, so that checks start again after the next sign-in.
      if (updatePrompt) updatePrompt.pending();
      downloader.cancel();
      changeScanForIpc.reset();
      scheduler.stop();
      media.releaseAll();
    },
    confirmServerChange,
  });
  closeQuits = () => keepsRunning() && appState.getConfig().closeAction === 'quit';
  const windowState = createWindowState({
    filePath: path.join(userData, 'window-state.json'),
    getScreen: () => electron.screen || null,
    log: () => logger.error('window-state'),
  });
  const transport = createTransport({
    getServerUrl: () => appState.getConfig().serverUrl,
    getToken: () => tokenStore.get(),
    onUnauthorized: () => appState.handleUnauthorized(),
    net,
  });
  // The dashboard card shows the server's folder name, so the failure notice
  // keeps the names from each folder list that goes through the transport.
  const serverNames = new Map();
  const sendJson = transport.json;
  transport.json = async (method, requestPath, body) => {
    const res = await sendJson(method, requestPath, body);
    if (method === 'GET' && requestPath === '/backup/api/folders'
      && res.status === 200 && res.body && Array.isArray(res.body.folders)) {
      serverNames.clear();
      for (const f of res.body.folders) if (f && f.name) serverNames.set(f.id, f.name);
    }
    return res;
  };
  const engine = new BackupEngine({
    transport,
    getConfig: () => appState.getConfig(),
    indexDir,
    scanFolder,
    hashFile,
    emit: (progress) => send(EVENTS.BACKUP_PROGRESS, progress),
  });
  const downloader = createDownloader({
    engine,
    getConfig: () => appState.getConfig(),
    send: (channel, payload) => {
      if (payload && payload.state !== 'running') {
        logger.info('download', {
          state: payload.state, reason: payload.reason || 'none', done: payload.done, failed: payload.failed,
        });
      }
      send(channel, payload);
    },
  });
  const mediaDir = path.join(userData, 'media-tmp');
  const media = createMediaStore({ localFiles, engine, dir: mediaDir });
  const scheduler = createScheduler({
    getConfig: () => appState.getConfig(),
    getToken: () => tokenStore.get(),
    backupFolder: (folderId) => engine.backupFolder(folderId),
    cancelAll: () => engine.cancelAll(),
    send,
    onFolderChange: (id) => changeScan.noteChange(id),
    opts: {
      ...schedulerOpts,
      onState: (record) => {
        trayStatus.update();
        notifier.onRecord(record);
        // Codes and counts only: a record can hold paths.
        if (record && Number.isInteger(record.folderId)
          && ['done', 'error', 'paused', 'watch_failed'].includes(record.state)) {
          logger.info('backup', {
            folder: record.folderId,
            state: record.state,
            code: (record.errors && record.errors[0] && record.errors[0].code) || record.reason || 'none',
            errors: record.errors ? record.errors.length : 0,
          });
        }
        // A run just ended: count what is still not backed up.
        if (record && (record.state === 'done' || record.state === 'error')
          && Number.isInteger(record.folderId)) changeScan.refresh(record.folderId);
      },
    },
  });

  // The tray names a folder by the local path's last segment; the
  // server-owned name is not fetched for the tooltip (a server-side rename is
  // not reflected — recorded limitation).
  function folderDisplayName(id) {
    const config = appState.getConfig() || {};
    const link = config.folders && config.folders[String(id)];
    const seg = link && typeof link.localPath === 'string'
      ? link.localPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() : '';
    return seg || ('folder ' + id);
  }
  const trayStatus = createTrayStatus({
    getSnapshot: () => ({ ...scheduler.snapshot(), changes: changeScan.snapshot() }),
    nameOf: folderDisplayName,
    applyTooltip: (text) => { if (tray) tray.setToolTip(text); },
  });
  // Counts files that differ from the server, also with the window closed.
  const changeScan = createChangeScan({
    engine,
    // A stopped scheduler means signed out: nothing is scanned then.
    getLinked: () => {
      const snap = scheduler.snapshot();
      return snap.started ? snap.linked : [];
    },
    getRoot: (id) => {
      const link = ((appState.getConfig() || {}).folders || {})[String(id)];
      return link && typeof link.localPath === 'string' ? link.localPath : null;
    },
    isBusy: (id) => {
      const snap = scheduler.snapshot();
      // The engine queue also holds file actions and manual runs.
      if (engine.isBusy(id)) return true;
      // With automatic backup off the queue only parks folders, so it is not a run.
      return snap.running.includes(id)
        || (snap.enabled && !snap.held && snap.queued.includes(id));
    },
    send: (channel, payload) => send(channel, payload),
    onResult: () => trayStatus.update(),
  });
  // The tooltip must forget the old counts when the account changes.
  const changeScanForIpc = {
    refresh: (id) => changeScan.refresh(id),
    refreshAll: (opts) => changeScan.refreshAll(opts),
    snapshot: () => changeScan.snapshot(),
    reset: () => {
      changeScan.reset();
      trayStatus.update();
    },
  };
  // Held here, so the notice is not collected before the user clicks it.
  let lastNotice = null;
  function showSystemNotice({ title, body }) {
    const { Notification } = electron;
    if (!Notification || !Notification.isSupported()) return;
    lastNotice = new Notification({ title, body });
    lastNotice.on('click', () => showWindow());
    lastNotice.show();
  }
  const notifier = createFailureNotifier({
    isEnabled: () => appState.getConfig().notifications === true,
    nameOf: (id) => serverNames.get(id) || folderDisplayName(id),
    show: showNotification || showSystemNotice,
    windowMs: noticeWindowMs,
  });

  function busyKind() {
    const t = engine.transferKinds();
    // A folder download is also busy between two files.
    const download = t.download || downloader.isRunning();
    if (t.backup && download) return 'both';
    if (t.backup) return 'backup';
    return download ? 'download' : null;
  }
  async function askDialog(kind) {
    const options = quitDialogOptions(kind);
    const parent = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() ? win : null;
    if (!parent && process.platform === 'darwin' && typeof app.focus === 'function') app.focus({ steal: true });
    const r = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    return r.response === 1;
  }
  const ask = confirmQuit || askDialog;
  // Only explicit quit commands come here: OS shutdown and the updater are never held.
  function requestQuit() {
    const kind = busyKind();
    if (!kind) {
      app.quit();
      return;
    }
    if (quitAsking) return;
    quitAsking = true;
    Promise.resolve(ask(kind)).then((yes) => { if (yes) app.quit(); })
      .catch(() => logger.error('quit-dialog'))
      .finally(() => { quitAsking = false; });
  }
  const confirmInstall = () => (busyKind() ? ask('install') : true);

  // The window has its own session. The main process requests stay on the default session.
  const ui = session.fromPartition(UI_PARTITION);
  ui.protocol.handle(SCHEME, (request) => media.handle(request));
  ui.protocol.handle(APP_SCHEME, createAppHandler({ dir: path.join(__dirname, '..', 'renderer') }));
  ui.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === PERMITTED);
  });
  ui.setPermissionCheckHandler((_webContents, permission) => permission === PERMITTED);
  await ui.setProxy(CLOSED_PROXY);

  // Updates come from the signed-in server, with the device token.
  const getFeed = () => {
    const { serverUrl } = appState.getConfig();
    const token = tokenStore.get();
    return serverUrl && token ? { serverUrl, token } : null;
  };
  // The question for the user follows the same states that the window gets.
  let updatePrompt = null;
  const sendUpdate = (channel, payload) => {
    send(channel, payload);
    if (channel === EVENTS.UPDATE_STATE && updatePrompt) updatePrompt.onState(payload);
  };
  // Updates are optional: the factory (tests) or electron-updater, or nothing.
  const updater = updaterFactory
    ? updaterFactory({ send: sendUpdate, app, openExternal, confirmInstall })
    : createUpdater({
      autoUpdater: electronUpdater ? electronUpdater.autoUpdater : null,
      app,
      send: sendUpdate,
      openExternal,
      getFeed,
      confirmInstall,
      log: {
        error: (line) => {
          console.error(line);
          logger.error('updater', { code: String(line).split(' ').pop() });
        },
      },
    });
  updatePrompt = createUpdatePrompt({
    updater,
    isSignedIn: () => getFeed() !== null,
    getPrefs: () => appState.getConfig().updatePrompt,
    setPrefs: appState.setUpdatePrompt,
    send,
    schedule: updateSchedule,
    remindMs: updateRemindMs,
    log: {
      error: (line) => {
        console.error(line);
        logger.error('update-prompt');
      },
    },
  });

  const info = () => appInfo({ version });
  function openPage(page, check = false) {
    pendingPage = { page, check };
    showWindow();
    // A new window has not loaded yet: its page takes pendingPage at boot.
    send(EVENTS.NAVIGATE);
  }
  const menuActions = {
    settings: () => openPage('settings'),
    about: () => openPage('about'),
    checkUpdates: () => openPage('about', true),
    quit: () => requestQuit(),
    openLink: (id) => {
      Promise.resolve(openExternal(linkUrl(id, info()))).catch(() => logger.error('open-link'));
    },
  };

  const handlers = createHandlers({
    appState, localFiles, engine, scheduler, transport, dialog, getWindow: () => win, media,
    loginItem: loginItem || createLoginItem({ app }),
    trackRun: scheduler.trackRun,
    downloader,
    changeScan: changeScanForIpc,
    updater,
    updatePrompt,
    getAppInfo: info,
    openExternal,
    takeNavigation: () => {
      const page = pendingPage;
      pendingPage = null;
      return page;
    },
    showLog: () => {
      // Written first, so that the file exists when the folder opens.
      logger.info('show-log');
      (showItem || ((file) => shell.showItemInFolder(file)))(logger.file);
    },
    windowInfo: () => ({ closeActionSupported: keepsRunning(), platform: process.platform }),
    setWindowBackground: (colour) => {
      windowState.setBackground(colour);
      if (win && !win.isDestroyed()) win.setBackgroundColor(colour);
    },
  });
  registerIpc({
    ipcMain, handlers, isTrustedSender,
    onError: (channel, code) => logger.error('ipc', { channel, code }),
  });
  // Replaces Electron's default menu, before the first window.
  const { Menu } = electron;
  if (Menu && typeof Menu.setApplicationMenu === 'function') {
    Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate({
      platform: process.platform, isDev: !app.isPackaged, appName: PRODUCT_NAME, actions: menuActions,
    })));
  }
  updater.start();
  updatePrompt.start();

  if (seedToken) {
    // Harness-only: start from a known token, so the scheduler runs before the
    // renderer reports a migration result.
    tokenStore.set(seedToken);
  }
  scheduler.start();
  changeScan.start();

  // Said once: a close that leaves the app running is not what every user expects.
  function noticeStillRunning() {
    if (process.platform === 'darwin' || !keepsRunning() || windowState.noticeShown()) return;
    windowState.markNoticeShown();
    (showNotification || showSystemNotice)({
      title: 'Cloud Backup is still running',
      body: 'It stays in the system tray, next to the clock. To stop it, right-click the icon and choose Quit. '
        + 'You can change this in Settings.',
    });
  }

  function createWindow() {
    const dark = !(electron.nativeTheme && electron.nativeTheme.shouldUseDarkColors === false);
    const w = new BrowserWindow({
      ...windowState.options(),
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height,
      // Shown when the page has painted, over its own background colour: no white flash.
      show: false,
      backgroundColor: windowState.background() || DEFAULT_BACKGROUNDS[dark ? 'dark' : 'light'],
      title: 'Cloud Backup',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        partition: UI_PARTITION,
      },
    });
    win = w;
    let revealed = false;
    const reveal = () => {
      if (revealed || w.isDestroyed()) return;
      revealed = true;
      if (windowState.isMaximized()) w.maximize();
      w.show();
    };
    w.once('ready-to-show', reveal);
    // A page that never paints must not leave an invisible window.
    const fallback = setTimeout(reveal, 3000);
    if (fallback && typeof fallback.unref === 'function') fallback.unref();
    const contents = w.webContents;
    contents.on('context-menu', (_event, params) => {
      const template = contextMenuTemplate(params);
      if (!template) return;
      if (popupMenu) popupMenu(template, w);
      else electron.Menu.buildFromTemplate(template).popup({ window: w });
    });
    contents.on('render-process-gone', (_event, details) => {
      logger.error('renderer-gone', { reason: details && details.reason });
    });
    // Set before the page loads, so no navigation or new window gets through.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const name of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
      contents.on(name, (event) => event.preventDefault());
    }
    // A reload drops the page that held the addresses.
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) media.releaseAll();
    });
    // Back at the window: scans older than 20 seconds are redone.
    w.on('focus', () => changeScan.refreshAll({ maxAgeMs: 20000 }));
    w.on('close', (event) => {
      windowState.save(w);
      if (quitting) return;
      if (closeQuits()) {
        event.preventDefault();
        setImmediate(requestQuit);
        return;
      }
      noticeStillRunning();
    });
    w.on('closed', () => {
      if (win === w) {
        win = null;
        pendingPage = null;
      }
      media.releaseAll();
    });
    if (!app.isPackaged && process.env.NODE_ENV === 'development') contents.openDevTools();
    // Limits the network paths that WebRTC can use.
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    w.loadURL(APP_PAGE).catch((err) => {
      console.error('[main] page load failed:', err && (err.code || err.name));
      logger.error('page-load', { code: err && (err.code || err.name) });
    });
    return w;
  }

  /** Shows the live window, or builds a new one if it was closed. */
  function showWindow() {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return win;
    }
    return createWindow();
  }

  // A start at sign-in opens no window. The tray, the Dock or a second start opens one.
  if (!(startHidden && keepAlive)) createWindow();
  booted = true;
  if (keepAlive) {
    try {
      // macOS tints a file named *Template to match the menu bar.
      const iconPath = path.join(__dirname, '..', '..', 'assets',
        process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png');
      const nativeImage = electron.nativeImage;
      let icon;
      if (nativeImage && typeof nativeImage.createFromPath === 'function') {
        icon = nativeImage.createFromPath(iconPath);
        if (icon && typeof icon.isEmpty === 'function' && icon.isEmpty()) icon = undefined;
      }
      if (!icon && nativeImage && typeof nativeImage.createEmpty === 'function') {
        icon = nativeImage.createEmpty();
      }
      tray = createTray({
        electron, icon, tooltip: 'Cloud Backup', onOpen: trayOpen, onQuit: trayQuit,
        onCheckUpdates: menuActions.checkUpdates, onSettings: menuActions.settings,
        onAbout: menuActions.about,
      });
    } catch (err) {
      // A tray is optional. Without one, keepsRunning() decides whether to stay.
      tray = null;
    }
  }
  // With no tray and no keep-alive host, a hidden app could not be reached.
  if (!win && startHidden && !keepsRunning()) createWindow();
  // The tooltip must be correct from the first hover, not only after the
  // first scheduler record.
  trayStatus.update();
  app.on('activate', () => {
    if (!win || win.isDestroyed()) createWindow();
  });
  // The scheduler owns filesystem watchers and timers, so it stops with the app.
  app.on('before-quit', () => {
    quitting = true;
    logger.info('quit');
    scheduler.stop();
    changeScan.stop();
    updatePrompt.stop();
    updater.stop();
  });
  // Synchronous: the process can exit before an async removal ends.
  app.on('will-quit', () => {
    try {
      fs.rmSync(mediaDir, { recursive: true, force: true });
    } catch (err) {
      // Ignored: the next start removes it.
    }
  });

  return { trayOpen, trayQuit, trayTooltip: () => trayStatus.text() };
}

module.exports = { startApp };
