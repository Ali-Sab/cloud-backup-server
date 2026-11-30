/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { isPlainObject, writeFileAtomic } = require('../src/main/file-util');
const { makeTmp, cleanupTmp, listTree, fsError, onWindows } = require('./helpers/tmp');

afterEach(cleanupTmp);

const testModes = onWindows ? test.skip : test;
const mode = (file) => fs.statSync(file).mode & 0o777;

describe('writeFileAtomic', () => {
  test('A9: creates the missing parents and writes the data before it returns', () => {
    const dir = makeTmp();
    const file = path.join(dir, 'a', 'b', 'f.json');
    writeFileAtomic(file, 'data');
    expect(fs.readFileSync(file, 'utf8')).toBe('data');
    expect(listTree(dir)).toEqual(['a', 'a/b', 'a/b/f.json']);
  });

  test('A9: replaces a file and leaves no temporary file', () => {
    const dir = makeTmp();
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, 'old and longer');
    writeFileAtomic(file, Buffer.from('new'));
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
    expect(listTree(dir)).toEqual(['f']);
  });

  testModes.each([
    ['a new file', false],
    ['a file that replaces one with mode 0644', true],
  ])('A9: %s has mode 0600', (_label, exists) => {
    const file = path.join(makeTmp(), 'f');
    if (exists) {
      fs.writeFileSync(file, 'old');
      fs.chmodSync(file, 0o644);
    }
    writeFileAtomic(file, 'new');
    expect(mode(file)).toBe(0o600);
  });

  test('A9: renames a complete temporary file next to the target, through the given fs', () => {
    const dir = makeTmp();
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, 'old');
    const seen = [];
    writeFileAtomic(file, 'new', {
      fs: {
        ...fs,
        renameSync: (from, to) => {
          seen.push({
            from, to, data: fs.readFileSync(from, 'utf8'), target: fs.readFileSync(to, 'utf8'),
            mode: mode(from),
          });
          fs.renameSync(from, to);
        },
      },
    });
    expect(seen).toEqual([expect.objectContaining({ to: file, data: 'new', target: 'old' })]);
    expect(seen[0].from.startsWith(file + '.')).toBe(true);
    expect(seen[0].from.slice(file.length)).toMatch(/^\.[0-9a-f]{8}\.tmp$/);
    if (!onWindows) expect(seen[0].mode).toBe(0o600);
  });

  const throwing = (error) => () => { throw error; };

  test('A9: a failed rename throws that error, removes the temporary file and keeps the old file', () => {
    const dir = makeTmp();
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, 'old');
    const error = fsError('EPERM');
    expect(() => writeFileAtomic(file, 'new', { fs: { ...fs, renameSync: throwing(error) } })).toThrow(error);
    expect(fs.readFileSync(file, 'utf8')).toBe('old');
    expect(listTree(dir)).toEqual(['f']);
  });

  test('A9: a write that fails part way removes the temporary file and keeps the old file', () => {
    const dir = makeTmp();
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, 'old');
    const error = fsError('ENOSPC');
    const partial = (target, _data, options) => {
      fs.writeFileSync(target, 'ne', options);
      throw error;
    };
    const injected = { ...fs, writeFileSync: partial, writeSync: throwing(error) };
    let thrown;
    try { writeFileAtomic(file, 'new', { fs: injected }); } catch (e) { thrown = e; }
    expect(thrown).toBe(error);
    expect(fs.readFileSync(file, 'utf8')).toBe('old');
    expect(listTree(dir)).toEqual(['f']);
  });

  test('A9: when the cleanup also fails, the first error is thrown', () => {
    const file = path.join(makeTmp(), 'f');
    const first = fsError('EPERM');
    const injected = {
      ...fs,
      renameSync: throwing(first),
      rmSync: throwing(fsError('EIO')),
      unlinkSync: throwing(fsError('EIO')),
    };
    let thrown;
    try { writeFileAtomic(file, 'new', { fs: injected }); } catch (e) { thrown = e; }
    expect(thrown).toBe(first);
  });
});

describe('isPlainObject', () => {
  test.each([
    ['an empty object', {}],
    ['an object with no prototype', Object.create(null)],
  ])('A9: is true for %s', (_label, value) => {
    expect(isPlainObject(value)).toBe(true);
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['an array', []],
    ['a string', 'a'],
    ['a number', 5],
    ['a function', () => {}],
  ])('A9: is false for %s', (_label, value) => {
    expect(isPlainObject(value)).toBe(false);
  });
});
