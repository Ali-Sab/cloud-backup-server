/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');
const app = require('../src/main/app');
const { startApp } = app;
const { APP_ID } = require('../src/main/app-identity');
const { BackupEngine } = require('../src/main/engine');
const { CHANNELS } = require('../src/main/ipc');
const { makeTmp, cleanupTmp, delay, deferred, waitFor, listTree, sha256 } = require('./helpers/tmp');
const { fakeNet } = require('./helpers/fake-net');

// The real scheduler, wrapped, so a test can see the instance app.js created
// without changing how the app builds it.
jest.mock('../src/main/scheduler', () => {
  const actual = jest.requireActual('../src/main/scheduler');
  return { ...actual, createScheduler: jest.fn((deps) => actual.createScheduler(deps)) };
});
const { createScheduler } = require('../src/main/scheduler');

// The real downloader, wrapped, so a test can send a job state through the app.
jest.mock('../src/main/download-all', () => {
  const actual = jest.requireActual('../src/main/download-all');
  return { ...actual, createDownloader: jest.fn((deps) => actual.createDownloader(deps)) };
});
const { createDownloader } = require('../src/main/download-all');
const { createTray } = require('../src/main/tray-icon');

const SRC = path.join(__dirname, '../src');
const PAGE = path.join(SRC, 'renderer', 'index.html');
const SERVER = 'https://backup.example';
const ACCOUNT = { id: 'a'.repeat(32), name: 'user-1' };
const PERMITTED = 'clipboard-sanitized-write';
const APP_PAGE = 'cbapp://app/index.html';
const UI_PARTITION = 'persist:app-ui';
const CLOSED_PROXY = { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:9', proxyBypassRules: '<-loopback>' };

const started = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const realNodeEnv = process.env.NODE_ENV;
const monitorsBefore = process.listeners('uncaughtExceptionMonitor');

afterEach(() => {
  // Closing the windows stops each local watcher.
  for (const fake of started.splice(0)) {
    for (const win of fake.windows) if (!win.destroyed) fake.closeWindow(win);
  }
  Object.defineProperty(process, 'platform', realPlatform);
  process.env.NODE_ENV = realNodeEnv;
  for (const listener of process.listeners('uncaughtExceptionMonitor')) {
    if (!monitorsBefore.includes(listener)) process.removeListener('uncaughtExceptionMonitor', listener);
  }
  jest.restoreAllMocks();
  cleanupTmp();
});

/** A fake of the Electron object that records every call. */
function fakeElectron({ lock = true, ready = Promise.resolve(), config, token, packaged = false, tray = true, iconExists = true } = {}) {
  const userData = makeTmp();
  if (config) fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify(config));
  if (token) {
    fs.writeFileSync(path.join(userData, 'token.bin'), Buffer.from('enc:' + token).toString('base64'));
  }
  // A temporary home, so that no test can reach the real one.
  const home = makeTmp();
  const fake = { userData, home, windows: [], handlers: new Map(), storageUses: [], order: [] };
  // Records the order of the session setup and the page load.
  const step = (name) => jest.fn(() => { fake.order.push(name); });
  fake.uiSession = {
    protocol: { handle: jest.fn((scheme) => { fake.order.push('handle:' + scheme); }) },
    setPermissionRequestHandler: step('permission-request'),
    setPermissionCheckHandler: step('permission-check'),
    setProxy: jest.fn(async () => { fake.order.push('setProxy'); }),
  };

  const app = new EventEmitter();
  app.isPackaged = packaged;
  app.requestSingleInstanceLock = jest.fn(() => lock);
  app.quit = jest.fn();
  app.focus = jest.fn();
  app.whenReady = jest.fn(() => ready);
  app.getPath = jest.fn((name) => {
    if (name === 'home') return home;
    if (name !== 'userData') throw new Error('unexpected path ' + name);
    return userData;
  });
  app.getAppPath = jest.fn(() => path.join(SRC, '..'));
  app.getVersion = jest.fn(() => '7.7.7');
  fake.launchItems = [];
  app.setLoginItemSettings = jest.fn(({ openAtLogin, name }) => {
    fake.launchItems = openAtLogin ? [{ name, scope: 'user', enabled: true }] : [];
  });
  app.getLoginItemSettings = jest.fn(() => ({ openAtLogin: false, launchItems: fake.launchItems }));

  class BrowserWindow extends EventEmitter {
    static getAllWindows() {
      return fake.windows.filter((w) => !w.destroyed);
    }

    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.minimized = false;
      this.maximized = false;
      this.visible = true;
      this.bounds = { x: 40, y: 50, width: 900, height: 700 };
      this.maximize = jest.fn();
      this.setBackgroundColor = jest.fn();
      this.log = [];
      const webContents = new EventEmitter();
      const on = webContents.on.bind(webContents);
      webContents.on = (name, fn) => {
        this.log.push(name);
        return on(name, fn);
      };
      webContents.setWindowOpenHandler = jest.fn((fn) => {
        this.log.push('window-open');
        this.windowOpen = fn;
      });
      webContents.openDevTools = jest.fn();
      webContents.setWebRTCIPHandlingPolicy = jest.fn(() => { this.log.push('webrtc'); });
      webContents.send = jest.fn(() => {
        if (this.destroyed) throw new Error('Object has been destroyed');
      });
      this.webContents = webContents;
      // The app must not use loadFile. It is here so that a use shows as a failed assertion.
      this.loadFile = jest.fn(async () => { this.log.push('loadFile'); });
      this.loadURL = jest.fn(async () => {
        this.log.push('loadURL');
        fake.order.push('loadURL');
        if (fake.loadError) throw fake.loadError;
      });
      this.restore = jest.fn();
      this.show = jest.fn();
      this.focus = jest.fn();
      fake.windows.push(this);
    }

    isDestroyed() { return this.destroyed; }

    isMinimized() { return this.minimized; }

    isMaximized() { return this.maximized; }

    isVisible() { return this.visible; }

    getNormalBounds() { return { ...this.bounds }; }

    /** As Electron: 'close' can be prevented, then 'closed' follows. */
    close() {
      const event = { defaultPrevented: false };
      event.preventDefault = () => { event.defaultPrevented = true; };
      this.emit('close', event);
      if (!event.defaultPrevented) fake.closeWindow(this);
      return event;
    }
  }

  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('enc:' + s),
    decryptString: (b) => b.toString().slice(4),
  };
  const safeStorage = new Proxy(storage, {
    get(target, key) {
      fake.storageUses.push(key);
      return target[key];
    },
  });

  fake.trays = [];
  fake.menuTemplates = [];
  fake.iconPaths = [];
  class Tray extends EventEmitter {
    constructor(icon) {
      super();
      if (!tray) throw new Error('no tray host');
      this.icon = icon;
      this.destroyed = false;
      fake.trays.push(this);
    }

    setToolTip(tooltip) { this.tooltip = tooltip; }

    setContextMenu(template) {
      this.menu = template;
      fake.menuTemplates.push(template);
    }

    isDestroyed() { return this.destroyed; }
  }
  const Menu = {
    buildFromTemplate: jest.fn((template) => template),
    setApplicationMenu: jest.fn((menu) => {
      fake.appMenu = menu;
      fake.order.push('menu');
    }),
  };
  const nativeImage = {
    // An empty image means a missing or unreadable file.
    createFromPath: jest.fn((file) => {
      fake.iconPaths.push(file);
      const empty = iconExists ? !fs.existsSync(file) : true;
      return { empty, isEmpty: () => empty };
    }),
    createEmpty: jest.fn(() => ({ empty: true, isEmpty: () => true })),
  };

  fake.netAnswer = async () => new Response('{}', { status: 200 });
  fake.electron = {
    app,
    BrowserWindow,
    safeStorage,
    Tray,
    Menu,
    nativeImage,
    ipcMain: {
      handle: jest.fn((channel, fn) => {
        if (fake.handlers.has(channel)) throw new Error('second handler for ' + channel);
        fake.handlers.set(channel, fn);
      }),
    },
    session: {
      fromPartition: jest.fn(() => fake.uiSession),
      defaultSession: {
        setPermissionRequestHandler: jest.fn(),
        setPermissionCheckHandler: jest.fn(),
      },
    },
    net: {
      fetch: jest.fn((...args) => fake.netAnswer(...args)),
      request: jest.fn(() => { throw new Error('no stream request expected'); }),
    },
    shell: {
      openExternal: jest.fn(async () => {}), openPath: jest.fn(async () => ''), showItemInFolder: jest.fn(),
    },
    protocol: { handle: jest.fn() },
    dialog: {
      showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
      showMessageBox: jest.fn(async () => ({ response: 0 })),
    },
  };

  fake.closeWindow = (win) => {
    win.destroyed = true;
    win.emit('closed');
  };
  fake.event = (win = fake.windows[fake.windows.length - 1], url = APP_PAGE) => ({
    sender: win.webContents, senderFrame: { url, parent: null },
  });
  fake.invoke = (name, ...args) => fake.handlers.get(CHANNELS[name])(fake.event(), ...args);
  started.push(fake);
  return fake;
}

const config = (extra = {}) => ({
  serverUrl: SERVER, account: ACCOUNT, folders: {}, autoBackup: true, startAtLogin: false, ...extra,
});

async function boot(options = {}, deps = {}) {
  const fake = fakeElectron(options);
  fake.started = await startApp(fake.electron, { noticeWindowMs: 0, ...deps });
  return fake;
}

/** The scheduler instance the last startApp() built. */
function lastScheduler() {
  const { results } = createScheduler.mock;
  return results[results.length - 1].value;
}

/** The deps object the last startApp() passed to createScheduler. */
function lastSchedulerDeps() {
  const { calls } = createScheduler.mock;
  return calls[calls.length - 1][0];
}

const sent = (win) => win.webContents.send.mock.calls;

describe('start', () => {
  test('W1: without the instance lock, the app quits and builds nothing', async () => {
    const fake = await boot({ lock: false });
    await delay(10);
    expect(fake.electron.app.quit).toHaveBeenCalledTimes(1);
    expect(fake.windows).toHaveLength(0);
    expect(fake.electron.ipcMain.handle).not.toHaveBeenCalled();
    expect(fake.storageUses).toEqual([]);
  });

  test('W2: before the app is ready, key storage is not used and the app events are registered', async () => {
    const ready = deferred();
    const fake = fakeElectron({ ready: ready.promise, config: config(), token: 'tok-1' });
    const pending = startApp(fake.electron);
    pending.catch(() => {});
    expect(fake.electron.app.listenerCount('second-instance')).toBe(1);
    expect(fake.electron.app.listenerCount('window-all-closed')).toBe(1);
    await delay(10);
    expect(fake.storageUses).toEqual([]);
    expect(fake.windows).toHaveLength(0);
    // A second instance before the window exists is harmless.
    expect(() => fake.electron.app.emit('second-instance')).not.toThrow();
    ready.resolve();
    await pending;
    expect(fake.storageUses).toContain('isEncryptionAvailable');
    expect(fake.windows).toHaveLength(1);
  });

  test('a second instance restores a minimized window and focuses it', async () => {
    const fake = await boot();
    const [win] = fake.windows;
    fake.electron.app.emit('second-instance');
    expect(win.restore).not.toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalledTimes(1);
    win.minimized = true;
    fake.electron.app.emit('second-instance');
    expect(win.restore).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(2);
    fake.closeWindow(win);
    expect(() => fake.electron.app.emit('second-instance')).not.toThrow();
    expect(win.focus).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['linux', 1],
    ['win32', 1],
    ['darwin', 0],
  ])('on %s, closing all windows quits %d times', async (platform, times) => {
    const fake = await boot();
    Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
    fake.electron.app.emit('window-all-closed');
    expect(fake.electron.app.quit).toHaveBeenCalledTimes(times);
  });

  test('W3: the window has the exact options and loads the app page', async () => {
    const fake = await boot();
    expect(fake.windows).toHaveLength(1);
    const [win] = fake.windows;
    const preload = path.join(SRC, 'preload.js');
    expect(win.options).toStrictEqual({
      width: 1024,
      height: 768,
      minWidth: 320,
      minHeight: 400,
      show: false,
      backgroundColor: '#0a0e19',
      title: 'Cloud Backup',
      webPreferences: {
        preload, contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
        webviewTag: false, partition: UI_PARTITION,
      },
    });
    expect(fs.existsSync(win.options.webPreferences.preload)).toBe(true);
    expect(win.loadURL.mock.calls).toStrictEqual([[APP_PAGE]]);
    expect(win.loadFile).not.toHaveBeenCalled();
    expect(win.webContents.openDevTools).not.toHaveBeenCalled();
  });

  test.each([
    ['development', false, 1],
    ['development', true, 0],
    ['production', false, 0],
  ])('with NODE_ENV %s and packaged %s, DevTools open %d times', async (env, packaged, times) => {
    process.env.NODE_ENV = env;
    const fake = await boot({ packaged });
    expect(fake.windows[0].webContents.openDevTools).toHaveBeenCalledTimes(times);
  });

  test('W4: new windows are denied and navigation is blocked, before the page loads', async () => {
    const fake = await boot();
    const [win] = fake.windows;
    const loadAt = win.log.indexOf('loadURL');
    expect(loadAt).toBeGreaterThanOrEqual(0);
    for (const name of ['window-open', 'will-navigate', 'will-redirect', 'will-attach-webview']) {
      expect(win.log.indexOf(name)).toBeGreaterThanOrEqual(0);
      expect(win.log.indexOf(name)).toBeLessThan(loadAt);
    }
    expect(win.windowOpen({ url: 'https://example.com' })).toStrictEqual({ action: 'deny' });
    for (const name of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
      for (const url of ['https://example.com', APP_PAGE]) {
        const event = { preventDefault: jest.fn(), url };
        win.webContents.emit(name, event, url);
        expect(event.preventDefault).toHaveBeenCalled();
      }
    }
    expect(fake.electron.shell.openExternal).not.toHaveBeenCalled();
  });

  test('W10: WebRTC IP handling is limited before the page loads', async () => {
    const fake = await boot();
    const [win] = fake.windows;
    expect(win.webContents.setWebRTCIPHandlingPolicy.mock.calls).toEqual([['disable_non_proxied_udp']]);
    expect(win.log).toContain('webrtc');
    expect(win.log.indexOf('webrtc')).toBeLessThan(win.log.indexOf('loadURL'));
  });

  test('W5: only the sanitized clipboard write is permitted', async () => {
    const fake = await boot();
    const { uiSession } = fake;
    expect(uiSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(uiSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    const [[request]] = uiSession.setPermissionRequestHandler.mock.calls;
    const [[allowed]] = uiSession.setPermissionCheckHandler.mock.calls;
    const { webContents } = fake.windows[0];
    for (const permission of [PERMITTED, 'notifications', 'media', 'geolocation', 'clipboard-read', 'openExternal']) {
      const callback = jest.fn();
      request(webContents, permission, callback);
      expect(callback.mock.calls).toEqual([[permission === PERMITTED]]);
      expect(allowed(webContents, permission)).toBe(permission === PERMITTED);
    }
  });

  test('the window session is set up before the page loads, and the default session is not', async () => {
    const fake = await boot();
    const { fromPartition, defaultSession } = fake.electron.session;
    expect(fromPartition.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (const call of fromPartition.mock.calls) expect(call).toEqual([UI_PARTITION]);
    expect(fake.uiSession.setProxy.mock.calls).toStrictEqual([[CLOSED_PROXY]]);
    const loadAt = fake.order.indexOf('loadURL');
    for (const name of ['handle:cbmedia', 'handle:cbapp', 'permission-request', 'permission-check', 'setProxy']) {
      expect(fake.order).toContain(name);
      expect(fake.order.indexOf(name)).toBeLessThan(loadAt);
    }
    expect(defaultSession.setPermissionRequestHandler).not.toHaveBeenCalled();
    expect(defaultSession.setPermissionCheckHandler).not.toHaveBeenCalled();
    expect(fake.electron.protocol.handle).not.toHaveBeenCalled();
  });

  test('no page loads until the session proxy is set', async () => {
    const fake = fakeElectron();
    const proxy = deferred();
    fake.uiSession.setProxy.mockImplementation(() => proxy.promise);
    const pending = startApp(fake.electron);
    pending.catch(() => {});
    await delay(10);
    expect(fake.uiSession.setProxy).toHaveBeenCalledTimes(1);
    fake.electron.app.emit('second-instance');
    fake.electron.app.emit('activate');
    expect(fake.windows.flatMap((w) => w.loadURL.mock.calls)).toEqual([]);
    proxy.resolve();
    await pending;
    expect(fake.windows).toHaveLength(1);
    expect(fake.windows[0].loadURL.mock.calls).toStrictEqual([[APP_PAGE]]);
  });

  test('a proxy that cannot be set stops the start, and no page loads', async () => {
    const fake = fakeElectron();
    fake.uiSession.setProxy.mockImplementation(async () => { throw new Error('proxy refused'); });
    await expect(startApp(fake.electron)).rejects.toThrow('proxy refused');
    expect(fake.windows.flatMap((w) => w.loadURL.mock.calls)).toEqual([]);
  });

  test('the window session serves the packaged page at the app address', async () => {
    const fake = await boot();
    const { calls } = fake.uiSession.protocol.handle.mock;
    expect(calls.map((c) => c[0])).toEqual(['cbmedia', 'cbapp']);
    const response = await calls[1][1](new Request(APP_PAGE));
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(fs.readFileSync(PAGE, 'utf8'));
  });

  test('the app module exports only startApp', () => {
    expect(Object.keys(app)).toEqual(['startApp']);
  });

  test('registers one handler for each channel', async () => {
    const fake = await boot();
    expect([...fake.handlers.keys()].sort()).toEqual(Object.values(CHANNELS).sort());
  });
});

describe('tray and keep-alive', () => {
  test('keepAlive builds a tray whose menu items open and quit', async () => {
    const fake = await boot({}, { keepAlive: true });
    expect(fake.trays).toHaveLength(1);
    const [tray] = fake.trays;
    expect(tray.tooltip).toBe('Cloud Backup');
    expect(tray.menu.filter((item) => item.type !== 'separator').map((item) => item.label))
      .toEqual(['Open Cloud Backup', 'Check for Updates…', 'Settings…', 'About Cloud Backup', 'Quit']);
    expect(tray.menu.map((item) => (item.type === 'separator' ? '-' : 'item')))
      .toEqual(['item', '-', 'item', 'item', 'item', '-', 'item']);
    // The real placeholder asset is loaded, not an empty image.
    expect(fake.iconPaths).toHaveLength(1);
    expect(fake.iconPaths[0]).toMatch(/assets[/\\]tray\.png$/);
    expect(tray.icon.empty).toBe(false);

    const [first] = fake.windows;
    fake.closeWindow(first);
    tray.menu.find((item) => item.label === 'Open Cloud Backup').click();
    expect(fake.windows).toHaveLength(2);
    expect(fake.windows[1].loadURL).toHaveBeenCalledTimes(1);

    tray.menu.find((item) => item.label === 'Quit').click();
    expect(fake.electron.app.quit).toHaveBeenCalledTimes(1);
  });

  test('a missing tray asset falls back to an empty image', async () => {
    const fake = await boot({ iconExists: false }, { keepAlive: true });
    const [tray] = fake.trays;
    expect(tray.icon.isEmpty()).toBe(true);
    expect(fake.electron.nativeImage.createEmpty).toHaveBeenCalledTimes(1);
  });

  test('trayOpen and trayQuit are the same handlers the tray menu uses', async () => {
    const fake = await boot({}, { keepAlive: true });
    const { trayOpen, trayQuit } = fake.started;
    trayOpen();
    expect(fake.windows).toHaveLength(1);
    expect(fake.windows[0].show).toHaveBeenCalledTimes(1);
    trayQuit();
    expect(fake.electron.app.quit).toHaveBeenCalledTimes(1);
  });

  test.each(['linux', 'win32', 'darwin'])(
    'with a tray, closing all windows does not quit on %s',
    async (platform) => {
      const fake = await boot({}, { keepAlive: true });
      expect(fake.trays).toHaveLength(1);
      Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
      fake.electron.app.emit('window-all-closed');
      expect(fake.electron.app.quit).not.toHaveBeenCalled();
    },
  );

  test('second-instance recreates a destroyed window', async () => {
    const fake = await boot();
    const [first] = fake.windows;
    fake.closeWindow(first);
    fake.electron.app.emit('second-instance');
    expect(fake.windows).toHaveLength(2);
    expect(fake.windows[1].loadURL).toHaveBeenCalledTimes(1);
  });

  test('keepAlive with no tray host quits on the last window, not an invisible app', async () => {
    const fake = await boot({ tray: false }, { keepAlive: true });
    expect(fake.trays).toEqual([]);
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
    fake.electron.app.emit('window-all-closed');
    expect(fake.electron.app.quit).toHaveBeenCalledTimes(1);
  });

  test('keepAliveWithoutTray keeps the app alive with no tray host', async () => {
    const fake = await boot({ tray: false }, { keepAlive: true, keepAliveWithoutTray: true });
    expect(fake.trays).toEqual([]);
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
    fake.electron.app.emit('window-all-closed');
    expect(fake.electron.app.quit).not.toHaveBeenCalled();
    // The returned Open handler still rebuilds a window.
    fake.closeWindow(fake.windows[0]);
    fake.started.trayOpen();
    expect(fake.windows).toHaveLength(2);
  });

  test('without keepAlive no tray is built and closing quits', async () => {
    const fake = await boot();
    expect(fake.trays).toEqual([]);
    expect(fake.iconPaths).toEqual([]);
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
    fake.electron.app.emit('window-all-closed');
    expect(fake.electron.app.quit).toHaveBeenCalledTimes(1);
  });

  const runningSnapshot = {
    started: true, held: false, enabled: true, running: [7], queued: [], linked: [7], states: {},
  };

  test('W11: scheduler records reach the tray tooltip through the shared mapping', async () => {
    const fake = await boot({
      config: config({ folders: { 7: { localPath: '/root/Documents' } } }), token: 'tok-1',
    }, { keepAlive: true });
    const scheduler = lastScheduler();
    const realSnapshot = scheduler.snapshot;
    scheduler.snapshot = () => runningSnapshot;

    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'running', at: 2 });
    expect(fake.trays[0].tooltip).toBe('Backing up 1 folder');
    expect(fake.started.trayTooltip()).toBe('Backing up 1 folder');

    const fetches = fake.electron.net.fetch.mock.calls.length;
    scheduler.snapshot = () => ({
      started: true, held: false, enabled: true, running: [], queued: [], linked: [7],
      states: { 7: { folderId: 7, state: 'error', at: 3, retryAt: 4 } },
    });
    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'error', at: 3, retryAt: 4 });
    expect(fake.trays[0].tooltip).toBe('Last error in Documents');
    // The name comes from the config path segment, not an extra GET folders.
    expect(fake.electron.net.fetch.mock.calls.length).toBe(fetches);

    scheduler.snapshot = realSnapshot;
  });

  test('W11: the tooltip text is kept without a tray host', async () => {
    const fake = await boot({
      config: config({ folders: { 7: { localPath: '/root/Documents' } } }), token: 'tok-1',
    });
    const scheduler = lastScheduler();
    const realSnapshot = scheduler.snapshot;
    scheduler.snapshot = () => runningSnapshot;

    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'running', at: 2 });
    expect(fake.started.trayTooltip()).toBe('Backing up 1 folder');

    scheduler.snapshot = realSnapshot;
  });

  test('W11: stop clears the tooltip back to the neutral text', async () => {
    const fake = await boot({
      config: config({ folders: { 7: { localPath: '/root/Documents' } } }), token: 'tok-1',
    }, { keepAlive: true });
    const scheduler = lastScheduler();
    const realSnapshot = scheduler.snapshot;
    scheduler.snapshot = () => runningSnapshot;

    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'running', at: 2 });
    expect(fake.trays[0].tooltip).toBe('Backing up 1 folder');

    scheduler.snapshot = realSnapshot;
    scheduler.stop();
    expect(fake.trays[0].tooltip).toBe('Cloud Backup');
    expect(fake.started.trayTooltip()).toBe('Cloud Backup');
  });

  test('a failed manual backup reaches the tray and a window opened later', async () => {
    const fake = await boot({
      config: config({ folders: { 7: { localPath: path.join(makeTmp(), 'Documents') } } }),
      token: 'tok-1',
    }, { keepAlive: true });
    // Stopped, so no automatic run or queue takes part. A manual run still reports.
    lastScheduler().stop();
    // A valid rules answer, so the run reaches the missing root.
    fake.netAnswer = async () => new Response('{"patterns":[]}', { status: 200 });
    expect(fake.trays[0].tooltip).toBe('Cloud Backup');

    await expect(fake.invoke('backupFolder', 7))
      .resolves.toMatchObject({ ok: true, data: { state: 'unavailable' } });
    expect(fake.trays[0].tooltip).toBe('Last error in Documents');

    fake.closeWindow(fake.windows[0]);
    fake.started.trayOpen();
    expect(fake.windows).toHaveLength(2);
    await expect(fake.invoke('getSchedulerState'))
      .resolves.toMatchObject({ ok: true, data: { unclean: { 7: { failed: true } } } });
  });

  test('W11: the tooltip updates as the tray is created and reports auto-backup off', async () => {
    const fake = await boot({
      config: config({
        folders: { 7: { localPath: makeTmp() } }, autoBackupMigrated: true, autoBackup: false,
      }),
      token: 'tok-1',
    }, { keepAlive: true });
    // The tray is created with 'Cloud Backup', then the immediate update
    // replaces it with the setting's real state.
    expect(fake.trays[0].tooltip).toBe('Auto-backup off');
    lastScheduler().stop();
  });
});

describe('sender check', () => {
  const forbidden = { ok: false, error: { code: 'forbidden' } };
  const fileHref = pathToFileURL(PAGE).href;

  async function ask(fake, event) {
    return fake.handlers.get(CHANNELS.getAppState)(event);
  }

  test('W6: accepts the main frame of the page, with or without a fragment', async () => {
    const fake = await boot();
    for (const url of [APP_PAGE, APP_PAGE + '#', APP_PAGE + '#section']) {
      await expect(ask(fake, fake.event(fake.windows[0], url))).resolves.toMatchObject({ ok: true });
    }
  });

  test.each([
    ['another sender', (win) => ({ sender: {}, senderFrame: { url: APP_PAGE, parent: null } })],
    ['a child frame', (win) => ({ sender: win.webContents, senderFrame: { url: APP_PAGE, parent: {} } })],
    ['a null frame', (win) => ({ sender: win.webContents, senderFrame: null })],
    ['no frame', (win) => ({ sender: win.webContents })],
    ...[
      ['an https page', 'https://backup.example/index.html'],
      ['an https page with the app host and path', 'https://app/index.html'],
      ['the page file as a file URL', fileHref],
      ['another file page', pathToFileURL(path.join(SRC, 'renderer', 'other.html')).href],
      ['a file URL with a host', fileHref.replace('file://', 'file://host')],
      ['a file page on a share', 'file://fileserver/share/app/src/renderer/index.html'],
      ['another app file', 'cbapp://app/other.html'],
      ['another app host', 'cbapp://other/index.html'],
      ['the page with a query', APP_PAGE + '?x=1'],
      ['a URL that does not parse', 'not a url'],
      ['an empty URL', ''],
    ].map(([label, url]) => [label, (win) => ({ sender: win.webContents, senderFrame: { url, parent: null } })]),
  ])('W6: refuses %s', async (_label, make) => {
    const fake = await boot();
    // The app page is accepted, so the refusal comes from this sender.
    await expect(ask(fake, fake.event(fake.windows[0]))).resolves.toMatchObject({ ok: true });
    await expect(ask(fake, make(fake.windows[0]))).resolves.toStrictEqual(forbidden);
  });
});

describe('wiring', () => {
  const folders = { method: 'GET', path: '/backup/api/folders' };

  test('the app state comes from the user data folder', async () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
    const fake = await boot({ config: config(), token: 'tok-1' });
    await expect(fake.invoke('getAppState')).resolves.toStrictEqual({
      ok: true,
      data: {
        serverUrl: SERVER, account: 'user-1', signedIn: true, signingIn: false, persistent: true,
        configError: false, autoBackup: true, autoBackupMigrated: false, notifications: true,
        startAtLoginSupported: false, startAtLogin: false,
        closeAction: 'tray', closeActionSupported: false, platform: 'linux',
      },
    });
  });

  test('W7: a 401 sends auth-expired, removes the token and stops the scheduler', async () => {
    const fake = await boot({ config: config(), token: 'tok-1' });
    const scheduler = lastScheduler();
    jest.spyOn(scheduler, 'stop');
    fake.netAnswer = async () => new Response('{"error":"authentication required"}', { status: 401 });
    await expect(fake.invoke('apiRequest', folders)).resolves.toStrictEqual({
      ok: true, data: { status: 401, body: { error: 'authentication required' } },
    });
    const [url, init] = fake.electron.net.fetch.mock.calls[0];
    expect(url).toBe(SERVER + '/backup/api/folders');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok-1');
    expect(sent(fake.windows[0])).toEqual([['auth-expired', {}]]);
    expect(scheduler.stop).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(fake.userData, 'token.bin'))).toBe(false);
    await expect(fake.invoke('apiRequest', folders))
      .resolves.toStrictEqual({ ok: false, error: { code: 'signed_out' } });
  });

  describe('media addresses', () => {
    /** An app with one linked folder that holds a video, and one open address for it. */
    async function withVideo() {
      const root = makeTmp();
      fs.writeFileSync(path.join(root, 'a.mp4'), 'video bytes');
      const fake = await boot({ config: config({ folders: { 7: { localPath: root } } }), token: 'tok-1' });
      const opened = await fake.invoke('openMedia', { folderId: 7, path: 'a.mp4', source: 'local' });
      expect(opened).toMatchObject({ ok: true });
      const [[, handler]] = fake.uiSession.protocol.handle.mock.calls;
      const get = () => handler(new Request(opened.data.url));
      const before = await get();
      expect(before.status).toBe(200);
      await expect(before.text()).resolves.toBe('video bytes');
      return { fake, get };
    }

    test('the window session handles the media scheme and the app scheme, once each', async () => {
      const fake = await boot();
      expect(fake.uiSession.protocol.handle.mock.calls)
        .toEqual([['cbmedia', expect.any(Function)], ['cbapp', expect.any(Function)]]);
      const [[, handler]] = fake.uiSession.protocol.handle.mock.calls;
      const response = await handler(new Request('cbmedia://media/00000000-0000-0000-0000-000000000000'));
      expect(response.status).toBe(404);
    });

    test('closing the window releases the addresses', async () => {
      const { fake, get } = await withVideo();
      fake.closeWindow(fake.windows[0]);
      await delay(5);
      expect((await get()).status).toBe(404);
    });

    test('an expired sign-in releases the addresses', async () => {
      const { fake, get } = await withVideo();
      fake.netAnswer = async () => new Response('{"error":"authentication required"}', { status: 401 });
      await fake.invoke('apiRequest', folders);
      await delay(5);
      expect((await get()).status).toBe(404);
    });

    test('copies left in userData by an earlier run are removed at start', async () => {
      const fake = fakeElectron();
      const left = path.join(fake.userData, 'media-tmp', 'm-old');
      fs.mkdirSync(left, { recursive: true });
      fs.writeFileSync(path.join(left, 'clip'), 'left by a crash');
      await startApp(fake.electron);
      expect(fs.existsSync(left)).toBe(false);
    });

    /** A temporary copy that a cloud preview of this run would hold. */
    function makeCopy(fake) {
      const dir = path.join(fake.userData, 'media-tmp');
      fs.mkdirSync(path.join(dir, 'm-live'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'm-live', 'clip'), 'cloud bytes');
      return dir;
    }

    test('will-quit removes the temporary copies before it returns', async () => {
      const fake = await boot();
      const dir = makeCopy(fake);
      fake.electron.app.emit('will-quit');
      // No wait: the process can exit at once.
      expect(fs.existsSync(dir)).toBe(false);
      expect(fs.existsSync(fake.userData)).toBe(true);
    });

    test('a removal that fails at quit does not throw', async () => {
      const fake = await boot();
      makeCopy(fake);
      const rm = jest.spyOn(fs, 'rmSync').mockImplementation(() => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      });
      expect(() => fake.electron.app.emit('will-quit')).not.toThrow();
      expect(rm).toHaveBeenCalled();
      rm.mockRestore();
    });

    test('a reload of the main frame releases the addresses', async () => {
      const { fake, get } = await withVideo();
      fake.windows[0].webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      await delay(5);
      expect((await get()).status).toBe(404);
    });

    test.each([
      ['a subframe load', { isMainFrame: false, isSameDocument: false }],
      ['a move within the page', { isMainFrame: true, isSameDocument: true }],
    ])('%s keeps the addresses', async (_label, details) => {
      const { fake, get } = await withVideo();
      fake.windows[0].webContents.emit('did-start-navigation', details);
      await delay(5);
      expect((await get()).status).toBe(200);
    });

    test('an address opened while sign-out waits for the server is released too', async () => {
      const { fake } = await withVideo();
      const asked = deferred();
      const answer = deferred();
      fake.netAnswer = async () => {
        asked.resolve();
        await answer.promise;
        return new Response(null, { status: 204 });
      };
      const signingOut = fake.invoke('signOut');
      await asked.promise;
      const late = await fake.invoke('openMedia', { folderId: 7, path: 'a.mp4', source: 'local' });
      expect(late).toMatchObject({ ok: true });
      answer.resolve();
      await expect(signingOut).resolves.toMatchObject({ ok: true });
      const [[, handler]] = fake.uiSession.protocol.handle.mock.calls;
      expect((await handler(new Request(late.data.url))).status).toBe(404);
    });
  });

  test('before-quit stops the scheduler', async () => {
    const fake = await boot({ config: config(), token: 'tok-1' });
    const scheduler = lastScheduler();
    jest.spyOn(scheduler, 'stop');
    fake.electron.app.emit('before-quit');
    expect(scheduler.stop).toHaveBeenCalledTimes(1);
  });

  test('sign-out stops the scheduler before it waits for the server', async () => {
    const fake = await boot({ config: config(), token: 'tok-1' });
    const scheduler = lastScheduler();
    jest.spyOn(scheduler, 'stop');
    await fake.invoke('signOut');
    expect(scheduler.stop).toHaveBeenCalledTimes(1);
  });

  test('a failed auth check does not sign out', async () => {
    const fake = await boot({ config: config(), token: 'tok-1' });
    fake.netAnswer = async () => new Response('{"error":"auth_check_unavailable"}', { status: 503 });
    await expect(fake.invoke('apiRequest', folders)).resolves.toMatchObject({ ok: true, data: { status: 503 } });
    expect(sent(fake.windows[0])).toEqual([]);
    expect(fs.existsSync(path.join(fake.userData, 'token.bin'))).toBe(true);
  });

  test('sign-in uses the host name, the system browser and a post with no authorization', async () => {
    const startSignIn = jest.fn(() => ({
      promise: Promise.resolve({
        token: 'tok-2', subject: 'user-1', deviceName: 'pc', accountId: ACCOUNT.id,
      }),
      cancel() {},
    }));
    const fake = await boot({ config: config() }, { startSignIn, hostname: () => 'my-host' });
    await expect(fake.invoke('signIn'))
      .resolves.toStrictEqual({ ok: true, data: { subject: 'user-1', linksCleared: false } });
    const [deps] = startSignIn.mock.calls[0];
    expect(deps).toMatchObject({ serverUrl: SERVER, deviceName: 'my-host' });
    await deps.openExternal(SERVER + '/backup/oauth/start');
    expect(fake.electron.shell.openExternal.mock.calls).toEqual([[SERVER + '/backup/oauth/start']]);
    await deps.postJson(SERVER + '/backup/api/device/token', { code: 'c' });
    const [, init] = fake.electron.net.fetch.mock.calls[0];
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    const stored = fs.readFileSync(path.join(fake.userData, 'token.bin'), 'utf8');
    expect(Buffer.from(stored, 'base64').toString()).toBe('enc:tok-2');
  });

  test('a changed server is saved to config.json in the user data folder', async () => {
    const fake = await boot();
    await expect(fake.invoke('setServerUrl', SERVER + '/'))
      .resolves.toStrictEqual({ ok: true, data: { serverUrl: SERVER, changed: true } });
    const saved = JSON.parse(fs.readFileSync(path.join(fake.userData, 'config.json'), 'utf8'));
    expect(saved.serverUrl).toBe(SERVER);
  });

  test('the server change dialog warns, and Cancel is the default', async () => {
    const fake = await boot({ config: config(), token: 'tok-1' });
    const configFile = path.join(fake.userData, 'config.json');
    const before = fs.readFileSync(configFile, 'utf8');
    await expect(fake.invoke('setServerUrl', 'https://other.example/'))
      .resolves.toStrictEqual({ ok: false, error: { code: 'cancelled' } });
    const { calls } = fake.electron.dialog.showMessageBox.mock;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect(calls[0][0]).toBe(fake.windows[0]);
    expect(calls[0][1]).toStrictEqual({
      type: 'warning',
      title: 'Change server',
      message: 'Change the server to https://other.example?',
      detail: 'Current server: ' + SERVER + '\n'
        + 'Changing the server signs you out and unlinks folders on this PC. '
        + 'Continue only if you asked for this change.',
      buttons: ['Cancel', 'Change server'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(fake.userData, 'token.bin'))).toBe(true);
  });

  test('only the Change server button changes the server', async () => {
    const fake = await boot({ config: config(), token: 'tok-1' });
    fake.electron.dialog.showMessageBox.mockResolvedValue({ response: 1 });
    await expect(fake.invoke('setServerUrl', 'https://other.example'))
      .resolves.toStrictEqual({ ok: true, data: { serverUrl: 'https://other.example', changed: true } });
    expect(fake.electron.dialog.showMessageBox).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(fs.readFileSync(path.join(fake.userData, 'config.json'), 'utf8'));
    expect(saved.serverUrl).toBe('https://other.example');
  });

  test('a picked folder can be linked and is read through the app state', async () => {
    const docs = makeTmp();
    fs.writeFileSync(path.join(docs, 'a.txt'), 'x');
    const fake = await boot({ config: config(), token: 'tok-1' });
    await expect(fake.invoke('linkFolder', 7, docs))
      .resolves.toStrictEqual({ ok: false, error: { code: 'path_not_selected' } });
    fake.electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [docs] });
    await fake.invoke('selectDirectory');
    expect(fake.electron.dialog.showOpenDialog.mock.calls[0][0]).toBe(fake.windows[0]);
    await expect(fake.invoke('linkFolder', 7, docs)).resolves.toStrictEqual({ ok: true, data: {} });
    const listing = await fake.invoke('readDirectory', 7);
    expect(listing.data.entries.map((e) => e.relativePath)).toEqual(['a.txt']);
    await fake.invoke('openFile', 7, 'a.txt');
    expect(fake.electron.shell.openPath).toHaveBeenCalledWith(fs.realpathSync(path.join(docs, 'a.txt')));
  });

  const missingRoot = () => config({ folders: { 7: { localPath: path.join(makeTmp(), 'gone') } } });

  test('engine progress goes to the window, and a failed send is ignored', async () => {
    const fake = await boot({ config: missingRoot(), token: 'tok-1' });
    const [win] = fake.windows;
    // A valid rules answer, so the run reaches the missing root.
    fake.netAnswer = async () => new Response('{"patterns":[]}', { status: 200 });
    await expect(fake.invoke('backupFolder', 7))
      .resolves.toMatchObject({ ok: true, data: { state: 'unavailable' } });
    expect(sent(win).map((c) => c[0])).toEqual(['backup-progress', 'backup-progress']);
    expect(sent(win)[0][1]).toMatchObject({ folderId: 7, phase: 'scanning' });
    win.webContents.send.mockImplementation(() => { throw new Error('render process gone'); });
    await expect(fake.invoke('backupFolder', 7))
      .resolves.toMatchObject({ ok: true, data: { state: 'unavailable' } });
  });

  test('nothing is sent to a destroyed window', async () => {
    const fake = await boot({ config: missingRoot(), token: 'tok-1' });
    const [win] = fake.windows;
    const event = fake.event(win);
    win.destroyed = true;
    await fake.handlers.get(CHANNELS.backupFolder)(event, 7);
    expect(sent(win)).toEqual([]);
  });

  test('W8: after the window closes, nothing is sent and its sender is refused', async () => {
    const fake = await boot({ config: config(), token: 'tok-1' });
    const [win] = fake.windows;
    const event = fake.event(win);
    const answer = deferred();
    fake.netAnswer = () => answer.promise;
    const pending = fake.handlers.get(CHANNELS.apiRequest)(event, folders);
    await waitFor(() => fake.electron.net.fetch.mock.calls.length === 1);
    fake.closeWindow(win);
    answer.resolve(new Response('{}', { status: 401 }));
    await expect(pending).resolves.toMatchObject({ ok: true, data: { status: 401 } });
    expect(sent(win)).toEqual([]);
    await expect(fake.handlers.get(CHANNELS.getAppState)(event))
      .resolves.toStrictEqual({ ok: false, error: { code: 'forbidden' } });
  });

  test('W8: activate creates one window, with no second handler registration', async () => {
    const fake = await boot();
    const count = fake.electron.ipcMain.handle.mock.calls.length;
    fake.electron.app.emit('activate');
    await delay(5);
    expect(fake.windows).toHaveLength(1);
    fake.closeWindow(fake.windows[0]);
    fake.electron.app.emit('activate');
    fake.electron.app.emit('activate');
    await delay(5);
    expect(fake.windows).toHaveLength(2);
    expect(fake.windows[1].loadURL).toHaveBeenCalledTimes(1);
    expect(fake.electron.ipcMain.handle).toHaveBeenCalledTimes(count);
    await expect(fake.invoke('getAppState')).resolves.toMatchObject({ ok: true });
  });
});

describe('failure notices', () => {
  const NOTICE = {
    title: 'Backup failed',
    body: 'Automatic backup of "Documents" keeps failing. Open Cloud Backup to check it.',
  };
  const linked = (extra) => ({
    config: config({ folders: { 7: { localPath: '/root/Documents' } }, ...extra }), token: 'tok-1',
  });
  const failTwice = () => {
    const { onState } = lastSchedulerDeps().opts;
    onState({ folderId: 7, state: 'error', at: 1, retryAt: 2 });
    onState({ folderId: 7, state: 'error', at: 3, retryAt: 4 });
  };

  /** A stand-in for Electron's Notification class that records each instance. */
  function fakeNotification({ supported = true } = {}) {
    const made = [];
    class Notification extends EventEmitter {
      static isSupported() { return supported; }

      constructor(options) {
        super();
        this.options = options;
        this.show = jest.fn();
        made.push(this);
      }
    }
    return { Notification, made };
  }

  test('two error records call the injected showNotification once', async () => {
    const showNotification = jest.fn();
    await boot(linked(), { showNotification });
    const { onState } = lastSchedulerDeps().opts;
    onState({ folderId: 7, state: 'error', at: 1, retryAt: 2 });
    expect(showNotification).not.toHaveBeenCalled();
    onState({ folderId: 7, state: 'error', at: 3, retryAt: 4 });
    onState({ folderId: 7, state: 'error', at: 5, retryAt: 6 });
    expect(showNotification.mock.calls).toStrictEqual([[NOTICE]]);
  });

  test('the setting is read from the config, and a change applies without a restart', async () => {
    const showNotification = jest.fn();
    const fake = await boot(linked({ notifications: false }), { showNotification });
    failTwice();
    expect(showNotification).not.toHaveBeenCalled();

    await expect(fake.invoke('setSettings', { notifications: true })).resolves.toMatchObject({ ok: true });
    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'done', at: 5 });
    failTwice();
    expect(showNotification).toHaveBeenCalledTimes(1);

    await expect(fake.invoke('setSettings', { notifications: false })).resolves.toMatchObject({ ok: true });
    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'done', at: 6 });
    failTwice();
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  const named = (name) => ({
    title: 'Backup failed',
    body: 'Automatic backup of "' + name + '" keeps failing. Open Cloud Backup to check it.',
  });

  /** Reads the folder list as the dashboard does, with the given server answer. */
  async function listFolders(fake, body, status = 200) {
    fake.netAnswer = async () => new Response(JSON.stringify(body), { status });
    await expect(fake.invoke('apiRequest', { method: 'GET', path: '/backup/api/folders' }))
      .resolves.toStrictEqual({ ok: true, data: { status, body } });
  }

  /** The notice of a new run of two failures. */
  function nextNotice(showNotification) {
    showNotification.mockClear();
    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'done', at: 5 });
    failTwice();
    expect(showNotification).toHaveBeenCalledTimes(1);
    return showNotification.mock.calls[0][0];
  }

  test('the notice names the folder as the server does, as on the dashboard card', async () => {
    const showNotification = jest.fn();
    const fake = await boot(linked(), { showNotification });
    await listFolders(fake, { folders: [{ id: 8, name: 'Other' }, { id: 7, name: 'Holiday photos' }] });
    expect(nextNotice(showNotification)).toStrictEqual(named('Holiday photos'));

    // A rename shows in the next list.
    await listFolders(fake, { folders: [{ id: 7, name: 'Summer' }] });
    expect(nextNotice(showNotification)).toStrictEqual(named('Summer'));

    // A folder that left the list has the local name again.
    await listFolders(fake, { folders: [{ id: 8, name: 'Other' }] });
    expect(nextNotice(showNotification)).toStrictEqual(NOTICE);
  });

  test.each([
    ['an error answer', { error: 'internal' }, 500],
    ['an answer with no list', {}, 200],
  ])('%s to the folder list keeps the known server name', async (_label, body, status) => {
    const showNotification = jest.fn();
    const fake = await boot(linked(), { showNotification });
    await listFolders(fake, { folders: [{ id: 7, name: 'Holiday photos' }] });
    await listFolders(fake, body, status);
    expect(nextNotice(showNotification)).toStrictEqual(named('Holiday photos'));
  });

  test('schedulerOpts reach createScheduler, and cannot replace the app listener', async () => {
    const showNotification = jest.fn();
    const other = jest.fn();
    await boot(linked(), { showNotification, schedulerOpts: { retryDelaysMs: [500], onState: other } });
    expect(lastSchedulerDeps().opts.retryDelaysMs).toStrictEqual([500]);
    failTwice();
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  test('by default the notice is an Electron notification, and a click shows the window', async () => {
    const { Notification, made } = fakeNotification();
    const fake = fakeElectron(linked());
    fake.electron.Notification = Notification;
    await startApp(fake.electron, { noticeWindowMs: 0 });
    failTwice();
    expect(made).toHaveLength(1);
    expect(made[0].options).toStrictEqual(NOTICE);
    expect(made[0].show).toHaveBeenCalledTimes(1);

    const [win] = fake.windows;
    expect(win.focus).not.toHaveBeenCalled();
    made[0].emit('click');
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);

    // A click after the window is gone builds a new one.
    fake.closeWindow(win);
    made[0].emit('click');
    expect(fake.windows).toHaveLength(2);
  });

  test('where notifications are not supported, none is built', async () => {
    const { Notification, made } = fakeNotification({ supported: false });
    const fake = fakeElectron(linked());
    fake.electron.Notification = Notification;
    await startApp(fake.electron);
    expect(failTwice).not.toThrow();
    expect(made).toHaveLength(0);
  });

  test.each([
    ['win32', false, [[process.execPath]]],
    ['win32', true, [[APP_ID]]],
    ['linux', false, []],
  ])('on %s (packaged %s), the app user model ID is set as Windows needs it', async (platform, packaged, calls) => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
    const fake = fakeElectron({ packaged });
    fake.electron.app.setAppUserModelId = jest.fn();
    await startApp(fake.electron);
    expect(fake.electron.app.setAppUserModelId.mock.calls).toStrictEqual(calls);
  });
});

describe('start with the computer', () => {
  const fakeLoginItem = () => {
    const item = {
      supported: true, enabled: false,
      isEnabled: jest.fn(() => item.enabled),
      set: jest.fn((open) => { item.enabled = open; }),
    };
    return item;
  };
  const savedConfig = (fake) => JSON.parse(fs.readFileSync(path.join(fake.userData, 'config.json'), 'utf8'));

  test('the loginItem option drives the state and the setting, and the config is not written', async () => {
    const loginItem = fakeLoginItem();
    const fake = await boot({ config: config() }, { loginItem });
    await expect(fake.invoke('setSettings', { startAtLogin: true }))
      .resolves.toStrictEqual({ ok: true, data: {} });
    expect(loginItem.set.mock.calls).toStrictEqual([[true]]);
    await expect(fake.invoke('getAppState'))
      .resolves.toMatchObject({ data: { startAtLoginSupported: true, startAtLogin: true } });
    expect(savedConfig(fake).startAtLogin).toBe(false);
  });

  test.each([
    ['a value that is not a boolean', { startAtLogin: 'yes' }],
    ['a second key', { startAtLogin: true, autoBackup: false }],
  ])('%s is refused and changes nothing', async (_label, arg) => {
    const loginItem = fakeLoginItem();
    const fake = await boot({ config: config() }, { loginItem });
    await expect(fake.invoke('setSettings', arg))
      .resolves.toStrictEqual({ ok: false, error: { code: 'invalid_argument' } });
    expect(loginItem.set).not.toHaveBeenCalled();
    expect(savedConfig(fake)).toMatchObject({ autoBackup: true, startAtLogin: false });
  });

  test('the default login item uses the app of this process', async () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
    const fake = await boot({ config: config() });
    await expect(fake.invoke('setSettings', { startAtLogin: true }))
      .resolves.toStrictEqual({ ok: true, data: {} });
    expect(fake.electron.app.setLoginItemSettings.mock.calls).toStrictEqual([[{
      openAtLogin: true,
      name: 'Cloud Backup',
      path: `"${process.execPath}"`,
      args: [`"${path.join(SRC, '..')}"`, '--hidden'],
    }]]);
    await expect(fake.invoke('getAppState'))
      .resolves.toMatchObject({ data: { startAtLoginSupported: true, startAtLogin: true } });
  });

  test('a hidden start with a tray opens no window until one is asked for', async () => {
    const fake = await boot({}, { keepAlive: true, startHidden: true });
    expect(fake.trays).toHaveLength(1);
    expect(fake.windows).toHaveLength(0);
    fake.started.trayOpen();
    expect(fake.windows).toHaveLength(1);
    expect(fake.windows[0].loadURL).toHaveBeenCalledTimes(1);
  });

  test.each(['second-instance', 'activate'])('after a hidden start, %s opens the window', async (event) => {
    const fake = await boot({}, { keepAlive: true, startHidden: true });
    expect(fake.windows).toHaveLength(0);
    fake.electron.app.emit(event);
    expect(fake.windows).toHaveLength(1);
  });

  test('a hidden start still runs the backup', async () => {
    const fake = await boot({
      config: config({ folders: { 7: { localPath: makeTmp() } }, autoBackupMigrated: true }),
      token: 'tok-1',
    }, { keepAlive: true, startHidden: true });
    expect(fake.windows).toHaveLength(0);
    expect(lastScheduler().snapshot()).toMatchObject({ started: true, enabled: true });
    lastScheduler().stop();
  });

  test('a headless host with keepAliveWithoutTray stays hidden', async () => {
    const fake = await boot({ tray: false },
      { keepAlive: true, keepAliveWithoutTray: true, startHidden: true });
    expect(fake.windows).toHaveLength(0);
  });

  test.each([
    ['a hidden start with no tray host', { tray: false }, { keepAlive: true, startHidden: true }],
    ['a hidden start without keep-alive', {}, { startHidden: true }],
    ['a normal start with a tray', {}, { keepAlive: true }],
  ])('%s opens exactly one window', async (_label, options, deps) => {
    const fake = await boot(options, deps);
    expect(fake.windows).toHaveLength(1);
    expect(fake.windows[0].loadURL).toHaveBeenCalledTimes(1);
  });
});

describe('main.js', () => {
  const source = () => fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');

  test('W9: only starts the app module, with keep-alive on', () => {
    for (const gone of ['ipcMain', 'createServer', 'E2E_', '--user-data-dir']) {
      expect(source()).not.toContain(gone);
    }
    expect(source()).toMatch(/require\(\s*'\.\/main\/app'\s*\)/);
    // The shipped entry opts in, so the real app has a tray and runs after close.
    expect(source()).toMatch(/startApp\(\s*electron\s*,\s*\{\s*keepAlive:\s*true\b/);
  });

  test('a start at sign-in passes --hidden on as startHidden', () => {
    expect(source()).toMatch(/startHidden:\s*process\.argv\.includes\(\s*'--hidden'\s*\)/);
  });

  test('the schemes are registered before the app module starts', () => {
    const text = source();
    const registered = text.search(/require\(\s*'\.\/main\/app-scheme'\s*\)\.registerSchemes\(\s*electron\.protocol\s*\)/);
    expect(registered).toBeGreaterThanOrEqual(0);
    expect(registered).toBeLessThan(text.indexOf('startApp('));
  });

  test('the data folder is pinned before the app module starts', () => {
    const text = source();
    const pinned = text.indexOf('pinUserDataPath(');
    const started = text.indexOf('startApp(');
    expect(pinned).toBeGreaterThanOrEqual(0);
    expect(started).toBeGreaterThanOrEqual(0);
    expect(pinned).toBeLessThan(started);
  });
});

describe('download of a whole folder', () => {
  const FILES = { 'd/a': 'first file', 'd/b': 'second file', 'top': 'top file' };
  const folders = { method: 'GET', path: '/backup/api/folders' };

  /** The app with folder 7 linked and three server-only files. Each content request waits. */
  async function cloud({ netLogout } = {}) {
    const root = makeTmp();
    const other = makeTmp();
    const fake = await boot({
      config: config({
        autoBackup: false, folders: { 7: { localPath: root }, 8: { localPath: other } },
      }),
      token: 'tok-1',
    });
    const version = (rel, i) => ({
      id: 100 + i, version: 1, sha256: sha256(FILES[rel]), size: Buffer.byteLength(FILES[rel]),
      mtime_ms: 1600000000000, created_at: 1600000000000, restored_from_version_id: null, device_name: 'pc',
    });
    const names = Object.keys(FILES);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    const answers = { unauthorized: false };
    fake.netAnswer = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/auth/logout')) {
        if (netLogout) await netLogout.promise;
        return new Response(null, { status: 204 });
      }
      if (answers.unauthorized) return json({ error: 'authentication required' }, 401);
      if (u.pathname.endsWith('/exclusions')) return json({ patterns: [] });
      if (u.pathname.endsWith('/files')) {
        return json({
          files: names.map((p, i) => ({ path: p, missing_since: null, current: version(p, i) })),
          next_after: '',
        });
      }
      if (u.pathname.endsWith('/dirs')) return json({ dirs: [], next_after: '' });
      const rel = u.searchParams.get('path');
      if (u.pathname.endsWith('/file') && names.includes(rel)) {
        const current = version(rel, names.indexOf(rel));
        return json({ file: { path: rel, missing_since: null, current }, versions: [current] });
      }
      return json({ folders: [] });
    };
    const requests = [];
    const net = fakeNet({ onEnd: (req) => requests.push(req) });
    fake.electron.net.request = net.request;
    const release = (i) => {
      const rel = new URL(requests[i].options.url).searchParams.get('path');
      requests[i].respond(200, Buffer.from(FILES[rel]));
    };
    const state = async () => (await fake.invoke('getDownload')).data;
    const ended = async () => {
      let now = await state();
      const end = Date.now() + 2000;
      while (!now || now.state === 'running') {
        if (Date.now() > end) throw new Error('the download did not end');
        await delay(5);
        now = await state();
      }
      return now;
    };
    const start = async (prefix = 'd') => {
      await expect(fake.invoke('downloadAll', 7, prefix))
        .resolves.toMatchObject({ ok: true, data: { started: true, state: { folderId: 7, prefix } } });
      await waitFor(() => requests.length === 1);
    };
    return { fake, root, other, requests, release, state, ended, start, answers };
  }

  /** No later file is asked for after the held one ends. */
  async function expectNoSecondFile(t) {
    await t.ended();
    await delay(30);
    expect(t.requests).toHaveLength(1);
    expect(fs.existsSync(path.join(t.root, 'd', 'b'))).toBe(false);
  }

  test('with no job, the state is null and cancel is accepted', async () => {
    const { fake } = await cloud();
    await expect(fake.invoke('getDownload')).resolves.toStrictEqual({ ok: true, data: null });
    await expect(fake.invoke('cancelDownload')).resolves.toMatchObject({ ok: true });
  });

  test('downloads the files below the prefix and sends the progress to the window', async () => {
    const t = await cloud();
    await t.start('d');
    await expect(t.fake.invoke('downloadAll', 7, ''))
      .resolves.toStrictEqual({ ok: false, error: { code: 'download_running' } });
    t.release(0);
    await waitFor(() => t.requests.length === 2);
    t.release(1);
    await expect(t.ended()).resolves.toMatchObject({ state: 'done', done: 2, total: 2 });
    expect(fs.readFileSync(path.join(t.root, 'd', 'a'), 'utf8')).toBe(FILES['d/a']);
    expect(fs.readFileSync(path.join(t.root, 'd', 'b'), 'utf8')).toBe(FILES['d/b']);
    expect(fs.existsSync(path.join(t.root, 'top'))).toBe(false);
    const progress = sent(t.fake.windows[0]).filter(([channel]) => channel === 'download-progress');
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress[progress.length - 1][1]).toMatchObject({ folderId: 7, state: 'done', done: 2 });
  });

  test('a bad prefix is refused', async () => {
    const t = await cloud();
    const result = await t.fake.invoke('downloadAll', 7, '../x');
    expect(result.ok).toBe(false);
    expect(['invalid_argument', 'unsupported_path']).toContain(result.error.code);
    expect(t.requests).toHaveLength(0);
  });

  test('lists the files below the prefix and writes nothing', async () => {
    const t = await cloud();
    await expect(t.fake.invoke('downloadList', 7, 'd')).resolves.toStrictEqual({
      ok: true, data: { files: [{ path: 'd/a', size: 10 }, { path: 'd/b', size: 11 }] },
    });
    await delay(10);
    expect(t.requests).toHaveLength(0);
    expect(listTree(t.root)).toEqual([]);
    await expect(t.state()).resolves.toBeNull();
  });

  test('a list with a bad prefix is refused', async () => {
    const t = await cloud();
    await expect(t.fake.invoke('downloadList', 7, '../x'))
      .resolves.toStrictEqual({ ok: false, error: { code: 'invalid_argument' } });
  });

  test('cancel at once cuts the current file and starts no second one', async () => {
    const t = await cloud();
    await t.start();
    await expect(t.fake.invoke('cancelDownload')).resolves.toMatchObject({ ok: true });
    t.release(0);
    await expectNoSecondFile(t);
    // The cancel hit file one: it is neither done nor failed.
    await expect(t.state()).resolves.toMatchObject({ state: 'cancelled', done: 0, failed: 0 });
  });

  test('sign-out cancels before it waits for the server', async () => {
    const logout = deferred();
    const t = await cloud({ netLogout: logout });
    await t.start();
    const signingOut = t.fake.invoke('signOut');
    await delay(10);
    t.release(0);
    await expectNoSecondFile(t);
    await expect(t.state()).resolves.toMatchObject({ state: 'cancelled' });
    logout.resolve();
    await expect(signingOut).resolves.toMatchObject({ ok: true });
  });

  test('an expired sign-in cancels', async () => {
    const t = await cloud();
    await t.start();
    t.answers.unauthorized = true;
    await t.fake.invoke('apiRequest', folders);
    t.release(0);
    await expectNoSecondFile(t);
    await expect(t.state()).resolves.toMatchObject({ state: 'cancelled' });
  });

  test('a server change cancels and writes nothing', async () => {
    const t = await cloud();
    t.fake.electron.dialog.showMessageBox.mockResolvedValue({ response: 1 });
    await t.start();
    await expect(t.fake.invoke('setServerUrl', 'https://other.example')).resolves.toMatchObject({ ok: true });
    t.release(0);
    await expectNoSecondFile(t);
    expect((await t.state()).state).not.toBe('done');
    expect(listTree(t.root).filter((p) => p !== 'd')).toEqual([]);
  });

  test('unlinking the folder cancels', async () => {
    const t = await cloud();
    await t.start();
    await expect(t.fake.invoke('unlinkFolder', 7)).resolves.toMatchObject({ ok: true });
    t.release(0);
    await expectNoSecondFile(t);
    expect((await t.state()).state).not.toBe('done');
    expect(listTree(t.root).filter((p) => p !== 'd')).toEqual([]);
  });

  test('unlinking another folder does not cancel', async () => {
    const t = await cloud();
    await t.start();
    await t.fake.invoke('unlinkFolder', 8);
    t.release(0);
    await waitFor(() => t.requests.length === 2);
    t.release(1);
    await expect(t.ended()).resolves.toMatchObject({ state: 'done', done: 2 });
  });

  test('a closed window does not stop the job', async () => {
    const t = await cloud();
    await t.start();
    t.fake.closeWindow(t.fake.windows[0]);
    t.release(0);
    await waitFor(() => t.requests.length === 2);
    t.release(1);
    await waitFor(() => fs.existsSync(path.join(t.root, 'd', 'b')));
    expect(fs.readFileSync(path.join(t.root, 'd', 'b'), 'utf8')).toBe(FILES['d/b']);
  });
});

describe('the change scan in the main process', () => {
  const doneSnapshot = (enabled) => ({
    started: true, held: false, enabled, running: [], queued: [], linked: [7],
    states: { 7: { folderId: 7, state: 'done', at: 1 } },
  });
  const realCount = BackupEngine.prototype.countChanges;
  let answer;

  beforeEach(() => {
    answer = { ok: true, changed: 2, outdated: 2, fresh: 0 };
    // A fake scan: no disk, no server. The real method is put back after each test.
    BackupEngine.prototype.countChanges = jest.fn(async () => answer);
  });

  afterEach(() => {
    if (realCount) BackupEngine.prototype.countChanges = realCount;
    else delete BackupEngine.prototype.countChanges;
  });

  async function appWithFolder(enabled = true) {
    const fake = await boot({
      config: config({ folders: { 7: { localPath: '/root/Documents' } }, autoBackup: enabled }),
      token: 'tok-1',
    }, { keepAlive: true });
    const scheduler = lastScheduler();
    // No automatic run takes part; the snapshot is the one a finished folder has.
    scheduler.stop();
    scheduler.snapshot = () => doneSnapshot(enabled);
    return fake;
  }

  test('CA1: a window focus scans, and the tooltip then says how many files are to back up', async () => {
    const fake = await appWithFolder(true);
    fake.windows[0].emit('focus');
    await waitFor(() => fake.trays[0].tooltip === '2 files to back up');
    expect(BackupEngine.prototype.countChanges).toHaveBeenCalledWith(7);
    expect(fake.started.trayTooltip()).toBe('2 files to back up');
  });

  test('CA1: with automatic backup off the tooltip says both', async () => {
    const fake = await appWithFolder(false);
    fake.windows[0].emit('focus');
    await waitFor(() => fake.trays[0].tooltip === 'Automatic backup is off \u00b7 2 files to back up');
  });

  test('CA1: one file says 1 file to back up', async () => {
    const fake = await appWithFolder(true);
    answer = { ok: true, changed: 1, outdated: 1, fresh: 0 };
    fake.windows[0].emit('focus');
    await waitFor(() => fake.trays[0].tooltip === '1 file to back up');
  });

  test('CA1: a clean scan gives the up-to-date tooltip, a failed one the app name', async () => {
    const fake = await appWithFolder(true);
    answer = { ok: true, changed: 0, outdated: 0, fresh: 3 };
    fake.windows[0].emit('focus');
    await waitFor(() => fake.trays[0].tooltip === 'All folders up to date');
    answer = { ok: false, changed: 0, outdated: 0, fresh: 0, code: 'server_unavailable' };
    await fake.invoke('changesRefresh', 7);
    await waitFor(() => fake.trays[0].tooltip === 'Cloud Backup');
  });

  test('CA1: without any scan the tooltip never says all folders are up to date', async () => {
    const fake = await appWithFolder(true);
    // The record says done, but no scan has an answer yet.
    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'done', at: 1 });
    expect(fake.started.trayTooltip()).toBe('Cloud Backup');
  });

  test('CA2: a second focus inside 20 seconds does not scan again', async () => {
    const fake = await appWithFolder(true);
    fake.windows[0].emit('focus');
    await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length === 1);
    await delay(30);
    fake.windows[0].emit('focus');
    await delay(50);
    expect(BackupEngine.prototype.countChanges).toHaveBeenCalledTimes(1);
  });

  test('CA2: a window opened later from the tray scans on focus too', async () => {
    const fake = await appWithFolder(true);
    fake.closeWindow(fake.windows[0]);
    fake.started.trayOpen();
    expect(fake.windows).toHaveLength(2);
    fake.windows[1].emit('focus');
    await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length === 1);
  });

  test('CA3: the result reaches the window as a folder-changes event with counts only', async () => {
    const fake = await appWithFolder(true);
    fake.windows[0].emit('focus');
    await waitFor(() => sent(fake.windows[0]).some(([channel]) => channel === 'folder-changes'));
    const [, payload] = sent(fake.windows[0]).find(([channel]) => channel === 'folder-changes');
    expect(payload).toEqual({
      folderId: 7, ok: true, changed: 2, conflicts: 0, serverNewer: 0, at: expect.any(Number),
    });
  });

  test('CA4: changes:get returns the results and changes:refresh scans one folder', async () => {
    const fake = await appWithFolder(true);
    await expect(fake.invoke('changesGet')).resolves.toStrictEqual({ ok: true, data: {} });
    await expect(fake.invoke('changesRefresh', 7)).resolves.toMatchObject({ ok: true });
    await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length === 1);
    let got;
    for (let i = 0; i < 200; i += 1) {
      got = await fake.invoke('changesGet');
      if (got.data && got.data[7]) break;
      await delay(5);
    }
    expect(got).toMatchObject({ ok: true, data: { 7: { ok: true, changed: 2 } } });
  });

  test('CA4: changes:refresh takes a numeric string as the folder id', async () => {
    const fake = await appWithFolder(true);
    await expect(fake.invoke('changesRefresh', '7')).resolves.toMatchObject({ ok: true });
    await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length === 1);
    expect(BackupEngine.prototype.countChanges).toHaveBeenCalledWith(7);
  });

  test('CA4: changes:refresh refuses a folder id that is not an integer', async () => {
    const fake = await appWithFolder(true);
    await expect(fake.invoke('changesRefresh', '7x')).resolves.toMatchObject({ ok: false });
    await expect(fake.invoke('changesRefresh', 1.5)).resolves.toMatchObject({ ok: false });
    await delay(30);
    expect(BackupEngine.prototype.countChanges).not.toHaveBeenCalled();
  });

  test('CA5: sign-out clears the results and the tooltip stops saying out of date', async () => {
    const fake = await appWithFolder(true);
    fake.windows[0].emit('focus');
    await waitFor(() => fake.trays[0].tooltip === '2 files to back up');
    await expect(fake.invoke('signOut')).resolves.toMatchObject({ ok: true });
    await expect(fake.invoke('changesGet')).resolves.toStrictEqual({ ok: true, data: {} });
    expect(fake.started.trayTooltip()).not.toMatch(/to back up/);
    expect(fake.trays[0].tooltip).not.toMatch(/to back up/);
  });

  // SEC-1: a 401 clears the scan, and the tray shows it at once.
  test('CA5: an expired sign-in clears the results and the tray tooltip', async () => {
    const fake = await appWithFolder(true);
    fake.windows[0].emit('focus');
    await waitFor(() => fake.trays[0].tooltip === '2 files to back up');
    fake.netAnswer = async () => new Response('{"error":"authentication required"}', { status: 401 });
    await fake.invoke('apiRequest', { method: 'GET', path: '/backup/api/folders' });
    expect(sent(fake.windows[0]).some(([channel]) => channel === 'auth-expired')).toBe(true);
    await expect(fake.invoke('changesGet')).resolves.toMatchObject({ data: {} });
    expect(fake.trays[0].tooltip).toBe('Cloud Backup');
    expect(fake.started.trayTooltip()).toBe('Cloud Backup');
  });

  // LOGIC-1: the scan skips a folder that the engine queue holds, and does not stall behind it.
  test('CA8: a folder the engine holds is not scanned, the others are', async () => {
    const fake = await appWithFolder(true);
    const snapshot = { ...doneSnapshot(true), linked: [7, 8], states: {} };
    lastScheduler().snapshot = () => snapshot;
    const spy = jest.spyOn(BackupEngine.prototype, 'isBusy').mockImplementation((id) => id === 7);
    try {
      fake.windows[0].emit('focus');
      await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length >= 1);
      await delay(40);
      expect(BackupEngine.prototype.countChanges.mock.calls.map((c) => c[0])).toEqual([8]);
      spy.mockImplementation(() => false);
      await fake.invoke('changesRefresh', 7);
      await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.some((c) => c[0] === 7));
    } finally {
      spy.mockRestore();
    }
  });

  test('CA8: a folder the engine holds is not scanned even with the scheduler idle', async () => {
    const fake = await appWithFolder(false);
    const spy = jest.spyOn(BackupEngine.prototype, 'isBusy').mockReturnValue(true);
    try {
      fake.windows[0].emit('focus');
      await fake.invoke('changesRefresh', 7);
      await delay(60);
      expect(BackupEngine.prototype.countChanges).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('CA8: a folder the scheduler runs is not scanned', async () => {
    const fake = await appWithFolder(true);
    lastScheduler().snapshot = () => ({ ...doneSnapshot(true), running: [7] });
    fake.windows[0].emit('focus');
    await delay(60);
    expect(BackupEngine.prototype.countChanges).not.toHaveBeenCalled();
  });

  test('CA6: a scheduler record that ends a run rescans the folder', async () => {
    const fake = await appWithFolder(true);
    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'done', at: 5 });
    await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length === 1);
    answer = { ok: true, changed: 0, outdated: 0, fresh: 1 };
    lastSchedulerDeps().opts.onState({ folderId: 7, state: 'error', at: 6 });
    await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length === 2);
    expect(fake.windows).toHaveLength(1);
  });

  test('CA7: a watcher event on the folder scans it with automatic backup off, 2 seconds later', async () => {
    const fake = await appWithFolder(false);
    lastSchedulerDeps().onFolderChange(7);
    expect(BackupEngine.prototype.countChanges).not.toHaveBeenCalled();
    await waitFor(() => BackupEngine.prototype.countChanges.mock.calls.length === 1, 4000);
    await waitFor(() => fake.trays[0].tooltip === 'Automatic backup is off \u00b7 2 files to back up');
  });
});

describe('updates', () => {
  const INJECTED = {
    phase: 'available', version: '2.0.0', percent: null, errorCode: null,
    canInstall: true, currentVersion: '1.0.0',
  };

  /** A stand-in for createUpdater's API, so a test can see each call. */
  function fakeUpdater() {
    return {
      start: jest.fn(() => true),
      stop: jest.fn(),
      state: jest.fn(() => INJECTED),
      check: jest.fn(),
      download: jest.fn(),
      install: jest.fn(),
      updateNow: jest.fn(() => INJECTED),
      openReleasePage: jest.fn(),
    };
  }

  test('the factory gets send, app, openExternal and confirmInstall', async () => {
    const updater = fakeUpdater();
    const updaterFactory = jest.fn(() => updater);
    const fake = await boot({}, { updaterFactory });

    expect(updaterFactory).toHaveBeenCalledTimes(1);
    const [deps] = updaterFactory.mock.calls[0];
    expect(Object.keys(deps).sort()).toEqual(['app', 'confirmInstall', 'openExternal', 'send']);
    expect(deps.app).toBe(fake.electron.app);

    deps.send('probe', { a: 1 });
    expect(fake.windows[0].webContents.send).toHaveBeenCalledWith('probe', { a: 1 });

    await deps.openExternal('https://example.com/page');
    expect(fake.electron.shell.openExternal).toHaveBeenCalledWith('https://example.com/page');
  });

  test('the updater starts once, and before-quit stops it', async () => {
    const updater = fakeUpdater();
    const fake = await boot({}, { updaterFactory: () => updater });

    expect(updater.start).toHaveBeenCalledTimes(1);
    expect(updater.stop).not.toHaveBeenCalled();
    fake.electron.app.emit('before-quit');
    expect(updater.stop).toHaveBeenCalledTimes(1);
  });

  test('getUpdateState returns the injected state', async () => {
    const updater = fakeUpdater();
    const fake = await boot({}, { updaterFactory: () => updater });

    await expect(fake.invoke('getUpdateState')).resolves.toStrictEqual({ ok: true, data: INJECTED });
    expect(updater.state).toHaveBeenCalledTimes(1);
  });

  test('with no updater options the state is unsupported', async () => {
    const fake = await boot();
    await expect(fake.invoke('getUpdateState'))
      .resolves.toMatchObject({ ok: true, data: { phase: 'unsupported' } });
  });

  test('a packaged app with electron-updater gets a working updater', async () => {
    const autoUpdater = new EventEmitter();
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.checkForUpdates = jest.fn(async () => {});
    autoUpdater.downloadUpdate = jest.fn(async () => []);
    autoUpdater.quitAndInstall = jest.fn();
    autoUpdater.setFeedURL = jest.fn();

    const fake = await boot(
      { packaged: true, config: config(), token: 'tok' },
      { electronUpdater: { autoUpdater }, updateSchedule: null },
    );
    await expect(fake.invoke('getUpdateState'))
      .resolves.toMatchObject({ ok: true, data: { phase: 'idle' } });
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);

    await fake.invoke('checkForUpdates');
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    // The feed is the signed-in server, with its token.
    expect(autoUpdater.setFeedURL.mock.calls).toEqual([[
      { provider: 'generic', url: SERVER + '/backup/api/releases/files/' },
    ]]);
    expect(autoUpdater.requestHeaders).toEqual({ Authorization: 'Bearer tok' });
  });

  describe('the update question', () => {
    const FAST = { firstDelayMs: 5, tickMs: 5, everyMs: 1 };

    /** An updater whose check offers 2.0.0 at once, through the send it was given. */
    async function bootPrompt(options = { config: config(), token: 'tok' }, deps = {}) {
      let current = { ...INJECTED, phase: 'idle', version: null };
      let send;
      const updater = fakeUpdater();
      updater.state.mockImplementation(() => ({ ...current }));
      updater.check.mockImplementation(() => {
        current = { ...INJECTED };
        send('update-state', { ...current });
      });
      const fake = await boot(options, {
        updaterFactory: (given) => { send = given.send; return updater; },
        updateSchedule: FAST,
        ...deps,
      });
      const prompts = () => sent(fake.windows[0]).filter(([channel]) => channel === 'update-prompt');
      return { fake, updater, prompts };
    }

    const saved = (fake) => JSON.parse(fs.readFileSync(path.join(fake.userData, 'config.json'), 'utf8'));
    const OFFER = { version: '2.0.0', currentVersion: '1.0.0', canInstall: true };

    test('an automatic check asks the window once, and the answer reaches the config file', async () => {
      const { fake, prompts } = await bootPrompt();
      await waitFor(() => prompts().length > 0);
      expect(prompts()).toEqual([['update-prompt', OFFER]]);
      // The state still reaches the window.
      expect(sent(fake.windows[0]).some(([channel]) => channel === 'update-state')).toBe(true);
      await expect(fake.invoke('getUpdatePrompt')).resolves.toStrictEqual({ ok: true, data: OFFER });

      await expect(fake.invoke('answerUpdatePrompt', 'never')).resolves.toMatchObject({ ok: true });
      expect(saved(fake).updatePrompt).toEqual({ skip: '2.0.0', later: null });
      await expect(fake.invoke('getUpdatePrompt')).resolves.toStrictEqual({ ok: true, data: null });
      fake.electron.app.emit('before-quit');
    });

    test('updateRemindMs sets the time of the next question', async () => {
      const { fake, prompts } = await bootPrompt(undefined, { updateRemindMs: 5000 });
      await waitFor(() => prompts().length > 0);
      const before = Date.now();
      await fake.invoke('answerUpdatePrompt', 'later');
      const after = Date.now();
      const { later } = saved(fake).updatePrompt;
      expect(later.version).toBe('2.0.0');
      expect(later.at).toBeGreaterThanOrEqual(before + 5000);
      expect(later.at).toBeLessThanOrEqual(after + 5000);
      fake.electron.app.emit('before-quit');
    });

    test('before-quit stops the automatic check', async () => {
      const { fake, updater } = await bootPrompt({ config: config(), token: 'tok' }, {
        updateSchedule: { firstDelayMs: 200, tickMs: 200, everyMs: 1 },
      });
      fake.electron.app.emit('before-quit');
      await delay(500);
      expect(updater.check).not.toHaveBeenCalled();
      // Positive control: without the quit the same schedule checks.
      const live = await bootPrompt({ config: config(), token: 'tok' }, {
        updateSchedule: { firstDelayMs: 200, tickMs: 200, everyMs: 1 },
      });
      await waitFor(() => live.updater.check.mock.calls.length > 0);
      live.fake.electron.app.emit('before-quit');
    });

    test('a signed-out app does not check', async () => {
      const signedOut = await bootPrompt({ config: config() });
      const signedInApp = await bootPrompt();
      await waitFor(() => signedInApp.updater.check.mock.calls.length > 0);
      await delay(50);
      expect(signedOut.updater.check).not.toHaveBeenCalled();
      signedOut.fake.electron.app.emit('before-quit');
      signedInApp.fake.electron.app.emit('before-quit');
    });
  });
});

const HOME_URL = 'https://github.com/Ali-Sab/cloud-backup-server';
const logFile = (fake) => path.join(fake.userData, 'logs', 'main.log');
/** The log lines without their time, which each line must start with. */
function logLines(fake) {
  if (!fs.existsSync(logFile(fake))) return [];
  return fs.readFileSync(logFile(fake), 'utf8').split('\n').filter(Boolean).map((line) => {
    expect(line).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /);
    return line.slice(line.indexOf(' ') + 1);
  });
}
const linesOf = (fake, event) => logLines(fake).filter((line) => line.split(' ')[1] === event);
const flatMenu = (items) => items.flatMap((item) => [item, ...flatMenu(item.submenu || [])]);
function menuItem(items, label) {
  const found = flatMenu(items).find((item) => item.label === label);
  expect([label, !!found]).toEqual([label, true]);
  return found;
}

describe('menus and navigation', () => {
  const ITEMS = [
    ['Check for Updates…', { page: 'about', check: true }],
    ['Settings…', { page: 'settings', check: false }],
    ['About Cloud Backup', { page: 'about', check: false }],
  ];
  const nothing = { ok: true, data: null };

  test('the application menu is set before the first page loads', async () => {
    const fake = await boot();
    expect(fake.electron.Menu.setApplicationMenu).toHaveBeenCalledTimes(1);
    expect(fake.order).toContain('menu');
    expect(fake.order.indexOf('menu')).toBeLessThan(fake.order.indexOf('loadURL'));
    expect(menuItem(fake.appMenu, 'Settings…').accelerator).toBe('CmdOrCtrl+,');
  });

  test.each([[false, true], [true, false]])('packaged %s: the developer items are there: %s', async (packaged, dev) => {
    const fake = await boot({ packaged });
    expect(flatMenu(fake.appMenu).some((item) => item.role === 'toggleDevTools')).toBe(dev);
  });

  describe.each(['tray', 'application'])('from the %s menu', (which) => {
    const menuOf = (fake) => (which === 'tray' ? fake.trays[0].menu : fake.appMenu);

    test.each(ITEMS)('%s with no window opens one that takes the page once', async (label, page) => {
      const fake = await boot({}, { keepAlive: true });
      fake.closeWindow(fake.windows[0]);
      menuItem(menuOf(fake), label).click();
      expect(fake.windows).toHaveLength(2);
      await expect(fake.invoke('takeNavigation')).resolves.toStrictEqual({ ok: true, data: page });
      await expect(fake.invoke('takeNavigation')).resolves.toStrictEqual(nothing);
    });

    test.each(ITEMS)('%s with an open window shows it and tells it', async (label, page) => {
      const fake = await boot({}, { keepAlive: true });
      const [win] = fake.windows;
      menuItem(menuOf(fake), label).click();
      expect(fake.windows).toHaveLength(1);
      expect(win.focus).toHaveBeenCalledTimes(1);
      expect(sent(win).filter(([channel]) => channel === 'navigate')).toEqual([['navigate', {}]]);
      await expect(fake.invoke('takeNavigation')).resolves.toStrictEqual({ ok: true, data: page });
    });
  });

  test('closing the window drops a page that it did not take', async () => {
    const fake = await boot({}, { keepAlive: true });
    menuItem(fake.trays[0].menu, 'Settings…').click();
    fake.closeWindow(fake.windows[0]);
    fake.electron.app.emit('second-instance');
    expect(fake.windows).toHaveLength(2);
    await expect(fake.invoke('takeNavigation')).resolves.toStrictEqual(nothing);
  });

  test('a tray without the new handlers ignores a click', () => {
    class Tray { setToolTip() {} setContextMenu(menu) { this.menu = menu; } }
    const tray = createTray({ electron: { Tray, Menu: { buildFromTemplate: (t) => t } } });
    for (const [label] of ITEMS) {
      const item = menuItem(tray.menu, label);
      expect(() => item.click()).not.toThrow();
    }
  });

  test('the Help links open the fixed URLs through openUrl', async () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
    const openUrl = jest.fn(async () => {});
    const fake = await boot({}, { openUrl, appVersion: '0.1.1' });
    menuItem(fake.appMenu, 'Source Code').click();
    menuItem(fake.appMenu, 'Report a Problem').click();
    menuItem(fake.appMenu, 'Licence').click();
    expect(openUrl.mock.calls).toEqual([
      [HOME_URL],
      [`${HOME_URL}/issues/new?body=Cloud%20Backup%200.1.1%2C%20Linux%2C%20${process.arch}%0A%0A`],
      [HOME_URL + '/blob/main/LICENSE'],
    ]);
    expect(fake.electron.shell.openExternal).not.toHaveBeenCalled();
  });

  test('without openUrl the shell opens the link', async () => {
    const fake = await boot();
    menuItem(fake.appMenu, 'Source Code').click();
    expect(fake.electron.shell.openExternal.mock.calls).toEqual([[HOME_URL]]);
  });

  test('a link that does not open is logged and not left unhandled', async () => {
    const openUrl = jest.fn(async () => { throw new Error('/usr/bin/xdg-open failed'); });
    const fake = await boot({}, { openUrl });
    menuItem(fake.appMenu, 'Source Code').click();
    await waitFor(() => linesOf(fake, 'open-link').length === 1);
    expect(linesOf(fake, 'open-link')).toEqual(['ERROR open-link']);
  });
});

describe('app info and the log', () => {
  test.each([
    ['the appVersion option', { appVersion: '0.1.1' }, '0.1.1'],
    ['the app', {}, '7.7.7'],
  ])('the version comes from %s, in the info and the first log line', async (_label, deps, version) => {
    const fake = await boot({}, deps);
    await expect(fake.invoke('getAppInfo')).resolves.toStrictEqual({
      ok: true,
      data: {
        version, electron: process.versions.electron || '', chromium: process.versions.chrome || '',
        platform: process.platform, arch: process.arch,
        repo: 'github.com/Ali-Sab/cloud-backup-server',
      },
    });
    expect(logLines(fake)[0]).toBe(`INFO start version=${version} platform=${process.platform}`);
  });

  test('showLog shows the log file with showItem', async () => {
    const showItem = jest.fn();
    const fake = await boot({}, { showItem });
    await expect(fake.invoke('showLog')).resolves.toStrictEqual({ ok: true, data: {} });
    expect(showItem.mock.calls).toEqual([[logFile(fake)]]);
    expect(linesOf(fake, 'show-log')).toEqual(['INFO show-log']);
    expect(fake.electron.shell.showItemInFolder).not.toHaveBeenCalled();
  });

  test('showLog uses the shell without showItem', async () => {
    const fake = await boot();
    await fake.invoke('showLog');
    expect(fake.electron.shell.showItemInFolder.mock.calls).toEqual([[logFile(fake)]]);
  });

  test('a backup that ends is logged with codes, never a path', async () => {
    const fake = await boot();
    const { onState } = lastSchedulerDeps().opts;
    onState({ folderId: 7, state: 'running' });
    onState({ state: 'error' });
    onState({
      folderId: 7, state: 'error',
      errors: [{ code: 'read_failed', path: 'private/diary.txt' }, { code: 'upload_failed' }],
    });
    onState({ folderId: 8, state: 'paused', reason: 'signed_out' });
    onState({ folderId: 9, state: 'done', errors: [] });
    onState({ folderId: 10, state: 'watch_failed' });
    expect(linesOf(fake, 'backup')).toEqual([
      'INFO backup folder=7 state=error code=read_failed errors=2',
      'INFO backup folder=8 state=paused code=signed_out errors=0',
      'INFO backup folder=9 state=done code=none errors=0',
      'INFO backup folder=10 state=watch_failed code=none errors=0',
    ]);
    expect(fs.readFileSync(logFile(fake), 'utf8')).not.toContain('diary');
  });

  test('a download that ends is logged, and its states still reach the window', async () => {
    const fake = await boot();
    const [deps] = createDownloader.mock.calls[createDownloader.mock.calls.length - 1];
    const running = { state: 'running', reason: null, done: 1, failed: 0, prefix: 'private/' };
    const done = { state: 'done', reason: null, done: 3, failed: 1, prefix: 'private/' };
    const full = { state: 'disk_full', reason: 'not_enough_space', done: 0, failed: 0 };
    for (const state of [running, done, full]) deps.send('download-progress', state);
    expect(linesOf(fake, 'download')).toEqual([
      'INFO download state=done reason=none done=3 failed=1',
      'INFO download state=disk_full reason=not_enough_space done=0 failed=0',
    ]);
    expect(sent(fake.windows[0])).toEqual([running, done, full].map((s) => ['download-progress', s]));
  });

  test('an updater failure is logged with its code', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const autoUpdater = new EventEmitter();
    autoUpdater.checkForUpdates = jest.fn(async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND backup.example'), { code: 'ENOTFOUND' });
    });
    autoUpdater.setFeedURL = jest.fn();
    const fake = await boot(
      { packaged: true, config: config(), token: 'tok' },
      { electronUpdater: { autoUpdater }, updateSchedule: null },
    );
    await fake.invoke('checkForUpdates');
    await waitFor(() => linesOf(fake, 'updater').length > 0);
    expect(linesOf(fake, 'updater')[0]).toBe('ERROR updater code=network');
    expect(consoleError).toHaveBeenCalledWith('[updater] network');
  });

  test('a failed automatic check is logged', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const updater = {
      start: jest.fn(), stop: jest.fn(),
      state: jest.fn(() => ({ phase: 'idle', version: null, canInstall: true, currentVersion: '1.0.0' })),
      check: jest.fn(() => { throw new Error('/home/u/secret'); }),
    };
    const fake = await boot({ config: config(), token: 'tok' }, {
      updaterFactory: () => updater, updateSchedule: { firstDelayMs: 1, tickMs: 1000, everyMs: 1 },
    });
    await waitFor(() => linesOf(fake, 'update-prompt').length > 0);
    expect(linesOf(fake, 'update-prompt')[0]).toBe('ERROR update-prompt');
    fake.electron.app.emit('before-quit');
  });

  test('an internal IPC error is logged with the channel and code', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const updater = {
      start: jest.fn(), stop: jest.fn(),
      state: () => { throw Object.assign(new Error('/home/u/secret'), { code: 'EBOOM' }); },
    };
    const fake = await boot({}, { updaterFactory: () => updater });
    await fake.invoke('getUpdateState');
    expect(linesOf(fake, 'ipc')).toEqual(['ERROR ipc channel=updates:get-state code=EBOOM']);
  });

  test('a page that does not load and a renderer that dies are logged', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const fake = fakeElectron();
    fake.loadError = Object.assign(new Error('cannot load /home/u/x'), { code: 'ERR_FAILED' });
    await startApp(fake.electron);
    fake.windows[0].webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await waitFor(() => linesOf(fake, 'page-load').length > 0);
    expect(linesOf(fake, 'page-load')).toEqual(['ERROR page-load code=ERR_FAILED']);
    expect(linesOf(fake, 'renderer-gone')).toEqual(['ERROR renderer-gone reason=crashed']);
  });

  test('the quit is logged', async () => {
    const fake = await boot();
    expect(linesOf(fake, 'quit')).toEqual([]);
    fake.electron.app.emit('before-quit');
    expect(linesOf(fake, 'quit')).toEqual(['INFO quit']);
  });

  test('an uncaught exception logs its code only and keeps the default behaviour', async () => {
    const handlers = process.listenerCount('uncaughtException');
    const fake = await boot();
    const added = process.listeners('uncaughtExceptionMonitor').filter((l) => !monitorsBefore.includes(l));
    expect(added).toHaveLength(1);
    // A handler of 'uncaughtException' would stop Electron's own error box and exit.
    expect(process.listenerCount('uncaughtException')).toBe(handlers);
    const before = logLines(fake).length;
    added[0](Object.assign(new Error('open /home/u/secret.txt'), { code: 'EBOOM' }), 'uncaughtException');
    const lines = logLines(fake).slice(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^ERROR \S+ code=EBOOM$/);
  });

  test.each([
    ['its code', Object.assign(new Error('/home/u/secret'), { code: 'EPROXY' }), 'EPROXY'],
    ['its name', new TypeError('/home/u/secret'), 'TypeError'],
  ])('a failed start is logged once with %s, and still fails', async (_label, error, code) => {
    const fake = fakeElectron();
    fake.uiSession.setProxy.mockImplementation(async () => { throw error; });
    await expect(startApp(fake.electron)).rejects.toBe(error);
    expect(logLines(fake).filter((l) => l.startsWith('ERROR '))).toEqual([`ERROR start code=${code}`]);
  });
});

// ---- Window state, close and quit warnings ----------------------------------

const onPlatform = (platform) => Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stateFile = (fake) => path.join(fake.userData, 'window-state.json');
const readState = (fake) => JSON.parse(fs.readFileSync(stateFile(fake), 'utf8'));
const QUIT_LABEL = { linux: 'Quit', win32: 'Exit', darwin: 'Quit Cloud Backup' };

/** Starts the app over a saved window state. */
async function bootWith(windowState, options = {}, deps = {}, prepare = () => {}) {
  const fake = fakeElectron(options);
  if (windowState) fs.writeFileSync(stateFile(fake), JSON.stringify(windowState));
  prepare(fake);
  fake.started = await startApp(fake.electron, { noticeWindowMs: 0, ...deps });
  return fake;
}

/** Makes the engine and the downloader report running transfers, after a start. */
function busy({ backup = false, download = false, job = false } = {}) {
  jest.spyOn(BackupEngine.prototype, 'transferKinds').mockReturnValue({ backup, download });
  const { results } = createDownloader.mock;
  jest.spyOn(results[results.length - 1].value, 'isRunning').mockReturnValue(job);
}

describe('the window at creation', () => {
  test.each([
    ['dark', true, undefined, '#0a0e19'],
    ['light', false, undefined, '#f7f5f0'],
    ['light with a saved colour', false, '#f5faf5', '#f5faf5'],
    ['dark with a saved colour', true, '#f7f5f0', '#f7f5f0'],
    ['dark with a saved colour outside the list', true, '#ffffff', '#0a0e19'],
  ])('on a %s system the background is right', async (_label, dark, background, expected) => {
    const fake = await bootWith(background ? { background } : null, {}, {}, (f) => {
      f.electron.nativeTheme = { shouldUseDarkColors: dark };
    });
    expect(fake.windows[0].options.backgroundColor).toBe(expected);
  });

  test('the saved bounds are used, with the screen of the app', async () => {
    const bounds = { x: 100, y: 60, width: 800, height: 600 };
    const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    const fake = await bootWith(bounds, {}, {}, (f) => {
      f.electron.screen = { getAllDisplays: () => [{ workArea }], getPrimaryDisplay: () => ({ workArea }) };
    });
    expect(fake.windows[0].options).toMatchObject({ ...bounds, minWidth: 320, minHeight: 400 });
  });

  test.each([[false, 0], [true, 1]])('ready-to-show shows once; saved maximized %s maximizes %i times first', async (maximized, times) => {
    const fake = await bootWith({ maximized });
    const [win] = fake.windows;
    expect(win.show).not.toHaveBeenCalled();
    win.emit('ready-to-show');
    win.emit('ready-to-show');
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.maximize).toHaveBeenCalledTimes(times);
    if (times) {
      expect(win.maximize.mock.invocationCallOrder[0]).toBeLessThan(win.show.mock.invocationCallOrder[0]);
    }
  });

  test('a page that never paints is shown after 3 seconds, once', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const fake = await bootWith(null);
      const [win] = fake.windows;
      jest.advanceTimersByTime(2999);
      expect(win.show).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(win.show).toHaveBeenCalledTimes(1);
      win.emit('ready-to-show');
      expect(win.show).toHaveBeenCalledTimes(1);
      fake.closeWindow(win);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test('a window closed before it is ready is not shown', async () => {
    const fake = await bootWith(null);
    const [win] = fake.windows;
    fake.closeWindow(win);
    win.emit('ready-to-show');
    expect(win.show).not.toHaveBeenCalled();
    // Positive control: a live window of the same app is shown.
    fake.electron.app.emit('activate');
    fake.windows[1].emit('ready-to-show');
    expect(fake.windows[1].show).toHaveBeenCalledTimes(1);
  });

  test('setWindowBackground colours the window, is saved, and the next window starts with it', async () => {
    const fake = await boot({}, { keepAlive: true });
    const [win] = fake.windows;
    await expect(fake.invoke('setWindowBackground', '#f5faf5')).resolves.toStrictEqual({ ok: true, data: {} });
    expect(win.setBackgroundColor.mock.calls).toEqual([['#f5faf5']]);
    expect(readState(fake).background).toBe('#f5faf5');
    fake.closeWindow(win);
    fake.electron.app.emit('second-instance');
    expect(fake.windows[1].options.backgroundColor).toBe('#f5faf5');
  });

  test('closing saves the size, and the next window has it', async () => {
    const fake = await boot({}, { keepAlive: true });
    fake.windows[0].close();
    expect(readState(fake)).toMatchObject({ x: 40, y: 50, width: 900, height: 700 });
    fake.electron.app.emit('second-instance');
    expect(fake.windows[1].options).toMatchObject({ width: 900, height: 700 });
  });

  test.each([
    ['darwin', 'trayTemplate.png'], ['win32', 'tray.png'], ['linux', 'tray.png'],
  ])('on %s the tray image is %s', async (platform, name) => {
    onPlatform(platform);
    const fake = await boot({}, { keepAlive: true });
    expect(fake.iconPaths).toEqual([path.join(SRC, '..', 'assets', name)]);
    expect(fake.trays[0].icon.empty).toBe(false);
  });
});

describe('quit while a transfer runs', () => {
  const quitFrom = {
    tray: (fake) => menuItem(fake.trays[0].menu, 'Quit').click(),
    menu: (fake) => menuItem(fake.appMenu, QUIT_LABEL[process.platform]).click(),
    trayQuit: (fake) => fake.started.trayQuit(),
  };

  async function running(kinds, answer = async () => false, platform = 'linux') {
    onPlatform(platform);
    const confirmQuit = jest.fn(answer);
    const fake = await boot({}, { keepAlive: true, confirmQuit });
    busy(kinds);
    return { fake, confirmQuit, quit: fake.electron.app.quit };
  }

  test.each(Object.keys(quitFrom))('when idle, the %s quit quits at once with no question', async (from) => {
    const t = await running({});
    quitFrom[from](t.fake);
    expect(t.quit).toHaveBeenCalledTimes(1);
    expect(t.confirmQuit).not.toHaveBeenCalled();
  });

  test.each([
    ['a backup', { backup: true }, 'backup'],
    ['an engine download', { download: true }, 'download'],
    ['a folder download between two files', { job: true }, 'download'],
    ['both', { backup: true, job: true }, 'both'],
  ])('with %s the question has its kind', async (_label, kinds, kind) => {
    const t = await running(kinds);
    quitFrom.tray(t.fake);
    await tick();
    expect(t.confirmQuit.mock.calls).toEqual([[kind]]);
    expect(t.quit).not.toHaveBeenCalled();
  });

  test.each(Object.keys(quitFrom))('the %s quit asks, and Yes quits', async (from) => {
    const t = await running({ backup: true }, async () => true);
    quitFrom[from](t.fake);
    await waitFor(() => t.quit.mock.calls.length > 0);
    expect(t.quit).toHaveBeenCalledTimes(1);
    expect(t.confirmQuit.mock.calls).toEqual([['backup']]);
  });

  test('two quits ask once, and a later one asks again', async () => {
    const gate = deferred();
    const t = await running({ backup: true }, () => gate.promise);
    quitFrom.tray(t.fake);
    quitFrom.menu(t.fake);
    expect(t.confirmQuit).toHaveBeenCalledTimes(1);
    gate.resolve(false);
    await tick();
    await tick();
    expect(t.quit).not.toHaveBeenCalled();
    quitFrom.tray(t.fake);
    expect(t.confirmQuit).toHaveBeenCalledTimes(2);
  });

  test('a question that fails does not quit, is logged, and can be asked again', async () => {
    const t = await running({ backup: true }, async () => { throw new Error('/home/u/x'); });
    quitFrom.tray(t.fake);
    await waitFor(() => linesOf(t.fake, 'quit-dialog').length === 1);
    expect(linesOf(t.fake, 'quit-dialog')).toEqual(['ERROR quit-dialog']);
    expect(t.quit).not.toHaveBeenCalled();
    await tick();
    quitFrom.tray(t.fake);
    expect(t.confirmQuit).toHaveBeenCalledTimes(2);
  });

  test('before-quit never holds the quit, also while busy with closeAction quit', async () => {
    const confirmQuit = jest.fn(async () => false);
    const fake = await boot({ config: config({ closeAction: 'quit' }) }, { keepAlive: true, confirmQuit });
    busy({ backup: true });
    // Positive control: a quit command is asked about in this state.
    fake.started.trayQuit();
    await tick();
    expect(confirmQuit).toHaveBeenCalledTimes(1);
    confirmQuit.mockClear();
    const event = { preventDefault: jest.fn() };
    fake.electron.app.emit('before-quit', event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(confirmQuit).not.toHaveBeenCalled();
  });

  describe('the default question', () => {
    async function asked({ platform = 'linux', response = 0, change = () => {} } = {}) {
      onPlatform(platform);
      const fake = await boot({}, { keepAlive: true });
      const box = fake.electron.dialog.showMessageBox;
      box.mockResolvedValue({ response });
      busy({ backup: true });
      change(fake);
      menuItem(fake.trays[0].menu, 'Quit').click();
      await tick();
      await tick();
      expect(box).toHaveBeenCalledTimes(1);
      return { fake, args: box.mock.calls[0] };
    }
    const BOX = expect.objectContaining({
      message: 'Quit while a backup is running?', buttons: ['Keep running', 'Quit anyway'], defaultId: 0,
    });

    test.each([[0, 0], [1, 1]])('button %i quits %i times', async (response, times) => {
      const { fake } = await asked({ response });
      expect(fake.electron.app.quit).toHaveBeenCalledTimes(times);
    });

    test('a visible window is the parent', async () => {
      const { fake, args } = await asked({ platform: 'darwin' });
      expect(args).toHaveLength(2);
      expect(args[0]).toBe(fake.windows[0]);
      expect(args[1]).toEqual(BOX);
      expect(fake.electron.app.focus).not.toHaveBeenCalled();
    });

    test.each([
      ['a minimized window', (fake) => { fake.windows[0].minimized = true; }],
      ['a hidden window', (fake) => { fake.windows[0].visible = false; }],
      ['no window', (fake) => { fake.closeWindow(fake.windows[0]); }],
    ])('with %s there is no parent, and only macOS takes the focus', async (_label, change) => {
      const mac = await asked({ platform: 'darwin', change });
      expect(mac.args).toEqual([BOX]);
      expect(mac.fake.electron.app.focus.mock.calls).toEqual([[{ steal: true }]]);
      jest.restoreAllMocks();
      const win = await asked({ platform: 'win32', change });
      expect(win.args).toEqual([BOX]);
      expect(win.fake.electron.app.focus).not.toHaveBeenCalled();
    });
  });

  describe('install', () => {
    async function confirmInstallOf(answer) {
      const confirmQuit = jest.fn(answer);
      const updaterFactory = jest.fn(() => ({
        start: jest.fn(), stop: jest.fn(), state: () => ({ phase: 'idle', version: null }),
      }));
      await boot({}, { updaterFactory, confirmQuit, updateSchedule: null });
      return { confirmInstall: updaterFactory.mock.calls[0][0].confirmInstall, confirmQuit };
    }

    test('when idle it is true at once, with no question', async () => {
      const t = await confirmInstallOf(async () => false);
      busy({});
      expect(t.confirmInstall()).toBe(true);
      expect(t.confirmQuit).not.toHaveBeenCalled();
    });

    test.each([true, false])('when busy it asks "install" and gives %s', async (yes) => {
      const t = await confirmInstallOf(async () => yes);
      busy({ job: true });
      await expect(t.confirmInstall()).resolves.toBe(yes);
      expect(t.confirmQuit.mock.calls).toEqual([['install']]);
    });

    test('the real updater asks before it installs while busy', async () => {
      onPlatform('win32');
      const autoUpdater = new EventEmitter();
      autoUpdater.checkForUpdates = jest.fn(async () => {});
      autoUpdater.downloadUpdate = jest.fn(async () => []);
      autoUpdater.quitAndInstall = jest.fn();
      autoUpdater.setFeedURL = jest.fn();
      let yes = false;
      const confirmQuit = jest.fn(async () => yes);
      const fake = await boot(
        { packaged: true, config: config(), token: 'tok' },
        { electronUpdater: { autoUpdater }, updateSchedule: null, confirmQuit },
      );
      await fake.invoke('checkForUpdates');
      autoUpdater.emit('update-available', { version: '2.0.0' });
      await fake.invoke('downloadUpdate');
      autoUpdater.emit('update-downloaded', { version: '2.0.0' });
      busy({ backup: true });

      await fake.invoke('installUpdate');
      await tick();
      expect(confirmQuit.mock.calls).toEqual([['install']]);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

      yes = true;
      await fake.invoke('installUpdate');
      await waitFor(() => autoUpdater.quitAndInstall.mock.calls.length === 1);
      // The install is the one question; the quit does not ask again.
      expect(confirmQuit).toHaveBeenCalledTimes(2);
    });
  });
});

describe('closing the window', () => {
  const NOTICE = {
    title: 'Cloud Backup is still running',
    body: 'It stays in the system tray, next to the clock. To stop it, right-click the icon and choose Quit. You can change this in Settings.',
  };

  async function closing({
    closeAction, platform = 'win32', trayHost = true, deps = { keepAlive: true }, windowState = null,
  } = {}) {
    onPlatform(platform);
    const showNotification = jest.fn();
    const confirmQuit = jest.fn(async () => false);
    const fake = await bootWith(
      windowState,
      { tray: trayHost, config: config(closeAction ? { closeAction } : {}) },
      { showNotification, confirmQuit, ...deps },
    );
    return { fake, showNotification, confirmQuit, quit: fake.electron.app.quit };
  }

  test.each(['win32', 'linux', 'darwin'])('on %s with closeAction quit, the close is held and the app quits', async (platform) => {
    const t = await closing({ closeAction: 'quit', platform });
    const [win] = t.fake.windows;
    const event = win.close();
    expect(event.defaultPrevented).toBe(true);
    await tick();
    expect(t.quit).toHaveBeenCalledTimes(1);
    expect(win.destroyed).toBe(false);
    expect(t.showNotification).not.toHaveBeenCalled();
    // A held close still saves the size.
    expect(readState(t.fake).width).toBe(900);
  });

  test('with closeAction quit while busy, No keeps the window', async () => {
    const t = await closing({ closeAction: 'quit' });
    busy({ backup: true });
    expect(t.fake.windows[0].close().defaultPrevented).toBe(true);
    await tick();
    await tick();
    expect(t.confirmQuit.mock.calls).toEqual([['backup']]);
    expect(t.quit).not.toHaveBeenCalled();
    expect(t.fake.windows[0].destroyed).toBe(false);
  });

  test.each([['tray'], [undefined]])('with closeAction %s the window closes and nothing quits', async (closeAction) => {
    const t = await closing({ closeAction });
    expect(t.fake.windows[0].close().defaultPrevented).toBe(false);
    await tick();
    expect(t.quit).not.toHaveBeenCalled();
    expect(readState(t.fake).width).toBe(900);
  });

  test('a saved setting applies without a restart', async () => {
    const t = await closing();
    await expect(t.fake.invoke('setSettings', { closeAction: 'quit' })).resolves.toMatchObject({ ok: true });
    expect(t.fake.windows[0].close().defaultPrevented).toBe(true);
  });

  test('after before-quit the close passes, with no notice', async () => {
    for (const closeAction of ['quit', 'tray']) {
      const t = await closing({ closeAction });
      t.fake.electron.app.emit('before-quit');
      expect(t.fake.windows[0].close().defaultPrevented).toBe(false);
      await tick();
      expect(t.quit).not.toHaveBeenCalled();
      expect(t.showNotification).not.toHaveBeenCalled();
      expect(readState(t.fake).width).toBe(900);
    }
  });

  test.each([
    ['no keep-alive', { deps: {} }, 'linux'],
    ['no tray', { trayHost: false }, 'linux'],
    ['no tray on macOS', { trayHost: false }, 'darwin'],
  ])('with %s the close is never held and there is no notice', async (_label, options, platform) => {
    const t = await closing({ closeAction: 'quit', platform, ...options });
    expect(t.fake.windows[0].close().defaultPrevented).toBe(false);
    await tick();
    expect(t.showNotification).not.toHaveBeenCalled();
    // The size is saved in every case.
    expect(readState(t.fake).width).toBe(900);
    t.fake.electron.app.emit('window-all-closed');
    expect(t.quit).toHaveBeenCalledTimes(platform === 'darwin' ? 0 : 1);
  });

  test.each([
    ['darwin', 'quit', 1], ['darwin', 'tray', 0], ['linux', 'quit', 1], ['linux', 'tray', 0],
  ])('on %s with closeAction %s, window-all-closed quits %i times', async (platform, closeAction, times) => {
    const t = await closing({ closeAction, platform });
    t.fake.electron.app.emit('window-all-closed');
    expect(t.quit).toHaveBeenCalledTimes(times);
  });

  test.each(['win32', 'linux'])('on %s the first close says once that the app still runs', async (platform) => {
    const t = await closing({ platform });
    t.fake.windows[0].close();
    expect(t.showNotification.mock.calls).toStrictEqual([[NOTICE]]);
    expect(readState(t.fake).trayNoticeShown).toBe(true);
    t.fake.electron.app.emit('second-instance');
    t.fake.windows[1].close();
    expect(t.showNotification).toHaveBeenCalledTimes(1);
  });

  test('a notice from an earlier run is not repeated', async () => {
    const t = await closing({ windowState: { trayNoticeShown: true } });
    t.fake.windows[0].close();
    expect(t.showNotification).not.toHaveBeenCalled();
    // Positive control: the close did run the close handling.
    expect(readState(t.fake).width).toBe(900);
  });

  test('on darwin there is no notice', async () => {
    const t = await closing({ platform: 'darwin' });
    t.fake.windows[0].close();
    expect(t.showNotification).not.toHaveBeenCalled();
    // Positive control: the close did run the close handling.
    expect(readState(t.fake).width).toBe(900);
  });

  test.each([
    ['a tray', {}, { keepAlive: true }, true],
    ['no keep-alive', {}, {}, false],
    ['no tray', { tray: false }, { keepAlive: true }, false],
    ['a host without a tray', { tray: false }, { keepAlive: true, keepAliveWithoutTray: true }, true],
  ])('getAppState with %s says whether the close setting works', async (_label, options, deps, supported) => {
    const fake = await boot(options, deps);
    await expect(fake.invoke('getAppState')).resolves.toMatchObject({
      ok: true, data: { closeActionSupported: supported, platform: process.platform, closeAction: 'tray' },
    });
  });
});

describe('the context menu of the window', () => {
  const EDIT = { isEditable: true, editFlags: { canPaste: true } };
  const off = (role) => ({ role, enabled: false });
  const TEMPLATE = [
    off('undo'), off('redo'), { type: 'separator' }, off('cut'), off('copy'), { role: 'paste', enabled: true },
    { type: 'separator' }, off('selectAll'),
  ];

  test('a field opens the menu on its window; plain page space opens none', async () => {
    const popupMenu = jest.fn();
    const fake = await boot({}, { popupMenu });
    const [win] = fake.windows;
    win.webContents.emit('context-menu', {}, { isEditable: false, selectionText: '' });
    expect(popupMenu).not.toHaveBeenCalled();
    win.webContents.emit('context-menu', {}, EDIT);
    expect(popupMenu.mock.calls).toHaveLength(1);
    expect(popupMenu.mock.calls[0][0]).toStrictEqual(TEMPLATE);
    expect(popupMenu.mock.calls[0][1]).toBe(win);
  });

  test('by default it is an Electron menu that pops up on the window', async () => {
    const fake = await boot();
    const popup = jest.fn();
    const build = fake.electron.Menu.buildFromTemplate;
    build.mockClear();
    build.mockImplementation(() => ({ popup }));
    const [win] = fake.windows;
    win.webContents.emit('context-menu', {}, {});
    expect(build).not.toHaveBeenCalled();
    win.webContents.emit('context-menu', {}, EDIT);
    expect(build.mock.calls).toStrictEqual([[TEMPLATE]]);
    expect(popup.mock.calls).toHaveLength(1);
    expect(popup.mock.calls[0][0].window).toBe(win);
  });
});
