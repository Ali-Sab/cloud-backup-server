/** @jest-environment node */

'use strict';

const common = require('../src/main/engine-common');
const engine = require('../src/main/engine');
const { EngineError } = require('../src/main/errors');
const { reply, authDown, busy, bodyTimeout, unauthorized, inBinFolder, notFound } = require('./helpers/fake-server');
const { sha256, fsWith, fsError } = require('./helpers/tmp');

const SHA = sha256('x');
const version = (extra = {}) => ({ id: 3, version: 1, size: 0, sha256: SHA, ...extra });

describe('indexEntry', () => {
  test('A11: keeps exactly size, mtimeMs, ino and the given sha', () => {
    const stat = {
      size: 4, mtimeMs: 1600000000000, ino: '12', mode: 0o100644, kind: 'file', path: 'a', sha256: 'old',
    };
    expect(common.indexEntry(stat, SHA))
      .toStrictEqual({ size: 4, mtimeMs: 1600000000000, ino: '12', sha256: SHA });
  });
});

describe('response kinds', () => {
  test.each([
    ['401', unauthorized(), true],
    ['410', inBinFolder(), true],
    ['an auth 503', authDown(), true],
    ['404', notFound(), false],
    ['408', bodyTimeout(), false],
    ['a busy 503', busy(), false],
    ['a 503 with no body', reply(503, null), false],
    ['500', reply(500, { error: 'server_error' }), false],
    ['200', reply(200, {}), false],
  ])('A11: isSessionFailure for %s', (_label, res, expected) => {
    expect(common.isSessionFailure(res)).toBe(expected);
  });

  test.each([
    ['408', bodyTimeout(), true, false],
    ['a busy 503', busy(), true, false],
    ['an auth 503', authDown(), false, true],
    ['a 503 with no body', reply(503, null), false, false],
    ['a 500 that says busy', reply(500, { error: 'server is busy' }), false, false],
  ])('isTemporary and isAuthDown for %s', (_label, res, temporary, down) => {
    expect(common.isTemporary(res)).toBe(temporary);
    expect(common.isAuthDown(res)).toBe(down);
  });

  test('bodyError matches only the error text of an object body', () => {
    expect(common.bodyError({ error: 'x' }, 'x')).toBe(true);
    expect(common.bodyError({ error: 'y' }, 'x')).toBe(false);
    expect(common.bodyError(null, 'x')).toBe(false);
    expect(common.bodyError('x', 'x')).toBe(false);
  });
});

describe('IDs and server shapes', () => {
  test.each([
    [5, 5], ['5', 5], [1700000000000, 1700000000000], [0, null], [-1, null], [1.5, null], ['05', null],
    ['5.0', null], [' 5', null], ['', null], ['9007199254740993', null], [2 ** 53, null], [null, null],
  ])('toId(%j) is %j', (input, expected) => {
    expect(common.toId(input)).toBe(expected);
  });

  test('isSafeId accepts only a positive safe integer', () => {
    expect([1, 0, -1, 1.5, '1', 2 ** 53].map((v) => common.isSafeId(v)))
      .toEqual([true, false, false, false, false, false]);
  });

  test('isVersionShape and checkDetails need a full version', () => {
    expect(common.isVersionShape(version())).toBe(true);
    for (const bad of [null, version({ id: 0 }), version({ version: '1' }), version({ size: -1 }),
      version({ sha256: SHA.toUpperCase() })]) {
      expect(common.isVersionShape(bad)).toBe(false);
    }
    expect(common.checkDetails({ file: { current: version() }, versions: [] })).toBe(true);
    expect(common.checkDetails({ file: { current: version() } })).toBe(false);
    expect(common.checkDetails({ file: {}, versions: [] })).toBe(false);
    expect(common.checkDetails(null)).toBe(false);
  });

  test('pickTarget gives the current version, a listed version or null', () => {
    const current = version({ id: 9 });
    const old = version({ id: 3 });
    const details = { file: { current }, versions: [null, { id: 4 }, current, old] };
    expect(common.pickTarget(details, null)).toBe(current);
    expect(common.pickTarget(details, 3)).toBe(old);
    expect(common.pickTarget(details, 4)).toBeNull();
    expect(common.pickTarget(details, 5)).toBeNull();
  });

  test('isUploadShape needs both IDs and both flags', () => {
    const good = { version_id: 1, version: 1, created: false, in_bin: false };
    expect(common.isUploadShape(good)).toBe(true);
    for (const key of Object.keys(good)) {
      expect(common.isUploadShape({ ...good, [key]: undefined })).toBe(false);
    }
    expect(common.isUploadShape(null)).toBe(false);
  });
});

describe('errors and headers', () => {
  test('codeOf gives the code, or read_failed', () => {
    expect(common.codeOf(fsError('EIO'))).toBe('EIO');
    expect(common.codeOf(new Error('no code'))).toBe('read_failed');
    expect(common.codeOf(undefined)).toBe('read_failed');
  });

  test('isRunState is true only for an EngineError that stops a run', () => {
    for (const code of common.RUN_STATES) expect(common.isRunState(new EngineError(code))).toBe(true);
    expect(common.isRunState(new EngineError('read_failed'))).toBe(false);
    expect(common.isRunState(fsError('signed_out'))).toBe(false);
  });

  test.each([
    ['ENOENT', 'local_missing'],
    ['ENOTDIR', 'local_not_file'],
    ['not_a_file', 'local_not_file'],
    ['changed_during_read', 'changed_during_read'],
    ['EIO', 'read_failed'],
  ])('hashError maps %s to %s and keeps the cause', (from, to) => {
    const cause = fsError(from);
    const error = common.hashError(cause);
    expect(error).toBeInstanceOf(EngineError);
    expect(error).toMatchObject({ code: to, cause });
  });

  test('uploadHeaders sends the restored version ID only for the same sha', () => {
    const h = { sha256: SHA, size: 4, mtimeMs: 7 };
    const base = { 'X-Checksum-SHA256': SHA, 'X-File-Size': '4', 'X-Mtime-Ms': '7' };
    const index = { pendingRestore: { a: { versionId: 3, sha256: SHA }, b: { versionId: 4, sha256: sha256('y') } } };
    expect(common.uploadHeaders(index, 'a', h)).toEqual({ ...base, 'X-Restored-From-Version-Id': '3' });
    expect(common.uploadHeaders(index, 'b', h)).toEqual(base);
    expect(common.uploadHeaders(index, 'c', h)).toEqual(base);
  });
});

describe('caseInsensitiveRoot', () => {
  test('a folding volume is insensitive', async () => {
    const realpath = jest.fn(async (p) => String(p).toLowerCase());
    await expect(common.caseInsensitiveRoot('/r/root', { fs: fsWith({ realpath }) })).resolves.toBe(true);
  });

  test('a flipped name that does not exist means sensitive', async () => {
    const realpath = jest.fn(async (p) => {
      if (String(p).endsWith('ROOT')) throw fsError('ENOENT');
      return String(p);
    });
    await expect(common.caseInsensitiveRoot('/r/root', { fs: fsWith({ realpath }) })).resolves.toBe(false);
  });

  test('both names that exist as different paths mean sensitive', async () => {
    const realpath = jest.fn(async (p) => String(p));
    await expect(common.caseInsensitiveRoot('/r/root', { fs: fsWith({ realpath }) })).resolves.toBe(false);
  });

  test('a last component with no letters probes the parent', async () => {
    const realpath = jest.fn(async (p) => String(p).toLowerCase());
    await expect(common.caseInsensitiveRoot('/data/123', { fs: fsWith({ realpath }) })).resolves.toBe(true);
    expect(realpath).toHaveBeenCalledWith('/DATA/123');
  });
});

describe('constants', () => {
  const NUMBERS = ['BATCH_SIZE', 'UPLOAD_CONCURRENCY', 'MAX_ATTEMPTS', 'DEFAULT_RETRY_MS', 'MAX_RETRY_MS',
    'MAX_CONSECUTIVE_UPLOAD_FAILURES', 'DEFAULT_PREVIEW_BYTES'];

  test('the engine exports the same seven numbers', () => {
    expect(NUMBERS.map((name) => common[name])).toEqual([500, 2, 3, 5000, 60000, 3, 20 * 1024 * 1024]);
    for (const name of NUMBERS) expect(engine[name]).toBe(common[name]);
  });

  test('the module exports the agreed names', () => {
    expect(Object.keys(common).sort()).toEqual([...NUMBERS, 'SHA256_HEX', 'RUN_STATES', 'isSafeId', 'toId',
      'bodyError', 'isTemporary', 'isAuthDown', 'isSessionFailure', 'isVersionShape', 'isUploadShape',
      'checkDetails', 'pickTarget', 'codeOf', 'isRunState', 'hashError', 'uploadHeaders', 'indexEntry',
      'caseInsensitiveRoot'].sort());
  });
});
