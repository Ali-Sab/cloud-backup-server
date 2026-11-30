/**
 * Renderer UI: the real index.html and scripts, with a fake preload bridge.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const RENDERER = path.join(__dirname, '../src/renderer');
const HTML = fs.readFileSync(path.join(RENDERER, 'index.html'), 'utf8');
const BODY = /<body[^>]*>([\s\S]*)<\/body>/.exec(HTML)[1].replace(/<script\b[\s\S]*?<\/script>/g, '');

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
  'cancelSignIn', 'signOut', 'selectDirectory', 'linkFolder', 'unlinkFolder', 'getFolderLinks', 'readDirectory',
  'watchDirectory', 'unwatchDirectory', 'openFile', 'readFilePreview', 'backupFolder', 'backupFile',
  'moveToCloudOnly', 'restoreVersion', 'localStatus', 'readServerPreview',
];

const device = (extra) => ({ created_at: 1690000000000, last_used_at: 1700000000000, current: false, ...extra });

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** Loads the page and the scripts. `state` changes what getAppState reports. */
function load(state = {}) {
  jest.resetModules();
  document.body.innerHTML = BODY;
  localStorage.clear();
  delete window._testMode;
  for (const name of ['Auth', 'Account', 'Settings', 'Dashboard', 'Files', 'History']) delete window[name];

  const env = {
    app: {
      serverUrl: SERVER, account: null, signedIn: false, signingIn: false, persistent: true,
      configError: false, ...state,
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
    return http(404, { error: 'not found' });
  };

  const bridge = {};
  for (const name of METHODS) bridge[name] = jest.fn(async () => ok());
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
  for (const name of ['onBackupProgress', 'onDirectoryChange', 'onDirectoryWatchFailed']) {
    bridge[name] = jest.fn(() => () => {});
  }
  env.bridge = bridge;
  window.electronAPI = bridge;
  env.toast = jest.fn();
  window.UI = { toast: env.toast };
  window.confirm = jest.fn(() => true);

  const client = require('../src/renderer/api-client');
  for (const name of ['APIClient', 'AuthExpiredError', 'ApiError', 'escapeHtml', 'AUTH_CHECK_MESSAGE']) {
    window[name] = client[name];
  }
  window.API = require('../src/renderer/api').API;
  require('../src/renderer/auth');
  require('../src/renderer/account');
  require('../src/renderer/settings');
  return env;
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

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
  expect(cardText()).toContain('Signed in as ' + subject);
  expect(cardText()).toContain('Folder views are not available in this version of the app.');
  expect(button(card(), 'Account')).toBeTruthy();
  expect(isHidden('session-status')).toBe(false);
  expect(isHidden('header-user')).toBe(false);
  expect(isHidden('account')).toBe(true);
  expect(isHidden('settings')).toBe(true);
  expect($('#sign-in-btn')).toBeNull();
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
    expect(env.bridge.apiRequest.mock.calls.map(([r]) => r.path)).toEqual(['/backup/api/session']);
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

describe('server data is shown as text', () => {
  const expectNoInjection = () => expect(document.querySelectorAll('img')).toHaveLength(0);

  test('U3: the sign-in card shows the account and server as text', async () => {
    await start({ account: XSS, serverUrl: SERVER + '/' + XSS });
    expect(cardText()).toContain(XSS);
    expect(cardText()).toContain('Server: ' + SERVER + '/' + XSS);
    expectNoInjection();
  });

  test('U3: home, the account panel and settings show server data as text', async () => {
    const env = load({ signedIn: true, account: XSS, serverUrl: SERVER + '/"' + XSS });
    env.subject = XSS;
    env.devices = [device({ id: 2, device_name: XSS })];
    await check();
    expect(cardText()).toContain('Signed in as ' + XSS);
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
    expect(shown).toContain('Last used ' + new Date(1700000000000).toLocaleString());
    expect(shown).toContain('To delete server data, use the web page at ' + SERVER + '/backup/.');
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
    for (const id of ['theme-dark-btn', 'notifications-toggle', 'auto-backup-toggle']) {
      expect($('#' + id)).toBeTruthy();
    }
  });

  test('the close button returns to home', async () => {
    await openSettings();
    await click(buttons($('#settings')).find((b) => text(b).includes('Back')));
    expectHome();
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
});

describe('U7: the page files', () => {
  const SCRIPTS = ['api-client.js', 'api.js', 'ui.js', 'auth.js', 'account.js', 'settings.js', 'app.js'];

  test('the content security policy has exactly these directives', () => {
    const metas = [...HTML.matchAll(/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/g)];
    expect(metas).toHaveLength(1);
    const directives = metas[0][1].split(';').map((d) => d.trim()).filter(Boolean);
    expect(directives.sort()).toEqual([
      "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' blob: data:",
      'object-src blob:', 'frame-src blob:', "connect-src 'none'", "base-uri 'none'", "form-action 'none'",
    ].sort());
    expect(HTML.match(/<!--/g)).toHaveLength(1);
    expect(HTML).not.toMatch(/localhost|127\.0\.0\.1/);
  });

  test('the page loads exactly the listed scripts, in order', () => {
    const tags = [...HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(tags.map((t) => (/src="([^"]*)"/.exec(t[1]) || [])[1])).toEqual(SCRIPTS);
    expect(tags.map((t) => t[2].trim()).join('')).toBe('');
  });

  test('the history button is hidden, the avatar uses data-subject and all containers stay', () => {
    document.body.innerHTML = BODY;
    expect(isHidden('history-nav-btn')).toBe(true);
    expect($('#header-avatar').hasAttribute('data-subject')).toBe(true);
    expect($('#header-avatar').hasAttribute('data-email')).toBe(false);
    for (const id of ['session-status', ...PANELS]) expect($('#' + id)).toBeTruthy();
  });

  test('no loaded script, also ui.js and app.js, makes a request, and no unready view is loaded', () => {
    const loaded = [...HTML.matchAll(/<script src="([^"]*)"/g)].map((m) => m[1]);
    const sources = loaded.map((name) => fs.readFileSync(path.join(RENDERER, name), 'utf8')).join('\n');
    expect(sources).not.toMatch(/fetch\(|XMLHttpRequest|localhost:8080/);
    for (const name of ['dashboard.js', 'files.js', 'history.js']) expect(loaded).not.toContain(name);
  });
});
