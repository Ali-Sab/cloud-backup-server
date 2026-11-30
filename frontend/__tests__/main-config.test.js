/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeServerUrl, loadConfig, saveConfig, DEFAULT_CONFIG } = require('../src/main/config');
const { makeTmp, cleanupTmp, onWindows } = require('./helpers/tmp');

afterEach(cleanupTmp);

const DEFAULTS = { serverUrl: null, folders: {}, autoBackup: true, startAtLogin: false };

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
  test.each([
    ['a missing file', undefined],
    ['a corrupt file', '{"serverUrl":'],
    ['an array', '[1]'],
    ['null', 'null'],
    ['a string', '"x"'],
  ])('C3: %s gives the defaults', (_label, content) => {
    expect(loadConfig(configFile(content))).toEqual(DEFAULTS);
  });

  test('C3: an unreadable file gives the defaults', () => {
    expect(loadConfig(makeTmp())).toEqual(DEFAULTS);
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

  test('C4: a bad URL and non-boolean flags are replaced', () => {
    const cfg = loadConfig(configFile({ serverUrl: 'http://remote.example', folders: 5, autoBackup: 'no', startAtLogin: 1 }));
    expect(cfg).toEqual(DEFAULTS);
  });

  test('C4: a good URL is normalized and boolean flags are kept', () => {
    const cfg = loadConfig(configFile({ serverUrl: 'https://h/', autoBackup: false, startAtLogin: true }));
    expect(cfg).toEqual({ serverUrl: 'https://h', folders: {}, autoBackup: false, startAtLogin: true });
  });
});

describe('saveConfig', () => {
  const sample = () => ({
    serverUrl: 'https://h',
    folders: { 7: { localPath: path.resolve('/data/docs') } },
    autoBackup: false,
    startAtLogin: true,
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
