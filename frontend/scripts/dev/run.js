'use strict';

// Desktop harness: the real Electron app, the real main process and the real
// renderer, pointed at a local fake server.
//
// It seeds a config and a small demo folder, starts the fake server, and fakes
// only the account-manager sign-in (a browser round trip is not available on a
// headless machine). Everything else is the shipping code path.
//
// Run it with `npm run harness`. Then use scripts/dev/drive.js to look at the
// page and take screenshots. See scripts/dev/README.md.

const fs = require('fs');
const net = require('net');
const path = require('path');
const { app, BrowserWindow, Menu } = require('electron');
const { startApp } = require('../../src/main/app');
const { registerSchemes } = require('../../src/main/app-scheme');
const { bootstrap } = require('./bootstrap');
const { createFakeServer } = require('./fake-server');
const { createFakeUpdater } = require('./fake-updater');
const { TOKEN, SUBJECT, ACCOUNT_ID, DEVICE_NAME, SEED_V1_TEXT, SERVER_ONLY_TEXT,
  PHONE_FILES, SERVER_DAY_FILES, DELETE_WARNING_FILES } = require('./consts');

// Must run before the app is ready.
registerSchemes(require('electron').protocol);

const { root: ROOT, userData: USER_DATA, debugPort: DEBUG_PORT } =
  bootstrap(app, path.join(__dirname, '.harness'));
const FILES = path.join(ROOT, 'files');
const FILES2 = path.join(ROOT, 'files2');
// An aged server-only file in Notebook puts that folder's last upload ten
// days back, so the dashboard's attention state can be driven and
// screenshotted. It implies the third folder (below).
const AGED_FOLDER = process.env.HARNESS_AGED_FOLDER === '1';
// A third linked folder proves the gate-queued state in the dashboard flow.
const THIRD_FOLDER = process.env.HARNESS_THIRD_FOLDER === '1' || AGED_FOLDER;
const FILES3 = path.join(ROOT, 'files3');
// Seeds a pre-migration config and a token before boot, so the scheduler must
// hold the catch-up until the renderer reports the migrated value.
const MIGRATE_SEED = process.env.HARNESS_MIGRATE_SEED === 'on';
// A flow that closes the window proves auto-backup survives without one.
const KEEP_ALIVE = process.env.HARNESS_KEEP_ALIVE === 'on';
// The tray icon cannot be shown under xvfb, so a flow drives its real Open and
// Quit handlers through this probe file instead.
const TRAY_PROBE = process.env.HARNESS_TRAY_PROBE === '1';
// Turns on the fake's import routes, with Projects as the import folder.
const PHONE_IMPORT = process.env.HARNESS_PHONE_IMPORT === '1';
// Server-only day folders in Projects, as a phone import leaves them.
const PHONE_FOLDERS = process.env.HARNESS_PHONE_FOLDERS === '1';
// A short retry delay, so a flow can see a backup fail twice in a row.
const FAST_RETRY = process.env.HARNESS_FAST_RETRY === '1';
// Turns on the fake updater, so a flow can check, download and install.
const FAKE_UPDATER = process.env.HARNESS_FAKE_UPDATER === '1';
// Turns on the automatic check with a short schedule, so a flow can see the question.
const UPDATE_PROMPT = FAKE_UPDATER && process.env.HARNESS_UPDATE_PROMPT === '1';
// Seeded Documents files for the desktop delete-warning flow.
const DELETE_WARNINGS = process.env.HARNESS_DELETE_WARNINGS === '1';
// Fully conditional, so every other flow boots with the same server shape
// as before.
const AGED_TEXT = 'Seeded ten days ago, so the dashboard shows an aged folder.\n';

const DEMO = {
  'readme.txt': 'Cloud Backup harness demo.\nEdit me and back up again.\n',
  'versions.txt': 'Version history demo: twelve versions of this file.\n',
  'notes/todo.md': '# TODO\n\n- [x] Build the harness\n- [ ] Take screenshots\n',
  'notes/long name with spaces.doc.txt': 'A file with a long name.\n',
};

// Twelve versions make the badge span one and two digit widths (v9 vs v12), so
// a per-row layout that sizes the badge column by its own text cannot hide.
// v5 has no device name, which exercises the optional device cell.
const VERSION_COUNT = 12;
const NO_DEVICE_VERSION = 5;

/** Makes the demo tree once, keeping any edits from an earlier run. */
function seedFiles() {
  for (const [rel, text] of Object.entries(DEMO)) {
    const abs = path.join(FILES, ...rel.split('/'));
    if (fs.existsSync(abs)) continue;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  fs.mkdirSync(path.join(FILES, 'empty folder'), { recursive: true });
  // The second linked folder starts empty: a flow fills it.
  fs.mkdirSync(FILES2, { recursive: true });
  if (THIRD_FOLDER) fs.mkdirSync(FILES3, { recursive: true });
}

/** The local bytes of a demo file, so the seeded server and the PC agree. */
function demoContent(rel) {
  return fs.readFileSync(path.join(FILES, ...rel.split('/')));
}

function seedConfig(port) {
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(path.join(USER_DATA, 'config.json'), JSON.stringify({
    serverUrl: 'http://127.0.0.1:' + port,
    account: { id: ACCOUNT_ID, name: SUBJECT },
    folders: {
      7: { localPath: FILES },
      8: { localPath: FILES2 },
      ...(THIRD_FOLDER ? { 9: { localPath: FILES3 } } : {}),
    },
    autoBackup: MIGRATE_SEED ? true : false,
    autoBackupMigrated: !MIGRATE_SEED,
    startAtLogin: false,
  }, null, 2));
}

/** The file the migration flow expects to be caught up after the hold releases. */
const MIGRATE_FILE = 'notes/migrate-preboot.txt';
const MIGRATE_TEXT = 'Written before boot, while auto-backup was held.\n';

function seedMigrateFile() {
  const abs = path.join(FILES, ...MIGRATE_FILE.split('/'));
  if (fs.existsSync(abs)) return;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, MIGRATE_TEXT);
}

// The fake server, assigned in main(). fakeSignIn looks it up at call time.
// The first sign-in returns the harness TOKEN. A later one cannot reuse it:
// sign-out posts auth/logout, and the fake revokes that token, so the session
// would 401 and the dashboard would never appear. Mint a fresh one instead.
let fake = null;
let signedInBefore = false;

/** Sign-in without a browser: same result shape as the real flow. */
function fakeSignIn() {
  const token = signedInBefore ? fake.issueToken() : TOKEN;
  signedInBefore = true;
  return {
    promise: Promise.resolve({
      token, subject: SUBJECT, deviceName: DEVICE_NAME, accountId: ACCOUNT_ID,
    }),
    cancel() {},
  };
}

// The harness must not add a real login entry, so this stand-in keeps the state
// in <root>/login-item.json. A flow reads and removes that file.
const LOGIN_ITEM_FILE = path.join(ROOT, 'login-item.json');
const fakeLoginItem = {
  supported: true,
  isEnabled() {
    try {
      return JSON.parse(fs.readFileSync(LOGIN_ITEM_FILE, 'utf8')).openAtLogin === true;
    } catch {
      return false;
    }
  },
  set(open) {
    fs.writeFileSync(LOGIN_ITEM_FILE, JSON.stringify({ openAtLogin: open }));
  },
};

/** A native dialog cannot be answered under xvfb: a flow writes quit-answer.json. */
async function fakeConfirmQuit(kind) {
  fs.appendFileSync(path.join(ROOT, 'quit-asked.log'), kind + '\n');
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'quit-answer.json'), 'utf8')).quit === true;
  } catch {
    return false;
  }
}

/** The item with this label in the application menu or a submenu of it. */
function findMenuItem(items, label) {
  for (const item of items) {
    if (item.label === label) return item;
    const found = item.submenu && findMenuItem(item.submenu.items, label);
    if (found) return found;
  }
  return null;
}

/**
 * Drives the real tray handlers from a flow. The tray icon itself cannot be
 * shown under xvfb, so a flow writes { action, nonce } to tray-probe.json; this
 * loop executes the same function the tray menu calls and writes the result.
 * 'close' closes the window. 'menu' clicks the application menu item `label`.
 * 'info' reads the window's background colour and visibility.
 */
function startTrayProbe(handles) {
  const probeFile = path.join(ROOT, 'tray-probe.json');
  const resultFile = path.join(ROOT, 'tray-probe-result.json');
  const handled = new Set();
  function answer(request) {
    const tmp = resultFile + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(request));
      fs.renameSync(tmp, resultFile);
    } catch (err) {
      // A missing result only costs the flow its wait; the action still ran.
    }
  }
  setInterval(() => {
    let request;
    try {
      request = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
    } catch {
      return;
    }
    if (!request || typeof request !== 'object') return;
    const nonce = String(request.nonce);
    if (handled.has(nonce)) return;
    handled.add(nonce);
    if (request.action === 'open') {
      answer({ action: 'open', nonce, done: true });
      handles.trayOpen();
    } else if (request.action === 'quit') {
      answer({ action: 'quit', nonce, done: true });
      handles.trayQuit();
    } else if (request.action === 'close') {
      const [open] = BrowserWindow.getAllWindows();
      answer({ action: 'close', nonce, done: !!open });
      if (open) open.close();
    } else if (request.action === 'info') {
      const [open] = BrowserWindow.getAllWindows();
      answer({
        action: 'info', nonce, done: !!open,
        ...(open ? { background: open.getBackgroundColor(), visible: open.isVisible() } : {}),
      });
    } else if (request.action === 'menu') {
      const menu = Menu.getApplicationMenu();
      const item = menu && findMenuItem(menu.items, request.label);
      answer({ action: 'menu', nonce, done: !!item });
      if (item) item.click();
    } else if (request.action === 'tooltip') {
      // Read-only: the text the app last computed for the tray, with no
      // tray host and no handler call.
      answer({
        action: 'tooltip', nonce,
        text: typeof handles.trayTooltip === 'function' ? handles.trayTooltip() : null,
      });
    }
  }, 250);
}

/** True when something is already listening on the port. */
function portTaken(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(true));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(false)));
  });
}

async function waitForLoad(win, timeoutMs = 15000) {
  if (!win.webContents.isLoading()) return;
  await Promise.race([
    new Promise((resolve) => win.webContents.once('did-finish-load', resolve)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/** Clicks Sign in when the sign-in screen is up. Retries while the page settles. */
async function autoSignIn(win, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state = await win.webContents.executeJavaScript(`(() => {
      if (document.getElementById('sign-in-btn')) {
        document.getElementById('sign-in-btn').click();
        return 'clicked';
      }
      return document.getElementById('folder-list') || document.querySelector('.folder-card')
        ? 'home' : 'waiting';
    })()`).catch(() => 'waiting');
    if (state === 'clicked' || state === 'home') return state;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return 'timeout';
}

async function main() {
  if (!Number.isInteger(DEBUG_PORT) || DEBUG_PORT < 0) {
    throw new Error('HARNESS_DEBUG_PORT must be a whole number of 0 or more');
  }
  // An explicit port that is already in use would leave the debug socket on
  // another process's port, so fail before Electron starts.
  if (DEBUG_PORT > 0 && await portTaken(DEBUG_PORT)) {
    throw new Error('debug port ' + DEBUG_PORT + ' is already in use');
  }
  seedFiles();
  if (MIGRATE_SEED) seedMigrateFile();

  fake = createFakeServer({
    accountId: ACCOUNT_ID, subject: SUBJECT, token: TOKEN,
    scenarioFile: path.join(ROOT, 'scenario.json'),
  });
  const folder = fake.addFolder('Documents');
  const projects = fake.addFolder('Projects');
  if (PHONE_IMPORT) {
    fake.setImport(projects.id,
      PHONE_FILES.map((f) => ({ path: f.path, data: Buffer.from(f.text) })));
  }
  if (PHONE_FOLDERS) {
    for (const f of SERVER_DAY_FILES) {
      fake.addVersion(projects.id, f.path, Buffer.from(f.text));
    }
  }
  const notebook = THIRD_FOLDER ? fake.addFolder('Notebook') : null;
  if (AGED_FOLDER) {
    fake.addVersion(notebook.id, 'aged-notebook.txt', AGED_TEXT, {
      created_at: Date.now() - 10 * 86_400_000,
    });
  }
  const v1 = fake.addVersion(folder.id, 'readme.txt', SEED_V1_TEXT, {
    created_at: Date.now() - 86_400_000,
    device_name: 'alicomputer',
  });
  fake.addVersion(folder.id, 'readme.txt', demoContent('readme.txt'));
  fake.addVersion(folder.id, 'readme.txt', demoContent('readme.txt'), {
    restored_from_version_id: v1.id,
  });
  const versionText = demoContent('versions.txt');
  for (let n = 1; n <= VERSION_COUNT; n += 1) {
    fake.addVersion(folder.id, 'versions.txt', versionText, {
      created_at: Date.now() - (VERSION_COUNT - n) * 86_400_000,
      device_name: n === NO_DEVICE_VERSION ? null : 'alicomputer',
    });
  }
  fake.addVersion(folder.id, 'notes/todo.md', demoContent('notes/todo.md'));
  fake.addVersion(folder.id, 'notes/long name with spaces.doc.txt',
    demoContent('notes/long name with spaces.doc.txt'));
  fake.addDir('empty folder', folder.id);
  fake.addDir('archive', folder.id);
  fake.addDirMissing('old empty folder', folder.id);
  fake.addVersion(folder.id, 'server only.txt', SERVER_ONLY_TEXT);
  if (DELETE_WARNINGS) {
    for (const f of DELETE_WARNING_FILES) {
      for (const v of f.versions) {
        fake.addVersion(folder.id, f.path, Buffer.from(v.text),
          v.device ? { device_name: v.device } : {});
      }
    }
  }

  const port = await fake.listen();
  seedConfig(port);
  console.log('[harness] fake server on http://127.0.0.1:' + port);
  console.log('[harness] debug port ' + DEBUG_PORT + ', data in ' + ROOT);

  const handles = await startApp(require('electron'), {
    startSignIn: fakeSignIn,
    hostname: () => DEVICE_NAME,
    seedToken: MIGRATE_SEED ? TOKEN : null,
    loginItem: fakeLoginItem,
    keepAlive: KEEP_ALIVE,
    appVersion: require('../../package.json').version,
    // No browser or file manager opens under xvfb, so a flow reads these logs.
    openUrl: async (url) => fs.appendFileSync(path.join(ROOT, 'opened-links.log'), url + '\n'),
    showItem: (file) => fs.appendFileSync(path.join(ROOT, 'shown-items.log'), file + '\n'),
    // xvfb has no tray host, so the probe drives the handlers without one.
    keepAliveWithoutTray: KEEP_ALIVE,
    // A system notice cannot be seen under xvfb, so a flow reads this log.
    showNotification: (notice) => fs.appendFileSync(
      path.join(ROOT, 'notifications.log'), JSON.stringify(notice) + '\n',
    ),
    confirmQuit: fakeConfirmQuit,
    // A native menu cannot be seen under xvfb, so a flow reads this log.
    popupMenu: (template) => fs.appendFileSync(
      path.join(ROOT, 'context-menu.log'), JSON.stringify(template) + '\n',
    ),
    schedulerOpts: FAST_RETRY ? { retryDelaysMs: [500] } : {},
    updaterFactory: FAKE_UPDATER
      ? ({ send, confirmInstall }) => createFakeUpdater({ root: ROOT, send, confirmInstall })
      : null,
    // Null means no automatic check, so other flows see no question.
    updateSchedule: UPDATE_PROMPT ? { firstDelayMs: 500, tickMs: 250, everyMs: 1000 } : null,
    updateRemindMs: Number(process.env.HARNESS_REMIND_MS) || undefined,
  });
  if (TRAY_PROBE && handles) startTrayProbe(handles);

  const win = BrowserWindow.getAllWindows()[0];
  if (!win) throw new Error('no window');
  const [width, height] = (process.env.HARNESS_WINDOW || '1280x900').split('x').map(Number);
  win.setSize(width || 1280, height || 900);
  await waitForLoad(win);
  const result = await autoSignIn(win);
  console.log('[harness] ready (' + result + ')');
}

main().catch((err) => {
  console.error('[harness] failed:', err && err.stack ? err.stack : err);
  app.quit();
});
