/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { emptyIndex, loadIndex, saveIndex } = require('../src/main/index-cache');
const { makeTmp, cleanupTmp, onWindows } = require('./helpers/tmp');

afterEach(cleanupTmp);

const SHA = 'a'.repeat(64);
const entry = (extra = {}) => ({ size: 3, mtimeMs: 1600000000000, ino: '12345', sha256: SHA, ...extra });

function indexFile(value) {
  const file = path.join(makeTmp(), '7.json');
  if (value !== undefined) fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

const raw = (entries, pendingRestore = {}) => ({
  version: 1, serverUrl: 'https://h', root: '/data', entries, pendingRestore,
});

function expectEmpty(index) {
  expect(index.version).toBe(1);
  expect(index.serverUrl).toBeNull();
  expect(index.root).toBeNull();
  expect(Object.keys(index.entries)).toEqual([]);
  expect(Object.keys(index.pendingRestore)).toEqual([]);
}

test('I1: emptyIndex gives new maps that have no inherited names', () => {
  const a = emptyIndex();
  expectEmpty(a);
  expect('constructor' in a.entries).toBe(false);
  expect('constructor' in a.pendingRestore).toBe(false);
  a.entries.x = entry();
  expectEmpty(emptyIndex());
});

test.each([
  ['a missing file', undefined],
  ['a corrupt file', '{"version":1,'],
  ['a version 2 file', { ...raw({ a: entry() }), version: 2 }],
  ['an array', '[]'],
  ['null', 'null'],
  ['a string', '"x"'],
  ['entries of the wrong type', raw(5)],
  ['pending items of the wrong type', raw({}, 'x')],
])('I1: %s gives an empty index', (_label, content) => {
  expectEmpty(loadIndex(indexFile(content)));
});

test('I2: entries and pending items round-trip, also for object property names', () => {
  const file = path.join(makeTmp(), 'sub', '7.json');
  const index = emptyIndex();
  index.serverUrl = 'https://h';
  index.root = '/data';
  for (const name of ['__proto__', 'constructor', 'd/a.txt']) {
    index.entries[name] = entry({ size: name.length });
    index.pendingRestore[name] = { versionId: 1700000000001, sha256: SHA };
  }
  saveIndex(file, index);
  const loaded = loadIndex(file);
  expect(loaded.serverUrl).toBe('https://h');
  expect(loaded.root).toBe('/data');
  expect(Object.keys(loaded.entries).sort()).toEqual(['__proto__', 'constructor', 'd/a.txt']);
  expect(Object.keys(loaded.pendingRestore).sort()).toEqual(['__proto__', 'constructor', 'd/a.txt']);
  for (const name of ['__proto__', 'constructor']) {
    expect(Object.hasOwn(loaded.entries, name)).toBe(true);
    expect(loaded.entries[name]).toEqual(entry({ size: name.length }));
    expect(loaded.pendingRestore[name]).toEqual({ versionId: 1700000000001, sha256: SHA });
  }
  expect('toString' in loaded.entries).toBe(false);
  expect(fs.readdirSync(path.dirname(file))).toEqual(['7.json']);
});

(onWindows ? test.skip : test)('I2: the saved file mode is 0600', () => {
  const file = path.join(makeTmp(), '7.json');
  saveIndex(file, emptyIndex());
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

test('I3: invalid entries are dropped and valid ones stay', () => {
  const noSha = entry();
  delete noSha.sha256;
  const loaded = loadIndex(indexFile(raw({
    good: entry(),
    noSha,
    shortSha: entry({ sha256: 'a'.repeat(63) }),
    upperSha: entry({ sha256: 'A'.repeat(64) }),
    nonHexSha: entry({ sha256: 'g'.repeat(64) }),
    textSize: entry({ size: '3' }),
    fractionSize: entry({ size: 1.5 }),
    hugeSize: entry({ size: 2 ** 53 }),
    nullMtime: entry({ mtimeMs: null }),
    fractionMtime: entry({ mtimeMs: 1.5 }),
    nothing: null,
    number: 5,
  })));
  expect(Object.keys(loaded.entries)).toEqual(['good']);
});

test('I3: invalid pending items are dropped and valid ones stay', () => {
  const loaded = loadIndex(indexFile(raw({}, {
    good: { versionId: 5, sha256: SHA },
    zero: { versionId: 0, sha256: SHA },
    negative: { versionId: -1, sha256: SHA },
    fraction: { versionId: 1.5, sha256: SHA },
    text: { versionId: '5', sha256: SHA },
    huge: { versionId: 2 ** 53, sha256: SHA },
    badSha: { versionId: 5, sha256: 'x' },
    noSha: { versionId: 5 },
    nothing: null,
  })));
  expect(Object.keys(loaded.pendingRestore)).toEqual(['good']);
});

test('I4: ino round-trips as an exact string', () => {
  const file = path.join(makeTmp(), '7.json');
  const index = emptyIndex();
  index.entries.a = entry({ ino: (2n ** 60n + 1n).toString() });
  index.entries.b = entry({ ino: null });
  saveIndex(file, index);
  const loaded = loadIndex(file);
  expect(loaded.entries.a.ino).toBe('1152921504606846977');
  expect(loaded.entries.b.ino).toBeNull();
});

test('I4: a missing, numeric, zero or non-digit ino loads as null and keeps the entry', () => {
  const missing = entry();
  delete missing.ino;
  const loaded = loadIndex(indexFile(raw({
    missing,
    numeric: entry({ ino: 12345 }),
    zero: entry({ ino: '0' }),
    leadingZero: entry({ ino: '012' }),
    letters: entry({ ino: '12a' }),
    negative: entry({ ino: '-1' }),
    empty: entry({ ino: '' }),
  })));
  expect(Object.keys(loaded.entries)).toHaveLength(7);
  for (const key of Object.keys(loaded.entries)) {
    expect(loaded.entries[key].ino).toBeNull();
    expect(loaded.entries[key].sha256).toBe(SHA);
  }
});
