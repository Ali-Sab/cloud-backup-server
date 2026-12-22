/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { scanFolder, hashFile, statEntry } = require('../src/main/scanner');
const { compileExclusions } = require('../src/main/exclusions');
const {
  makeTmp, cleanupTmp, write, sha256, fsWith, fsError, isRoot, onWindows,
} = require('./helpers/tmp');

const testLinks = onWindows ? test.skip : test;

afterEach(cleanupTmp);

const paths = (list) => list.map((x) => x.path);

function stats(kind, { size = 1n, mtimeMs = 1600000000000n, ino = 42n, mode = 0o100644n } = {}) {
  return {
    size, mtimeMs, ino, mode,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  };
}

/**
 * An in-memory fs for names that a real disk cannot hold.
 * tree: { '<dir rel>': [[name, kind], ...] }. The root is ''.
 */
function memoryFs(root, tree, { failOpendir = {}, failLstat = {} } = {}) {
  const lstatCalls = [];
  const opendirCalls = [];
  const rel = (p) => path.relative(root, String(p)).split(path.sep).join('/');
  const kindOf = (r) => {
    const cut = r.lastIndexOf('/');
    const parent = cut < 0 ? '' : r.slice(0, cut);
    const found = (tree[parent] || []).find(([name]) => name === r.slice(cut + 1));
    return found && found[1];
  };
  // 'unknown-dir' and 'unknown-file' are real entries whose dirent reports no type (DT_UNKNOWN).
  const onDisk = (kind) => (kind === 'unknown-dir' ? 'dir' : kind === 'unknown-file' ? 'file' : kind);
  const direntFor = (name, kind) => {
    if (!kind.startsWith('unknown-')) return { name, isDirectory: () => kind === 'dir' };
    return {
      name,
      isDirectory: () => false,
      isFile: () => false,
      isSymbolicLink: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    };
  };
  const promises = {
    stat: async () => stats('dir'),
    lstat: async (p) => {
      const r = rel(p);
      lstatCalls.push(r);
      if (failLstat[r]) throw fsError(failLstat[r]);
      const kind = kindOf(r);
      if (!kind) throw fsError('ENOENT');
      return stats(onDisk(kind));
    },
    opendir: async (p) => {
      const r = rel(p);
      opendirCalls.push(r);
      if (failOpendir[r]) throw fsError(failOpendir[r]);
      const items = (tree[r] || []).map(([name, kind]) => direntFor(name, kind));
      let i = 0;
      return {
        read: async () => (i < items.length ? items[i++] : null),
        close: async () => {},
        async *[Symbol.asyncIterator]() { yield* items; },
      };
    },
  };
  return { fs: { promises }, lstatCalls, opendirCalls };
}

/** The real fs with a changed result for one lstat call, counted from 1. */
function changingLstat(onCall, change) {
  let n = 0;
  return fsWith({
    lstat: async (...args) => {
      const real = await fs.promises.lstat(...args);
      n += 1;
      if (!onCall.includes(n)) return real;
      const copy = Object.assign(Object.create(Object.getPrototypeOf(real)), real);
      return Object.assign(copy, change(real));
    },
  });
}

describe('statEntry', () => {
  test('S10: calls lstat with bigint and returns numbers with a string ino', async () => {
    const root = makeTmp();
    const file = write(root, 'f', 'abc');
    fs.utimesSync(file, new Date(1600000000000), new Date(1600000000000));
    const lstat = jest.fn((...args) => fs.promises.lstat(...args));
    const result = await statEntry(file, { fs: fsWith({ lstat }) });
    expect(lstat).toHaveBeenCalledWith(file, expect.objectContaining({ bigint: true }));
    const real = fs.statSync(file, { bigint: true });
    expect(result).toEqual({
      kind: 'file', size: 3, mtimeMs: 1600000000000, ino: real.ino.toString(), mode: Number(real.mode),
    });
  });

  test('S10: an ino above the safe integer range stays exact', async () => {
    const injected = { promises: { lstat: async () => stats('file', { ino: 2n ** 60n + 1n }) } };
    await expect(statEntry('/x', { fs: injected })).resolves.toMatchObject({ ino: '1152921504606846977' });
  });

  test('S10: a zero ino gives null', async () => {
    const injected = { promises: { lstat: async () => stats('file', { ino: 0n }) } };
    await expect(statEntry('/x', { fs: injected })).resolves.toMatchObject({ ino: null });
  });

  testLinks('S10: reports the kind and does not follow a link', async () => {
    const root = makeTmp();
    write(root, 'd/f', 'x');
    fs.symlinkSync(path.join(root, 'd'), path.join(root, 'link'));
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    await expect(statEntry(path.join(root, 'd'))).resolves.toMatchObject({ kind: 'dir' });
    await expect(statEntry(path.join(root, 'link'))).resolves.toMatchObject({ kind: 'symlink' });
    await expect(statEntry(path.join(root, 'pipe'))).resolves.toMatchObject({ kind: 'other' });
  });

  test('S10: rejects with the fs error', async () => {
    await expect(statEntry(path.join(makeTmp(), 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('scanFolder', () => {
  test('S1: a nested tree is complete, with sorted slash paths and integer mtimes', async () => {
    const root = makeTmp();
    for (const rel of ['z.txt', 'a/b/c.txt', 'a/a.txt', 'a.txt', 'B.txt']) write(root, rel, rel);
    fs.mkdirSync(path.join(root, 'empty'));
    const result = await scanFolder(root);
    expect(result).toMatchObject({ rootOk: true, complete: true, errors: [], skipped: [] });
    expect(paths(result.entries)).toEqual([
      'B.txt', 'a', 'a.txt', 'a/a.txt', 'a/b', 'a/b/c.txt', 'empty', 'z.txt',
    ]);
    for (const entry of result.entries) {
      if (entry.kind === 'dir') {
        expect(entry).toEqual({ path: entry.path, kind: 'dir' });
        continue;
      }
      const real = fs.statSync(path.join(root, entry.path), { bigint: true });
      expect(entry).toEqual({
        path: entry.path, kind: 'file', size: entry.path.length,
        mtimeMs: Number(real.mtimeMs), ino: real.ino.toString(),
      });
      expect(Number.isInteger(entry.mtimeMs)).toBe(true);
    }
  });

  test('S1: names that match object properties are listed', async () => {
    const root = makeTmp();
    for (const rel of ['__proto__', 'constructor/toString']) write(root, rel, 'x');
    const result = await scanFolder(root);
    expect(paths(result.entries)).toEqual(['__proto__', 'constructor', 'constructor/toString']);
  });

  test('D1: an empty directory is one dir entry and nothing else', async () => {
    const root = makeTmp();
    fs.mkdirSync(path.join(root, 'empty'));
    const result = await scanFolder(root);
    expect(result).toMatchObject({ rootOk: true, complete: true, errors: [], skipped: [] });
    expect(result.entries).toEqual([{ path: 'empty', kind: 'dir' }]);
  });

  test('D1: nested empty directories are dir entries in path order', async () => {
    const root = makeTmp();
    fs.mkdirSync(path.join(root, 'a', 'b', 'c'), { recursive: true });
    const result = await scanFolder(root);
    expect(result.entries).toEqual([
      { path: 'a', kind: 'dir' },
      { path: 'a/b', kind: 'dir' },
      { path: 'a/b/c', kind: 'dir' },
    ]);
  });

  test('D1: a file entry carries kind file', async () => {
    const root = makeTmp();
    write(root, 'f.txt', 'abc');
    const result = await scanFolder(root);
    expect(result.entries).toEqual([
      expect.objectContaining({ path: 'f.txt', kind: 'file', size: 3 }),
    ]);
  });

  function expectBadRoot(result, code) {
    expect(result).toEqual({
      rootOk: false, complete: false, entries: [], errors: [{ path: '', code }], skipped: [],
      excludedCount: 0, excludedPaths: [],
    });
  }

  test('S2: a missing root is not ok', async () => {
    expectBadRoot(await scanFolder(path.join(makeTmp(), 'none')), 'ENOENT');
  });

  test('S2: a root that is a file is not ok', async () => {
    expectBadRoot(await scanFolder(write(makeTmp(), 'f', 'x')), 'ENOTDIR');
  });

  test('S2: a root that cannot be opened is not ok', async () => {
    const root = makeTmp();
    const injected = fsWith({ opendir: async () => { throw fsError('EPERM'); } });
    expectBadRoot(await scanFolder(root, { fs: injected }), 'EPERM');
  });

  test('S2: a root whose iteration fails is not ok', async () => {
    const root = makeTmp();
    write(root, 'a', 'x');
    const injected = fsWith({
      opendir: async () => ({
        read: async () => { throw fsError('EIO'); },
        close: async () => {},
        [Symbol.asyncIterator]: () => ({ next: async () => { throw fsError('EIO'); } }),
      }),
    });
    expectBadRoot(await scanFolder(root, { fs: injected }), 'EIO');
  });

  test('S2: a root that fails the final stat is not ok', async () => {
    const root = makeTmp();
    write(root, 'a', 'x');
    let rootStats = 0;
    const injected = fsWith({
      stat: async (p, ...rest) => {
        if (String(p) === root && ++rootStats > 1) throw fsError('ENOENT');
        return fs.promises.stat(p, ...rest);
      },
    });
    expectBadRoot(await scanFolder(root, { fs: injected }), 'ENOENT');
  });

  (isRoot || onWindows ? test.skip : test)('S3: an unreadable subdirectory is an error and its siblings are listed', async () => {
    const root = makeTmp();
    write(root, 'locked/a', 'x');
    write(root, 'open/b', 'x');
    write(root, 'c', 'x');
    fs.chmodSync(path.join(root, 'locked'), 0o000);
    const result = await scanFolder(root);
    expect(result.rootOk).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ path: 'locked', code: 'EACCES' }]);
    expect(paths(result.entries)).toEqual(['c', 'locked', 'open', 'open/b']);
  });

  test('S3: a failed opendir below the root makes the scan incomplete', async () => {
    const mem = memoryFs('/r', { '': [['sub', 'dir'], ['ok', 'file']] }, { failOpendir: { sub: 'EACCES' } });
    const result = await scanFolder('/r', { fs: mem.fs });
    expect(result).toMatchObject({ rootOk: true, complete: false, errors: [{ path: 'sub', code: 'EACCES' }] });
    expect(paths(result.entries)).toEqual(['ok', 'sub']);
  });

  testLinks('S4: links and a FIFO are skipped, not followed and not opened', async () => {
    const root = makeTmp();
    const outside = makeTmp();
    write(outside, 'secret.txt', 'x');
    write(root, 'real.txt', 'x');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'file-link'));
    fs.symlinkSync(outside, path.join(root, 'dir-link'));
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    const opened = [];
    const injected = fsWith({
      open: async (p, ...rest) => { opened.push(String(p)); return fs.promises.open(p, ...rest); },
      opendir: async (p, ...rest) => { opened.push(String(p)); return fs.promises.opendir(p, ...rest); },
    });
    const result = await scanFolder(root, { fs: injected });
    expect(result).toMatchObject({ rootOk: true, complete: true, errors: [] });
    expect(paths(result.entries)).toEqual(['real.txt']);
    expect(result.skipped).toEqual([
      { path: 'dir-link', reason: 'symlink' },
      { path: 'file-link', reason: 'symlink' },
      { path: 'pipe', reason: 'special' },
    ]);
    expect(opened).toEqual([root]);
  });

  test('S5: ignored names are absent from every list, as files and as directories', async () => {
    const root = makeTmp();
    for (const rel of [
      'desktop.ini', 'Thumbs.db', 'd/.DS_Store', 'd/~$a.docx', '._dir/a', 'd/.f.cbtmp-0a1b2c3d', 'keep.txt',
    ]) write(root, rel, 'x');
    if (!onWindows) fs.symlinkSync(path.join(root, 'keep.txt'), path.join(root, '._link'));
    const result = await scanFolder(root);
    expect(result).toMatchObject({ complete: true, errors: [], skipped: [] });
    expect(paths(result.entries)).toEqual(['d', 'keep.txt']);
  });

  (onWindows ? test.skip : test)('S6: a name the server refuses is skipped and the scan stays complete', async () => {
    const root = makeTmp();
    fs.writeFileSync(path.join(root, 'a\\b'), 'x');
    fs.mkdirSync(path.join(root, 'd\nx'));
    fs.writeFileSync(path.join(root, 'd\nx', 'inner'), 'x');
    write(root, 'ok', 'x');
    const result = await scanFolder(root);
    expect(result).toMatchObject({ rootOk: true, complete: true, errors: [] });
    expect(paths(result.entries)).toEqual(['ok']);
    expect(result.skipped).toEqual([
      { path: 'a\\b', reason: 'unsupported_name' },
      { path: 'd\nx', reason: 'unsupported_name' },
    ]);
  });

  test('S7: names with unpaired surrogates are errors with a well-formed path, and are not read', async () => {
    const mem = memoryFs('/r', {
      '': [['bad\uD800', 'file'], ['dir\uDC00', 'dir'], ['sub', 'dir'], ['ok.txt', 'file']],
      sub: [['\uD800x', 'file'], ['fine', 'file']],
    });
    const result = await scanFolder('/r', { fs: mem.fs });
    expect(result).toMatchObject({ rootOk: true, complete: false, skipped: [] });
    expect(result.errors).toEqual([
      { path: 'bad\uFFFD', code: 'unsupported_name' },
      { path: 'dir\uFFFD', code: 'unsupported_name' },
      { path: 'sub/\uFFFDx', code: 'unsupported_name' },
    ]);
    expect(paths(result.entries)).toEqual(['ok.txt', 'sub', 'sub/fine']);
    expect(mem.lstatCalls.sort()).toEqual(['ok.txt', 'sub', 'sub/fine']);
    expect(mem.opendirCalls.sort()).toEqual(['', 'sub']);
  });

  test.each(['ENOENT', 'EACCES'])('S8: a listed name whose lstat gives %s makes the scan incomplete', async (code) => {
    const mem = memoryFs('/r', { '': [['gone', 'file'], ['ok', 'file']] }, { failLstat: { gone: code } });
    const result = await scanFolder('/r', { fs: mem.fs });
    expect(result).toMatchObject({ rootOk: true, complete: false, errors: [{ path: 'gone', code }] });
    expect(paths(result.entries)).toEqual(['ok']);
  });

  test('S8: a duplicate path keeps neither entry', async () => {
    const mem = memoryFs('/r', { '': [['dup', 'file'], ['ok', 'file'], ['dup', 'file']] });
    const result = await scanFolder('/r', { fs: mem.fs });
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ path: 'dup', code: 'duplicate_path' }]);
    expect(paths(result.entries)).toEqual(['ok']);
  });

  test('S10: scan entries carry the ino from lstat, and null for zero', async () => {
    const mem = memoryFs('/r', { '': [['f', 'file']] });
    const result = await scanFolder('/r', { fs: mem.fs });
    expect(result.entries).toEqual([
      { path: 'f', kind: 'file', size: 1, mtimeMs: 1600000000000, ino: '42' },
    ]);
    mem.fs.promises.lstat = async () => stats('file', { ino: 0n });
    const second = await scanFolder('/r', { fs: mem.fs });
    expect(second.entries[0].ino).toBeNull();
  });
});

describe('scanFolder with exclusions', () => {
  test('an excluded file has no entry and no lstat call', async () => {
    const mem = memoryFs('/r', { '': [['skip.tmp', 'file'], ['keep.txt', 'file']] });
    const result = await scanFolder('/r', { fs: mem.fs, exclusions: compileExclusions(['*.tmp']) });
    expect(paths(result.entries)).toEqual(['keep.txt']);
    expect(mem.lstatCalls).toEqual(['keep.txt']);
    expect(result.excludedCount).toBe(1);
    expect(result.excludedPaths).toEqual([]);
  });

  test('an excluded dir without a ! rule is not descended and has no entry', async () => {
    const mem = memoryFs('/r', {
      '': [['build', 'dir'], ['a.txt', 'file']],
      build: [['x.txt', 'file']],
    });
    const result = await scanFolder('/r', { fs: mem.fs, exclusions: compileExclusions(['build/']) });
    expect(paths(result.entries)).toEqual(['a.txt']);
    expect(mem.opendirCalls).toEqual(['']);
    expect(result.excludedCount).toBe(1);
  });

  test('a ! rule lets the scanner descend an excluded dir and re-include a child', async () => {
    const mem = memoryFs('/r', {
      '': [['build', 'dir']],
      build: [['keep.txt', 'file'], ['drop.txt', 'file']],
    });
    const exclusions = compileExclusions(['build/', '!build/keep.txt']);
    const result = await scanFolder('/r', { fs: mem.fs, exclusions });
    expect(mem.opendirCalls).toEqual(['', 'build']);
    expect(paths(result.entries)).toEqual(['build/keep.txt']);
    expect(mem.lstatCalls).toEqual(['build/keep.txt']);
    expect(result.excludedCount).toBe(1); // one skipped subtree, not one per descendant
  });

  test('a ! rule descends an excluded dir but the count stays one per subtree', async () => {
    const tree = {
      '': [['build', 'dir']],
      build: [['drop.txt', 'file'], ['keep.txt', 'file']],
    };
    const prunedMem = memoryFs('/r', tree);
    const pruned = await scanFolder('/r', {
      fs: prunedMem.fs, exclusions: compileExclusions(['build/']),
    });
    const descendedMem = memoryFs('/r', tree);
    const descended = await scanFolder('/r', {
      fs: descendedMem.fs, exclusions: compileExclusions(['build/', '!build/keep.txt']),
    });
    expect(prunedMem.opendirCalls).toEqual(['']);
    expect(descendedMem.opendirCalls).toEqual(['', 'build']);
    expect(paths(descended.entries)).toEqual(['build/keep.txt']);
    expect(pruned.excludedCount).toBe(1);
    expect(descended.excludedCount).toBe(1);
  });

  test('an unknown-type dir is descended for a ! rule and pruned without one', async () => {
    const tree = {
      '': [['build', 'unknown-dir']],
      build: [['drop.txt', 'file'], ['keep.txt', 'file']],
    };
    const prunedMem = memoryFs('/r', tree);
    const pruned = await scanFolder('/r', {
      fs: prunedMem.fs, exclusions: compileExclusions(['build']),
    });
    expect(prunedMem.opendirCalls).toEqual(['']);
    expect(pruned.excludedCount).toBe(1);

    const descendedMem = memoryFs('/r', tree);
    const descended = await scanFolder('/r', {
      fs: descendedMem.fs, exclusions: compileExclusions(['build', '!build/keep.txt']),
    });
    expect(descendedMem.opendirCalls).toEqual(['', 'build']);
    expect(paths(descended.entries)).toEqual(['build/keep.txt']);
    expect(descended.excludedCount).toBe(1);
  });

  test('an unknown-type dir is lstat before matching, so a dir-only rule prunes it', async () => {
    const mem = memoryFs('/r', { '': [['build', 'unknown-dir']], build: [['x.txt', 'file']] });
    const result = await scanFolder('/r', { fs: mem.fs, exclusions: compileExclusions(['build/']) });
    expect(result.excludedCount).toBe(1);
    expect(mem.opendirCalls).toEqual(['']);
    expect(mem.lstatCalls).toEqual(['build']);
  });

  test('a !*/ rule re-includes an unknown-type dir and its children stay', async () => {
    const mem = memoryFs('/r', {
      '': [['build', 'unknown-dir']],
      build: [['x.txt', 'file'], ['y.txt', 'file']],
    });
    const result = await scanFolder('/r', { fs: mem.fs, exclusions: compileExclusions(['*', '!*/']) });
    expect(result.excludedCount).toBe(0);
    expect(result.excludedPaths).toEqual([]);
    expect(paths(result.entries)).toEqual(expect.arrayContaining(['build/x.txt', 'build/y.txt']));
  });

  test('children of a re-included unknown-type dir count when a later rule excludes them', async () => {
    const mem = memoryFs('/r', {
      '': [['build', 'unknown-dir']],
      build: [['x.tmp', 'file'], ['y.tmp', 'file']],
    });
    const result = await scanFolder('/r', {
      fs: mem.fs, exclusions: compileExclusions(['*', '!*/', '*.tmp']), collectExcluded: true,
    });
    expect(result.excludedCount).toBe(2);
    expect(result.excludedPaths).toEqual(['build/x.tmp', 'build/y.tmp']);
  });

  test('an lstat error on an entry a rule excludes is silent, and an error when none does', async () => {
    const tree = { '': [['build', 'unknown-dir']] };
    const failLstat = { build: 'EACCES' };
    const reIncluded = memoryFs('/r', tree, { failLstat });
    const kept = await scanFolder('/r', {
      fs: reIncluded.fs, exclusions: compileExclusions(['*', '!*/']),
    });
    expect(kept.excludedCount).toBe(1);
    expect(kept.errors).toEqual([]);

    const pruned = memoryFs('/r', tree, { failLstat });
    const reported = await scanFolder('/r', {
      fs: pruned.fs, exclusions: compileExclusions(['build/']),
    });
    expect(reported.errors).toEqual([{ path: 'build', code: 'EACCES' }]);
  });

  test('a re-included dir starts a new subtree, so a later excluded child counts again', async () => {
    const mem = memoryFs('/r', {
      '': [['build', 'dir']],
      build: [['keep', 'dir']],
      'build/keep': [['x.tmp', 'file']],
    });
    const result = await scanFolder('/r', {
      fs: mem.fs,
      exclusions: compileExclusions(['build/', '!build/keep/', '*.tmp']),
      collectExcluded: true,
    });
    expect(result.excludedCount).toBe(2);
    expect(result.excludedPaths).toEqual(['build', 'build/keep/x.tmp']);
  });

  test('an unknown-type dir with a !child rule is descended after the pre-match stat', async () => {
    const mem = memoryFs('/r', {
      '': [['build', 'unknown-dir']],
      build: [['keep.txt', 'file'], ['x.txt', 'file']],
    });
    const result = await scanFolder('/r', {
      fs: mem.fs, exclusions: compileExclusions(['build/', '!build/keep.txt']),
    });
    expect(mem.opendirCalls).toEqual(['', 'build']);
    expect(paths(result.entries)).toEqual(['build/keep.txt']);
    expect(result.excludedCount).toBe(1);
  });

  test('an unknown-type entry that lstat says is a file is not treated as a dir', async () => {
    const mem = memoryFs('/r', { '': [['build', 'unknown-file']] });
    const result = await scanFolder('/r', { fs: mem.fs, exclusions: compileExclusions(['build/']) });
    expect(paths(result.entries)).toEqual(['build']);
    expect(result.excludedCount).toBe(0);
  });

  test('collectExcluded caps the path preview at 500', async () => {
    const files = [];
    for (let i = 0; i < 501; i += 1) files.push([`f${String(i).padStart(3, '0')}.tmp`, 'file']);
    const mem = memoryFs('/r', { '': files });
    const result = await scanFolder('/r', {
      fs: mem.fs, exclusions: compileExclusions(['*.tmp']), collectExcluded: true,
    });
    expect(result.entries).toEqual([]);
    expect(result.excludedCount).toBe(501);
    expect(result.excludedPaths).toHaveLength(500);
    expect(result.excludedPaths[0]).toBe('f000.tmp');
    expect(result.excludedPaths[499]).toBe('f499.tmp');
  });

  test('no exclusions gives the same result as before, with empty exclusion fields', async () => {
    const mem = memoryFs('/r', {
      '': [['a.txt', 'file'], ['sub', 'dir']],
      sub: [['b.txt', 'file']],
    });
    const result = await scanFolder('/r', { fs: mem.fs });
    expect(result).toEqual({
      rootOk: true,
      complete: true,
      entries: [
        { path: 'a.txt', kind: 'file', size: 1, mtimeMs: 1600000000000, ino: '42' },
        { path: 'sub', kind: 'dir' },
        { path: 'sub/b.txt', kind: 'file', size: 1, mtimeMs: 1600000000000, ino: '42' },
      ],
      errors: [],
      skipped: [],
      excludedCount: 0,
      excludedPaths: [],
    });
  });
});

describe('hashFile', () => {
  test('S9: returns the sha, size, integer mtime and ino', async () => {
    const data = Buffer.alloc(300 * 1024, 7);
    const file = write(makeTmp(), 'f', data);
    const real = fs.statSync(file, { bigint: true });
    await expect(hashFile(file)).resolves.toEqual({
      sha256: sha256(data), size: data.length, mtimeMs: Number(real.mtimeMs), ino: real.ino.toString(),
    });
  });

  test('S9: an empty file has the sha of no bytes', async () => {
    const file = write(makeTmp(), 'f', '');
    await expect(hashFile(file)).resolves.toMatchObject({ sha256: sha256(''), size: 0 });
  });

  test.each([
    ['size', (st) => ({ size: st.size + 1n })],
    ['mtime', (st) => ({ mtimeMs: st.mtimeMs + 5n, mtimeNs: st.mtimeNs + 5000000n })],
    ['ino', (st) => ({ ino: st.ino + 1n })],
  ])('S9/S10: a second lstat with a new %s gives changed_during_read', async (_label, change) => {
    const file = write(makeTmp(), 'f', 'abc');
    await expect(hashFile(file, { fs: changingLstat([2], change) }))
      .rejects.toMatchObject({ code: 'changed_during_read' });
  });

  test('S9: a byte count below the size gives changed_during_read', async () => {
    const file = write(makeTmp(), 'f', 'abc');
    const injected = changingLstat([1, 2], (st) => ({ size: st.size + 1n }));
    await expect(hashFile(file, { fs: injected })).rejects.toMatchObject({ code: 'changed_during_read' });
  });

  testLinks('S9: a link gives not_a_file', async () => {
    const root = makeTmp();
    const file = write(root, 'f', 'abc');
    fs.symlinkSync(file, path.join(root, 'link'));
    await expect(hashFile(path.join(root, 'link'))).rejects.toMatchObject({ code: 'not_a_file' });
  });

  test('S9: a directory gives not_a_file', async () => {
    await expect(hashFile(makeTmp())).rejects.toMatchObject({ code: 'not_a_file' });
  });

  test('S9: a missing file rejects with the fs code', async () => {
    await expect(hashFile(path.join(makeTmp(), 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
