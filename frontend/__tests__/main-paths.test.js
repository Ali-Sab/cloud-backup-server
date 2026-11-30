/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  confine, confineReal, confineStrict, isUploadablePath, isIgnoredName, isWellFormed,
  TEMP_MARK, replaceLoneSurrogates,
} = require('../src/main/paths');
const { makeTmp, cleanupTmp, write, listTree, fsWith, fsError, onWindows } = require('./helpers/tmp');

const testLinks = onWindows ? test.skip : test;

afterEach(cleanupTmp);

describe('confine', () => {
  const posix = { platform: 'linux' };

  test('P1: a relative path inside the root gives its absolute path', () => {
    expect(confine('/r', 'a/b', posix)).toEqual({ absPath: '/r/a/b' });
  });

  test('P1: a name that only starts with two dots is accepted', () => {
    expect(confine('/r', '..foo', posix)).toEqual({ absPath: '/r/..foo' });
    expect(confine('/r', 'd/..foo/x', posix)).toEqual({ absPath: '/r/d/..foo/x' });
  });

  test.each(['../x', 'a/../../x', 'a/../b', '/etc/x', 'a//b', 'a/', '', '.', 'a/./b', 'a\u0000b'])(
    'P1: %j is outside_root', (rel) => {
      expect(confine('/r', rel, posix)).toEqual({ error: 'outside_root' });
    });

  test.each([undefined, null, 5])('P1: a non-string path %j is outside_root', (rel) => {
    expect(confine('/r', rel, posix)).toEqual({ error: 'outside_root' });
  });

  // win32 cases call only the lexical confine, so no file system is touched.
  test.each([
    'a:b', 'C:x', 'a*', 'x.', 'x ', 'CON', 'nul.txt', 'com1', 'd/LPT9.log', 'a\\b',
    'CONIN$', 'conout$.txt', 'd/CONOUT$',
    'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a\u0001b', 'PRN', 'aux.tar.gz', 'COM\u00B9', 'lpt\u00B3.txt',
    'CON .txt', 'dir./x', 'dir /x',
  ])('P3: win32 refuses the local name %j', (rel) => {
    expect(confine('C:\\r', rel, { platform: 'win32' })).toEqual({ error: 'invalid_local_name' });
  });

  test.each([
    ['console.txt', 'C:\\r\\console.txt'],
    ['a/b', 'C:\\r\\a\\b'],
    ['CONIN$x', 'C:\\r\\CONIN$x'],
    ['com10', 'C:\\r\\com10'],
    ['..foo', 'C:\\r\\..foo'],
  ])('P3: win32 accepts %j', (rel, abs) => {
    expect(confine('C:\\r', rel, { platform: 'win32' })).toEqual({ absPath: abs });
  });

  test('P3: win32 keeps the dot-segment rule', () => {
    expect(confine('C:\\r', '../x', { platform: 'win32' })).toEqual({ error: 'outside_root' });
  });

  test.each(['a:b', 'x.', 'x ', 'CON', 'a*'])('P3: posix accepts %j', (rel) => {
    expect(confine('/r', rel, posix)).toEqual({ absPath: '/r/' + rel });
  });
});

describe('isUploadablePath', () => {
  const seg = (n) => 'a'.repeat(n);
  // 5 segments, 1024 bytes in total.
  const path1024 = [seg(204), seg(204), seg(204), seg(204), seg(204)].join('/');

  test.each([
    ['a plain nested path', 'a/b c/d.txt'],
    ['a path of 1024 bytes', path1024],
    ['a segment of 255 bytes', seg(255)],
    ['a multibyte segment of 255 bytes', '\u00E9'.repeat(127) + 'a'],
    ['an emoji surrogate pair', 'x/\u{1F600}.txt'],
    ['a name that starts with dots', '..foo/.hidden'],
    ['names that match object properties', '__proto__/constructor'],
  ])('P2: accepts %s', (_label, p) => {
    expect(isUploadablePath(p)).toBe(true);
  });

  test('P2: the length fixtures have the stated sizes', () => {
    expect(Buffer.byteLength(path1024)).toBe(1024);
    expect(isUploadablePath(path1024)).toBe(true);
    expect(isUploadablePath(path1024 + 'a')).toBe(false);
  });

  test.each([
    ['a segment of 256 bytes', seg(256)],
    ['a multibyte segment of 256 bytes', '\u00E9'.repeat(128)],
    ['a long segment below a directory', 'd/' + seg(256)],
    ['more than 1024 bytes in few characters', Array(5).fill('\u00E9'.repeat(110)).join('/')],
    ['a NUL', 'a\u0000b'],
    ['a newline', 'a\nb'],
    ['the character 0x1f', 'a\u001fb'],
    ['the character 0x7f', 'a\u007fb'],
    ['a backslash', 'a\\b'],
    ['a leading slash', '/a'],
    ['a trailing slash', 'a/'],
    ['an empty segment', 'a//b'],
    ['a dot', '.'],
    ['two dots', '..'],
    ['an inner dot segment', 'a/./b'],
    ['an inner dot-dot segment', 'a/../b'],
    ['an unpaired high surrogate', 'a\uD800b'],
    ['an unpaired low surrogate', 'a\uDC00'],
    ['an empty string', ''],
    ['a number', 5],
    ['null', null],
  ])('P2: refuses %s', (_label, p) => {
    expect(isUploadablePath(p)).toBe(false);
  });

  test('P2: isWellFormed is false only for an unpaired surrogate', () => {
    expect(isWellFormed('abc')).toBe(true);
    expect(isWellFormed('\u{1F600}x\u{1F600}')).toBe(true);
    expect(isWellFormed('\uD800')).toBe(false);
    expect(isWellFormed('\uDC00')).toBe(false);
    expect(isWellFormed('\uDC00\uD800')).toBe(false);
    expect(isWellFormed('\u{1F600}\uD800')).toBe(false);
  });
});

describe('isIgnoredName', () => {
  test.each(['desktop.ini', 'Thumbs.db', '.DS_Store', '~$d.docx', '._x', 'x.cbtmp-0a1b2c3d', '.a.txt.cbtmp-deadbeef'])(
    'P4: ignores %j', (name) => {
      expect(isIgnoredName(name)).toBe(true);
    });

  test.each([
    'x.cbtmp-zz', 'a.txt', 'x.cbtmp-0a1b2c3d.txt', 'x.cbtmp-0a1b2c3', 'x.cbtmp-0a1b2c3d4', 'a~$b', 'a._b',
    'desktop.ini.bak', '__proto__', 'constructor', 'toString',
  ])('P4: keeps %j', (name) => {
    expect(isIgnoredName(name)).toBe(false);
  });
});

describe('confineReal', () => {
  function setup() {
    const base = makeTmp();
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    return { base, root, outside };
  }

  testLinks('P5: a subdirectory that links outside the root gives outside_root', async () => {
    const { root, outside } = setup();
    write(outside, 'f.txt', 'x');
    fs.symlinkSync(outside, path.join(root, 'sub'));
    await expect(confineReal(root, 'sub/f.txt')).resolves.toEqual({ error: 'outside_root' });
    await expect(confineReal(root, 'sub/new/f.txt')).resolves.toEqual({ error: 'outside_root' });
  });

  testLinks('P5: a link to a sibling whose name starts like the root is outside_root', async () => {
    const { base, root } = setup();
    fs.mkdirSync(path.join(base, 'root-other'));
    fs.symlinkSync(path.join(base, 'root-other'), path.join(root, 'sub'));
    await expect(confineReal(root, 'sub/f.txt')).resolves.toEqual({ error: 'outside_root' });
  });

  testLinks('P5: a linked target file gives symlink_target', async () => {
    const { root, outside } = setup();
    write(root, 'real.txt', 'x');
    write(outside, 'o.txt', 'x');
    fs.symlinkSync(path.join(root, 'real.txt'), path.join(root, 'in.txt'));
    fs.symlinkSync(path.join(outside, 'o.txt'), path.join(root, 'out.txt'));
    fs.symlinkSync(path.join(root, 'nothing'), path.join(root, 'dangling.txt'));
    for (const rel of ['in.txt', 'out.txt', 'dangling.txt']) {
      await expect(confineReal(root, rel)).resolves.toEqual({ error: 'symlink_target' });
    }
  });

  testLinks('P5: a dangling directory link gives outside_root', async () => {
    const { root, outside } = setup();
    fs.symlinkSync(path.join(outside, 'gone'), path.join(root, 'sub'));
    await expect(confineReal(root, 'sub/f.txt')).resolves.toEqual({ error: 'outside_root' });
    await expect(confineReal(root, 'sub/a/b/f.txt')).resolves.toEqual({ error: 'outside_root' });
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test('P6: missing nested parents are accepted and nothing is created', async () => {
    const { root } = setup();
    await expect(confineReal(root, 'a/b/c.txt')).resolves.toEqual({ absPath: path.join(root, 'a', 'b', 'c.txt') });
    expect(listTree(root)).toEqual([]);
  });

  test('P6: a missing root gives root_unavailable and creates nothing', async () => {
    const { base } = setup();
    const before = listTree(base);
    await expect(confineReal(path.join(base, 'no-root'), 'a/b.txt')).resolves.toEqual({ error: 'root_unavailable' });
    expect(listTree(base)).toEqual(before);
  });

  testLinks('P6: a link that stays inside the root is accepted, with the lexical path', async () => {
    const { root } = setup();
    fs.mkdirSync(path.join(root, 'real'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));
    await expect(confineReal(root, 'alias/f.txt')).resolves.toEqual({ absPath: path.join(root, 'alias', 'f.txt') });
  });

  testLinks('P6: a linked root is accepted, with the lexical path', async () => {
    const { base, root } = setup();
    write(root, 'd/f.txt', 'x');
    const linked = path.join(base, 'linked-root');
    fs.symlinkSync(root, linked);
    await expect(confineReal(linked, 'd/f.txt')).resolves.toEqual({ absPath: path.join(linked, 'd', 'f.txt') });
  });

  test('P6: an error from confine is returned', async () => {
    const { root } = setup();
    await expect(confineReal(root, '../x')).resolves.toEqual({ error: 'outside_root' });
  });

  test('P6: a parent that is a regular file is accepted by this check', async () => {
    const { root } = setup();
    write(root, 'f', 'x');
    await expect(confineReal(root, 'f/x')).resolves.toEqual({ absPath: path.join(root, 'f', 'x') });
    await expect(confineReal(root, 'f/g/x')).resolves.toEqual({ absPath: path.join(root, 'f', 'g', 'x') });
  });

  test('P6: an unexpected realpath error is thrown', async () => {
    const { root } = setup();
    fs.mkdirSync(path.join(root, 'sub'));
    const injected = fsWith({
      realpath: async (p, ...rest) => {
        if (String(p).endsWith('sub')) throw fsError('EACCES');
        return fs.promises.realpath(p, ...rest);
      },
    });
    await expect(confineReal(root, 'sub/f.txt', { fs: injected })).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('the temporary file mark', () => {
  test('A10: a name that ends in the mark and 8 hex digits is ignored', () => {
    expect(isIgnoredName('.x' + TEMP_MARK + '0a1b2c3d')).toBe(true);
  });

  test('A10: the dot of the mark is literal', () => {
    expect(isIgnoredName('x_' + TEMP_MARK.slice(1) + '0a1b2c3d')).toBe(false);
  });
});

describe('replaceLoneSurrogates', () => {
  test.each([
    ['a lone high surrogate', 'a\uD800b', 'a\uFFFDb'],
    ['a lone low surrogate', 'a\uDC00b', 'a\uFFFDb'],
    ['every lone surrogate', '\uD800x\uDC00y\uD800', '\uFFFDx\uFFFDy\uFFFD'],
    ['a reversed pair', '\uDC00\uD800', '\uFFFD\uFFFD'],
    ['a high surrogate before a pair', '\uD800\u{1F600}', '\uFFFD\u{1F600}'],
  ])('A10: replaces %s with U+FFFD', (_label, input, expected) => {
    expect(replaceLoneSurrogates(input)).toBe(expected);
  });

  test('A10: keeps a surrogate pair and plain text', () => {
    expect(replaceLoneSurrogates('d/\u{1F600}.txt')).toBe('d/\u{1F600}.txt');
    expect(replaceLoneSurrogates('')).toBe('');
  });
});

describe('confineStrict', () => {
  function setup() {
    const base = makeTmp();
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    return { base, root, outside };
  }

  testLinks.each([
    ['at depth 1', 'alias/f.txt'],
    ['at depth 2', 'd/alias/f.txt'],
    ['above a plain folder', 'alias/sub/f.txt'],
    ['above missing folders', 'alias/new/deeper/f.txt'],
  ])('A12: a link inside the root used as a parent %s gives symlink_target', async (_label, rel) => {
    const { root } = setup();
    write(root, 'real/sub/f.txt', 'x');
    write(root, 'real/f.txt', 'x');
    fs.mkdirSync(path.join(root, 'd'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'd', 'alias'));
    await expect(confineStrict(root, rel)).resolves.toEqual({ error: 'symlink_target' });
  });

  testLinks('A12: a parent link to outside gives outside_root', async () => {
    const { root, outside } = setup();
    write(outside, 'f.txt', 'x');
    fs.symlinkSync(outside, path.join(root, 'sub'));
    await expect(confineStrict(root, 'sub/f.txt')).resolves.toEqual({ error: 'outside_root' });
  });

  testLinks('A12: a linked target gives symlink_target', async () => {
    const { root } = setup();
    write(root, 'd/real.txt', 'x');
    fs.symlinkSync(path.join(root, 'd', 'real.txt'), path.join(root, 'd', 'in.txt'));
    await expect(confineStrict(root, 'd/in.txt')).resolves.toEqual({ error: 'symlink_target' });
  });

  test.each([
    ['a plain nested path', 'a/b/c.txt'],
    ['a missing parent', 'a/new/deeper/c.txt'],
    ['a path with nothing there', 'none/c.txt'],
    ['a file at the root', 'top.txt'],
  ])('A12: %s gives its absolute path and creates nothing', async (_label, rel) => {
    const { root } = setup();
    write(root, 'a/b/c.txt', 'x');
    const before = listTree(root);
    await expect(confineStrict(root, rel)).resolves.toEqual({ absPath: path.join(root, ...rel.split('/')) });
    expect(listTree(root)).toEqual(before);
  });

  test('A12: a parent that is a regular file is accepted by this check', async () => {
    const { root } = setup();
    write(root, 'f', 'x');
    await expect(confineStrict(root, 'f/g/x')).resolves.toEqual({ absPath: path.join(root, 'f', 'g', 'x') });
  });

  testLinks('A12: a linked root is accepted, with the lexical path', async () => {
    const { base, root } = setup();
    write(root, 'd/f.txt', 'x');
    const linked = path.join(base, 'linked-root');
    fs.symlinkSync(root, linked);
    await expect(confineStrict(linked, 'd/f.txt')).resolves.toEqual({ absPath: path.join(linked, 'd', 'f.txt') });
  });

  test('A12: the errors of confineReal are returned', async () => {
    const { base, root } = setup();
    await expect(confineStrict(root, '../x')).resolves.toEqual({ error: 'outside_root' });
    await expect(confineStrict(path.join(base, 'no-root'), 'a/b')).resolves.toEqual({ error: 'root_unavailable' });
    await expect(confineStrict('C:\\r', 'd/CON', { platform: 'win32' }))
      .resolves.toEqual({ error: 'invalid_local_name' });
  });

  test('A12: an unexpected error while a parent is checked is thrown', async () => {
    const { root } = setup();
    write(root, 'sub/f.txt', 'x');
    const injected = fsWith({
      lstat: async (p, ...rest) => {
        if (String(p) === path.join(root, 'sub')) throw fsError('EACCES');
        return fs.promises.lstat(p, ...rest);
      },
    });
    await expect(confineStrict(root, 'sub/f.txt', { fs: injected })).rejects.toMatchObject({ code: 'EACCES' });
  });
});
