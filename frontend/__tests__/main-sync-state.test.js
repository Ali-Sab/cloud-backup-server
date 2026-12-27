/** @jest-environment node */

'use strict';

const {
  classifySync, decideEntry, indexBase, localIndexEntry, syncedIndexEntry,
} = require('../src/main/sync-state');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const T = 1600000000000;

const server = (extra = {}) => ({ sha256: A, size: 10, mtime_ms: T, ...extra });
const local = (extra = {}) => ({ sha256: null, size: 10, mtimeMs: T, ino: '11', ...extra });

describe('classifySync decision table', () => {
  test.each([
    ['no live server row, no local hash', { localSha: null, localSize: 0, localMtimeMs: 0, baseSha: null, server: null }, 'new'],
    ['no live server row, local hash present', { localSha: B, localSize: 10, localMtimeMs: T, baseSha: A, server: null }, 'new'],
    ['local hash equals server hash, no base', { localSha: A, localSize: 10, localMtimeMs: T, baseSha: null, server: server() }, 'done'],
    ['local hash equals server hash, base differs', { localSha: A, localSize: 10, localMtimeMs: 0, baseSha: B, server: server() }, 'done'],
    ['base equals server, local hash equals base', { localSha: A, localSize: 10, localMtimeMs: T, baseSha: A, server: server() }, 'done'],
    ['base equals server, local hash differs', { localSha: B, localSize: 10, localMtimeMs: T, baseSha: A, server: server() }, 'outdated'],
    ['base equals server, local hash not computed', { localSha: null, localSize: 99, localMtimeMs: T + 5000, baseSha: A, server: server() }, 'outdated'],
    ['base differs from server, local hash equals base', { localSha: A, localSize: 10, localMtimeMs: T, baseSha: A, server: server({ sha256: B }) }, 'server_newer'],
    ['base differs from server, local hash differs from both', { localSha: B, localSize: 10, localMtimeMs: T, baseSha: A, server: server({ sha256: C }) }, 'conflict'],
    ['base differs from server, local hash not computed', { localSha: null, localSize: 10, localMtimeMs: T, baseSha: A, server: server({ sha256: B }) }, 'unknown'],
    ['no base, local mtime newer', { localSha: B, localSize: 10, localMtimeMs: T + 5000, baseSha: null, server: server() }, 'outdated'],
    ['no base, server mtime newer', { localSha: B, localSize: 10, localMtimeMs: T, baseSha: null, server: server({ mtime_ms: T + 5000 }) }, 'server_newer'],
    ['no base, equal mtime, local hash differs', { localSha: B, localSize: 10, localMtimeMs: T, baseSha: null, server: server() }, 'conflict'],
    ['no base, equal mtime, no local hash, same size', { localSha: null, localSize: 10, localMtimeMs: T, baseSha: null, server: server() }, 'done'],
    ['no base, equal mtime, no local hash, different size', { localSha: null, localSize: 11, localMtimeMs: T, baseSha: null, server: server() }, 'conflict'],
    ['no base, server mtime 0 and local mtime positive', { localSha: B, localSize: 10, localMtimeMs: T, baseSha: null, server: server({ mtime_ms: 0 }) }, 'outdated'],
    ['no base, server mtime negative and local mtime 0', { localSha: null, localSize: 10, localMtimeMs: 0, baseSha: null, server: server({ mtime_ms: -5 }) }, 'done'],
    ['no base, non-finite local mtime and server mtime 0', { localSha: null, localSize: 11, localMtimeMs: NaN, baseSha: null, server: server({ mtime_ms: 0 }) }, 'conflict'],
    ['no base, non-finite server mtime and local mtime positive', { localSha: null, localSize: 10, localMtimeMs: 1, baseSha: null, server: server({ mtime_ms: NaN }) }, 'outdated'],
  ])('%s', (_label, input, expected) => {
    expect(classifySync(input)).toBe(expected);
  });
});

describe('decideEntry', () => {
  test('no server row gives new, empty expectedServerSha and no patch', () => {
    expect(decideEntry({ entry: null, local: local(), server: null })).toEqual({
      state: 'new', expectedServerSha: '', indexPatch: null,
    });
  });

  test('local equals server gives done and a serverSha256 patch', () => {
    expect(decideEntry({
      entry: { ...local(), sha256: A, serverSha256: B },
      local: local({ sha256: A }),
      server: server({ sha256: A }),
    })).toEqual({
      state: 'done', expectedServerSha: A, indexPatch: { serverSha256: A },
    });
  });

  test('done without a server row is impossible; a non-done state has no patch', () => {
    expect(decideEntry({
      entry: { ...local(), sha256: B, serverSha256: A },
      local: local({ sha256: B }),
      server: server({ sha256: A }),
    })).toEqual({
      state: 'outdated', expectedServerSha: A, indexPatch: null,
    });
  });

  test('entry serverSha256 is the base; a missing entry or base means no base', () => {
    const moved = decideEntry({
      entry: { ...local(), sha256: B, serverSha256: B },
      local: local({ sha256: B }),
      server: server({ sha256: C }),
    });
    expect(moved).toEqual({ state: 'server_newer', expectedServerSha: C, indexPatch: null });
    const noBase = decideEntry({
      entry: { ...local(), sha256: B },
      local: local({ sha256: B }),
      server: server({ sha256: C, mtime_ms: T + 5000 }),
    });
    expect(noBase).toEqual({ state: 'server_newer', expectedServerSha: C, indexPatch: null });
    const noEntry = decideEntry({
      entry: null,
      local: local({ sha256: B }),
      server: server({ sha256: C, mtime_ms: T - 5000 }),
    });
    expect(noEntry).toEqual({ state: 'outdated', expectedServerSha: C, indexPatch: null });
  });

  test('forceUpload overrides a done or server_newer result when the local hash is known', () => {
    expect(decideEntry({
      entry: { ...local(), sha256: A, serverSha256: A },
      local: local({ sha256: A }),
      server: server({ sha256: A }),
      forceUpload: true,
    })).toEqual({ state: 'outdated', expectedServerSha: A, indexPatch: null });
    expect(decideEntry({
      entry: { ...local(), sha256: A, serverSha256: A },
      local: local({ sha256: A }),
      server: server({ sha256: B }),
      forceUpload: true,
    })).toEqual({ state: 'outdated', expectedServerSha: B, indexPatch: null });
    expect(decideEntry({
      entry: null,
      local: local({ sha256: A }),
      server: null,
      forceUpload: true,
    })).toEqual({ state: 'new', expectedServerSha: '', indexPatch: null });
  });

  test('forceUpload without a local hash falls back to the normal rule', () => {
    expect(decideEntry({
      entry: { ...local(), sha256: A, serverSha256: A },
      local: local({ sha256: null }),
      server: server({ sha256: B }),
      forceUpload: true,
    })).toEqual({ state: 'unknown', expectedServerSha: B, indexPatch: null });
    expect(decideEntry({
      entry: null,
      local: local({ sha256: null }),
      server: null,
      forceUpload: true,
    })).toEqual({ state: 'new', expectedServerSha: '', indexPatch: null });
  });

  test('an empty local sha is treated as not computed', () => {
    expect(decideEntry({
      entry: { ...local(), sha256: A, serverSha256: A },
      local: local({ sha256: '', size: 10, mtimeMs: T }),
      server: server({ sha256: B }),
    })).toEqual({ state: 'unknown', expectedServerSha: B, indexPatch: null });
  });

  test('expectedServerSha is always the current server sha, also for conflict and unknown', () => {
    expect(decideEntry({
      entry: { ...local(), sha256: B, serverSha256: A },
      local: local({ sha256: B }),
      server: server({ sha256: C }),
    }).expectedServerSha).toBe(C);
    expect(decideEntry({
      entry: { ...local(), sha256: B, serverSha256: A },
      local: local({ sha256: null }),
      server: server({ sha256: C }),
    }).expectedServerSha).toBe(C);
  });
});

describe('indexBase', () => {
  test('returns the server sha stored on the entry', () => {
    expect(indexBase({ serverSha256: A })).toBe(A);
    expect(indexBase({ sha256: B, serverSha256: A })).toBe(A);
  });

  test('returns null when no usable base is present', () => {
    expect(indexBase(null)).toBeNull();
    expect(indexBase(undefined)).toBeNull();
    expect(indexBase({})).toBeNull();
    expect(indexBase({ serverSha256: null })).toBeNull();
    expect(indexBase({ serverSha256: '' })).toBeNull();
    expect(indexBase({ serverSha256: undefined })).toBeNull();
    expect(indexBase({ serverSha256: 123 })).toBeNull();
  });
});

describe('index entry helpers', () => {
  test('localIndexEntry keeps size, mtime, ino, sha and the given base', () => {
    expect(localIndexEntry({ size: 4, mtimeMs: T, ino: '12' }, A, B)).toEqual({
      size: 4, mtimeMs: T, ino: '12', sha256: A, serverSha256: B,
    });
  });

  test('localIndexEntry normalises a missing ino and a missing base to null', () => {
    expect(localIndexEntry({ size: 4, mtimeMs: T }, A)).toEqual({
      size: 4, mtimeMs: T, ino: null, sha256: A, serverSha256: null,
    });
    expect(localIndexEntry({ size: 4, mtimeMs: T, ino: undefined }, A, undefined)).toEqual({
      size: 4, mtimeMs: T, ino: null, sha256: A, serverSha256: null,
    });
  });

  test('syncedIndexEntry records the server base as the same sha', () => {
    expect(syncedIndexEntry({ size: 4, mtimeMs: T, ino: '12' }, B)).toEqual({
      size: 4, mtimeMs: T, ino: '12', sha256: B, serverSha256: B,
    });
    expect(syncedIndexEntry({ size: 4, mtimeMs: T }, B)).toEqual({
      size: 4, mtimeMs: T, ino: null, sha256: B, serverSha256: B,
    });
  });
});
