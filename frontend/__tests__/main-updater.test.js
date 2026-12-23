/** @jest-environment node */

'use strict';

const { EventEmitter } = require('events');
const {
  createUpdater, safeVersion, safePercent, PHASES, RELEASES_URL,
} = require('../src/main/updater');
const { EVENTS } = require('../src/main/ipc');
const { delay } = require('./helpers/tmp');

// The release page the app opens. A constant: no renderer value can change it.
const RELEASE_URL = 'https://github.com/Ali-Sab/cloud-backup-server/releases/latest';

// The events electron-updater emits, and the updater listens for.
const CHECK_EVENTS = [
  'checking-for-update', 'update-available', 'update-not-available',
  'download-progress', 'update-downloaded', 'error',
];

const ERROR_CODES = ['network', 'signature', 'checksum', 'update_failed'];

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
  log = fakeLog(), releasesUrl, app,
} = {}) {
  const appFake = app || { isPackaged, getVersion: () => '1.0.0' };
  const updater = createUpdater({
    autoUpdater, app: appFake, platform, allowMacInstall, send, openExternal, log,
    ...(releasesUrl === undefined ? {} : { releasesUrl }),
  });
  return { autoUpdater, updater, send, openExternal, log, app: appFake };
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

  test('U3: start turns off automatic download and install-on-quit', () => {
    const { autoUpdater, updater } = setup();

    expect(updater.start()).toBe(true);
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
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

    autoUpdater.emit('update-available', { version: '2.0.0' });
    await updater.download();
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
      .toEqual(['canInstall', 'currentVersion', 'errorCode', 'percent', 'phase', 'version']);
    expect(Object.isFrozen(a)).toBe(true);
    expect(() => { a.phase = 'error'; }).toThrow(TypeError);
    expect(updater.state().phase).toBe('downloading');
  });

  test('U14: the release page is the fixed URL', async () => {
    const { updater, openExternal } = setup();
    expect(RELEASES_URL).toBe(RELEASE_URL);
    await updater.openReleasePage();
    expect(openExternal.mock.calls).toEqual([[RELEASE_URL]]);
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
