/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  normalizeServerUrl, loadConfig, saveConfig, defaults, DEFAULT_CONFIG, MAX_SKIPPED_PER_FOLDER,
} = require('../src/main/config');
const { makeTmp, cleanupTmp, onWindows } = require('./helpers/tmp');

afterEach(cleanupTmp);

const DEFAULTS = { serverUrl: null, account: null, folders: {}, autoBackup: true, autoBackupMigrated: false, startAtLogin: false, notifications: true, updatePrompt: { skip: null, later: null }, closeAction: 'tray' };
const ACCOUNT = { id: 'a'.repeat(32), name: 'user-1' };

function configFile(value) {
  const file = path.join(makeTmp(), 'config.json');
  if (value !== undefined) fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

describe('normalizeServerUrl', () => {
  test.each([
    ['https://h/', 'https://h'],
    ['https://h', 'https://h'],
    ['  https://h:8443/ \n', 'https://h:8443'],
    ['http://localhost:8085', 'http://localhost:8085'],
    ['http://127.0.0.1:8085', 'http://127.0.0.1:8085'],
  ])('C1: %j gives the origin %j', (input, origin) => {
    expect(normalizeServerUrl(input)).toBe(origin);
  });

  test.each([
    'http://h', 'https://h/backup', 'https://u:p@h', 'https://u@h', 'https://h?', 'https://h?a=1', 'https://h#x',
    'https://h#', 'ftp://h', '', 'h', 'http://localhost.example.com', 'http://127.0.0.2', 'http://[::1]',
    'file:///etc/passwd',
  ])('C2: %j throws invalid_server_url', (input) => {
    expect(() => normalizeServerUrl(input)).toThrow('invalid_server_url');
  });

  test.each([undefined, null, 5, {}])('C2: the non-string %j throws invalid_server_url', (input) => {
    expect(() => normalizeServerUrl(input)).toThrow('invalid_server_url');
  });
});

describe('loadConfig', () => {
  const unreadable = { name: 'Error', code: 'config_unreadable', message: 'config_unreadable' };

  /** The thrown value, or undefined when loadConfig returns. */
  function loadError(file) {
    try {
      loadConfig(file);
    } catch (err) {
      return err;
    }
    return undefined;
  }

  test('C3: a missing file gives the defaults', () => {
    expect(loadConfig(configFile(undefined))).toEqual(DEFAULTS);
  });

  test.each([
    ['a corrupt file', '{"serverUrl":"https://secret.example",'],
    ['an empty file', ''],
    ['an array', '[1]'],
    ['null', 'null'],
    ['a string', '"x"'],
  ])('C3: %s throws config_unreadable, with no other message, and keeps the file', (_label, content) => {
    const file = configFile(content);
    const err = loadError(file);
    expect(err).toBeDefined();
    expect({ name: err.name, code: err.code, message: err.message }).toEqual(unreadable);
    expect(err.cause).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
  });

  test('C3: an unreadable file throws config_unreadable', () => {
    const err = loadError(makeTmp());
    expect(err).toBeDefined();
    expect({ name: err.name, code: err.code, message: err.message }).toEqual(unreadable);
  });

  test('C3: the result is mutable and does not change DEFAULT_CONFIG', () => {
    const file = configFile();
    const cfg = loadConfig(file);
    cfg.folders['1'] = { localPath: '/x' };
    cfg.autoBackup = false;
    cfg.serverUrl = 'https://h';
    expect(cfg.folders['1']).toEqual({ localPath: '/x' });
    expect(Object.keys(DEFAULT_CONFIG.folders)).toEqual([]);
    expect(DEFAULT_CONFIG.autoBackup).toBe(true);
    expect(DEFAULT_CONFIG.serverUrl).toBeNull();
    expect(DEFAULT_CONFIG.account).toBeNull();
    expect(loadConfig(file)).toEqual(DEFAULTS);
  });

  test('C4: bad folder keys and bad folder values are dropped', () => {
    const good = path.resolve('/data/docs');
    const file = configFile(`{"folders":{
      "1":{"localPath":${JSON.stringify(good)},"extra":1},
      "1700000000001":{"localPath":${JSON.stringify(good)}},
      "0":{"localPath":"/a"}, "01":{"localPath":"/a"}, "-1":{"localPath":"/a"}, "1.5":{"localPath":"/a"},
      "x":{"localPath":"/a"}, "9007199254740993":{"localPath":"/a"}, "__proto__":{"localPath":"/a"},
      "2":{"localPath":"relative/dir"}, "3":{"localPath":""}, "4":{"localPath":5}, "5":{}, "6":null, "8":"/a"
    }}`);
    const cfg = loadConfig(file);
    expect(Object.keys(cfg.folders).sort()).toEqual(['1', '1700000000001']);
    expect(cfg.folders['1']).toEqual({ localPath: good });
  });

  test('C4: a valid skipped list round-trips through save and load', () => {
    const good = path.resolve('/data/docs');
    const skipped = ['a.txt', 'd/b c.txt'];
    const file = configFile({ folders: { 1: { localPath: good, skipped } } });
    expect(loadConfig(file).folders['1']).toEqual({ localPath: good, skipped });
    saveConfig(file, loadConfig(file));
    expect(loadConfig(file).folders['1']).toEqual({ localPath: good, skipped });
  });

  test('C4: exactly MAX_SKIPPED_PER_FOLDER paths are kept', () => {
    const good = path.resolve('/data/docs');
    const skipped = Array.from({ length: MAX_SKIPPED_PER_FOLDER }, (_, i) => `f${i}.txt`);
    const cfg = loadConfig(configFile({ folders: { 1: { localPath: good, skipped } } }));
    expect(cfg.folders['1']).toEqual({ localPath: good, skipped });
  });

  test.each([
    ['a string', 'a.txt'],
    ['a number', 5],
    ['an object', { a: 'b.txt' }],
    ['a non-string item', ['a.txt', 5]],
    ['an invalid path', ['ok.txt', '../x']],
    ['a control character', ['a\u0001b.txt']],
    ['too many paths', Array.from({ length: MAX_SKIPPED_PER_FOLDER + 1 }, (_, i) => `f${i}.txt`)],
  ])('C4: skipped as %s drops the key and keeps the link', (_label, skipped) => {
    const good = path.resolve('/data/docs');
    const cfg = loadConfig(configFile({ folders: { 1: { localPath: good, skipped } } }));
    expect(cfg.folders['1']).toEqual({ localPath: good });
    expect(Object.keys(cfg.folders)).toEqual(['1']);
  });

  test('C4: a bad URL and non-boolean flags are replaced', () => {
    const cfg = loadConfig(configFile({ serverUrl: 'http://remote.example', folders: 5, autoBackup: 'no', startAtLogin: 1 }));
    expect(cfg).toEqual(DEFAULTS);
  });

  test('C4: a good URL is normalized and boolean flags are kept', () => {
    const cfg = loadConfig(configFile({ serverUrl: 'https://h/', autoBackup: false, startAtLogin: true }));
    expect(cfg).toEqual({ serverUrl: 'https://h', account: null, folders: {}, autoBackup: false, autoBackupMigrated: false, startAtLogin: true, notifications: true, updatePrompt: { skip: null, later: null }, closeAction: 'tray' });
  });

  test('C4: autoBackupMigrated loads as a boolean, defaults false, and ignores other types', () => {
    expect(loadConfig(configFile({}))).toMatchObject({ autoBackupMigrated: false });
    expect(loadConfig(configFile({ autoBackupMigrated: true }))).toMatchObject({ autoBackupMigrated: true });
    for (const value of ['true', 1, null, {}]) {
      expect(loadConfig(configFile({ autoBackupMigrated: value })))
        .toMatchObject({ autoBackupMigrated: false });
    }
  });

  test('C4: notifications loads as a boolean, defaults true, and ignores other types', () => {
    expect(DEFAULT_CONFIG.notifications).toBe(true);
    expect(loadConfig(configFile({}))).toMatchObject({ notifications: true });
    expect(loadConfig(configFile({ notifications: false }))).toMatchObject({ notifications: false });
    for (const value of ['false', 0, null, {}]) {
      expect(loadConfig(configFile({ notifications: value }))).toMatchObject({ notifications: true });
    }
  });

  test('C4: an account is kept as a new object with only its id and name', () => {
    const cfg = loadConfig(configFile({ account: { ...ACCOUNT, token: 'x' } }));
    expect(cfg.account).toStrictEqual(ACCOUNT);
  });

  test.each([
    ['a short ID', { id: 'a'.repeat(31), name: 'user-1' }],
    ['a long ID', { id: 'a'.repeat(33), name: 'user-1' }],
    ['an uppercase ID', { id: 'A'.repeat(32), name: 'user-1' }],
    ['a non-hex ID', { id: 'g'.repeat(32), name: 'user-1' }],
    ['a numeric ID', { id: 5, name: 'user-1' }],
    ['an ID inside an array', { id: ['a'.repeat(32)], name: 'user-1' }],
    ['no ID', { name: 'user-1' }],
    ['an empty name', { id: 'a'.repeat(32), name: '' }],
    ['a numeric name', { id: 'a'.repeat(32), name: 5 }],
    ['no name', { id: 'a'.repeat(32) }],
    ['a string', 'user-1'],
    ['a number', 5],
    ['an array', [ACCOUNT]],
  ])('C4: an account with %s loads as null', (_label, account) => {
    const cfg = loadConfig(configFile({ serverUrl: 'https://h', account }));
    expect(cfg.account).toBeNull();
    expect(cfg.serverUrl).toBe('https://h');
  });
});

describe('defaults', () => {
  test('is exported and returns the config defaults', () => {
    expect(typeof defaults).toBe('function');
    expect(defaults()).toEqual(DEFAULTS);
  });

  test('returns a fresh, mutable object on each call', () => {
    const first = defaults();
    const second = defaults();
    expect(first).not.toBe(second);
    first.autoBackup = false;
    first.serverUrl = 'https://h';
    expect(second.autoBackup).toBe(true);
    expect(second.serverUrl).toBeNull();
  });

  test('each call has its own folders object', () => {
    const first = defaults();
    const second = defaults();
    expect(first.folders).not.toBe(second.folders);
    first.folders['7'] = { localPath: '/x' };
    expect(second.folders).toEqual({});
  });

  test('the folders object has a null prototype', () => {
    expect(Object.getPrototypeOf(defaults().folders)).toBeNull();
  });
});

describe('updatePrompt', () => {
  const load = (updatePrompt) => loadConfig(configFile({ updatePrompt })).updatePrompt;
  const NONE = { skip: null, later: null };

  test('a good skip and later are kept, each on its own', () => {
    expect(load({ skip: '2.0.0-beta.1+b5', later: null })).toEqual({ skip: '2.0.0-beta.1+b5', later: null });
    expect(load({ later: { version: 'a'.repeat(64), at: 0 } }))
      .toEqual({ skip: null, later: { version: 'a'.repeat(64), at: 0 } });
    // A bad value does not drop the good one beside it.
    expect(load({ skip: '1.0.0', later: 'soon' })).toEqual({ skip: '1.0.0', later: null });
    expect(load({ skip: 7, later: { version: '1.0.0', at: 5 } }))
      .toEqual({ skip: null, later: { version: '1.0.0', at: 5 } });
  });

  test.each(['<b>1</b>', '', ' 1.0.0', '1.0.0 ', '-1', '/a/b', 'a'.repeat(65), 5, true, ['1.0.0'], {}])(
    'a skip of %j is dropped', (skip) => {
      expect(load({ skip, later: null })).toEqual(NONE);
    },
  );

  test.each([
    'x', 5, [], {}, { version: '1.0.0' }, { at: 5 }, { version: '<b>', at: 5 },
    { version: 'a'.repeat(65), at: 5 }, { version: 2, at: 5 }, { version: '1.0.0', at: -1 },
    { version: '1.0.0', at: '5' }, { version: '1.0.0', at: null },
  ])('a later of %j is dropped', (later) => {
    expect(load({ skip: null, later })).toEqual(NONE);
  });

  test('a later with an infinite time is dropped', () => {
    const file = configFile('{"updatePrompt":{"later":{"version":"1.0.0","at":1e999}}}');
    expect(loadConfig(file).updatePrompt).toEqual(NONE);
  });

  test.each([null, 'x', 5, []])('an updatePrompt of %j gives the defaults', (value) => {
    expect(load(value)).toEqual(NONE);
  });

  test('each call of defaults has its own updatePrompt, and the constant is frozen', () => {
    const first = defaults();
    first.updatePrompt.skip = '9.0.0';
    expect(defaults().updatePrompt).toEqual(NONE);
    expect(DEFAULT_CONFIG.updatePrompt).toEqual(NONE);
    expect(Object.isFrozen(DEFAULT_CONFIG.updatePrompt)).toBe(true);
  });
});

describe('saveConfig', () => {
  const sample = () => ({
    serverUrl: 'https://h',
    account: { id: 'a'.repeat(32), name: 'user-1' },
    folders: { 7: { localPath: path.resolve('/data/docs') } },
    autoBackup: false,
    autoBackupMigrated: true,
    startAtLogin: true,
    notifications: false,
    updatePrompt: { skip: '2.0.0', later: { version: '2.0.1', at: 1700000000000 } },
    closeAction: 'tray',
  });

  test('C5: save then load round-trips, with no temporary file left', () => {
    const dir = path.join(makeTmp(), 'new', 'dir');
    const file = path.join(dir, 'config.json');
    saveConfig(file, sample());
    saveConfig(file, sample());
    expect(loadConfig(file)).toEqual(sample());
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  (onWindows ? test.skip : test)('C5: the file mode is 0600, also over a wider file', () => {
    const file = configFile('{}');
    fs.chmodSync(file, 0o644);
    saveConfig(file, sample());
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('C5: a failed write throws and removes the temporary file', () => {
    const dir = makeTmp();
    const file = path.join(dir, 'config.json');
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'keep'), 'x');
    let error;
    try { saveConfig(file, sample()); } catch (e) { error = e; }
    expect(error && error.code).toMatch(/^(EISDIR|ENOTEMPTY|EEXIST|ENOTDIR|EPERM)$/);
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });
});

describe('closeAction', () => {
  const load = (closeAction) => {
    const file = path.join(makeTmp(), 'config.json');
    fs.writeFileSync(file, JSON.stringify({ closeAction }));
    return loadConfig(file).closeAction;
  };

  test('defaults to tray', () => {
    expect(DEFAULT_CONFIG.closeAction).toBe('tray');
    expect(loadConfig(path.join(makeTmp(), 'none.json')).closeAction).toBe('tray');
  });

  test.each(['tray', 'quit'])('loads %s', (value) => {
    expect(load(value)).toBe(value);
  });

  test.each([['QUIT'], ['close'], [''], [true], [null], [1], [['quit']], [undefined]])(
    'a saved value %j gives tray', (value) => {
      expect(load(value)).toBe('tray');
    },
  );
});
