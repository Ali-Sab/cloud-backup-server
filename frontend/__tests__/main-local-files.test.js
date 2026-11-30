/** @jest-environment node */

'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { EventEmitter } = require('events');
const {
  createLocalFiles, isOpenableName, MAX_LOCAL_PREVIEW_BYTES, MAX_LINKED_ENTRIES, OPENABLE_EXTENSIONS,
} = require('../src/main/local-files');
const { EVENTS } = require('../src/main/ipc');
const { makeTmp, cleanupTmp, write, fsWith, fsError, onWindows } = require('./helpers/tmp');

const sockets = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) await new Promise((r) => s.close(r));
  cleanupTmp();
});

const notWindows = onWindows ? test.skip : test;
const ID = 7;

function setup({ root, ...deps } = {}) {
  const base = makeTmp();
  const dir = root || path.join(base, 'root');
  const outside = path.join(base, 'outside');
  if (!root) fs.mkdirSync(dir);
  fs.mkdirSync(outside);
  const folders = Object.assign(Object.create(null), { [ID]: { localPath: dir } });
  const shell = { openPath: jest.fn(async () => ''), openExternal: jest.fn() };
  const send = jest.fn();
  const files = createLocalFiles({ getConfig: () => ({ folders }), shell, send, ...deps });
  return { base, root: dir, outside, folders, shell, send, files };
}

const appError = (code, extra = {}) => ({ name: 'AppError', code, ...extra });

/** Turns a synchronous throw into a rejection. */
const run = async (fn) => fn();

const CALLS = {
  readDirectory: (files, id) => files.readDirectory(id),
  watch: (files, id) => files.watch(id),
  openFile: (files, id) => files.openFile(id, 'a.txt'),
  readPreview: (files, id) => files.readPreview(id, 'a.txt'),
};

describe('folder IDs', () => {
  test.each(Object.keys(CALLS))('F1: %s refuses a bad ID', async (name) => {
    const t = setup();
    for (const id of [0, -1, 1.5, '01', 'a', '', '__proto__', null, undefined, {}]) {
      await expect(run(() => CALLS[name](t.files, id))).rejects.toMatchObject(appError('invalid_argument'));
    }
    expect(t.shell.openPath).not.toHaveBeenCalled();
  });

  test.each(Object.keys(CALLS))('F1: %s refuses a folder with no link', async (name) => {
    const t = setup();
    write(t.root, 'a.txt', 'x');
    await expect(run(() => CALLS[name](t.files, 8))).rejects.toMatchObject(appError('not_linked'));
    expect(t.shell.openPath).not.toHaveBeenCalled();
  });
});

const ENTRY_KEYS = [
  'created', 'isDirectory', 'link', 'modified', 'name', 'neverBackedUp', 'relativePath', 'size',
];

const byName = (listing) => new Map(listing.entries.map((e) => [e.relativePath, e]));
const paths = (listing) => listing.entries.map((e) => e.relativePath);
const flags = (e) => ({ link: e.link, neverBackedUp: e.neverBackedUp });
const PLAIN = { link: false, neverBackedUp: false };
const LINKED = { link: true, neverBackedUp: true };

const IGNORED = ['desktop.ini', 'Thumbs.db', '.DS_Store', '~$x', '._x', 'x.cbtmp-0a1b2c3d'];

function fillTree(t) {
  fs.mkdirSync(path.join(t.root, 'empty'));
  for (const name of ['.hidden', ...IGNORED]) write(t.root, name, name);
  write(t.root, 'a.txt', 'hello');
  write(t.root, 'docs/b.txt', 'bb');
  write(t.root, 'B.txt', '');
}

const PLAIN_PATHS = ['.hidden', ...IGNORED, 'B.txt', 'a.txt', 'docs', 'docs/b.txt', 'empty'].sort();

function addLinks(t) {
  write(t.outside, 'secret.txt', 'secret');
  write(t.outside, 'deeper/more.txt', 'more');
  const link = (target, name) => fs.symlinkSync(target, path.join(t.root, name));
  link(path.join(t.root, 'docs'), 'inlinkdir');
  link(path.join(t.root, 'a.txt'), 'inlinkfile');
  link(t.outside, 'outlinkdir');
  link(path.join(t.outside, 'secret.txt'), 'outlinkfile');
  link(path.join(t.root, 'nowhere'), 'dangling');
  link(path.join(t.root, 'loop'), 'loop');
  link(t.root, 'docs/toroot');
}

describe('readDirectory', () => {
  test('F2: lists every file and folder, sorted, with the stated fields', async () => {
    const t = setup();
    fillTree(t);
    const listing = await t.files.readDirectory(String(ID));
    expect(Object.keys(listing).sort()).toEqual(['complete', 'entries', 'errors']);
    expect(listing.complete).toBe(true);
    expect(listing.errors).toEqual([]);
    expect(paths(listing)).toEqual(PLAIN_PATHS);
    for (const e of listing.entries) {
      expect(Object.keys(e).sort()).toEqual(ENTRY_KEYS);
      const st = fs.lstatSync(path.join(t.root, e.relativePath));
      expect(e.name).toBe(path.posix.basename(e.relativePath));
      expect(e.isDirectory).toBe(st.isDirectory());
      expect(e.size).toBe(st.size);
      expect(e.modified).toBe(st.mtimeMs);
      expect(e.created).toBe(st.birthtimeMs);
      expect(e.link).toBe(false);
      expect(e.neverBackedUp).toBe(IGNORED.includes(e.name));
    }
  });

  notWindows('F2: special files, names the server refuses and files below ignored folders are not backed up',
    async () => {
      const t = setup();
      write(t.root, '~$dir/inner.txt', 'x');
      write(t.root, 'back\\slash', 'x');
      const server = net.createServer();
      sockets.push(server);
      await new Promise((r) => server.listen(path.join(t.root, 's.sock'), r));
      const entries = byName(await t.files.readDirectory(ID));
      for (const rel of ['~$dir', '~$dir/inner.txt', 'back\\slash', 's.sock']) {
        expect(flags(entries.get(rel))).toEqual({ link: false, neverBackedUp: true });
      }
    });

  notWindows('F2: links inside the folder are listed, and are never backed up', async () => {
    const t = setup();
    fillTree(t);
    addLinks(t);
    const listing = await t.files.readDirectory(ID);
    const entries = byName(listing);
    expect(entries.get('inlinkdir')).toMatchObject({ isDirectory: true, ...LINKED });
    expect(entries.get('inlinkdir/b.txt')).toMatchObject({ isDirectory: false, size: 2, ...LINKED });
    expect(flags(entries.get('docs'))).toEqual(PLAIN);
    expect(flags(entries.get('docs/b.txt'))).toEqual(PLAIN);
    expect(entries.get('inlinkfile')).toMatchObject({ isDirectory: false, size: 5, ...LINKED });
    // A link to a parent folder is listed but not entered.
    expect(entries.get('docs/toroot')).toMatchObject({ isDirectory: true, ...LINKED });
    expect(paths(listing).filter((p) => p.includes('toroot/'))).toEqual([]);
    expect(entries.has('dangling')).toBe(false);
    expect(entries.has('loop')).toBe(false);
    expect(listing.complete).toBe(true);
    expect(listing.errors).toEqual([]);
  });

  notWindows('F2: a link to outside the folder shows only the link, and its target is not read', async () => {
    const touched = [];
    const record = (name) => async (p, ...rest) => {
      touched.push(String(p));
      return fs.promises[name](p, ...rest);
    };
    const t = setup({ fs: fsWith({ stat: record('stat'), readdir: record('readdir'), opendir: record('opendir') }) });
    fillTree(t);
    addLinks(t);
    const listing = await t.files.readDirectory(ID);
    const entries = byName(listing);
    expect(entries.get('outlinkdir')).toMatchObject({ isDirectory: false, size: 0, ...LINKED });
    expect(entries.get('outlinkfile')).toMatchObject({ isDirectory: false, size: 0, ...LINKED });
    expect(paths(listing).filter((p) => p.startsWith('outlinkdir/'))).toEqual([]);
    expect(JSON.stringify(listing)).not.toMatch(/secret\.txt|more\.txt|deeper/);
    const realRoot = fs.realpathSync(t.root);
    const forbidden = [
      fs.realpathSync(t.outside), t.outside,
      path.join(realRoot, 'outlinkdir'), path.join(realRoot, 'outlinkfile'),
    ];
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.filter((p) => forbidden.some((f) => p === f || p.startsWith(f + path.sep)))).toEqual([]);
  });

  test.each([
    ['a missing root', (t) => fs.rmSync(t.root, { recursive: true })],
    ['a root that is a file', (t) => { fs.rmSync(t.root, { recursive: true }); fs.writeFileSync(t.root, 'x'); }],
  ])('F2: %s is unavailable, never an empty list', async (_label, change) => {
    const t = setup();
    change(t);
    await expect(t.files.readDirectory(ID)).rejects.toMatchObject(appError('unavailable'));
  });

  test('F2: a folder that cannot be read stays listed, with an error and complete false', async () => {
    const t = setup({
      fs: fsWith({
        readdir: async (p, ...rest) => {
          if (path.basename(String(p)) === 'docs') throw fsError('EACCES');
          return fs.promises.readdir(p, ...rest);
        },
      }),
    });
    fillTree(t);
    const listing = await t.files.readDirectory(ID);
    expect(paths(listing)).toEqual(PLAIN_PATHS.filter((p) => p !== 'docs/b.txt'));
    expect(listing.errors).toEqual([{ path: 'docs', code: 'EACCES' }]);
    expect(listing.complete).toBe(false);
  });

  test('F2: an entry that cannot be examined gives an error and complete false', async () => {
    const t = setup({
      fs: fsWith({
        lstat: async (p, ...rest) => {
          if (path.basename(String(p)) === 'b.txt') throw fsError('EPERM');
          return fs.promises.lstat(p, ...rest);
        },
      }),
    });
    fillTree(t);
    const listing = await t.files.readDirectory(ID);
    expect(paths(listing)).toEqual(PLAIN_PATHS.filter((p) => p !== 'docs/b.txt'));
    expect(listing.errors).toEqual([{ path: 'docs/b.txt', code: 'EPERM' }]);
    expect(listing.complete).toBe(false);
  });

  notWindows('F2: over the linked-entry limit, the list is incomplete and keeps every entry that is no link',
    async () => {
      expect(MAX_LINKED_ENTRIES).toBe(10000);
      const t = setup({ maxLinkedEntries: 1 });
      fillTree(t);
      // Only working links, so any readdir order lists exactly one.
      fs.symlinkSync(path.join(t.root, 'docs'), path.join(t.root, 'inlinkdir'));
      fs.symlinkSync(path.join(t.root, 'a.txt'), path.join(t.root, 'inlinkfile'));
      const listing = await t.files.readDirectory(ID);
      expect(listing.complete).toBe(false);
      expect(listing.entries.filter((e) => !e.link).map((e) => e.relativePath)).toEqual(PLAIN_PATHS);
      expect(listing.entries.filter((e) => e.link)).toHaveLength(1);
    });

  notWindows('F9: a folder that becomes a link to outside during the walk is not entered', async () => {
    let swapped = false;
    const read = [];
    let t;
    const record = (name) => async (p, ...rest) => {
      read.push(String(p));
      return fs.promises[name](p, ...rest);
    };
    const injected = fsWith({
      readdir: record('readdir'),
      opendir: record('opendir'),
      lstat: async (p, ...rest) => {
        const st = await fs.promises.lstat(p, ...rest);
        if (!swapped && String(p) === path.join(fs.realpathSync(t.root), 'sub')) {
          swapped = true;
          fs.renameSync(path.join(t.root, 'sub'), path.join(t.base, 'moved-sub'));
          fs.symlinkSync(t.outside, path.join(t.root, 'sub'));
        }
        return st;
      },
    });
    t = setup({ fs: injected });
    write(t.root, 'sub/inner.txt', 'x');
    write(t.outside, 'secret.txt', 'secret');
    const listing = await t.files.readDirectory(ID);
    expect(swapped).toBe(true);
    expect(paths(listing)).toEqual(['sub']);
    expect(listing.errors).toEqual([{ path: 'sub', code: 'outside_root' }]);
    expect(listing.complete).toBe(false);
    const forbidden = [path.join(fs.realpathSync(t.base), 'root', 'sub'), fs.realpathSync(t.outside)];
    expect(read.length).toBeGreaterThan(0);
    expect(read.filter((p) => forbidden.some((f) => p === f || p.startsWith(f + path.sep)))).toEqual([]);
  });
});

describe('watch', () => {
  function watching() {
    const watchers = [];
    const watch = jest.fn((root, options, listener) => {
      const watcher = new EventEmitter();
      watcher.close = jest.fn();
      watchers.push({ root, options, listener, watcher });
      return watcher;
    });
    const t = setup({ fs: { ...fs, watch } });
    t.folders['8'] = { localPath: t.outside };
    return { ...t, watch, watchers };
  }

  const changed = (id) => [EVENTS.DIRECTORY_CHANGED, { folderId: id }];

  test('F3: watches the linked root and sends changes with the numeric ID', async () => {
    const t = watching();
    await run(() => t.files.watch(String(ID)));
    expect(t.watch).toHaveBeenCalledTimes(1);
    expect(t.watchers[0].root).toBe(t.root);
    expect(t.watchers[0].options).toEqual({ persistent: false, recursive: true });
    expect(t.send).not.toHaveBeenCalled();
    t.watchers[0].listener('change', 'a.txt');
    expect(t.send.mock.calls).toStrictEqual([changed(7)]);
  });

  test('F3: a new watch closes the old one, and the old one sends nothing', async () => {
    const t = watching();
    await run(() => t.files.watch(7));
    await run(() => t.files.watch(8));
    const [a, b] = t.watchers;
    expect(a.watcher.close).toHaveBeenCalledTimes(1);
    expect(b.watcher.close).not.toHaveBeenCalled();
    a.listener('change', 'x');
    a.watcher.emit('error', new Error('late'));
    expect(t.send).not.toHaveBeenCalled();
    b.listener('change', 'x');
    expect(t.send.mock.calls).toStrictEqual([changed(8)]);
    // The late error of the old watcher did not drop the new one.
    t.files.unwatch();
    expect(b.watcher.close).toHaveBeenCalled();
  });

  test('F3: unwatch closes, ignores errors, and nothing more is sent', async () => {
    const t = watching();
    expect(() => t.files.unwatch()).not.toThrow();
    await run(() => t.files.watch(7));
    t.watchers[0].watcher.close.mockImplementation(() => { throw new Error('closed'); });
    expect(() => t.files.unwatch()).not.toThrow();
    expect(t.watchers[0].watcher.close).toHaveBeenCalled();
    t.watchers[0].listener('change', 'x');
    expect(t.send).not.toHaveBeenCalled();
  });

  test('F3: unwatchFolder closes only the watcher of that folder', async () => {
    const t = watching();
    await run(() => t.files.watch(7));
    t.files.unwatchFolder(8);
    t.files.unwatchFolder('nope');
    expect(t.watchers[0].watcher.close).not.toHaveBeenCalled();
    t.files.unwatchFolder('7');
    expect(t.watchers[0].watcher.close).toHaveBeenCalledTimes(1);
  });

  test('F3: a watch that throws gives watch_failed, with the old watcher closed', async () => {
    const t = watching();
    await run(() => t.files.watch(7));
    t.watch.mockImplementationOnce(() => { throw fsError('ENOSPC'); });
    await expect(run(() => t.files.watch(8))).rejects.toMatchObject(appError('watch_failed'));
    expect(t.watchers[0].watcher.close).toHaveBeenCalled();
  });

  test('F3: a watcher error closes it and sends the failed event once', async () => {
    const t = watching();
    await run(() => t.files.watch(7));
    const [{ watcher, listener }] = t.watchers;
    watcher.emit('error', new Error('gone'));
    expect(watcher.close).toHaveBeenCalled();
    watcher.emit('error', new Error('again'));
    listener('change', 'x');
    expect(t.send.mock.calls).toStrictEqual([[EVENTS.DIRECTORY_WATCH_FAILED, { folderId: 7 }]]);
  });
});

const READERS = ['openFile', 'readPreview'];

describe('openFile and readPreview refuse paths', () => {
  function tree(deps) {
    const t = setup(deps);
    write(t.root, 'a.txt', 'a');
    fs.mkdirSync(path.join(t.root, 'dir.txt'));
    write(t.outside, 'o.txt', 'outside');
    write(t.base, 'x', 'above the root');
    return t;
  }

  async function refused(t, rel, code) {
    for (const name of READERS) {
      await expect(t.files[name](ID, rel)).rejects.toMatchObject(appError(code));
    }
    expect(t.shell.openPath).not.toHaveBeenCalled();
    expect(t.shell.openExternal).not.toHaveBeenCalled();
  }

  test.each([
    ['../x', 'unsupported_path'],
    ['/etc/passwd', 'unsupported_path'],
    ['', 'unsupported_path'],
    [undefined, 'unsupported_path'],
    [['a.txt'], 'unsupported_path'],
    ['dir.txt', 'local_not_file'],
    ['a.txt/b.txt', 'local_not_file'],
    ['nope.txt', 'local_missing'],
  ])('F4: the path %j gives %s', async (rel, code) => {
    await refused(tree(), rel, code);
  });

  notWindows.each([
    ['a link to an outside file', 'out.txt', 'symlink_target', (t) => path.join(t.outside, 'o.txt')],
    ['a link to an inside file', 'in.txt', 'symlink_target', (t) => path.join(t.root, 'a.txt')],
  ])('F4: %s is refused', async (_label, rel, code, target) => {
    const t = tree();
    fs.symlinkSync(target(t), path.join(t.root, rel));
    await refused(t, rel, code);
  });

  notWindows('F4: a file below a link to an outside folder is outside_root', async () => {
    const t = tree();
    fs.symlinkSync(t.outside, path.join(t.root, 'outdir'));
    await refused(t, 'outdir/o.txt', 'outside_root');
  });

  notWindows('F8: a file below a link to an inside folder is symlink_target', async () => {
    const t = tree();
    write(t.root, 'real/f.txt', 'x');
    fs.symlinkSync(path.join(t.root, 'real'), path.join(t.root, 'alias'));
    await refused(t, 'alias/f.txt', 'symlink_target');
  });

  notWindows('F8: a link with an openable name to a script is symlink_target', async () => {
    const t = tree();
    write(t.root, 'run.sh', '#!/bin/sh');
    fs.symlinkSync(path.join(t.root, 'run.sh'), path.join(t.root, 'b.txt'));
    await refused(t, 'b.txt', 'symlink_target');
  });

  test('F4: a missing root is root_unavailable', async () => {
    const t = tree();
    fs.rmSync(t.root, { recursive: true });
    await refused(t, 'a.txt', 'root_unavailable');
  });
});

describe('openFile', () => {
  notWindows('F5: a good open calls openPath once, with the real path', async () => {
    const base = makeTmp();
    const real = path.join(base, 'real');
    const alias = path.join(base, 'alias');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias);
    write(real, 'docs/b.txt', 'x');
    const t = setup({ root: alias });
    await t.files.openFile(ID, 'docs/b.txt');
    expect(t.shell.openPath.mock.calls).toEqual([[fs.realpathSync(path.join(real, 'docs/b.txt'))]]);
    expect(t.shell.openExternal).not.toHaveBeenCalled();
  });

  test.each([
    ['returns a message', async () => 'no program for /home/u/secret'],
    ['rejects', async () => { throw new Error('/home/u/secret'); }],
  ])('F5: when openPath %s, the code is open_failed and the text is not passed on', async (_label, impl) => {
    const t = setup();
    write(t.root, 'a.txt', 'x');
    t.shell.openPath.mockImplementation(impl);
    const err = await t.files.openFile(ID, 'a.txt').then(() => null, (e) => e);
    expect(err).toMatchObject(appError('open_failed'));
    expect(JSON.stringify({ ...err, message: err.message })).not.toContain('secret');
  });

  async function blocked(t, rel, code = 'blocked_type') {
    await expect(t.files.openFile(ID, rel)).rejects.toMatchObject(appError(code));
    expect(t.shell.openPath).not.toHaveBeenCalled();
    expect(t.shell.openExternal).not.toHaveBeenCalled();
  }

  test('F8: an executable file with no extension is blocked', async () => {
    const t = setup();
    fs.chmodSync(write(t.root, 'tool', '#!/bin/sh'), 0o755);
    await blocked(t, 'tool');
  });

  test.each(['x.exe', 'run.sh', 'page.html', 'a.pdf.exe'])('F8: %s is blocked', async (name) => {
    const t = setup();
    write(t.root, name, 'x');
    await blocked(t, name);
  });

  test('F8: the program inside an app bundle is blocked, and the bundle is not a file', async () => {
    const t = setup();
    fs.chmodSync(write(t.root, 'T.app/Contents/MacOS/T', 'x'), 0o755);
    await blocked(t, 'T.app/Contents/MacOS/T');
    await blocked(t, 'T.app', 'local_not_file');
  });

  test('F8: a real path with a blocked type is refused', async () => {
    let requested;
    const t = setup({
      fs: fsWith({
        realpath: async (p, ...rest) => (String(p) === requested
          ? path.join(path.dirname(requested), 'R~1.docm')
          : fs.promises.realpath(p, ...rest)),
      }),
    });
    requested = write(t.root, 'r.doc', 'x');
    await blocked(t, 'r.doc');
  });

  test('a real path that cannot be resolved is read_failed', async () => {
    let requested;
    const t = setup({
      fs: fsWith({
        realpath: async (p, ...rest) => {
          if (String(p) === requested) throw fsError('EIO');
          return fs.promises.realpath(p, ...rest);
        },
      }),
    });
    requested = write(t.root, 'a.txt', 'x');
    await blocked(t, 'a.txt', 'read_failed');
  });
});

describe('isOpenableName', () => {
  test.each([
    'a.exe', 'a.bat', 'a.cmd', 'a.ps1', 'a.lnk', 'a.com', 'a.scr', 'a.msi', 'a.vbs', 'a.js', 'a.jar', 'a.hta',
    'a.reg', 'a.url', 'a.sh', 'a.py', 'a.command', 'a.desktop', 'a.pkg', 'a.dmg', 'a.iso', 'a.html', 'a.svg',
    'a.docm', 'a.xlsm', 'a.pptm', 'a.xll', 'A.EXE', 'a.pdf.exe',
    'run', '.bashrc', '.txt', 'a.', 'a.txt.', 'a.txt ', 'a.exe.', 'a.mKv',
  ])('F7: %j is not openable', (name) => {
    expect(isOpenableName(name)).toBe(false);
  });

  test.each(['a.txt', 'A.PDF', 'setup.exe.txt', 'photo.JPG', 'r.docx', 'x.zip', 'a.mKv'])(
    'F7: %j is openable', (name) => {
      expect(isOpenableName(name)).toBe(true);
    });

  test.each([undefined, null, 5, {}, ['a.txt']])('F7: the non-string %j is not openable', (name) => {
    expect(isOpenableName(name)).toBe(false);
  });

  test('F7: every listed extension is openable', () => {
    for (const ext of OPENABLE_EXTENSIONS) expect(isOpenableName('f.' + ext)).toBe(true);
  });
});

describe('readPreview', () => {
  const asBuffer = (value) => {
    expect(Object.prototype.toString.call(value)).toBe('[object ArrayBuffer]');
    return Buffer.from(value);
  };

  test.each([
    ['binary bytes', Buffer.from([0, 255, 1, 0, 13, 10, 128])],
    ['an empty file', Buffer.alloc(0)],
  ])('F6: returns exactly the bytes of %s', async (_label, data) => {
    const t = setup();
    write(t.root, 'a.bin', data);
    const value = await t.files.readPreview(ID, 'a.bin');
    expect(value.byteLength).toBe(data.length);
    expect(asBuffer(value).equals(data)).toBe(true);
  });

  test('a preview does not use the open type list and opens nothing', async () => {
    const t = setup();
    write(t.root, 'run.sh', 'echo');
    expect(asBuffer(await t.files.readPreview(ID, 'run.sh')).toString()).toBe('echo');
    expect(t.shell.openPath).not.toHaveBeenCalled();
  });

  test('F6: a file of exactly the limit is read', async () => {
    expect(MAX_LOCAL_PREVIEW_BYTES).toBe(50 * 1024 * 1024);
    const t = setup();
    fs.truncateSync(write(t.root, 'big', ''), MAX_LOCAL_PREVIEW_BYTES);
    const value = await t.files.readPreview(ID, 'big');
    expect(value.byteLength).toBe(MAX_LOCAL_PREVIEW_BYTES);
  });

  test('F6: a file over the limit gives too_large with its size', async () => {
    const t = setup();
    fs.truncateSync(write(t.root, 'big', ''), MAX_LOCAL_PREVIEW_BYTES + 1);
    await expect(t.files.readPreview(ID, 'big'))
      .rejects.toMatchObject(appError('too_large', { size: MAX_LOCAL_PREVIEW_BYTES + 1 }));
  });

  /** fs whose file handles read at most 3 bytes per call, and stop after `limit` bytes. */
  function shortReads(seen, limit = Infinity) {
    return fsWith({
      open: async (p, flagsArg, ...rest) => {
        seen.flags = flagsArg;
        const handle = await fs.promises.open(p, flagsArg, ...rest);
        let total = 0;
        seen.close = jest.fn(() => handle.close());
        return {
          stat: (...args) => handle.stat(...args),
          read: async (buffer, offset, length, position) => {
            const o = ArrayBuffer.isView(buffer) ? { buffer, offset, length, position } : buffer;
            const n = Math.min(o.length, 3, limit - total);
            if (n <= 0) return { bytesRead: 0, buffer: o.buffer };
            const result = await handle.read(o.buffer, o.offset || 0, n, o.position);
            total += result.bytesRead;
            return result;
          },
          close: seen.close,
        };
      },
    });
  }

  test('short reads give the whole file, with a no-follow open that is closed', async () => {
    const seen = {};
    const t = setup({ fs: shortReads(seen) });
    write(t.root, 'a.txt', '0123456789');
    expect(asBuffer(await t.files.readPreview(ID, 'a.txt')).toString()).toBe('0123456789');
    if (!onWindows) expect(seen.flags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
    expect(seen.close).toHaveBeenCalledTimes(1);
  });

  test('a file that shrinks during the read gives only the bytes that were read', async () => {
    const seen = {};
    const t = setup({ fs: shortReads(seen, 4) });
    write(t.root, 'a.txt', '0123456789');
    const value = await t.files.readPreview(ID, 'a.txt');
    expect(value.byteLength).toBe(4);
    expect(asBuffer(value).toString()).toBe('0123');
    expect(seen.close).toHaveBeenCalledTimes(1);
  });

  test('an open error is read_failed', async () => {
    const t = setup({ fs: fsWith({ open: async () => { throw fsError('EACCES'); } }) });
    write(t.root, 'a.txt', 'x');
    await expect(t.files.readPreview(ID, 'a.txt')).rejects.toMatchObject(appError('read_failed'));
  });

  test('a read error is read_failed, and the file is closed', async () => {
    const close = jest.fn(async () => {});
    const t = setup({
      fs: fsWith({
        open: async () => ({
          stat: async () => ({ isFile: () => true, size: 5 }),
          read: async () => { throw fsError('EIO'); },
          close,
        }),
      }),
    });
    write(t.root, 'a.txt', 'hello');
    await expect(t.files.readPreview(ID, 'a.txt')).rejects.toMatchObject(appError('read_failed'));
    expect(close).toHaveBeenCalledTimes(1);
  });
});
