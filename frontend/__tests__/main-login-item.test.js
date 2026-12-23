/**
 * "Start with the computer". The operating system is the only record: a login
 * item on Windows, a LaunchAgent file on macOS. Every macOS test uses a
 * temporary home directory.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { makeTmp, cleanupTmp, listTree } = require('./helpers/tmp');
const { createLoginItem, WIN_NAME, MAC_LABEL } = require('../src/main/login-item');

afterEach(() => cleanupTmp());

function fakeApp({ home = null, appPath = '/apps/cloud backup', packaged = false } = {}) {
  const app = {
    appPath,
    isPackaged: packaged,
    getAppPath: jest.fn(() => app.appPath),
    getPath: jest.fn((name) => {
      if (name !== 'home' || home === null) throw new Error('unexpected path ' + name);
      return home;
    }),
    setLoginItemSettings: jest.fn(),
    getLoginItemSettings: jest.fn(() => ({ openAtLogin: false, launchItems: [] })),
  };
  return app;
}

const appCalls = (app) => [app.getAppPath, app.getPath, app.setLoginItemSettings, app.getLoginItemSettings]
  .reduce((n, fn) => n + fn.mock.calls.length, 0);

test.each([['win32', true], ['darwin', true], ['linux', false], ['freebsd', false]])(
  'on %s, supported is %s and building it asks the app nothing', (platform, supported) => {
    const app = fakeApp();
    expect([WIN_NAME, MAC_LABEL]).toEqual(['Cloud Backup', 'com.cloud-backup.desktop']);
    expect(createLoginItem({ app, platform }).supported).toBe(supported);
    expect(appCalls(app)).toBe(0);
  });

test('the platform defaults to this computer', () => {
  expect(createLoginItem({ app: fakeApp() }).supported)
    .toBe(['win32', 'darwin'].includes(process.platform));
});

test('off Windows and macOS nothing is read or written', () => {
  const app = fakeApp();
  const item = createLoginItem({ app, platform: 'linux' });
  expect(item.isEnabled()).toBe(false);
  expect(() => item.set(true)).not.toThrow();
  expect(() => item.set(false)).not.toThrow();
  expect(appCalls(app)).toBe(0);
});

describe('Windows', () => {
  const EXEC = 'C:\\Program Files\\Electron App\\electron.exe';
  const APP = 'C:\\Users\\Jo Smith\\cloud backup\\frontend';
  const target = { path: `"${EXEC}"`, args: [`"${APP}"`, '--hidden'] };
  const entry = (extra) => ({ name: 'Cloud Backup', scope: 'user', enabled: true, ...extra });
  const build = (app) => createLoginItem({ app, platform: 'win32', execPath: EXEC });

  test.each([true, false])('set(%s) writes the named entry with quoted paths', (open) => {
    const app = fakeApp({ appPath: APP });
    build(app).set(open);
    expect(app.setLoginItemSettings.mock.calls)
      .toStrictEqual([[{ openAtLogin: open, name: 'Cloud Backup', ...target }]]);
  });

  test('packaged: set writes the executable with only --hidden', () => {
    const app = fakeApp({ appPath: APP, packaged: true });
    build(app).set(true);
    expect(app.setLoginItemSettings.mock.calls).toStrictEqual([[{
      openAtLogin: true, name: 'Cloud Backup', path: `"${EXEC}"`, args: ['--hidden'],
    }]]);
    expect(app.getAppPath).not.toHaveBeenCalled();
  });

  test('packaged: isEnabled asks for the same target', () => {
    const app = fakeApp({ appPath: APP, packaged: true });
    app.getLoginItemSettings.mockReturnValue({
      openAtLogin: false, launchItems: [entry({ name: 'Other' }), entry()],
    });
    expect(build(app).isEnabled()).toBe(true);
    expect(app.getLoginItemSettings.mock.calls).toStrictEqual([[{
      path: `"${EXEC}"`, args: ['--hidden'],
    }]]);
  });

  test('the program path defaults to this process', () => {
    const app = fakeApp({ appPath: APP });
    createLoginItem({ app, platform: 'win32' }).set(true);
    expect(app.setLoginItemSettings.mock.calls[0][0].path).toBe(`"${process.execPath}"`);
  });

  test('isEnabled is true for the enabled user entry of this name', () => {
    const app = fakeApp({ appPath: APP });
    app.getLoginItemSettings.mockReturnValue({
      openAtLogin: false, launchItems: [entry({ name: 'Other' }), entry()],
    });
    expect(build(app).isEnabled()).toBe(true);
    expect(app.getLoginItemSettings.mock.calls).toStrictEqual([[target]]);
  });

  test.each([
    ['another name', [entry({ name: 'Other' })]],
    ['the machine scope', [entry({ scope: 'machine' })]],
    ['an entry turned off in Task Manager', [entry({ enabled: false })]],
    ['an empty list', []],
    ['no list', undefined],
  ])('isEnabled is false for %s, whatever openAtLogin says', (_label, launchItems) => {
    const app = fakeApp({ appPath: APP });
    app.getLoginItemSettings.mockReturnValue({ openAtLogin: true, launchItems });
    expect(build(app).isEnabled()).toBe(false);
  });

  test('isEnabled is false when the read throws', () => {
    const app = fakeApp({ appPath: APP });
    app.getLoginItemSettings.mockImplementation(() => { throw new Error('registry'); });
    expect(build(app).isEnabled()).toBe(false);
  });
});

describe('macOS', () => {
  const EXEC = '/Users/jo/My Apps/a&b <c> "d" \'e\'/Electron';
  const APP = '/Users/jo/cloud backup & <more> &amp; "q" \'s\'/frontend';

  function mac({ appPath = APP, execPath = EXEC, packaged = false, fsImpl } = {}) {
    const home = makeTmp();
    const app = fakeApp({ home, appPath, packaged });
    const dir = path.join(home, 'Library', 'LaunchAgents');
    const file = path.join(dir, 'com.cloud-backup.desktop.plist');
    const make = (extra = {}) => createLoginItem({
      app, platform: 'darwin', execPath, ...(fsImpl ? { fs: fsImpl } : {}), ...extra,
    });
    return { home, app, dir, file, make, item: make() };
  }

  /** The top dict of a plist as {key: value element}. A bad XML file fails here. */
  function plistDict(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    expect(doc.getElementsByTagName('parsererror')).toHaveLength(0);
    expect(doc.documentElement.tagName).toBe('plist');
    expect(doc.documentElement.getAttribute('version')).toBe('1.0');
    const [dict] = doc.documentElement.children;
    expect(dict.tagName).toBe('dict');
    const out = {};
    const nodes = [...dict.children];
    for (let i = 0; i < nodes.length; i += 2) {
      expect(nodes[i].tagName).toBe('key');
      out[nodes[i].textContent] = nodes[i + 1];
    }
    return out;
  }

  test('set(true) writes the LaunchAgent with the exact paths as values', () => {
    const { item, file } = mac();
    item.set(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(text).toContain('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"');
    expect(text).not.toContain('<c>');
    expect(text).not.toContain('<more>');

    const dict = plistDict(text);
    expect(Object.keys(dict).sort()).toEqual([
      'Label', 'LimitLoadToSessionType', 'ProcessType', 'ProgramArguments', 'RunAtLoad',
    ]);
    expect(dict.Label.textContent).toBe('com.cloud-backup.desktop');
    expect(dict.ProgramArguments.tagName).toBe('array');
    expect([...dict.ProgramArguments.children].map((el) => [el.tagName, el.textContent]))
      .toEqual([['string', EXEC], ['string', APP], ['string', '--hidden']]);
    expect(dict.RunAtLoad.tagName).toBe('true');
    expect(dict.LimitLoadToSessionType.textContent).toBe('Aqua');
    expect(dict.ProcessType.textContent).toBe('Interactive');
    // eslint-disable-next-line no-bitwise
    expect(fs.statSync(file).mode & 0o733).toBe(0o600);
  });

  test('packaged: the plist holds only the executable and --hidden, and isEnabled follows it', () => {
    const { item, file } = mac({ packaged: true });
    expect(item.isEnabled()).toBe(false);
    item.set(true);
    const args = [...plistDict(fs.readFileSync(file, 'utf8')).ProgramArguments.children]
      .map((el) => el.textContent);
    expect(args).toEqual([EXEC, '--hidden']);
    expect(item.isEnabled()).toBe(true);

    item.set(false);
    expect(item.isEnabled()).toBe(false);
  });

  test('packaged: an unpackaged plist is off, as the list is compared exactly', () => {
    const { item, app, file } = mac();
    item.set(true);
    expect([...plistDict(fs.readFileSync(file, 'utf8')).ProgramArguments.children]
      .map((el) => el.textContent)).toEqual([EXEC, APP, '--hidden']);

    app.isPackaged = true;
    expect(item.isEnabled()).toBe(false);
  });

  test('on, then off: only the one file comes and goes', () => {
    const { item, home, file, app } = mac();
    expect(item.isEnabled()).toBe(false);
    item.set(true);
    expect(item.isEnabled()).toBe(true);
    expect(listTree(home)).toEqual([
      'Library', 'Library/LaunchAgents', 'Library/LaunchAgents/com.cloud-backup.desktop.plist',
    ]);
    item.set(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(item.isEnabled()).toBe(false);
    expect(() => item.set(false)).not.toThrow();
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    expect(app.getLoginItemSettings).not.toHaveBeenCalled();
  });

  test('a file deleted by hand reads as off', () => {
    const { item, file } = mac();
    item.set(true);
    fs.rmSync(file);
    expect(item.isEnabled()).toBe(false);
  });

  test('a file that cannot be read reads as off', () => {
    const { item, file } = mac();
    fs.mkdirSync(file, { recursive: true });
    expect(item.isEnabled()).toBe(false);
  });

  test('a moved app folder reads as off, and set(true) rewrites the file', () => {
    const { item, app, file } = mac();
    item.set(true);
    app.appPath = '/Users/jo/moved/frontend';
    expect(item.isEnabled()).toBe(false);
    item.set(true);
    expect(item.isEnabled()).toBe(true);
    expect([...plistDict(fs.readFileSync(file, 'utf8')).ProgramArguments.children][1].textContent)
      .toBe('/Users/jo/moved/frontend');
  });

  test('another program path reads as off', () => {
    const { item, make } = mac();
    item.set(true);
    expect(make({ execPath: '/other/Electron' }).isEnabled()).toBe(false);
  });

  test('reading never repairs a stale file', () => {
    const { item, app, file } = mac();
    item.set(true);
    const before = fs.readFileSync(file, 'utf8');
    app.appPath = '/Users/jo/second copy/frontend';
    item.isEnabled();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test.each([
    ['a newline in the app path', { appPath: '/a\nb' }],
    ['a tab in the app path', { appPath: '/a\tb' }],
    ['a NUL in the program path', { execPath: '/a\u0000b' }],
    ['a unit separator in the program path', { execPath: '/a\u001fb' }],
  ])('%s throws and writes nothing', (_label, paths) => {
    const { item, file, dir } = mac(paths);
    expect(() => item.set(true)).toThrow();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
  });

  test('the file is renamed into place, and a failed rename leaves no temp file', () => {
    const renames = [];
    let fail = false;
    const fsImpl = {
      ...fs,
      renameSync: (from, to) => {
        renames.push([from, to]);
        if (fail) throw new Error('rename failed');
        fs.renameSync(from, to);
      },
    };
    const { item, app, file, dir } = mac({ fsImpl });
    item.set(true);
    expect(renames).toEqual([[file + '.tmp', file]]);
    const before = fs.readFileSync(file, 'utf8');

    fail = true;
    app.appPath = '/Users/jo/moved/frontend';
    expect(() => item.set(true)).toThrow('rename failed');
    expect(fs.readdirSync(dir)).toEqual(['com.cloud-backup.desktop.plist']);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});
