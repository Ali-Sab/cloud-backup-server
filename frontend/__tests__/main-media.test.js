/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  SCHEME, MAX_CLOUD_MEDIA_BYTES, MEDIA_TYPES, registerMediaScheme, createMediaStore,
} = require('../src/main/media');
const { createLocalFiles } = require('../src/main/local-files');
const { AppError } = require('../src/main/errors');
const { makeTmp, cleanupTmp, write, listTree, delay, deferred, waitFor, onWindows } = require('./helpers/tmp');

afterEach(() => cleanupTmp());

const notWindows = onWindows ? test.skip : test;
const ID = 7;
const MiB = 1024 * 1024;
const URL_PATTERN = /^cbmedia:\/\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const appError = (code, extra = {}) => ({ name: 'AppError', code, ...extra });

/** Bytes with no short period, so a wrong offset or a repeated chunk shows. */
const noise = (size) => crypto.randomBytes(size);

/**
 * A store over the real local-files module. `open` counts the handles that are
 * open at this moment, so a test can see that none stays open between reads.
 */
function setup({ saveServerPreview, ...deps } = {}) {
  const base = makeTmp();
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  const dir = path.join(base, 'userdata', 'media-tmp');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const folders = Object.assign(Object.create(null), { [ID]: { localPath: root } });
  const real = createLocalFiles({ getConfig: () => ({ folders }), shell: {} });
  const handles = { open: 0, opens: 0 };
  const localFiles = {
    ...real,
    openHandle: async (...args) => {
      const h = await real.openHandle(...args);
      handles.open += 1;
      handles.opens += 1;
      const close = h.fh.close.bind(h.fh);
      h.fh.close = async () => {
        handles.open -= 1;
        return close();
      };
      return h;
    },
  };
  const engine = {
    saveServerPreview: jest.fn(saveServerPreview || (async ({ dest }) => {
      fs.writeFileSync(dest, 'cloud video bytes', { flag: 'wx' });
      return { size: 17 };
    })),
  };
  const store = createMediaStore({ localFiles, engine, dir, ...deps });
  const get = (url, init) => store.handle(new Request(url, init));
  const range = (url, value) => get(url, { headers: { range: value } });
  const local = (rel, extra = {}) => store.open({ folderId: ID, path: rel, source: 'local', ...extra });
  const cloud = (rel, extra = {}) => store.open({ folderId: ID, path: rel, source: 'cloud', ...extra });
  return { base, root, outside, dir, folders, handles, engine, store, get, range, local, cloud };
}

const bytesOf = async (response) => Buffer.from(await response.arrayBuffer());
const leftovers = (t) => (fs.existsSync(t.dir) ? listTree(t.dir) : []);

async function expectGone(t, url) {
  const response = await t.get(url);
  expect(response.status).toBe(404);
  expect(await response.text()).toBe('');
}

/** Reads the rest of a body; resolves with the bytes or rejects with the stream error. */
async function drain(reader) {
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts);
    parts.push(Buffer.from(value));
  }
}

describe('constants and the scheme', () => {
  test('exports the scheme, the cloud limit and the media types', () => {
    expect(SCHEME).toBe('cbmedia');
    expect(MAX_CLOUD_MEDIA_BYTES).toBe(500 * MiB);
    expect(MEDIA_TYPES).toEqual({ mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime' });
    expect(Object.isFrozen(MEDIA_TYPES)).toBe(true);
  });

  test('registerMediaScheme passes exactly the three privileges', () => {
    const protocol = { registerSchemesAsPrivileged: jest.fn() };
    registerMediaScheme(protocol);
    expect(protocol.registerSchemesAsPrivileged.mock.calls).toStrictEqual([
      [[{ scheme: 'cbmedia', privileges: { standard: true, secure: true, stream: true } }]],
    ]);
  });
});

describe('local files', () => {
  test.each([
    ['clip.mov', 'video/quicktime'],
    ['clip.mp4', 'video/mp4'],
    ['clip.m4v', 'video/mp4'],
    ['Live/IMG 1.JPG.MOV', 'video/quicktime'],
  ])('%s is served whole as %s', async (rel, type) => {
    const t = setup();
    const data = noise(1000);
    write(t.root, rel, data);
    const { url } = await t.local(rel);
    expect(url).toMatch(URL_PATTERN);
    const response = await t.get(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(type);
    expect(response.headers.get('content-length')).toBe('1000');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-range')).toBeNull();
    expect((await bytesOf(response)).equals(data)).toBe(true);
    expect(t.handles.open).toBe(0);
    expect(t.engine.saveServerPreview).not.toHaveBeenCalled();
    expect(leftovers(t)).toEqual([]);
  });

  test('a null versionId is allowed, and the address uses randomId', async () => {
    const id = '01234567-89ab-cdef-0123-456789abcdef';
    const t = setup({ randomId: () => id });
    write(t.root, 'a.mp4', 'x');
    await expect(t.local('a.mp4', { versionId: null })).resolves.toStrictEqual({ url: 'cbmedia://media/' + id });
  });

  test('two opens give two addresses, and closing one keeps the other', async () => {
    const t = setup();
    write(t.root, 'a.mp4', 'aaaa');
    const first = await t.local('a.mp4');
    const second = await t.local('a.mp4');
    expect(first.url).not.toBe(second.url);
    await t.store.close(first.url);
    await expectGone(t, first.url);
    expect((await t.get(second.url)).status).toBe(200);
  });

  test('a file of 2.5 MiB reads back exactly, in several chunks with no handle kept open', async () => {
    const t = setup();
    const data = noise(2.5 * MiB);
    write(t.root, 'big.mp4', data);
    const { url } = await t.local('big.mp4');
    const before = t.handles.opens;
    const response = await t.get(url);
    expect((await bytesOf(response)).equals(data)).toBe(true);
    // One open for the size, then one for each of the three chunks.
    expect(t.handles.opens - before).toBeGreaterThanOrEqual(4);
    expect(t.handles.open).toBe(0);
  });

  test('a body that is read in part leaves no handle open', async () => {
    const t = setup();
    write(t.root, 'big.mp4', noise(5 * MiB));
    const { url } = await t.local('big.mp4');
    const reader = (await t.get(url)).body.getReader();
    const first = await reader.read();
    expect(first.value.byteLength).toBeLessThanOrEqual(MiB);
    await delay(50);
    expect(t.handles.open).toBe(0);
    await reader.cancel();
    expect(t.handles.open).toBe(0);
  });

  test.each([
    ['bytes=5-', 5, 99],
    ['bytes=5-9', 5, 9],
    ['bytes=0-0', 0, 0],
    ['bytes=99-', 99, 99],
    ['bytes=90-5000', 90, 99],
  ])('the range %s gives 206 with those bytes', async (value, start, end) => {
    const t = setup();
    const data = noise(100);
    write(t.root, 'a.mp4', data);
    const { url } = await t.local('a.mp4');
    const response = await t.range(url, value);
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes ${start}-${end}/100`);
    expect(response.headers.get('content-length')).toBe(String(end - start + 1));
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect((await bytesOf(response)).equals(data.subarray(start, end + 1))).toBe(true);
  });

  test('a range across chunk borders gives exactly those bytes', async () => {
    const t = setup();
    const data = noise(3 * MiB);
    write(t.root, 'big.mov', data);
    const { url } = await t.local('big.mov');
    const response = await t.range(url, `bytes=${MiB - 3}-${2 * MiB + 3}`);
    expect(response.status).toBe(206);
    expect((await bytesOf(response)).equals(data.subarray(MiB - 3, 2 * MiB + 4))).toBe(true);
  });

  test.each(['bytes=100-', 'bytes=500-600', 'bytes=9-5'])('the range %s gives 416', async (value) => {
    const t = setup();
    write(t.root, 'a.mp4', noise(100));
    const { url } = await t.local('a.mp4');
    const response = await t.range(url, value);
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe('bytes */100');
    expect(await response.text()).toBe('');
  });

  test.each(['bytes=-5', 'bytes=0-1,3-4', 'items=0-1'])('the range %s is ignored', async (value) => {
    const t = setup();
    write(t.root, 'a.mp4', 'abcdefgh');
    const { url } = await t.local('a.mp4');
    const response = await t.range(url, value);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('abcdefgh');
  });

  test('an empty file gives 200 with no body', async () => {
    const t = setup();
    write(t.root, 'a.mp4', '');
    const { url } = await t.local('a.mp4');
    const response = await t.get(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('0');
    expect(response.body).toBeNull();
  });

  test('a file of 60 MiB opens: the local preview limit does not apply', async () => {
    const t = setup();
    const file = write(t.root, 'long.mp4', '');
    fs.truncateSync(file, 60 * MiB);
    const { url } = await t.local('long.mp4');
    const response = await t.range(url, `bytes=${60 * MiB - 4}-`);
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes ${60 * MiB - 4}-${60 * MiB - 1}/${60 * MiB}`);
    expect((await bytesOf(response)).equals(Buffer.alloc(4))).toBe(true);
  });
});

describe('what open refuses', () => {
  test.each([
    'a.txt', 'a.jpg', 'a.webm', 'noextension', 'a.mp4.exe', 'a.constructor', 'a.toString', 'a.__proto__',
  ])('the type of %s is blocked_type', async (rel) => {
    const t = setup();
    write(t.root, rel, 'x');
    await expect(t.local(rel)).rejects.toMatchObject(appError('blocked_type'));
    await expect(t.cloud(rel)).rejects.toMatchObject(appError('blocked_type'));
    expect(t.engine.saveServerPreview).not.toHaveBeenCalled();
    expect(leftovers(t)).toEqual([]);
  });

  test.each([
    ['no source', { folderId: ID, path: 'a.mp4' }],
    ['a bad source', { folderId: ID, path: 'a.mp4', source: 'remote' }],
    ['a source of another type', { folderId: ID, path: 'a.mp4', source: ['local'] }],
    ['no path', { folderId: ID, source: 'local' }],
    ['a path that is not a string', { folderId: ID, path: ['a.mp4'], source: 'cloud' }],
    ['local with a versionId', { folderId: ID, path: 'a.mp4', source: 'local', versionId: 3 }],
    ['local with the versionId 0', { folderId: ID, path: 'a.mp4', source: 'local', versionId: 0 }],
  ])('%s is invalid_argument', async (_label, arg) => {
    const t = setup();
    write(t.root, 'a.mp4', 'x');
    await expect(t.store.open(arg)).rejects.toMatchObject(appError('invalid_argument'));
    expect(t.engine.saveServerPreview).not.toHaveBeenCalled();
    expect(t.handles.opens).toBe(0);
  });

  test.each([
    ['../x.mp4', 'unsupported_path'],
    ['/etc/x.mp4', 'unsupported_path'],
    ['nope.mp4', 'local_missing'],
    ['dir.mp4', 'local_not_file'],
  ])('the local path %s gives %s', async (rel, code) => {
    const t = setup();
    fs.mkdirSync(path.join(t.root, 'dir.mp4'));
    write(t.base, 'x.mp4', 'above the root');
    await expect(t.local(rel)).rejects.toMatchObject(appError(code));
  });

  test('a folder with no link is not_linked', async () => {
    const t = setup();
    await expect(t.store.open({ folderId: 8, path: 'a.mp4', source: 'local' }))
      .rejects.toMatchObject(appError('not_linked'));
  });

  notWindows('a link to a file outside the root is refused', async () => {
    const t = setup();
    write(t.outside, 'o.mp4', 'outside');
    fs.symlinkSync(path.join(t.outside, 'o.mp4'), path.join(t.root, 'out.mp4'));
    await expect(t.local('out.mp4')).rejects.toMatchObject(appError('symlink_target'));
  });

  notWindows('a file below a link to an outside folder is outside_root', async () => {
    const t = setup();
    write(t.outside, 'o.mp4', 'outside');
    fs.symlinkSync(t.outside, path.join(t.root, 'outdir'));
    await expect(t.local('outdir/o.mp4')).rejects.toMatchObject(appError('outside_root'));
  });
});

describe('each read checks the local path again', () => {
  notWindows('a file replaced by a link after open gives 404 and no bytes', async () => {
    const t = setup();
    write(t.root, 'a.mp4', 'inside');
    write(t.outside, 'secret.mp4', 'SECRET');
    const { url } = await t.local('a.mp4');
    fs.rmSync(path.join(t.root, 'a.mp4'));
    fs.symlinkSync(path.join(t.outside, 'secret.mp4'), path.join(t.root, 'a.mp4'));
    await expectGone(t, url);
  });

  notWindows('a file replaced by a link during a stream fails the stream', async () => {
    const t = setup();
    write(t.root, 'a.mp4', Buffer.alloc(5 * MiB, 'i'));
    write(t.outside, 'secret.mp4', Buffer.alloc(5 * MiB, 'S'));
    const { url } = await t.local('a.mp4');
    const reader = (await t.get(url)).body.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value).includes('S')).toBe(false);
    fs.rmSync(path.join(t.root, 'a.mp4'));
    fs.symlinkSync(path.join(t.outside, 'secret.mp4'), path.join(t.root, 'a.mp4'));
    await expect(drain(reader)).rejects.toBeTruthy();
  });

  test('a file that shrinks during a stream fails the stream', async () => {
    const t = setup();
    const file = write(t.root, 'a.mp4', noise(5 * MiB));
    const { url } = await t.local('a.mp4');
    const reader = (await t.get(url)).body.getReader();
    await reader.read();
    fs.truncateSync(file, 10);
    await expect(drain(reader)).rejects.toBeTruthy();
    expect(t.handles.open).toBe(0);
  });

  test('close during a stream fails the stream', async () => {
    const t = setup();
    write(t.root, 'a.mp4', noise(5 * MiB));
    const { url } = await t.local('a.mp4');
    const reader = (await t.get(url)).body.getReader();
    await reader.read();
    await t.store.close(url);
    await expect(drain(reader)).rejects.toBeTruthy();
  });

  test('a folder that is unlinked after open gives 404', async () => {
    const t = setup();
    write(t.root, 'a.mp4', 'x');
    const { url } = await t.local('a.mp4');
    delete t.folders[ID];
    await expectGone(t, url);
  });

  test('a removed file gives 404 with no path in the response', async () => {
    const t = setup();
    write(t.root, 'a.mp4', 'x');
    const { url } = await t.local('a.mp4');
    fs.rmSync(path.join(t.root, 'a.mp4'));
    const response = await t.get(url);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
    expect(JSON.stringify([...response.headers])).not.toContain('a.mp4');
    expect(response.statusText).not.toContain(t.root);
  });
});

describe('requests and close', () => {
  async function opened() {
    const t = setup();
    write(t.root, 'a.mp4', 'abc');
    const { url } = await t.local('a.mp4');
    return { ...t, url };
  }

  test('an unknown token, another host and an extra path are 404', async () => {
    const t = await opened();
    const token = t.url.slice('cbmedia://media/'.length);
    for (const url of [
      'cbmedia://media/00000000-0000-0000-0000-000000000000',
      'cbmedia://media/',
      'cbmedia://other/' + token,
      'cbmedia://media/x/' + token,
      'cbmedia://media/__proto__',
    ]) {
      expect([url, (await t.get(url)).status]).toEqual([url, 404]);
    }
  });

  test.each(['POST', 'HEAD', 'PUT', 'DELETE'])('%s is 405', async (method) => {
    const t = await opened();
    expect((await t.get(t.url, { method })).status).toBe(405);
  });

  test('after close, the same address gives 404', async () => {
    const t = await opened();
    await t.store.close(t.url);
    await expectGone(t, t.url);
    await t.store.close(t.url);
  });

  test('close ignores junk and other forms of the address', async () => {
    const t = await opened();
    const token = t.url.slice('cbmedia://media/'.length);
    for (const junk of [
      undefined, null, 5, {}, [t.url], '', 'junk', token, 'file://media/' + token, 'cbmedia://other/' + token,
      t.url + '/', t.url + '?x', 'x' + t.url, 'cbmedia://media/00000000-0000-0000-0000-000000000000',
    ]) {
      await expect(t.store.close(junk)).resolves.toBeUndefined();
    }
    expect((await t.get(t.url)).status).toBe(200);
  });

  test('releaseAll closes every address and keeps the local files', async () => {
    const t = await opened();
    const cloud = await t.cloud('b.mp4');
    await t.store.releaseAll();
    await expectGone(t, t.url);
    await expectGone(t, cloud.url);
    expect(leftovers(t)).toEqual([]);
    expect(fs.readFileSync(path.join(t.root, 'a.mp4'), 'utf8')).toBe('abc');
  });
});

describe('cloud files', () => {
  test('downloads to a private temporary folder, serves it, and close removes it', async () => {
    const t = setup();
    const { url } = await t.cloud('sub/clip.MOV', { versionId: 31 });
    expect(url).toMatch(URL_PATTERN);

    expect(t.engine.saveServerPreview).toHaveBeenCalledTimes(1);
    const [[arg]] = t.engine.saveServerPreview.mock.calls;
    expect(arg).toEqual({
      folderId: ID, path: 'sub/clip.MOV', versionId: 31, maxBytes: MAX_CLOUD_MEDIA_BYTES, dest: arg.dest,
    });
    expect(path.basename(arg.dest)).toBe('clip');
    expect(path.basename(path.dirname(arg.dest)).startsWith('m-')).toBe(true);
    expect(path.dirname(path.dirname(arg.dest))).toBe(t.dir);
    if (!onWindows) expect(fs.statSync(t.dir).mode & 0o777).toBe(0o700);

    const response = await t.get(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('video/quicktime');
    expect(await response.text()).toBe('cloud video bytes');
    const part = await t.range(url, 'bytes=6-10');
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('video');

    await t.store.close(url);
    expect(leftovers(t)).toEqual([]);
    await expectGone(t, url);
  });

  test('works for a folder with no local link', async () => {
    const t = setup();
    delete t.folders[ID];
    const { url } = await t.cloud('clip.mp4');
    expect((await t.get(url)).status).toBe(200);
  });

  test('each open has its own copy, and close removes only that copy', async () => {
    const t = setup();
    const first = await t.cloud('a.mp4');
    const second = await t.cloud('a.mp4');
    expect(fs.readdirSync(t.dir)).toHaveLength(2);
    await t.store.close(first.url);
    expect(fs.readdirSync(t.dir)).toHaveLength(1);
    expect((await t.get(second.url)).status).toBe(200);
  });

  test('a copy that is gone from the disk gives 404', async () => {
    const t = setup();
    const { url } = await t.cloud('a.mp4');
    fs.rmSync(t.dir, { recursive: true, force: true });
    await expectGone(t, url);
  });

  test('too_large rejects with the code and the size, and leaves no folder', async () => {
    const t = setup({ saveServerPreview: async () => ({ error: 'too_large', size: 600 * MiB }) });
    const rejection = t.cloud('a.mp4');
    await expect(rejection).rejects.toBeInstanceOf(AppError);
    await expect(rejection).rejects.toMatchObject(appError('too_large', { size: 600 * MiB }));
    expect(leftovers(t)).toEqual([]);
  });

  test('an engine error with no size rejects with the code only, and removes a partial file', async () => {
    const t = setup({
      saveServerPreview: async ({ dest }) => {
        fs.writeFileSync(dest, 'part');
        return { error: 'download_failed' };
      },
    });
    const error = await t.cloud('a.mp4').then(() => null, (err) => err);
    expect(error).toMatchObject(appError('download_failed'));
    expect(error.size).toBeUndefined();
    expect(leftovers(t)).toEqual([]);
  });

  test('releaseAll during a pending open: the open rejects cancelled and no copy stays', async () => {
    const gate = deferred();
    const t = setup({
      saveServerPreview: async ({ dest }) => {
        await gate.promise;
        fs.writeFileSync(dest, 'late');
        return { size: 4 };
      },
    });
    const pending = t.cloud('a.mp4');
    pending.catch(() => {});
    await waitFor(() => t.engine.saveServerPreview.mock.calls.length === 1);
    await t.store.releaseAll();
    gate.resolve();
    await expect(pending).rejects.toMatchObject(appError('cancelled'));
    expect(leftovers(t)).toEqual([]);

    // A later open works again.
    const { url } = await t.cloud('a.mp4');
    expect(await (await t.get(url)).text()).toBe('late');
  });
});

describe('copies from an earlier run', () => {
  test('are removed when the store is made', () => {
    const base = makeTmp();
    const dir = path.join(base, 'media-tmp');
    write(dir, 'm-old/clip', 'left by a crash');
    write(base, 'config.json', '{}');
    createMediaStore({ localFiles: {}, engine: {}, dir });
    expect(fs.existsSync(path.join(dir, 'm-old'))).toBe(false);
    expect(fs.readFileSync(path.join(base, 'config.json'), 'utf8')).toBe('{}');
  });

  test('a failed removal does not stop the store', () => {
    const rmSync = jest.fn(() => { throw new Error('busy'); });
    expect(() => createMediaStore({
      localFiles: {}, engine: {}, dir: path.join(makeTmp(), 'media-tmp'), fs: { ...fs, rmSync },
    })).not.toThrow();
    expect(rmSync).toHaveBeenCalled();
  });
});
