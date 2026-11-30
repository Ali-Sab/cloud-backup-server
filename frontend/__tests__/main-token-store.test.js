/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { createTokenStore } = require('../src/main/token-store');
const { makeTmp, cleanupTmp, onWindows } = require('./helpers/tmp');

afterEach(cleanupTmp);

const TOKEN = 'tok-0123456789-abcdef';

// The fake cipher reverses the bytes.
function fakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: jest.fn(() => available),
    encryptString: jest.fn((s) => Buffer.from(s, 'utf8').reverse()),
    decryptString: jest.fn((b) => Buffer.from(b).reverse().toString('utf8')),
  };
}

function setup(available = true) {
  const dir = makeTmp();
  const filePath = path.join(dir, 'token');
  const safeStorage = fakeSafeStorage(available);
  const open = () => createTokenStore({ safeStorage, filePath });
  return { dir, filePath, safeStorage, open, store: open() };
}

describe('with encryption available', () => {
  test('K1: the file holds only the encrypted token', () => {
    const { store, filePath } = setup();
    expect(store.persistent).toBe(true);
    store.set(TOKEN);
    const onDisk = fs.readFileSync(filePath, 'utf8');
    expect(onDisk).not.toContain(TOKEN);
    expect(onDisk).not.toContain(Buffer.from(TOKEN).toString('base64'));
    expect(onDisk.trim()).toBe(Buffer.from(TOKEN).reverse().toString('base64'));
  });

  test('K1: get returns the token, also from a new store, and no temporary file is left', () => {
    const { store, open, dir } = setup();
    store.set(TOKEN);
    expect(store.get()).toBe(TOKEN);
    expect(open().get()).toBe(TOKEN);
    expect(fs.readdirSync(dir)).toEqual(['token']);
  });

  (onWindows ? test.skip : test)('K1: the file mode is 0600', () => {
    const { store, filePath } = setup();
    store.set(TOKEN);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
  });

  test('K1: availability is read once, when the store is made', () => {
    const { store, safeStorage } = setup();
    store.set(TOKEN);
    store.get();
    store.clear();
    expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledTimes(1);
  });

  test('K3: clear removes the file and the memory copy, and works twice', () => {
    const { store, filePath, open } = setup();
    store.set(TOKEN);
    store.clear();
    expect(fs.existsSync(filePath)).toBe(false);
    expect(store.get()).toBeNull();
    expect(open().get()).toBeNull();
    expect(() => store.clear()).not.toThrow();
  });

  test('K3: clear reports an error other than a missing file', () => {
    const { store, filePath } = setup();
    fs.mkdirSync(filePath);
    let error;
    try { store.clear(); } catch (e) { error = e; }
    expect(error && error.code).toMatch(/^(EISDIR|EPERM|ERR_FS_EISDIR)$/);
  });

  test('K4: a decrypt that throws gives null', () => {
    const { store, open, safeStorage } = setup();
    store.set(TOKEN);
    safeStorage.decryptString.mockImplementation(() => { throw new Error('cannot decrypt'); });
    expect(open().get()).toBeNull();
  });

  test.each(['', null, undefined, 5, {}])('K5: set(%j) throws a TypeError and writes nothing', (value) => {
    const { store, filePath } = setup();
    expect(() => store.set(value)).toThrow(TypeError);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  test('K5: an encrypt that throws leaves no file', () => {
    const { store, safeStorage, dir } = setup();
    safeStorage.encryptString.mockImplementation(() => { throw new Error('cannot encrypt'); });
    expect(() => store.set(TOKEN)).toThrow('cannot encrypt');
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(store.get()).toBeNull();
  });

  test('K6: after set, repeated get calls do not decrypt', () => {
    const { store, safeStorage } = setup();
    store.set(TOKEN);
    expect([store.get(), store.get(), store.get()]).toEqual([TOKEN, TOKEN, TOKEN]);
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
  });

  test('K6: a new store decrypts once for repeated calls', () => {
    const { store, open, safeStorage, filePath } = setup();
    store.set(TOKEN);
    const second = open();
    expect(second.get()).toBe(TOKEN);
    fs.rmSync(filePath);
    expect(second.get()).toBe(TOKEN);
    expect(safeStorage.decryptString).toHaveBeenCalledTimes(1);
  });

  test('K6: a failed decrypt is not cached', () => {
    const { store, open, safeStorage } = setup();
    store.set(TOKEN);
    safeStorage.decryptString.mockImplementationOnce(() => { throw new Error('locked'); });
    const second = open();
    expect(second.get()).toBeNull();
    expect(second.get()).toBe(TOKEN);
  });

  test('K6: a missing token is not cached', () => {
    const { store, open } = setup();
    const second = open();
    expect(second.get()).toBeNull();
    store.set(TOKEN);
    expect(second.get()).toBe(TOKEN);
  });

  test('K6: a failed second set keeps the first token in memory and on disk', () => {
    const { store, open, safeStorage, filePath } = setup();
    store.set(TOKEN);
    const before = fs.readFileSync(filePath, 'utf8');
    safeStorage.encryptString.mockImplementationOnce(() => { throw new Error('cannot encrypt'); });
    expect(() => store.set('second-token')).toThrow('cannot encrypt');
    expect(store.get()).toBe(TOKEN);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(before);
    expect(open().get()).toBe(TOKEN);
  });

  test('K6: a set whose file write fails does not keep the token', () => {
    const { store, filePath, dir } = setup();
    fs.mkdirSync(filePath);
    fs.writeFileSync(path.join(filePath, 'keep'), 'x');
    let error;
    try { store.set(TOKEN); } catch (e) { error = e; }
    expect(error && error.code).toMatch(/^(EISDIR|ENOTEMPTY|EEXIST|ENOTDIR|EPERM)$/);
    expect(store.get()).toBeNull();
    expect(fs.readdirSync(dir)).toEqual(['token']);
  });

  test('K6: after clear, get is null', () => {
    const { store } = setup();
    store.set(TOKEN);
    store.get();
    store.clear();
    expect(store.get()).toBeNull();
  });
});

describe('with encryption unavailable', () => {
  test('K2: the token stays in memory and no file is created', () => {
    const { store, dir, safeStorage } = setup(false);
    expect(store.persistent).toBe(false);
    store.set(TOKEN);
    expect(store.get()).toBe(TOKEN);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
  });

  test('K2: an existing file is not read', () => {
    const { filePath, open, safeStorage } = setup(false);
    fs.writeFileSync(filePath, Buffer.from(TOKEN).reverse().toString('base64'));
    expect(open().get()).toBeNull();
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
  });

  test('K3: clear drops the memory token and works twice', () => {
    const { store } = setup(false);
    store.set(TOKEN);
    store.clear();
    store.clear();
    expect(store.get()).toBeNull();
  });
});
