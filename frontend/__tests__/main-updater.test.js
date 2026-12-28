/** @jest-environment node */

'use strict';

const { EventEmitter } = require('events');
const {
  createUpdater, errorCodeOf, safeVersion, safePercent, PHASES, FEED_PATH, gateInstall, UNSUPPORTED_STATE,
} = require('../src/main/updater');
const { EVENTS } = require('../src/main/ipc');
const { delay } = require('./helpers/tmp');

// The signed-in server the app takes updates from.
const SERVER = 'https://pi.example';
const FEED_URL = 'https://pi.example/backup/api/releases/files/';

// The events electron-updater emits, and the updater listens for.
const CHECK_EVENTS = [
  'checking-for-update', 'update-available', 'update-not-available',
  'download-progress', 'update-downloaded', 'error',
];

const ERROR_CODES = ['network', 'signature', 'checksum', 'signed_out', 'no_release', 'update_failed'];

/**
 * A stand-in for electron-updater's autoUpdater, with the same event names.
 * checkForUpdates emits checking-for-update, as the real one does.
 */
class FakeUpdater extends EventEmitter {
  constructor() {
    super();
    // The real autoUpdater defaults both to true. A start must turn them off.
    this.autoDownload = true;
    this.autoInstallOnAppQuit = true;
    this.checkForUpdates = jest.fn(async () => {
      this.emit('checking-for-update');
      return { updateInfo: { version: '2.0.0' } };
    });
    this.downloadUpdate = jest.fn(async () => []);
    this.quitAndInstall = jest.fn();
    this.setFeedURL = jest.fn();
  }
}

/** A fake log that records each line of every level. */
function fakeLog() {
  return {
    error: jest.fn(), warn: jest.fn(), log: jest.fn(), info: jest.fn(), debug: jest.fn(),
  };
}

function logged(log) {
  return ['error', 'warn', 'log', 'info', 'debug']
    .flatMap((name) => log[name].mock.calls.map((call) => call.join(' ')));
}

/** The updater under test, with the fakes around it. */
function setup({
  autoUpdater = new FakeUpdater(), isPackaged = true, platform = 'win32',
  allowMacInstall = false, send = jest.fn(), openExternal = jest.fn(async () => {}),
  log = fakeLog(), app, getFeed, confirmInstall,
} = {}) {
  // What the signed-in app knows; a test changes it to move or drop the server.
  const feed = { current: { serverUrl: SERVER, token: 't' } };
  const appFake = app || { isPackaged, getVersion: () => '1.0.0' };
  const updater = createUpdater({
    autoUpdater, app: appFake, platform, allowMacInstall, send, openExternal, log,
    getFeed: getFeed || (() => (feed.current ? { ...feed.current } : null)),
    ...(confirmInstall ? { confirmInstall } : {}),
  });
  return { autoUpdater, updater, send, openExternal, log, app: appFake, feed };
}

const json = (value) => JSON.stringify(value);

describe('createUpdater', () => {
  test('U1: an unpackaged app is unsupported and never touches the updater', () => {
    const { autoUpdater, updater, send } = setup({ isPackaged: false });

    expect(updater.state().phase).toBe('unsupported');
    expect(updater.start()).toBe(false);
    updater.check();
    updater.download();
    updater.install();

    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    // Not even the properties are set: the updater is untouched.
    expect(autoUpdater.autoDownload).toBe(true);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    expect(autoUpdater.disableDifferentialDownload).toBeUndefined();
    expect(autoUpdater.disableWebInstaller).toBeUndefined();
    for (const name of CHECK_EVENTS) expect(autoUpdater.listenerCount(name)).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  test('U2: a null updater is unsupported', () => {
    const { updater, send } = setup({ autoUpdater: null });

    expect(updater.state().phase).toBe('unsupported');
    expect(updater.start()).toBe(false);
    updater.check();
    updater.download();
    updater.install();
    expect(send).not.toHaveBeenCalled();
  });

  test('U3: start turns off automatic download, install-on-quit, differential and web installer', () => {
    const { autoUpdater, updater } = setup();

    expect(updater.start()).toBe(true);
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
    expect(autoUpdater.disableWebInstaller).toBe(true);
    for (const name of CHECK_EVENTS) expect(autoUpdater.listenerCount(name)).toBe(1);
    expect(updater.state()).toMatchObject({ phase: 'idle', currentVersion: '1.0.0' });
  });

  test('U4: a check from idle runs once, and a second check while checking runs nothing', () => {
    const { autoUpdater, updater } = setup();
    updater.start();

    updater.check();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(updater.state().phase).toBe('checking');

    updater.check();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('U5: update-available sets the version, and a hostile version is not kept', () => {
    const { autoUpdater, updater } = setup();
    updater.start();

    autoUpdater.emit('update-available', { version: '2.5.1' });
    expect(updater.state()).toMatchObject({ phase: 'available', version: '2.5.1' });

    autoUpdater.emit('update-available', { version: '<img src=x onerror=alert(1)>' });
    expect(updater.state().version).toBeNull();

    autoUpdater.emit('update-not-available', { version: '1.0.0' });
    expect(updater.state().phase).toBe('not-available');
  });

  test('U6: download and install need their phase', async () => {
    const { autoUpdater, updater } = setup();
    updater.start();

    // Positive control: in idle neither runs.
    await updater.download();
    updater.install();
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    updater.check();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    await updater.download();
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    // Install needs a completed download.
    updater.install();
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    autoUpdater.emit('download-progress', { percent: 10 });
    await updater.download();
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

    autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    updater.install();
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('LOGIC-5: check is not in downloading or downloaded', async () => {
    const { autoUpdater, updater } = setup();
    updater.start();

    updater.check();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    await updater.download();
    autoUpdater.checkForUpdates.mockClear();
    autoUpdater.emit('download-progress', { percent: 10 });
    expect(updater.state().phase).toBe('downloading');
    updater.check();
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();

    autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(updater.state().phase).toBe('downloaded');
    updater.check();
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  test('LOGIC-9: an error clears a seeded percent', () => {
    const { autoUpdater, updater } = setup();
    updater.start();

    autoUpdater.emit('update-available', { version: '2.0.0' });
    autoUpdater.emit('download-progress', { percent: 42 });
    expect(updater.state().percent).toBe(42);

    autoUpdater.emit('error', new Error('boom'));
    expect(updater.state()).toMatchObject({
      phase: 'error', errorCode: 'update_failed', percent: null,
    });
  });

  test('LOGIC-9: a null check result ends as not-available', async () => {
    const { autoUpdater, updater } = setup();
    updater.start();
    autoUpdater.checkForUpdates.mockResolvedValue(null);

    updater.check();
    expect(updater.state().phase).toBe('checking');
    await delay(0);
    expect(updater.state()).toMatchObject({
      phase: 'not-available', version: null, percent: null, errorCode: null,
    });
  });

  test('U7: the Windows flow ends in quitAndInstall(false, true)', async () => {
    const { autoUpdater, updater } = setup({ platform: 'win32' });
    updater.start();

    updater.check();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    await updater.download();
    autoUpdater.emit('download-progress', { percent: 42.6 });

    // The contract rounds the percent to a whole number.
    expect(updater.state()).toMatchObject({ phase: 'downloading', percent: 43 });

    autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(updater.state()).toMatchObject({ phase: 'downloaded', percent: 100, version: '2.0.0' });

    updater.install();
    expect(autoUpdater.quitAndInstall.mock.calls).toEqual([[false, true]]);
  });

  test('U8: on darwin an unsigned build cannot download or install', async () => {
    const { autoUpdater, updater } = setup({ platform: 'darwin' });
    updater.start();

    expect(updater.state().canInstall).toBe(false);
    updater.check();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    // The version is still reported; only the install actions are refused.
    expect(updater.state()).toMatchObject({ phase: 'available', version: '2.0.0' });
    await updater.download();
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();

    autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    updater.install();
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  test('U9: allowMacInstall enables download and install on darwin', async () => {
    const { autoUpdater, updater } = setup({ platform: 'darwin', allowMacInstall: true });
    updater.start();

    expect(updater.state().canInstall).toBe(true);
    updater.check();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    await updater.download();
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

    autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    updater.install();
    expect(autoUpdater.quitAndInstall.mock.calls).toEqual([[false, true]]);
  });

  test.each([
    ['a path in its message', 'update_failed', new Error("ENOENT: no such file or directory, open '/home/jo/secret/app.zip'")],
    ['a plain error', 'update_failed', new Error('boom')],
    ['a signature failure', 'signature', Object.assign(new Error('code signature check failed'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })],
    ['a checksum failure', 'checksum', new Error('sha512 checksum mismatch')],
    ['a network failure', 'network', Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' })],
  ])('U10: an error with %s becomes %s and the state has no path', (_label, code, error) => {
    const { autoUpdater, updater, log } = setup();
    updater.start();

    autoUpdater.emit('error', error);
    const state = updater.state();
    expect(state.phase).toBe('error');
    expect(state.errorCode).toBe(code);
    expect(json(state)).not.toContain('/home/jo');
    expect(json(state)).not.toContain('secret');
    expect(json(state)).not.toContain('app.zip');

    const lines = logged(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[updater\] /);
    expect(lines[0]).not.toContain('/home/jo');
    expect(lines[0]).not.toContain('secret');
  });

  test('U11: a rejected check is an error with no path in it', async () => {
    const { autoUpdater, updater, log } = setup();
    updater.start();
    autoUpdater.checkForUpdates.mockRejectedValue(new Error('cannot reach /home/jo/secret'));

    // The rejection is handled inside: it must not reach the caller.
    await Promise.resolve(updater.check()).catch(() => {});
    await delay(0);

    const state = updater.state();
    expect(state.phase).toBe('error');
    expect(ERROR_CODES).toContain(state.errorCode);
    expect(json(state)).not.toContain('/home/jo');
    expect(json(state)).not.toContain('secret');
    for (const line of logged(log)) {
      expect(line).not.toContain('/home/jo');
      expect(line).not.toContain('secret');
    }
  });

  test('U12: stop removes the listeners', () => {
    const { autoUpdater, updater, send } = setup();
    updater.start();
    updater.stop();

    for (const name of CHECK_EVENTS) expect(autoUpdater.listenerCount(name)).toBe(0);
    send.mockClear();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(updater.state().phase).toBe('idle');
    expect(send).not.toHaveBeenCalled();
  });

  test('U13: every change is sent, and each state is a frozen copy', () => {
    const { autoUpdater, updater, send } = setup();
    updater.start();

    updater.check();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    autoUpdater.emit('download-progress', { percent: 50 });

    // One send per transition, in order (a repeated phase is the same transition).
    const phases = send.mock.calls.map(([, state]) => state.phase)
      .filter((phase, i, all) => phase !== all[i - 1]);
    expect(phases).toEqual(['checking', 'available', 'downloading']);
    // The first snapshot is unchanged by the later ones.
    expect(send.mock.calls[0][1].phase).toBe('checking');
    expect(send.mock.calls[0][1]).not.toBe(send.mock.calls[send.mock.calls.length - 1][1]);

    const a = updater.state();
    const b = updater.state();
    expect(a).not.toBe(b);
    expect(a).toEqual(b);
    expect(Object.keys(a).sort())
      .toEqual(['canInstall', 'currentVersion', 'deferred', 'errorCode', 'percent', 'phase', 'version']);
    expect(Object.isFrozen(a)).toBe(true);
    expect(() => { a.phase = 'error'; }).toThrow(TypeError);
    expect(updater.state().phase).toBe('downloading');
  });

  test('U14: the release page is the web page of the signed-in server', async () => {
    const { updater, openExternal, feed } = setup();
    await updater.openReleasePage();
    expect(openExternal.mock.calls).toEqual([['https://pi.example/backup/']]);
    feed.current = null;
    await updater.openReleasePage();
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(require('../src/main/updater')).not.toHaveProperty('RELEASES_URL');
  });

  test.each([
    [{ version: '1.2.3' }, '1.2.3'],
    [{ version: '0.1.0-beta.1+build.5' }, '0.1.0-beta.1+build.5'],
    [{ version: 'a'.repeat(64) }, 'a'.repeat(64)],
    [{ version: 'a'.repeat(65) }, null],
    [{ version: '' }, null],
    [{ version: '/home/jo/app-2.0.0.exe' }, null],
    [{ version: '<b>2.0.0</b>' }, null],
    [{ version: '2.0.0 ' }, null],
    [{ version: 5 }, null],
    [{ version: null }, null],
    [{}, null],
    [null, null],
    [undefined, null],
  ])('U15: safeVersion(%j) is %j', (info, expected) => {
    expect(safeVersion(info)).toBe(expected);
  });

  test.each([
    [42.6, 43],
    [0, 0],
    [100, 100],
    [99.5, 100],
    [-5, 0],
    [150, 100],
    [NaN, 0],
    [Infinity, 0],
    [-Infinity, 0],
    ['42', 0],
    [null, 0],
    [undefined, 0],
  ])('U15: safePercent(%j) is %d', (value, expected) => {
    expect(safePercent(value)).toBe(expected);
  });

  test('U16: the event name equals the IPC event', () => {
    expect(PHASES).toEqual([
      'unsupported', 'idle', 'checking', 'available', 'downloading', 'downloaded',
      'not-available', 'error',
    ]);
    expect(EVENTS.UPDATE_STATE).toBe('update-state');

    const { autoUpdater, updater, send } = setup();
    updater.start();
    autoUpdater.emit('update-available', { version: '2.0.0' });
    expect(send.mock.calls).toEqual([[EVENTS.UPDATE_STATE, expect.objectContaining({ phase: 'available' })]]);
  });
});

/** A started updater over the fakes. */
function started(options) {
  const t = setup(options);
  t.updater.start();
  return t;
}

/** Runs a check and lets the fake offer a version. */
function offer(t, version) {
  t.updater.check();
  t.autoUpdater.emit('update-available', { version });
}

const quits = (t) => t.autoUpdater.quitAndInstall.mock.calls.length;
const downloads = (t) => t.autoUpdater.downloadUpdate.mock.calls.length;
const checks = (t) => t.autoUpdater.checkForUpdates.mock.calls.length;

describe('createUpdater: the feed of the signed-in server', () => {
  test('a check sets the exact feed URL and header before it asks the feed', () => {
    const t = started();
    const seen = [];
    t.autoUpdater.checkForUpdates.mockImplementation(() => {
      seen.push({ calls: t.autoUpdater.setFeedURL.mock.calls.slice(), headers: t.autoUpdater.requestHeaders });
      return Promise.resolve({});
    });
    t.updater.check();
    expect(FEED_PATH).toBe('/backup/api/releases/files/');
    expect(seen).toEqual([{
      calls: [[{ provider: 'generic', url: FEED_URL }]],
      headers: { Authorization: 'Bearer t' },
    }]);
  });

  test('with no signed-in server a check is signed_out and asks nothing', () => {
    const t = started();
    t.feed.current = null;
    t.updater.check();
    expect(t.updater.state()).toMatchObject({
      phase: 'error', errorCode: 'signed_out', version: null, percent: null,
    });
    expect(t.autoUpdater.setFeedURL).not.toHaveBeenCalled();
    expect(checks(t)).toBe(0);
  });

  test('a feed URL that is refused ends as an error, with no check', () => {
    const t = started();
    t.autoUpdater.setFeedURL.mockImplementation(() => { throw new Error('bad url'); });
    t.updater.check();
    expect(t.updater.state()).toMatchObject({ phase: 'error', errorCode: 'update_failed' });
    expect(checks(t)).toBe(0);
  });

  test.each([
    ['moved to another server', { serverUrl: 'https://other.example', token: 'u' }],
    ['signed out', null],
  ])('after the app %s, download does not call and the offer is gone', (_label, next) => {
    const t = started();
    offer(t, '2.0.0');
    t.feed.current = next;
    t.updater.download();
    expect(downloads(t)).toBe(0);
    expect(t.updater.state()).toMatchObject({
      phase: 'idle', version: null, percent: null, errorCode: null,
    });
    expect(t.autoUpdater.requestHeaders).toBeNull();
  });

  test.each([
    ['moved to another server', { serverUrl: 'https://other.example', token: 'u' }],
    ['signed out', null],
  ])('after the app %s, install does not call', (_label, next) => {
    const t = started();
    offer(t, '2.0.0');
    t.updater.download();
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    t.feed.current = next;
    t.updater.install();
    expect(quits(t)).toBe(0);
    expect(t.updater.state().phase).toBe('idle');
    expect(t.autoUpdater.requestHeaders).toBeNull();
  });

  test('a new token of the same server is used for the download and the install', () => {
    const t = started();
    const seen = [];
    t.autoUpdater.downloadUpdate.mockImplementation(() => {
      seen.push(t.autoUpdater.requestHeaders);
      return Promise.resolve([]);
    });
    offer(t, '2.0.0');
    t.feed.current = { serverUrl: SERVER, token: 'fresh' };
    t.updater.download();
    expect(seen).toEqual([{ Authorization: 'Bearer fresh' }]);
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    t.feed.current = { serverUrl: SERVER, token: 'newest' };
    t.updater.install();
    expect(t.autoUpdater.requestHeaders).toEqual({ Authorization: 'Bearer newest' });
    expect(quits(t)).toBe(1);
  });

  test('the token is in no state, no sent event and no log line', () => {
    const t = started();
    t.feed.current = { serverUrl: SERVER, token: 'tok-SECRET-123' };
    offer(t, '2.0.0');
    t.updater.download();
    t.autoUpdater.emit('error', new Error('request failed, Authorization: Bearer tok-SECRET-123'));
    // Positive control: the token was really in use.
    expect(t.autoUpdater.requestHeaders).toEqual({ Authorization: 'Bearer tok-SECRET-123' });
    expect(t.send).toHaveBeenCalled();
    expect(logged(t.log)).toHaveLength(1);
    expect(json([t.send.mock.calls, t.updater.state(), logged(t.log)])).not.toContain('SECRET');
  });
});

describe('errorCodeOf', () => {
  const coded = (code, message = 'x') => Object.assign(new Error(message), { code });

  test.each([
    ['HTTP_ERROR_401', coded('HTTP_ERROR_401'), 'signed_out'],
    ['a status 401 message', new Error('Cannot download "https://pi.example/x.exe", status 401: '), 'signed_out'],
    ['401 Unauthorized', new Error('401 Unauthorized'), 'signed_out'],
    ['a missing channel file', coded('ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'), 'no_release'],
    ['a refused connection', new Error('net::ERR_CONNECTION_REFUSED'), 'network'],
    ['an unknown name', new Error('net::ERR_NAME_NOT_RESOLVED'), 'network'],
    ['a time out', new Error('net::ERR_TIMED_OUT'), 'network'],
    ['no internet', new Error('net::ERR_INTERNET_DISCONNECTED'), 'network'],
    ['a bad certificate', new Error('net::ERR_CERT_AUTHORITY_INVALID'), 'update_failed'],
    ['401 in a file name', new Error('Cannot download "https://pi.example/401.exe", status 500: '), 'update_failed'],
  ])('%s', (_label, error, code) => {
    expect(errorCodeOf(error)).toBe(code);
  });
});

describe('createUpdater: updateNow', () => {
  test('it checks again, then downloads and installs what the server has now, once', () => {
    const t = started();
    offer(t, '2.0.0');
    t.updater.updateNow();
    expect(checks(t)).toBe(2);
    // Nothing of the old offer is downloaded.
    expect(downloads(t)).toBe(0);
    t.autoUpdater.emit('update-available', { version: '2.0.1' });
    expect(downloads(t)).toBe(1);
    expect(t.updater.state()).toMatchObject({ phase: 'downloading', version: '2.0.1' });
    expect(quits(t)).toBe(0);
    t.autoUpdater.emit('update-downloaded', { version: '2.0.1' });
    expect(t.autoUpdater.quitAndInstall.mock.calls).toEqual([[false, true]]);
    t.autoUpdater.emit('update-downloaded', { version: '2.0.1' });
    expect(quits(t)).toBe(1);
  });

  test('an offer that arrives during the check call itself is downloaded', () => {
    const t = started();
    t.autoUpdater.checkForUpdates.mockImplementation(() => {
      t.autoUpdater.emit('update-available', { version: '2.0.0' });
      return Promise.resolve({});
    });
    const state = t.updater.updateNow();
    expect(downloads(t)).toBe(1);
    expect(state.phase).toBe('downloading');
  });

  test('while a check runs it starts no second one, and downloads its result', () => {
    const t = started();
    t.updater.check();
    t.updater.updateNow();
    expect(checks(t)).toBe(1);
    t.autoUpdater.emit('update-available', { version: '2.0.0' });
    expect(downloads(t)).toBe(1);
  });

  test('during a download it installs when the download ends', () => {
    const t = started();
    offer(t, '2.0.0');
    t.updater.download();
    t.updater.updateNow();
    expect(checks(t)).toBe(1);
    expect(downloads(t)).toBe(1);
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(quits(t)).toBe(1);
  });

  test('a downloaded update installs at once', () => {
    const t = started();
    offer(t, '2.0.0');
    t.updater.download();
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(quits(t)).toBe(0);
    t.updater.updateNow();
    expect(quits(t)).toBe(1);
    expect(checks(t)).toBe(1);
  });

  test.each([
    ['finds no update', (t) => t.autoUpdater.emit('update-not-available', {})],
    ['fails', (t) => t.autoUpdater.emit('error', new Error('boom'))],
  ])('when the new check %s, nothing installs, also later', (_label, end) => {
    const t = started();
    t.updater.updateNow();
    expect(checks(t)).toBe(1);
    end(t);
    // An offer outside a check is not downloaded any more.
    t.autoUpdater.emit('update-available', { version: '2.0.0' });
    expect(downloads(t)).toBe(0);
    // A later plain download does not install.
    t.updater.download();
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(downloads(t)).toBe(1);
    expect(quits(t)).toBe(0);
  });

  test('a null check result clears the wish to install', async () => {
    const t = started();
    t.autoUpdater.checkForUpdates.mockResolvedValue(null);
    t.updater.updateNow();
    await delay(0);
    expect(t.updater.state().phase).toBe('not-available');
    t.autoUpdater.emit('update-available', { version: '2.0.0' });
    expect(downloads(t)).toBe(0);
  });

  test('a failed download does not install a later plain download', async () => {
    const t = started();
    t.autoUpdater.downloadUpdate.mockRejectedValueOnce(new Error('boom'));
    t.updater.updateNow();
    t.autoUpdater.emit('update-available', { version: '2.0.0' });
    await delay(0);
    expect(t.updater.state().phase).toBe('error');
    offer(t, '2.0.0');
    expect(downloads(t)).toBe(1);
    t.updater.download();
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(downloads(t)).toBe(2);
    expect(quits(t)).toBe(0);
  });

  test('a server change before the offer arrives drops the wish to install', () => {
    const t = started();
    t.updater.updateNow();
    t.feed.current = { serverUrl: 'https://other.example', token: 'u' };
    t.autoUpdater.emit('update-available', { version: '2.0.0' });
    expect(downloads(t)).toBe(0);
    expect(t.updater.state().phase).toBe('idle');
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    expect(quits(t)).toBe(0);
  });

  test('with no signed-in server it is signed_out and asks nothing', () => {
    const t = started();
    t.feed.current = null;
    expect(t.updater.updateNow()).toMatchObject({ phase: 'error', errorCode: 'signed_out' });
    expect(checks(t)).toBe(0);
  });

  test('on darwin it opens the web page and downloads nothing', () => {
    const t = started({ platform: 'darwin' });
    offer(t, '2.0.0');
    t.updater.updateNow();
    expect(t.openExternal.mock.calls).toEqual([['https://pi.example/backup/']]);
    expect(checks(t)).toBe(1);
    expect(downloads(t)).toBe(0);
  });

  test('an unsupported updater does nothing', () => {
    const t = setup({ isPackaged: false });
    expect(t.updater.updateNow().phase).toBe('unsupported');
    expect(t.openExternal).not.toHaveBeenCalled();
    expect(checks(t)).toBe(0);
  });
});

describe('gateInstall', () => {
  function gate(confirm) {
    const run = jest.fn();
    const defer = jest.fn();
    const confirmSpy = jest.fn(confirm);
    return { run, defer, confirm: confirmSpy, install: gateInstall({ confirm: confirmSpy, run, defer }) };
  }
  const held = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  test('true runs at once, every time', () => {
    const t = gate(() => true);
    t.install();
    expect(t.run).toHaveBeenCalledTimes(1);
    t.install();
    expect(t.run).toHaveBeenCalledTimes(2);
    expect(t.defer).not.toHaveBeenCalled();
  });

  test('a promise asks once for two calls, then runs on yes', async () => {
    const answer = held();
    const t = gate(() => answer.promise);
    expect(t.install()).toBeUndefined();
    t.install();
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.run).not.toHaveBeenCalled();
    answer.resolve(true);
    await delay(0);
    expect(t.run).toHaveBeenCalledTimes(1);
    expect(t.defer).not.toHaveBeenCalled();
    t.install();
    expect(t.confirm).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['false', (a) => a.resolve(false)],
    ['a truthy value that is not true', (a) => a.resolve(1)],
    ['a rejection', (a) => a.reject(new Error('dialog failed'))],
  ])('%s defers, and the next call asks again', async (_label, settle) => {
    const answer = held();
    const t = gate(() => answer.promise);
    t.install();
    settle(answer);
    await delay(0);
    expect(t.run).not.toHaveBeenCalled();
    expect(t.defer).toHaveBeenCalledTimes(1);
    t.install();
    expect(t.confirm).toHaveBeenCalledTimes(2);
  });
});

describe('createUpdater: confirmInstall', () => {
  /** A started updater with a downloaded update, whose confirm the test answers. */
  function downloaded() {
    const answers = [];
    const confirmInstall = jest.fn(() => new Promise((resolve, reject) => {
      answers.push({ resolve, reject });
    }));
    const t = started({ confirmInstall });
    offer(t, '2.0.0');
    t.updater.download();
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    return { ...t, confirmInstall, answers };
  }
  async function answer(t, value, index = 0) {
    t.answers[index].resolve(value);
    await delay(0);
  }

  test('every state has deferred false at first', () => {
    expect(UNSUPPORTED_STATE.deferred).toBe(false);
    expect(setup({ isPackaged: false }).updater.state().deferred).toBe(false);
    expect(started().updater.state().deferred).toBe(false);
  });

  test('an idle app installs before install() returns', () => {
    const confirmInstall = jest.fn(() => true);
    const t = started({ confirmInstall });
    offer(t, '2.0.0');
    t.updater.download();
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    t.updater.install();
    expect(t.autoUpdater.quitAndInstall.mock.calls).toEqual([[false, true]]);
    expect(confirmInstall).toHaveBeenCalledTimes(1);
  });

  test('a busy app returns at once, asks once for two calls, and installs on yes', async () => {
    const t = downloaded();
    expect(t.updater.install()).toMatchObject({ phase: 'downloaded', deferred: false });
    t.updater.install();
    expect(t.confirmInstall).toHaveBeenCalledTimes(1);
    expect(quits(t)).toBe(0);
    await answer(t, true);
    expect(t.autoUpdater.quitAndInstall.mock.calls).toEqual([[false, true]]);
  });

  test('nothing is asked without a downloaded update', () => {
    const confirmInstall = jest.fn(() => true);
    const t = started({ confirmInstall });
    offer(t, '2.0.0');
    t.updater.install();
    expect(confirmInstall).not.toHaveBeenCalled();
    // Positive control: with the download done, the same call asks.
    t.updater.download();
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    t.updater.install();
    expect(confirmInstall).toHaveBeenCalledTimes(1);
  });

  test('"update now" asks too, when its download ends', async () => {
    const confirmInstall = jest.fn(async () => false);
    const t = started({ confirmInstall });
    t.updater.updateNow();
    t.autoUpdater.emit('update-available', { version: '2.0.0' });
    t.autoUpdater.emit('update-downloaded', { version: '2.0.0' });
    await delay(0);
    expect(confirmInstall).toHaveBeenCalledTimes(1);
    expect(quits(t)).toBe(0);
    expect(t.updater.state()).toMatchObject({ phase: 'downloaded', deferred: true });
  });

  test.each([
    ['no', (a) => a.resolve(false)],
    ['a failed dialog', (a) => a.reject(new Error('boom'))],
  ])('%s leaves the update ready and sends deferred true', async (_label, settle) => {
    const t = downloaded();
    t.updater.install();
    t.send.mockClear();
    settle(t.answers[0]);
    await delay(0);
    expect(quits(t)).toBe(0);
    expect(t.updater.state()).toMatchObject({ phase: 'downloaded', version: '2.0.0', deferred: true });
    expect(t.send.mock.calls).toEqual([[EVENTS.UPDATE_STATE, expect.objectContaining({ deferred: true })]]);
  });

  test('the next install clears deferred and asks again', async () => {
    const t = downloaded();
    t.updater.install();
    await answer(t, false);
    t.send.mockClear();
    expect(t.updater.install().deferred).toBe(false);
    expect(t.send.mock.calls.map(([, state]) => state.deferred)).toEqual([false]);
    expect(t.confirmInstall).toHaveBeenCalledTimes(2);
    await answer(t, true, 1);
    expect(quits(t)).toBe(1);
  });

  test('a later state has deferred false again', async () => {
    const t = downloaded();
    t.updater.install();
    await answer(t, false);
    t.autoUpdater.emit('error', new Error('boom'));
    expect(t.updater.state()).toMatchObject({ phase: 'error', deferred: false });
  });

  test('a yes after the phase changed installs nothing', async () => {
    const t = downloaded();
    t.updater.install();
    t.autoUpdater.emit('error', new Error('boom'));
    await answer(t, true);
    expect(quits(t)).toBe(0);
  });

  test('a no after the phase changed does not send deferred', async () => {
    const t = downloaded();
    t.updater.install();
    t.autoUpdater.emit('error', new Error('boom'));
    await answer(t, false);
    expect(t.updater.state()).toMatchObject({ phase: 'error', deferred: false });
  });

  test.each([
    ['moved to another server', { serverUrl: 'https://other.example', token: 'u' }],
    ['signed out', null],
  ])('a yes after the app %s installs nothing and drops the token', async (_label, next) => {
    const t = downloaded();
    t.updater.install();
    t.feed.current = next;
    await answer(t, true);
    expect(quits(t)).toBe(0);
    expect(t.autoUpdater.requestHeaders).toBeNull();
    expect(t.updater.state().phase).toBe('idle');
  });
});
