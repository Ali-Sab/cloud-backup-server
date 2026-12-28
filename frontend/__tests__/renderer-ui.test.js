/**
 * Renderer UI: the real index.html and scripts, with a fake preload bridge.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const RENDERER = path.join(__dirname, '../src/renderer');
const HTML = fs.readFileSync(path.join(RENDERER, 'index.html'), 'utf8');
const BODY = /<body[^>]*>([\s\S]*)<\/body>/.exec(HTML)[1].replace(/<script\b[\s\S]*?<\/script>/g, '');

const SCRIPTS = [
  'api-client.js', 'icons.js', 'api.js', 'ui.js', 'diff.js', 'folder-state-text.js',
  'date-format.js', 'phone-import.js',
  'dashboard.js', 'files.js', 'history.js', 'auth.js', 'account.js', 'settings.js', 'update-prompt.js', 'app.js',
];
const sourceOf = (name) => fs.readFileSync(path.join(RENDERER, name), 'utf8');
const dateFormat = require('../src/renderer/date-format');
const allSources = () => SCRIPTS.map(sourceOf).join('\n');

const childClasses = (row) => [...row.children].map((el) => el.className);

// Every `@media (max-width: <px>)` block in the stylesheet, braces balanced,
// with its start offset. At 600 px there are two such blocks, and one holds
// both the activity and device rules, so tests select a block by the selectors
// it contains.
function mediaBlocksOf(css, px = 600) {
  const blocks = [];
  const re = new RegExp(`@media\\s*\\(\\s*max-width\\s*:\\s*${px}px\\s*\\)\\s*\\{`, 'g');
  let m;
  while ((m = re.exec(css))) {
    const open = css.indexOf('{', m.index);
    let depth = 0;
    for (let i = open; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') {
        depth--;
        if (depth === 0) {
          blocks.push({ start: m.index, body: css.slice(open + 1, i) });
          re.lastIndex = i;
          break;
        }
      }
    }
  }
  return blocks;
}

const SERVER = 'https://backup.example';
const XSS = '<img src=x onerror=1>';
const PANELS = ['dashboard', 'file-browser', 'history', 'account', 'settings'];
const CHECK_MESSAGE = 'The server cannot check your sign-in right now. Try again later.';
const UNLINKED_TOAST = 'You signed in with a different account. Folders on this PC were unlinked.';
const SERVER_WARNING = 'Changing the server signs you out and unlinks folders on this PC.';

const ok = (data = {}) => ({ ok: true, data });
const fail = (code) => ({ ok: false, error: { code } });
const http = (status, body = null) => ok({ status, body });

const METHODS = [
  'cancelSignIn', 'signOut', 'selectDirectory', 'linkFolder', 'unlinkFolder', 'getFolderLinks', 'setSkipFile',
  'setSettings',
  'readDirectory', 'openFile', 'readFilePreview', 'backupFolder',
  'backupFile', 'moveToCloudOnly', 'restoreVersion', 'localStatus', 'readServerPreview',
  'openMedia', 'closeMedia',
];

const device = (extra) => ({ created_at: 1690000000000, last_used_at: 1700000000000, current: false, ...extra });

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Loads the page and the scripts. `state` changes what getAppState reports;
 * `storage` seeds localStorage after the clear and before the scripts run.
 * `options.icons: false` leaves window.Icons absent, as it is when icons.js
 * is missing at boot.
 */
function load(state = {}, storage = {}, options = {}) {
  // Unmount the previous page first. Its Files.hide() cancels the status reload
  // timer and removes the key handler, so they cannot fire in the next test.
  if (window.Files && typeof window.Files.hide === 'function') window.Files.hide();
  jest.resetModules();
  document.body.innerHTML = BODY;
  localStorage.clear();
  for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
  delete window._testMode;
  for (const name of ['Auth', 'Account', 'Settings', 'Dashboard', 'Files', 'History', 'Diff', 'Icons', 'FolderStateText', 'DateFormat', 'PhoneImport']) delete window[name];

  const env = {
    app: {
      serverUrl: SERVER, account: null, signedIn: false, signingIn: false, persistent: true,
      configError: false, autoBackup: true, autoBackupMigrated: false, ...state,
    },
    subject: 'jane.doe',
    devices: [
      device({ id: 1, device_name: 'This PC', current: true }),
      device({ id: 2, device_name: 'Old laptop' }),
    ],
    routes: {},
  };
  env.respond = async ({ method, path: url }) => {
    const key = method + ' ' + url;
    if (env.routes[key]) return env.routes[key]();
    if (key === 'GET /backup/api/session') {
      return http(200, { subject: env.subject, device_name: 'My PC', kind: 'device', session_id: 1 });
    }
    if (key === 'GET /backup/api/devices') return http(200, { devices: env.devices });
    if (method === 'DELETE' && /^\/backup\/api\/devices\/\d+$/.test(url)) return http(204);
    if (key === 'GET /backup/api/folders') return http(200, { folders: [] });
    return http(404, { error: 'not found' });
  };

  const bridge = {};
  for (const name of METHODS) bridge[name] = jest.fn(async () => ok());
  bridge.getFolderLinks = jest.fn(async () => ok({ links: {} }));
  bridge.readDirectory = jest.fn(async () => ok({ entries: [], complete: true, errors: [] }));
  bridge.localStatus = jest.fn(async () => ok({
    rootOk: true, complete: true, statuses: [], cloudOnly: [], skippedPaths: [],
  }));
  bridge.backupFolder = jest.fn(async () => ok({
    state: 'done', complete: true, uploaded: 0, linked: 0, unchanged: 0,
    missing: 0, inBinReadded: 0, errors: [], skipped: [],
  }));
  bridge.restoreVersion = jest.fn(async () => ok({ status: 'restored', preserved: false }));
  bridge.moveToCloudOnly = jest.fn(async () => ok({ status: 'moved' }));
  bridge.readFilePreview = jest.fn(async () => ok({ buffer: new ArrayBuffer(0) }));
  bridge.readServerPreview = jest.fn(async () => ok({ buffer: new ArrayBuffer(0) }));
  bridge.openMedia = jest.fn(async () => ok({ url: 'cbmedia://media/x' }));
  // jsdom has no media engine.
  env.media = { pause: jest.fn(), load: jest.fn(), play: jest.fn(async () => {}) };
  Object.assign(window.HTMLMediaElement.prototype, env.media);
  bridge.getAppState = jest.fn(async () => ok({ ...env.app }));
  bridge.setServerUrl = jest.fn(async (url) => {
    const changed = url !== env.app.serverUrl;
    if (changed) Object.assign(env.app, { serverUrl: url, signedIn: false, account: null });
    return ok({ serverUrl: url, changed });
  });
  bridge.signIn = jest.fn(async () => {
    env.app.signedIn = true;
    return ok({ subject: env.subject, linksCleared: false });
  });
  bridge.apiRequest = jest.fn((request) => env.respond(request));
  bridge.onAuthExpired = jest.fn((cb) => {
    env.authExpired = cb;
    return () => {};
  });
  env.progress = [];
  bridge.onBackupProgress = jest.fn((cb) => { env.progress.push(cb); return () => {}; });
  bridge.onDirectoryChange = jest.fn((cb) => { env.dirChange = cb; return () => {}; });
  bridge.onSchedulerState = jest.fn((cb) => {
    env.schedulerCallbacks = env.schedulerCallbacks || [];
    env.schedulerCallbacks.push(cb);
    return () => {};
  });
  // The page registers one listener per module; a test drives them all.
  env.schedulerState = (record) => {
    for (const cb of env.schedulerCallbacks || []) cb(record);
  };
  bridge.getSchedulerState = jest.fn(async () => ok({
    started: true, held: false, enabled: true, running: [], queued: [], linked: [], states: {},
  }));
  // The updater bridge: pushed states go through the listeners a test can call.
  env.updateListeners = [];
  env.updateUnsubscribes = [];
  bridge.onUpdateState = jest.fn((cb) => {
    env.updateListeners.push(cb);
    const off = jest.fn(() => {
      env.updateListeners = env.updateListeners.filter((fn) => fn !== cb);
    });
    env.updateUnsubscribes.push(off);
    return off;
  });
  env.pushUpdate = (state) => { for (const cb of [...env.updateListeners]) cb(state); };
  env.updateState = {
    phase: 'idle', version: null, percent: null, errorCode: null,
    canInstall: true, currentVersion: '0.1.0',
  };
  bridge.getUpdateState = jest.fn(async () => ok({ ...env.updateState }));
  bridge.checkForUpdates = jest.fn(async () => ok({ ...env.updateState }));
  bridge.downloadUpdate = jest.fn(async () => ok({ ...env.updateState }));
  bridge.installUpdate = jest.fn(async () => ok({ ...env.updateState }));
  bridge.openReleasePage = jest.fn(async () => ok({ ...env.updateState }));
  // The change scan of the main process. `options.changesApi: false` is a build
  // without it. env.changes is what getChanges reports; env.folderChanges is a push.
  env.changes = {};
  env.changeListeners = [];
  if (options.changesApi !== false) {
    bridge.getChanges = jest.fn(async () => ok({ ...env.changes }));
    bridge.refreshChanges = jest.fn(async () => ok());
    bridge.onFolderChanges = jest.fn((cb) => { env.changeListeners.push(cb); return () => {}; });
  }
  env.folderChanges = (event) => { for (const cb of env.changeListeners) cb(event); };
  env.downloadListeners = [];
  bridge.onDownloadProgress = jest.fn((cb) => { env.downloadListeners.push(cb); return () => {}; });
  bridge.downloadAll = jest.fn(async () => ok({ started: false, reason: 'nothing' }));
  bridge.downloadList = jest.fn(async () => ok({ files: [] }));
  bridge.cancelDownload = jest.fn(async () => ok());
  bridge.cancelRestore = jest.fn(async () => ok({ cancelled: true }));
  bridge.getDownload = jest.fn(async () => ok(null));
  env.appInfo = {
    version: '0.1.0', electron: '33.2.0', chromium: '130.0.6723.59', platform: 'win32', arch: 'x64',
    repo: 'github.com/Ali-Sab/cloud-backup-server',
  };
  bridge.getAppInfo = jest.fn(async () => ok({ ...env.appInfo }));
  bridge.openLink = jest.fn(async () => ok());
  bridge.openReleaseNotes = jest.fn(async () => ok());
  bridge.showLog = jest.fn(async () => ok());
  bridge.setWindowBackground = jest.fn(async () => ok());
  bridge.takeNavigation = jest.fn(async () => ok(null));
  bridge.onNavigate = jest.fn((cb) => { env.navigate = cb; return () => {}; });
  env.bridge = bridge;
  window.electronAPI = bridge;
  env.toast = jest.fn();
  window.UI = { toast: env.toast, call: require('../src/renderer/ui').UI.call };
  window.confirm = jest.fn(() => true);

  const client = require('../src/renderer/api-client');
  for (const name of ['APIClient', 'AuthExpiredError', 'ApiError', 'escapeHtml', 'AUTH_CHECK_MESSAGE']) {
    window[name] = client[name];
  }
  window.API = require('../src/renderer/api').API;
  // Under Jest `module` is defined, so diff.js never sets window.Diff itself.
  window.Diff = require('../src/renderer/diff');
  window.FolderStateText = require('../src/renderer/folder-state-text');
  window.DateFormat = dateFormat;
  if (options.icons !== false) window.Icons = require('../src/renderer/icons').Icons;
  require('../src/renderer/phone-import');
  require('../src/renderer/dashboard');
  require('../src/renderer/files');
  require('../src/renderer/history');
  require('../src/renderer/auth');
  require('../src/renderer/account');
  require('../src/renderer/settings');
  return env;
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

// A modal that a test leaves open keeps its key handler on the document, which
// outlives the test. Escape removes it before the next page loads.
afterEach(() => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
});

const $ = (selector) => document.querySelector(selector);
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const card = () => $('#session-status');
const cardText = () => text(card());
const isHidden = (id) => $('#' + id).classList.contains('hidden');
const buttons = (scope) => [...scope.querySelectorAll('button')];
const button = (scope, label) => buttons(scope).find((b) => text(b) === label);
const alertText = () => [...card().querySelectorAll('[role="alert"]')].map(text).join('');
const toasts = (env) => env.toast.mock.calls.map((c) => c[0]);

async function click(el) {
  expect(el).toBeTruthy();
  el.click();
  await settle();
}

async function check() {
  window.Auth.checkSession();
  await settle();
}

async function start(state) {
  const env = load(state);
  await check();
  return env;
}

const signedIn = () => start({ signedIn: true, account: 'jane.doe' });

function showAllPanels() {
  for (const id of PANELS) $('#' + id).classList.remove('hidden');
  $('#header-user').classList.remove('hidden');
}

function expectSignedOutLayout() {
  expect(isHidden('header-user')).toBe(true);
  for (const id of PANELS) expect([id, isHidden(id)]).toEqual([id, true]);
  expect(isHidden('session-status')).toBe(false);
}

function expectSignInCard() {
  expect($('#session-status #sign-in-btn')).toBeTruthy();
  expectSignedOutLayout();
}

function expectServerForm() {
  const input = $('#session-status input#server-url');
  expect(input).toBeTruthy();
  expect(input.type).toBe('url');
  expect(input.placeholder).toBe('https://…');
  expect(button(card(), 'Save')).toBeTruthy();
  expect($('#sign-in-btn')).toBeNull();
}

function expectHome(subject = 'jane.doe') {
  expect(isHidden('session-status')).toBe(true);
  expect(isHidden('dashboard')).toBe(false);
  expect(isHidden('header-user')).toBe(false);
  expect(text($('#header-avatar'))).not.toBe('');
  expect($('#header-avatar').getAttribute('data-subject')).toBe(subject);
  expect(isHidden('account')).toBe(true);
  expect(isHidden('settings')).toBe(true);
  expect($('#sign-in-btn')).toBeNull();
}

const folder = (id, name, extra) => ({
  id, name, file_count: 0, total_bytes: 0, missing_count: 0, last_backup_at: null, ...extra,
});

const doneSummary = (extra) => ({
  state: 'done', complete: true, uploaded: 0, linked: 0, unchanged: 0,
  missing: 0, inBinReadded: 0, errors: [], skipped: [], ...extra,
});

const folderCard = (name) => [...document.querySelectorAll('#dashboard .folder-card')]
  .find((c) => text(c).includes(name));

// The status words sit beside the folder name.
const expectStatus = (name, words, tone) => {
  const span = folderCard(name).querySelector('.folder-card-name-row span.folder-status');
  expect(span).toBeTruthy();
  expect([text(span), span.dataset.tone]).toEqual([words, tone]);
};

const btnIn = (scope, label) => [...scope.querySelectorAll('button')]
  .find((b) => text(b).includes(label));

const rowFor = (name) => [...document.querySelectorAll('#file-list .file-item')]
  .find((li) => {
    const n = li.querySelector('.file-name');
    return n && text(n).includes(name);
  });

const fileEntry = (name, extra) => ({
  name, relativePath: name, isDirectory: false, size: 0, modified: 0, ...extra,
});

const dirEntry = (name, extra) => ({ ...fileEntry(name), isDirectory: true, ...extra });

const badge = (name, label) => rowFor(name).querySelector(`.backup-status[aria-label="${label}"]`);

// A status mark: the span keeps its class and label and holds one 16 px icon.
const expectStatusMark = (el, statusClass, label, iconName) => {
  const { ICONS } = require('../src/renderer/icons');
  expect(el).toBeTruthy();
  expect(el.classList.contains('backup-status')).toBe(true);
  expect(el.classList.contains(statusClass)).toBe(true);
  expect(el.getAttribute('aria-label')).toBe(label);
  expect(el.textContent).toBe('');
  const svgs = el.querySelectorAll('svg.icon');
  expect(svgs).toHaveLength(1);
  expect(svgs[0].getAttribute('width')).toBe('16');
  expect(svgs[0].getAttribute('height')).toBe('16');
  expect(svgs[0].querySelector('path').getAttribute('d')).toBe(ICONS[iconName]);
};

// An icon-only button: no text, one square icon at the given size, a name.
// Pass iconName to also pin which icon it holds.
const expectIconButton = (el, size = '16', iconName) => {
  expect(el).toBeTruthy();
  expect(el.textContent).toBe('');
  const svgs = el.querySelectorAll('svg.icon');
  expect(svgs).toHaveLength(1);
  expect(svgs[0].getAttribute('width')).toBe(size);
  expect(svgs[0].getAttribute('height')).toBe(size);
  const name = el.getAttribute('aria-label') || el.getAttribute('title');
  expect(name && name.trim()).toBeTruthy();
  if (iconName !== undefined) {
    const { ICONS } = require('../src/renderer/icons');
    expect(svgs[0].querySelector('path').getAttribute('d')).toBe(ICONS[iconName]);
  }
};

const backupRow = (modal) => {
  const label = [...modal.querySelectorAll('dt')].find((dt) => text(dt) === 'Backup');
  return label ? text(label.nextElementSibling) : null;
};

const entriesResponse = (entries, extra) => ok({ entries, complete: true, errors: [], ...extra });

const statusesResponse = (statuses, cloudOnly = [], extra) => ok({
  rootOk: true, complete: true, statuses, cloudOnly, skippedPaths: [], ...extra,
});

const emitProgress = (env, event) => { for (const cb of env.progress) cb(event); };

async function signedInHome(folders, links, state) {
  const env = load({ signedIn: true, account: 'jane.doe', ...state });
  env.routes['GET /backup/api/folders'] = () => http(200, { folders });
  // The scan has run and found nothing, unless a test says otherwise.
  for (const f of folders) env.changes[f.id] = { ok: true, changed: 0, at: Date.now() };
  if (links !== undefined) env.bridge.getFolderLinks.mockResolvedValue(ok({ links }));
  await check();
  return env;
}

async function openFiles(env, folderId = 1, folderPath = '/home/u/Docs') {
  await window.Files.show(folderId, folderPath);
  await settle();
}

describe('checkSession cards', () => {
  test('U1: with no server, the server form is shown', async () => {
    const env = load({ serverUrl: null });
    showAllPanels();
    await check();
    expectServerForm();
    expectSignedOutLayout();
    expect(env.bridge.apiRequest).not.toHaveBeenCalled();
  });

  async function saveServer(url) {
    $('#server-url').value = url;
    await click(button(card(), 'Save'));
  }

  test.each([
    ['invalid_server_url', 'Enter a server address that starts with https://.'],
    ['token_store_failed', 'Could not save the server address.'],
  ])('U1: a %s result of the server form shows its text', async (code, message) => {
    const env = await start({ serverUrl: null });
    env.bridge.setServerUrl.mockResolvedValue(fail(code));
    await saveServer('http://remote.example');
    expect(env.bridge.setServerUrl).toHaveBeenCalledWith('http://remote.example');
    expect(cardText()).toContain(message);
    expectServerForm();
  });

  test('U1: a saved server leads to the sign-in card', async () => {
    const env = await start({ serverUrl: null });
    await saveServer(SERVER);
    expect(env.bridge.setServerUrl.mock.calls).toEqual([[SERVER]]);
    expectSignInCard();
  });

  async function changeServerForm() {
    const env = await start();
    await click($('#change-server-btn'));
    expectServerForm();
    return env;
  }

  test('U1: a declined change in the server form returns to the current card', async () => {
    const env = await changeServerForm();
    env.bridge.setServerUrl.mockResolvedValue(fail('cancelled'));
    await saveServer('https://other.example');
    expect(env.bridge.setServerUrl.mock.calls).toEqual([['https://other.example']]);
    expectSignInCard();
    expect(cardText()).toContain('Server: ' + SERVER);
    expect(alertText()).toBe('');
  });

  test('U1: a pending change leaves the server form as it is', async () => {
    const env = await changeServerForm();
    env.bridge.setServerUrl.mockResolvedValue(fail('server_change_pending'));
    const input = $('#server-url');
    const checks = env.bridge.getAppState.mock.calls.length;
    await saveServer('https://other.example');
    expect(env.bridge.setServerUrl).toHaveBeenCalledTimes(1);
    expectServerForm();
    expect($('#server-url')).toBe(input);
    expect(input.value).toBe('https://other.example');
    expect(alertText()).toBe('');
    expect(env.bridge.getAppState.mock.calls).toHaveLength(checks);
  });

  test('U1: the sign-in card shows the server, with no warning for a first sign-in', async () => {
    const env = load();
    showAllPanels();
    await check();
    expectSignInCard();
    expect(cardText()).toContain('Sign In');
    expect(cardText()).toContain('Server: ' + SERVER);
    expect(text($('#sign-in-btn'))).toBe('Sign in with account manager');
    expect(text($('#change-server-btn'))).toBe('Change server');
    expect(cardText()).not.toContain('If you sign in with an account other than');
    expect(cardText()).not.toContain('no secure key storage');
    expect(alertText()).toBe('');
    expect(card().querySelector('input[type="password"], input[type="email"]')).toBeNull();
    expect(env.bridge.apiRequest).not.toHaveBeenCalled();
  });

  test('U1: the sign-in card has the account warning and the key storage note', async () => {
    await start({ account: 'user-1', persistent: false });
    expect(cardText()).toContain(
      'If you sign in with an account other than user-1, folders on this PC are unlinked.');
    expect(cardText()).toContain(
      'This computer has no secure key storage. You must sign in again after each restart.');
  });

  test('U1: Change server shows the server form', async () => {
    await start();
    await click($('#change-server-btn'));
    expectServerForm();
  });

  test('a signingIn state shows the waiting card', async () => {
    const env = await start({ signingIn: true });
    expect(cardText()).toContain('Continue in your browser…');
    expect(text($('#cancel-sign-in-btn'))).toBe('Cancel');
    expect($('#sign-in-btn')).toBeNull();
    expectSignedOutLayout();
    expect(env.bridge.apiRequest).not.toHaveBeenCalled();
  });

  test('a good session shows home with the initials in the header', async () => {
    const env = await signedIn();
    expectHome();
    expect(text($('#header-avatar'))).toBe('JD');
    expect($('#header-avatar').getAttribute('data-subject')).toBe('jane.doe');
    expect(env.bridge.apiRequest.mock.calls.map(([r]) => r.path))
      .toEqual(['/backup/api/session', '/backup/api/folders']);
  });

  test.each([
    ['a signed_out result', () => fail('signed_out')],
    ['a 401', () => http(401, { error: 'authentication required' })],
  ])('%s from the session route shows the sign-in card', async (_label, answer) => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    env.routes['GET /backup/api/session'] = answer;
    showAllPanels();
    await check();
    expectSignInCard();
  });

  function expectErrorButtons() {
    expect(buttons(card()).map(text).sort()).toEqual(['Change server', 'Retry', 'Sign out']);
    expectSignedOutLayout();
    expect($('#sign-in-btn')).toBeNull();
  }

  test.each([
    ['a failed auth check', () => http(503, { error: 'auth_check_unavailable' }), [CHECK_MESSAGE]],
    ['a network error', () => fail('network'), ['Connection Error', 'Could not reach the server.']],
    ['a 500', () => http(500, null), ['Connection Error', 'Could not reach the server.']],
    ['a 200 with no subject', () => http(200, {}), ['Connection Error', 'Could not reach the server.']],
  ])('%s shows an error card with three actions', async (_label, answer, messages) => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    env.routes['GET /backup/api/session'] = answer;
    showAllPanels();
    await check();
    for (const message of messages) expect(cardText()).toContain(message);
    expect(cardText()).not.toContain('Make sure the backend');
    expectErrorButtons();
  });

  test('the error card actions retry, change the server and sign out', async () => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    env.routes['GET /backup/api/session'] = () => fail('network');
    await check();
    delete env.routes['GET /backup/api/session'];
    await click(button(card(), 'Retry'));
    expectHome();

    env.routes['GET /backup/api/session'] = () => fail('network');
    await check();
    await click(button(card(), 'Change server'));
    expectServerForm();

    await check();
    env.bridge.signOut.mockImplementation(async () => {
      env.app.signedIn = false;
      return ok();
    });
    await click(button(card(), 'Sign out'));
    expect(env.bridge.signOut).toHaveBeenCalledTimes(1);
    expectSignInCard();
  });

  test('a failed getAppState shows the connection error card', async () => {
    const env = load();
    env.bridge.getAppState.mockResolvedValue(fail('internal_error'));
    showAllPanels();
    await check();
    expect(cardText()).toContain('Connection Error');
    expect($('#sign-in-btn')).toBeNull();
    expectSignedOutLayout();
  });

  test.each([
    ['with no server', { serverUrl: null }],
    ['with a stored sign-in', { signedIn: true, account: 'jane.doe' }],
    ['during a sign-in', { signingIn: true }],
  ])('U8: a settings error %s shows only the error card', async (_label, state) => {
    const env = load({ configError: true, ...state });
    showAllPanels();
    await check();
    expect(cardText()).toContain('Settings Error');
    expect(cardText()).toContain('The app cannot read its settings file (config.json). The app did not change '
      + 'the file. Repair or move the file, then start the app again.');
    expect(card().querySelectorAll('button, input, form')).toHaveLength(0);
    expectSignedOutLayout();
    expect(env.bridge.apiRequest).not.toHaveBeenCalled();
  });
});

describe('sign-in', () => {
  async function pendingSignIn(state) {
    const env = await start(state);
    const gate = deferred();
    env.bridge.signIn.mockReturnValue(gate.promise);
    await click($('#sign-in-btn'));
    return { env, gate };
  }

  test('U2: shows the waiting card, then home after success', async () => {
    const { env, gate } = await pendingSignIn();
    expect(env.bridge.signIn).toHaveBeenCalledTimes(1);
    expect(cardText()).toContain('Continue in your browser…');
    expect($('#cancel-sign-in-btn')).toBeTruthy();
    env.app.signedIn = true;
    gate.resolve(ok({ subject: 'jane.doe', linksCleared: false }));
    await settle();
    expectHome();
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('U2: cleared links are reported', async () => {
    const { env, gate } = await pendingSignIn();
    env.app.signedIn = true;
    gate.resolve(ok({ subject: 'jane.doe', linksCleared: true }));
    await settle();
    expect(env.toast.mock.calls.map((c) => c.slice(0, 2))).toEqual([[UNLINKED_TOAST, 'info']]);
    expectHome();
  });

  test.each([
    ['access_denied', 'Sign-in was refused.'],
    ['token_store_failed', 'Could not save the sign-in on this computer.'],
  ])('U2: %s shows its text on the sign-in card', async (code, message) => {
    const { gate } = await pendingSignIn();
    gate.resolve(fail(code));
    await settle();
    expectSignInCard();
    expect(alertText()).toBe(message);
  });

  test('U2: cancelled checks the session again and shows no error', async () => {
    const { env, gate } = await pendingSignIn();
    const checks = env.bridge.getAppState.mock.calls.length;
    gate.resolve(fail('cancelled'));
    await settle();
    expect(env.bridge.getAppState.mock.calls.length).toBeGreaterThan(checks);
    expectSignInCard();
    expect(alertText()).toBe('');
  });

  test('U2: already_signed_in checks the session again', async () => {
    const { env, gate } = await pendingSignIn();
    env.app.signedIn = true;
    gate.resolve(fail('already_signed_in'));
    await settle();
    expectHome();
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('U2: Cancel cancels the sign-in and returns to the sign-in card', async () => {
    const { env, gate } = await pendingSignIn();
    env.bridge.cancelSignIn.mockImplementation(async () => {
      gate.resolve(fail('cancelled'));
      return ok();
    });
    await click($('#cancel-sign-in-btn'));
    expect(env.bridge.cancelSignIn).toHaveBeenCalledTimes(1);
    expectSignInCard();
    expect(alertText()).toBe('');
  });
});

async function openAccount() {
  await click(button(card(), 'Account'));
}

const account = () => $('#account');
const revokeButtons = () => buttons(account()).filter((b) => text(b) === 'Revoke');
const deletes = (env) => env.bridge.apiRequest.mock.calls.map(([r]) => r).filter((r) => r.method === 'DELETE');
const folderReads = (env) => env.bridge.apiRequest.mock.calls.map(([r]) => r)
  .filter((r) => r.method === 'GET' && r.path === '/backup/api/folders');

describe('server data is shown as text', () => {
  const expectNoInjection = () => expect(document.querySelectorAll('img')).toHaveLength(0);

  test('U3: the sign-in card shows the account and server as text', async () => {
    await start({ account: XSS, serverUrl: SERVER + '/' + XSS });
    expect(cardText()).toContain(XSS);
    expect(cardText()).toContain('Server: ' + SERVER + '/' + XSS);
    expectNoInjection();
  });

  test('U3: the dashboard, the account panel and settings show server data as text', async () => {
    const env = load({ signedIn: true, account: XSS, serverUrl: SERVER + '/"' + XSS });
    env.subject = XSS;
    env.devices = [device({ id: 2, device_name: XSS })];
    env.routes['GET /backup/api/folders'] = () => http(200, {
      folders: [folder(1, XSS, { file_count: 1, total_bytes: 1 })],
    });
    env.bridge.getFolderLinks.mockResolvedValue(ok({ links: { 1: '/home/u/' + XSS } }));
    await check();
    expect(text($('#dashboard'))).toContain(XSS);
    expect($('#header-avatar').getAttribute('data-subject')).toBe(XSS);
    expectNoInjection();

    await openAccount();
    expect(text(account())).toContain('Signed in as ' + XSS);
    expect(text(account())).toContain(SERVER + '/"' + XSS + '/backup/');
    expect(revokeButtons()[0].getAttribute('aria-label')).toBe('Revoke ' + XSS);
    expectNoInjection();

    window.Settings.show();
    await settle();
    expect($('#server-url-input').value).toContain('onerror=1>');
    expectNoInjection();
  });
});

describe('account panel', () => {
  test('U4: lists the devices, and only other devices can be revoked', async () => {
    const env = await signedIn();
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [folder(1, 'Docs')] });
    await openAccount();
    expect(isHidden('account')).toBe(false);
    for (const id of ['session-status', 'dashboard', 'file-browser', 'history', 'settings']) {
      expect(isHidden(id)).toBe(true);
    }
    const shown = text(account());
    expect(shown).toContain('Signed in as jane.doe');
    expect(shown).toContain('Devices');
    expect(shown).toContain('This PC');
    expect(shown).toContain('Old laptop');
    expect(shown).toContain('This device');
    expect(shown).toContain('Last used ' + dateFormat.formatDateTime(1700000000000));
    expect(shown).toContain('Server data');
    expect(shown).toContain('Every folder and every file in your account goes to the server bin. Files on this PC stay.');
    expect(shown).toContain('Delete all server data…');
    await settle();
    const shown2 = text(account());
    expect(shown2).toContain('To restore binned data, use the web page at ' + SERVER + '/backup/.');
    expect(account().querySelectorAll('a, input')).toHaveLength(0);
    expect(revokeButtons()).toHaveLength(1);
    expect(revokeButtons()[0].getAttribute('aria-label')).toBe('Revoke Old laptop');
    expect(env.bridge.apiRequest.mock.calls.map(([r]) => r.path)).toContain('/backup/api/devices');
  });

  test('U4: a refused confirm sends no DELETE', async () => {
    const env = await signedIn();
    await openAccount();
    window.confirm.mockReturnValue(false);
    await click(revokeButtons()[0]);
    expect(window.confirm.mock.calls).toEqual([['Revoke "Old laptop"? That computer must sign in again.']]);
    expect(deletes(env)).toEqual([]);
  });

  test('U4: an accepted confirm revokes the device and reloads the list', async () => {
    const env = await signedIn();
    await openAccount();
    env.routes['DELETE /backup/api/devices/2'] = () => {
      env.devices = env.devices.filter((d) => d.id !== 2);
      return http(204);
    };
    await click(revokeButtons()[0]);
    expect(deletes(env)).toEqual([{ method: 'DELETE', path: '/backup/api/devices/2' }]);
    expect(text(account())).not.toContain('Old laptop');
    expect(text(account())).toContain('This PC');
    expect(revokeButtons()).toHaveLength(0);
  });

  test.each([
    ['a non-ok response', () => http(404, { error: 'not found' }), 'Could not revoke the device.'],
    ['an API error', () => fail('network'), 'Could not revoke the device.'],
    ['a failed auth check', () => http(503, { error: 'auth_check_unavailable' }), CHECK_MESSAGE],
  ])('%s on revoke shows a toast', async (_label, answer, message) => {
    const env = await signedIn();
    await openAccount();
    env.routes['DELETE /backup/api/devices/2'] = answer;
    await click(revokeButtons()[0]);
    expect(toasts(env)).toEqual([message]);
  });

  test('an empty device list says so', async () => {
    const env = await signedIn();
    env.devices = [];
    await openAccount();
    expect(text(account())).toContain('No devices.');
  });

  test.each([
    ['a 500', () => http(500, null)],
    ['a network error', () => fail('network')],
  ])('%s on the device list shows the failure text', async (_label, answer) => {
    const env = await signedIn();
    env.routes['GET /backup/api/devices'] = answer;
    await openAccount();
    expect(text(account())).toContain('Could not load devices.');
    expect(text(account())).not.toContain('No devices.');
  });

  test('a failed auth check on the device list shows its toast', async () => {
    const env = await signedIn();
    env.routes['GET /backup/api/devices'] = () => http(503, { error: 'auth_check_unavailable' });
    await openAccount();
    expect(toasts(env)).toEqual([CHECK_MESSAGE]);
  });

  test('an expired session on the device list returns to the sign-in card', async () => {
    const env = await signedIn();
    env.routes['GET /backup/api/devices'] = () => {
      env.app.signedIn = false;
      return fail('signed_out');
    };
    await openAccount();
    expectSignInCard();
  });

  test('the back button returns to home', async () => {
    await signedIn();
    await openAccount();
    await click(buttons(account()).find((b) => text(b).includes('Back')));
    expectHome();
  });

  test('the avatar menu opens the account panel for the signed-in subject', async () => {
    await signedIn();
    await click($('#avatar-dropdown-account'));
    expect(isHidden('account')).toBe(false);
    expect(text(account())).toContain('Signed in as jane.doe');
  });

  test.each([
    ['the account panel', () => button(account(), 'Sign out')],
    ['the avatar menu', () => $('#avatar-dropdown-signout')],
  ])('sign out from %s signs out and shows the sign-in card', async (_label, find) => {
    const env = await signedIn();
    await openAccount();
    env.bridge.signOut.mockImplementation(async () => {
      env.app.signedIn = false;
      return ok();
    });
    await click(find());
    expect(env.bridge.signOut).toHaveBeenCalledTimes(1);
    expectSignInCard();
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('a failed sign out shows a toast and checks the session again', async () => {
    const env = await signedIn();
    env.bridge.signOut.mockResolvedValue(fail('token_store_failed'));
    const checks = env.bridge.getAppState.mock.calls.length;
    await window.Auth.signOut();
    await settle();
    expect(env.toast.mock.calls.map((c) => c.slice(0, 2))).toEqual([['Could not sign out.', 'error']]);
    expect(env.bridge.getAppState.mock.calls.length).toBeGreaterThan(checks);
    expectHome();
  });

  // ---- Delete all server data -------------------------------------------

  const CONFIRM_WORD = 'DELETE ALL';
  const DELETE_ALL_FAILED = 'Could not delete server data. Nothing was deleted.';
  const NOTHING_LEFT = 'There is no live server data to delete.';
  const UNCONFIRMED = 'Could not confirm the delete. Check the server before retrying.';
  const DELETED = 'All your server data moved to the server bin.';
  const UNLINK_FAILED =
    'All your server data moved to the server bin, but a folder link on this PC could not be removed.';

  function typeInto(input, value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
  }

  /** Signed in with the panel open and the delete modal showing. */
  async function openDeleteModal() {
    const env = await signedIn();
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [folder(1, 'Docs')] });
    env.bridge.getFolderLinks.mockResolvedValue(ok({ links: { 1: '/home/u/Docs', 7: '/home/u/Notes' } }));
    await openAccount();
    await click($('#delete-server-data-btn'));
    const overlay = $('.modal-overlay--confirm');
    expect(overlay).toBeTruthy();
    return { env, overlay, input: overlay.querySelector('input.account-delete-input') };
  }

  const modalDelete = () => btnIn($('.modal-overlay--confirm'), 'Delete all server data');

  test('U5: the typed gate refuses a wrong word and Cancel sends nothing', async () => {
    const { env, overlay, input } = await openDeleteModal();
    expect(btnIn(overlay, 'Cancel').type).toBe('button');
    expect(btnIn(overlay, 'Delete all server data').type).toBe('button');
    expect(btnIn(overlay, 'Delete all server data').disabled).toBe(true);
    typeInto(input, 'delete all');
    expect(btnIn(overlay, 'Delete all server data').disabled).toBe(true);
    await click(btnIn(overlay, 'Delete all server data'));
    expect(deletes(env)).toEqual([]);
    await click(btnIn(overlay, 'Cancel'));
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(deletes(env)).toEqual([]);
  });

  test('U6: the exact word sends DELETE account/data, unlinks every link by numeric id and closes', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => http(200, { trash_id: 41, kind: 'all' });
    typeInto(input, '  DELETE ALL  ');
    expect(modalDelete().disabled).toBe(false);
    await click(modalDelete());
    expect(deletes(env)[0]).toEqual({
      method: 'DELETE', path: '/backup/api/account/data', body: { confirm: CONFIRM_WORD },
    });
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(7);
    expect(toasts(env)).toEqual([DELETED]);
    expect($('.modal-overlay--confirm')).toBeNull();
  });

  test.each([
    ['a failed link read', () => Promise.resolve(fail('internal_error'))],
    ['a rejected link read', () => Promise.reject(new Error('ipc down'))],
  ])('U6: %s reports the unlink failure and never unlinks', async (_label, answer) => {
    const { env, input } = await openDeleteModal();
    env.bridge.getFolderLinks.mockImplementation(answer);
    env.routes['DELETE /backup/api/account/data'] = () => http(200, { trash_id: 41, kind: 'all' });
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(env.toast.mock.calls.map((c) => c.slice(0, 2))).toEqual([[UNLINK_FAILED, 'error']]);
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(env.bridge.unlinkFolder).not.toHaveBeenCalled();
  });

  test('U7: a 500 with folders still live says nothing was deleted, and the modal can retry', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => http(500, { error: 'server_error' });
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [{ id: 1, name: 'Docs' }] });
    const readsBefore = folderReads(env).length;
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(folderReads(env).length).toBeGreaterThan(readsBefore);
    expect(toasts(env)).toEqual([DELETE_ALL_FAILED]);
    expect($('.modal-overlay--confirm')).toBeTruthy();
    expect(modalDelete().disabled).toBe(false);
    expect(env.bridge.unlinkFolder).not.toHaveBeenCalled();
  });

  test('U7: a 500 with an empty server is treated as committed and unlinks', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => http(500, { error: 'server_error' });
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [] });
    const readsBefore = folderReads(env).length;
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(folderReads(env).length).toBeGreaterThan(readsBefore);
    expect(toasts(env)).toEqual([DELETED]);
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(7);
  });

  test.each([
    ['no body', () => http(200, null)],
    ['a body without kind', () => http(200, { trash_id: 9 })],
    ['a body without trash_id', () => http(200, { kind: 'all' })],
    ['a body for another kind', () => http(200, { kind: 'version', trash_id: 9 })],
  ])('U7: a 2xx with %s is unconfirmed, reads the server and never unlinks', async (_label, answer) => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = answer;
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [{ id: 1, name: 'Docs' }] });
    const readsBefore = folderReads(env).length;
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(folderReads(env).length).toBeGreaterThan(readsBefore);
    expect(toasts(env)).toEqual([UNCONFIRMED]);
    expect($('.modal-overlay--confirm')).toBeTruthy();
    expect(modalDelete().disabled).toBe(false);
    expect(env.bridge.unlinkFolder).not.toHaveBeenCalled();
  });

  test('U7: a lost request that reconciles to an empty server is treated as committed', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => fail('network');
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [] });
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(toasts(env)).toEqual([DELETED]);
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(7);
  });

  test.each([
    ['folders still live', () => http(200, { folders: [{ id: 1, name: 'Docs' }] })],
    ['the read also fails', () => fail('network')],
  ])('U7: a lost request with %s says only that it could not confirm', async (_label, folders) => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => fail('network');
    env.routes['GET /backup/api/folders'] = folders;
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(toasts(env)).toEqual([UNCONFIRMED]);
    expect($('.modal-overlay--confirm')).toBeTruthy();
    expect(modalDelete().disabled).toBe(false);
    expect(env.bridge.unlinkFolder).not.toHaveBeenCalled();
  });

  test('U7: a failed auth check on the delete closes the modal', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => http(503, { error: 'auth_check_unavailable' });
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(toasts(env)).toEqual([CHECK_MESSAGE]);
    expect($('.modal-overlay--confirm')).toBeNull();
  });

  test('U7: an expired session on the delete closes the modal', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => {
      env.app.signedIn = false;
      return fail('signed_out');
    };
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expectSignInCard();
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(toasts(env)).toEqual([]);
  });

  test('U7: auth expiry during the reconcile read closes the modal', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => fail('network');
    env.routes['GET /backup/api/folders'] = () => {
      env.app.signedIn = false;
      return fail('signed_out');
    };
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expectSignInCard();
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(toasts(env)).toEqual([]);
  });

  test('U8: a 404 with no live folder says there is nothing left and closes', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => http(404, { error: 'not found' });
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [] });
    const readsBefore = folderReads(env).length;
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(folderReads(env).length).toBeGreaterThan(readsBefore);
    expect(env.toast.mock.calls.map((c) => c.slice(0, 2))).toEqual([[NOTHING_LEFT, 'info']]);
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(env.bridge.unlinkFolder).not.toHaveBeenCalled();
    expect($('#delete-server-data-btn').disabled).toBe(true);
    expect(text(account())).toContain('No live server data');
  });

  test('U8: a 404 with folders still live claims nothing and keeps the modal open', async () => {
    const { env, input } = await openDeleteModal();
    env.routes['DELETE /backup/api/account/data'] = () => http(404, { error: 'not found' });
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [{ id: 1, name: 'Docs' }] });
    typeInto(input, CONFIRM_WORD);
    await click(modalDelete());
    expect(toasts(env)).toEqual([UNCONFIRMED]);
    expect($('.modal-overlay--confirm')).toBeTruthy();
    expect(modalDelete().disabled).toBe(false);
  });

  test('F2: while deleting, Escape and the overlay do nothing and the controls change', async () => {
    const { env, overlay, input } = await openDeleteModal();
    const pending = deferred();
    env.routes['DELETE /backup/api/account/data'] = () => pending.promise;
    typeInto(input, CONFIRM_WORD);
    const confirmBtn = modalDelete();
    const cancelBtn = btnIn(overlay, 'Cancel');
    await click(confirmBtn);
    expect(confirmBtn.textContent).toBe('Deleting…');
    expect(confirmBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    overlay.click();
    expect($('.modal-overlay--confirm')).toBeTruthy();
    pending.resolve(http(200, { trash_id: 1, kind: 'all' }));
    await settle();
    expect($('.modal-overlay--confirm')).toBeNull();
    expect(toasts(env)).toEqual([DELETED]);
  });

  test('F4: the hint appears for a non-empty wrong word and clears on a match', async () => {
    const { overlay, input } = await openDeleteModal();
    const hint = overlay.querySelector('.account-delete-hint');
    expect(overlay.querySelector('strong').textContent).toBe(CONFIRM_WORD);
    expect(text(overlay)).toContain('Type DELETE ALL in capitals, exactly.');
    typeInto(input, 'DELETE');
    expect(hint.textContent).toBe('The word must match exactly.');
    typeInto(input, CONFIRM_WORD);
    expect(hint.textContent).toBe('');
    typeInto(input, '   ');
    expect(hint.textContent).toBe('');
  });

  test('F3: only the server-data delete keeps the danger style', async () => {
    await signedIn();
    await openAccount();
    const signOut = button(account(), 'Sign out');
    expect(signOut.classList.contains('btn-secondary')).toBe(true);
    expect(signOut.classList.contains('btn-danger')).toBe(false);
    expect($('#delete-server-data-btn').classList.contains('btn-danger')).toBe(true);
  });

  test('F6: empty folders disable the action and say so', async () => {
    const env = await signedIn();
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [] });
    await openAccount();
    await settle();
    expect($('#delete-server-data-btn').disabled).toBe(true);
    expect(text(account())).toContain('No live server data — nothing to delete.');
    expect($('.account-describe-note').classList.contains('hidden')).toBe(true);
  });

  test('F6: a later non-empty read restores the action and the description', async () => {
    const env = await signedIn();
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [] });
    await openAccount();
    await settle();
    expect($('#delete-server-data-btn').disabled).toBe(true);
    expect($('.account-describe-note').classList.contains('hidden')).toBe(true);

    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [folder(1, 'Docs')] });
    await window.Account.show('jane.doe');
    await settle();
    expect($('#delete-server-data-btn').disabled).toBe(false);
    expect($('.account-describe-note').classList.contains('hidden')).toBe(false);
    expect($('.account-empty-note').classList.contains('hidden')).toBe(true);
  });

  test('F6: live folders leave the action available', async () => {
    const env = await signedIn();
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [folder(1, 'Docs')] });
    await openAccount();
    await settle();
    expect($('#delete-server-data-btn').disabled).toBe(false);
    expect($('.account-empty-note').classList.contains('hidden')).toBe(true);
  });

  test('F6: a failed read never claims the account is empty', async () => {
    const env = await signedIn();
    env.routes['GET /backup/api/folders'] = () => fail('network');
    await openAccount();
    await settle();
    expect($('#delete-server-data-btn').disabled).toBe(false);
    expect($('.account-empty-note').classList.contains('hidden')).toBe(true);
  });

  test('F7: the account copy button puts the server page link on the clipboard', async () => {
    const env = await signedIn();
    await openAccount();
    await settle();
    const writeText = jest.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText }, configurable: true,
    });
    try {
      const copyBtn = $('#copy-server-link-btn');
      expect(copyBtn.classList.contains('hidden')).toBe(false);
      await click(copyBtn);
      expect(writeText).toHaveBeenCalledWith(SERVER + '/backup/');
      expect(toasts(env)).toEqual(['Server page link copied.']);
    } finally {
      delete navigator.clipboard;
    }
  });

  test('F7: no server URL leaves the account copy button hidden', async () => {
    const env = await signedIn();
    env.app.serverUrl = null;
    await openAccount();
    await settle();
    expect($('#copy-server-link-btn').classList.contains('hidden')).toBe(true);
  });
});

describe('navigation to home', () => {
  test('the logo returns home when signed in', async () => {
    await signedIn();
    window.Settings.show();
    await settle();
    expect(isHidden('session-status')).toBe(true);
    await click($('#logo-btn'));
    expectHome();
  });

  test('the logo does nothing when signed out', async () => {
    await start();
    await click($('#logo-btn'));
    expectSignInCard();
    expect(cardText()).not.toContain('Signed in as');
  });
});

describe('expired sign-in and late results', () => {
  test('U5: the auth-expired event shows the sign-in card and hides the account panel', async () => {
    const env = await signedIn();
    await check();
    await openAccount();
    expect(env.bridge.onAuthExpired).toHaveBeenCalledTimes(1);
    env.app.signedIn = false;
    env.authExpired({});
    await settle();
    expectSignInCard();
  });

  test.each([
    ['a good session', http(200, { subject: 'jane.doe', device_name: 'My PC' })],
    ['a network error', fail('network')],
  ])('U5: %s that arrives late does not replace the sign-in card', async (_label, late) => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    const gate = deferred();
    env.routes['GET /backup/api/session'] = () => gate.promise;
    await check();
    expect(env.bridge.apiRequest).toHaveBeenCalledTimes(1);
    env.app.signedIn = false;
    await check();
    expectSignInCard();
    gate.resolve(late);
    await settle();
    expectSignInCard();
    expect(cardText()).not.toContain('Signed in as');
    expect(cardText()).not.toContain('Connection Error');
  });

  test('U5: a late app state does not replace a newer one', async () => {
    const env = load();
    const gate = deferred();
    env.bridge.getAppState.mockReturnValueOnce(gate.promise);
    await check();
    await check();
    expectSignInCard();
    gate.resolve(ok({ ...env.app, signedIn: true }));
    await settle();
    expectSignInCard();
    expect(env.bridge.apiRequest).not.toHaveBeenCalled();
  });
});

describe('settings', () => {
  const OTHER = 'https://other.example';

  async function openSettings(state = { signedIn: true, account: 'jane.doe' }) {
    const env = await start(state);
    window.Settings.show();
    await settle();
    return env;
  }

  async function save(value) {
    $('#server-url-input').value = value;
    await click(button($('#settings'), 'Save'));
  }

  const settingsText = () => text($('#settings'));

  test('shows the server from the app state, with the new hint', async () => {
    await openSettings();
    expect($('#server-url-input').value).toBe(SERVER);
    expect(isHidden('settings')).toBe(false);
    expect(isHidden('session-status')).toBe(true);
    expect(settingsText()).toContain(SERVER_WARNING);
    expect(settingsText()).not.toContain('take effect immediately');
    for (const id of ['theme-open-btn', 'notifications-toggle', 'auto-backup-toggle']) {
      expect($('#' + id)).toBeTruthy();
    }
  });

  test('the auto-backup hint says it applies to every linked folder', async () => {
    await openSettings();
    expect(settingsText()).toContain('in every linked folder');
  });

  test('the auto-backup toggle comes from getAppState', async () => {
    await openSettings({ signedIn: true, account: 'jane.doe', autoBackup: false });
    expect($('#auto-backup-toggle').checked).toBe(false);

    await openSettings({ signedIn: true, account: 'jane.doe', autoBackup: true });
    expect($('#auto-backup-toggle').checked).toBe(true);
  });

  test('changing the auto-backup toggle writes setSettings and keeps no localStorage key', async () => {
    const env = await openSettings({ signedIn: true, account: 'jane.doe', autoBackup: true });
    await click($('#auto-backup-toggle'));
    await settle();
    expect(env.bridge.setSettings.mock.calls).toEqual([[{ autoBackup: false }]]);
    expect(localStorage.getItem('settings_auto_backup')).toBeNull();

    await click($('#auto-backup-toggle'));
    await settle();
    expect(env.bridge.setSettings.mock.calls[1]).toEqual([{ autoBackup: true }]);
  });

  test('a failed settings write shows the error toast and restores the saved toggle', async () => {
    const env = await openSettings({ signedIn: true, account: 'jane.doe', autoBackup: true });
    env.bridge.setSettings.mockResolvedValue(fail('internal_error'));
    await click($('#auto-backup-toggle'));
    await settle();
    expect(env.toast.mock.calls).toContainEqual(['Could not save the setting.', 'error']);
    expect($('#auto-backup-toggle').checked).toBe(true);
    // A rejection from the bridge behaves the same.
    env.bridge.setSettings.mockRejectedValue(new Error('ipc down'));
    await click($('#auto-backup-toggle'));
    await settle();
    expect($('#auto-backup-toggle').checked).toBe(true);
  });

  test('migration with the legacy key false sets off and removes the key', async () => {
    const env = load(
      { signedIn: true, account: 'jane.doe' },
      { settings_auto_backup: 'false' },
    );
    await window.Settings.migrateAutoBackup();
    expect(env.bridge.setSettings.mock.calls)
      .toEqual([[{ autoBackup: false, autoBackupMigrated: true }]]);
    expect(localStorage.getItem('settings_auto_backup')).toBeNull();
  });

  test('migration with the legacy key true sets on and removes the key', async () => {
    const env = load(
      { signedIn: true, account: 'jane.doe' },
      { settings_auto_backup: 'true' },
    );
    await window.Settings.migrateAutoBackup();
    expect(env.bridge.setSettings.mock.calls)
      .toEqual([[{ autoBackup: true, autoBackupMigrated: true }]]);
    expect(localStorage.getItem('settings_auto_backup')).toBeNull();
  });

  test('migration without the key only sets the migrated flag', async () => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    await window.Settings.migrateAutoBackup();
    expect(env.bridge.setSettings.mock.calls).toEqual([[{ autoBackupMigrated: true }]]);
  });

  test('migration is skipped once the flag is true', async () => {
    const env = load({ signedIn: true, account: 'jane.doe', autoBackupMigrated: true });
    await window.Settings.migrateAutoBackup();
    expect(env.bridge.setSettings).not.toHaveBeenCalled();
  });

  test('a rejected migration keeps the legacy key', async () => {
    const env = load(
      { signedIn: true, account: 'jane.doe' },
      { settings_auto_backup: 'false' },
    );
    env.bridge.setSettings.mockResolvedValue(fail('internal_error'));
    await window.Settings.migrateAutoBackup();
    expect(localStorage.getItem('settings_auto_backup')).toBe('false');
  });

  test('the close button returns to home', async () => {
    await openSettings();
    await click(buttons($('#settings')).find((b) => text(b).includes('Back')));
    expectHome();
  });

  const NOTIFY_HINT = 'Tell me if automatic backup of a folder keeps failing';
  const SIGNED = { signedIn: true, account: 'jane.doe' };

  test('the notifications switch comes from getAppState, not from localStorage', async () => {
    await openSettings({ ...SIGNED, notifications: false });
    expect($('#notifications-toggle').checked).toBe(false);
    expect(settingsText()).toContain(NOTIFY_HINT);

    const env = load({ ...SIGNED, notifications: true }, { settings_notifications: 'false' });
    await check();
    window.Settings.show();
    await settle();
    expect($('#notifications-toggle').checked).toBe(true);
    expect(env.bridge.setSettings.mock.calls.filter(([arg]) => 'notifications' in arg)).toEqual([]);
  });

  test('changing the notifications switch writes setSettings and keeps no localStorage key', async () => {
    const env = await openSettings({ ...SIGNED, notifications: true });
    env.bridge.setSettings.mockClear();
    await click($('#notifications-toggle'));
    expect(env.bridge.setSettings.mock.calls).toEqual([[{ notifications: false }]]);
    await click($('#notifications-toggle'));
    expect(env.bridge.setSettings.mock.calls[1]).toEqual([{ notifications: true }]);
    expect(localStorage.getItem('settings_notifications')).toBeNull();
  });

  test('a failed notifications write shows the error toast and restores the saved switch', async () => {
    const env = await openSettings({ ...SIGNED, notifications: true });
    env.bridge.setSettings.mockResolvedValue(fail('internal_error'));
    await click($('#notifications-toggle'));
    expect(env.toast.mock.calls).toContainEqual(['Could not save the setting.', 'error']);
    expect($('#notifications-toggle').checked).toBe(true);

    // The rollback goes to the last value that was saved, not to the first one.
    env.bridge.setSettings.mockResolvedValue(ok());
    await click($('#notifications-toggle'));
    expect($('#notifications-toggle').checked).toBe(false);
    env.bridge.setSettings.mockRejectedValue(new Error('ipc down'));
    await click($('#notifications-toggle'));
    expect($('#notifications-toggle').checked).toBe(false);
  });

  const errorText = () => text($('#server-url-error'));

  test('U6: a declined change shows no error and restores the saved address', async () => {
    const env = await openSettings();
    env.bridge.setServerUrl.mockResolvedValue(fail('cancelled'));
    await save(OTHER);
    expect(env.bridge.setServerUrl.mock.calls).toEqual([[OTHER]]);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(errorText()).toBe('');
    expect(isHidden('settings')).toBe(false);
    expect(isHidden('session-status')).toBe(true);
    expect($('#server-url-input').value).toBe(SERVER);
    expect(localStorage.getItem('settings_server_url')).toBeNull();
  });

  test('U6: a pending change shows no error', async () => {
    const env = await openSettings();
    env.bridge.setServerUrl.mockResolvedValue(fail('server_change_pending'));
    const checks = env.bridge.getAppState.mock.calls.length;
    await save(OTHER);
    expect(env.bridge.setServerUrl.mock.calls).toEqual([[OTHER]]);
    expect(errorText()).toBe('');
    expect(isHidden('settings')).toBe(false);
    expect($('#server-url-input').value).toBe(OTHER);
    expect(env.bridge.getAppState.mock.calls).toHaveLength(checks);
  });

  test('U6: a value that is not a URL goes to the main process', async () => {
    const env = await openSettings();
    env.bridge.setServerUrl.mockResolvedValue(fail('invalid_server_url'));
    await save('backup.example');
    expect(env.bridge.setServerUrl.mock.calls).toEqual([['backup.example']]);
    expect(errorText()).toBe('Enter a server address that starts with https://.');
  });

  test('U6: an accepted change saves the trimmed URL and checks the session', async () => {
    const env = await openSettings();
    await save('  ' + OTHER + '  ');
    expect(window.confirm).not.toHaveBeenCalled();
    expect(env.bridge.setServerUrl.mock.calls).toEqual([[OTHER]]);
    expectSignInCard();
    expect(cardText()).toContain('Server: ' + OTHER);
    expect(localStorage.getItem('settings_server_url')).toBeNull();
  });

  test('the same URL needs no confirm, and an unchanged result keeps settings open', async () => {
    const env = await openSettings();
    await save(SERVER);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(env.bridge.setServerUrl.mock.calls).toEqual([[SERVER]]);
    expect(isHidden('settings')).toBe(false);
    expect(isHidden('session-status')).toBe(true);
  });

  test('the first server needs no confirm', async () => {
    const env = await openSettings({ serverUrl: null });
    expect($('#server-url-input').value).toBe('');
    await save(OTHER);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(env.bridge.setServerUrl.mock.calls).toEqual([[OTHER]]);
  });

  test('an empty value is refused', async () => {
    const env = await openSettings();
    expect($('#server-url-input').value).toBe(SERVER);
    await save('   ');
    expect(settingsText()).toContain('URL cannot be empty');
    expect(env.bridge.setServerUrl).not.toHaveBeenCalled();
    expect(window.confirm).not.toHaveBeenCalled();
  });

  test.each([
    ['invalid_server_url', 'Enter a server address that starts with https://.'],
    ['token_store_failed', 'Could not save the server address.'],
  ])('a %s result shows its text', async (code, message) => {
    const env = await openSettings();
    env.bridge.setServerUrl.mockResolvedValue(fail(code));
    await save('http://remote.example');
    expect(settingsText()).toContain(message);
    expect(isHidden('settings')).toBe(false);
  });

  test('applying a theme updates documentElement, storage, the swatch and the settings row', async () => {
    await openSettings();

    // The Settings row reads the applied theme from documentElement.
    expect(text($('#theme-current'))).toBe('Aurora · Nebula');

    await click($('#theme-btn'));
    expect(isHidden('theme-panel')).toBe(false);

    const harbor = $('.swatch[data-family="paper"][data-scheme="harbor"]');
    await click(harbor);
    expect(document.documentElement.getAttribute('data-theme')).toBe('paper');
    expect(document.documentElement.getAttribute('data-scheme')).toBe('harbor');
    expect(localStorage.getItem('theme')).toBe('paper-harbor');
    expect(localStorage.getItem('theme-paper')).toBe('harbor');
    expect(harbor.getAttribute('aria-pressed')).toBe('true');
    expect($('.swatch[data-family="aurora"][data-scheme="nebula"]').getAttribute('aria-pressed')).toBe('false');
    expect(text($('#theme-current'))).toBe('Paper · Harbor');

    const ember = $('.swatch[data-family="aurora"][data-scheme="ember"]');
    await click(ember);
    expect(document.documentElement.getAttribute('data-theme')).toBe('aurora');
    expect(document.documentElement.getAttribute('data-scheme')).toBe('ember');
    expect(localStorage.getItem('theme')).toBe('aurora-ember');
    expect(localStorage.getItem('theme-aurora')).toBe('ember');
    expect(ember.getAttribute('aria-pressed')).toBe('true');
    expect(harbor.getAttribute('aria-pressed')).toBe('false');
    expect(text($('#theme-current'))).toBe('Aurora · Ember');
  });

  const START_LABEL = 'Start Cloud Backup when I sign in to this computer';
  const START_HINT = 'Starts hidden; open it from its icon. Backups run by themselves only if auto-backup is on';
  const startToggle = () => $('#start-at-login-toggle');
  const supported = (startAtLogin) => ({ ...SIGNED, startAtLoginSupported: true, startAtLogin });

  test.each([
    ['unsupported', { startAtLoginSupported: false, startAtLogin: false }],
    ['not reported', {}],
  ])('the start-at-login switch is absent when it is %s', async (_label, state) => {
    await openSettings({ ...SIGNED, ...state });
    expect($('#auto-backup-toggle')).toBeTruthy();
    expect(startToggle()).toBeNull();
    expect(settingsText()).not.toContain(START_LABEL);
  });

  test('the start-at-login switch is in Backups with its words and an accessible name', async () => {
    await openSettings(supported(false));
    const toggle = startToggle();
    expect(toggle).toBeTruthy();
    expect(toggle.type).toBe('checkbox');
    const section = toggle.closest('.settings-section');
    expect(text(section.querySelector('.settings-section-title'))).toBe('Backups');
    const row = toggle.closest('.settings-row');
    expect(text(row)).toContain(START_LABEL);
    expect(text(row.querySelector('.settings-row-hint'))).toBe(START_HINT);
    const named = toggle.closest('[aria-label]');
    expect(named && row.contains(named)).toBe(true);
    expect(toggle.checked).toBe(false);
  });

  test('the start-at-login switch shows what the state says', async () => {
    await openSettings(supported(true));
    expect(startToggle().checked).toBe(true);
  });

  test('changing the start-at-login switch writes only startAtLogin', async () => {
    const env = await openSettings(supported(false));
    env.bridge.setSettings.mockClear();
    await click(startToggle());
    expect(env.bridge.setSettings.mock.calls).toEqual([[{ startAtLogin: true }]]);
    await click(startToggle());
    expect(env.bridge.setSettings.mock.calls[1]).toEqual([{ startAtLogin: false }]);
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('a failed start-at-login write shows the toast and restores the last saved value', async () => {
    const env = await openSettings(supported(false));
    env.bridge.setSettings.mockResolvedValue(fail('login_item_failed'));
    await click(startToggle());
    expect(env.toast.mock.calls).toContainEqual(['Could not save the setting.', 'error']);
    expect(startToggle().checked).toBe(false);

    env.bridge.setSettings.mockResolvedValue(ok());
    await click(startToggle());
    expect(startToggle().checked).toBe(true);
    env.bridge.setSettings.mockRejectedValue(new Error('ipc down'));
    await click(startToggle());
    expect(startToggle().checked).toBe(true);
  });

  // ---- Updates ---------------------------------------------------------

  describe('updates', () => {
    const update = (extra) => ({
      phase: 'idle', version: null, percent: null, errorCode: null,
      canInstall: true, currentVersion: '0.1.0', ...extra,
    });
    // The action button, or null when it is hidden from the user.
    const action = () => {
      const btn = $('#update-action-btn');
      if (!btn) return null;
      if (btn.hidden || btn.classList.contains('hidden') || btn.style.display === 'none') return null;
      return btn;
    };
    const status = () => text($('#update-status'));
    // Every status UPDATE_TEXT can hold; a hostile phase must fall back to one.
    const KNOWN_STATUS = [
      'Updates are not available in this build.',
      'Check for the newest version.',
      'Checking for updates…',
      'A new version is ready to download.',
      'Downloading the update…',
      'Downloading…',
      'The update is ready to install.',
      'Cloud Backup is up to date.',
      'Could not check for updates.',
    ];

    test('S1: Settings names the version and offers a check', async () => {
      const env = await openSettings();
      expect($('#about-version').textContent).toBe('Version 0.1.0');
      expect(status()).toBe('Check for the newest version.');
      expect(text(action())).toBe('Check for updates');
      expect(env.bridge.getUpdateState).toHaveBeenCalledTimes(1);
    });

    test('S2: Check calls the bridge, and a checking result disables the button', async () => {
      const env = await openSettings();
      env.bridge.checkForUpdates.mockResolvedValue(ok(update({ phase: 'checking' })));
      await click(action());
      expect(env.bridge.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(status()).toBe('Checking for updates…');
      expect($('#update-action-btn').disabled).toBe(true);
    });

    test('S3: an available update offers Download and calls it', async () => {
      const env = await openSettings();
      env.bridge.checkForUpdates.mockResolvedValue(ok(update({ phase: 'available', version: '9.9.9' })));
      await click(action());
      expect(text(action())).toBe('Download');
      expect(status()).toContain('9.9.9');
      env.bridge.downloadUpdate.mockResolvedValue(ok(update({ phase: 'downloading', percent: 0 })));
      await click(action());
      expect(env.bridge.downloadUpdate).toHaveBeenCalledTimes(1);
    });

    test('S4: on macOS (canInstall false) the release page replaces Download', async () => {
      const env = await openSettings();
      env.bridge.checkForUpdates.mockResolvedValue(
        ok(update({ phase: 'available', version: '9.9.9', canInstall: false })),
      );
      await click(action());
      expect(text(action())).toBe('Open download page');
      await click(action());
      expect(env.bridge.openReleasePage).toHaveBeenCalledTimes(1);
      expect(env.bridge.downloadUpdate).not.toHaveBeenCalled();
    });

    test('S5: progress from the event shows Downloading… 42%', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'downloading', version: '9.9.9', percent: 42 }));
      expect(status()).toBe('Downloading…');
      expect($('#update-percent').hidden).toBe(false);
      expect($('#update-percent').textContent).toBe('42%');
      expect($('#update-progress').hidden).toBe(false);
      expect($('#update-progress').value).toBe(42);
      expect($('#update-action-btn').disabled).toBe(true);
    });

    test('S6: a downloaded update installs', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'downloaded', version: '9.9.9', percent: 100 }));
      expect(text(action())).toBe('Install and restart');
      await click(action());
      expect(env.bridge.installUpdate).toHaveBeenCalledTimes(1);
    });

    test('S7: an error offers Try again, with the connection note for a network code', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'error', errorCode: 'network' }));
      expect(text(action())).toBe('Try again');
      expect(status()).toContain('Could not check for updates.');
      expect(status()).toContain('Check your connection.');
      await click(action());
      expect(env.bridge.checkForUpdates).toHaveBeenCalledTimes(1);

      env.pushUpdate(update({ phase: 'error', errorCode: 'signature' }));
      expect(status()).toContain('Could not check for updates.');
      expect(status()).not.toContain('Check your connection.');
    });

    test.each([
      ['signed_out', 'Your server did not accept your sign-in. Sign out, then sign in again.'],
      ['no_release', 'Your server has no release yet.'],
    ])('an error with %s reads as its own text, with Try again', async (errorCode, words) => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'error', errorCode }));
      expect(status()).toBe(words);
      expect(text(action())).toBe('Try again');
    });

    test('a downloaded update that cannot install offers the download page', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'downloaded', version: '9.9.9', canInstall: false }));
      expect(text(action())).toBe('Open download page');
    });

    test('S8: unsupported says so with no button', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'unsupported', canInstall: false, currentVersion: '' }));
      expect(status()).toBe('Updates are not available in this build.');
      expect(action()).toBeNull();
    });

    test('S9: a hostile pushed state renders the fallback, with no injected element and no 9999', async () => {
      const env = await openSettings();
      env.pushUpdate({
        phase: 'evil', version: XSS, percent: 9999, errorCode: XSS,
        canInstall: true, currentVersion: XSS,
      });
      expect($('#settings').querySelectorAll('img')).toHaveLength(0);
      expect($('#about-version-number').querySelector('*')).toBeNull();
      expect($('#update-status').querySelector('*')).toBeNull();
      expect(text($('#settings'))).not.toContain('9999');
      // The unknown phase falls back to one of the fixed texts, never its own.
      expect(KNOWN_STATUS.some((known) => status().includes(known))).toBe(true);
      expect(status()).not.toContain('evil');
    });

    test('S10: closing Settings unsubscribes', async () => {
      const env = await openSettings();
      expect(env.bridge.onUpdateState).toHaveBeenCalledTimes(1);
      expect(env.updateUnsubscribes).toHaveLength(1);
      await click($('#settings-close-btn'));
      expect(env.updateUnsubscribes[0]).toHaveBeenCalledTimes(1);
    });

    test('S11: a rejected request toasts and re-enables', async () => {
      const env = await openSettings();
      const gate = deferred();
      env.bridge.checkForUpdates.mockReturnValue(gate.promise);
      action().click();
      await settle();
      expect($('#update-action-btn').disabled).toBe(true);
      gate.reject(new Error('ipc down'));
      await settle();
      expect(toasts(env)).toContain('Could not reach the updater.');
      expect($('#update-action-btn').disabled).toBe(false);
    });

    // ---- LOGIC-3: the pushed state is cleaned before it is shown ----------

    test('LOGIC-3: the download percent is clamped to 0–100', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'downloading', percent: 9999 }));
      expect($('#update-percent').textContent).toBe('100%');
      env.pushUpdate(update({ phase: 'downloading', percent: -5 }));
      expect($('#update-percent').textContent).toBe('0%');
      env.pushUpdate(update({ phase: 'downloading', percent: 'x' }));
      expect($('#update-percent').textContent).toBe('0%');
    });

    test('LOGIC-3: a version that is not a plain version is dropped', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'available', version: XSS, currentVersion: XSS }));
      expect(status()).toBe('A new version is ready to download.');
      expect($('#update-notes-btn').hidden).toBe(true);
      expect($('#settings').querySelectorAll('img')).toHaveLength(0);
    });

    test('LOGIC-3: an unknown phase falls back to the error text', async () => {
      const env = await openSettings();
      env.pushUpdate({ phase: 'constructor' });
      expect(text(action())).toBe('Try again');
      expect(status()).toContain('Could not check for updates.');
    });

    test('LOGIC-3: canInstall must be exactly true to offer Download', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'available', version: '9.9.9', canInstall: 'yes' }));
      expect(text(action())).toBe('Open download page');
    });

    test('LOGIC-3: not-available offers another check', async () => {
      const env = await openSettings();
      env.pushUpdate(update({ phase: 'not-available' }));
      expect(text(action())).toBe('Check for updates');
    });

    // ---- LOGIC-1: a late reply never replaces a newer pushed state --------

    test('LOGIC-1: a pushed state is not replaced by an older getUpdateState reply', async () => {
      const env = load({ signedIn: true, account: 'jane.doe' });
      const gate = deferred();
      env.bridge.getUpdateState.mockReturnValue(gate.promise);
      window.Settings.show();
      await settle();

      // The push is newer than the reply that is still in flight.
      env.pushUpdate(update({ phase: 'available', version: '9.9.9' }));
      expect(text(action())).toBe('Download');

      gate.resolve(ok(update({ phase: 'idle' })));
      await settle();
      expect(status()).toContain('9.9.9');
      expect(text(action())).toBe('Download');
    });

    test('LOGIC-1: a rejected getUpdateState does not throw and offers a retry', async () => {
      const env = load({ signedIn: true, account: 'jane.doe' });
      env.bridge.getUpdateState.mockRejectedValue(new Error('ipc down'));
      window.Settings.show();
      await settle();

      expect(isHidden('settings')).toBe(false);
      expect(status()).toContain('Could not check for updates.');
      expect(text(action())).toBe('Try again');
      await click(action());
      expect(env.bridge.checkForUpdates).toHaveBeenCalledTimes(1);
    });
  });

});

// icons.js can be missing at boot. The theme picker draws no icons, so it must
// still work, and the boot must still assign window.Auth.
describe('theme without the icon module', () => {
  const applied = () => [
    document.documentElement.getAttribute('data-theme'),
    document.documentElement.getAttribute('data-scheme'),
  ];

  test.each([
    ['paper-violet', 'paper', 'violet'],
    ['aurora-ember', 'aurora', 'ember'],
  ])('a saved %s theme starts applied with no svg.icon', (saved, family, scheme) => {
    load({}, { theme: saved }, { icons: false });
    expect(window.Icons).toBeUndefined();
    expect(applied()).toEqual([family, scheme]);
    expect($('#theme-btn').querySelector('svg.icon')).toBeNull();
  });

  test('the boot still defines window.Auth when window.Icons is absent', () => {
    load({}, {}, { icons: false });
    expect(window.Icons).toBeUndefined();
    expect(window.Auth).toBeDefined();
    expect(typeof window.Auth.checkSession).toBe('function');
  });

  test('the picker applies a swatch with no icons and settings shows it', async () => {
    load({ signedIn: true, account: 'jane.doe' }, { theme: 'aurora-nebula' }, { icons: false });
    expect(applied()).toEqual(['aurora', 'nebula']);

    window.Settings.show();
    await settle();
    await click($('#theme-btn'));
    expect(isHidden('theme-panel')).toBe(false);

    await click($('.swatch[data-family="paper"][data-scheme="violet"]'));
    expect(applied()).toEqual(['paper', 'violet']);
    expect(localStorage.getItem('theme')).toBe('paper-violet');
    expect(text($('#theme-current'))).toBe('Paper · Violet');
    expect($('#theme-btn').querySelector('svg.icon')).toBeNull();
  });

  // The header button controls the popover (auth.js), not the file-row slice.
  test('the header Theme button opens the picker with no icons', async () => {
    load({}, {}, { icons: false });
    expect(isHidden('theme-panel')).toBe(true);

    await click($('#theme-btn'));
    expect(isHidden('theme-panel')).toBe(false);
    expect($('#theme-btn').getAttribute('aria-expanded')).toBe('true');
  });

  test('the header Theme button closes the open picker with no icons', async () => {
    load({}, {}, { icons: false });
    await click($('#theme-btn'));
    expect(isHidden('theme-panel')).toBe(false);

    await click($('#theme-btn'));
    expect(isHidden('theme-panel')).toBe(true);
    expect($('#theme-btn').getAttribute('aria-expanded')).toBe('false');
  });
});

describe('U7: the page files', () => {
  /** Values that need a runtime expression (a variable, a `+`, or `${`). */
  function innerHtmlIssues(source) {
    const issues = [];
    const starts = /(?:innerHTML\s*=\s*|insertAdjacentHTML\s*\(\s*[^,]+,\s*)/g;
    let match;
    while ((match = starts.exec(source))) {
      const rest = source.slice(starts.lastIndex);
      const trimmed = rest.replace(/^\s+/, '');
      const offset = rest.length - trimmed.length;
      const quote = trimmed[0];
      if (quote !== '`' && quote !== "'" && quote !== '"') {
        issues.push(trimmed.split(/[;\n]/)[0]);
        continue;
      }
      let i = 1;
      for (; i < trimmed.length; i++) {
        if (trimmed[i] === '\\') { i++; continue; }
        if (trimmed[i] === quote) break;
      }
      const literal = trimmed.slice(0, i + 1);
      const after = trimmed.slice(i + 1);
      if (literal.includes('${') || /^\s*\+/.test(after)) issues.push(literal.slice(0, 60));
      starts.lastIndex = starts.lastIndex + offset + i + 1;
    }
    return issues;
  }

  test('the content security policy has exactly these directives', () => {
    const metas = [...HTML.matchAll(/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/g)];
    expect(metas).toHaveLength(1);
    const directives = metas[0][1].split(';').map((d) => d.trim()).filter(Boolean);
    expect(directives.sort()).toEqual([
      "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob: data:",
      'media-src cbmedia:',
      'object-src blob:', 'frame-src blob:', "connect-src 'none'", "font-src 'none'", "worker-src 'none'",
      "base-uri 'none'", "form-action 'none'",
    ].sort());
    expect(HTML.match(/<!--/g)).toHaveLength(1);
    expect(HTML).not.toMatch(/localhost|127\.0\.0\.1/);
  });

  test('the page loads exactly the sixteen listed scripts, in order', () => {
    const tags = [...HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(tags.map((t) => (/src="([^"]*)"/.exec(t[1]) || [])[1])).toEqual(SCRIPTS);
    expect(tags.map((t) => t[2].trim()).join('')).toBe('');
  });

  test('the history button is visible, the avatar uses data-subject and all containers stay', () => {
    document.body.innerHTML = BODY;
    expect(isHidden('history-nav-btn')).toBe(false);
    expect($('#header-avatar').hasAttribute('data-subject')).toBe(true);
    expect($('#header-avatar').hasAttribute('data-email')).toBe(false);
    for (const id of ['session-status', ...PANELS]) expect($('#' + id)).toBeTruthy();
  });

  test('no loaded script makes a request and no view calls the network itself', () => {
    expect(allSources()).not.toMatch(/fetch\(|XMLHttpRequest|localhost:8080/);
  });

  test('PLAN-2/13: every innerHTML value is empty or a single literal without data', () => {
    const issues = ['dashboard.js', 'files.js', 'history.js', 'diff.js', 'phone-import.js']
      .flatMap((name) => innerHtmlIssues(sourceOf(name)).map((rhs) => name + ': ' + rhs));
    expect(issues).toEqual([]);
  });

  test('every electronAPI name used by the renderer exists in preload.js', () => {
    const preload = fs.readFileSync(path.join(RENDERER, '../preload.js'), 'utf8');
    const exposed = new Set([...preload.matchAll(/^\s*([A-Za-z_$][\w$]*):\s*(?:invoke|on)\(/gm)]
      .map((m) => m[1]));
    const used = new Set();
    for (const m of allSources().matchAll(/electronAPI\.([A-Za-z_$][\w$]*)/g)) used.add(m[1]);
    expect([...used].filter((name) => !exposed.has(name))).toEqual([]);
  });

  test('no removed bridge name is called by the renderer', () => {
    const sources = allSources();
    for (const name of ['uploadFile', 'saveFile', 'checksumFile', 'getAllFilePaths', 'deleteFile']) {
      expect(sources).not.toMatch(new RegExp('electronAPI\\.' + name + '\\b'));
    }
  });

  test('S8-STYLE-2: the folder picker reads only the bridge envelope', () => {
    expect(sourceOf('dashboard.js')).not.toMatch(/typeof picked === 'string'/);
  });});

describe('dashboard on the engine', () => {
  test('D1: linked and unlinked cards show the path, the link text and actions', async () => {
    await signedInHome(
      [folder(1, 'Docs'), folder(2, 'Photos')],
      { 1: '/home/u/Docs' },
    );
    const linked = folderCard('Docs');
    const unlinked = folderCard('Photos');
    expect(text(linked)).toContain('/home/u/Docs');
    expect(text(unlinked)).toContain('Not linked on this PC');
    expect(btnIn(unlinked, 'Link folder…')).toBeTruthy();
    expect(btnIn(unlinked, 'Remove')).toBeTruthy();
    expect(btnIn(unlinked, 'Backup')).toBeFalsy();
    expect(btnIn(unlinked, 'Open')).toBeFalsy();
  });

  test('F8: the dashboard copy button puts the server page link on the clipboard', async () => {
    const env = await signedInHome([], undefined);
    await settle();
    const writeText = jest.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText }, configurable: true,
    });
    try {
      const copyBtn = button($('#folder-list'), 'Copy server page link');
      expect(copyBtn).toBeTruthy();
      expect(copyBtn.disabled).toBe(false);
      await click(copyBtn);
      expect(writeText).toHaveBeenCalledWith(SERVER + '/backup/');
      expect(toasts(env)).toEqual(['Server page link copied.']);
    } finally {
      delete navigator.clipboard;
    }
  });

  test('F8: a rejected copy keeps the failure toast', async () => {
    const env = await signedInHome([], undefined);
    await settle();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: jest.fn(async () => { throw new Error('denied'); }) },
      configurable: true,
    });
    try {
      await click(button($('#folder-list'), 'Copy server page link'));
      expect(toasts(env)).toEqual(['Could not copy the server page link.']);
    } finally {
      delete navigator.clipboard;
    }
  });

  test('F8: no server URL leaves the dashboard copy button disabled', async () => {
    const env = await signedInHome([], undefined);
    env.app.serverUrl = null;
    await window.Dashboard.show();
    await settle();
    const copyBtn = button($('#folder-list'), 'Copy server page link');
    expect(copyBtn).toBeTruthy();
    expect(copyBtn.disabled).toBe(true);
  });

  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  // A done or error record reloads the list 500 ms later. Wait for it, so that it cannot
  // redraw the page of the next test.
  const reloadDone = () => new Promise((resolve) => setTimeout(resolve, 550));

  test('D2: missing items keep the status word and show the attention control', async () => {
    await signedInHome(
      [folder(1, 'Docs', {
        missing_count: 2, last_backup_at: Date.now() - 60000, last_checked_at: Date.now() - 60000,
      })],
      { 1: '/home/u/Docs' },
    );
    const cardEl = folderCard('Docs');
    const control = cardEl.querySelector('.folder-attention');
    expect(control).toBeTruthy();
    expect(text(control)).toBe('2 items not on this computer');
    expect(control.title).toContain('still on the server');
    expectStatus('Docs', 'Up to date', 'ok');
    expect(text($('#dashboard-overall'))).toBe('All folders up to date');

    await click(control);
    expect(isHidden('file-browser')).toBe(false);
  });

  test('D2b: one missing item uses the singular wording', async () => {
    await signedInHome([folder(1, 'Docs', { missing_count: 1 })], { 1: '/home/u/Docs' });
    expect(text(folderCard('Docs').querySelector('.folder-attention'))).toBe('1 item not on this computer');
  });

  test('D2c: nothing missing shows no attention control', async () => {
    await signedInHome([folder(1, 'Docs', { missing_count: 0 })], { 1: '/home/u/Docs' });
    expect(folderCard('Docs').querySelector('.folder-attention')).toBeNull();
  });

  const fourFolders = () => [
    folder(1, 'Checked', {
      last_checked_at: Date.now() - HOUR, last_backup_at: Date.now() - 40 * DAY,
    }),
    folder(2, 'Uploaded', { last_checked_at: null, last_backup_at: Date.now() - 2 * HOUR }),
    folder(3, 'Aged', { last_checked_at: null, last_backup_at: Date.now() - 10 * DAY }),
    folder(4, 'Never', { last_checked_at: null }),
  ];
  const fourLinks = { 1: '/u/Checked', 2: '/u/Uploaded', 3: '/u/Aged', 4: '/u/Never' };

  test('D12: each card says its state in words beside the name, with no dot or bar', async () => {
    await signedInHome(fourFolders(), fourLinks);
    expectStatus('Checked', 'Up to date', 'ok');
    expectStatus('Uploaded', 'Last upload 2 hours ago', 'info');
    expectStatus('Aged', 'Last upload 10 days ago', 'warn');
    expectStatus('Never', 'Nothing backed up yet', 'warn');
    expect($('#dashboard .folder-health-dot')).toBeNull();
    expect($('#dashboard .folder-freshness-bar')).toBeNull();
    expect(text($('#dashboard-overall'))).toBe('2 folders need attention');
  });

  test('D12a: the stats say Last checked or Last upload only when the status does not', async () => {
    await signedInHome([
      ...fourFolders(),
      folder(5, 'Stale', { last_checked_at: Date.now() - 9 * DAY, last_backup_at: Date.now() - 2 * DAY }),
    ], { ...fourLinks, 5: '/u/Stale' });
    const stats = (id) => text($('#folder-stats-' + id));
    expectStatus('Checked', 'Up to date', 'ok');
    expect(stats(1)).toContain('Last checked 1h ago');
    expect(stats(1)).not.toContain('Last upload');
    // The status already says the last upload.
    for (const id of [2, 3]) {
      expect(stats(id)).not.toMatch(/Last upload|checked|ago/i);
      expect($('#folder-stats-' + id + ' .folder-last')).toBeNull();
    }
    expect(stats(4)).not.toMatch(/checked|ago/i);
    // The status says the upload, so the stats still add the older check.
    expectStatus('Stale', 'Last upload 2 days ago', 'info');
    expect(stats(5)).toContain('Last checked 9d ago');
    expect(text($('#dashboard'))).not.toContain('Last successful backup');
  });

  test('D12a2: a failed folder keeps its last upload, and a done run drops the repeat', async () => {
    const env = await signedInHome(
      [folder(1, 'Docs', { last_backup_at: Date.now() - 2 * HOUR })], { 1: '/home/u/Docs' },
    );
    const last = () => $('#folder-stats-1').querySelectorAll('.folder-last');
    expect(last()).toHaveLength(0);
    for (let i = 0; i < 2; i++) {
      env.schedulerState({ folderId: 1, state: 'error' });
      expect(last()).toHaveLength(1);
      expect(text(last()[0])).toContain('Last upload 2h ago');
    }
    env.schedulerState({ folderId: 1, state: 'idle' });
    expect(last()).toHaveLength(0);
    await reloadDone();
  });

  test('D12a3: a Checked status is not repeated in the stats', async () => {
    await signedInHome(
      [folder(1, 'Docs', { last_checked_at: Date.now() - HOUR })], {},
    );
    expectStatus('Docs', 'Checked 1 hour ago', 'info');
    expect(text($('#folder-stats-1'))).not.toMatch(/checked/i);
    expect($('#folder-stats-1 .folder-last')).toBeNull();
    expect(text($('#dashboard-overall'))).toBe('No folder needs attention');
  });

  test('D12a4: an Out of date card keeps its check time as Last checked, never a bare Checked', async () => {
    const env = await signedInHome([
      folder(1, 'Docs', { last_checked_at: Date.now() - HOUR }),
      folder(2, 'UploadOnly', { last_backup_at: Date.now() - 2 * HOUR }),
    ], { 1: '/home/u/Docs', 2: '/home/u/UploadOnly' });
    env.folderChanges({ folderId: 1, at: Date.now(), ok: true, changed: 1 });
    env.folderChanges({ folderId: 2, at: Date.now(), ok: true, changed: 1 });
    expectStatus('Docs', 'Out of date · 1 file waiting to back up', 'warn');
    const docsStats = text($('#folder-stats-1'));
    expect(docsStats).toContain('Last checked 1h ago');
    expect(docsStats).not.toContain('Checked ');
    expectStatus('UploadOnly', 'Out of date · 1 file waiting to back up', 'warn');
    expect(text($('#folder-stats-2'))).toContain('Last upload 2h ago');
  });

  test('D12b: without FolderStateText the cards render with no status words and nothing throws', async () => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    env.routes['GET /backup/api/folders'] = () => http(200, {
      folders: [folder(1, 'Docs', { last_backup_at: Date.now() - 60000 })],
    });
    env.bridge.getFolderLinks.mockResolvedValue(ok({ links: { 1: '/home/u/Docs' } }));
    delete window.FolderStateText;
    await check();

    const cardEl = folderCard('Docs');
    expect(text(cardEl)).toContain('Last upload');
    const span = cardEl.querySelector('.folder-status');
    expect(span ? text(span) : '').toBe('');
    expect(() => env.schedulerState({ folderId: 1, state: 'paused' })).not.toThrow();
    await settle();
  });

  test('D12c: with auto-backup off no folder says Up to date, and the overall line says why', async () => {
    await signedInHome(
      [folder(1, 'Docs', { last_checked_at: Date.now() - HOUR })], { 1: '/home/u/Docs' },
      { autoBackup: false },
    );
    expectStatus('Docs', 'Checked 1 hour ago', 'info');
    expect(text($('#dashboard-overall'))).toBe('Automatic backup is off');
    expect(text($('#dashboard'))).not.toMatch(/up to date/i);
  });

  test('D12e: a folder that is not linked here never says Up to date', async () => {
    await signedInHome([
      folder(1, 'Docs', { last_checked_at: Date.now() - HOUR }),
      folder(2, 'Elsewhere', { last_checked_at: Date.now() - HOUR }),
    ], { 1: '/home/u/Docs' });
    expectStatus('Docs', 'Up to date', 'ok');
    expectStatus('Elsewhere', 'Checked 1 hour ago', 'info');
    expect(text($('#dashboard-overall'))).toBe('No folder needs attention');
  });

  test.each([
    ['an error answer', (env) => { env.routes['GET /backup/api/folders'] = () => http(500, { error: 'x' }); }],
    ['unreadable links', (env) => { env.bridge.getFolderLinks.mockResolvedValue(fail('internal_error')); }],
  ])('D12f: %s hides the overall line and forgets the old folders', async (_label, breakList) => {
    const env = await signedInHome(
      [folder(1, 'Docs', { last_checked_at: Date.now() - HOUR })], { 1: '/home/u/Docs' },
    );
    expect(text($('#dashboard-overall'))).toBe('All folders up to date');
    const line = $('#dashboard-overall');
    breakList(env);
    // A finished run reloads the list in place, on the dashboard that already has a line.
    env.schedulerState({ folderId: 1, state: 'done' });
    await reloadDone();
    await settle();
    expect(text($('#folder-list'))).toContain('Could not load folders');
    expect(line.classList.contains('hidden')).toBe(true);
    expect(text(line)).toBe('');
    // A later record must not bring the old words back.
    env.schedulerState({ folderId: 1, state: 'done' });
    expect(line.classList.contains('hidden')).toBe(true);
    expect(text(line)).toBe('');
    await reloadDone();
  });

  test('D12d: a recent upload with no clean check is never shown as up to date', async () => {
    await signedInHome(
      [folder(1, 'Docs', { last_checked_at: null, last_backup_at: Date.now() - 60000 })],
      { 1: '/home/u/Docs' },
    );
    expectStatus('Docs', 'Last upload 1 minute ago', 'info');
    expect(text($('#dashboard-overall'))).toBe('No folder needs attention');
    expect(text($('#dashboard'))).not.toMatch(/up to date|Checked/i);
  });

  test('D3b2: a manual backup with file errors says Backup failed', async () => {
    const env = await signedInHome(
      [folder(1, 'Docs', { last_checked_at: Date.now() - HOUR })], { 1: '/home/u/Docs' },
    );
    expectStatus('Docs', 'Up to date', 'ok');
    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({
      errors: [{ path: 'a.txt', code: 'upload_507' }],
    })));
    await click(btnIn(folderCard('Docs'), 'Backup'));
    await settle();
    expectStatus('Docs', 'Backup failed', 'bad');
    expect(text($('#dashboard-overall'))).toBe('1 folder needs attention');

    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary()));
    await click(btnIn(folderCard('Docs'), 'Backup'));
    await settle();
    expectStatus('Docs', 'Up to date', 'ok');
    expect(text($('#dashboard-overall'))).toBe('All folders up to date');
  });

  test('D3: Backup calls backupFolder(id) and toasts the engine summary', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({ uploaded: 2 })));
    await click(btnIn(folderCard('Docs'), 'Backup'));
    expect(env.bridge.backupFolder).toHaveBeenCalledWith(1);
    const toast = env.toast.mock.calls.find((c) => c[0] === 'Backup: 2 uploaded');
    expect(toast).toBeTruthy();
    expect(toast[1]).toBe('success');
  });

  test('D3b: two concurrent folder runs keep their own buttons\' progress', async () => {
    const env = await signedInHome(
      [folder(1, 'Alpha'), folder(2, 'Beta')],
      { 1: '/home/u/Alpha', 2: '/home/u/Beta' },
    );
    let resolveAlpha;
    let resolveBeta;
    env.bridge.backupFolder.mockImplementation((id) => new Promise((resolve) => {
      if (id === 1) resolveAlpha = resolve;
      else resolveBeta = resolve;
    }));
    const alphaBtn = btnIn(folderCard('Alpha'), 'Backup');
    const betaBtn = btnIn(folderCard('Beta'), 'Backup');
    alphaBtn.click();
    betaBtn.click();
    await settle();

    emitProgress(env, { folderId: 1, phase: 'scanning' });
    expect(text(alphaBtn)).toContain('Scanning…');
    expect(text(betaBtn)).not.toContain('Scanning…');

    emitProgress(env, { folderId: 2, phase: 'uploading', done: 1, total: 2 });
    expect(text(alphaBtn)).toContain('Scanning…');
    expect(text(betaBtn)).toContain('1 / 2');

    resolveAlpha(ok(doneSummary()));
    resolveBeta(ok(doneSummary()));
    await settle();
  });

  test('D4: folder_deleted toasts and unlinks only when the link is unchanged', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.bridge.getFolderLinks.mockResolvedValue(ok({ links: { 1: '/home/u/Docs' } }));
    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({ state: 'folder_deleted' })));
    await click(btnIn(folderCard('Docs'), 'Backup'));
    const toast = env.toast.mock.calls.find(
      (c) => c[0] === 'This folder was deleted forever on the server.',
    );
    expect(toast).toBeTruthy();
    expect(toast[1]).toBe('error');
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);

    const changed = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    changed.bridge.getFolderLinks.mockResolvedValue(ok({ links: { 1: '/somewhere/else' } }));
    changed.bridge.backupFolder.mockResolvedValue(ok(doneSummary({ state: 'folder_deleted' })));
    await click(btnIn(folderCard('Docs'), 'Backup'));
    expect(changed.bridge.unlinkFolder).not.toHaveBeenCalled();
  });

  test('D5: folder_in_bin replaces the card body and never unlinks automatically', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({ state: 'folder_in_bin' })));
    await click(btnIn(folderCard('Docs'), 'Backup'));
    const message = 'This folder is in the server bin. Restore it on the web page, '
      + 'or stop backing it up here.';
    expect(text(folderCard('Docs'))).toContain(message);
    expect(env.bridge.unlinkFolder).not.toHaveBeenCalled();
    const stop = btnIn(folderCard('Docs'), 'Stop backing up here');
    expect(stop).toBeTruthy();
    await click(btnIn(folderCard('Docs'), 'Stop backing up here'));
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);
  });

  test('D6: add folder links the picked basename, and a failed add links nothing', async () => {
    const env = await signedInHome([], {});
    env.bridge.selectDirectory.mockResolvedValue(ok({ path: '/home/u/Photos' }));
    env.routes['POST /backup/api/folders'] = () => http(200, { id: 9, name: 'Photos' });
    await click(btnIn($('#dashboard'), 'Add Folder'));
    expect(env.bridge.apiRequest.mock.calls.some(
      ([r]) => r.method === 'POST' && r.path === '/backup/api/folders' && r.body.name === 'Photos',
    )).toBe(true);
    expect(env.bridge.linkFolder).toHaveBeenCalledWith(9, '/home/u/Photos');

    const failed = await signedInHome([], {});
    failed.bridge.selectDirectory.mockResolvedValue(ok({ path: '/home/u/Photos' }));
    failed.routes['POST /backup/api/folders'] = () => http(500, { error: 'x' });
    await click(btnIn($('#dashboard'), 'Add Folder'));
    expect(toasts(failed)).toContain('Could not add folder');
    expect(failed.bridge.linkFolder).not.toHaveBeenCalled();
  });

  test('D7: remove modal unlinks, and the typed name gates the server delete', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    await click(btnIn(folderCard('Docs'), 'Remove'));
    let modal = document.querySelector('.modal-overlay');
    await click(btnIn(modal, 'Stop backing up on this PC'));
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);
    expect(deletes(env)).toEqual([]);

    await click(btnIn(folderCard('Docs'), 'Remove'));
    modal = document.querySelector('.modal-overlay');
    await click(btnIn(modal, 'Delete from server…'));
    modal = document.querySelector('.modal-overlay');
    const input = modal.querySelector('input');
    expect(input).toBeTruthy();
    input.value = 'Wrong';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    await click(btnIn(modal, 'Delete from server'));
    expect(deletes(env)).toEqual([]);

    input.value = 'Docs';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    env.routes['DELETE /backup/api/folders/1'] = () => http(204);
    await click(btnIn(modal, 'Delete from server'));
    expect(deletes(env)[0]).toMatchObject({
      method: 'DELETE', path: '/backup/api/folders/1', body: { confirm_name: 'Docs' },
    });
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);
    expect(toasts(env)).toContain('Folder moved to the server bin.');
  });

  test('D8: the summary strip sums total_bytes and file_count and shows the overall line', async () => {
    await signedInHome([
      folder(1, 'Alpha', {
        total_bytes: 1000, file_count: 2, last_backup_at: Date.now() - 2 * 60 * 60 * 1000,
      }),
      folder(2, 'Beta', {
        total_bytes: 2048, file_count: 3, last_backup_at: Date.now() - 60 * 1000,
      }),
    ], {});
    const summary = text($('#dashboard-summary'));
    expect(summary).toContain('3.0 KB');
    expect(summary).toContain('5');
    expect(summary).not.toContain('Last backup');
    expect($('#summary-last-backup-val')).toBeNull();
    expect(text($('#dashboard-overall'))).toBe('No folder needs attention');
  });

  test('D9: a folder name with markup is text and creates no element', async () => {
    await signedInHome([folder(1, XSS)], {});
    expect(text($('#dashboard'))).toContain(XSS);
    expect($('#dashboard').querySelectorAll('img')).toHaveLength(0);
  });

  test('D10: the rebuilt inline rename keeps the card buttons working', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    const filesShow = jest.fn();
    window.Files = {
      show: filesShow,
      hide: jest.fn(),
      getCurrent: () => ({ folderId: 1, folderPath: '/home/u/Docs' }),
      engineSummaryToast: () => null,
    };
    env.routes['PATCH /backup/api/folders/1'] = () => http(200, {});
    const cardEl = folderCard('Docs');

    await click(btnIn(cardEl, 'Rename'));
    expect(cardEl.querySelector('.folder-rename-input')).toBeTruthy();
    await click(btnIn(cardEl, 'Cancel'));
    for (const label of ['Backup', 'Open', 'Rename', 'Remove']) {
      expect(btnIn(cardEl, label)).toBeTruthy();
    }

    await click(btnIn(cardEl, 'Remove'));
    const modal = document.querySelector('.modal-overlay');
    await click(btnIn(modal, 'Cancel'));
    expect(document.querySelector('.modal-overlay')).toBeNull();

    await click(btnIn(cardEl, 'Rename'));
    const input = cardEl.querySelector('.folder-rename-input');
    input.value = 'NewDocs';
    await click(btnIn(cardEl, 'Save'));
    expect(text(cardEl)).toContain('NewDocs');
    expect(btnIn(cardEl, 'Backup')).toBeTruthy();

    // LOGIC-2: the save must really reach the server, not only the DOM.
    const patches = env.bridge.apiRequest.mock.calls
      .map(([r]) => r)
      .filter((r) => r.method === 'PATCH' && r.path === '/backup/api/folders/1');
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ name: 'NewDocs' });

    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({ uploaded: 1 })));
    await click(btnIn(cardEl, 'Backup'));
    expect(env.bridge.backupFolder).toHaveBeenCalledWith(1);

    await click(btnIn(cardEl, 'Open'));
    expect(filesShow).toHaveBeenCalledWith(1, '/home/u/Docs', 'NewDocs', undefined);

    // LOGIC-2: Remove after the rename must use the NEW name everywhere.
    await click(btnIn(cardEl, 'Remove'));
    const renameModal = document.querySelector('.modal-overlay');
    expect(text(renameModal.querySelector('.modal-title'))).toBe('Remove "NewDocs"?');
    // Red marks the server-delete path; stopping the local link is neutral.
    expect(btnIn(renameModal, 'Delete from server…').classList.contains('modal-action-danger')).toBe(true);
    expect(btnIn(renameModal, 'Stop backing up on this PC').classList.contains('modal-action-danger')).toBe(false);
    await click(btnIn(renameModal, 'Delete from server…'));
    const confirmModal = document.querySelector('.modal-overlay');
    const confirmInput = confirmModal.querySelector('input');
    expect(confirmInput).toBeTruthy();
    confirmInput.value = 'NewDocs';
    confirmInput.dispatchEvent(new Event('input', { bubbles: true }));
    confirmInput.dispatchEvent(new Event('change', { bubbles: true }));
    confirmInput.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    env.routes['DELETE /backup/api/folders/1'] = () => http(204);
    await click(btnIn(confirmModal, 'Delete from server'));
    expect(deletes(env)).toContainEqual({
      method: 'DELETE', path: '/backup/api/folders/1', body: { confirm_name: 'NewDocs' },
    });
    expect(env.bridge.unlinkFolder).toHaveBeenCalledWith(1);
  });

  test('D11: the Last upload time is relative first and toggles to the one absolute format', async () => {
    const last = Date.now() - 2 * 60 * 60 * 1000; // 2h ago, stable across the test
    const env = await signedInHome([folder(1, 'Docs', { last_backup_at: last })], { 1: '/home/u/Docs' });
    // The stats show the time only when the status says something else.
    env.schedulerState({ folderId: 1, state: 'error' });
    const btn = folderCard('Docs').querySelector('.rel-time-btn');
    expect(btn).toBeTruthy();
    expect(text(btn)).toBe('2h ago');
    await click(btn);
    expect(text(btn)).toBe(dateFormat.formatDateTime(last));
    await click(btn);
    expect(text(btn)).toBe('2h ago');
    // A repaint of the card keeps the absolute date that the user chose.
    await click(btn);
    env.schedulerState({ folderId: 1, state: 'error' });
    expect(text(folderCard('Docs').querySelector('.folder-last'))).toContain(dateFormat.formatDateTime(last));
    await reloadDone();
  });

  test('D11a: the Checked time toggles in the same way', async () => {
    const checked = Date.now() - 3 * 60 * 60 * 1000;
    await signedInHome([folder(1, 'Docs', {
      last_checked_at: checked, last_backup_at: Date.now() - 90 * 24 * 60 * 60 * 1000,
    })], { 1: '/home/u/Docs' });
    const btn = folderCard('Docs').querySelector('.rel-time-btn');
    expect(text(btn)).toBe('3h ago');
    await click(btn);
    expect(text(btn)).toBe(dateFormat.formatDateTime(checked));
  });

  test('D11b: a card time older than 30 days is a plain span, not a toggle', async () => {
    const last = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const env = await signedInHome([folder(1, 'Docs', { last_backup_at: last })], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'error' });
    const cardEl = folderCard('Docs');
    expect(cardEl.querySelector('.rel-time-btn')).toBeNull();
    const shown = cardEl.querySelector('.rel-time');
    expect(shown).toBeTruthy();
    expect(text(shown)).toBe(dateFormat.formatDateTime(last));
    expect(shown.getAttribute('title')).toBeNull();
    await reloadDone();
  });
});

describe('dashboard live state', () => {
  const { formatClock } = require('../src/renderer/folder-state-text');
  const liveLine = (name) => folderCard(name).querySelector('.folder-live-line');
  const overall = () => text($('#dashboard-overall'));
  const checkedFolder = () => folder(1, 'Docs', { last_checked_at: recent() });
  const recent = () => Date.now() - 60000;
  const emptySnapshot = (states = {}) => ok({
    started: true, held: false, enabled: true, running: [], queued: [], linked: [1], states,
  });

  // A terminal record schedules a 500 ms reload; let it fire inside this
  // test's page so it cannot touch the next test's DOM.
  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 550));
  });

  const hasNoLine = (name) => {
    expect(text(liveLine(name))).toBe('');
    expect(liveLine(name).classList.contains('hidden')).toBe(true);
  };

  test('a queued record says Waiting to back up once, on the card', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'queued' });
    await settle();
    expectStatus('Docs', 'Waiting to back up', 'busy');
    hasNoLine('Docs');
    expect(text(folderCard('Docs')).match(/Waiting to back up/g)).toHaveLength(1);
  });

  test('a running record plus progress shows the real counts', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'running' });
    emitProgress(env, { folderId: 1, phase: 'uploading', done: 3, total: 12 });
    await settle();
    expect(text(liveLine('Docs'))).toBe('3 / 12 uploaded');

    emitProgress(env, { folderId: 1, phase: 'hashing', done: 3, total: 12 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(text(liveLine('Docs'))).toBe('Checking files · 3 / 12');
  });

  test('a done record hides the line', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'done' });
    await settle();
    expect(text(liveLine('Docs'))).toBe('');
    expect(liveLine('Docs').classList.contains('hidden')).toBe(true);
  });

  test('an error record shows its retry time and the failed words; a later done restores both', async () => {
    const env = await signedInHome([checkedFolder()], { 1: '/home/u/Docs' });
    expectStatus('Docs', 'Up to date', 'ok');
    expect(overall()).toBe('All folders up to date');
    const retryAt = Date.now() + 30000;

    env.schedulerState({ folderId: 1, state: 'error', retryAt });
    await settle();
    expect(text(liveLine('Docs'))).toBe('Retrying at ' + formatClock(retryAt));
    expectStatus('Docs', 'Backup failed', 'bad');
    expect(overall()).toBe('1 folder needs attention');

    env.schedulerState({ folderId: 1, state: 'done' });
    await settle();
    expect(text(liveLine('Docs'))).toBe('');
    expectStatus('Docs', 'Up to date', 'ok');
    expect(overall()).toBe('All folders up to date');
  });

  test.each([
    ['queued', 'Waiting to back up'], ['running', 'Backing up'],
  ])('a %s record is busy on the card and above', async (state, words) => {
    const env = await signedInHome([checkedFolder()], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state });
    await settle();
    expectStatus('Docs', words, 'busy');
    hasNoLine('Docs');
    expect(overall()).toBe('Backing up…');
  });

  test('a paused signed-out record shows its line and the paused words', async () => {
    const env = await signedInHome([checkedFolder()], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'paused', reason: 'signed_out' });
    await settle();
    expect(text(liveLine('Docs'))).toBe('Signed out');
    expectStatus('Docs', 'Backup paused', 'warn');
    expect(overall()).toBe('1 folder needs attention');
  });

  test('a watch_failed record shows its line and the failed words', async () => {
    const env = await signedInHome([checkedFolder()], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'watch_failed' });
    await settle();
    expect(text(liveLine('Docs'))).toBe('Watching this folder failed · retrying');
    expectStatus('Docs', 'Backup failed', 'bad');
    expect(overall()).toBe('1 folder needs attention');
  });

  test('show() takes the status words from the snapshot too', async () => {
    const env = await signedInHome([checkedFolder()], { 1: '/home/u/Docs' });
    env.bridge.getSchedulerState.mockResolvedValue(emptySnapshot({
      1: { folderId: 1, state: 'error' },
    }));
    await window.Dashboard.show();
    await settle();
    expectStatus('Docs', 'Backup failed', 'bad');
    expect(overall()).toBe('1 folder needs attention');
  });

  test('a fresh running record drops the previous progress counts', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'running' });
    emitProgress(env, { folderId: 1, phase: 'uploading', done: 3, total: 12 });
    await settle();
    expect(text(liveLine('Docs'))).toBe('3 / 12 uploaded');

    // The same state again starts a new run: the old counts are meaningless.
    env.schedulerState({ folderId: 1, state: 'running' });
    await settle();
    hasNoLine('Docs');
  });

  test('a burst of progress events coalesces into the last one', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.schedulerState({ folderId: 1, state: 'running' });
    emitProgress(env, { folderId: 1, phase: 'uploading', done: 1, total: 12 });
    emitProgress(env, { folderId: 1, phase: 'uploading', done: 2, total: 12 });
    emitProgress(env, { folderId: 1, phase: 'uploading', done: 3, total: 12 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(text(liveLine('Docs'))).toBe('3 / 12 uploaded');
  });

  test('show() fills from the snapshot and skips a non-integer key', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.bridge.getSchedulerState.mockResolvedValue(emptySnapshot({
      1: { folderId: 1, state: 'paused', reason: 'signed_out' },
      bad: { folderId: 'bad', state: 'paused', reason: 'signed_out' },
    }));
    await window.Dashboard.show();
    await settle();
    expect(text(liveLine('Docs'))).toBe('Signed out');
  });

  test('a line from an old snapshot clears when the snapshot stops listing it', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    env.bridge.getSchedulerState.mockResolvedValue(emptySnapshot({
      1: { folderId: 1, state: 'paused', reason: 'signed_out' },
    }));
    await window.Dashboard.show();
    await settle();
    expect(text(liveLine('Docs'))).toBe('Signed out');

    env.bridge.getSchedulerState.mockResolvedValue(emptySnapshot());
    await window.Dashboard.show();
    await settle();
    expect(text(liveLine('Docs'))).toBe('');
    expect(liveLine('Docs').classList.contains('hidden')).toBe(true);
  });

  test('a manual Backup hides the line and its button uses the mapping', async () => {
    const env = await signedInHome(
      [folder(1, 'Docs', { last_backup_at: recent() })], { 1: '/home/u/Docs' },
    );
    const gate = deferred();
    env.bridge.backupFolder.mockReturnValue(gate.promise);
    const btn = btnIn(folderCard('Docs'), 'Backup');
    btn.click();
    await settle();

    env.schedulerState({ folderId: 1, state: 'running' });
    emitProgress(env, { folderId: 1, phase: 'uploading', done: 3, total: 12 });
    await settle();
    expect(text(liveLine('Docs'))).toBe('');
    expect(liveLine('Docs').classList.contains('hidden')).toBe(true);
    expect(text(btn)).toBe('Backing up · 3 / 12 uploaded');

    gate.resolve(ok(doneSummary()));
    await settle();
    expect(text(btnIn(folderCard('Docs'), 'Backup'))).toBe('Backup');
    expect(text(liveLine('Docs'))).toBe('');
    expect(liveLine('Docs').classList.contains('hidden')).toBe(true);
  });

  test('without FolderStateText the line stays hidden and nothing throws', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    delete window.FolderStateText;
    const gate = deferred();
    env.bridge.backupFolder.mockReturnValue(gate.promise);
    const btn = btnIn(folderCard('Docs'), 'Backup');
    btn.click();
    await settle();

    expect(() => {
      env.schedulerState({ folderId: 1, state: 'running' });
      emitProgress(env, { folderId: 1, phase: 'uploading', done: 3, total: 12 });
    }).not.toThrow();
    await settle();
    expect(text(liveLine('Docs'))).toBe('');
    expect(liveLine('Docs').classList.contains('hidden')).toBe(true);
    expect(text(btn)).toBe('Backing up…');
  });
});

describe('dashboard memory of manual backups', () => {
  const overallLine = () => $('#dashboard-overall');
  const overall = () => text(overallLine());
  const HOUR = 60 * 60 * 1000;
  const checked = (id, name, extra) => folder(id, name, {
    last_checked_at: Date.now() - HOUR, last_backup_at: Date.now() - HOUR, ...extra,
  });
  // The main process holds the marks of runs that were not clean, so the bridge
  // here goes through the real IPC handler and scheduler. A test sets `env.run`,
  // the result that the engine gives, in the shape the page receives.
  const home = async (folders, links) => {
    const env = await signedInHome(folders, links);
    const { createScheduler } = require('../src/main/scheduler');
    const { CHANNELS, createHandlers, registerIpc } = require('../src/main/ipc');
    const { AppError } = require('../src/main/errors');
    env.main = createScheduler({
      // The main process keeps a mark only for a linked folder.
      getConfig: () => ({
        folders: Object.fromEntries(Object.entries(links).map(([id, localPath]) => [id, { localPath }])),
      }),
      getToken: () => null,
      backupFolder: async () => ({}),
    });
    env.run = jest.fn(async () => ok(doneSummary()));
    const engine = {
      backupFolder: async (id) => {
        const r = await env.run(id);
        if (!r.ok) throw new AppError(r.error.code);
        return r.data;
      },
    };
    const registered = new Map();
    registerIpc({
      ipcMain: { handle: (channel, fn) => registered.set(channel, fn) },
      handlers: createHandlers({ engine, trackRun: env.main.trackRun }),
      isTrustedSender: () => true,
    });
    env.bridge.backupFolder = jest.fn((id) => registered.get(CHANNELS.backupFolder)({}, id));
    env.bridge.getSchedulerState = jest.fn(async () => ok(env.main.snapshot()));
    return env;
  };
  const docsOnly = () => home([checked(1, 'Docs')], { 1: '/home/u/Docs' });
  // A done or error record, and a run from the folder view, reload the list 500 ms later.
  const reloadDone = () => new Promise((resolve) => setTimeout(resolve, 550));

  afterEach(reloadDone);

  const backUpCard = (name) => click(btnIn(folderCard(name), 'Backup'));
  const openView = (name) => click(btnIn(folderCard(name), 'Open'));
  const goHome = () => click($('#logo-btn'));
  const leaveAndReturn = async (name = 'Docs') => {
    await openView(name);
    expect(isHidden('dashboard')).toBe(true);
    await goHome();
    expect(isHidden('dashboard')).toBe(false);
  };

  const expectFailed = () => {
    expectStatus('Docs', 'Backup failed', 'bad');
    expect(overall()).toBe('1 folder needs attention');
    expect(overallLine().dataset.tone).toBe('bad');
    expect(text($('#dashboard'))).not.toMatch(/up to date/i);
  };
  const expectUpToDate = () => {
    expectStatus('Docs', 'Up to date', 'ok');
    expect(overall()).toBe('All folders up to date');
  };
  const expectBusy = () => {
    expectStatus('Docs', 'Backing up', 'busy');
    expect(overall()).toBe('Backing up…');
    expect(text($('#dashboard'))).not.toMatch(/up to date/i);
  };

  const answers = (value) => async () => value;
  const FAILURES = [
    ['an unavailable answer', answers(fail('unavailable'))],
    ['a server_unavailable answer', answers(fail('server_unavailable'))],
    ['an auth_unavailable answer', answers(fail('auth_unavailable'))],
    ['an internal error', answers(fail('internal_error'))],
    ['a rejected call', async () => { throw new Error('ipc down'); }],
    ['the state unavailable', answers(ok(doneSummary({ state: 'unavailable' })))],
    ['the state server_unavailable', answers(ok(doneSummary({ state: 'server_unavailable' })))],
    ['the state auth_unavailable', answers(ok(doneSummary({ state: 'auth_unavailable' })))],
    ['a done run with a file error', answers(ok(doneSummary({ errors: [{ path: 'a', code: 'upload_507' }] })))],
  ];

  test.each(FAILURES)('a dashboard backup with %s stays failed after leaving and returning', async (_label, run) => {
    const env = await docsOnly();
    expectUpToDate();
    env.run.mockImplementation(run);
    await backUpCard('Docs');
    expectFailed();
    await leaveAndReturn();
    expectFailed();
    await leaveAndReturn();
    expectFailed();
  });

  test.each(FAILURES)('a folder view backup with %s is failed on the dashboard', async (_label, run) => {
    const env = await docsOnly();
    env.run.mockImplementation(run);
    await openView('Docs');
    await click($('#backup-now-btn'));
    await goHome();
    expectFailed();
    await leaveAndReturn();
    expectFailed();
  });

  test.each([
    ['the dashboard', async () => backUpCard('Docs')],
    ['the folder view', async () => {
      await openView('Docs');
      await click($('#backup-now-btn'));
      await goHome();
    }],
  ])('a later good backup from %s clears the failure for good', async (_label, goodRun) => {
    const env = await docsOnly();
    env.run.mockResolvedValueOnce(fail('server_unavailable'));
    await backUpCard('Docs');
    expectFailed();
    await goodRun();
    expectUpToDate();
    await leaveAndReturn();
    expectUpToDate();
  });

  test.each([
    ['a not_linked answer', fail('not_linked')],
    ['the state not_linked', ok(doneSummary({ state: 'not_linked' }))],
  ])('%s says nothing about the folder', async (_label, result) => {
    const env = await docsOnly();
    env.run.mockResolvedValue(result);
    await backUpCard('Docs');
    await leaveAndReturn();
    expectUpToDate();
  });

  test('a good backup of another folder does not clear the failure', async () => {
    const env = await home(
      [checked(1, 'Docs'), checked(2, 'Photos')], { 1: '/home/u/Docs', 2: '/home/u/Photos' },
    );
    env.run.mockResolvedValueOnce(fail('unavailable'));
    await backUpCard('Docs');
    await backUpCard('Photos');
    await leaveAndReturn('Photos');
    expectStatus('Docs', 'Backup failed', 'bad');
    expectStatus('Photos', 'Up to date', 'ok');
    expect(overall()).toBe('1 folder needs attention');
  });

  async function failedDocs() {
    const env = await docsOnly();
    env.run.mockResolvedValueOnce(fail('server_unavailable'));
    await backUpCard('Docs');
    expectFailed();
    return env;
  }
  const snapshot = (record, mark) => ok({
    started: true, held: false, enabled: true, running: [], queued: [], linked: [1],
    states: record ? { 1: record } : {}, unclean: mark ? { 1: mark } : {},
  });

  test.each([
    ['no record', null],
    ['an older done record', { folderId: 1, state: 'done', at: 1 }],
    ['a newer done record', { folderId: 1, state: 'done', at: 4102444800000 }],
    ['an idle record', { folderId: 1, state: 'idle', at: 1 }],
  ])('a failed mark in the snapshot with %s says Backup failed, until the mark goes', async (_label, record) => {
    const env = await docsOnly();
    env.bridge.getSchedulerState.mockResolvedValue(snapshot(record, { failed: true, at: 2 }));
    await leaveAndReturn();
    expectFailed();
    env.bridge.getSchedulerState.mockResolvedValue(snapshot(record));
    await leaveAndReturn();
    expectUpToDate();
  });

  test('a mark for left-out files is not a failed run', async () => {
    const env = await docsOnly();
    env.bridge.getSchedulerState.mockResolvedValue(snapshot(null, { failed: false, at: 2 }));
    await leaveAndReturn();
    expectUpToDate();
  });

  test('a page that starts again reads the failure from the main process', async () => {
    const env = await failedDocs();
    // reset() drops all that the page holds, as a reload or a new window does.
    window.Dashboard.reset();
    await window.Dashboard.show();
    await settle();
    expectFailed();
    expect(env.run).toHaveBeenCalledTimes(1);
  });

  test('a call that never reaches the main process says Backup failed on the card', async () => {
    const env = await docsOnly();
    env.bridge.backupFolder = jest.fn(async () => { throw new Error('ipc down'); });
    await backUpCard('Docs');
    expectFailed();
  });

  test('a live done record clears the failure; queued and idle records do not', async () => {
    const env = await failedDocs();
    env.schedulerState({ folderId: 1, state: 'queued' });
    expectStatus('Docs', 'Waiting to back up', 'busy');
    env.schedulerState({ folderId: 1, state: 'idle' });
    expectFailed();
    // An automatic run drops the mark before it sends its done record.
    env.main.trackRun(1)(doneSummary());
    env.schedulerState({ folderId: 1, state: 'done' });
    expectUpToDate();
    await leaveAndReturn();
    expectUpToDate();
  });

  test('a running dashboard backup says Backing up, also after leaving and returning', async () => {
    const env = await docsOnly();
    const gate = deferred();
    env.run.mockReturnValue(gate.promise);
    await backUpCard('Docs');
    expectBusy();
    await leaveAndReturn();
    expectBusy();
    gate.resolve(fail('server_unavailable'));
    await settle();
    expectFailed();
    await leaveAndReturn();
    expectFailed();
  });

  test('a folder view backup is busy on the dashboard and then keeps its failure', async () => {
    const env = await docsOnly();
    const gate = deferred();
    env.run.mockReturnValue(gate.promise);
    await openView('Docs');
    await click($('#backup-now-btn'));
    await goHome();
    expectBusy();
    gate.resolve(ok(doneSummary({ state: 'server_unavailable' })));
    await settle();
    expectFailed();
    await reloadDone();
    expectFailed();
  });

  test('a good folder view run that ends on the dashboard reloads the folder data', async () => {
    const env = await home([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    const gate = deferred();
    env.run.mockReturnValue(gate.promise);
    await openView('Docs');
    await click($('#backup-now-btn'));
    await goHome();
    expectStatus('Docs', 'Backing up', 'busy');
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [checked(1, 'Docs')] });
    gate.resolve(ok(doneSummary()));
    await settle();
    await reloadDone();
    await settle();
    expectUpToDate();
  });

  test('two runs of one folder stay busy until the last one ends', async () => {
    const env = await docsOnly();
    const first = deferred();
    const second = deferred();
    env.run.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await backUpCard('Docs');
    await openView('Docs');
    await click($('#backup-now-btn'));
    await goHome();
    first.resolve(ok(doneSummary()));
    await settle();
    expectBusy();
    second.resolve(fail('unavailable'));
    await settle();
    expectFailed();
  });

  async function signOutAndIn(env) {
    env.main.stop();
    env.app.signedIn = false;
    await check();
    expectSignInCard();
    await click($('#sign-in-btn'));
    await settle();
    expect(isHidden('dashboard')).toBe(false);
  }

  test('the sign-in screen forgets the failures of the last account', async () => {
    const env = await failedDocs();
    await signOutAndIn(env);
    expectUpToDate();
  });

  test('a run that ends after the sign-in screen says nothing about the next account', async () => {
    const env = await docsOnly();
    const gate = deferred();
    env.run.mockReturnValue(gate.promise);
    await backUpCard('Docs');
    await signOutAndIn(env);
    expectUpToDate();
    gate.resolve(fail('server_unavailable'));
    await settle();
    expectUpToDate();
    await leaveAndReturn();
    expectUpToDate();
  });

  const GONE = [
    ['in the bin', ok(doneSummary({ state: 'folder_in_bin' }))],
    ['in the bin (error code)', fail('folder_in_bin')],
    ['deleted (error code)', fail('folder_deleted')],
  ];

  test.each(GONE)('a folder that is %s leaves the overall line', async (_label, result) => {
    const env = await home(
      [checked(1, 'Docs'), folder(2, 'Old')], { 1: '/home/u/Docs', 2: '/home/u/Old' },
    );
    expect(overall()).toBe('1 folder needs attention');
    env.run.mockResolvedValue(result);
    await backUpCard('Old');
    expect(overall()).toBe('All folders up to date');
    env.schedulerState({ folderId: 1, state: 'idle' });
    expect(overall()).toBe('All folders up to date');
  });

  test.each(GONE)('with only one folder, %s, there is no overall line', async (_label, result) => {
    const env = await docsOnly();
    env.run.mockResolvedValue(result);
    await backUpCard('Docs');
    expect(overallLine().classList.contains('hidden')).toBe(true);
    expect(overall()).toBe('');
  });
});

describe('file browser on the engine', () => {
  test('F0: the breadcrumb root uses the folder display name', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await window.Files.show(1, '/home/u/Docs', 'Documents');
    await settle();
    expect($('.breadcrumb-root').textContent).toBe('Documents');
    // Without a display name the path's last segment is still the fallback.
    await window.Files.show(1, '/home/u/Docs');
    await settle();
    expect($('.breadcrumb-root').textContent).toBe('Docs');
  });

  test('F1: a failed listing shows the error, skips statuses, and Retry loads them', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(fail('unavailable'));
    await openFiles(env);
    expect(text($('#file-list'))).toContain('Folder is not available.');
    expect(env.bridge.localStatus).not.toHaveBeenCalled();

    env.bridge.readDirectory.mockResolvedValue(entriesResponse([]));
    await click(button($('#file-list'), 'Retry'));
    expect(env.bridge.localStatus).toHaveBeenCalled();
  });

  test('F1b: localStatus folder_deleted toasts, shows the dashboard and never unlinks', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([]));
    env.bridge.localStatus.mockResolvedValue(fail('folder_deleted'));
    await openFiles(env);
    const toast = env.toast.mock.calls.find(
      (c) => c[0] === 'This folder was deleted forever on the server.',
    );
    expect(toast).toBeTruthy();
    expect(toast[1]).toBe('error');
    expect(isHidden('file-browser')).toBe(true);
    expect(isHidden('dashboard')).toBe(false);
    expect(env.bridge.unlinkFolder).not.toHaveBeenCalled();
  });

  test('F2: statuses and cloud-only rows render, sizes come from f.current', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      fileEntry('a.txt'), fileEntry('b.txt'), fileEntry('c.txt'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse(
      [{ path: 'a.txt', status: 'done' }, { path: 'b.txt', status: 'outdated' }],
      [{ path: 'gone/doc.pdf', missing_since: 1, current: { size: 12345, mtime_ms: 12 } }],
    ));
    env.routes['GET /backup/api/folders/1/file?path=a.txt'] = () => http(200, {
      file: {
        current: {
          id: 11, version: 2, sha256: 'a'.repeat(64), size: 1,
          created_at: 1, restored_from_version_id: null, device_name: 'PC',
        },
        missing_since: null,
      },
      versions: [],
    });
    await openFiles(env);
    const list = $('#file-list');
    expectStatusMark(badge('a.txt', 'Backed up'), 'done', 'Backed up', 'circle-check');
    expectStatusMark(
      badge('b.txt', 'Local file has changed — backup outdated'),
      'outdated',
      'Local file has changed — backup outdated',
      'arrow-up',
    );
    expectStatusMark(badge('c.txt', 'Not backed up'), 'local-only', 'Not backed up', 'circle');
    expect(text(list)).toContain('doc.pdf');
    expect(text(list)).toContain('12.1 KB');

    // Each mark carries its word beside it; the slot is a status, not a button.
    expect(rowFor('a.txt').querySelector('.file-status-text').textContent).toBe('Backed up');
    expect(rowFor('b.txt').querySelector('.file-status-text').textContent).toBe('Out of date');
    expect(rowFor('c.txt').querySelector('.file-status-text').textContent).toBe('Not backed up');
    expect(rowFor('doc.pdf').querySelector('.file-status-text').textContent).toBe('Cloud only');
    expect(rowFor('a.txt').querySelector('.icon-slot').tagName).toBe('SPAN');

    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    const icon = $('#metadata-modal .modal-title-icon');
    expect(icon).toBeTruthy();
    expect(icon.tagName).toBe('SPAN');
    expect(text(icon)).toBe('📄');
  });

  test('F2b: every state shows its word, ignored rows show none, and the slot is not a control', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      fileEntry('a.txt'), fileEntry('b.txt'), fileEntry('c.txt'),
      fileEntry('e.txt', { link: true }), fileEntry('f.txt', { neverBackedUp: true }),
      dirEntry('photos'), dirEntry('x', { neverBackedUp: true }),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse(
      [{ path: 'a.txt', status: 'done' }, { path: 'b.txt', status: 'outdated' },
        { path: 'photos', status: 'done' }],
      [],
      { skippedPaths: ['c.txt'] },
    ));
    await openFiles(env);

    // Setup → each state's word, and the folder keeps its long aria-label.
    expect(text(rowFor('a.txt').querySelector('.file-status-text'))).toBe('Backed up');
    expect(text(rowFor('b.txt').querySelector('.file-status-text'))).toBe('Out of date');
    expect(text(rowFor('c.txt').querySelector('.file-status-text'))).toBe('Skipped');
    expect(rowFor('c.txt').classList.contains('skipped-file')).toBe(true);
    expect(text(rowFor('photos').querySelector('.file-status-text'))).toBe('Backed up');
    expect(badge('photos', 'Folder backed up')).toBeTruthy();

    // Edge → link rows get no word and no mark; ignored names get none either.
    expect(rowFor('e.txt').querySelector('.file-status-text')).toBeNull();
    expect(rowFor('e.txt').querySelector('.icon-slot')).toBeNull();
    expect(text(rowFor('f.txt').querySelector('.file-status-text'))).toBe('Not backed up');
    expect(rowFor('f.txt').querySelector('.cloud-archive-btn')).toBeNull();
    expect(rowFor('x').querySelector('.file-status-text')).toBeNull();

    // Error/robustness → an unknown status still renders the `new` view.
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'weird' }]));
    await openFiles(env);
    expect(text(rowFor('a.txt').querySelector('.file-status-text'))).toBe('Not backed up');
    expect(rowFor('a.txt').querySelector('.backup-status').classList.contains('local-only')).toBe(true);

    // Slot is not a control.
    for (const slot of document.querySelectorAll('#file-list .icon-slot')) {
      expect(slot.tagName).toBe('SPAN');
      expect(slot.getAttribute('tabindex')).toBeNull();
      expect(slot.getAttribute('type')).toBeNull();
    }
  });

  test('F2c: the stylesheet keeps the per-file status readable', () => {
    const styles = sourceOf('styles.css');

    // The not-backed-up ring is readable; the hollow circle keeps its meaning.
    expect(styles).toMatch(/\.backup-status\.local-only\s*\{[^}]*color:\s*var\(--color-muted\)/);

    // Exception states outrank the all-good state; the rest stay muted.
    expect(styles).toMatch(/\.file-status-text\.local-only\s*\{[^}]*color:\s*var\(--color-text\)/);
    expect(styles).toMatch(/\.file-status-text\.outdated\s*\{[^}]*color:\s*var\(--color-warning\)/);
    expect(styles).not.toMatch(/\.file-item\.skipped-file\s*\{[^}]*opacity/);

    // Cloud-only rows never dim the name nor fade the row.
    expect(styles).not.toMatch(/\.file-item\.cloud-only[^{}]*\.file-name/);
    expect(styles).not.toMatch(/\.file-item\.cloud-only[^{}]*\{[^}]*opacity/);

    // The status slot has no border; the download button keeps its own.
    const shared = /\.icon-slot,\s*\.cloud-download-btn\s*\{[^}]*\}/.exec(styles);
    expect(shared).toBeTruthy();
    expect(shared[0]).not.toMatch(/border\s*:/);
    expect(styles).toMatch(/\.cloud-download-btn\s*\{[^}]*border:\s*1px solid var\(--color-border\)/);

    // The details button rests readable and highlights on its own hover/focus.
    expect(styles).not.toMatch(/\.file-info-btn\s*\{[^}]*opacity:\s*0\.35/);
    expect(styles).toMatch(/\.file-actions button\.file-info-btn\s*\{[^}]*color:\s*var\(--color-muted\)/);
    expect(styles).toMatch(/\.file-actions button\.file-info-btn:hover[^{]*\{[^}]*color:\s*var\(--color-primary\)/);
    expect(styles).toMatch(/\.file-actions \.file-info-btn:focus-visible[^{]*\{[^}]*color:\s*var\(--color-primary\)/);
    expect(styles).not.toMatch(/\.file-item:hover\s+\.file-info-btn/);

    // Five fixed tracks: the word sits in column 1, the rest shift by one.
    // The third track fits the newest label buttons without overflowing.
    expect(styles).toMatch(/\.file-actions\s*\{[^}]*grid-template-columns:\s*104px\s+38px\s+84px\s+24px\s+24px/);
    expect(styles).toMatch(/\.file-actions \.file-status-text\s*\{[^}]*grid-column:\s*1[^}]*justify-self:\s*end/);
    expect(styles).toMatch(/\.file-actions \.conflict-resolve-btn\s*\{[^}]*grid-column:\s*3/);

    // Narrow screens put the status word on its own line and keep the label
    // track wide enough for the Resolve button.
    expect(styles).toMatch(/@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\.file-actions\s*\{[^}]*grid-template-columns:\s*32px\s+84px\s+24px\s+24px/);
    expect(styles).toMatch(/@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\.file-actions \.file-status-text\s*\{[^}]*grid-column:\s*1 \/ -1/);

    // The new newer-on-server and conflict states have their own colours and rows.
    expect(styles).toMatch(/\.file-status-text\.server-newer\s*\{[^}]*color:\s*var\(--color-primary\)/);
    expect(styles).toMatch(/\.backup-status\.server-newer\s*\{[^}]*color:\s*var\(--color-primary\)/);
    expect(styles).toMatch(/\.file-status-text\.conflict\s*\{[^}]*color:\s*var\(--color-error\)/);
    expect(styles).toMatch(/\.backup-status\.conflict\s*\{[^}]*color:\s*var\(--color-error\)/);
    expect(styles).toMatch(/\.file-item\.newer-file\s*\{/);
    expect(styles).toMatch(/\.file-item\.conflict-file\s*\{/);
  });

  test('F3: Backup Now calls backupFolder(currentFolderId)', async () => {
    const env = load({});
    await openFiles(env);
    await click($('#backup-now-btn'));
    expect(env.bridge.backupFolder).toHaveBeenCalledWith(1);
  });

  test('F3b: statuses reload after done only, not after folder_in_bin or unavailable', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
    await openFiles(env);
    const initial = env.bridge.localStatus.mock.calls.length;

    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary()));
    await click($('#backup-now-btn'));
    await settle();
    expect(env.bridge.localStatus.mock.calls.length).toBeGreaterThan(initial);

    await openFiles(env);
    const afterDone = env.bridge.localStatus.mock.calls.length;
    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({ state: 'folder_in_bin' })));
    await click($('#backup-now-btn'));
    await settle();
    expect(env.bridge.localStatus.mock.calls.length).toBe(afterDone);

    await openFiles(env);
    const afterBin = env.bridge.localStatus.mock.calls.length;
    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({ state: 'unavailable' })));
    await click($('#backup-now-btn'));
    await settle();
    expect(env.bridge.localStatus.mock.calls.length).toBe(afterBin);
  });

  test('F3c: an upload_507 error adds the storage-full toast', async () => {
    const env = load({});
    await openFiles(env);
    env.bridge.backupFolder.mockResolvedValue(ok(doneSummary({
      errors: [{ path: 'a', code: 'upload_507' }],
    })));
    await click($('#backup-now-btn'));
    const toast = env.toast.mock.calls.find(
      (c) => c[0] === 'Server storage is full. Empty the bin to free space.',
    );
    expect(toast).toBeTruthy();
    expect(toast[1]).toBe('error');
  });

  test('F4: neverBackedUp and link rows have no unsafe actions', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      fileEntry('new.txt', { neverBackedUp: true }),
      fileEntry('link', { link: true }),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    const newRow = rowFor('new.txt');
    expect(newRow.querySelector('.cloud-archive-btn')).toBeNull();
    newRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
    await settle();
    const menu = document.getElementById('file-context-menu');
    expect(menu ? text(menu) : '').not.toContain('Delete cloud backup');

    const linkRow = rowFor('link');
    expect(text(linkRow)).toContain('🔗');
    expect(linkRow.querySelector('.cloud-archive-btn')).toBeNull();
    expect(linkRow.querySelector('.file-preview-btn')).toBeNull();
    await click(linkRow.querySelector('.file-name'));
    expect(env.bridge.openFile).not.toHaveBeenCalled();
  });

  test.each([
    ['blocked_type',
      'This app does not open this type of file. To open or run it, use your file manager.'],
    ['symlink_target', 'This app does not work with links. Use your file manager.'],
    ['local_missing', 'This file is no longer on this PC.'],
    ['open_failed', 'Could not open the file.'],
  ])('F4b: open %s shows its exact text', async (code, message) => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('run.bin')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    env.bridge.openFile.mockResolvedValue(fail(code));
    await openFiles(env);
    await click(rowFor('run.bin').querySelector('.file-name'));
    expect(toasts(env)).toContain(message);
  });

  test('F5: moveToCloudOnly gets (folderId, path); local_changed keeps the file', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('doc.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'doc.txt', status: 'done' }]));
    env.bridge.moveToCloudOnly.mockResolvedValue(fail('local_changed'));
    await openFiles(env);
    await click(rowFor('doc.txt').querySelector('.cloud-archive-btn'));
    expect(env.bridge.moveToCloudOnly).toHaveBeenCalledWith(1, 'doc.txt');
    expect(toasts(env)).toContain('The file changed while uploading. It was kept on this PC.');
  });

  test('F6: a cloud-only download restores the current version with no versionId', async () => {
    const env = load({});
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], [
      { path: 'gone/doc.pdf', missing_since: 1, current: { size: 1234, mtime_ms: 12 } },
    ]));
    await openFiles(env);
    await click(rowFor('doc.pdf').querySelector('.cloud-download-btn'));
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(1);
    const arg = env.bridge.restoreVersion.mock.calls[0][0];
    expect(arg).toEqual({ folderId: 1, path: 'gone/doc.pdf' });
    expect(arg.versionId).toBeUndefined();
    expect(toasts(env)).toContain('Downloaded: doc.pdf');
  });

  describe('F7: deletes and confirms', () => {
    const version = (id, number, extra) => ({
      id, version: number, sha256: 'b'.repeat(64), size: 2048, mtime_ms: 1,
      created_at: 1700000000000, restored_from_version_id: null, device_name: 'PC', ...extra,
    });
    const details = (missingSince = null, versions = [
      version(11, 2), version(10, 1, { size: 1024 }),
    ]) => ({
      file: {
        current: versions[0],
        missing_since: missingSince,
      },
      versions,
    });
    const phoneOnly = () => [
      version(11, 2, { device_name: 'phone import' }),
      version(10, 1, { device_name: 'phone import', size: 1024 }),
    ];
    const mixed = () => [
      version(11, 2, { device_name: 'phone import' }),
      version(10, 1, { size: 1024 }),
    ];
    const FILE_URL = '/backup/api/folders/1/file?path=a.txt';

    async function openMenu(env) {
      const row = rowFor('a.txt');
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
      await settle();
      return document.getElementById('file-context-menu');
    }

    async function setup(missingSince, versions) {
      const env = load({});
      env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
      env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
      env.routes['GET ' + FILE_URL] = () => http(200, details(missingSince, versions));
      await openFiles(env);
      return env;
    }

    async function openVersions(env) {
      await click(rowFor('a.txt').querySelector('.file-info-btn'));
      await settle();
      return $('#metadata-modal');
    }

    const versionRow = (modal, number) => {
      const badge = [...modal.querySelectorAll('.version-badge')].find((b) => text(b) === 'v' + number);
      return badge && badge.closest('li');
    };

    test('the delete-file confirm warns when the file was on a computer', async () => {
      const env = await setup(null);
      window.confirm.mockReturnValueOnce(false);
      const menu = await openMenu(env);
      await click(btnIn(menu, 'Delete cloud backup'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move "a.txt" and all its versions to the server bin? It is kept for 90 days. '
        + 'This file was on a computer at the last backup. The next backup will copy it again '
        + 'unless you delete it there too.',
      );
      expect(deletes(env)).toEqual([]);
      env.routes['DELETE ' + FILE_URL] = () => http(200, {});
      const menuAgain = await openMenu(env);
      await click(btnIn(menuAgain, 'Delete cloud backup'));
      expect(deletes(env)).toContainEqual({ method: 'DELETE', path: FILE_URL });
      expect(toasts(env)).toContain('Moved "a.txt" to the server bin.');
    });

    test('the delete-file confirm has no warning when missing_since is set', async () => {
      const env = await setup(1700000000000);
      const menu = await openMenu(env);
      await click(btnIn(menu, 'Delete cloud backup'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move "a.txt" and all its versions to the server bin? It is kept for 90 days.',
      );
    });

    test('the version confirm warns for the current version and reports kind file', async () => {
      const env = await setup(null);
      const modal = await openVersions(env);
      const row = versionRow(modal, 2);
      env.routes['DELETE /backup/api/folders/1/versions/11'] = () => http(200, { kind: 'file' });
      await click(btnIn(row, 'Move to bin'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move v2 to the server bin? It is kept for 90 days. '
        + 'This version is the file\'s current version, and the file was on a computer at the '
        + 'last backup. The next backup will copy it again unless you delete the file there too.',
      );
      expect(deletes(env)).toContainEqual({ method: 'DELETE', path: '/backup/api/folders/1/versions/11' });
      expect(toasts(env)).toContain('That was the only version, so the whole file moved to the bin.');
    });

    test('a non-current version has no warning and reports its own toast', async () => {
      const env = await setup(null);
      const modal = await openVersions(env);
      const row = versionRow(modal, 1);
      env.routes['DELETE /backup/api/folders/1/versions/10'] = () => http(200, { kind: 'version' });
      await click(btnIn(row, 'Move to bin'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move v1 to the server bin? It is kept for 90 days.',
      );
      expect(toasts(env)).toContain('Moved v1 to the server bin.');
    });

    test('a 410 on the getFile prefetch shows the bin toast and sends no DELETE', async () => {
      const env = await setup(null);
      env.routes['GET ' + FILE_URL] = () => http(410, { error: 'folder_in_bin' });
      const menu = await openMenu(env);
      await click(btnIn(menu, 'Delete cloud backup'));
      const toast = env.toast.mock.calls.find(
        (c) => c[0] === 'This folder is in the server bin. Restore it on the web page, '
          + 'or stop backing it up here.',
      );
      expect(toast).toBeTruthy();
      expect(toast[1]).toBe('info');
      expect(deletes(env)).toEqual([]);
    });

    test('the delete-file confirm warns conditionally when every version came from phone import', async () => {
      const env = await setup(null, phoneOnly());
      window.confirm.mockReturnValueOnce(false);
      const menu = await openMenu(env);
      await click(btnIn(menu, 'Delete cloud backup'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move "a.txt" and all its versions to the server bin? It is kept for 90 days.'
        + ' Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete it there too.',
      );
      expect(deletes(env)).toEqual([]);
    });

    test('the delete-file confirm keeps the computer warning for a mixed file', async () => {
      const env = await setup(null, mixed());
      window.confirm.mockReturnValueOnce(false);
      const menu = await openMenu(env);
      await click(btnIn(menu, 'Delete cloud backup'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move "a.txt" and all its versions to the server bin? It is kept for 90 days. '
        + 'This file was on a computer at the last backup. The next backup will copy it again '
        + 'unless you delete it there too.',
      );
      expect(deletes(env)).toEqual([]);
    });

    test('the delete-file confirm has no warning for a missing phone-import file', async () => {
      const env = await setup(1700000000000, phoneOnly());
      window.confirm.mockReturnValueOnce(false);
      const menu = await openMenu(env);
      await click(btnIn(menu, 'Delete cloud backup'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move "a.txt" and all its versions to the server bin? It is kept for 90 days.',
      );
      expect(deletes(env)).toEqual([]);
    });

    test('the version confirm warns conditionally for the current version of a phone-import file', async () => {
      const env = await setup(null, phoneOnly());
      const modal = await openVersions(env);
      const row = versionRow(modal, 2);
      window.confirm.mockReturnValueOnce(false);
      await click(btnIn(row, 'Move to bin'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move v2 to the server bin? It is kept for 90 days.'
        + " This version is the file's current version. Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete the file there too.",
      );
      expect(deletes(env)).toEqual([]);
    });

    test('the version confirm keeps the computer warning for a mixed file', async () => {
      const env = await setup(null, mixed());
      const modal = await openVersions(env);
      const row = versionRow(modal, 2);
      window.confirm.mockReturnValueOnce(false);
      await click(btnIn(row, 'Move to bin'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move v2 to the server bin? It is kept for 90 days.'
        + " This version is the file's current version, and the file was on a computer at the last backup. The next backup will copy it again unless you delete the file there too.",
      );
      expect(deletes(env)).toEqual([]);
    });

    test('an older version of a phone-import file has no warning', async () => {
      const env = await setup(null, phoneOnly());
      const modal = await openVersions(env);
      const row = versionRow(modal, 1);
      window.confirm.mockReturnValueOnce(false);
      await click(btnIn(row, 'Move to bin'));
      expect(window.confirm.mock.calls[0][0]).toBe(
        'Move v1 to the server bin? It is kept for 90 days.',
      );
      expect(deletes(env)).toEqual([]);
    });
  });

  test('SEC-1: a delete started in one folder never deletes in another', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
    const gate = deferred();
    env.routes['GET /backup/api/folders/1/file?path=a.txt'] = () => gate.promise;
    await openFiles(env, 1, '/a');

    const row = rowFor('a.txt');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
    await settle();
    const menu = document.getElementById('file-context-menu');
    btnIn(menu, 'Delete cloud backup').click();
    await settle(); // The getFile request is still pending.

    // The user moves to another folder before the details arrive.
    await window.Files.show(2, '/b');
    await settle();

    gate.resolve(http(200, {
      file: {
        current: {
          id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
          created_at: 1, restored_from_version_id: null, device_name: 'PC',
        },
        missing_since: 1700000000000,
      },
      versions: [],
    }));
    await settle();

    // The confirm must not delete a file the user never saw in folder B.
    const folderBDeletes = deletes(env).filter((r) => r.path.indexOf('/folders/2/') !== -1);
    expect(folderBDeletes).toEqual([]);
    expect(deletes(env).some((r) => r.path.startsWith('/backup/api/folders/2'))).toBe(false);
  });

  test('F8: a restore toasts the result and reloads statuses', async () => {
    const env = load({});
    const row = await restoreRow(env, 1, { status: 'restored', preserved: false });
    const before = env.bridge.localStatus.mock.calls.length;
    await click(btnIn(row, 'Restore'));
    expect(env.bridge.restoreVersion).toHaveBeenCalledWith({
      folderId: 1, path: 'a.txt', versionId: 10,
    });
    const toast = env.toast.mock.calls.find((c) => c[0] === 'Restored v1');
    expect(toast).toBeTruthy();
    expect(toast[1]).toBe('success');
    expect(env.bridge.localStatus.mock.calls.length).toBeGreaterThan(before);
  });

  /** Flushes promise chains and (when ms > 0) fake timers, without the real setTimeout. */
  async function flushTimers(ms = 0) {
    if (ms > 0) await jest.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
  }

  async function restoreRow(env, version, result, status = 'done') {
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status }]));
    env.routes['GET /backup/api/folders/1/file?path=a.txt'] = () => http(200, {
      file: {
        current: {
          id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
          created_at: 1, restored_from_version_id: null, device_name: 'PC',
        },
        missing_since: null,
      },
      versions: [{
        id: 11, version: 2, sha256: 'b'.repeat(64), size: 2048, mtime_ms: 1,
        created_at: 1700000000000, restored_from_version_id: null, device_name: 'PC',
      }, {
        id: 10, version: 1, sha256: 'c'.repeat(64), size: 1024, mtime_ms: 1,
        created_at: 1600000000000, restored_from_version_id: null, device_name: 'PC',
      }],
    });
    await openFiles(env);
    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    await settle();
    const badge = [...$('#metadata-modal').querySelectorAll('.version-badge')]
      .find((b) => text(b) === 'v' + version);
    env.bridge.restoreVersion.mockResolvedValue(ok(result));
    return badge.closest('li');
  }

  test('F8b: uploaded:false shows the pending text and keeps the row not done', async () => {
    const env = load({});
    const row = await restoreRow(env, 1,
      { status: 'restored', preserved: false, uploaded: false }, 'outdated');
    // A later status report must not mask the row's state: keep it failing so only the
    // restore's own update can change what the row shows.
    env.bridge.localStatus.mockRejectedValue(new Error('status unavailable'));

    btnIn(row, 'Restore').click();
    await flushTimers();

    const toast = env.toast.mock.calls.find((c) => c[0]
      === 'Restored v1. It is not backed up yet — the next backup will retry.');
    expect(toast).toBeTruthy();
    expect(toast[1]).toBe('info');
    expect(rowFor('a.txt').querySelector('.backup-status').getAttribute('aria-label'))
      .toBe('Local file has changed — backup outdated');
    expect(env.bridge.backupFolder).not.toHaveBeenCalled();
  });

  test('F8b: a successful restore shows success and marks the row done', async () => {
    const env = load({});
    const row = await restoreRow(env, 1,
      { status: 'restored', preserved: false, uploaded: true });
    const backupsBefore = env.bridge.backupFolder.mock.calls.length;

    btnIn(row, 'Restore').click();
    await flushTimers();

    const toast = env.toast.mock.calls.find((c) => c[0] === 'Restored v1');
    expect(toast).toBeTruthy();
    expect(toast[1]).toBe('success');
    expect(rowFor('a.txt').querySelector('.backup-status').getAttribute('aria-label'))
      .toBe('Backed up');
    expect(env.bridge.backupFolder.mock.calls.length).toBe(backupsBefore);
  });

  test('the scheduler listener toasts watch_failed and reloads on a terminal for the open folder', async () => {
    const env = load({});
    await openFiles(env, 1, '/a');
    env.bridge.localStatus.mockClear();

    env.schedulerState({ folderId: 1, state: 'watch_failed' });
    expect(env.toast.mock.calls).toContainEqual([
      'Watching one folder failed and will be retried — other folders keep backing up', 'error',
    ]);

    // A terminal for another folder must not reload the open one.
    env.schedulerState({ folderId: 2, state: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(env.bridge.localStatus).not.toHaveBeenCalled();

    env.schedulerState({ folderId: 1, state: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(env.bridge.localStatus).toHaveBeenCalledWith(1);
  });

  test('F9: a local preview uses readFilePreview and creates no frame', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('note.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);
    await click(rowFor('note.txt').querySelector('.file-preview-btn'));
    expect(env.bridge.readFilePreview).toHaveBeenCalledWith(1, 'note.txt');
    const modal = $('#preview-modal');
    expect(modal).toBeTruthy();
    expect(modal.querySelectorAll('iframe, embed')).toHaveLength(0);
  });

  test('F9: a PDF preview embeds only application/pdf', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('report.pdf')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);
    await click(rowFor('report.pdf').querySelector('.file-preview-btn'));
    const modal = $('#preview-modal');
    const embed = modal.querySelector('embed');
    expect(embed).toBeTruthy();
    expect(embed.getAttribute('type')).toBe('application/pdf');
    expect(modal.querySelector('iframe')).toBeNull();
  });

  test('F9: a version preview uses readServerPreview and v.size on too_large', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
    env.routes['GET /backup/api/folders/1/file?path=a.txt'] = () => http(200, {
      file: {
        current: {
          id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
          created_at: 1, restored_from_version_id: null, device_name: 'PC',
        },
        missing_since: null,
      },
      versions: [{
        id: 11, version: 2, sha256: 'b'.repeat(64), size: 2048, mtime_ms: 1,
        created_at: 1700000000000, restored_from_version_id: null, device_name: 'PC',
      }],
    });
    env.bridge.readServerPreview.mockResolvedValue({ ok: false, error: { code: 'too_large' } });
    await openFiles(env);
    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    await settle();
    const badge = [...$('#metadata-modal').querySelectorAll('.version-badge')]
      .find((b) => text(b) === 'v2');
    await click(btnIn(badge.closest('li'), 'Preview'));
    expect(env.bridge.readServerPreview).toHaveBeenCalledWith({
      folderId: 1, path: 'a.txt', versionId: 11,
    });
    expect(text($('#preview-modal'))).toContain('File is too large to preview (2.0 KB)');
  });

  test('F9: a cloud-only preview uses f.current.size on too_large', async () => {
    const env = load({});
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], [
      { path: 'gone/doc.pdf', missing_since: 1, current: { size: 12345, mtime_ms: 12 } },
    ]));
    env.bridge.readServerPreview.mockResolvedValue({ ok: false, error: { code: 'too_large' } });
    await openFiles(env);
    await click(rowFor('doc.pdf').querySelector('.file-name'));
    expect(text($('#preview-modal'))).toContain('File is too large to preview (12.1 KB)');
  });

  test('F10: the incomplete banner toggles hidden, not just its text', async () => {
    // A listing that could not be read completely.
    const listing = load({});
    listing.bridge.readDirectory.mockResolvedValue(ok({
      entries: [], complete: false, errors: [{ path: 'x', code: 'read_failed' }],
    }));
    await openFiles(listing);
    expect(isHidden('incomplete-banner')).toBe(false);
    expect(text($('#incomplete-banner')))
      .toBe('Some items could not be read. The list may be incomplete.');

    // A complete listing whose status call could not read everything.
    const statuses = load({});
    statuses.bridge.readDirectory.mockResolvedValue(entriesResponse([]));
    statuses.bridge.localStatus.mockResolvedValue(ok({
      rootOk: true, complete: false, statuses: [], cloudOnly: [], skippedPaths: [],
    }));
    await openFiles(statuses);
    expect(isHidden('incomplete-banner')).toBe(false);

    // Everything complete: the banner must be hidden.
    const full = load({});
    full.bridge.readDirectory.mockResolvedValue(entriesResponse([]));
    full.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(full);
    expect(isHidden('incomplete-banner')).toBe(true);
  });

  test('F11: the breadcrumb shows full segment names in text and title', async () => {
    const env = load({});
    const longName = 'a-really-long-folder-name-here';
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      { name: longName, relativePath: longName, isDirectory: true, size: 0, modified: 0 },
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);
    await click(rowFor(longName).querySelector('.file-name'));
    const seg = [...document.querySelectorAll('#breadcrumb .breadcrumb-seg')]
      .find((s) => text(s) === longName);
    expect(seg).toBeTruthy();
    expect(seg.getAttribute('title')).toBe(longName);
  });
});

describe('video and Live Photo preview', () => {
  const MOTION_ERROR = 'The motion could not be played here.';
  const VIDEO_ERROR = 'This video could not be played here.';
  const SERVER_VIDEO_ERROR = 'This video could not be played here. Download the file to play it.';
  const HEIC_NOTE = 'This app cannot show HEIC photos.';
  const URL_A = 'cbmedia://media/x';

  const modal = () => $('#preview-modal');
  const player = () => $('#preview-modal video.preview-video');
  const motion = () => $('#preview-modal video.preview-live-video');
  const stage = () => $('#preview-modal .preview-stage');
  const motionButton = () => $('#preview-modal .preview-motion-btn');
  const openButton = () => $('#preview-modal .preview-open-btn');
  const notes = () => [...document.querySelectorAll('#preview-modal .preview-note')].map(text);
  const errorText = (code) => require('../src/renderer/files').actionErrorText(code);

  const liveEntry = (name, extra) => fileEntry(name, { relativePath: 'Live/' + name, ...extra });
  const cloudFile = (relPath, size = 12345) => ({
    path: relPath, missing_since: 1, current: { size, mtime_ms: 12 },
  });

  async function browse(entries, cloudOnly = []) {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse(entries));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], cloudOnly));
    await openFiles(env);
    return env;
  }

  // rowFor matches a part of the name, so `IMG_1.JPG` could give the row of its clip.
  const exactRow = (name, scope = $('#file-list')) => [...scope.querySelectorAll('.file-item')]
    .find((li) => {
      const el = li.querySelector('.file-name');
      return el && el.textContent === name;
    });

  const clickName = (name) => click([...document.querySelectorAll('#file-list .file-name')]
    .find((el) => el.textContent === name));

  async function fire(el, type) {
    el.dispatchEvent(new Event(type));
    await settle();
  }

  /** What Chromium reports once it has read a clip with a picture. */
  async function loaded(video, width = 320) {
    Object.defineProperty(video, 'videoWidth', { value: width, configurable: true });
    await fire(video, 'loadedmetadata');
  }

  const escape = async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
  };

  function expectNoBytesRead(env) {
    expect(env.bridge.readFilePreview).not.toHaveBeenCalled();
    expect(env.bridge.readServerPreview).not.toHaveBeenCalled();
  }

  describe('video', () => {
    test('a local video plays from its media address and reads no bytes', async () => {
      const env = await browse([fileEntry('clip.mp4')]);
      await clickName('clip.mp4');
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: 'clip.mp4', source: 'local' }],
      ]);
      expectNoBytesRead(env);
      expect(env.bridge.openFile).not.toHaveBeenCalled();
      const video = player();
      expect(video.getAttribute('src')).toBe(URL_A);
      expect(video.controls).toBe(true);
      expect(video.getAttribute('preload')).toBe('metadata');
      expect(video.getAttribute('aria-label')).toBe('clip.mp4');
      expect(video.autoplay).toBe(false);
      expect(env.media.play).not.toHaveBeenCalled();
      expect(env.bridge.closeMedia).not.toHaveBeenCalled();

      await loaded(video);
      expect(player()).toBe(video);

      expect(text(openButton())).toBe('Open on this PC');
      await click(openButton());
      expect(env.bridge.openFile).toHaveBeenCalledWith(1, 'clip.mp4');
    });

    test.each([
      ['the close button', () => click($('#preview-modal .modal-close'))],
      ['Escape', escape],
      ['leaving the folder view', async () => { window.Files.hide(); await settle(); }],
    ])('closing with %s stops the video and releases the address', async (_label, close) => {
      const env = await browse([fileEntry('clip.mp4')]);
      await clickName('clip.mp4');
      const video = player();
      env.media.pause.mockClear();
      env.media.load.mockClear();
      await close();
      expect(modal()).toBeNull();
      expect(env.bridge.closeMedia.mock.calls).toEqual([[URL_A]]);
      expect(video.hasAttribute('src')).toBe(false);
      expect(env.media.pause).toHaveBeenCalled();
      expect(env.media.load).toHaveBeenCalled();
    });

    test('an address that arrives after the modal closed is released', async () => {
      const env = await browse([fileEntry('clip.mp4')]);
      const gate = deferred();
      env.bridge.openMedia.mockReturnValue(gate.promise);
      await clickName('clip.mp4');
      expect(text(modal())).toContain('Loading video…');
      await escape();
      expect(env.bridge.closeMedia).not.toHaveBeenCalled();
      gate.resolve(ok({ url: 'cbmedia://media/late' }));
      await settle();
      expect(env.bridge.closeMedia.mock.calls).toEqual([['cbmedia://media/late']]);
      expect(modal()).toBeNull();
      expect($('video')).toBeNull();
    });

    test('a cloud-only video is downloaded, says so, and has no Open button', async () => {
      const env = await browse([], [cloudFile('gone.mov')]);
      const gate = deferred();
      env.bridge.openMedia.mockReturnValue(gate.promise);
      await clickName('gone.mov');
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: 'gone.mov', source: 'cloud' }],
      ]);
      expect(text(modal())).toContain('Downloading video (12.1 KB)…');
      gate.resolve(ok({ url: URL_A }));
      await settle();
      expect(player().getAttribute('src')).toBe(URL_A);
      expect(openButton()).toBeNull();
      expectNoBytesRead(env);
    });

    test('a version preview of a video asks for that version from the cloud', async () => {
      const env = load({});
      env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.mp4')]));
      env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.mp4', status: 'done' }]));
      const version = {
        id: 11, version: 1, sha256: 'b'.repeat(64), size: 2048, mtime_ms: 1,
        created_at: 1700000000000, restored_from_version_id: null, device_name: 'PC',
      };
      env.routes['GET /backup/api/folders/1/file?path=a.mp4'] = () => http(200, {
        file: { current: version, missing_since: null }, versions: [version],
      });
      await openFiles(env);
      await click(exactRow('a.mp4').querySelector('.file-info-btn'));
      await settle();
      const mark = [...$('#metadata-modal').querySelectorAll('.version-badge')].find((b) => text(b) === 'v1');
      await click(btnIn(mark.closest('li'), 'Preview'));
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: 'a.mp4', source: 'cloud', versionId: 11 }],
      ]);
      expect(player()).toBeTruthy();
      expect(openButton()).toBeNull();
      expectNoBytesRead(env);
    });

    test.each([
      ['the size in the error', { code: 'too_large', size: 600 * 1024 * 1024 }, '600.0 MB'],
      ['the known size', { code: 'too_large' }, '12.1 KB'],
    ])('too_large shows %s', async (_label, error, size) => {
      const env = await browse([], [cloudFile('gone.mov')]);
      env.bridge.openMedia.mockResolvedValue({ ok: false, error });
      await clickName('gone.mov');
      expect(text($('#preview-modal .preview-error'))).toBe(`File is too large to preview (${size})`);
      expect($('#preview-modal video')).toBeNull();
    });

    test.each([
      ['a refusal', async () => fail('symlink_target'), 'symlink_target'],
      ['a throw', async () => { throw new Error('ipc'); }, 'internal_error'],
    ])('%s shows the error text', async (_label, answer, code) => {
      const env = await browse([fileEntry('clip.mp4')]);
      env.bridge.openMedia.mockImplementation(answer);
      await clickName('clip.mp4');
      expect(text($('#preview-modal .preview-error'))).toBe(errorText(code));
      expect($('#preview-modal video')).toBeNull();
    });

    test('signed_out closes the preview and checks the session', async () => {
      const env = await browse([fileEntry('clip.mp4')]);
      env.bridge.openMedia.mockResolvedValue(fail('signed_out'));
      env.bridge.getAppState.mockClear();
      await clickName('clip.mp4');
      expect(modal()).toBeNull();
      expect(env.bridge.getAppState).toHaveBeenCalled();
    });

    test.each([
      ['an error event', (video) => fire(video, 'error')],
      ['a clip with no picture', (video) => loaded(video, 0)],
    ])('%s says the video cannot play and keeps the Open button', async (_label, breakIt) => {
      await browse([fileEntry('clip.mp4')]);
      await clickName('clip.mp4');
      const video = player();
      await breakIt(video);
      expect($('#preview-modal video')).toBeNull();
      expect(video.hasAttribute('src')).toBe(false);
      expect(text($('#preview-modal .preview-error'))).toBe(VIDEO_ERROR);
      expect(openButton()).toBeTruthy();
    });

    test('a cloud video that cannot play says to download the file', async () => {
      await browse([], [cloudFile('gone.mov')]);
      await clickName('gone.mov');
      await fire(player(), 'error');
      expect(text($('#preview-modal .preview-error'))).toBe(SERVER_VIDEO_ERROR);
    });
  });

  describe('JPG Live Photo', () => {
    const TREE = [dirEntry('Live'), fileEntry('IMG_1.JPG'), liveEntry('IMG_1.JPG.MOV')];

    /** Opens the still and lets the image load, which starts the motion. */
    async function openStill(env) {
      await clickName('IMG_1.JPG');
      await fire($('#preview-modal img.preview-image'), 'load');
    }

    test('the row says it is a Live Photo', async () => {
      await browse(TREE);
      expect(exactRow('IMG_1.JPG').querySelector('.file-name').getAttribute('title'))
        .toBe('IMG_1.JPG — Live Photo, click to preview');
    });

    test('shows the still, then plays and stops the muted motion', async () => {
      const env = await browse(TREE);
      await openStill(env);
      expect(env.bridge.readFilePreview).toHaveBeenCalledWith(1, 'IMG_1.JPG');
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: 'Live/IMG_1.JPG.MOV', source: 'local' }],
      ]);
      expect($('#preview-modal .preview-stage > .preview-frame > img.preview-image')).toBeTruthy();
      const video = $('#preview-modal .preview-frame > video.preview-live-video');
      expect(video.getAttribute('src')).toBe(URL_A);
      expect(video.muted).toBe(true);
      expect(video.getAttribute('preload')).toBe('auto');
      expect(video.getAttribute('aria-hidden')).toBe('true');
      expect(video.controls).toBe(false);

      // Nothing to press until the clip is known to play.
      expect(motionButton()).toBeNull();
      expect(stage().classList.contains('ready')).toBe(false);
      await click(stage());
      expect(env.media.play).not.toHaveBeenCalled();

      await loaded(video);
      expect(stage().classList.contains('ready')).toBe(true);
      expect(text(motionButton())).toBe('Play motion');
      expect(motionButton().getAttribute('type')).toBe('button');
      // The HEIC note belongs to a HEIC photo only.
      expect(notes()).toEqual([]);
      expect(env.media.play).not.toHaveBeenCalled();

      await click(motionButton());
      expect(env.media.play).toHaveBeenCalledTimes(1);
      await fire(video, 'playing');
      expect(stage().classList.contains('playing')).toBe(true);
      expect(text(motionButton())).toBe('Stop');

      Object.defineProperty(video, 'paused', { value: false, configurable: true });
      env.media.pause.mockClear();
      await click(motionButton());
      expect(env.media.pause).toHaveBeenCalledTimes(1);
      expect(env.media.play).toHaveBeenCalledTimes(1);
      await fire(video, 'pause');
      expect(stage().classList.contains('playing')).toBe(false);
      expect(text(motionButton())).toBe('Play motion');

      await fire(video, 'playing');
      await fire(video, 'ended');
      expect(stage().classList.contains('playing')).toBe(false);
      expect(text(motionButton())).toBe('Play motion');

      await escape();
      expect(env.bridge.closeMedia.mock.calls).toEqual([[URL_A]]);
      expect(video.hasAttribute('src')).toBe(false);
    });

    test('a cloud-only clip of a local still comes from the cloud', async () => {
      const env = await browse([fileEntry('IMG_1.JPG')], [cloudFile('Live/IMG_1.JPG.MOV')]);
      await openStill(env);
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: 'Live/IMG_1.JPG.MOV', source: 'cloud' }],
      ]);
      expect(motion()).toBeTruthy();
    });

    test('motion that cannot play is removed and the still stays', async () => {
      const env = await browse(TREE);
      await openStill(env);
      const video = motion();
      await loaded(video);
      await fire(video, 'error');
      expect(motion()).toBeNull();
      expect(motionButton()).toBeNull();
      expect(video.hasAttribute('src')).toBe(false);
      expect(stage().classList.contains('ready')).toBe(false);
      expect(stage().classList.contains('playing')).toBe(false);
      expect(notes()).toEqual([MOTION_ERROR]);
      expect($('#preview-modal img.preview-image')).toBeTruthy();
    });

    test('a clip with no picture counts as failed', async () => {
      const env = await browse(TREE);
      await openStill(env);
      await loaded(motion(), 0);
      expect(motion()).toBeNull();
      expect(motionButton()).toBeNull();
      expect(notes()).toEqual([MOTION_ERROR]);
    });

    test('a refused clip leaves the still with a note', async () => {
      const env = await browse(TREE);
      env.bridge.openMedia.mockResolvedValue(fail('symlink_target'));
      await openStill(env);
      expect(motion()).toBeNull();
      expect(notes()).toEqual([errorText('symlink_target')]);
      expect($('#preview-modal img.preview-image')).toBeTruthy();
    });

    test('a clip address that arrives after the modal closed is released', async () => {
      const env = await browse(TREE);
      const gate = deferred();
      env.bridge.openMedia.mockReturnValue(gate.promise);
      await openStill(env);
      await escape();
      gate.resolve(ok({ url: 'cbmedia://media/late' }));
      await settle();
      expect(env.bridge.closeMedia.mock.calls).toEqual([['cbmedia://media/late']]);
      expect($('video')).toBeNull();
    });

    test('a still that loads after the modal closed asks for no clip', async () => {
      const env = await browse(TREE);
      await clickName('IMG_1.JPG');
      const img = $('#preview-modal img.preview-image');
      await escape();
      expect(modal()).toBeNull();
      await fire(img, 'load');
      expect(env.bridge.openMedia).not.toHaveBeenCalled();
      expect(env.bridge.closeMedia).not.toHaveBeenCalled();
    });

    test('a JPG with no clip has no motion', async () => {
      const env = await browse([fileEntry('IMG_3.JPG')]);
      await clickName('IMG_3.JPG');
      const img = $('#preview-modal img.preview-image');
      await fire(img, 'load');
      expect(env.bridge.openMedia).not.toHaveBeenCalled();
      expect(stage()).toBeNull();
      expect($('#preview-modal video')).toBeNull();
      expect(motionButton()).toBeNull();
    });
  });

  describe('HEIC', () => {
    const TREE = [dirEntry('Live'), fileEntry('IMG_2.HEIC'), liveEntry('IMG_2.MOV')];

    test('with no clip, a click still opens it on the PC', async () => {
      const env = await browse([fileEntry('IMG_9.HEIC')]);
      expect(exactRow('IMG_9.HEIC').querySelector('.file-preview-btn')).toBeNull();
      await clickName('IMG_9.HEIC');
      expect(env.bridge.openFile).toHaveBeenCalledWith(1, 'IMG_9.HEIC');
      expect(modal()).toBeNull();
      expect(env.bridge.openMedia).not.toHaveBeenCalled();
    });

    test('with a clip, shows the note and the motion and reads no photo bytes', async () => {
      const env = await browse(TREE);
      expect(exactRow('IMG_2.HEIC').querySelector('.file-preview-btn')).toBeTruthy();
      expect(exactRow('IMG_2.HEIC').querySelector('.file-name').getAttribute('title'))
        .toBe('IMG_2.HEIC — Live Photo, click to preview');
      await clickName('IMG_2.HEIC');
      expectNoBytesRead(env);
      expect(env.bridge.openFile).not.toHaveBeenCalled();
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: 'Live/IMG_2.MOV', source: 'local' }],
      ]);
      expect(notes()).toEqual([HEIC_NOTE]);
      expect($('#preview-modal .preview-stage.clip-only > .preview-frame > video.preview-live-video'))
        .toBeTruthy();
      expect($('#preview-modal img')).toBeNull();
      await loaded(motion());
      expect(stage().classList.contains('ready')).toBe(true);
      expect(text(motionButton())).toBe('Play motion');
      expect(notes()).toEqual([HEIC_NOTE + " This is the Live Photo's motion."]);

      await click(openButton());
      expect(env.bridge.openFile).toHaveBeenCalledWith(1, 'IMG_2.HEIC');
    });

    test('a cloud-only HEIC with a clip has no Open button', async () => {
      const env = await browse([], [cloudFile('IMG_2.HEIC'), cloudFile('Live/IMG_2.MOV')]);
      await clickName('IMG_2.HEIC');
      expect(notes()).toEqual([HEIC_NOTE]);
      expect(motion()).toBeTruthy();
      expect(openButton()).toBeNull();
      expectNoBytesRead(env);
    });

    test('the file details offer Preview when there is a clip', async () => {
      await browse(TREE);
      await click(exactRow('IMG_2.HEIC').querySelector('.file-info-btn'));
      await click($('#metadata-modal .modal-action-preview'));
      expect(notes()).toEqual([HEIC_NOTE]);
    });

    const READY_NOTE = HEIC_NOTE + " This is the Live Photo's motion.";
    const loading = () => $('#preview-modal .preview-frame > .preview-loading');
    const anyLoading = () => $('#preview-modal .preview-loading');

    test.each([
      ['a local clip', () => browse(TREE), 'Loading motion…'],
      ['a cloud-only clip', () => browse([fileEntry('IMG_2.HEIC')], [cloudFile('Live/IMG_2.MOV')]),
        'Downloading motion…'],
    ])('%s: the frame says the motion is on its way until it is ready', async (_label, open, words) => {
      const env = await open();
      const gate = deferred();
      env.bridge.openMedia.mockReturnValue(gate.promise);
      await clickName('IMG_2.HEIC');
      expect(text(loading())).toBe(words);
      expect(motion()).toBeNull();
      expect(notes()).toEqual([HEIC_NOTE]);

      // The address alone is not a picture.
      gate.resolve(ok({ url: URL_A }));
      await settle();
      expect(text(loading())).toBe(words);
      expect(notes()).toEqual([HEIC_NOTE]);

      await loaded(motion());
      expect(anyLoading()).toBeNull();
      expect(notes()).toEqual([READY_NOTE]);
    });

    test('a refused clip takes the loading text away and does not promise motion', async () => {
      const env = await browse(TREE);
      env.bridge.openMedia.mockResolvedValue(fail('symlink_target'));
      await clickName('IMG_2.HEIC');
      expect(anyLoading()).toBeNull();
      expect(notes()).toEqual([HEIC_NOTE, errorText('symlink_target')]);
    });

    test.each([
      ['an error before it is ready', (video) => fire(video, 'error')],
      ['a clip with no picture', (video) => loaded(video, 0)],
      ['an error after it is ready', async (video) => { await loaded(video); await fire(video, 'error'); }],
    ])('%s takes the loading text away and does not promise motion', async (_label, breakIt) => {
      await browse(TREE);
      await clickName('IMG_2.HEIC');
      await breakIt(motion());
      expect(motion()).toBeNull();
      expect(anyLoading()).toBeNull();
      expect(notes()).toEqual([HEIC_NOTE, MOTION_ERROR]);
    });

    test('a JPG Live Photo shows no loading text over its still', async () => {
      const env = await browse([fileEntry('IMG_1.JPG'), liveEntry('IMG_1.JPG.MOV')]);
      env.bridge.openMedia.mockReturnValue(deferred().promise);
      await clickName('IMG_1.JPG');
      await fire($('#preview-modal img.preview-image'), 'load');
      expect(env.bridge.openMedia).toHaveBeenCalled();
      expect(anyLoading()).toBeNull();
    });
  });

  describe('the same photo name in two day folders', () => {
    const day = (dir) => [
      dirEntry(dir),
      fileEntry('IMG_1.HEIC', { relativePath: dir + '/IMG_1.HEIC' }),
    ];
    const clipOf = (dir) => [
      dirEntry('Live', { relativePath: dir + '/Live' }),
      fileEntry('IMG_1.MOV', { relativePath: dir + '/Live/IMG_1.MOV' }),
    ];
    // Every folder is in the page, closed or not.
    const rowIn = (dir) => exactRow('IMG_1.HEIC', exactRow(dir).nextElementSibling);

    async function expectOwnClip(env, dir) {
      expect(rowIn(dir).querySelector('.file-name').getAttribute('title'))
        .toBe('IMG_1.HEIC — Live Photo, click to preview');
      env.bridge.openMedia.mockClear();
      await click(rowIn(dir).querySelector('.file-name'));
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: dir + '/Live/IMG_1.MOV', source: 'local' }],
      ]);
      await escape();

      env.bridge.openMedia.mockClear();
      await click(rowIn(dir).querySelector('.file-info-btn'));
      await click($('#metadata-modal .modal-action-preview'));
      expect(env.bridge.openMedia.mock.calls).toStrictEqual([
        [{ folderId: 1, path: dir + '/Live/IMG_1.MOV', source: 'local' }],
      ]);
      await escape();
      await escape();
    }

    test('each photo gets the clip of its own folder', async () => {
      const env = await browse([
        ...day('2026-01-01'), ...clipOf('2026-01-01'), ...day('2026-01-02'), ...clipOf('2026-01-02'),
      ]);
      await expectOwnClip(env, '2026-01-01');
      await expectOwnClip(env, '2026-01-02');
    });

    test.each([
      ['2026-01-01', '2026-01-02'],
      ['2026-01-02', '2026-01-01'],
    ])('with a clip in %s only, the photo in %s does not borrow it', async (withClip, without) => {
      const env = await browse([...day('2026-01-01'), ...day('2026-01-02'), ...clipOf(withClip)]);
      await expectOwnClip(env, withClip);
      env.bridge.openMedia.mockClear();
      expect(rowIn(without).querySelector('.file-preview-btn')).toBeNull();
      await click(rowIn(without).querySelector('.file-name'));
      expect(modal()).toBeNull();
      expect(env.bridge.openMedia).not.toHaveBeenCalled();
      expect(env.bridge.openFile).toHaveBeenCalledWith(1, without + '/IMG_1.HEIC');
    });
  });
});

describe('version compare', () => {
  const VERSION_ID = 10;
  const VERSION_CREATED = 1700000000000;
  const CURRENT_CREATED = 1690000000000;
  const FILE_URL = '/backup/api/folders/1/file?path=a.txt';

  const dateLabel = (ms) => dateFormat.formatDateTime(ms);
  const bytes = (value) => {
    const buf = Buffer.from(value, 'utf8');
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  };
  const bigText = (count, prefix) => Array.from(
    { length: count }, (_, i) => prefix + ' ' + i,
  ).join('\n');

  const currentFile = (extra) => ({
    id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
    created_at: CURRENT_CREATED, restored_from_version_id: null, device_name: 'My PC', ...extra,
  });
  const versionFile = (extra) => ({
    id: VERSION_ID, version: 1, sha256: 'b'.repeat(64), size: 2048, mtime_ms: 1,
    created_at: VERSION_CREATED, restored_from_version_id: null, device_name: 'Old laptop', ...extra,
  });
  const detailsFor = (overrides = {}) => {
    const current = currentFile(overrides.current);
    const version = versionFile(overrides.version);
    return { file: { current, missing_since: null }, versions: [current, version] };
  };

  const compareModal = () => [...document.querySelectorAll('.modal-overlay')]
    .find((el) => /Compare v\d+ with current/.test(text(el)));

  const versionRow = (modal, number) => {
    const badge = [...modal.querySelectorAll('.version-badge')]
      .find((b) => text(b) === 'v' + number);
    return badge && badge.closest('li');
  };

  const spanTexts = (row) => [...row.querySelectorAll('span')].map((s) => s.textContent);

  async function loadTextFile(details, name = 'a.txt') {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry(name)]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: name, status: 'done' }]));
    env.routes['GET /backup/api/folders/1/file?path=' + name] = () => http(200, details);
    await openFiles(env);
    return env;
  }

  async function openVersions(env, name = 'a.txt') {
    await click(rowFor(name).querySelector('.file-info-btn'));
    await settle();
    return $('#metadata-modal');
  }

  async function openCompare(env, name = 'a.txt') {
    const modal = await openVersions(env, name);
    await click(btnIn(versionRow(modal, 1), 'Compare'));
    return compareModal();
  }

  async function closeWithEscape() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
  }

  let savedCreate;
  let savedRevoke;
  beforeEach(() => {
    savedCreate = URL.createObjectURL;
    savedRevoke = URL.revokeObjectURL;
  });
  afterEach(() => {
    if (savedCreate) URL.createObjectURL = savedCreate;
    else delete URL.createObjectURL;
    if (savedRevoke) URL.revokeObjectURL = savedRevoke;
    else delete URL.revokeObjectURL;
    jest.restoreAllMocks();
  });

  function fakeBlobUrls() {
    let n = 0;
    const create = jest.fn(() => 'blob:compare-' + (++n));
    const revoke = jest.fn();
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
    return { create, revoke };
  }

  test('C1: only the non-current row offers Compare, and it fetches the version then the current', async () => {
    const env = await loadTextFile(detailsFor());
    const modal = await openVersions(env);

    const currentRow = versionRow(modal, 2);
    expect(currentRow.querySelector('.version-compare-btn')).toBeNull();

    const row = versionRow(modal, 1);
    const compareBtn = row.querySelector('.version-compare-btn');
    expect(compareBtn).toBeTruthy();
    expect(text(compareBtn)).toBe('Compare');
    expect(compareBtn.getAttribute('aria-label')).toBe('Compare v1 with current');
    expect(compareBtn.getAttribute('title')).toBe('Compare this version with the current one');

    await click(compareBtn);
    const calls = env.bridge.readServerPreview.mock.calls.map(([arg]) => arg);
    expect(calls).toHaveLength(2);
    const selected = calls.find((arg) => arg.versionId !== undefined);
    const current = calls.find((arg) => arg.versionId === undefined);
    expect(selected).toEqual({ folderId: 1, path: 'a.txt', versionId: VERSION_ID });
    expect(current).toEqual({ folderId: 1, path: 'a.txt' });
  });

  test('C2: a text compare renders add/del/ctx rows with both line numbers and the labels', async () => {
    const env = await loadTextFile(detailsFor());
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined
        ? 'alpha\nbeta\ngamma'
        : 'alpha\nBETA\ngamma'),
    }));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    const rows = [...modal.querySelectorAll('.diff-row')];
    const ctx = rows.find((r) => r.classList.contains('diff-ctx'));
    const del = rows.find((r) => r.classList.contains('diff-del'));
    const add = rows.find((r) => r.classList.contains('diff-add'));

    expect(ctx).toBeTruthy();
    expect(del).toBeTruthy();
    expect(add).toBeTruthy();
    const ctxSpans = spanTexts(ctx);
    expect(ctxSpans).toHaveLength(3);
    expect(ctxSpans[0]).toBe('1');
    expect(ctxSpans[1]).toBe('1');
    expect(ctxSpans[2]).toBe(' alpha');

    const delSpans = spanTexts(del);
    expect(delSpans).toHaveLength(3);
    expect(delSpans[0]).toBe('2');
    expect(delSpans[1]).not.toMatch(/\d/);
    expect(delSpans[2]).toBe('− beta');

    const addSpans = spanTexts(add);
    expect(addSpans).toHaveLength(3);
    expect(addSpans[0]).not.toMatch(/\d/);
    expect(addSpans[1]).toBe('2');
    expect(addSpans[2]).toBe('+ BETA');

    const shown = text(modal);
    expect(shown).toContain('v1 · ' + dateLabel(VERSION_CREATED) + ' · 2.0 KB');
    expect(shown).toContain('Current · ' + dateLabel(CURRENT_CREATED) + ' · 2.0 KB');

    // The line-text span keeps indentation: the rule lives in the stylesheet.
    const styles = fs.readFileSync(path.join(RENDERER, 'styles.css'), 'utf8');
    expect(styles).toMatch(/\.diff-row\s+\.diff-text\s*\{[^}]*white-space:\s*pre-wrap/);
    expect(styles).toMatch(/\.diff-row\s+\.diff-text\s*\{[^}]*tab-size:\s*4/);
  });

  test('C2: a CRLF text compare renders the same rows with no carriage returns', async () => {
    const env = await loadTextFile(detailsFor());
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined
        ? 'alpha\r\nbeta\r\ngamma\r\n'
        : 'alpha\r\nBETA\r\ngamma\r\n'),
    }));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    expect(modal.textContent).not.toContain('\r');
    const rows = [...modal.querySelectorAll('.diff-row')];
    for (const row of rows) expect(row.textContent).not.toContain('\r');
    expect(rows.some((r) => r.classList.contains('diff-del'))).toBe(true);
    expect(rows.some((r) => r.classList.contains('diff-add'))).toBe(true);
  });

  test('C3: an image compare shows two labelled img panes and revokes both URLs on close', async () => {
    const env = await loadTextFile(detailsFor(), 'photo.jpg');
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined ? 'old image' : 'new image'),
    }));
    const { revoke } = fakeBlobUrls();

    const modal = await openCompare(env, 'photo.jpg');
    expect(modal).toBeTruthy();
    expect(modal.querySelectorAll('img')).toHaveLength(2);
    const shown = text(modal);
    expect(shown).toContain('v1 · ' + dateLabel(VERSION_CREATED) + ' · 2.0 KB');
    expect(shown).toContain('Current · ' + dateLabel(CURRENT_CREATED) + ' · 2.0 KB');

    await closeWithEscape();
    expect(compareModal()).toBeUndefined();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledWith('blob:compare-1');
    expect(revoke).toHaveBeenCalledWith('blob:compare-2');
  });

  test('C4: a PDF compare shows exactly two application/pdf embeds and no frame', async () => {
    const env = await loadTextFile(detailsFor(), 'report.pdf');
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined ? '%PDF-old' : '%PDF-new'),
    }));
    fakeBlobUrls();

    const modal = await openCompare(env, 'report.pdf');
    expect(modal).toBeTruthy();
    expect(modal.querySelectorAll('embed')).toHaveLength(2);
    for (const embed of modal.querySelectorAll('embed')) {
      expect(embed.getAttribute('type')).toBe('application/pdf');
    }
    expect(modal.querySelector('iframe')).toBeNull();
    expect(document.querySelectorAll('embed')).toHaveLength(2);
  });

  test.each(['mp3', 'mp4', 'mov', 'm4v', 'zip', 'weird'])(
    'C5: a .%s compare shows the metadata table with no preview fetch at all',
    async (ext) => {
      const name = 'sample.' + ext;
      const big = 100 * 1024 * 1024;
      const env = await loadTextFile(
        detailsFor({ current: { size: big }, version: { size: big } }), name,
      );

      const modal = await openCompare(env, name);
      expect(modal).toBeTruthy();
      expect(env.bridge.readServerPreview).not.toHaveBeenCalled();
      expect(env.bridge.openMedia).not.toHaveBeenCalled();
      expect(modal.querySelectorAll('img, embed, pre, video')).toHaveLength(0);

      const shown = text(modal);
      expect(shown).toContain('Version');
      expect(shown).toContain('Date');
      expect(shown).toContain('Size');
      expect(shown).toContain('SHA-256');
      expect(shown).toContain('a'.repeat(8) + '…' + 'a'.repeat(8));
      expect(shown).toContain('b'.repeat(8) + '…' + 'b'.repeat(8));
      expect(shown).toContain('Device');
      expect(shown).not.toMatch(/too large/i);
    },
  );

  test('C6: a too_large text side falls back to the metadata table with its note', async () => {
    const env = await loadTextFile(detailsFor());
    env.bridge.readServerPreview.mockImplementation(async (arg) => (arg.versionId !== undefined
      ? { ok: false, error: { code: 'too_large' } }
      : ok({ buffer: bytes('current version') })));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    expect(text(modal)).toContain('One version is too large to compare.');
    expect(text(modal)).toContain('SHA-256');
    expect(modal.querySelectorAll('.diff-row')).toHaveLength(0);
  });

  test('C6: a too_large current side falls back to the metadata table with its note', async () => {
    const env = await loadTextFile(detailsFor());
    env.bridge.readServerPreview.mockImplementation(async (arg) => (arg.versionId === undefined
      ? { ok: false, error: { code: 'too_large' } }
      : ok({ buffer: bytes('selected version') })));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    const shown = text(modal);
    expect(shown).toContain('One version is too large to compare.');
    expect(shown).toContain('Version');
    expect(shown).toContain('Date');
    expect(shown).toContain('Size');
    expect(shown).toContain('SHA-256');
    expect(shown).toContain('Device');
    expect(shown).toContain('a'.repeat(8) + '…' + 'a'.repeat(8));
    expect(shown).toContain('b'.repeat(8) + '…' + 'b'.repeat(8));
    expect(modal.querySelectorAll('.diff-row')).toHaveLength(0);
  });

  test('C7: version_not_found shows its text in the error area', async () => {
    const env = await loadTextFile(detailsFor());
    env.bridge.readServerPreview.mockResolvedValue(fail('version_not_found'));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    expect(text(modal)).toContain('Could not find this version on the server.');
    expect(modal.querySelectorAll('.diff-row')).toHaveLength(0);
  });

  test('C7: signed_out closes the compare modal and checks the session', async () => {
    const env = await loadTextFile(detailsFor());
    const check = jest.spyOn(window.Auth, 'checkSession').mockImplementation(() => {});
    env.bridge.readServerPreview.mockResolvedValue(fail('signed_out'));

    await openCompare(env);
    expect(compareModal()).toBeUndefined();
    expect(check).toHaveBeenCalled();
  });

  test.each([
    ['the selected version', { version: { size: 4096 } }, 'v1 was cut to its first 2000 lines.'],
    ['the current version', {}, 'The current version was cut to its first 2000 lines.'],
  ])('C8: %s cut at 2000 lines shows its exact note', async (_label, overrides, message) => {
    const env = await loadTextFile(detailsFor(overrides));
    const long = bigText(2005, 'line');
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined ? long : (overrides.version ? 'short' : long)),
    }));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    expect(text(modal)).toContain(message);
  });

  test('C9: the same sha256 skips both fetches and says the content is the same', async () => {
    const env = await loadTextFile(detailsFor({ version: { sha256: 'a'.repeat(64) } }));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    expect(env.bridge.readServerPreview).not.toHaveBeenCalled();
    expect(text(modal)).toContain('These versions have the same content.');
    expect(text(modal)).toContain('SHA-256');
    expect(modal.querySelectorAll('.diff-row')).toHaveLength(0);
  });

  test('C10: each del and add block over 300 rows is capped with its own note', async () => {
    const env = await loadTextFile(detailsFor());
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined ? bigText(400, 'old') : bigText(400, 'new')),
    }));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    expect(modal.querySelectorAll('.diff-del')).toHaveLength(300);
    expect(modal.querySelectorAll('.diff-add')).toHaveLength(300);
    expect(text(modal)).toContain('− 100 more lines not shown.');
    expect(text(modal)).toContain('+ 100 more lines not shown.');
  });

  test('C10: a long unchanged run folds to first, gap and last', async () => {
    const env = await loadTextFile(detailsFor());
    const unchanged = Array.from({ length: 10 }, (_, i) => 'same ' + i);
    const oldText = ['old first'].concat(unchanged, ['old last']).join('\n');
    const newText = ['new first'].concat(unchanged, ['new last']).join('\n');
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined ? oldText : newText),
    }));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    const gaps = [...modal.querySelectorAll('.diff-gap')];
    expect(gaps).toHaveLength(1);
    expect(text(gaps[0])).toBe('⋯ 8 unchanged lines');
  });

  test('C10: a truncated diff shows the too-large note', async () => {
    const env = await loadTextFile(detailsFor());
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined ? bigText(1600, 'old') : bigText(1600, 'new')),
    }));

    const modal = await openCompare(env);
    expect(modal).toBeTruthy();
    expect(text(modal)).toContain(
      'The change is too large to show in full. Parts were left out.',
    );
  });

  test('C11: closing while the fetch is pending creates no URL and no DOM node', async () => {
    const env = await loadTextFile(detailsFor(), 'photo.jpg');
    const gateA = deferred();
    const gateB = deferred();
    env.bridge.readServerPreview
      .mockReturnValueOnce(gateA.promise)
      .mockReturnValueOnce(gateB.promise);
    const { create } = fakeBlobUrls();

    await openCompare(env, 'photo.jpg');
    expect(compareModal()).toBeTruthy();
    await closeWithEscape();

    gateA.resolve(ok({ buffer: bytes('old image') }));
    gateB.resolve(ok({ buffer: bytes('new image') }));
    await settle();

    expect(create).not.toHaveBeenCalled();
    expect(compareModal()).toBeUndefined();
    expect(document.querySelector('.diff-panes')).toBeNull();
  });

  test('C11: Files.hide() closes an open compare modal and revokes its URLs', async () => {
    const env = await loadTextFile(detailsFor(), 'photo.jpg');
    env.bridge.readServerPreview.mockImplementation(async (arg) => ok({
      buffer: bytes(arg.versionId !== undefined ? 'old image' : 'new image'),
    }));
    const { revoke } = fakeBlobUrls();

    const modal = await openCompare(env, 'photo.jpg');
    expect(modal.querySelectorAll('img')).toHaveLength(2);

    window.Files.hide();
    await settle();
    expect(compareModal()).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith('blob:compare-1');
    expect(revoke).toHaveBeenCalledWith('blob:compare-2');
  });

  test('C11: a late fetch from a closed compare cannot render into the newer one', async () => {
    const env = await loadTextFile(detailsFor(), 'photo.jpg');
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let call = 0;
    env.bridge.readServerPreview.mockImplementation(() => gates[call++].promise);
    const { create } = fakeBlobUrls();

    // A: opened, then closed while both of its fetches are pending.
    await openCompare(env, 'photo.jpg');
    await closeWithEscape();

    // B: opened after A closed.
    for (const el of [...document.querySelectorAll('#metadata-modal')]) el.remove();
    const modalB = await openCompare(env, 'photo.jpg');
    expect(modalB).toBeTruthy();

    gates[2].resolve(ok({ buffer: bytes('B old') }));
    gates[3].resolve(ok({ buffer: bytes('B new') }));
    await settle();
    expect(modalB.querySelectorAll('img')).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(2);

    // A's late results must leave B's modal untouched and create no URL.
    gates[0].resolve(ok({ buffer: bytes('A old') }));
    gates[1].resolve(ok({ buffer: bytes('A new') }));
    await settle();
    expect(document.body.contains(modalB)).toBe(true);
    expect(modalB.querySelectorAll('img')).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(2);
  });
});

describe('version history subgrid', () => {
  const FILE_URL = '/backup/api/folders/1/file?path=a.txt';
  const CURRENT = {
    id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
    created_at: 1, restored_from_version_id: null, device_name: 'PC',
  };
  const version = (id, number, extra) => ({
    id, version: number, sha256: 'b'.repeat(64), size: 2048, mtime_ms: 1,
    created_at: 1700000000000, restored_from_version_id: null, device_name: 'PC', ...extra,
  });
  const detailsFor = (versions) => ({ file: { current: CURRENT, missing_since: null }, versions });

  async function openVersions(versions) {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
    env.routes['GET ' + FILE_URL] = () => http(200, detailsFor(versions));
    await openFiles(env);
    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    await settle();
    return { env, modal: $('#metadata-modal') };
  }

  const versionRow = (modal, number) => {
    const badge = [...modal.querySelectorAll('.version-badge')].find((b) => text(b) === 'v' + number);
    return badge && badge.closest('li');
  };

  const messageRow = (modal, label) => [...modal.querySelectorAll('.backup-history-list li')]
    .find((li) => text(li) === label);

  test('V1: a version row is one list-row item with pinned direct-child spans', async () => {
    const { modal } = await openVersions([
      version(11, 2),
      version(10, 1, { restored_from_version_id: 11 }),
    ]);
    const row = versionRow(modal, 1);
    expect(row).toBeTruthy();
    expect([...row.children].every((el) => el.tagName === 'SPAN')).toBe(true);
    expect(childClasses(row)).toEqual([
      'version-badge',
      'backup-history-item-date',
      'backup-history-item-size',
      'version-device',
      'version-provenance',
      'version-actions',
    ]);
    expect(row.querySelector('.version-meta')).toBeNull();
    expect(row.classList.contains('list-row')).toBe(true);
    expect(row.classList.contains('grid-span')).toBe(false);
  });

  test('V2: without a device or provenance, actions are still last after date then size', async () => {
    const { modal } = await openVersions([
      version(11, 2),
      version(10, 1, { device_name: null }),
    ]);
    const row = versionRow(modal, 1);
    expect(row).toBeTruthy();
    expect(childClasses(row)).toEqual([
      'version-badge',
      'backup-history-item-date',
      'backup-history-item-size',
      'version-actions',
    ]);
    expect(row.querySelector('.version-device')).toBeNull();
    expect(row.querySelector('.version-provenance')).toBeNull();
    expect(row.lastElementChild.className).toBe('version-actions');
    const classes = childClasses(row);
    expect(classes.indexOf('backup-history-item-date'))
      .toBeLessThan(classes.indexOf('backup-history-item-size'));
  });

  test('V3: the Refreshing row is a spanning list row', async () => {
    const { env, modal } = await openVersions([version(11, 2), version(10, 1)]);
    const gate = deferred();
    env.routes['GET ' + FILE_URL] = () => gate.promise;
    await click(btnIn(versionRow(modal, 1), 'Restore'));

    const row = messageRow(modal, 'Refreshing…');
    expect(row).toBeTruthy();
    expect(row.classList.contains('list-row')).toBe(true);
    expect(row.classList.contains('grid-span')).toBe(true);

    gate.resolve(http(200, detailsFor([version(11, 2)])));
    await settle();
  });

  test('V3b: the failed reload row is a spanning list row', async () => {
    const { env, modal } = await openVersions([version(11, 2), version(10, 1)]);
    env.routes['GET ' + FILE_URL] = () => http(500, {});
    await click(btnIn(versionRow(modal, 1), 'Restore'));

    const row = messageRow(modal, 'Could not load versions.');
    expect(row).toBeTruthy();
    expect(row.classList.contains('list-row')).toBe(true);
    expect(row.classList.contains('grid-span')).toBe(true);
  });

  test('V4: the two-class rule overrides the one-class rule at higher specificity', () => {
    const style = document.createElement('style');
    style.textContent = '.list-row{display:grid}.list-row.grid-span{display:flex}';
    document.head.appendChild(style);
    const plain = document.createElement('li');
    plain.className = 'list-row';
    const span = document.createElement('li');
    span.className = 'list-row grid-span';
    document.body.appendChild(plain);
    document.body.appendChild(span);
    try {
      expect(getComputedStyle(plain).display).toBe('grid');
      expect(getComputedStyle(span).display).toBe('flex');
    } finally {
      style.remove();
      plain.remove();
      span.remove();
    }
  });

  test('V5: the stylesheet declares the shared grid and the pinned areas', () => {
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(
      /\.backup-history-list\s*\{[^}]*grid-template-columns\s*:\s*auto\s+auto\s+auto\s+minmax\(\s*0\s*,\s*1fr\s*\)/,
    );
    expect(styles).toMatch(/\.list-row\s*\{[^}]*grid-template-columns\s*:\s*subgrid/);
    expect(styles).toMatch(/\.list-row\.grid-span\s*\{[^}]*display\s*:\s*flex/);
    expect(styles).toMatch(/\.version-actions\s*\{[^}]*grid-area\s*:\s*3\s*\/\s*1\s*\/\s*4\s*\/\s*5/);
  });

  test('V6: a row found by its badge is an LI with a badge and a Restore button', async () => {
    const { modal } = await openVersions([version(11, 2), version(10, 1)]);
    const row = versionRow(modal, 1);
    expect(row).toBeTruthy();
    expect(row.tagName).toBe('LI');
    expect(row.querySelector('.version-badge')).toBeTruthy();
    expect(btnIn(row, 'Restore')).toBeTruthy();
    expect(row.classList.contains('list-row')).toBe(true);
  });

  test('V7: the current row is marked Current and offers no Restore or Compare', async () => {
    const { modal } = await openVersions([version(11, 2), version(10, 1)]);
    const row = versionRow(modal, 2);
    const group = row.querySelector('.version-badge-group');
    expect(group).toBeTruthy();
    expect(childClasses(row)).toEqual([
      'version-badge-group',
      'backup-history-item-date',
      'backup-history-item-size',
      'version-device',
      'version-actions',
    ]);
    expect(childClasses(group)).toEqual(['version-badge', 'version-current']);
    const badge = group.querySelector('.version-badge');
    expect(text(badge)).toBe('v2');
    const pill = group.querySelector('.version-current');
    expect(pill.tagName).toBe('SPAN');
    expect(text(pill)).toBe('Current');
    expect(pill.getAttribute('title'))
      .toBe("This is the file's current version — the newest backup");
    expect(row.querySelector('.version-restore-btn')).toBeNull();
    expect(row.querySelector('.version-compare-btn')).toBeNull();
    expect(btnIn(row, 'Move to bin')).toBeTruthy();
    expect(btnIn(row, 'Preview')).toBeTruthy();

    const old = versionRow(modal, 1);
    expect(old.querySelector('.version-current')).toBeNull();
    expect(childClasses(old)).toEqual([
      'version-badge',
      'backup-history-item-date',
      'backup-history-item-size',
      'version-device',
      'version-actions',
    ]);
    expect(btnIn(old, 'Restore')).toBeTruthy();
    expect(btnIn(old, 'Compare')).toBeTruthy();
    expect(btnIn(old, 'Move to bin')).toBeTruthy();
  });

  test('V7b: the current row keeps its provenance note beside the pill', async () => {
    const { modal } = await openVersions([
      version(11, 2, { restored_from_version_id: 10 }),
      version(10, 1),
    ]);
    const row = versionRow(modal, 2);
    expect(row.querySelector('.version-current')).toBeTruthy();
    const prov = row.querySelector('.version-provenance');
    expect(prov).toBeTruthy();
    expect(text(prov)).toBe('restored from v1');
  });

  test('V8: the stylesheet pins the badge group, the pill and the light success token', () => {
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(
      /\.backup-history-item\s*>\s*\.version-badge-group\s*\{[^}]*grid-area\s*:\s*1\s*\/\s*1/,
    );
    expect(styles).toMatch(/\.version-current\s*\{[^}]*color\s*:\s*var\(--color-success\)/);
    expect(styles).toMatch(/\.version-current\s*\{[^}]*white-space\s*:\s*nowrap/);
    expect(styles).toMatch(/html\[data-theme="light"\]\s*\{[^}]*--color-success\s*:\s*#047857/);
  });

  test('V9: without a current version no row is marked and every row offers Restore', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
    env.routes['GET ' + FILE_URL] = () => http(200, {
      file: { current: null, missing_since: null },
      versions: [version(11, 2), version(10, 1)],
    });
    await openFiles(env);
    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    await settle();
    const modal = $('#metadata-modal');
    expect(modal.querySelectorAll('.version-current')).toHaveLength(0);
    expect(btnIn(versionRow(modal, 2), 'Restore')).toBeTruthy();
    expect(btnIn(versionRow(modal, 1), 'Restore')).toBeTruthy();
  });
});

describe('file tree subgrid', () => {
  // photos/a.png, photos/raw/b.jpg, notes.txt — two levels of nesting.
  const nestedEntries = () => entriesResponse([
    dirEntry('photos'),
    fileEntry('a.png', { relativePath: 'photos/a.png' }),
    dirEntry('raw', { relativePath: 'photos/raw' }),
    fileEntry('b.jpg', { relativePath: 'photos/raw/b.jpg' }),
    fileEntry('notes.txt'),
  ]);

  const expectSpanningRow = (el) => {
    expect(el).toBeTruthy();
    expect(el.classList.contains('list-row')).toBe(true);
    expect(el.classList.contains('grid-span')).toBe(true);
  };

  test('S1: every row is a direct list/tree child and carries list-row', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(nestedEntries());
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    await click(rowFor('photos').querySelector('.tree-toggle'));
    await click(rowFor('raw').querySelector('.tree-toggle'));

    const listEl = $('#file-list');
    const rows = [...document.querySelectorAll('#file-list .file-item')];
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.tagName).toBe('LI');
      expect(row.classList.contains('list-row')).toBe(true);
      const parent = row.parentElement;
      expect(parent === listEl || parent.classList.contains('tree-children')).toBe(true);
    }

    const expanded = [...document.querySelectorAll('.tree-children:not(.hidden)')];
    expect(expanded.length).toBeGreaterThanOrEqual(2);
    for (const children of expanded) {
      for (const child of children.children) {
        expect(
          child.classList.contains('file-item') || child.classList.contains('tree-children'),
        ).toBe(true);
      }
    }
  });

  test('S2a: skeleton rows are spanning list rows', async () => {
    const env = load({});
    const gate = deferred();
    env.bridge.readDirectory.mockReturnValue(gate.promise);
    const shown = window.Files.show(1, '/home/u/Docs');
    await settle();

    const rows = [...document.querySelectorAll('#file-list .skeleton-row')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expectSpanningRow(row);

    gate.resolve(entriesResponse([]));
    await shown;
  });

  test('S2b: the empty-folder row is a spanning list row', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([]));
    await openFiles(env);

    const row = $('#file-list .file-item');
    expect(text(row)).toContain('Empty folder');
    expectSpanningRow(row);
  });

  test('S2c: the folder-unavailable row is a spanning list row', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(fail('unavailable'));
    await openFiles(env);

    const row = $('#file-list .file-item');
    expect(text(row)).toContain('Folder is not available.');
    expectSpanningRow(row);
  });

  test('S2d: the render-error row is a spanning list row', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      fileEntry('bad', { relativePath: 0 }),
    ]));
    await openFiles(env);

    const row = $('#file-list .file-item');
    expect(text(row)).toContain('Something went wrong rendering the file list');
    expectSpanningRow(row);
  });

  test('S2e: the search-empty row is a spanning list row', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    const input = $('#file-search-input');
    input.value = 'zzz';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const row = $('#file-list .file-item');
    expect(row.querySelector('.file-search-empty')).toBeTruthy();
    expectSpanningRow(row);
  });

  test('S3: a file row is a grid item and a spanning row keeps its flex layout', () => {
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(/\.list-row\s*\{[^}]*display\s*:\s*grid/);
    expect(styles).toMatch(/\.list-row\.grid-span\s*\{[^}]*display\s*:\s*flex/);
  });

  test('S4: the stylesheet declares the tracks, the nested subgrid and the 600 px stack', () => {
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(/\.file-list\s*\{[^}]*display\s*:\s*grid/);
    expect(styles).toMatch(
      /\.file-list\s*\{[^}]*grid-template-columns\s*:[^;}]*minmax\(\s*0\s*,\s*1fr\s*\)/,
    );
    // The base gap between the list's tracks.
    expect(styles).toMatch(/\.file-list\s*\{[^}]*column-gap\s*:\s*10px\s*[;}]/);
    // A row's own gap is the only row spacing left when the columns stack at 600 px.
    expect(styles).toMatch(/\.file-item\s*\{[^}]*\bgap\s*:\s*10px\s*[;}]/);
    expect(styles).toMatch(/\.list-row\s*\{[^}]*grid-template-columns\s*:\s*subgrid/);
    expect(styles).toMatch(/\.tree-children\s*\{[^}]*grid-column\s*:\s*1\s*\/\s*-1/);
    expect(styles).toMatch(/\.tree-children\s*\{[^}]*grid-template-columns\s*:\s*subgrid/);

    // Each row child is pinned to its own track in the wide layout.
    expect(styles).toMatch(/\.file-item\s*>\s*\.tree-toggle[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*1/);
    expect(styles).toMatch(/\.file-item\s*>\s*\.file-indent[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*1/);
    expect(styles).toMatch(/\.file-item\s*>\s*\.file-icon[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*2/);
    expect(styles).toMatch(/\.file-item\s*>\s*\.file-name[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*3/);
    expect(styles).toMatch(/\.file-item\s*>\s*\.file-meta[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*4/);
    expect(styles).toMatch(/\.file-item\s*>\s*\.file-actions[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*5/);

    const found = mediaBlocksOf(styles).find((b) => b.body.includes('.file-item'));
    expect(found).toBeTruthy();
    const block = found.body;
    // Exactly three tracks: the trailing auto tracks drop out when stacked.
    expect(block).toMatch(
      /\.file-list\s*\{[^}]*grid-template-columns\s*:\s*20px\s+20px\s+minmax\(\s*0\s*,\s*1fr\s*\)\s*[;}]/,
    );
    expect(block).toMatch(/\.file-item\s*>\s*\.file-meta[^{]*\{[^}]*grid-area\s*:\s*2\s*\/\s*3/);
    expect(block).toMatch(
      /\.file-item\s*>\s*\.file-actions[^{]*\{[^}]*grid-area\s*:\s*3\s*\/\s*1\s*\/\s*4\s*\/\s*4/,
    );

    // The media rule and the base pins are both 0,2,0, so source order decides:
    // the narrow-screen block must come after the base pins it overrides.
    const mediaAt = found.start;
    const metaPinAt = styles.search(/\.file-item\s*>\s*\.file-meta[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*4/);
    const actionsPinAt = styles.search(
      /\.file-item\s*>\s*\.file-actions[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*5/,
    );
    expect(metaPinAt).toBeGreaterThanOrEqual(0);
    expect(actionsPinAt).toBeGreaterThanOrEqual(0);
    expect(mediaAt).toBeGreaterThan(metaPinAt);
    expect(mediaAt).toBeGreaterThan(actionsPinAt);
  });

  test('S4b: the stylesheet declares the chevron box, right-aligned tooltips and the 400 px title/search stack', () => {
    const styles = sourceOf('styles.css');

    // The tree chevron is a 20px box in full text colour, not muted.
    const treeToggle = /\.tree-toggle\s*\{([^}]*)\}/.exec(styles);
    expect(treeToggle).toBeTruthy();
    expect(treeToggle[1]).toMatch(/color\s*:\s*var\(--color-text\)/);
    expect(treeToggle[1]).toMatch(/width\s*:\s*20px/);
    expect(treeToggle[1]).toMatch(/height\s*:\s*20px/);
    expect(treeToggle[1]).not.toMatch(/var\(--color-muted\)/);

    // Tooltips on the row's last columns align to the right edge instead of
    // spilling past the list.
    const actionTooltip = /\.file-actions\s+\[data-tooltip\]::after\s*\{([^}]*)\}/.exec(styles);
    expect(actionTooltip).toBeTruthy();
    expect(actionTooltip[1]).toMatch(/left\s*:\s*auto/);
    expect(actionTooltip[1]).toMatch(/right\s*:\s*0\b/);
    expect(actionTooltip[1]).toMatch(/transform\s*:\s*none/);

    // At 400 px and below the folder title row and the search box each take a
    // full line, and the rule sits after the base .file-search-wrap rule so
    // the cascade lets it win.
    const narrow400 = mediaBlocksOf(styles, 400);
    const hasSearch = (b) => /\.file-search-wrap\s*\{[^}]*flex\s*:\s*1\s+1\s+100%/.test(b.body);
    const hasArea = (b) => /\.file-browser-header\s+\.breadcrumb-area\s*\{[^}]*flex\s*:\s*1\s+1\s+100%/.test(b.body);
    expect(narrow400.some(hasSearch)).toBe(true);
    expect(narrow400.some(hasArea)).toBe(true);
    const folderNarrow = narrow400.find((b) => hasSearch(b) && hasArea(b));
    expect(folderNarrow).toBeTruthy();
    const baseSearchAt = styles.search(/\.file-search-wrap\s*\{/);
    expect(baseSearchAt).toBeGreaterThanOrEqual(0);
    expect(folderNarrow.start).toBeGreaterThan(baseSearchAt);
  });

  test('S5: the folder name is keyboard operable — click, Enter and Space all open the folder', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(nestedEntries());
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    // renderView() rebuilds the list on every navigation: re-query before
    // each dispatch, never reuse a span a navigation has detached.
    const nameNow = () => rowFor('photos').querySelector('.file-name.folder-link');
    const breadcrumb = () => [...document.querySelectorAll('#breadcrumb .breadcrumb-seg')]
      .map((s) => s.textContent);

    const name = nameNow();
    expect(name.getAttribute('role')).toBe('button');
    expect(name.getAttribute('tabindex')).toBe('0');
    // Ring premise: the DR-16 rule keys on [tabindex].
    expect(sourceOf('styles.css')).toMatch(/\[tabindex\]\s*:focus-visible/);

    // Click still opens.
    await click(name);
    expect(breadcrumb()).toContain('photos');
    expect(rowFor('a.png')).toBeTruthy();
    expect(rowFor('notes.txt')).toBeFalsy();

    // Enter opens: back to the root view, then a keydown on the FRESH
    // span. A cancelable dispatch that was preventDefault'ed returns false.
    await click($('.breadcrumb-root'));
    const enterEl = nameNow();
    expect(
      enterEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
    ).toBe(false);
    await settle();
    expect(breadcrumb()).toContain('photos');
    expect(rowFor('a.png')).toBeTruthy();

    // Space opens deeper: from inside photos, the fresh raw row's keydown.
    const rawEl = rowFor('raw').querySelector('.file-name.folder-link');
    expect(
      rawEl.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })),
    ).toBe(false);
    await settle();
    expect(breadcrumb()).toContain('raw');
    expect(rowFor('b.jpg')).toBeTruthy();
  });

  test('S6: an intermediate folder node with no entry gets no button role or key handler', async () => {
    const env = load({});
    // `x` is only a path segment: no entry names it, but it is a directory
    // row because it has a child. The role/tabindex/keydown all hang off
    // `if (entry)`, so this node must stay a plain span.
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      fileEntry('y.txt', { relativePath: 'x/y.txt' }),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    const name = rowFor('x').querySelector('.file-name.folder-link');
    expect(name.getAttribute('role')).toBeNull();
    expect(name.getAttribute('tabindex')).toBeNull();

    const breadcrumb = () => [...document.querySelectorAll('#breadcrumb .breadcrumb-seg')]
      .map((s) => s.textContent);
    const before = breadcrumb();
    // With no listener to preventDefault, the cancelable dispatch returns true
    // and nothing navigates.
    expect(
      name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
    ).toBe(true);
    await settle();
    expect(breadcrumb()).toEqual(before);
    expect(rowFor('x')).toBeTruthy();
  });
});

describe('per-file skip in the file browser', () => {
  const SKIP = 'Skip this file in backups';
  const INCLUDE = 'Include in backups';
  const LIMIT_TEXT = 'Too many skipped files in this folder. Include some first.';
  const NORMAL_DELETE_WARNING = 'This file was on a computer at the last backup. The next backup will '
    + 'copy it again unless you delete it there too.';
  const SKIP_DELETE_WARNING = 'This file is skipped in backups on this PC, so the next backup from this '
    + 'PC will not copy it again.';
  const FILE_URL = '/backup/api/folders/1/file?path=a.txt';
  const details = (missingSince = null) => ({
    file: {
      current: {
        id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
        created_at: 1, restored_from_version_id: null, device_name: 'PC',
      },
      missing_since: missingSince,
    },
    versions: [],
  });

  async function openMenu(name) {
    const row = rowFor(name);
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
    await settle();
    return document.getElementById('file-context-menu');
  }

  test('K1: a new file offers Skip, and the reload shows the skipped state', async () => {
    const env = load({});
    let skipped = false;
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('new.txt')]));
    env.bridge.localStatus.mockImplementation(async () => (skipped
      ? statusesResponse([], [], { skippedPaths: ['new.txt'] })
      : statusesResponse([{ path: 'new.txt', status: 'new' }])));
    env.bridge.setSkipFile.mockImplementation(async (_id, _path, value) => {
      skipped = value;
      return ok({});
    });
    await openFiles(env);

    const menu = await openMenu('new.txt');
    expect(text(menu)).toContain(SKIP);
    const before = env.bridge.localStatus.mock.calls.length;
    await click(btnIn(menu, SKIP));

    expect(env.bridge.setSkipFile).toHaveBeenCalledWith(1, 'new.txt', true);
    expect(env.bridge.localStatus.mock.calls.length).toBeGreaterThan(before);
    expect(rowFor('new.txt').classList.contains('skipped-file')).toBe(true);
    const skippedBadge = badge('new.txt', 'Skipped');
    expectStatusMark(skippedBadge, 'skipped', 'Skipped', 'circle-slash');
  });

  test('K2: a skipped row offers Include, and the reload restores its status', async () => {
    const env = load({});
    let skipped = true;
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockImplementation(async () => (skipped
      ? statusesResponse([], [], { skippedPaths: ['a.txt'] })
      : statusesResponse([{ path: 'a.txt', status: 'done' }])));
    env.bridge.setSkipFile.mockImplementation(async (_id, _path, value) => {
      skipped = value;
      return ok({});
    });
    await openFiles(env);
    expect(rowFor('a.txt').classList.contains('skipped-file')).toBe(true);

    const menu = await openMenu('a.txt');
    expect(text(menu)).toContain(INCLUDE);
    await click(btnIn(menu, INCLUDE));

    expect(env.bridge.setSkipFile).toHaveBeenCalledWith(1, 'a.txt', false);
    expect(rowFor('a.txt').classList.contains('skipped-file')).toBe(false);
    const doneBadge = badge('a.txt', 'Backed up');
    expectStatusMark(doneBadge, 'done', 'Backed up', 'circle-check');
  });

  test('K3: skip_limit_reached shows the limit toast and keeps the old state', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('new.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'new.txt', status: 'new' }]));
    env.bridge.setSkipFile.mockResolvedValue(fail('skip_limit_reached'));
    await openFiles(env);
    const calls = env.bridge.localStatus.mock.calls.length;

    const menu = await openMenu('new.txt');
    await click(btnIn(menu, SKIP));

    expect(env.toast.mock.calls).toContainEqual([LIMIT_TEXT, 'error']);
    expect(env.toast.mock.calls).not.toContainEqual(['Could not save the skip setting.', 'error']);
    expect(env.bridge.localStatus.mock.calls.length).toBe(calls);
    expect(rowFor('new.txt').classList.contains('skipped-file')).toBe(false);
    expect(badge('new.txt', 'Not backed up')).toBeTruthy();
  });

  test('K4: no menu on a neverBackedUp, link or directory row, and no skip item on a plain cloud row', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      fileEntry('new.txt', { neverBackedUp: true }),
      fileEntry('link', { link: true }),
      { name: 'dir', relativePath: 'dir', isDirectory: true, size: 0, modified: 0 },
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], [
      { path: 'gone.txt', missing_since: 1, current: { size: 1, mtime_ms: 1 } },
    ]));
    await openFiles(env);

    for (const name of ['new.txt', 'link', 'dir']) {
      const menu = await openMenu(name);
      expect(menu).toBeNull();
      const stale = document.getElementById('file-context-menu');
      if (stale) stale.remove();
    }

    const menu = await openMenu('gone.txt');
    const shown = menu ? text(menu) : '';
    expect(shown).not.toContain(SKIP);
    expect(shown).not.toContain(INCLUDE);
  });

  test('K5: the metadata modal shows Skipped for a skipped file', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], [], { skippedPaths: ['a.txt'] }));
    await openFiles(env);

    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    expect(backupRow($('#metadata-modal'))).toBe('Skipped');
  });

  test('K6: a skipped cloud-only row offers Include and Delete, and shows Skipped', async () => {
    const env = load({});
    let skipped = true;
    const cloudOnly = [{ path: 'gone/doc.pdf', missing_since: 1, current: { size: 12345, mtime_ms: 12 } }];
    env.bridge.localStatus.mockImplementation(async () => statusesResponse([], cloudOnly, {
      skippedPaths: skipped ? ['gone/doc.pdf'] : [],
    }));
    env.bridge.setSkipFile.mockImplementation(async (_id, _path, value) => {
      skipped = value;
      return ok({});
    });
    await openFiles(env);

    const row = rowFor('doc.pdf');
    expect(row.classList.contains('skipped-file')).toBe(true);
    expect(text(row.querySelector('.file-status-text'))).toBe('Skipped');
    const menu = await openMenu('doc.pdf');
    expect(text(menu)).toContain(INCLUDE);
    expect(text(menu)).toContain('Delete cloud backup');
    expect(text(menu)).not.toContain(SKIP);

    await click(rowFor('doc.pdf').querySelector('.file-info-btn'));
    const modalText = text($('#metadata-modal'));
    expect(modalText).toContain('Skipped');
    expect(modalText).not.toContain('Cloud only — not present locally');

    const again = await openMenu('doc.pdf');
    await click(btnIn(again, INCLUDE));
    expect(env.bridge.setSkipFile).toHaveBeenCalledWith(1, 'gone/doc.pdf', false);
  });

  test('K7: Delete is offered on a skipped row, with the skip-aware confirm', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], [], { skippedPaths: ['a.txt'] }));
    env.routes['GET ' + FILE_URL] = () => http(404, { error: 'not found' });
    await openFiles(env);

    let menu = await openMenu('a.txt');
    expect(text(menu)).toContain('Delete cloud backup');
    await click(btnIn(menu, 'Delete cloud backup'));
    expect(toasts(env)).toContain('Could not load the file details.');
    expect(deletes(env)).toEqual([]);

    env.routes['GET ' + FILE_URL] = () => http(200, details(null));
    window.confirm.mockReturnValue(false);
    menu = await openMenu('a.txt');
    await click(btnIn(menu, 'Delete cloud backup'));
    const confirmText = window.confirm.mock.calls[0][0];
    expect(confirmText).toContain(SKIP_DELETE_WARNING);
    expect(confirmText).not.toContain('will copy it again unless');

    const plain = load({});
    plain.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    plain.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
    plain.routes['GET ' + FILE_URL] = () => http(200, details(null));
    await openFiles(plain);
    window.confirm.mockReturnValue(false);
    const plainMenu = await openMenu('a.txt');
    await click(btnIn(plainMenu, 'Delete cloud backup'));
    const plainConfirm = window.confirm.mock.calls[0][0];
    expect(plainConfirm).toContain(NORMAL_DELETE_WARNING);
    expect(plainConfirm).not.toContain(SKIP_DELETE_WARNING);
  });
});

describe('directories in the file browser', () => {
  test('D0: a neverBackedUp directory row shows no status even when one exists', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      dirEntry('x', { neverBackedUp: true }),
    ]));
    // A status for the same path must not put a mark on an ignored directory.
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'x', status: 'done' }]));
    await openFiles(env);

    const row = rowFor('x');
    expect(text(row)).toContain('📁');
    expect(row.querySelector('.backup-status')).toBeNull();
  });

  test('D1: a done directory row shows a tick', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([dirEntry('photos')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'photos', status: 'done' }]));
    await openFiles(env);

    const tick = badge('photos', 'Folder backed up');
    expectStatusMark(tick, 'done', 'Folder backed up', 'circle-check');
  });

  test('D2: a directory without status shows the empty circle', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([dirEntry('photos')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    const circle = badge('photos', 'Folder not backed up yet');
    expectStatusMark(circle, 'local-only', 'Folder not backed up yet', 'circle');
    expect(badge('photos', 'Folder backed up')).toBeNull();
  });

  test('D2b: an outdated child makes the folder row outdated', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      dirEntry('notes'), fileEntry('notes/todo.md'), fileEntry('notes/done.md'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([
      { path: 'notes', status: 'done' },
      { path: 'notes/todo.md', status: 'outdated' },
      { path: 'notes/done.md', status: 'done' },
    ]));
    await openFiles(env);

    const mark = badge('notes', 'Folder has changes not backed up');
    expectStatusMark(mark, 'outdated', 'Folder has changes not backed up', 'arrow-up');
    expect(badge('notes', 'Folder backed up')).toBeNull();
  });

  test('D2c: a new child makes the folder row new, even next to an outdated one', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      dirEntry('notes'), fileEntry('notes/todo.md'), fileEntry('notes/new.md'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([
      { path: 'notes', status: 'done' },
      { path: 'notes/todo.md', status: 'outdated' },
      { path: 'notes/new.md', status: 'new' },
    ]));
    await openFiles(env);

    const mark = badge('notes', 'Folder not backed up yet');
    expectStatusMark(mark, 'local-only', 'Folder not backed up yet', 'circle');
    expect(badge('notes', 'Folder has changes not backed up')).toBeNull();
  });

  test('D2d: all done children keep the folder row backed up', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      dirEntry('notes'),
      fileEntry('notes/todo.md'),
      fileEntry('notes/long name with spaces.doc.txt'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([
      { path: 'notes', status: 'done' },
      { path: 'notes/todo.md', status: 'done' },
      { path: 'notes/long name with spaces.doc.txt', status: 'done' },
    ]));
    await openFiles(env);

    const mark = badge('notes', 'Folder backed up');
    expectStatusMark(mark, 'done', 'Folder backed up', 'circle-check');
    expect(badge('notes', 'Folder not backed up yet')).toBeNull();
  });

  test('D2e: a skipped descendant does not make the folder row unbacked', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      dirEntry('notes'), fileEntry('notes/secret.txt'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse(
      [{ path: 'notes', status: 'done' }], [], { skippedPaths: ['notes/secret.txt'] },
    ));
    await openFiles(env);

    const mark = badge('notes', 'Folder backed up');
    expectStatusMark(mark, 'done', 'Folder backed up', 'circle-check');
    expect(badge('notes', 'Folder not backed up yet')).toBeNull();
  });

  test('D2f: a cloud-only descendant counts as backed up', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([dirEntry('notes')]));
    // No live dir row for notes: its only content is already in the cloud.
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], [
      { path: 'notes/cloud.pdf', current: { size: 1, mtime_ms: 1 } },
    ]));
    await openFiles(env);

    const mark = badge('notes', 'Folder backed up');
    expectStatusMark(mark, 'done', 'Folder backed up', 'circle-check');
    expect(badge('notes', 'Folder not backed up yet')).toBeNull();
  });

  test('D2g: a sibling with a common prefix is not counted', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      dirEntry('notes'), fileEntry('notes/todo.md'),
      dirEntry('notes2'), fileEntry('notes2/todo.md'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([
      { path: 'notes', status: 'done' },
      { path: 'notes/todo.md', status: 'done' },
      { path: 'notes2', status: 'done' },
      { path: 'notes2/todo.md', status: 'new' },
    ]));
    await openFiles(env);

    const mark = badge('notes', 'Folder backed up');
    expectStatusMark(mark, 'done', 'Folder backed up', 'circle-check');
    expect(badge('notes', 'Folder not backed up yet')).toBeNull();
  });

  test('D3: the metadata modal shows Backed up for a done directory', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([dirEntry('photos')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'photos', status: 'done' }]));
    await openFiles(env);

    await click(rowFor('photos').querySelector('.file-info-btn'));
    expect(backupRow($('#metadata-modal'))).toBe('Backed up ✓');
  });

  test('D3a: the metadata modal for a directory uses the aggregate status', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      dirEntry('notes'), fileEntry('notes/todo.md'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([
      { path: 'notes', status: 'done' },
      { path: 'notes/todo.md', status: 'outdated' },
    ]));
    await openFiles(env);

    await click(rowFor('notes').querySelector('.file-info-btn'));
    expect(backupRow($('#metadata-modal'))).toBe('Changed since last backup');
  });

  test('D4: the metadata modal shows Not backed up for a directory without status', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([dirEntry('photos')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    await click(rowFor('photos').querySelector('.file-info-btn'));
    expect(backupRow($('#metadata-modal'))).toBe('Not backed up');
  });
});

describe('history on before_id paging', () => {
  const item = (i, extra) => ({
    path: 'docs/file-' + i + '.txt',
    folder_name: 'Docs',
    created_at: 1700000000000,
    size: 10,
    version: 2,
    version_id: 1000 - i,
    device_name: 'PC',
    restored_from_version_id: null,
    ...extra,
  });

  async function openHistory() {
    await window.History.show();
    await settle();
  }

  test('H1: rows use path/created_at/device_name and page two passes before_id', async () => {
    const env = load({});
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [{ id: 3, name: 'Docs' }] });
    // LOGIC-4: a fixed, distinctive ms value proves the time cell reads created_at.
    const createdAt = 1609459200000; // 2021-01-01T00:00:00Z
    const items = Array.from({ length: 50 }, (_, i) => (i === 0
      ? item(i, { created_at: createdAt, restored_from_version_id: 999 })
      : item(i)));
    env.routes['GET /backup/api/history?limit=50'] = () => http(200, { items });
    env.routes['GET /backup/api/history?before_id=951&limit=50'] = () => http(200, { items: [item(50)] });
    await openHistory();

    const list = $('#history-list');
    expect(text(list)).toContain('file-0.txt');
    expect(text(list)).toContain('PC');
    expect(text(list)).toContain('v2');
    expect(list.firstElementChild.classList.contains('history-header-row')).toBe(true);
    const historyRows = [...list.querySelectorAll('.history-item')];
    const first = historyRows[0];
    expect(first.querySelector('.history-item-event').textContent).toBe('Restore');
    expect(historyRows[1].querySelector('.history-item-event').textContent).toBe('Backup');
    const badge = first.querySelector('.history-item-version');
    expect(badge.getAttribute('title'))
      .toBe('This version was created by restoring a previous version');

    const time = first.querySelector('.history-item-time');
    expect(time).toBeTruthy();
    expect(time.textContent).not.toBe('');
    expect(time.textContent).not.toContain('Invalid Date');
    // 2021 is past the 30-day cutoff, so the cell is the plain branch.
    expect(time.textContent).toBe(dateFormat.formatDateTime(createdAt));
    expect(time.getAttribute('title')).toBeNull();
    expect(time.getAttribute('role')).toBeNull();

    await click($('#history-load-more-btn'));
    const paths = env.bridge.apiRequest.mock.calls.map(([r]) => r.path);
    expect(paths).toContain('/backup/api/history?before_id=951&limit=50');
    // Paging appends rows only: the header stays first and is still the only one.
    expect(list.firstElementChild.classList.contains('history-header-row')).toBe(true);
    expect(list.querySelectorAll('.history-header-row')).toHaveLength(1);
  });

  test('H1: a filter change resets paging and sends folder_id', async () => {
    const env = load({});
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [{ id: 3, name: 'Docs' }] });
    env.routes['GET /backup/api/history?limit=50'] = () => http(200, {
      items: Array.from({ length: 50 }, (_, i) => item(i)),
    });
    await openHistory();
    await click($('#history-load-more-btn'));
    const filter = $('#history-folder-filter');
    filter.value = '3';
    filter.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    const paths = env.bridge.apiRequest.mock.calls.map(([r]) => r.path);
    const last = paths[paths.length - 1];
    expect(last).toBe('/backup/api/history?folder_id=3&limit=50');
    expect(last).not.toContain('before_id=');
  });

  test('H1b: the skeletons and the empty state still render', async () => {
    const env = load({});
    env.routes['GET /backup/api/history?limit=50'] = () => http(200, { items: [] });
    window.History.show();
    expect(document.querySelectorAll('#history-list .skeleton-row')).toHaveLength(8);
    await settle();
    expect(text($('#history-list'))).toContain('No backup activity yet');
  });
});

describe('account and settings return to the open file view', () => {
  const PANEL = {
    Account: { open: () => window.Account.show('jane.doe'), scope: () => account() },
    Settings: { open: () => window.Settings.show(), scope: () => $('#settings') },
  };

  /**
   * Opens a panel from the file view or the dashboard, then clicks its Back
   * button. Returns the spy on Files.show (from the file view) or Dashboard.show.
   */
  async function openPanelAndReturn({ panel, backLabel, filesOpen = false }) {
    const env = load({ signedIn: true, account: 'jane.doe' });
    const show = jest.fn();
    if (filesOpen) {
      const realShow = window.Files.show;
      window.Files.show = show.mockImplementation((id, p) => realShow(id, p));
      await window.Files.show(1, '/home/u/Docs');
      await settle();
      show.mockClear();
    } else {
      const realShow = window.Dashboard.show;
      window.Dashboard.show = show.mockImplementation(() => realShow());
    }
    PANEL[panel].open();
    await settle();
    await click(buttons(PANEL[panel].scope()).find((b) => text(b).includes(backLabel)));
    return show;
  }

  test.each([
    ['A1: Account Back returns to Files.show(current)', 'Account', 'Back', true],
    ['A1: Account Back goes to the dashboard when no file view is open', 'Account', 'Back', false],
    ['S1: Settings Close returns to Files.show(current)', 'Settings', 'Back', true],
    ['S1: Settings Close goes to the dashboard when no file view is open', 'Settings', 'Back', false],
  ])('%s', async (_label, panel, backLabel, filesOpen) => {
    const show = await openPanelAndReturn({ panel, backLabel, filesOpen });
    if (filesOpen) expect(show).toHaveBeenCalledWith(1, '/home/u/Docs', null);
    else expect(show).toHaveBeenCalled();
  });
});

describe('the history button and error text', () => {
  test('the history button is visible and opens the History view', async () => {
    await signedIn();
    expect(isHidden('history-nav-btn')).toBe(false);
    await click($('#history-nav-btn'));
    expect(isHidden('history')).toBe(false);
  });

  test('the connection error card has the exact text', async () => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    env.routes['GET /backup/api/session'] = () => fail('network');
    await check();
    expect(text(card().querySelector('p'))).toBe('Could not reach the server.');
  });
});

describe('post-rebuild button labels', () => {
  test('no renderer source references the icon/label split machinery', () => {
    // Scan the source text, not the DOM: load() stubs window.UI, so a DOM sweep
    // would never see the removed helpers. No glyph sweep either, because
    // "+ Add Folder" is legitimate ASCII.
    expect(HTML + '\n' + allSources()).not.toMatch(/splitIconLabel|btn-label|btn-icon/);
  });

  test('the file browser text buttons are words only and the sort toggle flips', async () => {
    const env = load({});
    await openFiles(env);
    expect($('#all-folders-btn').textContent).toBe('All Folders');
    expect(text($('#file-sort-dir-btn'))).toBe('Asc');
    await click($('#file-sort-dir-btn'));
    expect(text($('#file-sort-dir-btn'))).toBe('Desc');
    await click($('#file-sort-dir-btn'));
    expect(text($('#file-sort-dir-btn'))).toBe('Asc');
  });

  test('the metadata modal action buttons are words only', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: 'a.txt', status: 'done' }]));
    await openFiles(env);
    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    const modal = $('#metadata-modal');
    expect(modal.querySelector('.modal-action-preview').textContent).toBe('Preview');
    expect(modal.querySelector('.modal-action-archive').textContent)
      .toBe('Make cloud-only (removes local copy)');
  });

  test('the cloud-only metadata modal download button is words only', async () => {
    const env = load({});
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], [
      { path: 'gone/doc.pdf', missing_since: 1, current: { size: 1234, mtime_ms: 12 } },
    ]));
    await openFiles(env);
    await click(rowFor('doc.pdf').querySelector('.file-info-btn'));
    expect($('#metadata-modal .modal-action-download').textContent).toBe('Download to Local');
  });

  test('the breadcrumb Back button is words only', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([dirEntry('notes')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);
    await click(rowFor('notes').querySelector('.file-name'));
    expect($('#breadcrumb .breadcrumb-back').textContent).toBe('Back');
  });

  test('the version Restore and Compare buttons are words only', async () => {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.routes['GET /backup/api/folders/1/file?path=a.txt'] = () => http(200, {
      file: { current: { id: 11, version: 2 }, missing_since: null },
      versions: [
        { id: 11, version: 2, created_at: 2, size: 2, device_name: 'My PC' },
        { id: 10, version: 1, created_at: 1, size: 1, device_name: 'Old laptop' },
      ],
    });
    await openFiles(env);
    await click(rowFor('a.txt').querySelector('.file-info-btn'));
    await settle();

    const badge = [...$('#metadata-modal').querySelectorAll('.version-badge')]
      .find((b) => text(b) === 'v1');
    const row = badge.closest('li');
    expect(text(row.querySelector('.version-restore-btn'))).toBe('Restore');
    expect(text(row.querySelector('.version-compare-btn'))).toBe('Compare');
  });

  test('the dashboard backup button is words only', async () => {
    await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    const backupBtn = folderCard('Docs').querySelector('.backup-folder-btn');
    expect(text(backupBtn)).toBe('Backup');
  });

  test('the settings buttons are words only', async () => {
    await start({ signedIn: true, account: 'jane.doe' });
    window.Settings.show();
    await settle();
    expect(text($('#settings-close-btn'))).toBe('Back');
    expect(text($('#theme-open-btn'))).toBe('Change');
  });

  test('the history and account back buttons are words only', async () => {
    await start({ signedIn: true, account: 'jane.doe' });
    await click($('#history-nav-btn'));
    expect(text($('#history-back-btn'))).toBe('Back');

    await window.Account.show('jane.doe');
    await settle();
    expect(text($('#account .view-back-btn'))).toBe('Back');
  });

  test('the header buttons are words only and keep their aria-labels', async () => {
    load({ signedIn: true, account: 'jane.doe' });
    expect(text($('#history-nav-btn'))).toBe('Activity');
    expect(text($('#avatar-dropdown-account'))).toBe('Account');
    expect(text($('#avatar-dropdown-settings'))).toBe('Settings');
    expect($('#history-nav-btn').getAttribute('aria-label')).toBe('Activity log');
  });
});

describe('theme picker', () => {
  test('T1: the header Theme button opens the picker and keeps its accessible name', async () => {
    load();

    const btn = $('#theme-btn');
    expect(text(btn)).toBe('Theme');
    expect(btn.getAttribute('aria-label')).toBe('Theme');
    expect(btn.getAttribute('aria-controls')).toBe('theme-panel');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(isHidden('theme-panel')).toBe(true);

    await click(btn);
    expect(isHidden('theme-panel')).toBe(false);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(btn.getAttribute('aria-label')).toBe('Theme');
  });

  test('T2: a swatch applies its family and scheme and marks itself pressed', async () => {
    load();
    await click($('#theme-btn'));

    const nebula = $('.swatch[data-family="aurora"][data-scheme="nebula"]');
    const ochre = $('.swatch[data-family="paper"][data-scheme="ochre"]');
    expect(nebula.getAttribute('aria-pressed')).toBe('true');

    await click(ochre);
    expect(document.documentElement.getAttribute('data-theme')).toBe('paper');
    expect(document.documentElement.getAttribute('data-scheme')).toBe('ochre');
    expect(ochre.getAttribute('aria-pressed')).toBe('true');
    expect(nebula.getAttribute('aria-pressed')).toBe('false');

    await click(nebula);
    expect(document.documentElement.getAttribute('data-theme')).toBe('aurora');
    expect(document.documentElement.getAttribute('data-scheme')).toBe('nebula');
    expect(nebula.getAttribute('aria-pressed')).toBe('true');
    expect(ochre.getAttribute('aria-pressed')).toBe('false');
  });

  test.each([
    ['paper-violet', 'paper', 'violet'],
    ['aurora-ember', 'aurora', 'ember'],
  ])('T3: a saved %s theme starts applied and pressed', (saved, family, scheme) => {
    load({}, { theme: saved });

    expect(document.documentElement.getAttribute('data-theme')).toBe(family);
    expect(document.documentElement.getAttribute('data-scheme')).toBe(scheme);
    const swatch = $('.swatch[data-family="' + family + '"][data-scheme="' + scheme + '"]');
    expect(swatch.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('file row icon buttons', () => {
  const localRow = () => rowFor('a.txt');
  const cloudRow = () => rowFor('doc.pdf');

  async function openRows() {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([fileEntry('a.txt')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse(
      [{ path: 'a.txt', status: 'done' }],
      [{ path: 'gone/doc.pdf', missing_since: 1, current: { size: 1234, mtime_ms: 12 } }],
    ));
    await openFiles(env);
    return env;
  }

  test('I1: the row actions are text-free 16px icon buttons with an accessible name', async () => {
    await openRows();

    expectIconButton(cloudRow().querySelector('.cloud-download-btn'), '16', 'cloud-download');
    expectIconButton(cloudRow().querySelector('.cloud-delete-btn'), '16', 'trash');
    expectIconButton(localRow().querySelector('.cloud-archive-btn'), '16', 'cloud-upload');
    expectIconButton(localRow().querySelector('.file-info-btn'), '16', 'info');
    expectIconButton(localRow().querySelector('.file-preview-btn'), '16', 'eye');
    expectIconButton($('#file-search-clear'), '16', 'x');
  });

  test('I2: a modal close button is a text-free 16px icon button', async () => {
    await openRows();
    await click(localRow().querySelector('.file-info-btn'));
    expectIconButton($('#metadata-modal .modal-close'), '16', 'x');
  });
});

describe('file tree chevron toggle', () => {
  const toggle = () => rowFor('photos').querySelector('.tree-toggle');
  const togglePath = () => toggle().querySelector('svg.icon path').getAttribute('d');

  test('I3: a folder chevron swaps on each click and never carries text', async () => {
    const { ICONS } = require('../src/renderer/icons');
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([dirEntry('photos')]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([]));
    await openFiles(env);

    expect(toggle().textContent).toBe('');
    expect(toggle().getAttribute('aria-label')).toBe('Expand');
    const svg = toggle().querySelector('svg.icon');
    expect(svg.getAttribute('width')).toBe('16');
    expect(svg.getAttribute('height')).toBe('16');
    expect(togglePath()).toBe(ICONS['chevron-right']);

    await click(toggle());
    expect(toggle().textContent).toBe('');
    expect(toggle().getAttribute('aria-label')).toBe('Collapse');
    const openSvg = toggle().querySelector('svg.icon');
    expect(openSvg.getAttribute('width')).toBe('16');
    expect(openSvg.getAttribute('height')).toBe('16');
    expect(togglePath()).toBe(ICONS['chevron-down']);

    await click(toggle());
    expect(toggle().textContent).toBe('');
    expect(toggle().getAttribute('aria-label')).toBe('Expand');
    expect(togglePath()).toBe(ICONS['chevron-right']);
  });
});

describe('file browser without the icon module', () => {
  const STATUS_GLYPHS = ['⊘', '✓', '↑', '↓', '⚠', '○'];

  // A text fallback button: non-empty glyph, no SVG.
  function textGlyphButton(el) {
    expect(el).toBeTruthy();
    expect(el.querySelector('svg.icon')).toBeNull();
    expect(text(el)).not.toBe('');
    return text(el);
  }

  async function openNoIcons() {
    const env = load({}, {}, { icons: false });
    expect(window.Icons).toBeUndefined();
    env.bridge.readDirectory.mockResolvedValue(entriesResponse([
      fileEntry('a.txt'), fileEntry('b.txt'), fileEntry('c.txt'), fileEntry('d.txt'),
      fileEntry('e.txt'), fileEntry('f.txt'),
      dirEntry('photos'),
    ]));
    env.bridge.localStatus.mockResolvedValue(statusesResponse(
      [
        { path: 'a.txt', status: 'done' },
        { path: 'b.txt', status: 'outdated' },
        { path: 'c.txt', status: 'new' },
        { path: 'e.txt', status: 'server_newer' },
        { path: 'f.txt', status: 'conflict' },
      ],
      [{ path: 'gone/doc.pdf', missing_since: 1, current: { size: 1234, mtime_ms: 12 } }],
      { skippedPaths: ['d.txt'] },
    ));
    // Must not throw when window.Icons is absent (LOGIC-5).
    await expect(window.Files.show(1, '/home/u/Docs')).resolves.toBeUndefined();
    await settle();
    return env;
  }

  test('I4: the file browser falls back to text glyphs and does not throw with no icon module', async () => {
    await openNoIcons();

    // Status marks keep their fallback glyph and hold no SVG.
    for (const mark of document.querySelectorAll('#file-list .backup-status')) {
      expect(mark.querySelector('svg.icon')).toBeNull();
      expect(STATUS_GLYPHS).toContain(text(mark));
    }
    expect(text(badge('a.txt', 'Backed up'))).toBe('✓');
    expect(text(badge('b.txt', 'Local file has changed — backup outdated'))).toBe('↑');
    expect(text(badge('c.txt', 'Not backed up'))).toBe('○');
    expect(text(badge('d.txt', 'Skipped'))).toBe('⊘');
    expect(text(badge('e.txt', 'A newer version is on the server'))).toBe('↓');
    expect(text(badge('f.txt', 'Changed on this PC and on the server'))).toBe('⚠');

    // The folder chevron is a text glyph, and clicking it keeps the text path.
    const toggle = rowFor('photos').querySelector('.tree-toggle');
    expect(text(toggle)).toBe('▶');
    expect(toggle.querySelector('svg.icon')).toBeNull();
    await click(toggle);
    expect(text(toggle)).toBe('▼');
    expect(toggle.querySelector('svg.icon')).toBeNull();

    // Row actions and the search clear fall back to their glyphs.
    expect(textGlyphButton(rowFor('doc.pdf').querySelector('.cloud-download-btn'))).toBe('☁');
    expect(textGlyphButton(rowFor('doc.pdf').querySelector('.cloud-delete-btn'))).toBe('🗑');
    expect(textGlyphButton(rowFor('a.txt').querySelector('.cloud-archive-btn'))).toBe('☁');
    expect(textGlyphButton(rowFor('a.txt').querySelector('.file-info-btn'))).toBe('ⓘ');
    expect(textGlyphButton(rowFor('a.txt').querySelector('.file-preview-btn'))).toBe('🔍');
    expect(textGlyphButton(rowFor('e.txt').querySelector('.newer-download-btn'))).toBe('↓');
    expect(text(rowFor('f.txt').querySelector('.conflict-resolve-btn'))).toBe('⚠Resolve…');
    expect(textGlyphButton($('#file-search-clear'))).toBe('×');
  });
});

describe('icon stylesheet contract', () => {
  test('declares the block icon and the centred icon button', () => {
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(/\.icon\s*\{[^}]*display\s*:\s*block/);
    expect(styles).toMatch(/\.icon-btn\s*\{[^}]*align-items\s*:\s*center/);
    expect(styles).toMatch(/\.icon-btn\s*\{[^}]*justify-content\s*:\s*center/);
  });
});

describe('activity subgrid', () => {
  const activityItem = (i, extra) => ({
    path: 'docs/file-' + i + '.txt',
    folder_name: 'Docs',
    created_at: 1700000000000,
    size: 2048,
    version: 2,
    version_id: 1000 - i,
    device_name: 'PC',
    restored_from_version_id: null,
    ...extra,
  });

  const PINNED = [
    'history-item-icon', 'history-item-body', 'history-item-event',
    'history-item-time', 'history-item-size', 'history-item-version',
    'history-item-device',
  ];

  async function openActivity(items) {
    const env = load({});
    env.routes['GET /backup/api/history?limit=50'] = () => http(200, { items });
    window.History.show();
    await settle();
    return env;
  }

  test('A1: a row flattens its cells to direct children and drops the meta wrapper', async () => {
    await openActivity([activityItem(0), activityItem(1, { device_name: null })]);
    const rows = [...document.querySelectorAll('#history-list .history-item')];
    expect(rows).toHaveLength(2);

    expect(childClasses(rows[0])).toEqual([
      'history-item-icon', 'history-item-body', 'history-item-event',
      'history-item-time', 'history-item-size', 'history-item-version',
      'history-item-device',
    ]);
    // The device cell is optional; the other six are not.
    expect(childClasses(rows[1])).toEqual([
      'history-item-icon', 'history-item-body', 'history-item-event',
      'history-item-time', 'history-item-size', 'history-item-version',
    ]);

    for (const row of rows) {
      for (const cls of childClasses(row)) expect(PINNED).toContain(cls);
    }
    expect(document.querySelector('.history-item-meta')).toBeNull();
  });

  test('A2: an activity row carries list-row only', async () => {
    await openActivity([activityItem(0)]);
    const row = $('#history-list .history-item');
    expect(row).toBeTruthy();
    expect(row.classList.contains('list-row')).toBe(true);
    expect(row.classList.contains('grid-span')).toBe(false);
  });

  test('A3: skeleton rows are spanning list rows', async () => {
    load({});
    window.History.show();
    expect(document.querySelector('#history-list .history-header-row')).toBeNull();
    const rows = [...document.querySelectorAll('#history-list .skeleton-row')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.classList.contains('list-row')).toBe(true);
      expect(row.classList.contains('grid-span')).toBe(true);
    }
    await settle(); // let the answered load replace the skeletons
    expect(document.querySelectorAll('#history-list .skeleton-row')).toHaveLength(0);
  });

  test('A4: the empty-state row is a spanning list row', async () => {
    await openActivity([]);
    const row = $('#history-list .history-empty');
    expect(row).toBeTruthy();
    expect(text(row)).toContain('No backup activity yet');
    expect(row.classList.contains('list-row')).toBe(true);
    expect(row.classList.contains('grid-span')).toBe(true);
    expect(document.querySelector('#history-list .history-header-row')).toBeNull();
  });

  test('A5: the failed-load row is a spanning list row', async () => {
    const env = load({});
    env.routes['GET /backup/api/history?limit=50'] = () => http(500, null);
    window.History.show();
    await settle();
    const row = $('#history-list .history-empty');
    expect(row).toBeTruthy();
    expect(text(row)).toContain('Could not load activity');
    expect(row.classList.contains('list-row')).toBe(true);
    expect(row.classList.contains('grid-span')).toBe(true);
    expect(document.querySelector('#history-list .history-header-row')).toBeNull();
  });

  test('A5b: clicking the time cell toggles relative and absolute text', async () => {
    const createdAt = Date.now() - 5 * 60 * 1000;
    await openActivity([activityItem(0, { created_at: createdAt })]);
    const time = $('#history-list .history-item-time');
    expect(time).toBeTruthy();

    const relative = time.textContent;
    expect(relative).toMatch(/ago$/);

    await click(time);
    expect(time.textContent).toBe(dateFormat.formatDateTime(createdAt));
    expect(time.textContent).not.toBe(relative);

    // A second click returns to the relative form, so the toggle is not one-way.
    await click(time);
    expect(time.textContent).toBe(relative);
  });

  test('A6: the stylesheet declares the tracks, the pinned cells and the top-aligned rows', () => {
    const styles = sourceOf('styles.css');
    const found = mediaBlocksOf(styles).find((b) => b.body.includes('.history-item'));
    expect(found).toBeTruthy();
    // The base rules only: the narrow block repeats the event pin, so a
    // whole-file match would let a base regression hide behind it.
    const base = styles.slice(0, found.start);
    expect(base).toMatch(/\.history-list\s*\{[^}]*display\s*:\s*grid/);
    expect(base).toMatch(
      /\.history-list\s*\{[^}]*grid-template-columns\s*:[^;}]*24px\s+minmax\(\s*0\s*,\s*1fr\s*\)\s+auto\s+minmax\(\s*150px\s*,\s*auto\s*\)\s+auto\s+auto\s+minmax\(\s*0\s*,\s*auto\s*\)/,
    );
    expect(base).toMatch(/\.history-list\s*\{[^}]*align-content\s*:\s*start/);

    expect(base).toMatch(/\.history-item\s*>\s*\.history-item-icon[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*1/);
    expect(base).toMatch(/\.history-item\s*>\s*\.history-item-body[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*2/);
    expect(base).toMatch(/\.history-item\s*>\s*\.history-item-event[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*3/);
    expect(base).toMatch(/\.history-item\s*>\s*\.history-item-time[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*4/);
    expect(base).toMatch(/\.history-item\s*>\s*\.history-item-size[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*5/);
    expect(base).toMatch(/\.history-item\s*>\s*\.history-item-version[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*6/);
    expect(base).toMatch(/\.history-item\s*>\s*\.history-item-device[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*7/);

    // The header rides the same areas as the row cells it names.
    expect(base).toMatch(/\.history-header-row\s*>\s*\.history-head-icon[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*1/);
    expect(base).toMatch(/\.history-header-row\s*>\s*\.history-head-file[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*2/);
    expect(base).toMatch(/\.history-header-row\s*>\s*\.history-head-event[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*3/);
    expect(base).toMatch(/\.history-header-row\s*>\s*\.history-head-time[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*4/);
    expect(base).toMatch(/\.history-header-row\s*>\s*\.history-head-size[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*5/);
    expect(base).toMatch(/\.history-header-row\s*>\s*\.history-head-version[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*6/);
    expect(base).toMatch(/\.history-header-row\s*>\s*\.history-head-device[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*7/);
    expect(base).toMatch(/\.history-header-row\s*\{[^}]*background\s*:\s*var\(--color-surface\)/);
  });

  test('A7: the 600 px block pins the event to the name line and stacks the rest', () => {
    const styles = sourceOf('styles.css');
    const found = mediaBlocksOf(styles).find((b) => b.body.includes('.history-item'));
    expect(found).toBeTruthy();
    const block = found.body;
    // Three tracks: icon, body, and the event word sharing the name line.
    expect(block).toMatch(
      /\.history-list\s*\{[^}]*grid-template-columns\s*:\s*24px\s+minmax\(\s*0\s*,\s*1fr\s*\)\s+auto\s*[;}]/,
    );

    // The event word stays on row 1, in the trailing auto track.
    expect(block).toMatch(
      /\.history-item\s*>\s*\.history-item-event[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*3/,
    );
    expect(block).toMatch(
      /\.history-item\s*>\s*\.history-item-event[^{]*\{[^}]*justify-self\s*:\s*end/,
    );

    // Time, size, badge and device stack under the name line, each spanning
    // both content tracks so the row keeps the full end edge.
    const stackedRows = {};
    for (const cell of ['time', 'size', 'version', 'device']) {
      const rule = new RegExp(
        '\\.history-item\\s*>\\s*\\.history-item-' + cell
          + '[^{]*\\{[^}]*grid-area\\s*:\\s*(\\d+)\\s*/\\s*2\\s*/\\s*(\\d+)\\s*/\\s*4',
      );
      const match = block.match(rule);
      expect(match).toBeTruthy();
      const row = Number(match[1]);
      expect(Number(match[2])).toBe(row + 1);
      stackedRows[cell] = row;
      expect(block).toMatch(
        new RegExp(
          '\\.history-item\\s*>\\s*\\.history-item-' + cell + '[^{]*\\{[^}]*justify-self\\s*:\\s*end',
        ),
      );
    }

    // Each stacked cell takes its own row below the name line.
    const rows = Object.values(stackedRows);
    expect(rows).not.toContain(1);
    expect(new Set(rows).size).toBe(rows.length);
    expect([...rows].sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);

    // The header does not re-pin in the narrow block: a stacked legend would
    // eat the list. It hides instead.
    expect(block).toMatch(/\.history-header-row\s*\{[^}]*display\s*:\s*none/);

    // Source order decides between equal-specificity rules: the narrow block
    // must come after the base tracks it overrides.
    const baseAt = styles.search(/\.history-list\s*\{[^}]*grid-template-columns/);
    expect(baseAt).toBeGreaterThanOrEqual(0);
    expect(found.start).toBeGreaterThan(baseAt);
  });

  test('A8: the shared tracks replaced the old fixed cell widths', () => {
    const styles = sourceOf('styles.css');
    expect(styles).not.toMatch(/\.history-item-time\s*\{[^}]*min-width/);
    expect(styles).not.toMatch(/\.history-item-size\s*\{[^}]*min-width/);
    expect(styles).not.toMatch(/\.history-item-device\s*\{[^}]*min-width/);
    expect(styles).not.toMatch(/\.history-item-meta/);
  });

  test('A9: the :is rule sets muted typography on time, size and device, and hover lifts the time', () => {
    const styles = sourceOf('styles.css');
    const match = styles.match(
      /\.history-item\s*>\s*:is\(([^)]*)\)\s*\{([^}]*)\}/,
    );
    expect(match).toBeTruthy();
    const [, selectors, body] = match;
    for (const cls of ['history-item-event', 'history-item-time', 'history-item-size', 'history-item-device']) {
      expect(selectors).toContain('.' + cls);
    }
    expect(body).toMatch(/font-size\s*:\s*0\.78rem/);
    expect(body).toMatch(/color\s*:\s*var\(--color-muted\)/);

    const hoverMatch = styles.match(
      /\.history-item-time\[role\s*=\s*"button"\]\s*:\s*hover\s*\{[^}]*color\s*:\s*var\(--color-text\)[^}]*\}/,
    );
    expect(hoverMatch).toBeTruthy();

    // The :is and :hover selectors are both 0,2,0, so source order decides:
    // the hover rule must come after the muted rule it overrides.
    const isRule = match[0];
    const hoverRule = hoverMatch[0];
    expect(styles.indexOf(hoverRule)).toBeGreaterThan(styles.indexOf(isRule));
  });

  test('A10: the header row names every column and leads the list', async () => {
    await openActivity([activityItem(0)]);
    const list = $('#history-list');
    const head = list.querySelector('.history-header-row');
    expect(head).toBeTruthy();
    expect(list.firstElementChild).toBe(head);
    expect(head.classList.contains('list-row')).toBe(true);
    expect(childClasses(head)).toEqual([
      'history-head-icon', 'history-head-file', 'history-head-event',
      'history-head-time', 'history-head-size', 'history-head-version',
      'history-head-device',
    ]);
    expect([...head.children].map((c) => c.textContent)).toEqual(
      ['', 'File', 'Event', 'Time', 'Size', 'Version', 'Device'],
    );
    expect(head.querySelector('.history-head-icon').getAttribute('aria-hidden')).toBe('true');
  });

  test('A11: a row states its event word from restored_from_version_id', async () => {
    await openActivity([
      activityItem(0, { restored_from_version_id: 999 }),
      activityItem(1),
    ]);
    const events = [...document.querySelectorAll('#history-list .history-item-event')]
      .map((el) => el.textContent);
    expect(events).toEqual(['Restore', 'Backup']);
  });

  test('A12: the event cell keeps one line', () => {
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(/\.history-item-event\s*\{[^}]*white-space\s*:\s*nowrap/);
  });

  test('A13: the time cell is keyboard operable — role, tabindex, and Space/Enter toggle both ways', async () => {
    const createdAt = Date.now() - 5 * 60 * 1000;
    await openActivity([activityItem(0, { created_at: createdAt })]);
    const time = $('#history-list .history-item-time');
    expect(time.getAttribute('role')).toBe('button');
    expect(time.getAttribute('tabindex')).toBe('0');
    const relative = time.textContent;
    expect(
      time.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })),
    ).toBe(false);
    await settle();
    expect(time.textContent).toBe(dateFormat.formatDateTime(createdAt));
    expect(
      time.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
    ).toBe(false);
    await settle();
    expect(time.textContent).toBe(relative);
  });

  test('A14: an activity time older than 30 days is plain text with no toggle', async () => {
    const createdAt = Date.now() - 45 * 24 * 60 * 60 * 1000;
    await openActivity([activityItem(0, { created_at: createdAt })]);
    const time = $('#history-list .history-item-time');
    expect(time.textContent).toBe(dateFormat.formatDateTime(createdAt));
    expect(time.getAttribute('title')).toBeNull();
    expect(time.getAttribute('role')).toBeNull();
    expect(time.getAttribute('tabindex')).toBeNull();

    // The plain stale label must not look clickable: the cursor and hover
    // affordances are scoped to the interactive [role="button"] case only.
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(
      /\.history-item-time\[role\s*=\s*"button"\]\s*\{[^}]*cursor\s*:\s*pointer/,
    );
    expect(styles).toMatch(
      /\.history-item-time\[role\s*=\s*"button"\]\s*:\s*hover\s*\{[^}]*color\s*:\s*var\(--color-text\)/,
    );
    // The base rule may still carry layout, but never the pointer cursor.
    expect(styles).not.toMatch(/\.history-item-time\s*\{[^}]*cursor\s*:\s*pointer/);
  });
});

describe('device list subgrid', () => {
  async function openDevices() {
    const env = await signedIn();
    await openAccount();
    return env;
  }

  test('D1: both rows carry list-row and the pinned children', async () => {
    await openDevices();
    const rows = [...account().querySelectorAll('.device-item')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.tagName).toBe('LI');
      expect(row.classList.contains('list-row')).toBe(true);
    }

    const current = rows.find((row) => row.querySelector('.device-current'));
    const other = rows.find((row) => !row.querySelector('.device-current'));
    expect(current).toBeTruthy();
    expect(other).toBeTruthy();

    expect(childClasses(current)).toEqual(['device-name', 'device-current', 'device-meta']);
    expect(childClasses(other)).toEqual(['device-name', 'device-meta', 'btn-secondary']);

    // Across the two rows all four pinned slots appear.
    const seen = new Set([...childClasses(current), ...childClasses(other)]);
    expect([...seen].sort()).toEqual(
      ['btn-secondary', 'device-current', 'device-meta', 'device-name'],
    );
    // The non-current row keeps its Revoke button in the trailing slot.
    expect(other.querySelector('.btn-secondary')).toBeTruthy();
  });

  test('D2: the stylesheet declares the tracks and the four pinned cells', () => {
    const styles = sourceOf('styles.css');
    expect(styles).toMatch(/\.device-list\s*\{[^}]*display\s*:\s*grid/);
    expect(styles).toMatch(
      /\.device-list\s*\{[^}]*grid-template-columns\s*:[^;}]*minmax\(\s*0\s*,\s*1fr\s*\)[^;}]*auto/,
    );

    expect(styles).toMatch(/\.device-item\s*>\s*\.device-name[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*1/);
    expect(styles).toMatch(/\.device-item\s*>\s*\.device-current[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*2/);
    expect(styles).toMatch(/\.device-item\s*>\s*\.device-meta[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*3/);
    expect(styles).toMatch(/\.device-item\s*>\s*\.btn-secondary[^{]*\{[^}]*grid-area\s*:\s*1\s*\/\s*4/);
  });

  test('D3: the 600 px block puts meta and Revoke on row 2', () => {
    const styles = sourceOf('styles.css');
    const found = mediaBlocksOf(styles).find((b) => b.body.includes('.device-item'));
    expect(found).toBeTruthy();
    const block = found.body;
    // Exactly two tracks: the trailing auto tracks drop out when stacked, so
    // any extra track would add a gap and pull the end-aligned cells in.
    expect(block).toMatch(
      /\.device-list\s*\{[^}]*grid-template-columns\s*:\s*minmax\(\s*0\s*,\s*1fr\s*\)\s+auto\s*[;}]/,
    );
    // Accept both the short `2 / 1` and the explicit four-value `2 / 1 / 3 / 2`.
    expect(block).toMatch(
      /\.device-item\s*>\s*\.device-meta[^{]*\{[^}]*grid-area\s*:\s*2\s*\/\s*1(?:\s*\/\s*\d+\s*\/\s*\d+)?\s*[;}]/,
    );
    expect(block).toMatch(
      /\.device-item\s*>\s*\.btn-secondary[^{]*\{[^}]*grid-area\s*:\s*2\s*\/\s*2(?:\s*\/\s*\d+\s*\/\s*\d+)?\s*[;}]/,
    );

    const baseAt = styles.search(/\.device-list\s*\{[^}]*grid-template-columns/);
    expect(baseAt).toBeGreaterThanOrEqual(0);
    expect(found.start).toBeGreaterThan(baseAt);
  });
});

describe('header avatar contrast tokens', () => {
  test('HC1: the avatar fills with the primary fill token and the text colour made for it', () => {
    const styles = sourceOf('styles.css');
    // White on --color-primary (#4f8ef7, dark) is 3.2:1 — the audit's
    // number. The avatar is 0.78rem small text, so it must stay on the
    // fill token. Each theme scheme sets the fill to its accent, some of them
    // pale, so the text takes --on-accent, not white. The flow measures the
    // rendered values in both themes; this pin keeps the mechanism.
    expect(styles).toMatch(/\.header-avatar\s*\{[^}]*background\s*:\s*var\(--color-primary-fill\)/);
    expect(styles).toMatch(/\.header-avatar\s*\{[^}]*color\s*:\s*var\(--on-accent, #fff\)/);
    expect(styles).toMatch(/:root\s*\{[^}]*--color-primary-fill\s*:\s*#2f6fdc/);
    expect(styles).toMatch(
      /html\[data-theme="light"\]\s*\{[^}]*--color-primary-fill\s*:\s*#2563eb/,
    );
  });
});

describe('phone import', () => {
  const STATUS = 'GET /backup/api/import';
  const START = 'POST /backup/api/import';
  const BIN_TOAST = 'This folder is in the server bin. Restore it on the web page, then import again.';

  const imp = (extra) => ({
    folder_id: 2, running: false, started_at: null, finished_at: null, ingested: 0, bytes: 0,
    skipped: 0, changing: 0, ignored: 0, failed: 0, failures: [], error: '', ...extra,
  });
  const running = (extra) => imp({ running: true, started_at: 1700000000000, ...extra });
  const finished = (extra) => imp({ started_at: 1700000000000, finished_at: 1700000060000, ...extra });

  const blocks = () => [...document.querySelectorAll('#folder-list .folder-import')];
  const line = () => $('#folder-list .folder-import-status');
  const lineText = () => (line() ? text(line()) : null);
  const importButton = () => $('#folder-list .import-phone-btn');
  const requests = (env, method, url = '/backup/api/import') => env.bridge.apiRequest.mock.calls
    .filter(([r]) => r.method === method && r.path === url);
  const reads = (env) => requests(env, 'GET').length;
  const folderReads = (env) => requests(env, 'GET', '/backup/api/folders').length;

  // settle() waits on real timers, so the fake clock needs its own flush.
  async function flush() {
    for (let i = 0; i < 20; i++) await jest.advanceTimersByTimeAsync(0);
  }
  async function advance(ms) {
    await jest.advanceTimersByTimeAsync(ms);
    await flush();
  }

  afterEach(() => {
    jest.useRealTimers();
  });

  function setup(status, links = { 2: '/home/u/Phone' }) {
    const env = load({ signedIn: true, account: 'jane.doe' });
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [folder(1, 'Docs'), folder(2, 'Phone')] });
    env.bridge.getFolderLinks.mockResolvedValue(ok({ links }));
    env.imp = status;
    env.routes[STATUS] = () => http(200, env.imp);
    return env;
  }

  async function home(status, links) {
    const env = setup(status, links);
    await check();
    return env;
  }

  /** A dashboard that opens on a running import, with the fake clock from the start. */
  async function homeRunning(status = running()) {
    const env = setup(status);
    jest.useFakeTimers();
    window.Auth.checkSession();
    await flush();
    return env;
  }

  /** Opens an idle dashboard, then presses the button with `post` as the answer. */
  async function press(post, after) {
    const env = await home(imp());
    env.routes[START] = () => {
      if (after) after(env);
      return post;
    };
    expect(importButton()).toBeTruthy();
    jest.useFakeTimers();
    importButton().click();
    await flush();
    return env;
  }

  test.each([
    ['unlinked', { 1: '/home/u/Docs' }],
    ['linked', { 2: '/home/u/Phone' }],
  ])('the block is only on the card of the import folder, %s', async (_label, links) => {
    const env = await home(imp(), links);
    expect(blocks()).toHaveLength(1);
    const [block] = blocks();
    expect(block.closest('.folder-card').dataset.folderId).toBe('2');
    expect(block.parentElement.classList.contains('folder-card-info')).toBe(true);
    expect(line().getAttribute('role')).toBe('status');
    expect(line().dataset.state).toBe('idle');
    expect(lineText()).toContain('your phone is not changed.');
    expect(text(importButton())).toBe('Import phone photos');
    expect(importButton().disabled).toBe(false);
    expect(importButton().classList.contains('btn-secondary')).toBe(true);
    expect(importButton().hasAttribute('type')).toBe(false);
    expect(requests(env, 'GET')).toEqual([[{ method: 'GET', path: '/backup/api/import' }]]);
  });

  test('a finished run is shown with its date when the dashboard opens', async () => {
    await home(finished({ ingested: 3 }));
    expect(lineText()).toBe('Last import (' + dateFormat.formatDateTime(1700000060000)
      + '): added 3 files to this folder on the server.');
    expect(line().dataset.state).toBe('done');
    expect($('#folder-list details')).toBeNull();
  });

  test.each([
    ['a 404', () => http(404, { error: 'not found' })],
    ['a 500', () => http(500, null)],
    ['a network failure', () => fail('network')],
    ['a rejected bridge call', () => Promise.reject(new Error('boom'))],
    ['a body that is no status', () => http(200, {})],
    ['a folder that is not listed', () => http(200, imp({ folder_id: 99 }))],
  ])('%s shows no block and no toast, and the cards render', async (_label, answer) => {
    const env = setup(imp());
    env.routes[STATUS] = answer;
    await check();
    expect(reads(env)).toBe(1);
    expect(blocks()).toHaveLength(0);
    expect(document.querySelectorAll('#folder-list .folder-card')).toHaveLength(2);
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('a click starts one run, polls it every 2 s and stops when it ends', async () => {
    const env = await press(http(202, running()), (e) => { e.imp = running(); });
    expect(requests(env, 'POST')).toEqual([[{ method: 'POST', path: '/backup/api/import' }]]);
    expect(importButton().disabled).toBe(true);
    expect(text(importButton())).toBe('Importing…');
    expect(lineText()).toBe('Importing… 0 files added so far. You can close this app; the server keeps going.');
    expect(line().dataset.state).toBe('running');

    const before = reads(env);
    const folders = folderReads(env);
    const region = line();
    env.imp = running({ ingested: 1 });
    await advance(1999);
    expect(reads(env)).toBe(before);
    await advance(1);
    expect(reads(env)).toBe(before + 1);
    expect(lineText()).toContain('1 file added so far');
    expect(line()).toBe(region);
    expect(folderReads(env)).toBe(folders);

    env.imp = finished({ ingested: 2 });
    await advance(2000);
    expect(lineText()).toContain('added 2 files to this folder on the server.');
    expect(line().dataset.state).toBe('done');
    expect(importButton().disabled).toBe(false);
    expect(text(importButton())).toBe('Import phone photos');
    expect(folderReads(env)).toBe(folders + 1);
    expect(blocks()).toHaveLength(1);

    const settled = reads(env);
    await advance(10000);
    expect(reads(env)).toBe(settled);
    expect(folderReads(env)).toBe(folders + 1);
    expect(requests(env, 'POST')).toHaveLength(1);
  });

  test('the button is disabled while the start request is open', async () => {
    const gate = deferred();
    const env = await press(gate.promise);
    expect(importButton().disabled).toBe(true);
    expect(lineText()).toBe('Starting the import…');
    importButton().click();
    await flush();
    expect(requests(env, 'POST')).toHaveLength(1);
  });

  test('a start answer that is already finished shows it and reloads the folders once', async () => {
    let folders;
    const env = await press(http(202, finished({ ingested: 1 })), (e) => {
      e.imp = finished({ ingested: 1 });
      folders = folderReads(e);
    });
    expect(lineText()).toContain('added 1 file to this folder on the server.');
    expect(folderReads(env)).toBe(folders + 1);
  });

  test('a dashboard that opens during a run polls on its own', async () => {
    const env = await homeRunning();
    expect(importButton().disabled).toBe(true);
    const before = reads(env);
    env.imp = running({ ingested: 5 });
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
    expect(lineText()).toContain('5 files added so far');
    await advance(2000);
    expect(reads(env)).toBe(before + 2);
  });

  test('a second show() during a run leaves one poll chain', async () => {
    const env = await homeRunning();
    window.Dashboard.show();
    await flush();
    const before = reads(env);
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
    expect(blocks()).toHaveLength(1);
  });

  test.each([
    ['Dashboard.hide()', () => window.Dashboard.hide()],
    ['a hidden dashboard without hide()', () => $('#dashboard').classList.add('hidden')],
  ])('%s stops the polling', async (_label, leave) => {
    const env = await homeRunning();
    const before = reads(env);
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
    leave();
    await advance(10000);
    expect(reads(env)).toBe(before + 1);
  });

  test.each([
    ['a 500', () => http(500, null)],
    ['a network failure', () => fail('network')],
  ])('%s during a run says it tries again, and polling goes on', async (_label, answer) => {
    const env = await homeRunning();
    env.routes[STATUS] = answer;
    await advance(2000);
    expect(lineText()).toBe('Cannot check the import right now. Trying again…');
    expect(importButton().disabled).toBe(true);
    const before = reads(env);
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
    env.routes[STATUS] = () => http(200, running({ ingested: 2 }));
    await advance(2000);
    expect(lineText()).toContain('2 files added so far');
    expect(env.toast).not.toHaveBeenCalled();
  });

  // The folder list keeps both cards, so only the 410 handling can remove the block.
  test('a poll that finds the folder binned removes the block, stops polling and reloads once', async () => {
    const env = await homeRunning();
    const folders = folderReads(env);
    env.routes[STATUS] = () => http(410, { error: 'folder_in_bin' });
    await advance(2000);
    expect(blocks()).toHaveLength(0);
    expect(folderReads(env)).toBe(folders + 1);
    const settled = reads(env);
    await advance(10000);
    expect(reads(env)).toBe(settled);
    expect(folderReads(env)).toBe(folders + 1);
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('a read that finds a binned folder after a finished run removes the block without a new reload', async () => {
    const env = await home(finished({ ingested: 1 }));
    expect(blocks()).toHaveLength(1);
    env.routes[STATUS] = () => http(410, { error: 'folder_in_bin' });
    const folders = folderReads(env);
    jest.useFakeTimers();
    env.schedulerState({ folderId: 1, state: 'done' });
    await advance(10000);
    // The one reload is the one that the scheduler record causes.
    expect(folderReads(env)).toBe(folders + 1);
    expect(blocks()).toHaveLength(0);
  });

  test('a dashboard that opens on a binned import folder does not reload in a loop', async () => {
    const env = setup(imp());
    env.routes[STATUS] = () => http(410, { error: 'folder_in_bin' });
    await check();
    expect(reads(env)).toBe(1);
    expect(folderReads(env)).toBe(1);
    expect(blocks()).toHaveLength(0);
    expect(env.toast).not.toHaveBeenCalled();
  });

  test.each([
    ['status', http(200, running({ ingested: 1 }))],
    ['finished status', http(200, finished({ ingested: 1 }))],
    ['failure', fail('network')],
  ])('a late %s from before a second show() is dropped', async (_label, late) => {
    const env = await homeRunning();
    const gate = deferred();
    env.routes[STATUS] = () => gate.promise;
    await advance(2000);
    env.imp = running({ ingested: 7 });
    env.routes[STATUS] = () => http(200, env.imp);
    window.Dashboard.show();
    await flush();
    const shown = lineText();
    expect(shown).toContain('7 files added so far');
    const folders = folderReads(env);

    gate.resolve(late);
    await flush();
    expect(lineText()).toBe(shown);
    expect(importButton().disabled).toBe(true);
    expect(folderReads(env)).toBe(folders);
    const before = reads(env);
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
    await advance(2000);
    expect(reads(env)).toBe(before + 2);
  });

  test('a status read from before the start does not replace the run that began', async () => {
    const env = await home(imp());
    const gate = deferred();
    env.routes[STATUS] = () => gate.promise;
    env.routes[START] = () => http(202, running());
    jest.useFakeTimers();
    const opened = reads(env);
    // A scheduler record reloads the cards, and the reload reads the status.
    env.schedulerState({ folderId: 1, state: 'done' });
    await advance(500);
    expect(reads(env)).toBe(opened + 1);
    importButton().click();
    await flush();
    const shown = lineText();
    expect(shown).toContain('0 files added so far');
    const folders = folderReads(env);

    env.routes[STATUS] = () => http(200, running());
    gate.resolve(http(200, imp()));
    await flush();
    expect(lineText()).toBe(shown);
    expect(importButton().disabled).toBe(true);
    expect(folderReads(env)).toBe(folders);
    const before = reads(env);
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
  });

  test('a run that the server forgot says that the server restarted', async () => {
    const env = await homeRunning();
    const folders = folderReads(env);
    env.imp = imp();
    await advance(2000);
    expect(lineText()).toBe('The server restarted during the import. Import again to continue. '
      + 'Files already imported are not copied twice.');
    expect(line().dataset.state).toBe('error');
    expect(importButton().disabled).toBe(false);
    expect(folderReads(env)).toBe(folders + 1);
    const settled = reads(env);
    await advance(10000);
    expect(reads(env)).toBe(settled);
  });

  test('a start that finds a run already going says so and follows it', async () => {
    const env = await press(http(409, { error: 'import_running' }), (e) => { e.imp = running({ ingested: 4 }); });
    expect(env.toast.mock.calls).toEqual([['An import is already running.', 'info']]);
    expect(lineText()).toContain('4 files added so far');
    expect(importButton().disabled).toBe(true);
    const before = reads(env);
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
  });

  test('a start on a binned folder says so, removes the block and reloads the folders', async () => {
    let folders;
    const env = await press(http(410, { error: 'folder_in_bin' }), (e) => {
      e.routes[STATUS] = () => http(410, { error: 'folder_in_bin' });
      folders = folderReads(e);
    });
    expect(env.toast.mock.calls).toEqual([[BIN_TOAST, 'error']]);
    expect(blocks()).toHaveLength(0);
    expect(folderReads(env)).toBe(folders + 1);
  });

  test('a start with import turned off says so and removes the block', async () => {
    const env = await press(http(404, { error: 'not found' }), (e) => {
      e.routes[STATUS] = () => http(404, { error: 'not found' });
    });
    expect(env.toast.mock.calls).toEqual([['Phone import is turned off on the server.', 'error']]);
    expect(blocks()).toHaveLength(0);
  });

  test.each([
    ['a 500', () => http(500, null)],
    ['a network failure', () => fail('network')],
    ['a 202 with no status', () => http(202, {})],
  ])('a start with %s says so and enables the button again', async (_label, answer) => {
    const env = await press(answer());
    expect(env.toast.mock.calls).toEqual([['Could not start the import. Try again.', 'error']]);
    expect(importButton().disabled).toBe(false);
    expect(text(importButton())).toBe('Import phone photos');
  });

  test('a lost start answer still finds the run that began', async () => {
    const env = await press(fail('network'), (e) => { e.imp = running({ ingested: 1 }); });
    expect(lineText()).toContain('1 file added so far');
    expect(importButton().disabled).toBe(true);
    const before = reads(env);
    await advance(2000);
    expect(reads(env)).toBe(before + 1);
  });

  test('a start answer that arrives after the dashboard closed does nothing', async () => {
    const gate = deferred();
    const env = await press(gate.promise);
    expect(requests(env, 'POST')).toHaveLength(1);
    window.Dashboard.hide();
    const before = reads(env);
    gate.resolve(http(500, null));
    await advance(10000);
    expect(env.toast).not.toHaveBeenCalled();
    expect(reads(env)).toBe(before);
  });

  test('an expired session on the start shows the sign-in card', async () => {
    const env = await press(http(401, { error: 'authentication required' }), (e) => { e.app.signedIn = false; });
    expect(requests(env, 'POST')).toHaveLength(1);
    expectSignInCard();
  });

  test('an expired session on a poll shows the sign-in card and ends the polling', async () => {
    const env = await homeRunning();
    env.app.signedIn = false;
    env.routes[STATUS] = () => http(401, { error: 'authentication required' });
    await advance(2000);
    expectSignInCard();
    const settled = reads(env);
    await advance(10000);
    expect(reads(env)).toBe(settled);
  });

  test('failed files show as paths in text, without the server error', async () => {
    await home(finished({
      failed: 2,
      failures: [{ path: XSS, error: 'secret <b>reason</b>' }, { path: 'DCIM/b.jpg', error: 'disk' }],
    }));
    const details = $('#folder-list details.folder-import-failures');
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    expect(text(details.querySelector('summary'))).toBe('Show files that could not be added');
    expect([...details.querySelectorAll('li')].map((li) => li.textContent)).toEqual([XSS, 'DCIM/b.jpg']);
    expect($('#folder-list img')).toBeNull();
    expect(details.textContent).not.toContain('secret');
    // The list comes before the button.
    expect(details.nextElementSibling).toBe(importButton());
    expect(line().dataset.state).toBe('error');
  });

  test('a list that the server cut says how many more failed', async () => {
    const failures = Array.from({ length: 20 }, (_, i) => ({ path: 'f' + i + '.jpg', error: 'x' }));
    await home(finished({ failed: 25, failures }));
    const items = [...document.querySelectorAll('#folder-list .folder-import-failures li')];
    expect(items).toHaveLength(21);
    expect(items[20].textContent).toBe('and 5 more');
  });

  test('no failure list shows while a run is going', async () => {
    await homeRunning(running({ failed: 1, failures: [{ path: 'a.jpg', error: 'x' }] }));
    expect(lineText()).toContain('1 failed');
    expect($('#folder-list details')).toBeNull();
  });
});

describe('folders that are only on the server', () => {
  const CLOUD_LABEL = 'Cloud only — not present locally';
  const BASE_DELETE = (name) => 'Move "' + name + '" and all its versions to the server bin? '
    + 'It is kept for 90 days.';
  const cloudFile = (relPath) => ({ path: relPath, missing_since: null, current: { size: 5, mtime_ms: 1 } });

  const exactRow = (name, scope = $('#file-list')) => [...scope.querySelectorAll('.file-item')]
    .find((li) => {
      const el = li.querySelector('.file-name');
      return el && el.textContent === name;
    });
  const childrenOf = (row) => row.nextElementSibling;
  const isOpen = (row) => !childrenOf(row).classList.contains('hidden');
  const segments = () => [...document.querySelectorAll('#breadcrumb .breadcrumb-seg')]
    .map((s) => s.textContent);
  const openFolder = (name) => click(exactRow(name).querySelector('.file-name'));

  async function search(value) {
    const input = $('#file-search-input');
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  }

  async function browse(cloudOnly, entries = [], extra) {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse(entries));
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], cloudOnly.map(cloudFile), extra));
    await openFiles(env);
    return env;
  }

  function expectCloudFolder(name) {
    const row = exactRow(name);
    expect(row).toBeTruthy();
    expect(row.classList.contains('is-dir')).toBe(true);
    const words = [...row.querySelectorAll('.file-status-text')];
    expect(words.map((w) => w.textContent)).toEqual(['Cloud only']);
    expect(words[0].classList.contains('cloud-only')).toBe(true);
    expect(row.querySelector('.backup-status')).toBeNull();
    expect(row.querySelector('.cloud-archive-btn')).toBeNull();
    expect(row.querySelector('.file-info-btn')).toBeTruthy();
  }

  test('a server-only parent is a folder row that opens', async () => {
    await browse(['d/Live/a.mov']);
    expectCloudFolder('d');
    expectCloudFolder('Live');

    await openFolder('d');
    expect(segments()).toEqual(['Docs', 'd']);
    expectCloudFolder('Live');
    await openFolder('Live');
    expect(segments()).toEqual(['Docs', 'd', 'Live']);
    expect(exactRow('a.mov')).toBeTruthy();
  });

  test.each([
    [['a', 'a/b']],
    [['a/b', 'a']],
  ])('a server file that also has files under its path stays a file row (%j)', async (paths) => {
    await browse(paths);
    const row = exactRow('a');
    expect(row.classList.contains('is-dir')).toBe(false);
    expect(row.querySelector('.cloud-delete-btn')).toBeTruthy();
  });

  test('its details say that it is not present locally', async () => {
    await browse(['d/a.mov']);
    await click(exactRow('d').querySelector('.file-info-btn'));
    expect(backupRow($('#metadata-modal'))).toBe(CLOUD_LABEL);
  });

  test('a local folder with server-only contents keeps its own status', async () => {
    await browse(['d/a.mov'], [dirEntry('d')]);
    expectStatusMark(exactRow('d').querySelector('.backup-status'), 'done', 'Folder backed up', 'circle-check');
    expect(exactRow('d').querySelector('.file-status-text.cloud-only')).toBeNull();
    expect([...$('#file-list').querySelectorAll('.file-item.is-dir')]).toHaveLength(1);
  });

  test('a search for the folder name gives a folder row that keeps its contents', async () => {
    await browse(['d/Live/a.mov', 'other.txt']);
    await search('d');
    expectCloudFolder('d');
    expect(exactRow('other.txt')).toBeUndefined();
    expect($('#file-list .cloud-archive-btn')).toBeNull();
    expect(text($('#file-list'))).not.toContain('Not backed up');

    await openFolder('d');
    expect(segments()).toEqual(['Docs', 'd']);
    expectCloudFolder('Live');
  });

  test('two folders with the same name expand independently', async () => {
    await browse(['2026-03-15/Live/a.mov', '2026-03-16/Live/b.mov']);
    const live = (day) => exactRow('Live', childrenOf(exactRow(day)));
    const toggle = (row) => click(row.querySelector('.tree-toggle'));

    await toggle(exactRow('2026-03-15'));
    await toggle(live('2026-03-15'));
    // A sort change draws the list again from the stored open folders.
    await click($('#file-sort-dir-btn'));

    expect(isOpen(exactRow('2026-03-15'))).toBe(true);
    expect(isOpen(live('2026-03-15'))).toBe(true);
    expect(isOpen(exactRow('2026-03-16'))).toBe(false);
    expect(isOpen(live('2026-03-16'))).toBe(false);
  });

  test('a name click after a search clears the search', async () => {
    await browse([], [
      dirEntry('photos'), fileEntry('a.png', { relativePath: 'photos/a.png' }), fileEntry('notes.txt'),
    ]);
    await search('photos');
    expect($('#file-search-clear').classList.contains('hidden')).toBe(false);

    await openFolder('photos');
    expect($('#file-search-input').value).toBe('');
    expect($('#file-search-clear').classList.contains('hidden')).toBe(true);
    expect(exactRow('a.png')).toBeTruthy();

    // The root view is not filtered either.
    await click($('.breadcrumb-root'));
    expect(exactRow('notes.txt')).toBeTruthy();
  });

  /** Deletes the only file of the open folder; the next status read no longer has it. */
  async function deleteOpenFile(env, relPath, remaining) {
    const url = '/backup/api/folders/1/file?path=' + encodeURIComponent(relPath);
    env.routes['GET ' + url] = () => http(200, { file: { missing_since: null }, versions: [] });
    env.routes['DELETE ' + url] = () => http(200, { kind: 'file' });
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], remaining.map(cloudFile)));
    await click(exactRow(relPath.split('/').pop()).querySelector('.cloud-delete-btn'));
    expect(deletes(env)).toEqual([{ method: 'DELETE', path: url }]);
  }

  test('deleting the last file of an open server-only folder returns to the root', async () => {
    const env = await browse(['d/Live/a.mov'], [fileEntry('keep.txt')]);
    await openFolder('d');
    await openFolder('Live');
    expect(segments()).toEqual(['Docs', 'd', 'Live']);
    await deleteOpenFile(env, 'd/Live/a.mov', []);

    expect(segments()).toEqual(['Docs']);
    expect($('.breadcrumb-root').classList.contains('active')).toBe(true);
    expect($('.breadcrumb-back')).toBeNull();
    expect(exactRow('keep.txt')).toBeTruthy();
  });

  test('it returns only as far as the nearest folder that is still there', async () => {
    const env = await browse(['d/e/a.txt', 'd/b.txt']);
    await openFolder('d');
    await openFolder('e');
    await deleteOpenFile(env, 'd/e/a.txt', ['d/b.txt']);

    expect(segments()).toEqual(['Docs', 'd']);
    expect(exactRow('b.txt')).toBeTruthy();
  });

  const details = () => ({
    file: {
      current: {
        id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
        created_at: 1700000000000, restored_from_version_id: null, device_name: 'PC',
      },
      missing_since: null,
    },
    versions: [{
      id: 11, version: 2, sha256: 'a'.repeat(64), size: 2048, mtime_ms: 1,
      created_at: 1700000000000, restored_from_version_id: null, device_name: 'PC',
    }],
  });
  const FILE_URL = '/backup/api/folders/1/file?path=a.txt';

  test.each([
    ['', []],
    ['skipped ', ['a.txt']],
  ])('the delete confirm of a %sserver-only file has only the base sentence', async (_label, skippedPaths) => {
    const env = await browse(['a.txt'], [], { skippedPaths });
    env.routes['GET ' + FILE_URL] = () => http(200, details());
    window.confirm.mockReturnValue(false);
    await click(exactRow('a.txt').querySelector('.cloud-delete-btn'));
    expect(window.confirm.mock.calls).toEqual([[BASE_DELETE('a.txt')]]);
  });

  test('the delete confirm of its current version has only the base sentence', async () => {
    const env = await browse(['a.txt']);
    env.routes['GET ' + FILE_URL] = () => http(200, details());
    window.confirm.mockReturnValue(false);
    await click(exactRow('a.txt').querySelector('.file-info-btn'));
    await click(btnIn($('#metadata-modal'), 'Move to bin'));
    expect(window.confirm.mock.calls).toEqual([['Move v2 to the server bin? It is kept for 90 days.']]);
    expect(deletes(env)).toEqual([]);
  });
});

describe('download a whole folder', () => {
  const ROOT = '/home/u/Docs';
  const cloudFile = (filePath, size = 20) => ({ path: filePath, current: { size, mtime_ms: 1 } });
  const CLOUD = [cloudFile('2026-03-1/a.jpg'), cloudFile('2026-03-1/Live/a.mov'), cloudFile('2026-03-15/b.jpg')];
  const job = (extra) => ({
    folderId: 1, prefix: '', state: 'running', reason: null, total: 3, done: 0, failed: 0,
    bytesTotal: 60, bytesDone: 0, failures: [], ...extra,
  });
  const END = { done: 3, bytesDone: 60, state: 'done' };

  const dlButton = () => $('#download-all-btn');
  const shown = (el) => Boolean(el) && !el.hidden && !el.closest('.hidden, [hidden]')
    && el.style.display !== 'none';
  const bar = () => $('#download-bar');
  const barText = () => (shown(bar()) ? text(bar()) : '');
  const barButton = (label) => (shown(bar()) ? button(bar(), label) : undefined);
  const dialog = () => $('#download-modal');
  const inDialog = (selector) => $('#download-modal ' + selector);
  const confirmBtn = () => inDialog('.download-confirm-btn');
  const cancelBtn = () => inDialog('.modal-close');
  const search = () => inDialog('#download-search');
  const title = () => text(inDialog('#download-modal-title'));
  const summary = () => text(inDialog('.download-summary'));
  const rows = () => [...document.querySelectorAll('#download-modal .download-list li')];
  const names = (list = rows()) => list.map((li) => li.querySelector('.download-name').textContent);
  const visibleNames = () => names(rows().filter(shown));
  const asListed = (files, prefix) => files
    .filter((f) => prefix === '' || f.path.startsWith(prefix + '/'))
    .map((f) => ({ path: f.path, size: f.current.size }));
  /** The main process answers the list from the same fixture as the statuses. */
  const listFrom = (env, files) => env.bridge.downloadList
    .mockImplementation(async (_folderId, prefix) => ok({ files: asListed(files, prefix) }));

  /** Clicks the header button, then Download in the list dialog. */
  async function startFromButton() {
    await click(dlButton());
    await click(confirmBtn());
  }

  async function emit(env, state) {
    for (const cb of env.downloadListeners) cb(state);
    await settle();
  }

  async function browse(cloudOnly = CLOUD, extra = {}, setup = () => {}) {
    const env = await signedInHome([folder(1, 'Docs'), folder(2, 'Other')], { 1: ROOT, 2: '/home/u/Other' });
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], cloudOnly, extra));
    listFrom(env, cloudOnly);
    setup(env);
    await openFiles(env, 1, ROOT);
    return env;
  }

  async function openDir(name) {
    const row = [...document.querySelectorAll('#file-list .file-item.is-dir')]
      .find((li) => text(li.querySelector('.file-name')) === name);
    await click(row.querySelector('.file-name'));
  }

  /** Clicks the header button and starts a job that the bridge accepts. */
  async function startJob(env, state = job()) {
    env.bridge.downloadAll.mockResolvedValue(ok({ started: true, state }));
    await startFromButton();
  }

  describe('the header button', () => {
    test('counts the cloud-only files below the current view', async () => {
      await browse();
      expect(shown(dlButton())).toBe(true);
      expect(text(dlButton())).toBe('Download 3 files');
      await openDir('2026-03-1');
      expect(text(dlButton())).toBe('Download 2 files');
      await openDir('Live');
      expect(text(dlButton())).toBe('Download 1 file');
      await click($('.breadcrumb-root'));
      expect(text(dlButton())).toBe('Download 3 files');
      await openDir('2026-03-15');
      expect(text(dlButton())).toBe('Download 1 file');
    });

    test('is hidden before the statuses load', async () => {
      const status = deferred();
      await browse(CLOUD, {}, (env) => env.bridge.localStatus.mockReturnValue(status.promise));
      expect(shown(dlButton())).toBe(false);
      status.resolve(statusesResponse([], CLOUD));
      await settle();
      expect(shown(dlButton())).toBe(true);
    });

    /** Shows the button first, then opens the same folder again after `change`. */
    async function reopened(change) {
      const env = await browse();
      expect(shown(dlButton())).toBe(true);
      window.Files.hide();
      change(env);
      await openFiles(env, 1, ROOT);
      return env;
    }

    test.each([
      ['with no cloud-only file', (env) => env.bridge.localStatus.mockResolvedValue(statusesResponse([], []))],
      ['when the folder is unavailable', (env) => env.bridge.localStatus
        .mockResolvedValue(statusesResponse([], CLOUD, { rootOk: false }))],
      ['when the folder cannot be listed',
        (env) => env.bridge.readDirectory.mockResolvedValue(fail('root_unavailable'))],
    ])('is hidden %s', async (_label, change) => {
      await reopened(change);
      expect(shown(dlButton())).toBe(false);
    });

    test('does not keep the count of the folder that was open before', async () => {
      const env = await browse();
      expect(shown(dlButton())).toBe(true);
      env.bridge.localStatus.mockResolvedValue(statusesResponse([], []));
      await openFiles(env, 2, '/home/u/Other');
      expect(shown(dlButton())).toBe(false);
    });
  });

  describe('confirm and start', () => {
    test.each([
      ['the top', [], '', 3, '60 B', ROOT],
      ['a folder', ['2026-03-1'], '2026-03-1', 2, '40 B', ROOT + '/2026-03-1'],
    ])('at %s, asks with the count, size and place', async (_label, dirs, prefix, n, size, place) => {
      const env = await browse();
      for (const d of dirs) await openDir(d);
      env.bridge.downloadAll.mockResolvedValue(ok({ started: true, state: job({ prefix, total: n }) }));
      await click(dlButton());
      expect(title()).toBe(`Download ${n} files?`);
      expect(summary()).toBe(`${size} into ${place}. Files already on this PC are not changed.`);
      expect(text(confirmBtn())).toBe(`Download ${n} files`);
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
      await click(confirmBtn());
      expect(env.bridge.downloadAll.mock.calls).toEqual([[1, prefix]]);
      expect(dialog()).toBeNull();
      expect(window.confirm).not.toHaveBeenCalled();
    });

    test('a nested view sends its whole path', async () => {
      const env = await browse();
      await openDir('2026-03-1');
      await openDir('Live');
      await startJob(env);
      expect(env.bridge.downloadAll.mock.calls).toEqual([[1, '2026-03-1/Live']]);
    });

    test.each([
      ['Cancel', () => click(cancelBtn())],
      ['Escape', async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await settle();
      }],
    ])('%s in the dialog starts nothing and leaves no dialog', async (_label, refuse) => {
      const env = await browse();
      await click(dlButton());
      expect(dialog()).toBeTruthy();
      await refuse();
      expect(dialog()).toBeNull();
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
      expect(shown(bar())).toBe(false);
      expect(dlButton().disabled).toBe(false);
    });

    const SHORT = { started: false, reason: 'not_enough_space', need: 2 * 1024 * 1024 * 1024, free: 5 * 1024 * 1024 };
    const SHORT_TEXT = 'Not enough space on this disk: 2.0 GB needed, 5.0 MB free. Nothing was downloaded.';

    test('too little space shows in the bar with both sizes, until Dismiss', async () => {
      const env = await browse();
      env.bridge.downloadAll.mockResolvedValue(ok(SHORT));
      await startFromButton();
      expect(barText()).toContain(SHORT_TEXT);
      expect(barButton('Cancel')).toBeUndefined();
      expect(toasts(env)).toEqual([]);
      expect(dlButton().disabled).toBe(false);
      await openDir('2026-03-1');
      expect(barText()).toContain(SHORT_TEXT);
      await click(barButton('Dismiss'));
      expect(shown(bar())).toBe(false);
    });

    test('the space message belongs to its folder only', async () => {
      const env = await browse();
      env.bridge.downloadAll.mockResolvedValue(ok(SHORT));
      await startFromButton();
      await openFiles(env, 2, '/home/u/Other');
      expect(barText()).not.toContain('Not enough space');
    });

    test('a refused start says why', async () => {
      const env = await browse();
      env.bridge.downloadAll.mockResolvedValue(fail('root_unavailable'));
      await startFromButton();
      expect(toasts(env)).toContain('Folder is not available.');
      expect(shown(bar())).toBe(false);
      expect(dlButton().disabled).toBe(false);
    });

    test('while a job runs the button is disabled and the bar shows the progress', async () => {
      const env = await browse();
      await startJob(env);
      expect(shown(dlButton()) && !dlButton().disabled).toBe(false);
      expect(barText()).toMatch(/Downloading [01] of 3 · 0 B of 60 B/);
      expect(barButton('Cancel')).toBeTruthy();
      expect(barButton('Dismiss')).toBeUndefined();
      await emit(env, job({ done: 1, bytesDone: 20 }));
      expect(barText()).toMatch(/Downloading [12] of 3 · 20 B of 60 B/);
    });

    test('Cancel asks the main process and says Stopping, then Cancelled with the count', async () => {
      const env = await browse();
      await startJob(env);
      await click(barButton('Cancel'));
      expect(env.bridge.cancelDownload).toHaveBeenCalledTimes(1);
      expect(barText()).toContain('Stopping…');
      expect(barText()).not.toContain('after this file');
      // The state of the file that was already running arrives after the click.
      await emit(env, job({ done: 1, bytesDone: 20 }));
      expect(barText()).toContain('Stopping…');
      await emit(env, job({ state: 'cancelled', done: 1, bytesDone: 20 }));
      expect(barText()).toContain('Cancelled. 1 of 3 downloaded.');
      expect(barText()).not.toContain('Stopp');
    });
  });

  describe('the end of a job', () => {
    async function ended(extra) {
      const env = await browse();
      await startJob(env);
      await emit(env, job(extra));
      return env;
    }

    test.each([
      ['done', END, 'Downloaded 3 files.'],
      ['cancelled', { state: 'cancelled', done: 1 }, 'Cancelled. 1 of 3 downloaded.'],
      ['disk_full', { state: 'disk_full', done: 2 },
        'The disk is full. 2 of 3 downloaded. Free some space, then download again.'],
      ['stopped, folder in the bin', { state: 'stopped', reason: 'folder_in_bin', done: 1 },
        'Could not continue. 1 of 3 downloaded.',
        'This folder is in the server bin. Restore it on the web page, or stop backing it up here.'],
      ['stopped, not linked', { state: 'stopped', reason: 'not_linked', done: 0 },
        'Could not continue. 0 of 3 downloaded.', 'This folder is not linked on this PC.'],
    ])('%s has its text and can be dismissed', async (_label, extra, expected, why = '') => {
      await ended(extra);
      expect(barText()).toContain(expected);
      expect(barText()).toContain(why);
      expect(barText()).not.toContain('Downloading');
      expect(barText()).not.toContain('could not be downloaded');
      expect(bar().querySelector('details')).toBeNull();
      expect(barButton('Cancel')).toBeUndefined();
      await click(barButton('Dismiss'));
      expect(shown(bar())).toBe(false);
    });

    test.each(['too_many_errors', 'signed_out'])('the reason %s adds no unknown-error sentence', async (reason) => {
      await ended({ state: 'stopped', reason, done: 1 });
      expect(barText()).toContain('Could not continue. 1 of 3 downloaded.');
      expect(barText()).not.toContain('Something went wrong');
      expect(barText()).not.toMatch(/null|undefined|too_many_errors|signed_out/);
    });

    test('failures are counted and listed, with the text for a name clash', async () => {
      await ended({
        state: 'done', done: 1, failed: 2,
        failures: [{ path: 'd/A.jpg', code: 'name_clash' }, { path: 'd/x.jpg', code: 'download_failed' }],
      });
      expect(text(bar().querySelector('.download-bar-text')))
        .toBe('Downloaded 1 of 3 files. 2 could not be downloaded.');
      // One headline: the count of failures is not said twice.
      expect(barText().match(/could not be downloaded/g)).toHaveLength(1);
      expect(text(bar().querySelector('summary'))).toBe('Show failed files');
      expect(barText()).not.toContain('more');
      const list = bar().querySelector('details');
      expect(list).toBeTruthy();
      expect(text(list)).toContain('d/A.jpg');
      expect(text(list)).toContain('d/x.jpg');
      expect(text(list)).toContain('A file with the same name, but different capital letters, is already there.');
    });

    test('a server file name is shown as text, never as markup', async () => {
      await ended({ state: 'done', done: 2, failed: 1, failures: [{ path: XSS, code: 'download_failed' }] });
      expect(text(bar().querySelector('details'))).toContain(XSS);
      expect(bar().querySelector('img')).toBeNull();
    });

    test('the list and statuses are read once at the end, and the button follows', async () => {
      const env = await browse();
      await startJob(env);
      const reads = env.bridge.readDirectory.mock.calls.length;
      const statuses = env.bridge.localStatus.mock.calls.length;
      env.bridge.localStatus.mockResolvedValue(statusesResponse([], [CLOUD[0]]));
      await emit(env, job({ state: 'cancelled', done: 2 }));
      await new Promise((r) => setTimeout(r, 250));
      await settle();
      expect(env.bridge.readDirectory.mock.calls.length).toBe(reads + 1);
      expect(env.bridge.localStatus.mock.calls.length).toBe(statuses + 1);
      expect(text(dlButton())).toBe('Download 1 file');
      expect(dlButton().disabled).toBe(false);
    });
  });

  describe('list refresh during a job', () => {
    const pause = async () => {
      await new Promise((r) => setTimeout(r, 250));
      await settle();
    };
    const counts = (env) => [env.bridge.readDirectory.mock.calls.length, env.bridge.localStatus.mock.calls.length];

    test('a folder change is ignored while the job runs, and works again after it', async () => {
      const env = await browse();
      await startJob(env);
      const before = counts(env);
      env.dirChange({ folderId: 1 });
      await pause();
      expect(counts(env)).toEqual(before);
      await emit(env, job(END));
      await pause();
      const after = counts(env);
      env.dirChange({ folderId: 1 });
      await pause();
      expect(counts(env)).toEqual([after[0] + 1, after[1] + 1]);
    });

    test('a job of another folder does not stop the refresh', async () => {
      const env = await browse(CLOUD, {}, (e) => e.bridge.getDownload.mockResolvedValue(ok(job({ folderId: 2 }))));
      expect(env.bridge.getDownload).toHaveBeenCalled();
      const before = counts(env);
      env.dirChange({ folderId: 1 });
      await pause();
      expect(counts(env)).toEqual([before[0] + 1, before[1] + 1]);
    });

    test('the list is read again every 100 files', async () => {
      const env = await browse();
      const big = (done) => job({ total: 250, done });
      await startJob(env, big(0));
      const before = counts(env);
      await emit(env, big(1));
      await emit(env, big(99));
      await pause();
      expect(counts(env)).toEqual(before);
      await emit(env, big(100));
      await pause();
      expect(counts(env)).toEqual([before[0] + 1, before[1] + 1]);
      await emit(env, big(101));
      await emit(env, big(199));
      await pause();
      expect(counts(env)).toEqual([before[0] + 1, before[1] + 1]);
      await emit(env, big(200));
      await pause();
      expect(counts(env)).toEqual([before[0] + 2, before[1] + 2]);
    });
  });

  describe('which folder the bar belongs to', () => {
    test.each([
      ['a running job', job({ done: 1, bytesDone: 20 }), /Downloading [12] of 3 · 20 B of 60 B/],
      ['a finished job', job({ state: 'disk_full', done: 2 }), /The disk is full\. 2 of 3 downloaded\./],
    ])('opening the folder again shows %s', async (_label, state, expected) => {
      const env = await browse();
      window.Files.hide();
      env.bridge.getDownload.mockResolvedValue(ok(state));
      await openFiles(env, 1, ROOT);
      expect(env.bridge.getDownload).toHaveBeenCalled();
      expect(barText()).toMatch(expected);
      if (state.state === 'running') {
        expect(shown(dlButton()) && !dlButton().disabled).toBe(false);
        await click(barButton('Cancel'));
        expect(env.bridge.cancelDownload).toHaveBeenCalledTimes(1);
      }
    });

    test('with no job the folder asks for the state and shows no bar', async () => {
      const env = await browse();
      expect(env.bridge.getDownload).toHaveBeenCalled();
      expect(shown(bar())).toBe(false);
    });

    const ELSEWHERE = 'A download is running in another folder.';

    test('a job of another folder shows one line and Cancel, with none of its counts', async () => {
      const env = await browse(CLOUD, {}, (e) => e.bridge.getDownload.mockResolvedValue(ok(job({ folderId: 2 }))));
      expect(text(bar().querySelector('.download-bar-text'))).toBe(ELSEWHERE);
      await emit(env, job({ folderId: 2, done: 2 }));
      expect(text(bar().querySelector('.download-bar-text'))).toBe(ELSEWHERE);
      expect(barText()).not.toContain('Downloading');
      expect(dlButton().disabled).toBe(true);
      await click(barButton('Cancel'));
      expect(env.bridge.cancelDownload).toHaveBeenCalledTimes(1);
      expect(barText()).toContain('Stopping…');
      // The end of that job is not the business of this folder.
      await emit(env, job({ folderId: 2, state: 'cancelled', done: 2 }));
      expect(shown(bar())).toBe(false);
      expect(dlButton().disabled).toBe(false);
      // The same listener does paint a job of the open folder.
      await emit(env, job({ done: 1 }));
      expect(barText()).toContain('Downloading');
    });

    test('progress after the folder view closed changes nothing', async () => {
      const env = await browse();
      await startJob(env);
      window.Files.hide();
      const reads = env.bridge.readDirectory.mock.calls.length;
      await emit(env, job(END));
      expect(shown(bar())).toBe(false);
      expect(env.bridge.readDirectory.mock.calls.length).toBe(reads);
    });

    test('the bar stays while the user moves between folders of the job', async () => {
      const env = await browse();
      await startJob(env);
      await openDir('2026-03-1');
      expect(barText()).toContain('Downloading');
    });
  });

  describe('getting ready', () => {
    /** Clicks the button; the answer of the main process is held. */
    async function held() {
      const env = await browse();
      const answer = deferred();
      env.bridge.downloadAll.mockReturnValue(answer.promise);
      await startFromButton();
      return { env, answer };
    }

    test('the bar shows at once with Cancel, and the button is disabled', async () => {
      const { answer } = await held();
      expect(text(bar().querySelector('.download-bar-text'))).toBe('Getting ready…');
      expect(barButton('Cancel')).toBeTruthy();
      expect(barButton('Dismiss')).toBeUndefined();
      expect(dlButton().disabled).toBe(true);
      answer.resolve(ok({ started: true, state: job() }));
      await settle();
      expect(barText()).toContain('Downloading');
      expect(barText()).not.toContain('Getting ready');
    });

    test('Cancel during the start reaches the main process and stays shown', async () => {
      const { env, answer } = await held();
      await click(barButton('Cancel'));
      expect(env.bridge.cancelDownload).toHaveBeenCalledTimes(1);
      expect(barText()).toContain('Cancelling…');
      expect(barButton('Cancel').disabled).toBe(true);
      answer.resolve(ok({ started: true, state: job({ state: 'cancelled' }) }));
      await settle();
      expect(barText()).toContain('Cancelled. 0 of 3 downloaded.');
    });

    test.each([
      ['nothing to do', ok({ started: false, reason: 'nothing' })],
      ['a refusal', fail('root_unavailable')],
    ])('the bar goes away on %s', async (_label, response) => {
      const { answer } = await held();
      expect(shown(bar())).toBe(true);
      answer.resolve(response);
      await settle();
      expect(shown(bar())).toBe(false);
      expect(dlButton().disabled).toBe(false);
    });

    test('the end of the last job does not stay under a new start', async () => {
      const env = await browse();
      await startJob(env);
      await emit(env, job({ state: 'cancelled', done: 1 }));
      expect(barText()).toContain('Cancelled.');
      env.bridge.downloadAll.mockReturnValue(deferred().promise);
      await startFromButton();
      expect(barText()).toContain('Getting ready…');
      expect(barText()).not.toContain('Cancelled.');
    });
  });

  describe('failure texts', () => {
    const failed = async (failures, extra) => {
      const env = await browse();
      await startJob(env);
      await emit(env, job({ state: 'done', done: 2, failed: failures.length, failures, ...extra }));
    };
    const lines = () => [...bar().querySelectorAll('details li')].map(text);
    const GONE = 'This file is no longer on the server.';
    const UNSAFE = 'This file cannot be saved here safely.';
    const GENERIC = 'Could not download this file.';

    test.each([
      ['file_not_found', GONE], ['version_not_found', GONE],
      ['symlink_target', UNSAFE], ['outside_root', UNSAFE], ['invalid_local_name', UNSAFE],
      ['unsupported_path', UNSAFE], ['local_not_file', UNSAFE],
      ['local_changed', 'The file changed on this PC during the download. It was not changed.'],
      ['file_in_use', 'Close the file in other programs and try again.'],
      ['download_failed', GENERIC], ['server_unavailable', GENERIC], ['internal_error', GENERIC],
      ['some_new_code', GENERIC],
    ])('%s reads in plain words', async (code, words) => {
      await failed([{ path: 'd/x.jpg', code }]);
      expect(lines()).toEqual(['d/x.jpg — ' + words]);
    });

    test('a cut list says how many more', async () => {
      const failures = Array.from({ length: 20 }, (_, i) => ({ path: 'f' + i, code: 'download_failed' }));
      await failed(failures, { total: 27, failed: 25 });
      expect(lines()).toHaveLength(21);
      expect(lines()[20]).toBe('and 5 more');
    });

    test('too many errors says what to do', async () => {
      const env = await browse();
      await startJob(env);
      await emit(env, job({ state: 'stopped', reason: 'too_many_errors', done: 1 }));
      expect(text(bar().querySelector('.download-bar-text'))).toBe('Could not continue. 1 of 3 downloaded. '
        + 'Several files failed in a row. Check your connection, then download again.');
    });
  });

  describe('the place in the confirm', () => {
    test.each([
      ['a Windows folder', 'C:\\Users\\u\\Docs', 'C:\\Users\\u\\Docs\\2026-03-1\\Live'],
      ['a Windows folder with forward slashes', 'C:/Users/u/Docs', 'C:\\Users\\u\\Docs\\2026-03-1\\Live'],
      ['a Windows drive', 'D:\\', 'D:\\2026-03-1\\Live'],
      ['a network share', '\\\\nas\\u', '\\\\nas\\u\\2026-03-1\\Live'],
      ['the Linux root', '/', '/2026-03-1/Live'],
    ])('for %s uses one kind of slash', async (_label, root, place) => {
      const env = await signedInHome([folder(1, 'Docs')], { 1: root });
      env.bridge.localStatus.mockResolvedValue(statusesResponse([], CLOUD));
      listFrom(env, CLOUD);
      await openFiles(env, 1, root);
      await openDir('2026-03-1');
      await openDir('Live');
      await click(dlButton());
      expect(summary()).toContain(' into ' + place + '. Files already');
    });
  });

  describe('the list dialog', () => {
    const LOADING = 'Reading the list of files… A running backup of this folder finishes first.';
    const MIXED = [
      cloudFile('trip/Zebra.JPG', 1024), cloudFile('trip/apple.txt', 2048),
      cloudFile('trip/sub/Needle.txt', 5), cloudFile('other.bin', 7),
    ];

    /** Opens the dialog in the folder `trip`. */
    async function inTrip() {
      const env = await browse(MIXED);
      await openDir('trip');
      await click(dlButton());
      return env;
    }

    /** Clicks the header button; the list answer is held. */
    async function loading(cloudOnly = CLOUD) {
      const env = await browse(cloudOnly);
      const answer = deferred();
      env.bridge.downloadList.mockReturnValue(answer.promise);
      await click(dlButton());
      return { env, answer };
    }

    async function type(value) {
      search().value = value;
      search().dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
    }

    async function escape(target) {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await settle();
    }

    test('is a labelled dialog with the search box focused', async () => {
      await inTrip();
      await new Promise((r) => setTimeout(r, 100));
      const box = inDialog('[role="dialog"]');
      expect(box.getAttribute('aria-modal')).toBe('true');
      expect(box.getAttribute('aria-labelledby')).toBe('download-modal-title');
      expect(box.classList.contains('download-card')).toBe(true);
      expect(dialog().classList.contains('modal-visible')).toBe(true);
      expect(search().type).toBe('search');
      expect(search().getAttribute('placeholder')).toBe('Search files…');
      expect(search().getAttribute('aria-label')).toBe('Search the files to download');
      expect(document.activeElement).toBe(search());
      expect(text(cancelBtn())).toBe('Cancel');
    });

    test('lists every file relative to the view, with its size, in the given order', async () => {
      const env = await inTrip();
      expect(env.bridge.downloadList.mock.calls).toEqual([[1, 'trip']]);
      expect(names()).toEqual(['Zebra.JPG', 'apple.txt', 'sub/Needle.txt']);
      expect(rows().map((li) => text(li.querySelector('.download-size')))).toEqual(['1.0 KB', '2.0 KB', '5 B']);
      expect(title()).toBe('Download 3 files?');
      expect(summary()).toBe('3.0 KB into ' + ROOT + '/trip. Files already on this PC are not changed.');
      expect(visibleNames()).toHaveLength(3);
      expect(shown(inDialog('.download-shown'))).toBe(false);
      expect(shown(inDialog('.file-search-empty'))).toBe(false);
      expect(confirmBtn().disabled).toBe(false);
    });

    test('at the top the names are whole paths', async () => {
      await browse(MIXED);
      await click(dlButton());
      expect(names()).toEqual(['trip/Zebra.JPG', 'trip/apple.txt', 'trip/sub/Needle.txt', 'other.bin']);
    });

    test('shows the answer of the main process, not the count the view had', async () => {
      const env = await browse();
      expect(text(dlButton())).toBe('Download 3 files');
      env.bridge.downloadList.mockResolvedValue(ok({ files: [{ path: 'late.txt', size: 9 }] }));
      await click(dlButton());
      expect(env.bridge.downloadList.mock.calls).toEqual([[1, '']]);
      expect(names()).toEqual(['late.txt']);
      expect(title()).toBe('Download 1 file?');
      expect(summary()).toBe('9 B into ' + ROOT + '. Files already on this PC are not changed.');
      expect(text(confirmBtn())).toBe('Download 1 file');
    });

    test('while the list is read, Download is disabled and starts nothing', async () => {
      const { env, answer } = await loading();
      expect(title()).toBe('Download files');
      expect(summary()).toBe(LOADING);
      expect(text(confirmBtn())).toBe('Download');
      expect(confirmBtn().disabled).toBe(true);
      expect(rows()).toHaveLength(0);
      await click(confirmBtn());
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
      expect(dialog()).toBeTruthy();
      answer.resolve(ok({ files: asListed(CLOUD, '') }));
      await settle();
      expect(confirmBtn().disabled).toBe(false);
      expect(rows()).toHaveLength(3);
    });

    test.each([
      ['the list', ok({ files: asListed(CLOUD, '') })],
      ['an empty list', ok({ files: [] })],
      ['a failure', fail('root_unavailable')],
    ])('Cancel while loading, then %s, changes nothing', async (_label, response) => {
      const { env, answer } = await loading();
      await click(cancelBtn());
      expect(dialog()).toBeNull();
      answer.resolve(response);
      await settle();
      expect(dialog()).toBeNull();
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
      expect(toasts(env)).toEqual([]);
      expect(shown(bar())).toBe(false);
      expect(dlButton().disabled).toBe(false);
    });

    test('text typed while the list loads filters the rows when they arrive', async () => {
      const { answer } = await loading(MIXED);
      await type('needle');
      answer.resolve(ok({ files: asListed(MIXED, '') }));
      await settle();
      expect(visibleNames()).toEqual(['trip/sub/Needle.txt']);
      expect(text(inDialog('.download-shown'))).toBe('Showing 1 of 4 files. Download gets all 4 files.');
    });

    test('search ignores case, says how many are shown, and Download still gets all', async () => {
      const env = await inTrip();
      env.bridge.downloadAll.mockResolvedValue(ok({ started: true, state: job({ prefix: 'trip' }) }));
      await type('NEEDLE');
      expect(visibleNames()).toEqual(['sub/Needle.txt']);
      expect(rows()).toHaveLength(3);
      const count = inDialog('.download-shown');
      expect(shown(count)).toBe(true);
      expect(count.getAttribute('aria-live')).toBe('polite');
      expect(text(count)).toBe('Showing 1 of 3 files. Download gets all 3 files.');
      expect(shown(inDialog('.file-search-empty'))).toBe(false);
      expect(title()).toBe('Download 3 files?');
      expect(text(confirmBtn())).toBe('Download 3 files');
      await type('zebra.j');
      expect(visibleNames()).toEqual(['Zebra.JPG']);
      await click(confirmBtn());
      expect(env.bridge.downloadAll.mock.calls).toEqual([[1, 'trip']]);
      expect(dialog()).toBeNull();
    });

    test('a search with no match says so, and clearing it shows every row again', async () => {
      await inTrip();
      await type('zzz');
      expect(visibleNames()).toEqual([]);
      expect(shown(inDialog('.file-search-empty'))).toBe(true);
      expect(text(inDialog('.file-search-empty'))).toBe('No files match your search.');
      expect(text(inDialog('.download-shown'))).toBe('Showing 0 of 3 files. Download gets all 3 files.');
      await type('');
      expect(visibleNames()).toHaveLength(3);
      expect(shown(inDialog('.file-search-empty'))).toBe(false);
      expect(shown(inDialog('.download-shown'))).toBe(false);
    });

    test('search looks at the name in the view, not at the path above it', async () => {
      await inTrip();
      await type('trip');
      expect(visibleNames()).toEqual([]);
      await type('sub/');
      expect(visibleNames()).toEqual(['sub/Needle.txt']);
    });

    const clearBtn = () => inDialog('#download-search-clear');
    /** A real click moves the focus to the button first. */
    async function clear() {
      clearBtn().focus();
      await click(clearBtn());
    }

    test('the clear button shows only while the search has text', async () => {
      await inTrip();
      expect(clearBtn().getAttribute('aria-label')).toBe('Clear search');
      expect(clearBtn().getAttribute('type')).toBe('button');
      expect(shown(clearBtn())).toBe(false);
      await type('a');
      expect(shown(clearBtn())).toBe(true);
      await type('');
      expect(shown(clearBtn())).toBe(false);
    });

    test.each(['needle', 'zzz'])('the clear button empties the search "%s" and shows every row', async (query) => {
      const env = await inTrip();
      await type(query);
      await clear();
      expect(dialog()).toBeTruthy();
      expect(search().value).toBe('');
      expect(visibleNames()).toEqual(['Zebra.JPG', 'apple.txt', 'sub/Needle.txt']);
      expect(shown(inDialog('.download-shown'))).toBe(false);
      expect(shown(inDialog('.file-search-empty'))).toBe(false);
      expect(shown(clearBtn())).toBe(false);
      expect(document.activeElement).toBe(search());
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
    });

    test('text cleared while the list loads leaves every row when they arrive', async () => {
      const { answer } = await loading(MIXED);
      await type('needle');
      await clear();
      expect(search().value).toBe('');
      expect(shown(clearBtn())).toBe(false);
      answer.resolve(ok({ files: asListed(MIXED, '') }));
      await settle();
      expect(visibleNames()).toHaveLength(4);
      expect(shown(inDialog('.download-shown'))).toBe(false);
    });

    test('an expired sign-in closes the dialog, and a late answer does nothing', async () => {
      const { env, answer } = await loading();
      expect(dialog()).toBeTruthy();
      env.app.signedIn = false;
      env.authExpired();
      await settle();
      expectSignInCard();
      expect(dialog()).toBeNull();
      answer.resolve(ok({ files: asListed(CLOUD, '') }));
      await settle();
      expect(dialog()).toBeNull();
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
    });

    test('Escape with search text keeps the dialog; Escape with an empty box closes it', async () => {
      await inTrip();
      await type('apple');
      await escape(search());
      expect(dialog()).toBeTruthy();
      await type('');
      await escape(search());
      expect(dialog()).toBeNull();
    });

    test.each([
      ['a refusal', (env) => env.bridge.downloadList.mockResolvedValue(fail('root_unavailable')),
        'Folder is not available.'],
      ['a lost call', (env) => env.bridge.downloadList.mockRejectedValue(new Error('ipc')), ''],
    ])('%s closes the dialog and shows an error toast', async (_label, change, words) => {
      const env = await browse();
      change(env);
      await click(dlButton());
      expect(env.bridge.downloadList).toHaveBeenCalledTimes(1);
      expect(dialog()).toBeNull();
      expect(env.toast).toHaveBeenCalledTimes(1);
      expect(env.toast.mock.calls[0][1]).toBe('error');
      if (words) expect(env.toast.mock.calls[0][0]).toBe(words);
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
    });

    test('signed_out checks the session and shows no toast', async () => {
      const env = await browse();
      env.bridge.downloadList.mockResolvedValue(fail('signed_out'));
      const session = jest.spyOn(window.Auth, 'checkSession').mockImplementation(() => {});
      await click(dlButton());
      expect(session).toHaveBeenCalledTimes(1);
      expect(toasts(env)).toEqual([]);
      expect(dialog()).toBeNull();
    });

    test('an empty list closes the dialog, says so and reads the statuses again', async () => {
      const env = await browse();
      env.bridge.downloadList.mockResolvedValue(ok({ files: [] }));
      const reads = env.bridge.localStatus.mock.calls.length;
      env.bridge.localStatus.mockResolvedValue(statusesResponse([], []));
      await click(dlButton());
      expect(dialog()).toBeNull();
      expect(env.toast.mock.calls).toEqual([['No files to download.', 'info']]);
      expect(env.bridge.localStatus.mock.calls.length).toBe(reads + 1);
      expect(shown(dlButton())).toBe(false);
    });

    test.each([
      ['opening another folder', (env) => openFiles(env, 2, '/home/u/Other')],
      ['closing the folder view', async () => { window.Files.hide(); await settle(); }],
    ])('%s closes the dialog, and a late answer does nothing', async (_label, leave) => {
      const { env, answer } = await loading();
      expect(dialog()).toBeTruthy();
      await leave(env);
      expect(dialog()).toBeNull();
      answer.resolve(ok({ files: asListed(CLOUD, '') }));
      await settle();
      expect(dialog()).toBeNull();
      expect(toasts(env)).toEqual([]);
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
    });

    test('a second click replaces the dialog, and the first answer is dropped', async () => {
      const env = await browse();
      const first = deferred();
      const second = deferred();
      env.bridge.downloadList.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      await click(dlButton());
      await click(dlButton());
      expect(document.querySelectorAll('#download-modal')).toHaveLength(1);
      second.resolve(ok({ files: [{ path: 'second.txt', size: 1 }] }));
      await settle();
      first.resolve(ok({ files: [{ path: 'first.txt', size: 1 }] }));
      await settle();
      expect(names()).toEqual(['second.txt']);
    });

    test('a job that starts while the dialog is open stops a second start', async () => {
      const env = await browse();
      await click(dlButton());
      expect(confirmBtn().disabled).toBe(false);
      await emit(env, job());
      await click(confirmBtn());
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
    });

    test('b and / do nothing behind the dialog, and b works again after it', async () => {
      const env = await browse();
      const press = async (key) => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await settle();
      };
      await click(dlButton());
      expect(dialog()).toBeTruthy();
      await press('b');
      expect(env.bridge.backupFolder).not.toHaveBeenCalled();
      await press('/');
      expect(document.activeElement).not.toBe($('#file-search-input'));
      await click(cancelBtn());
      await press('b');
      expect(env.bridge.backupFolder).toHaveBeenCalledTimes(1);
    });

    test('a server file name is shown as text, never as markup', async () => {
      await browse([cloudFile(XSS)]);
      await click(dlButton());
      expect(names()).toEqual([XSS]);
      expect(dialog().querySelector('img')).toBeNull();
    });
  });

  // A job runs and a status read comes in from elsewhere, such as an automatic backup.
  describe('statuses that arrive during a job', () => {
    const pause = async () => {
      await new Promise((r) => setTimeout(r, 250));
      await settle();
    };
    const before = [dirEntry('d')];
    const after = [dirEntry('d'), fileEntry('a.jpg', { relativePath: 'd/a.jpg' })];
    const mark = () => rowFor('d').querySelector('.backup-status').getAttribute('aria-label');

    async function running() {
      const env = await browse([cloudFile('d/a.jpg'), cloudFile('d/b.jpg')], {},
        (e) => e.bridge.readDirectory.mockResolvedValue(entriesResponse(before)));
      await startJob(env, job({ total: 2 }));
      // d/a.jpg is now on the PC and was changed there.
      env.bridge.readDirectory.mockResolvedValue(entriesResponse(after));
      env.bridge.localStatus.mockResolvedValue(
        statusesResponse([{ path: 'd/a.jpg', status: 'outdated' }], [cloudFile('d/b.jpg')]));
      return env;
    }

    test('after an automatic backup the list is read again with them', async () => {
      const env = await running();
      const reads = env.bridge.readDirectory.mock.calls.length;
      env.schedulerState({ folderId: 1, state: 'done' });
      await pause();
      expect(env.bridge.readDirectory.mock.calls.length).toBe(reads + 1);
      expect(rowFor('a.jpg')).toBeTruthy();
      expect(mark()).toBe('Folder has changes not backed up');
    });

    test('a read that began during the job and ends after it also reads the list', async () => {
      const env = await running();
      env.bridge.readDirectory.mockResolvedValue(entriesResponse(before));
      const slow = deferred();
      env.bridge.localStatus.mockReturnValueOnce(slow.promise);
      env.schedulerState({ folderId: 1, state: 'done' });
      await pause();
      await emit(env, job({ state: 'done', total: 2, done: 2 }));
      await pause();
      env.bridge.readDirectory.mockResolvedValue(entriesResponse(after));
      const reads = env.bridge.readDirectory.mock.calls.length;
      slow.resolve(statusesResponse([{ path: 'd/a.jpg', status: 'outdated' }], [cloudFile('d/b.jpg')]));
      await settle();
      expect(env.bridge.readDirectory.mock.calls.length).toBe(reads + 1);
      expect(mark()).toBe('Folder has changes not backed up');
    });

    test('when the list cannot be read, the new statuses are not put over the old list', async () => {
      const env = await running();
      env.bridge.readDirectory.mockResolvedValue(fail('root_unavailable'));
      env.schedulerState({ folderId: 1, state: 'done' });
      await pause();
      expect(rowFor('d')).toBeUndefined();
      expect($('#file-list').textContent).toContain('Folder is not available.');
    });
  });

  describe('newer server files', () => {
    const newerFile = (filePath, size = 20) => ({ path: filePath, size, sha256: 'b'.repeat(64) });
    const NEWER = [
      newerFile('2026-03-1/r1.jpg', 30),
      newerFile('2026-03-1/Live/r2.mov', 40),
      newerFile('2026-03-15/r3.jpg', 50),
    ];
    /** downloadList answers cloud-only then replaceable with replace:true, filtered by prefix. */
    const mixedList = (env, cloudList, replaceList) => env.bridge.downloadList
      .mockImplementation(async (_folderId, prefix) => ok({
        files: [
          ...asListed(cloudList, prefix),
          ...replaceList
            .filter((f) => prefix === '' || f.path.startsWith(prefix + '/'))
            .map((f) => ({ path: f.path, size: f.size, replace: true })),
        ],
      }));
    const typeSearch = async (value) => {
      search().value = value;
      search().dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
    };

    test('the header button counts cloud-only and replaceable newer files below the current view', async () => {
      await browse(CLOUD, { replaceable: NEWER }, (env) => mixedList(env, CLOUD, NEWER));
      expect(shown(dlButton())).toBe(true);
      expect(text(dlButton())).toBe('Download 6 files');
      await openDir('2026-03-1');
      expect(text(dlButton())).toBe('Download 4 files');
      await openDir('Live');
      expect(text(dlButton())).toBe('Download 2 files');
      await click($('.breadcrumb-root'));
      expect(text(dlButton())).toBe('Download 6 files');
      await openDir('2026-03-15');
      expect(text(dlButton())).toBe('Download 2 files');
    });

    test('the header button shows when only replaceable newer files exist', async () => {
      const only = [newerFile('2026-03-1/r1.jpg')];
      await browse([], { replaceable: only }, (env) => mixedList(env, [], only));
      expect(shown(dlButton())).toBe(true);
      expect(text(dlButton())).toBe('Download 1 file');
    });

    test.each([
      ['with no cloud-only or replaceable files', (env) =>
        env.bridge.localStatus.mockResolvedValue(statusesResponse([], []))],
      ['when the folder is unavailable with replaceable files', (env) =>
        env.bridge.localStatus.mockResolvedValue(statusesResponse([], [], {
          rootOk: false, replaceable: [newerFile('2026-03-1/r1.jpg')],
        }))],
    ])('the header button is hidden %s', async (_label, change) => {
      const env = await browse(CLOUD, { replaceable: NEWER });
      expect(shown(dlButton())).toBe(true);
      window.Files.hide();
      change(env);
      await openFiles(env, 1, ROOT);
      expect(shown(dlButton())).toBe(false);
    });

    test.each([
      ['no newer rows', [
        { path: '2026-03-1/a.jpg', size: 1024 },
        { path: '2026-03-1/Live/a.mov', size: 1024 },
      ], 'Download 2 files?', '2.0 KB into ' + ROOT + '. Files already on this PC are not changed.'],
      ['one newer row with mixed bytes', [
        { path: '2026-03-1/a.jpg', size: 1024 },
        { path: '2026-03-1/Live/a.mov', size: 2048 },
        { path: '2026-03-1/r1.jpg', size: 4096, replace: true },
      ], 'Download 3 files?', '7.0 KB into ' + ROOT
        + '. 1 newer file replaces the local copy only if it did not change here.'],
      ['two newer rows with mixed bytes', [
        { path: '2026-03-1/a.jpg', size: 1024 },
        { path: '2026-03-1/r1.jpg', size: 2048, replace: true },
        { path: '2026-03-1/r2.jpg', size: 3072, replace: true },
      ], 'Download 3 files?', '6.0 KB into ' + ROOT
        + '. 2 newer files replace the local copies only if they did not change here.'],
    ])('the modal summary is exact with %s', async (_label, files, expectedTitle, expectedSummary) => {
      const env = await browse(CLOUD, { replaceable: NEWER });
      env.bridge.downloadList.mockResolvedValue(ok({ files }));
      await click(dlButton());
      expect(title()).toBe(expectedTitle);
      expect(summary()).toBe(expectedSummary);
    });

    test('only replaceable rows carry the Newer on server tag and search still matches the name', async () => {
      const only = [newerFile('2026-03-1/r1.jpg', 30)];
      await browse(CLOUD, { replaceable: only }, (env) => mixedList(env, CLOUD, only));
      await openDir('2026-03-1');
      await click(dlButton());
      expect(names()).toEqual(['a.jpg', 'Live/a.mov', 'r1.jpg']);
      const list = rows();
      expect(list[0].querySelector('.download-tag')).toBeNull();
      expect(list[1].querySelector('.download-tag')).toBeNull();
      expect(list[2].querySelector('.download-name').textContent).toBe('r1.jpg');
      expect(text(list[2].querySelector('.download-tag'))).toBe('Newer on server');
      expect(list[2].querySelector('.download-row-name')).toBeTruthy();

      await typeSearch('r1');
      expect(visibleNames()).toEqual(['r1.jpg']);
      expect(rows().find(shown).querySelector('.download-tag')).toBeTruthy();
      await typeSearch('live');
      expect(visibleNames()).toEqual(['Live/a.mov']);
      expect(rows().find(shown).querySelector('.download-tag')).toBeNull();
    });

    test('confirming a mixed list calls downloadAll with the folder and view prefix', async () => {
      const env = await browse(CLOUD, { replaceable: NEWER }, (e) => mixedList(e, CLOUD, NEWER));
      env.bridge.downloadAll.mockResolvedValue(ok({ started: true, state: job({ prefix: '2026-03-1', total: 4 }) }));
      await openDir('2026-03-1');
      await click(dlButton());
      expect(title()).toBe('Download 4 files?');
      expect(names()).toEqual(['a.jpg', 'Live/a.mov', 'r1.jpg', 'Live/r2.mov']);
      await click(confirmBtn());
      expect(env.bridge.downloadAll.mock.calls).toEqual([[1, '2026-03-1']]);
    });

    test('Files.show with download:true opens the modal after the statuses load, not before', async () => {
      const env = await signedInHome([folder(1, 'Docs'), folder(2, 'Other')], { 1: ROOT, 2: '/home/u/Other' });
      const only = [newerFile('2026-03-1/r1.jpg')];
      mixedList(env, CLOUD, only);
      const status = deferred();
      env.bridge.localStatus.mockReturnValue(status.promise);
      await window.Files.show(1, ROOT, 'Docs', { download: true });
      await settle();
      expect(dialog()).toBeNull();
      expect(env.bridge.downloadList).not.toHaveBeenCalled();
      status.resolve(statusesResponse([], CLOUD, { replaceable: only }));
      await settle();
      expect(dialog()).toBeTruthy();
      expect(env.bridge.downloadList.mock.calls).toEqual([[1, '']]);
      expect(names()).toEqual([
        '2026-03-1/a.jpg', '2026-03-1/Live/a.mov', '2026-03-15/b.jpg', '2026-03-1/r1.jpg',
      ]);
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
    });

    test('Files.show with download:true and nothing safe to download shows the safe-empty toast', async () => {
      const env = await signedInHome([folder(1, 'Docs')], { 1: ROOT });
      env.bridge.localStatus.mockResolvedValue(statusesResponse([], []));
      await window.Files.show(1, ROOT, 'Docs', { download: true });
      await settle();
      expect(dialog()).toBeNull();
      expect(env.toast.mock.calls).toEqual([['No files can be downloaded safely.', 'info']]);
      expect(env.bridge.downloadList).not.toHaveBeenCalled();
      expect(env.bridge.downloadAll).not.toHaveBeenCalled();
    });

    test('replaceable files of one folder do not count in the next folder', async () => {
      const only = [newerFile('2026-03-1/r1.jpg')];
      const env = await signedInHome(
        [folder(1, 'Docs'), folder(2, 'Other')],
        { 1: ROOT, 2: '/home/u/Other' },
      );
      env.bridge.localStatus.mockResolvedValue(statusesResponse([], [], { replaceable: only }));
      await openFiles(env, 1, ROOT);
      expect(shown(dlButton())).toBe(true);
      expect(text(dlButton())).toBe('Download 1 file');
      env.bridge.localStatus.mockResolvedValue(statusesResponse([], []));
      await openFiles(env, 2, '/home/u/Other');
      expect(shown(dlButton())).toBe(false);
    });
  });
});

describe('the status of a folder with files', () => {
  const DONE = 'Folder backed up';
  const OUTDATED = 'Folder has changes not backed up';
  const NEW = 'Folder not backed up yet';
  const exact = (name) => [...document.querySelectorAll('#file-list .file-item')]
    .find((li) => li.querySelector('.file-name') && li.querySelector('.file-name').textContent === name);
  const markOf = (name) => exact(name).querySelector('.backup-status').getAttribute('aria-label');
  const wordsOf = (name) => text(exact(name).querySelector('.file-status-text'));
  const file = (p) => fileEntry(p.split('/').pop(), { relativePath: p });
  const dir = (p, extra) => dirEntry(p.split('/').pop(), { relativePath: p, ...extra });

  /** statuses: {path: status}. No path has a status unless it is named. */
  async function show(entries, statuses = {}, { cloud = [], listing, status } = {}) {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse(entries, listing));
    env.bridge.localStatus.mockResolvedValue(statusesResponse(
      Object.entries(statuses).map(([p, s]) => ({ path: p, status: s })),
      cloud.map((p) => ({ path: p, current: { size: 1, mtime_ms: 1 } })), status));
    await openFiles(env);
    return env;
  }

  test('with no server folder record, done files make it done at each level', async () => {
    await show([dir('day'), file('day/a.jpg'), dir('day/Live'), file('day/Live/a.mov')],
      { 'day/a.jpg': 'done', 'day/Live/a.mov': 'done' });
    expect(markOf('day')).toBe(DONE);
    expect(markOf('Live')).toBe(DONE);
    expect(wordsOf('day')).toBe('Backed up');
  });

  test('a local folder with a done file and a server-only subfolder is done', async () => {
    await show([dir('day'), file('day/a.jpg')], { 'day/a.jpg': 'done' }, { cloud: ['day/Live/a.mov'] });
    expect(markOf('day')).toBe(DONE);
  });

  // Each folder is one mix of three files, one of them a level down. No folder is "done"
  // unless each file in it is done or only on the server.
  test.each([
    ['no folder record', null],
    ['done folder records', 'done'],
  ])('with %s, every mix of file states gives the worst one', async (_label, record) => {
    const KINDS = ['done', 'cloud', 'outdated', 'new'];
    const entries = [];
    const statuses = {};
    const cloud = [];
    const want = [];
    KINDS.forEach((x) => KINDS.forEach((y) => KINDS.forEach((z) => {
      const name = `m-${x}-${y}-${z}`;
      entries.push(dir(name), dir(name + '/sub'));
      if (record) Object.assign(statuses, { [name]: record, [name + '/sub']: record });
      [[name + '/one', x], [name + '/two', y], [name + '/sub/three', z]].forEach(([p, kind]) => {
        if (kind === 'cloud') cloud.push(p);
        else entries.push(file(p));
        if (kind === 'done' || kind === 'outdated') statuses[p] = kind;
      });
      const kinds = [x, y, z];
      want.push([name, kinds.includes('new') ? NEW : kinds.includes('outdated') ? OUTDATED : DONE]);
    })));
    await show(entries, statuses, { cloud });
    expect(want.map(([name]) => [name, markOf(name)])).toEqual(want);
  });

  test('an empty folder inside still needs its own record', async () => {
    await show([dir('p'), file('p/a'), dir('p/empty')], { 'p/a': 'done' });
    expect(markOf('p')).toBe(NEW);
    expect(markOf('empty')).toBe(NEW);
  });

  test('an empty folder inside with a record does not hold the parent back', async () => {
    await show([dir('p'), file('p/a'), dir('p/empty')], { 'p/a': 'done', 'p/empty': 'done' });
    expect(markOf('p')).toBe(DONE);
  });

  test.each([
    ['skipped', {}, { skippedPaths: ['p/sub/x'] }],
    ['a link', { link: true }, {}],
    ['never backed up', { neverBackedUp: true }, {}],
  ])('a subfolder whose only file is %s still needs its own record', async (_label, extra, status) => {
    await show([dir('p'), file('p/a'), dir('p/sub'), { ...file('p/sub/x'), ...extra }], { 'p/a': 'done' }, { status });
    expect(markOf('p')).toBe(NEW);
  });

  test.each([
    ['listing', { listing: { complete: false } }],
    ['status read', { status: { complete: false } }],
  ])('with an incomplete %s a subfolder with no record is not done', async (_label, options) => {
    await show([dir('p'), dir('p/sub'), file('p/sub/a')], { 'p/sub/a': 'done' }, options);
    expect(markOf('p')).toBe(NEW);
  });

  test.each([['new', undefined, NEW], ['changed', 'outdated', OUTDATED]])(
    'a search that hides a %s file does not make its folder backed up', async (_label, status, want) => {
      await show([dir('p'), file('p/good.txt'), file('p/other.txt')],
        { 'p/good.txt': 'done', ...(status && { 'p/other.txt': status }) });
      expect(markOf('p')).toBe(want);
      const input = $('#file-search-input');
      input.value = 'good';
      input.dispatchEvent(new Event('input'));
      await settle();
      expect(exact('other.txt')).toBeUndefined();
      expect(markOf('p')).toBe(want);
    });
});

describe('dashboard with the change scan', () => {
  const HOUR = 60 * 60 * 1000;
  const checked = (extra) => folder(1, 'Docs', {
    last_checked_at: Date.now() - HOUR, last_backup_at: Date.now() - HOUR, ...extra,
  });
  const overall = () => text($('#dashboard-overall'));
  const push = async (env, event) => {
    env.folderChanges({ folderId: 1, at: Date.now(), ...event });
    await settle();
  };
  const LINKS = { 1: '/home/u/Docs' };
  // A done or error record reloads the list 500 ms later; wait so it cannot touch the next page.
  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 550));
  });

  test('DC1: a clean scan says Up to date', async () => {
    await signedInHome([checked()], LINKS);
    expectStatus('Docs', 'Up to date', 'ok');
    expect(overall()).toBe('All folders up to date');
  });

  test('DC2: a result with changed files paints the card and the overall line', async () => {
    const env = await signedInHome([checked()], LINKS);
    await push(env, { ok: true, changed: 1 });
    expectStatus('Docs', 'Out of date \u00b7 1 file waiting to back up', 'warn');
    expect(overall()).toBe('1 folder needs attention');
    await push(env, { ok: true, changed: 4 });
    expectStatus('Docs', 'Out of date \u00b7 4 files waiting to back up', 'warn');
  });

  test('DC2: a later clean result takes the warning away', async () => {
    const env = await signedInHome([checked()], LINKS);
    await push(env, { ok: true, changed: 2 });
    expectStatus('Docs', 'Out of date \u00b7 2 files waiting to back up', 'warn');
    await push(env, { ok: true, changed: 0 });
    expectStatus('Docs', 'Up to date', 'ok');
    expect(overall()).toBe('All folders up to date');
  });

  test('DC2: with automatic backup off the card still says out of date', async () => {
    const env = await signedInHome([checked()], LINKS, { autoBackup: false });
    expectStatus('Docs', 'Checked 1 hour ago', 'info');
    await push(env, { ok: true, changed: 1 });
    expectStatus('Docs', 'Out of date \u00b7 1 file to back up', 'warn');
    expect(overall()).toBe('1 folder needs attention \u00b7 automatic backup is off');
    await push(env, { ok: true, changed: 0 });
    expectStatus('Docs', 'Checked 1 hour ago', 'info');
    expect(overall()).not.toMatch(/automatic backup is off/);
  });

  test('DC2: only the folder in the event changes', async () => {
    const env = await signedInHome(
      [checked(), folder(2, 'Photos', { last_checked_at: Date.now() - HOUR })],
      { 1: '/home/u/Docs', 2: '/home/u/Photos' },
    );
    await push(env, { ok: true, changed: 3 });
    expectStatus('Docs', 'Out of date \u00b7 3 files waiting to back up', 'warn');
    expectStatus('Photos', 'Up to date', 'ok');
    expect(overall()).toBe('1 folder needs attention');
  });

  test('DC3: a failed scan never says Up to date', async () => {
    const env = await signedInHome([checked()], LINKS);
    await push(env, { ok: false, changed: 0 });
    expectStatus('Docs', 'Checked 1 hour ago', 'info');
    expect(text($('#dashboard'))).not.toMatch(/up to date/i);
  });

  test('DC3: a running backup and a failed one win over the count', async () => {
    const env = await signedInHome([checked()], LINKS);
    await push(env, { ok: true, changed: 2 });
    expectStatus('Docs', 'Out of date \u00b7 2 files waiting to back up', 'warn');
    env.schedulerState({ folderId: 1, state: 'running' });
    await settle();
    expectStatus('Docs', 'Backing up', 'busy');
    env.schedulerState({ folderId: 1, state: 'error' });
    await settle();
    expectStatus('Docs', 'Backup failed', 'bad');
    expect(overall()).toBe('1 folder needs attention');
  });

  test('DC4: show() fills the cards from getChanges and starts a refresh of all folders', async () => {
    const env = await signedInHome([checked()], LINKS);
    env.bridge.getChanges.mockClear();
    env.bridge.refreshChanges.mockClear();
    env.changes = { 1: { ok: true, changed: 3, at: Date.now() } };
    await window.Dashboard.show();
    await settle();
    expect(env.bridge.getChanges).toHaveBeenCalled();
    expect(env.bridge.refreshChanges).toHaveBeenCalledWith(null);
    expectStatus('Docs', 'Out of date \u00b7 3 files waiting to back up', 'warn');
  });

  test('DC4: show() does not wait for the refresh', async () => {
    const env = await signedInHome([checked()], LINKS);
    env.bridge.refreshChanges.mockReturnValue(new Promise(() => {}));
    await expect(Promise.race([
      window.Dashboard.show().then(() => 'shown'),
      new Promise((resolve) => setTimeout(() => resolve('stuck'), 1500)),
    ])).resolves.toBe('shown');
    expect(env.bridge.refreshChanges).toHaveBeenCalledWith(null);
  });

  test('DC4: a refresh that rejects or fails does not break the page', async () => {
    const env = await signedInHome([checked()], LINKS);
    env.bridge.refreshChanges.mockRejectedValue(new Error('gone'));
    env.bridge.getChanges.mockResolvedValue(fail('internal_error'));
    await window.Dashboard.show();
    await settle();
    expect(folderCard('Docs')).toBeTruthy();
    expect(text($('#dashboard'))).not.toMatch(/up to date/i);
  });

  test('DC5: reset forgets the counts', async () => {
    const env = await signedInHome([checked()], LINKS);
    await push(env, { ok: true, changed: 2 });
    expectStatus('Docs', 'Out of date \u00b7 2 files waiting to back up', 'warn');
    window.Dashboard.reset();
    env.changes = {};
    await window.Dashboard.show();
    await settle();
    expect(text($('#dashboard'))).not.toMatch(/out of date/i);
  });

  test('DC5: an event for a folder that is not on the page does nothing', async () => {
    const env = await signedInHome([checked()], LINKS);
    await expect(push(env, { folderId: 99, ok: true, changed: 5 })).resolves.toBeUndefined();
    expectStatus('Docs', 'Up to date', 'ok');
  });

  test.each([
    ['no event', undefined],
    ['a string', 'x'],
    ['a string folder id', { folderId: '1', ok: true, changed: 2 }],
  ])('DC5: %s is ignored', async (_label, event) => {
    const env = await signedInHome([checked()], LINKS);
    expect(() => env.changeListeners.forEach((cb) => cb(event))).not.toThrow();
    await settle();
    expectStatus('Docs', 'Up to date', 'ok');
  });

  test('DC6: a bridge without the change scan still renders, and never says Up to date', async () => {
    const env = load({ signedIn: true, account: 'jane.doe' }, {}, { changesApi: false });
    env.routes['GET /backup/api/folders'] = () => http(200, { folders: [checked()] });
    env.bridge.getFolderLinks.mockResolvedValue(ok({ links: LINKS }));
    await check();
    expect(typeof env.bridge.getChanges).toBe('undefined');
    expectStatus('Docs', 'Checked 1 hour ago', 'info');
    await expect(window.Dashboard.show()).resolves.not.toThrow();
    await settle();
    expect(folderCard('Docs')).toBeTruthy();
  });
});

describe('F6b: cancel of a single-file download', () => {
  const PATH = 'gone/doc.pdf';
  const cloud = (p) => ({ path: p, missing_since: 1, current: { size: 1234, mtime_ms: 12 } });

  // The row ignores a Cancel in the first 400 ms. The test moves the clock, it never waits.
  const GRACE = 400;
  let now;
  let live = null;
  let dateNow;
  beforeEach(() => {
    now = 1.8e12;
    dateNow = jest.spyOn(Date, 'now').mockImplementation(() => now);
    live = null;
  });
  afterEach(async () => {
    // A download that is still open must not outlive the test: end it and let its tail run here.
    if (live) {
      live.downloads.forEach((resolve) => resolve(fail('cancelled')));
      await settle();
    }
    dateNow.mockRestore();
  });
  const later = (ms = GRACE) => { now += ms; };

  /** One cloud-only file. restoreVersion stays open until `finish` settles it. */
  async function running(paths = [PATH]) {
    const env = load({});
    env.bridge.localStatus.mockResolvedValue(statusesResponse([], paths.map(cloud)));
    env.downloads = [];
    env.bridge.restoreVersion.mockImplementation(() => new Promise((resolve) => { env.downloads.push(resolve); }));
    await openFiles(env);
    live = env;
    return env;
  }
  const name = (p) => p.split('/').pop();
  const cancelBtn = (n = 'doc.pdf') => rowFor(n).querySelector('.cloud-cancel-btn');
  const downloadBtn = (n = 'doc.pdf') => rowFor(n).querySelector('.cloud-download-btn');
  const statusWord = (n = 'doc.pdf') => text(rowFor(n).querySelector('.file-status-text'));
  const errorToasts = (env) => env.toast.mock.calls.filter((c) => c[1] === 'error');

  test('the row button turns into Cancel, with its own class and title, and the status says Downloading', async () => {
    const env = await running();
    expect(statusWord()).toBe('Cloud only');
    await click(downloadBtn());
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(1);
    expect(downloadBtn()).toBeNull();
    const btn = cancelBtn();
    expect(btn).toBeTruthy();
    expect(btn.tagName).toBe('BUTTON');
    expect(text(btn)).toBe('Cancel');
    expect(btn.getAttribute('title')).toBe('Cancel download');
    expect(statusWord()).toBe('Downloading…');
  });

  test('Cancel sends the folder and the path of the row', async () => {
    const env = await running();
    await click(downloadBtn());
    later();
    await click(cancelBtn());
    expect(env.bridge.cancelRestore).toHaveBeenCalledTimes(1);
    expect(env.bridge.cancelRestore).toHaveBeenCalledWith({ folderId: 1, path: PATH });
  });

  test('a cancelled result gives the info toast, no red toast, no refresh, and the download button returns', async () => {
    const env = await running();
    await click(downloadBtn());
    const reads = env.bridge.readDirectory.mock.calls.length;
    const statuses = env.bridge.localStatus.mock.calls.length;
    later();
    await click(cancelBtn());
    env.downloads[0](fail('cancelled'));
    await settle();
    expect(env.toast).toHaveBeenCalledWith('Download cancelled', 'info');
    expect(errorToasts(env)).toEqual([]);
    expect(toasts(env).some((t) => t.startsWith('Downloaded'))).toBe(false);
    expect(toasts(env)).not.toContain('Something went wrong. Try again.');
    expect(env.bridge.readDirectory.mock.calls.length).toBe(reads);
    expect(env.bridge.localStatus.mock.calls.length).toBe(statuses);
    expect(cancelBtn()).toBeNull();
    expect(downloadBtn()).toBeTruthy();
    expect(downloadBtn().getAttribute('title')).toBe('Download from cloud');
    expect(statusWord()).toBe('Cloud only');
  });

  test('after a cancel the file can be downloaded again', async () => {
    const env = await running();
    await click(downloadBtn());
    later();
    await click(cancelBtn());
    env.downloads[0](fail('cancelled'));
    await settle();
    await click(downloadBtn());
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(2);
    expect(cancelBtn()).toBeTruthy();
  });

  test('a finished download shows the success toast, refreshes, and drops the Cancel button', async () => {
    const env = await running();
    await click(downloadBtn());
    const reads = env.bridge.readDirectory.mock.calls.length;
    env.bridge.localStatus.mockResolvedValue(statusesResponse([{ path: PATH, status: 'done' }]));
    env.downloads[0](ok({ status: 'restored', preserved: false, uploaded: true }));
    await settle();
    expect(env.toast).toHaveBeenCalledWith('Downloaded: doc.pdf', 'success');
    expect(env.bridge.readDirectory.mock.calls.length).toBeGreaterThan(reads);
    expect(env.toast).not.toHaveBeenCalledWith('Download cancelled', 'info');
    expect(document.querySelector('.cloud-cancel-btn')).toBeNull();
  });

  test('another error keeps its red toast, and the download button returns', async () => {
    const env = await running();
    await click(downloadBtn());
    env.downloads[0](fail('download_failed'));
    await settle();
    expect(env.toast).toHaveBeenCalledWith('Could not download this version.', 'error');
    expect(env.toast).not.toHaveBeenCalledWith('Download cancelled', 'info');
    expect(cancelBtn()).toBeNull();
    expect(downloadBtn()).toBeTruthy();
    expect(statusWord()).toBe('Cloud only');
  });

  test('a bridge that throws gives the red toast, and the download button returns', async () => {
    const env = await running();
    env.bridge.restoreVersion.mockRejectedValue(new Error('gone'));
    await click(downloadBtn());
    expect(errorToasts(env)).toHaveLength(1);
    expect(cancelBtn()).toBeNull();
    expect(downloadBtn()).toBeTruthy();
  });

  test('the metadata modal download ignores a click while the file downloads', async () => {
    const env = await running();
    await click(rowFor('doc.pdf').querySelector('.file-info-btn'));
    await click(downloadBtn());
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(1);
    await click(rowFor('doc.pdf').querySelector('.file-info-btn'));
    const modalBtn = $('#metadata-modal .modal-action-download');
    expect(modalBtn).toBeTruthy();
    await click(modalBtn);
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(1);
    expect(env.bridge.cancelRestore).not.toHaveBeenCalled();
  });

  test('two files download and cancel on their own', async () => {
    const env = await running(['gone/a.pdf', 'gone/b.pdf']);
    await click(downloadBtn('a.pdf'));
    await click(downloadBtn('b.pdf'));
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(2);
    expect(cancelBtn('a.pdf')).toBeTruthy();
    expect(cancelBtn('b.pdf')).toBeTruthy();
    later();
    await click(cancelBtn('b.pdf'));
    expect(env.bridge.cancelRestore).toHaveBeenCalledTimes(1);
    expect(env.bridge.cancelRestore).toHaveBeenCalledWith({ folderId: 1, path: 'gone/b.pdf' });
    env.downloads[1](fail('cancelled'));
    await settle();
    expect(cancelBtn('a.pdf')).toBeTruthy();
    expect(downloadBtn('b.pdf')).toBeTruthy();
    expect(statusWord('a.pdf')).toBe('Downloading…');
    expect(statusWord('b.pdf')).toBe('Cloud only');
  });

  test('a row that is drawn again while the file downloads still shows Cancel', async () => {
    const env = await running();
    await click(downloadBtn());
    env.dirChange({ folderId: 1 });
    await settle();
    expect(cancelBtn()).toBeTruthy();
    expect(downloadBtn()).toBeNull();
    expect(statusWord()).toBe('Downloading…');
    later();
    await click(cancelBtn());
    expect(env.bridge.cancelRestore).toHaveBeenCalledWith({ folderId: 1, path: PATH });
  });

  test('a row that is drawn again after the end shows the download button', async () => {
    const env = await running();
    await click(downloadBtn());
    env.downloads[0](fail('cancelled'));
    await settle();
    env.dirChange({ folderId: 1 });
    await settle();
    expect(cancelBtn()).toBeNull();
    expect(downloadBtn()).toBeTruthy();
  });

  test('the folder download bar is not affected by a single-file cancel', async () => {
    const env = await running();
    await click(downloadBtn());
    later();
    await click(cancelBtn());
    expect(env.bridge.cancelDownload).not.toHaveBeenCalled();
  });

  test('a click on Cancel in the first 400 ms is ignored (a double click on the icon)', async () => {
    const env = await running();
    await click(downloadBtn());
    later(GRACE - 1);
    await click(cancelBtn());
    expect(env.bridge.cancelRestore).not.toHaveBeenCalled();
    expect(statusWord()).toBe('Downloading…');
    expect(cancelBtn().disabled).toBe(false);
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(1);
    later(1);
    await click(cancelBtn());
    expect(env.bridge.cancelRestore).toHaveBeenCalledTimes(1);
  });

  test('the grace time counts from the start of each download', async () => {
    const env = await running();
    await click(downloadBtn());
    later(5000);
    env.downloads[0](fail('cancelled'));
    await settle();
    await click(downloadBtn());
    later(GRACE - 1);
    await click(cancelBtn());
    expect(env.bridge.cancelRestore).not.toHaveBeenCalled();
  });

  test('after Cancel the row shows a disabled Cancelling… until the call settles', async () => {
    const env = await running();
    await click(downloadBtn());
    later();
    await click(cancelBtn());
    expect(statusWord()).toBe('Cancelling…');
    expect(cancelBtn().disabled).toBe(true);
    expect(text(cancelBtn())).toBe('Cancel');
    await click(cancelBtn());
    expect(env.bridge.cancelRestore).toHaveBeenCalledTimes(1);
    // A row drawn again keeps the state.
    env.dirChange({ folderId: 1 });
    await settle();
    expect(statusWord()).toBe('Cancelling…');
    expect(cancelBtn().disabled).toBe(true);
    env.downloads[0](fail('cancelled'));
    await settle();
    expect(downloadBtn()).toBeTruthy();
    expect(downloadBtn().disabled).toBe(false);
    expect(statusWord()).toBe('Cloud only');
  });

  test('a new download after Cancelling… starts with an enabled Cancel', async () => {
    const env = await running();
    await click(downloadBtn());
    later();
    await click(cancelBtn());
    env.downloads[0](fail('cancelled'));
    await settle();
    await click(downloadBtn());
    expect(statusWord()).toBe('Downloading…');
    expect(cancelBtn().disabled).toBe(false);
  });
});

describe('newer on server and conflict states', () => {
  const CONFLICT = 'conflict.txt';
  const NEWER = 'newer.txt';
  const MODIFIED = 1700000000000;
  const dateOf = (ms = MODIFIED) => window.DateFormat.formatDateTime(ms);
  const details = (currentExtra = {}) => ({
    file: {
      current: {
        id: 21, version: 3, sha256: 'c'.repeat(64), size: 4096,
        mtime_ms: MODIFIED, created_at: MODIFIED - 1000,
        restored_from_version_id: null, device_name: 'Old laptop', ...currentExtra,
      },
      missing_since: null,
    },
    versions: [],
  });
  const fileRoute = (name) => 'GET /backup/api/folders/1/file?path=' + name;
  const entryFor = (name, size = 2048) => fileEntry(name, { size, modified: MODIFIED });

  async function showStates(statuses, entries, extra = {}) {
    const env = load({});
    env.bridge.readDirectory.mockResolvedValue(entriesResponse(entries));
    env.bridge.localStatus.mockResolvedValue(statusesResponse(
      statuses, extra.cloud || [], extra,
    ));
    await openFiles(env);
    return env;
  }

  async function openMenu(name) {
    rowFor(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
    await settle();
    return document.getElementById('file-context-menu');
  }

  async function openConflict(name = CONFLICT) {
    await click(rowFor(name).querySelector('.conflict-resolve-btn'));
    return $('#conflict-modal');
  }

  async function nextFrame() {
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  test('NR1: server_newer and conflict rows show their words, marks, row classes and buttons', async () => {
    const env = await showStates([
      { path: CONFLICT, status: 'conflict' },
      { path: NEWER, status: 'server_newer' },
      { path: 'done.txt', status: 'done' },
    ], [entryFor(CONFLICT), entryFor(NEWER), entryFor('done.txt', 10)]);
    expect(env.bridge.localStatus).toHaveBeenCalled();

    const newerRow = rowFor(NEWER);
    expect(newerRow.classList.contains('newer-file')).toBe(true);
    expect(newerRow.classList.contains('conflict-file')).toBe(false);
    expect(text(newerRow.querySelector('.file-status-text'))).toBe('Newer on server');
    expect(newerRow.querySelector('.file-status-text').classList.contains('server-newer')).toBe(true);
    expectStatusMark(
      badge(NEWER, 'A newer version is on the server'),
      'server-newer', 'A newer version is on the server', 'cloud-download',
    );
    const newerBtn = newerRow.querySelector('.newer-download-btn');
    expectIconButton(newerBtn, '16', 'cloud-download');
    expect(newerBtn.getAttribute('title')).toBe('Download newer version');
    expect(newerBtn.getAttribute('aria-label')).toBe('Download newer version');
    expect(newerRow.querySelector('.cloud-archive-btn')).toBeNull();

    const conflictRow = rowFor(CONFLICT);
    expect(conflictRow.classList.contains('conflict-file')).toBe(true);
    expect(conflictRow.classList.contains('newer-file')).toBe(false);
    expect(text(conflictRow.querySelector('.file-status-text'))).toBe('Conflict');
    expect(conflictRow.querySelector('.file-status-text').classList.contains('conflict')).toBe(true);
    expectStatusMark(
      badge(CONFLICT, 'Changed on this PC and on the server'),
      'conflict', 'Changed on this PC and on the server', 'alert-triangle',
    );
    const resolveBtn = conflictRow.querySelector('.conflict-resolve-btn');
    expect(resolveBtn).toBeTruthy();
    expect(resolveBtn.getAttribute('title')).toBe('Resolve conflict');
    expect(text(resolveBtn)).toBe('Resolve…');
    const { ICONS } = require('../src/renderer/icons');
    const svg = resolveBtn.querySelector('svg.icon');
    expect(svg).toBeTruthy();
    expect(svg.getAttribute('width')).toBe('14');
    expect(svg.getAttribute('height')).toBe('14');
    expect(svg.querySelector('path').getAttribute('d')).toBe(ICONS['alert-triangle']);
    expect(conflictRow.querySelector('.cloud-archive-btn')).toBeNull();
    expect(conflictRow.querySelector('.newer-download-btn')).toBeNull();

    expect(rowFor('done.txt').querySelector('.cloud-archive-btn')).toBeTruthy();
  });

  test('NR2: folder rows aggregate conflict over newer, and newer over new and outdated', async () => {
    const entries = [
      dirEntry('mix'), fileEntry('mix/conflict.txt'), fileEntry('mix/newer.txt'),
      fileEntry('mix/old.txt'), fileEntry('mix/new.txt'),
      dirEntry('newermix'), fileEntry('newermix/newer.txt'),
      fileEntry('newermix/old.txt'), fileEntry('newermix/new.txt'),
    ];
    const statuses = [
      { path: 'mix/conflict.txt', status: 'conflict' },
      { path: 'mix/newer.txt', status: 'server_newer' },
      { path: 'mix/old.txt', status: 'outdated' },
      { path: 'mix/new.txt', status: 'new' },
      { path: 'newermix/newer.txt', status: 'server_newer' },
      { path: 'newermix/old.txt', status: 'outdated' },
      { path: 'newermix/new.txt', status: 'new' },
    ];
    await showStates(statuses, entries);

    const mix = rowFor('mix');
    expect(text(mix.querySelector('.file-status-text'))).toBe('Conflict');
    expect(mix.querySelector('.file-status-text').classList.contains('conflict')).toBe(true);
    expectStatusMark(
      badge('mix', 'Folder has a file changed here and on the server'),
      'conflict', 'Folder has a file changed here and on the server', 'alert-triangle',
    );

    const newerMix = rowFor('newermix');
    expect(text(newerMix.querySelector('.file-status-text'))).toBe('Newer on server');
    expect(newerMix.querySelector('.file-status-text').classList.contains('server-newer')).toBe(true);
    expectStatusMark(
      badge('newermix', 'Folder has a newer version on the server'),
      'server-newer', 'Folder has a newer version on the server', 'cloud-download',
    );
  });

  test('NR2b: an empty folder keeps its own conflict or newer status', async () => {
    await showStates(
      [{ path: 'emptyconf', status: 'conflict' }, { path: 'emptynewer', status: 'server_newer' }],
      [dirEntry('emptyconf'), dirEntry('emptynewer')],
    );
    expect(text(rowFor('emptyconf').querySelector('.file-status-text'))).toBe('Conflict');
    expect(badge('emptyconf', 'Folder has a file changed here and on the server')).toBeTruthy();
    expect(text(rowFor('emptynewer').querySelector('.file-status-text'))).toBe('Newer on server');
    expect(badge('emptynewer', 'Folder has a newer version on the server')).toBeTruthy();
  });

  test('NR3: Download newer version calls restoreVersion, reloads and toasts', async () => {
    const env = await showStates([{ path: NEWER, status: 'server_newer' }], [entryFor(NEWER)]);
    const reads = env.bridge.readDirectory.mock.calls.length;
    const statuses = env.bridge.localStatus.mock.calls.length;
    env.bridge.restoreVersion.mockResolvedValue(ok({ status: 'restored', preserved: false }));

    await click(rowFor(NEWER).querySelector('.newer-download-btn'));

    expect(env.bridge.restoreVersion).toHaveBeenCalledWith({ folderId: 1, path: NEWER });
    expect(env.bridge.readDirectory.mock.calls.length).toBeGreaterThan(reads);
    expect(env.bridge.localStatus.mock.calls.length).toBeGreaterThan(statuses);
    expect(env.toast).toHaveBeenCalledWith('Downloaded the newer version: newer.txt', 'success');
  });

  test('NR3b: a newer download keeps the folder id it started in', async () => {
    const env = await showStates([{ path: NEWER, status: 'server_newer' }], [entryFor(NEWER)]);
    const gate = deferred();
    env.bridge.restoreVersion.mockReturnValue(gate.promise);

    rowFor(NEWER).querySelector('.newer-download-btn').click();
    await settle();
    await window.Files.show(2, '/home/u/Other');
    await settle();
    gate.resolve(ok({ status: 'restored', preserved: false }));
    await settle();

    expect(env.bridge.restoreVersion).toHaveBeenCalledWith({ folderId: 1, path: NEWER });
  });

  test('NR4: a double click starts one restore and the guard clears after an error', async () => {
    const env = await showStates([{ path: NEWER, status: 'server_newer' }], [entryFor(NEWER)]);
    const gate = deferred();
    env.bridge.restoreVersion.mockReturnValue(gate.promise);
    const btn = rowFor(NEWER).querySelector('.newer-download-btn');
    btn.click();
    btn.click();
    await settle();
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(1);

    const reads = env.bridge.readDirectory.mock.calls.length;
    gate.resolve(fail('version_conflict'));
    await settle();
    expect(env.toast).toHaveBeenCalledWith(
      'The file changed on the server. Open the folder to check it again.', 'error',
    );
    expect(env.bridge.readDirectory.mock.calls.length).toBe(reads);

    env.bridge.restoreVersion.mockResolvedValue(ok({ status: 'restored', preserved: false }));
    await click(rowFor(NEWER).querySelector('.newer-download-btn'));
    expect(env.bridge.restoreVersion).toHaveBeenCalledTimes(2);
  });

  test('NR4b: a cancelled or signed_out newer download takes the existing action paths', async () => {
    const env = await showStates([{ path: NEWER, status: 'server_newer' }], [entryFor(NEWER)]);
    env.bridge.restoreVersion.mockResolvedValue(fail('cancelled'));
    await click(rowFor(NEWER).querySelector('.newer-download-btn'));
    expect(env.toast).toHaveBeenCalledWith('Download cancelled', 'info');

    const check = jest.spyOn(window.Auth, 'checkSession').mockImplementation(() => {});
    env.toast.mockClear();
    env.bridge.restoreVersion.mockResolvedValue(fail('signed_out'));
    await click(rowFor(NEWER).querySelector('.newer-download-btn'));
    expect(check).toHaveBeenCalled();
    expect(env.toast).not.toHaveBeenCalled();
    check.mockRestore();
  });

  test('NR5: the context menu offers Download newer version from server and starts it', async () => {
    const env = await showStates([{ path: NEWER, status: 'server_newer' }], [entryFor(NEWER)]);
    const menu = await openMenu(NEWER);
    expect(text(menu)).toContain('Download newer version from server');

    await click(btnIn(menu, 'Download newer version from server'));
    expect(document.getElementById('file-context-menu')).toBeNull();
    expect(env.bridge.restoreVersion).toHaveBeenCalledWith({ folderId: 1, path: NEWER });
    expect(env.toast).toHaveBeenCalledWith('Downloaded the newer version: newer.txt', 'success');
  });

  test('NR6: the context menu offers Delete cloud backup on a server_newer row and a conflict row', async () => {
    const env = await showStates([
      { path: NEWER, status: 'server_newer' },
      { path: CONFLICT, status: 'conflict' },
    ], [entryFor(NEWER), entryFor(CONFLICT)]);
    env.routes[fileRoute(NEWER)] = () => http(200, details());
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    env.routes['DELETE /backup/api/folders/1/file?path=' + NEWER] = () => http(200, {});
    env.routes['DELETE /backup/api/folders/1/file?path=' + CONFLICT] = () => http(200, {});

    const newerMenu = await openMenu(NEWER);
    expect(text(newerMenu)).toContain('Delete cloud backup');
    await click(btnIn(newerMenu, 'Delete cloud backup'));
    expect(window.confirm).toHaveBeenLastCalledWith(
      'Move "newer.txt" and all its versions to the server bin? It is kept for 90 days. '
      + 'This file was on a computer at the last backup. The next backup will copy it again '
      + 'unless you delete it there too.',
    );
    expect(deletes(env)).toContainEqual({ method: 'DELETE', path: '/backup/api/folders/1/file?path=' + NEWER });
    expect(toasts(env)).toContain('Moved "newer.txt" to the server bin.');

    const conflictMenu = await openMenu(CONFLICT);
    expect(text(conflictMenu)).toContain('Delete cloud backup');
    await click(btnIn(conflictMenu, 'Delete cloud backup'));
    expect(window.confirm).toHaveBeenLastCalledWith(
      'Move "conflict.txt" and all its versions to the server bin? It is kept for 90 days. '
      + 'This file was on a computer at the last backup. The next backup will copy it again '
      + 'unless you delete it there too.',
    );
    expect(deletes(env)).toContainEqual({ method: 'DELETE', path: '/backup/api/folders/1/file?path=' + CONFLICT });
    expect(toasts(env)).toContain('Moved "conflict.txt" to the server bin.');
  });

  test('CM1: Resolve opens the modal with local and server details and the three buttons', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());

    const modal = await openConflict();
    expect(modal).toBeTruthy();
    expect(modal.classList.contains('modal-overlay')).toBe(true);
    const card = modal.querySelector('.modal-card');
    expect(card).toBeTruthy();
    expect(card.getAttribute('role')).toBe('dialog');
    expect(card.getAttribute('aria-modal')).toBe('true');
    expect(card.getAttribute('aria-labelledby')).toBe('conflict-modal-title');
    expect(text(modal.querySelector('.modal-title'))).toBe(CONFLICT);
    expect(text(modal.querySelector('.conflict-intro'))).toBe(
      'This file changed on this PC and on the server since the last sync. '
      + 'Choose which version stays current. The other one stays in the version history.',
    );
    expect(text(modal.querySelector('.conflict-local'))).toBe('2.0 KB · Modified ' + dateOf());
    expect(text(modal.querySelector('.conflict-server')))
      .toBe('v3 · 4.0 KB · Modified ' + dateOf() + ' · Old laptop');
    expect(env.bridge.apiRequest.mock.calls.map(([r]) => r.path))
      .toContain('/backup/api/folders/1/file?path=' + CONFLICT);

    const keep = modal.querySelector('.conflict-keep-local-btn');
    const use = modal.querySelector('.conflict-use-server-btn');
    const cancel = modal.querySelector('.modal-close');
    expect(text(keep)).toBe("Keep this PC's version");
    expect(text(use)).toBe('Use the server version');
    expect(text(cancel)).toBe('Cancel');
    expect(cancel.classList.contains('modal-action-btn')).toBe(true);
    expect(cancel.classList.contains('modal-close')).toBe(true);
    expect(keep.disabled).toBe(false);
    expect(use.disabled).toBe(false);
  });

  test('CM2: the server half starts Loading with Use disabled, then fills in without a device', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    const gate = deferred();
    env.routes[fileRoute(CONFLICT)] = () => gate.promise;

    const modal = await openConflict();
    expect(text(modal.querySelector('.conflict-server'))).toBe('Loading…');
    expect(modal.querySelector('.conflict-use-server-btn').disabled).toBe(true);
    expect(modal.querySelector('.conflict-keep-local-btn').disabled).toBe(false);

    gate.resolve(http(200, details({ device_name: null })));
    await settle();
    expect(text(modal.querySelector('.conflict-server')))
      .toBe('v3 · 4.0 KB · Modified ' + dateOf());
    expect(modal.querySelector('.conflict-use-server-btn').disabled).toBe(false);
  });

  test('CM2b: Use stays disabled after a failed keep-local while server info still loads', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    const gate = deferred();
    env.routes[fileRoute(CONFLICT)] = () => gate.promise;
    await openConflict();
    env.bridge.backupFile.mockResolvedValue(fail('version_conflict'));

    await click($('#conflict-modal .conflict-keep-local-btn'));
    expect($('#conflict-modal')).toBeTruthy();
    expect($('#conflict-modal .conflict-keep-local-btn').disabled).toBe(false);
    expect($('#conflict-modal .conflict-use-server-btn').disabled).toBe(true);

    gate.resolve(http(200, details()));
    await settle();
    expect($('#conflict-modal .conflict-use-server-btn').disabled).toBe(false);
  });

  test('CM3: a failed server read says so and keeps Use the server version disabled', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(404, { error: 'not found' });

    const modal = await openConflict();
    expect(text(modal.querySelector('.conflict-server'))).toBe('Could not load the server version.');
    expect(modal.querySelector('.conflict-use-server-btn').disabled).toBe(true);
    expect(modal.querySelector('.conflict-keep-local-btn').disabled).toBe(false);
  });

  test('CM4: Keep this PC\'s version uploads the file, reloads and toasts the version', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    env.bridge.backupFile.mockResolvedValue(ok({ status: 'uploaded', version: 4 }));
    const reads = env.bridge.readDirectory.mock.calls.length;
    const statuses = env.bridge.localStatus.mock.calls.length;

    await click($('#conflict-modal .conflict-keep-local-btn'));

    expect(env.bridge.backupFile).toHaveBeenCalledWith(1, CONFLICT);
    expect(env.bridge.restoreVersion).not.toHaveBeenCalled();
    expect($('#conflict-modal')).toBeNull();
    expect(env.bridge.readDirectory.mock.calls.length).toBeGreaterThan(reads);
    expect(env.bridge.localStatus.mock.calls.length).toBeGreaterThan(statuses);
    expect(env.toast).toHaveBeenCalledWith("Uploaded this PC's version as v4", 'success');
  });

  test('CM5: Keep this PC\'s version when unchanged says the server already matches', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    env.bridge.backupFile.mockResolvedValue(ok({ status: 'unchanged' }));

    await click($('#conflict-modal .conflict-keep-local-btn'));
    expect(env.toast).toHaveBeenCalledWith('The server already has this version', 'info');
    expect($('#conflict-modal')).toBeNull();
  });

  test('CM6: Use the server version restores it and reports where the local file went', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    env.bridge.restoreVersion.mockResolvedValue(ok({ status: 'restored', preserved: true }));
    const reads = env.bridge.readDirectory.mock.calls.length;
    const statuses = env.bridge.localStatus.mock.calls.length;

    await click($('#conflict-modal .conflict-use-server-btn'));

    expect(env.bridge.restoreVersion).toHaveBeenCalledWith({ folderId: 1, path: CONFLICT });
    expect(env.bridge.backupFile).not.toHaveBeenCalled();
    expect($('#conflict-modal')).toBeNull();
    expect(env.bridge.readDirectory.mock.calls.length).toBeGreaterThan(reads);
    expect(env.bridge.localStatus.mock.calls.length).toBeGreaterThan(statuses);
    expect(env.toast).toHaveBeenCalledWith(
      'The server version is now in this folder. '
      + 'The previous local file was saved on the server as a version.',
      'success',
    );
  });

  test('CM6b: Use the server version without preserve and with a pending upload toasts correctly', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());

    await openConflict();
    env.bridge.restoreVersion.mockResolvedValue(ok({ status: 'restored', preserved: false }));
    await click($('#conflict-modal .conflict-use-server-btn'));
    expect(env.toast).toHaveBeenCalledWith('The server version is now in this folder.', 'success');

    await openConflict();
    env.bridge.restoreVersion.mockResolvedValue(ok({
      status: 'restored', preserved: false, uploaded: false,
    }));
    await click($('#conflict-modal .conflict-use-server-btn'));
    expect(env.toast).toHaveBeenCalledWith(
      'The server version is now in this folder. '
      + 'It is not backed up yet — the next backup will retry.',
      'info',
    );
  });

  test('CM7: conflict action errors toast, leave the modal open and keep buttons usable', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    env.bridge.backupFile.mockResolvedValue(fail('version_conflict'));

    await click($('#conflict-modal .conflict-keep-local-btn'));
    expect(env.toast).toHaveBeenCalledWith(
      'The file changed on the server. Open the folder to check it again.', 'error',
    );
    expect($('#conflict-modal')).toBeTruthy();
    expect($('#conflict-modal .conflict-keep-local-btn').disabled).toBe(false);
    expect($('#conflict-modal .conflict-use-server-btn').disabled).toBe(false);

    const check = jest.spyOn(window.Auth, 'checkSession').mockImplementation(() => {});
    env.toast.mockClear();
    env.bridge.restoreVersion.mockResolvedValue(fail('signed_out'));
    await click($('#conflict-modal .conflict-use-server-btn'));
    expect(check).toHaveBeenCalled();
    expect(env.toast).not.toHaveBeenCalled();
    expect($('#conflict-modal')).toBeTruthy();
    check.mockRestore();
  });

  test('CM7b: a throwing bridge gives the default error toast and leaves the modal open', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    env.bridge.backupFile.mockRejectedValue(new Error('gone'));

    await click($('#conflict-modal .conflict-keep-local-btn'));
    expect(env.toast).toHaveBeenCalledWith('Something went wrong. Try again.', 'error');
    expect($('#conflict-modal')).toBeTruthy();
    expect($('#conflict-modal .conflict-keep-local-btn').disabled).toBe(false);
  });

  test('CM8: the context menu offers Resolve conflict… and opens the modal', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    const menu = await openMenu(CONFLICT);
    expect(text(menu)).toContain('Resolve conflict…');

    await click(btnIn(menu, 'Resolve conflict…'));
    expect(document.getElementById('file-context-menu')).toBeNull();
    expect($('#conflict-modal')).toBeTruthy();
    expect(text($('#conflict-modal .modal-title'))).toBe(CONFLICT);
  });

  test('CM9: the metadata modal shows the new labels, actions, and closes before acting', async () => {
    const env = await showStates([
      { path: NEWER, status: 'server_newer' },
      { path: CONFLICT, status: 'conflict' },
    ], [entryFor(NEWER), entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());

    await click(rowFor(NEWER).querySelector('.file-info-btn'));
    let modal = $('#metadata-modal');
    expect(backupRow(modal)).toBe('Newer version on the server');
    expect(modal.querySelector('.modal-action-archive')).toBeNull();
    await click(btnIn(modal, 'Download newer version'));
    expect($('#metadata-modal')).toBeNull();
    expect(env.bridge.restoreVersion).toHaveBeenCalledWith({ folderId: 1, path: NEWER });
    expect(env.toast).toHaveBeenCalledWith('Downloaded the newer version: newer.txt', 'success');

    await click(rowFor(CONFLICT).querySelector('.file-info-btn'));
    modal = $('#metadata-modal');
    expect(backupRow(modal)).toBe('Changed on this PC and on the server');
    await click(btnIn(modal, 'Resolve conflict…'));
    expect($('#metadata-modal')).toBeNull();
    expect($('#conflict-modal')).toBeTruthy();
  });

  test('CM10: Cancel, Escape and an overlay click close the conflict modal with no action', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());

    await openConflict();
    expect($('#conflict-modal')).toBeTruthy();
    await click(btnIn($('#conflict-modal'), 'Cancel'));
    expect($('#conflict-modal')).toBeNull();

    await openConflict();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect($('#conflict-modal')).toBeNull();

    await openConflict();
    await click($('#conflict-modal'));
    expect($('#conflict-modal')).toBeNull();

    expect(env.bridge.backupFile).not.toHaveBeenCalled();
    expect(env.bridge.restoreVersion).not.toHaveBeenCalled();
  });

  test('CM11: Keep this PC\'s version keeps the folder id the modal opened in', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    await window.Files.show(2, '/home/u/Other');
    await settle();
    expect($('#conflict-modal')).toBeTruthy();
    env.bridge.backupFile.mockResolvedValue(ok({ status: 'uploaded', version: 4 }));

    await click($('#conflict-modal .conflict-keep-local-btn'));

    expect(env.bridge.backupFile).toHaveBeenCalledWith(1, CONFLICT);
    expect(env.toast).toHaveBeenCalledWith("Uploaded this PC's version as v4", 'success');
  });

  test('CM11b: Use the server version keeps the folder id it started in', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    await settle();
    const gate = deferred();
    env.bridge.restoreVersion.mockReturnValue(gate.promise);

    await click($('#conflict-modal .conflict-use-server-btn'));
    await window.Files.show(2, '/home/u/Other');
    await settle();
    gate.resolve(ok({ status: 'restored', preserved: false }));
    await settle();

    expect(env.bridge.restoreVersion).toHaveBeenCalledWith({ folderId: 1, path: CONFLICT });
    expect(env.toast).toHaveBeenCalledWith('The server version is now in this folder.', 'success');
  });

  test('CM12: the conflict modal focuses Cancel first and traps Tab at its edges', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    const modal = await openConflict();
    await settle();
    await nextFrame();

    const keep = modal.querySelector('.conflict-keep-local-btn');
    const use = modal.querySelector('.conflict-use-server-btn');
    const cancel = modal.querySelector('.modal-close');
    expect(use.disabled).toBe(false);
    expect(document.activeElement).toBe(cancel);

    cancel.focus();
    const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.dispatchEvent(forward);
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(keep);

    keep.focus();
    const back = new KeyboardEvent('keydown', {
      key: 'Tab', shiftKey: true, bubbles: true, cancelable: true,
    });
    document.dispatchEvent(back);
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cancel);
  });

  test('CM13: while an action is busy, Escape and the overlay click do not close the modal', async () => {
    const env = await showStates([{ path: CONFLICT, status: 'conflict' }], [entryFor(CONFLICT)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    await openConflict();
    await settle();
    const gate = deferred();
    env.bridge.backupFile.mockReturnValue(gate.promise);

    await click($('#conflict-modal .conflict-keep-local-btn'));
    expect($('#conflict-modal .conflict-keep-local-btn').disabled).toBe(true);
    expect($('#conflict-modal .conflict-use-server-btn').disabled).toBe(true);
    expect($('#conflict-modal .modal-close').disabled).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect($('#conflict-modal')).toBeTruthy();

    await click($('#conflict-modal'));
    expect($('#conflict-modal')).toBeTruthy();

    gate.resolve(ok({ status: 'uploaded', version: 4 }));
    await settle();
    expect($('#conflict-modal')).toBeNull();
    expect(env.bridge.backupFile).toHaveBeenCalledTimes(1);
  });

  test('CM14: a late resolve of an older conflict modal does not close a newer one', async () => {
    const OTHER = 'other-conflict.txt';
    const env = await showStates([
      { path: CONFLICT, status: 'conflict' },
      { path: OTHER, status: 'conflict' },
    ], [entryFor(CONFLICT), entryFor(OTHER)]);
    env.routes[fileRoute(CONFLICT)] = () => http(200, details());
    env.routes[fileRoute(OTHER)] = () => http(200, details());
    await openConflict(CONFLICT);
    await settle();
    const firstOverlay = $('#conflict-modal');
    const gate = deferred();
    env.bridge.backupFile.mockReturnValue(gate.promise);
    await click(btnIn(firstOverlay, "Keep this PC's version"));
    expect(env.bridge.backupFile).toHaveBeenCalledWith(1, CONFLICT);

    const secondOverlay = await openConflict(OTHER);
    await settle();
    expect(secondOverlay).toBeTruthy();
    expect(secondOverlay).not.toBe(firstOverlay);
    expect(firstOverlay.isConnected).toBe(false);
    expect(text(secondOverlay.querySelector('.modal-title'))).toBe(OTHER);

    gate.resolve(ok({ status: 'uploaded', version: 4 }));
    await settle();

    expect($('#conflict-modal')).toBe(secondOverlay);
    expect(text(secondOverlay.querySelector('.modal-title'))).toBe(OTHER);
    expect(secondOverlay.querySelector('.conflict-keep-local-btn').disabled).toBe(false);
  });
});

// ---- Settings tabs, About and navigation ------------------------------------

const ICON_PATHS = () => require('../src/renderer/icons').Icons.ICONS;
const updateState = (extra) => ({
  phase: 'idle', version: null, percent: null, errorCode: null, canInstall: true, ...extra,
});
const tab = (name) => $('#settings-tab-' + name);
const selectedTab = () => ['general', 'about'].filter((n) => tab(n)
  && tab(n).getAttribute('aria-selected') === 'true');

async function showSettings(env, ...args) {
  window.Settings.show(...args);
  await settle();
  return env;
}
const about = async (state = {}) => showSettings(
  await start({ signedIn: true, account: 'jane.doe', ...state }), 'about',
);
const signedOutAbout = async () => showSettings(await start(), 'about');

async function push(env, state) {
  env.pushUpdate(updateState(state));
  await settle();
}

describe('isSignedIn', () => {
  test('follows the sign-in', async () => {
    const out = await start();
    expect(out.bridge.getAppState).toHaveBeenCalled();
    expect(window.Auth.isSignedIn()).toBe(false);
    const env = await signedIn();
    expect(window.Auth.isSignedIn()).toBe(true);
    env.app.signedIn = false;
    env.authExpired();
    await settle();
    expect(window.Auth.isSignedIn()).toBe(false);
  });
});

describe('settings tabs', () => {
  const expectSelected = (name) => {
    const other = name === 'general' ? 'about' : 'general';
    expect(selectedTab()).toEqual([name]);
    expect(tab(other).getAttribute('aria-selected')).toBe('false');
    expect([tab(name).tabIndex, tab(other).tabIndex]).toEqual([0, -1]);
    expect([$('#settings-' + name).hidden, $('#settings-' + other).hidden]).toEqual([false, true]);
  };

  test('the roles tie each tab to its panel', async () => {
    await showSettings(await signedIn());
    const list = $('#settings [role="tablist"]');
    expect(list.classList.contains('settings-tabs')).toBe(true);
    expect([...list.querySelectorAll('[role="tab"]')].map((t) => [t.id, t.tagName, t.type, text(t)])).toEqual([
      ['settings-tab-general', 'BUTTON', 'button', 'General'],
      ['settings-tab-about', 'BUTTON', 'button', 'About'],
    ]);
    for (const name of ['general', 'about']) {
      expect(tab(name).classList.contains('settings-tab')).toBe(true);
      expect(tab(name).getAttribute('aria-controls')).toBe('settings-' + name);
      expect($('#settings-' + name).getAttribute('role')).toBe('tabpanel');
      expect($('#settings-' + name).getAttribute('aria-labelledby')).toBe('settings-tab-' + name);
    }
  });

  test('General is first, holds the four cards, and the updates moved to About', async () => {
    await showSettings(await signedIn());
    expectSelected('general');
    expect(document.activeElement).toBe(tab('general'));
    expect([...document.querySelectorAll('#settings-general .settings-section-title')].map(text))
      .toEqual(['Appearance', 'Backups', 'Notifications', 'Server']);
    expect($('#update-title')).toBeNull();
    expect($('#settings-about #update-action-btn')).toBeTruthy();
    expect($('#settings-about #update-status')).toBeTruthy();
  });

  test.each([['about', 'about'], ['general', 'general'], ['nonsense', 'general'], [undefined, 'general']])(
    'show(%s) selects %s and focuses its tab', async (asked, name) => {
      await showSettings(await signedIn(), asked);
      expectSelected(name);
      expect(document.activeElement).toBe(tab(name));
    },
  );

  test('a click selects a tab', async () => {
    await showSettings(await signedIn());
    await click(tab('about'));
    expectSelected('about');
    await click(tab('general'));
    expectSelected('general');
  });

  test.each([
    ['general', 'ArrowRight', 'about'], ['general', 'ArrowLeft', 'about'],
    ['about', 'ArrowRight', 'general'], ['about', 'ArrowLeft', 'general'],
    ['about', 'Home', 'general'], ['general', 'Home', 'general'],
    ['general', 'End', 'about'], ['about', 'End', 'about'],
  ])('on the %s tab, %s selects %s', async (from, key, to) => {
    await showSettings(await signedIn(), from);
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    tab(from).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expectSelected(to);
    expect(document.activeElement).toBe(tab(to));
  });

  test('another key is left alone', async () => {
    await showSettings(await signedIn());
    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    tab('general').dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expectSelected('general');
  });

  test('a second show only changes the tab, and Back still returns to the files', async () => {
    const env = await signedInHome([folder(1, 'Docs')], { 1: '/home/u/Docs' });
    await openFiles(env);
    await showSettings(env);
    const reads = env.bridge.getUpdateState.mock.calls.length;
    tab('general').blur();
    await showSettings(env, 'about');
    expectSelected('about');
    expect(document.activeElement).toBe(tab('about'));
    expect(env.bridge.getUpdateState).toHaveBeenCalledTimes(reads);
    await click($('#settings-close-btn'));
    expect(isHidden('file-browser')).toBe(false);
  });
});

describe('the About tab', () => {
  test('shows the name, version and runtime', async () => {
    const env = await about();
    expect(env.bridge.getAppInfo).toHaveBeenCalledTimes(1);
    expect(text($('#settings-about h3.about-name'))).toBe('Cloud Backup');
    expect($('#about-version').textContent).toBe('Version 0.1.0');
    expect($('#about-version-number').textContent).toBe('0.1.0');
    expect($('#about-version-number').classList.contains('is-long')).toBe(false);
    expect($('#about-runtime').hidden).toBe(false);
    expect($('#about-runtime').textContent).toBe('Electron 33.2.0 · Chromium 130.0.6723.59 · Windows (x64)');
  });

  async function withInfo(info) {
    const env = await start({ signedIn: true, account: 'jane.doe' });
    env.appInfo = { ...env.appInfo, ...info };
    await showSettings(env, 'about');
    return env;
  }

  test.each([
    ['darwin', 'arm64', 'macOS (arm64)'], ['linux', 'x64', 'Linux (x64)'], ['linux', '<b>', 'Linux'],
  ])('the system %s %s reads as %s', async (platform, arch, words) => {
    await withInfo({ platform, arch, electron: '', chromium: XSS });
    expect($('#about-runtime').textContent).toBe(words);
  });

  test.each([
    ['markup', XSS], ['too long', 'a'.repeat(65)], ['empty', ''],
  ])('a version that is %s reads as unknown', async (_label, version) => {
    await withInfo({ version });
    expect($('#about-version').textContent).toBe('Version unknown');
    expect($('#about-version-number').children).toHaveLength(0);
    expect($('#settings').querySelectorAll('img')).toHaveLength(0);
  });

  test.each([[16, false], [17, true], [64, true]])('a version of %i characters is long: %s', async (n, long) => {
    await withInfo({ version: '1'.repeat(n) });
    expect($('#about-version-number').textContent).toBe('1'.repeat(n));
    expect($('#about-version-number').classList.contains('is-long')).toBe(long);
  });

  test.each([
    ['refused', async () => fail('internal_error')],
    ['rejected', async () => { throw new Error('ipc down'); }],
  ])('a %s getAppInfo gives an unknown version and no runtime line', async (_label, answer) => {
    const env = await start({ signedIn: true, account: 'jane.doe' });
    env.bridge.getAppInfo.mockImplementation(answer);
    await showSettings(env, 'about');
    expect($('#about-version').textContent).toBe('Version unknown');
    expect($('#about-runtime').hidden).toBe(true);
  });

  test('until the answer, the version is an ellipsis', async () => {
    const env = await start({ signedIn: true, account: 'jane.doe' });
    env.bridge.getAppInfo.mockReturnValue(new Promise(() => {}));
    await showSettings(env, 'about');
    expect($('#about-version').textContent).toBe('Version …');
  });

  test('the Help and Source rows have their words and icons, and the copyright', async () => {
    await about();
    const rows = [...document.querySelectorAll('#settings-about .about-row')];
    expect(rows.map((r) => [
      r.id, r.type, r.dataset.link || null,
      text(r.querySelector('.about-row-label')), text(r.querySelector('.settings-row-hint')),
      r.querySelector('svg.icon path').getAttribute('d'),
    ])).toEqual([
      ['about-link-issues', 'button', 'issues', 'Report a problem',
        'Opens a new GitHub issue with your version and system', ICON_PATHS()['external-link']],
      ['about-show-log', 'button', null, 'Show log',
        'Opens the folder with the log file. Read it before you share it.', ICON_PATHS()['folder-open']],
      ['about-link-source', 'button', 'source', 'Source code',
        'github.com/Ali-Sab/cloud-backup-server', ICON_PATHS()['external-link']],
      ['about-link-licence', 'button', 'licence', 'Licence', 'GNU AGPL v3', ICON_PATHS()['external-link']],
    ]);
    expect([...document.querySelectorAll('#settings-about .settings-section-title')].map(text))
      .toEqual(['Help', 'Source and licence']);
    expect(text($('#settings-about .about-copyright'))).toBe(
      'Copyright © 2022-2026 Alison Sabuwala. Free software under the GNU AGPL v3, with no warranty.',
    );
  });

  test('a signed-out user can read About and use the links and the log', async () => {
    const env = await signedOutAbout();
    expect($('#about-version').textContent).toBe('Version 0.1.0');
    await click($('#about-link-source'));
    await click($('#about-show-log'));
    expect(env.bridge.openLink.mock.calls).toEqual([['source']]);
    expect(env.bridge.showLog.mock.calls).toEqual([[]]);
  });

  test.each(['issues', 'source', 'licence'])('the %s row sends only its id', async (link) => {
    const env = await about();
    await click($('#about-link-' + link));
    expect(env.bridge.openLink.mock.calls).toEqual([[link]]);
    expect(env.toast).not.toHaveBeenCalled();
  });

  const BAD = [
    ['refused', async () => fail('internal_error')],
    ['rejected', async () => { throw new Error('ipc down'); }],
  ];

  test.each(BAD)('a %s link shows a toast', async (_label, answer) => {
    const env = await about();
    env.bridge.openLink.mockImplementation(answer);
    await click($('#about-link-licence'));
    expect(env.toast.mock.calls).toEqual([['Could not open the link.', 'error']]);
  });

  test.each(BAD)("a %s What's new shows a toast", async (_label, answer) => {
    const env = await about();
    await push(env, { phase: 'available', version: '9.9.9' });
    env.bridge.openReleaseNotes.mockImplementation(answer);
    await click($('#update-notes-btn'));
    expect(env.toast.mock.calls).toEqual([['Could not open the link.', 'error']]);
  });

  test("What's new sends no URL and no version", async () => {
    const env = await about();
    await push(env, { phase: 'available', version: '9.9.9' });
    await click($('#update-notes-btn'));
    expect(env.bridge.openReleaseNotes.mock.calls).toEqual([[]]);
  });

  test('Show log is disabled while it runs', async () => {
    const env = await about();
    const gate = deferred();
    env.bridge.showLog.mockReturnValue(gate.promise);
    await click($('#about-show-log'));
    expect($('#about-show-log').disabled).toBe(true);
    gate.resolve(ok());
    await settle();
    expect($('#about-show-log').disabled).toBe(false);
    expect(env.toast).not.toHaveBeenCalled();
  });

  test.each(BAD)('a %s Show log shows a toast and enables the row', async (_label, answer) => {
    const env = await about();
    env.bridge.showLog.mockImplementation(answer);
    await click($('#about-show-log'));
    expect(env.toast.mock.calls).toEqual([['Could not open the log.', 'error']]);
    expect($('#about-show-log').disabled).toBe(false);
  });
});

describe('the update states on About', () => {
  const V = '9.9.9';
  const mark = () => $('#update-mark');
  const glyph = () => mark().querySelector('.about-mark-glyph');

  function view() {
    expect(mark().children).toHaveLength(1);
    const btn = $('#update-action-btn');
    const spinner = glyph().querySelector('.btn-spinner');
    const svg = glyph().querySelector('svg.icon');
    let icon = null;
    if (spinner) icon = 'spinner';
    else if (svg) {
      const d = svg.querySelector('path').getAttribute('d');
      icon = Object.keys(ICON_PATHS()).find((n) => ICON_PATHS()[n] === d);
      expect(svg.getAttribute('width')).toBe('20');
    }
    return {
      icon,
      tone: mark().dataset.tone,
      status: $('#update-status').textContent,
      button: btn.hidden ? null : [text(btn), btn.disabled ? 'off' : 'on',
        btn.classList.contains('is-primary') ? 'primary' : 'secondary'],
      percent: $('#update-percent').hidden ? null : $('#update-percent').textContent,
      bar: !$('#update-progress').hidden,
      note: $('#update-note').hidden ? null : text($('#update-note')),
      notes: $('#update-notes-btn').hidden ? null : $('#update-notes-btn').getAttribute('aria-label'),
    };
  }

  const row = (icon, tone, status, button, more = {}) => ({
    icon, tone, status, button, percent: null, bar: false, note: null, notes: null, ...more,
  });
  const NOTES = { notes: "What's new in version 9.9.9" };
  const SELF = { note: 'On this computer, download it and install it yourself.' };
  const check = ['Check for updates', 'on', 'secondary'];
  const retry = ['Try again', 'on', 'secondary'];
  const busy = (label) => [label, 'off', 'secondary'];
  const main = (label) => [label, 'on', 'primary'];

  const UNSUPPORTED = row('circle-slash', 'neutral', 'Updates are not available in this build.', null);
  const DOWNLOADING = row('cloud-download', 'accent', 'Downloading…', busy('Downloading…'),
    { percent: '42%', bar: true, ...NOTES });
  const SIGNED_OUT = row('info', 'neutral', 'Sign in to check for updates.', null);

  const SIGNED_IN = [
    ['unsupported', { phase: 'unsupported' }, UNSUPPORTED],
    ['downloading', { phase: 'downloading', version: V, percent: 42 }, DOWNLOADING],
    ['downloading with no percent', { phase: 'downloading' },
      row('cloud-download', 'accent', 'Downloading…', busy('Downloading…'), { percent: '0%', bar: true })],
    ['idle', { phase: 'idle' }, row('info', 'neutral', 'Check for the newest version.', check)],
    ['checking', { phase: 'checking' }, row('spinner', 'neutral', 'Checking for updates…', busy('Checking…'))],
    ['not-available', { phase: 'not-available' },
      row('circle-check', 'success', 'Cloud Backup is up to date.', check)],
    ['available', { phase: 'available', version: V },
      row('cloud-download', 'accent', 'Version 9.9.9 is ready to download.', main('Download'), NOTES)],
    ['available, no install', { phase: 'available', version: V, canInstall: false },
      row('cloud-download', 'accent', 'Version 9.9.9 is ready to download.', main('Open download page'),
        { ...SELF, ...NOTES })],
    ['available, no version', { phase: 'available' },
      row('cloud-download', 'accent', 'A new version is ready to download.', main('Download'))],
    ['downloaded', { phase: 'downloaded', version: V },
      row('circle-check', 'accent', 'Version 9.9.9 is ready to install.', main('Install and restart'), NOTES)],
    ['downloaded, no install', { phase: 'downloaded', version: V, canInstall: false },
      row('circle-check', 'accent', 'Version 9.9.9 is ready to install.', main('Open download page'),
        { ...SELF, ...NOTES })],
    ['downloaded, no version', { phase: 'downloaded' },
      row('circle-check', 'accent', 'The update is ready to install.', main('Install and restart'))],
    ['a refused sign-in', { phase: 'error', errorCode: 'signed_out', version: V },
      row('alert-triangle', 'error',
        'Your server did not accept your sign-in. Sign out, then sign in again.', retry)],
    ['no release', { phase: 'error', errorCode: 'no_release' },
      row('info', 'neutral', 'Your server has no release yet.', retry)],
    ['a failed update', { phase: 'error', errorCode: 'checksum', version: V },
      row('alert-triangle', 'error', 'Could not update to version 9.9.9.', retry)],
    ['a failed update, network', { phase: 'error', errorCode: 'network', version: V },
      row('alert-triangle', 'error', 'Could not update to version 9.9.9. Check your connection.', retry)],
    ['a failed check', { phase: 'error', errorCode: 'update_failed' },
      row('alert-triangle', 'error', 'Could not check for updates.', retry)],
    ['a failed check, network', { phase: 'error', errorCode: 'network' },
      row('alert-triangle', 'error', 'Could not check for updates. Check your connection.', retry)],
  ];

  test.each(SIGNED_IN)('signed in: %s', async (_label, state, expected) => {
    const env = await about();
    await push(env, state);
    expect(view()).toEqual(expected);
  });

  test.each([
    ['idle', { phase: 'idle' }, SIGNED_OUT],
    ['checking', { phase: 'checking' }, SIGNED_OUT],
    ['not-available', { phase: 'not-available' }, SIGNED_OUT],
    ['available', { phase: 'available', version: V, canInstall: false }, SIGNED_OUT],
    ['downloaded', { phase: 'downloaded', version: V }, SIGNED_OUT],
    ['error', { phase: 'error', errorCode: 'signed_out' }, SIGNED_OUT],
    ['unsupported', { phase: 'unsupported' }, UNSUPPORTED],
    ['downloading', { phase: 'downloading', version: V, percent: 42 },
      { ...DOWNLOADING, notes: null }],
  ])('signed out: %s', async (_label, state, expected) => {
    const env = await signedOutAbout();
    await push(env, state);
    expect(view()).toEqual(expected);
    await click($('#update-action-btn'));
    for (const name of ['checkForUpdates', 'downloadUpdate', 'installUpdate', 'openReleasePage']) {
      expect(env.bridge[name]).not.toHaveBeenCalled();
    }
  });

  test('a sign-in that expires hides the update button on the next state', async () => {
    const env = await about();
    await push(env, { phase: 'available', version: V });
    expect($('#update-action-btn').hidden).toBe(false);
    env.app.signedIn = false;
    env.authExpired();
    await settle();
    await showSettings(env, 'about');
    await push(env, { phase: 'available', version: V });
    expect(view()).toEqual(SIGNED_OUT);
  });

  test('before the first state', async () => {
    const env = await start({ signedIn: true, account: 'jane.doe' });
    env.bridge.getUpdateState.mockReturnValue(new Promise(() => {}));
    await showSettings(env, 'about');
    expect(view()).toEqual(row('info', 'neutral', '', ['Check for updates', 'off', 'secondary']));
    expect(glyph().classList.contains('is-entering')).toBe(false);
  });

  test('the mark is replaced only when its icon changes, and the status is said once', async () => {
    const env = await about();
    await push(env, { phase: 'downloading', version: V, percent: 10 });
    const first = glyph();
    const changes = [];
    const observer = new MutationObserver((list) => changes.push(...list));
    observer.observe($('#update-status'), { childList: true, characterData: true, subtree: true });
    await push(env, { phase: 'downloading', version: V, percent: 20 });
    expect($('#update-percent').textContent).toBe('20%');
    expect(glyph()).toBe(first);
    expect(changes).toHaveLength(0);
    await push(env, { phase: 'downloaded', version: V, percent: 100 });
    expect(glyph()).not.toBe(first);
    expect(glyph().classList.contains('is-entering')).toBe(true);
    // Positive control: the observer does see a new status.
    expect(changes.length).toBeGreaterThan(0);
    observer.disconnect();
  });

  async function focusedAction(move) {
    const env = await about();
    const gate = deferred();
    env.bridge.checkForUpdates.mockReturnValue(gate.promise);
    const btn = $('#update-action-btn');
    btn.focus();
    btn.click();
    await settle();
    // A browser drops the focus of a disabled button. jsdom does not, and it
    // ignores blur() there, so another element takes the focus and leaves.
    const other = document.body.appendChild(document.createElement('button'));
    other.focus();
    other.remove();
    expect(document.activeElement).toBe(document.body);
    if (move) move();
    gate.resolve(ok(updateState({ phase: 'not-available' })));
    await settle();
    return btn;
  }

  test('the button gets the focus back after its action', async () => {
    const btn = await focusedAction();
    expect(document.activeElement).toBe(btn);
  });

  test('focus that moved elsewhere stays there', async () => {
    await focusedAction(() => tab('general').focus());
    expect($('#update-status').textContent).toBe('Cloud Backup is up to date.');
    expect(document.activeElement).toBe(tab('general'));
  });
});

describe('a check that is asked for', () => {
  async function asked(state, { signed = true, check = true, open = false } = {}) {
    const env = signed ? await start({ signedIn: true, account: 'jane.doe' }) : await start();
    env.updateState = updateState(state);
    if (open) await showSettings(env);
    await showSettings(env, 'about', { check });
    return env;
  }

  test.each(['idle', 'not-available', 'error'])('runs once from %s', async (phase) => {
    const env = await asked({ phase });
    expect(env.bridge.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test.each(['available', 'downloading', 'downloaded', 'checking', 'unsupported'])(
    'does nothing from %s', async (phase) => {
      const env = await asked({ phase, version: '9.9.9' });
      expect(selectedTab()).toEqual(['about']);
      for (const name of ['checkForUpdates', 'downloadUpdate', 'installUpdate']) {
        expect(env.bridge[name]).not.toHaveBeenCalled();
      }
    },
  );

  test('does nothing when signed out', async () => {
    const env = await asked({ phase: 'idle' }, { signed: false });
    expect($('#update-status').textContent).toBe('Sign in to check for updates.');
    expect(env.bridge.checkForUpdates).not.toHaveBeenCalled();
  });

  test('is not run by a plain show', async () => {
    const env = await asked({ phase: 'idle' }, { check: false });
    expect(selectedTab()).toEqual(['about']);
    expect(env.bridge.checkForUpdates).not.toHaveBeenCalled();
  });

  test('runs when Settings is already open', async () => {
    const env = await asked({ phase: 'idle' }, { open: true });
    expect(env.bridge.checkForUpdates).toHaveBeenCalledTimes(1);
  });
});

describe('Back from Settings', () => {
  test('when signed out, the sign-in card comes back', async () => {
    await showSettings(await start(), 'about');
    expect(isHidden('session-status')).toBe(true);
    await click($('#settings-close-btn'));
    expect(isHidden('settings')).toBe(true);
    expect(isHidden('dashboard')).toBe(true);
    expectSignInCard();
  });
});

describe('a page that the menu or tray asks for', () => {
  /** Runs the boot handler of app.js. Only this page's handler runs. */
  function bootHandler() {
    const spy = jest.spyOn(document, 'addEventListener');
    require('../src/renderer/app');
    const [, handler] = spy.mock.calls.find((c) => c[0] === 'DOMContentLoaded');
    spy.mockRestore();
    return handler;
  }

  async function booted(pending = null, setup = () => {}) {
    const env = load({ signedIn: true, account: 'jane.doe' });
    env.bridge.takeNavigation.mockResolvedValueOnce(ok(pending));
    setup(env);
    await bootHandler()();
    await settle();
    return env;
  }

  async function ask(env, data) {
    env.bridge.takeNavigation.mockResolvedValue(ok(data));
    env.navigate({});
    await settle();
  }

  test('one that waits at boot is shown after the session check', async () => {
    const env = await booted({ page: 'about', check: true });
    expect(isHidden('settings')).toBe(false);
    expect(isHidden('dashboard')).toBe(true);
    expect(selectedTab()).toEqual(['about']);
    expect(env.bridge.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('with none waiting, the home view stays', async () => {
    const env = await booted();
    expect(env.bridge.takeNavigation).toHaveBeenCalledTimes(1);
    expect(isHidden('settings')).toBe(true);
    expect(isHidden('dashboard')).toBe(false);
  });

  test.each([['about', 'about'], ['settings', 'general'], ['/etc', 'general']])(
    'a pushed %s opens the %s tab with no check', async (page, name) => {
      const env = await booted();
      await ask(env, { page, check: false });
      expect(isHidden('settings')).toBe(false);
      expect(selectedTab()).toEqual([name]);
      expect(env.bridge.checkForUpdates).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['a modal', () => Object.assign(document.createElement('div'), { className: 'modal-overlay' })],
    ['a dialog', () => { const d = document.createElement('dialog'); d.setAttribute('open', ''); return d; }],
  ])('%s stays on top and the request is dropped', async (_label, make) => {
    const env = await booted();
    const cover = make();
    document.body.append(cover);
    await ask(env, { page: 'about', check: true });
    expect(env.bridge.takeNavigation).toHaveBeenCalledTimes(2);
    expect(isHidden('settings')).toBe(true);
    // Positive control: without the cover the same request opens About.
    cover.remove();
    await ask(env, { page: 'about', check: false });
    expect(isHidden('settings')).toBe(false);
  });

  test('a push before the boot ends waits for the boot', async () => {
    const env = load({ signedIn: true, account: 'jane.doe' });
    const gate = deferred();
    env.bridge.setSettings.mockReturnValue(gate.promise);
    env.bridge.takeNavigation.mockResolvedValueOnce(ok({ page: 'about', check: false }));
    const done = bootHandler()();
    await settle();
    expect(env.bridge.onNavigate).toHaveBeenCalledTimes(1);
    env.navigate({});
    await settle();
    expect(env.bridge.takeNavigation).not.toHaveBeenCalled();
    gate.resolve(ok());
    await done;
    await settle();
    expect(env.bridge.takeNavigation).toHaveBeenCalledTimes(1);
    expect(selectedTab()).toEqual(['about']);
  });
});

// ---- Settings over an error card (LOGIC-4, LOGIC-5) --------------------------

const SESSION = 'GET /backup/api/session';
const ERROR_CARDS = [
  ['the Connection Error card', () => fail('network'), 'Could not reach the server.'],
  ['the auth check card', () => http(503, { error: 'auth_check_unavailable' }), CHECK_MESSAGE],
];

function expectErrorCard(message) {
  expect(isHidden('session-status')).toBe(false);
  expect(cardText()).toContain(message);
  expect(buttons(card()).map(text).sort()).toEqual(['Change server', 'Retry', 'Sign out']);
  expectSignedOutLayout();
}

async function onErrorCard(answer) {
  const env = load({ signedIn: true, account: 'jane.doe' });
  env.routes[SESSION] = answer;
  await check();
  return env;
}

describe('LOGIC-4: Back from Settings with no session', () => {
  test.each(ERROR_CARDS)('over %s, the card comes back', async (_label, answer, message) => {
    await onErrorCard(answer);
    expectErrorCard(message);
    await showSettings(null);
    expect(isHidden('settings')).toBe(false);
    await click($('#settings-close-btn'));
    expectErrorCard(message);
  });

  test.each(ERROR_CARDS)('over %s, a server that answers again gives the home view', async (_label, answer) => {
    const env = await onErrorCard(answer);
    await showSettings(env);
    delete env.routes[SESSION];
    await click($('#settings-close-btn'));
    expectHome();
  });
});

describe('LOGIC-5: the update row over an error card', () => {
  async function expectNotSignedOut(env, message) {
    expectErrorCard(message);
    await showSettings(env, 'about');
    await push(env, { phase: 'idle' });
    expect($('#update-status').textContent).toBe('Check for the newest version.');
    expect($('#update-action-btn').hidden).toBe(false);
    expect(text($('#update-action-btn'))).toBe('Check for updates');
  }

  test.each(ERROR_CARDS)('after a sign-in that ends on %s', async (_label, answer, message) => {
    const env = await start();
    expectSignInCard();
    env.routes[SESSION] = answer;
    await click($('#sign-in-btn'));
    await expectNotSignedOut(env, message);
  });

  test('after a saved server that ends on the Connection Error card', async () => {
    const env = await start({ serverUrl: null });
    env.bridge.setServerUrl.mockImplementation(async (url) => {
      Object.assign(env.app, { serverUrl: url, signedIn: true, account: 'jane.doe' });
      return ok({ serverUrl: url, changed: true });
    });
    env.routes[SESSION] = () => fail('network');
    $('#server-url').value = SERVER;
    await click(button(card(), 'Save'));
    await expectNotSignedOut(env, 'Could not reach the server.');
  });
});

describe('the source code label', () => {
  test.each([
    ['missing', undefined], ['markup', XSS], ['too long', 'a'.repeat(101)], ['not text', 5], ['empty', ''],
  ])('a repo that is %s leaves the hint empty', async (_label, repo) => {
    const env = await start({ signedIn: true, account: 'jane.doe' });
    env.appInfo = { ...env.appInfo, repo };
    await showSettings(env, 'about');
    expect($('#about-source-hint').textContent).toBe('');
    expect($('#about-source-hint').children).toHaveLength(0);
    expect($('#settings').querySelectorAll('img')).toHaveLength(0);
  });

  test('the hint of the Source code row is what getAppInfo says', async () => {
    const env = await start({ signedIn: true, account: 'jane.doe' });
    env.appInfo = { ...env.appInfo, repo: 'example.org/a_b/c-d' };
    await showSettings(env, 'about');
    expect($('#about-link-source #about-source-hint').textContent).toBe('example.org/a_b/c-d');
  });
});

describe('the card "When I close the window"', () => {
  const open = async (state = {}) => showSettings(await start({
    signedIn: true, account: 'jane.doe', closeActionSupported: true, platform: 'win32', closeAction: 'tray', ...state,
  }));
  const radio = (value) => $('#close-action-' + value);
  const checked = () => ['tray', 'quit'].filter((v) => radio(v).checked);
  const options = () => [...document.querySelectorAll('#close-action-section .close-option-text')]
    .map((el) => [text(el.firstElementChild), text(el.querySelector('.settings-row-hint'))]);
  async function pick(value) {
    radio(value).click();
    await settle();
  }

  test('sits between Backups and Notifications, as a fieldset of two radios', async () => {
    await open();
    expect([...document.querySelectorAll('#settings-general .settings-section-title')].map(text))
      .toEqual(['Appearance', 'Backups', 'When I close the window', 'Notifications', 'Server']);
    expect($('#close-action-section fieldset.close-action > legend')).toBeTruthy();
    expect(['tray', 'quit'].map((v) => [radio(v).type, radio(v).name, radio(v).value, !!radio(v).closest('label.close-option')]))
      .toEqual([['radio', 'close-action', 'tray', true], ['radio', 'close-action', 'quit', true]]);
  });

  test.each([
    ['win32', [['Keep running in the tray', 'Backups can still run. To quit, use the tray icon.'],
      ['Quit Cloud Backup', 'No backups run until you open it again.']]],
    ['linux', [['Keep running in the tray', 'Backups can still run. To quit, use the tray icon.'],
      ['Quit Cloud Backup', 'No backups run until you open it again.']]],
    ['darwin', [['Keep Cloud Backup running', 'It stays in the Dock and the menu bar. Quit with Cmd+Q.'],
      ['Quit Cloud Backup', 'No backups run until you open it again.']]],
  ])('on %s it has its wording', async (platform, words) => {
    await open({ platform });
    expect(options()).toEqual(words);
  });

  test.each([['tray', 'tray'], ['quit', 'quit'], [undefined, 'tray'], ['other', 'tray']])(
    'the saved value %s checks %s', async (closeAction, value) => {
      await open({ closeAction });
      expect(checked()).toEqual([value]);
    },
  );

  test.each([[false], [undefined]])('is not there when closeActionSupported is %s', async (closeActionSupported) => {
    await open({ closeActionSupported });
    expect($('#close-action-section')).toBeNull();
    expect($('#notifications-toggle')).toBeTruthy();
    // Positive control: the same page shows the card when it is supported.
    await open();
    expect($('#close-action-section')).toBeTruthy();
  });

  test('a change is saved', async () => {
    const env = await open();
    env.bridge.setSettings.mockClear();
    await pick('quit');
    await pick('tray');
    expect(env.bridge.setSettings.mock.calls).toEqual([[{ closeAction: 'quit' }], [{ closeAction: 'tray' }]]);
    expect(env.toast).not.toHaveBeenCalled();
  });

  test.each([
    ['refused', async () => fail('internal_error')],
    ['rejected', async () => { throw new Error('ipc down'); }],
  ])('a %s save checks the last saved option again', async (_label, answer) => {
    const env = await open();
    env.bridge.setSettings.mockImplementation(answer);
    await pick('quit');
    expect(checked()).toEqual(['tray']);
    expect(env.toast.mock.calls).toEqual([['Could not save the setting.', 'error']]);

    env.bridge.setSettings.mockResolvedValue(ok());
    await pick('quit');
    env.bridge.setSettings.mockImplementation(answer);
    await pick('tray');
    expect(checked()).toEqual(['quit']);
  });
});

describe('the window background follows the theme', () => {
  let colour = '';
  let spy;
  beforeEach(() => {
    const real = window.getComputedStyle.bind(window);
    spy = jest.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => (
      el === document.documentElement
        ? { getPropertyValue: (name) => (name === '--color-bg' ? colour : '') }
        : real(el, pseudo)));
  });
  afterEach(() => spy.mockRestore());

  const sentColours = (env) => env.bridge.setWindowBackground.mock.calls;

  test('it is reported at the start and on each theme change, trimmed and lower case', async () => {
    colour = ' #0A0E19 ';
    const env = await start();
    expect(sentColours(env)).toEqual([['#0a0e19']]);
    env.bridge.setWindowBackground.mockClear();
    colour = '#F5FAF5';
    window.Theme.set('paper-forest');
    await settle();
    expect(sentColours(env)).toEqual([['#f5faf5']]);
  });

  test.each([[''], ['red'], ['rgb(0, 0, 0)'], ['#fff'], ['#0a0e19ff']])(
    'the value "%s" is not sent', async (value) => {
      colour = value;
      const env = await start();
      window.Theme.set('paper-forest');
      await settle();
      expect(sentColours(env)).toEqual([]);
      // Positive control: the same page sends a hex colour.
      colour = '#f7f5f0';
      window.Theme.set('paper-violet');
      await settle();
      expect(sentColours(env)).toEqual([['#f7f5f0']]);
    },
  );

  test('a rejected report is swallowed', async () => {
    colour = '#f7f5f0';
    const env = await start();
    env.bridge.setWindowBackground.mockImplementation(async () => { throw new Error('forbidden'); });
    window.Theme.set('paper-forest');
    await settle();
    expect(env.bridge.setWindowBackground).toHaveBeenCalledTimes(2);
    expect(env.toast).not.toHaveBeenCalled();
  });
});
