/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { makeHarness, assertAllServersSafe, SERVER_URL } = require('./helpers/engine-harness');
const {
  FakeServer, header, reply, inBinFolder, notFound, unauthorized, authDown, busy, bodyTimeout, stallUntilAbort,
} = require('./helpers/fake-server');
const {
  cleanupTmp, write, read, listTree, sha256, delay, deferred, waitFor, fsWith, fsError, isRoot, onWindows,
} = require('./helpers/tmp');
const scanner = require('../src/main/scanner');
const { emptyIndex, loadIndex, saveIndex } = require('../src/main/index-cache');
const { TransportError } = require('../src/main/errors');
const { DEFAULT_PREVIEW_BYTES } = require('../src/main/engine');
const { engineSummaryToast } = require('../src/renderer/files');

const testLinks = onWindows ? test.skip : test;
const testLocked = isRoot || onWindows ? test.skip : test;

// Every fake server also checks the request rules after each test.
afterEach(() => {
  try {
    assertAllServersSafe();
  } finally {
    cleanupTmp();
  }
});

const ID = 7;
const MTIME = 1600000000000;
const setMtime = (file, ms = MTIME) => fs.utimesSync(file, new Date(ms), new Date(ms));
const throwTransport = (code, extra) => () => { throw new TransportError(code, extra); };
const engineError = (code, extra = {}) => ({ name: 'EngineError', code, ...extra });
/** Also turns a synchronous throw into a rejection. */
const attempt = async (fn) => fn();
const uploadPaths = (server) => server.of('upload').map((c) => c.query.get('path')).sort();
const byPath = (list) => [...list].sort((a, b) => (a.path < b.path ? -1 : 1));
const phases = (h) => h.emit.mock.calls.map(([e]) => e.phase);

function harnessWith(files, options) {
  const h = makeHarness(options);
  for (const [rel, content] of Object.entries(files)) write(h.root, rel, content);
  return h;
}

/** Writes an index file with the given entries and pending restore markers. */
function seedIndex(h, entries = {}, pendingRestore = {}) {
  const index = emptyIndex();
  index.serverUrl = SERVER_URL;
  index.root = h.root;
  for (const [rel, entry] of Object.entries(entries)) index.entries[rel] = entry;
  for (const [rel, pending] of Object.entries(pendingRestore)) index.pendingRestore[rel] = pending;
  saveIndex(h.indexPath(), index);
  return index;
}

/** The index entry for a local file, as the scanner sees it, with the given hashes. */
function statEntryFor(h, rel, sha256Value, serverSha256 = null) {
  const st = fs.lstatSync(path.join(h.root, ...rel.split('/')), { bigint: true });
  return {
    size: Number(st.size),
    mtimeMs: Number(st.mtimeMs),
    ino: st.ino > 0n ? st.ino.toString() : null,
    sha256: sha256Value,
    serverSha256,
  };
}

const fiveFiles = () => harnessWith({ a: '1', b: '2', c: '3', d: '4', e: '5' });

/** Uploads settle one at a time, so the order of the outcomes is fixed. */
function scriptedUploads(server, outcomes) {
  let chain = Promise.resolve();
  let settled = 0;
  server.on('upload', (call, next) => {
    const turn = chain.then(() => delay(15));
    chain = turn;
    return turn.then(() => {
      const outcome = outcomes[settled++] || 'ok';
      return outcome === 'ok' ? next() : outcome();
    });
  });
}

// ---------------------------------------------------------------------------
// backupFolder
// ---------------------------------------------------------------------------

describe('backupFolder', () => {
  test('E1: an unlinked folder gives not_linked with no calls', async () => {
    const h = makeHarness();
    h.config.folders = {};
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'not_linked', complete: false, uploaded: 0 });
    expect(h.server.calls).toEqual([]);
    expect(h.scanFolder).not.toHaveBeenCalled();
  });

  test('E1: no server URL gives not_linked with no calls', async () => {
    const h = makeHarness();
    h.config.serverUrl = null;
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'not_linked' });
    expect(h.server.calls).toEqual([]);
  });

  test('E1: an unavailable root gives unavailable after the rules fetch', async () => {
    const h = makeHarness();
    fs.rmdirSync(h.root);
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'unavailable', complete: false, errors: [{ path: '', code: 'ENOENT' }] });
    expect(h.server.routes()).toEqual(['exclusions']);
    expect(phases(h)).toEqual(['scanning', 'unavailable']);
    expect(fs.existsSync(h.root)).toBe(false);
  });

  test('E2: a full run sends the calls in order, with the right URLs, headers and counts', async () => {
    const name = 'my dir/a #1 & b+c.txt';
    const h = harnessWith({ [name]: 'alpha', 'same.txt': 'same', 'linked.txt': 'linked', 'dup.txt': 'dup' });
    for (const rel of [name, 'same.txt', 'linked.txt', 'dup.txt']) setMtime(path.join(h.root, ...rel.split('/')));
    h.server.addVersion('same.txt', 'same');
    h.server.statusFor.set('linked.txt', { status: 'linked' });
    h.server.on('upload', (call, next) => {
      const result = next();
      if (call.query.get('path') === 'dup.txt') result.body.created = false;
      return result;
    });
    h.server.missing = 4;
    const summary = await h.engine.backupFolder(ID);

    expect(h.server.routes()).toEqual(['exclusions', 'folders', 'files', 'scans', 'entries', 'upload', 'upload', 'finish']);
    const [, folders, files, scans, entries] = h.server.calls;
    expect([folders.method, files.method, scans.method, entries.method]).toEqual(['GET', 'GET', 'POST', 'POST']);
    expect(files.url).toBe('/backup/api/folders/7/files?after=&limit=1000');
    expect(scans.url).toBe('/backup/api/folders/7/scans');
    expect(entries.url).toBe('/backup/api/folders/7/scans/500/entries');
    expect(h.server.of('finish')[0].url).toBe('/backup/api/folders/7/scans/500/finish');
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
    // A file with no live server row has an empty base; one that matches the server row has its sha.
    const bases = {
      [name]: '',
      'same.txt': sha256('same'),
      'linked.txt': '',
      'dup.txt': '',
    };
    expect(byPath(entries.body.entries.filter((e) => e.kind !== 'dir'))).toEqual(byPath([name, 'same.txt', 'linked.txt', 'dup.txt'].map((p) => {
      const content = read(h.root, p);
      return { path: p, sha256: sha256(content), size: content.length, mtime_ms: MTIME, base_sha256: bases[p] };
    })));

    const put = h.server.of('upload').find((c) => c.query.get('path') === name);
    expect(put.method).toBe('PUT');
    expect(put.url.startsWith('/backup/api/folders/7/file/content?')).toBe(true);
    expect(put.url).toContain('path=' + encodeURIComponent(name));
    expect(put.query.get('scan_id')).toBe('500');
    expect(put.absPath).toBe(path.join(h.root, 'my dir', 'a #1 & b+c.txt'));
    expect(header(put.headers, 'X-Checksum-SHA256')).toBe(sha256('alpha'));
    expect(header(put.headers, 'X-File-Size')).toBe('5');
    expect(header(put.headers, 'X-Mtime-Ms')).toBe(String(MTIME));
    expect(header(put.headers, 'X-Restored-From-Version-Id')).toBeUndefined();
    expect(header(put.headers, 'X-Base-Sha256')).toBe('absent');

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 1, added: 1, updated: 0, linked: 1, unchanged: 2,
      conflicts: 0, serverNewer: 0, missing: 4, inBinReadded: 0, errors: [], skipped: [],
    });
    expect(summary.warning).toBeUndefined();
    expect([...new Set(phases(h))]).toEqual(['scanning', 'hashing', 'uploading', 'done']);
    for (const [event] of h.emit.mock.calls) {
      expect(event.folderId).toBe(ID);
      expect(typeof event.done).toBe('number');
      expect(typeof event.total).toBe('number');
    }
  });

  test('E2: skipped items from the scan are in the summary', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    if (!onWindows) fs.symlinkSync(path.join(h.root, 'a.txt'), path.join(h.root, 'link'));
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'done', complete: true });
    if (!onWindows) expect(summary.skipped).toEqual([{ path: 'link', reason: 'symlink' }]);
  });

  test('E3: 1201 files go in batches of 500, 500 and 201', async () => {
    const h = makeHarness();
    for (let i = 0; i < 1201; i += 1) fs.writeFileSync(path.join(h.root, 'f' + i), String(i));
    h.server.defaultStatus = 'unchanged';
    const summary = await h.engine.backupFolder(ID);
    expect(h.server.of('entries').map((c) => c.body.entries.length)).toEqual([500, 500, 201]);
    expect(new Set(h.server.sentEntries().map((e) => e.path)).size).toBe(1201);
    expect(h.server.of('scans')).toHaveLength(1);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(summary).toMatchObject({ state: 'done', complete: true, unchanged: 1201 });
  }, 90000);

  test('E3: every batch is sent before the first upload', async () => {
    const h = makeHarness();
    for (let i = 0; i < 501; i += 1) fs.writeFileSync(path.join(h.root, 'f' + i), String(i));
    h.server.defaultStatus = 'unchanged';
    h.server.statusFor.set('f0', { status: 'upload' });
    h.server.statusFor.set('f1', { status: 'upload' });
    await h.engine.backupFolder(ID);
    expect(h.server.routes()).toEqual(['exclusions', 'folders', 'files', 'scans', 'entries', 'entries', 'upload', 'upload', 'finish']);
  }, 60000);

  test('E3: an empty folder with no server files sends no entries and finishes complete', async () => {
    const h = makeHarness();
    const summary = await h.engine.backupFolder(ID);
    expect(h.server.routes()).toEqual(['exclusions', 'folders', 'files', 'scans', 'finish']);
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
    expect(summary).toMatchObject({ state: 'done', complete: true });
    expect(summary.warning).toBeUndefined();
  });

  test('E4: two uploads at most are in flight', async () => {
    const h = fiveFiles();
    write(h.root, 'f', '6');
    let inFlight = 0;
    let most = 0;
    h.server.on('upload', async (call, next) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await delay(40);
      inFlight -= 1;
      return next();
    });
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', uploaded: 6 });
    expect(most).toBe(2);
  });

  test('E15: cancelAll stops new uploads and ends the run as signed_out', async () => {
    const h = harnessWith({ a: '1', b: '2', c: '3' });
    const gate = deferred();
    h.server.on('upload', async (call, next) => {
      await gate.promise;
      return next();
    });
    const pending = h.engine.backupFolder(ID);
    // Both upload slots are held, so the third file has not started.
    await waitFor(() => h.server.of('upload').length >= 2);
    h.engine.cancelAll();
    gate.resolve();
    const summary = await pending;
    expect(summary.state).toBe('signed_out');
    expect(summary.complete).toBe(false);
    // The third file was never started, and the run does not finish its scan.
    expect(uploadPaths(h.server)).not.toContain('c');
    expect(h.server.of('finish')).toHaveLength(0);
  });

  test('E5: an empty root with present server files finishes incomplete, with a warning', async () => {
    const h = makeHarness();
    h.server.folderStats = { file_count: 3, missing_count: 0 };
    const summary = await h.engine.backupFolder(ID);
    expect(h.server.of('finish')[0].body).toEqual({ complete: false });
    expect(summary).toMatchObject({ state: 'done', complete: false, warning: 'folder_empty' });
  });

  test('E5: when every server file is already missing, there is no warning', async () => {
    const h = makeHarness();
    h.server.folderStats = { file_count: 3, missing_count: 3 };
    const summary = await h.engine.backupFolder(ID);
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
    expect(summary).toMatchObject({ state: 'done', complete: true });
    expect(summary.warning).toBeUndefined();
  });

  test.each([['EIO', 'EIO'], [undefined, 'read_failed']])(
    'E6: a hash error with code %s is a file error and the scan is incomplete', async (code, reported) => {
      const h = harnessWith({ 'bad.txt': 'b', 'ok.txt': 'o' });
      h.hashFile.mockImplementation(async (abs, options) => {
        if (abs.endsWith('bad.txt')) throw Object.assign(new Error('hash failed'), { code });
        return scanner.hashFile(abs, options);
      });
      const summary = await h.engine.backupFolder(ID);
      expect(h.server.sentEntries().map((e) => e.path)).toEqual(['ok.txt']);
      expect(h.server.of('finish')[0].body).toEqual({ complete: false });
      expect(summary).toMatchObject({ state: 'done', complete: false, errors: [{ path: 'bad.txt', code: reported }] });
    });

  test('E6: a badly encoded name in the scan makes finish incomplete and is not sent', async () => {
    const h = harnessWith({ 'ok.txt': 'o' });
    h.scanFolder.mockImplementation(async (root, options) => {
      const real = await scanner.scanFolder(root, options);
      return { ...real, complete: false, errors: [{ path: 'bad\uFFFD', code: 'unsupported_name' }] };
    });
    const summary = await h.engine.backupFolder(ID);
    expect(h.server.sentEntries().map((e) => e.path)).toEqual(['ok.txt']);
    expect(h.server.of('finish')[0].body).toEqual({ complete: false });
    expect(summary.errors).toEqual([{ path: 'bad\uFFFD', code: 'unsupported_name' }]);
    expect(summary.complete).toBe(false);
  });

  test('E7: a second run does not hash unchanged files', async () => {
    const h = harnessWith({ 'a.txt': 'a', 'd/b.txt': 'b' });
    await h.engine.backupFolder(ID);
    expect(h.hashedPaths()).toEqual(['a.txt', 'd/b.txt']);
    h.hashFile.mockClear();
    await expect(h.newEngine().backupFolder(ID)).resolves.toMatchObject({ state: 'done', unchanged: 2 });
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(h.server.of('entries')[1].body.entries.filter((e) => e.kind !== 'dir').map((e) => e.sha256).sort())
      .toEqual([sha256('a'), sha256('b')].sort());
  });

  test('E7: a changed file is hashed again', async () => {
    const h = harnessWith({ 'a.txt': 'a', 'b.txt': 'b' });
    await h.engine.backupFolder(ID);
    h.hashFile.mockClear();
    write(h.root, 'a.txt', 'longer');
    await h.engine.backupFolder(ID);
    expect(h.hashedPaths()).toEqual(['a.txt']);
  });

  test('E7: a changed server URL ignores the old index', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    await h.engine.backupFolder(ID);
    h.hashFile.mockClear();
    h.config.serverUrl = 'https://other.example';
    await h.engine.backupFolder(ID);
    expect(h.hashFile).toHaveBeenCalledTimes(1);
    expect(h.readIndex().serverUrl).toBe('https://other.example');
  });

  testLinks('E7: a changed root ignores the old index, also for the same files', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    await h.engine.backupFolder(ID);
    h.hashFile.mockClear();
    const other = path.join(h.base, 'other-root');
    fs.symlinkSync(h.root, other);
    h.config.folders[ID] = { localPath: other };
    await h.engine.backupFolder(ID);
    expect(h.hashFile).toHaveBeenCalledTimes(1);
    expect(h.readIndex().root).toBe(other);
  });

  test('E7: files named like object properties are backed up and cached', async () => {
    const h = harnessWith({ constructor: 'c', 'd/toString': 't' });
    fs.writeFileSync(path.join(h.root, '__proto__'), 'p');
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', uploaded: 3, errors: [] });
    expect(h.server.sentEntries().filter((e) => e.kind !== 'dir').map((e) => e.path).sort())
      .toEqual(['__proto__', 'constructor', 'd/toString']);
    expect(Object.hasOwn(loadIndex(h.indexPath()).entries, '__proto__')).toBe(true);
    h.hashFile.mockClear();
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ unchanged: 3 });
    expect(h.hashFile).not.toHaveBeenCalled();
  });

  test('E7: a failed index save does not fail the run', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    fs.rmdirSync(h.indexDir);
    fs.writeFileSync(h.indexDir, 'not a directory');
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', complete: true, uploaded: 1 });
  });

  test.each([
    ['folder_in_bin', inBinFolder],
    ['folder_deleted', notFound],
  ])('E8: a folder absent from the list gives %s from the probe', async (state, probe) => {
    const h = harnessWith({ 'a.txt': 'a' });
    const before = JSON.stringify(h.config);
    h.server.folderIds = [999];
    h.server.on('probe', probe);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state, complete: false });
    expect(h.server.routes()).toEqual(['exclusions', 'folders', 'probe']);
    expect(h.server.of('probe')[0].url).toBe('/backup/api/folders/7/files?limit=1');
    expect(JSON.stringify(h.config)).toBe(before);
    expect(read(h.root, 'a.txt')).toBe('a');
  });

  test('E8: a folder absent from the list that the probe finds gives server_unavailable', async () => {
    const h = makeHarness();
    h.server.folderIds = [999];
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'server_unavailable' });
    expect(h.server.of('scans')).toHaveLength(0);
  });

  test.each([
    ['a null body', () => reply(404, null)],
    ['another JSON body', () => reply(404, { error: 'no such route' })],
  ])('E9: a probe 404 with %s is server_unavailable, never folder_deleted', async (_label, probe) => {
    const h = makeHarness();
    h.server.folderIds = [999];
    h.server.on('probe', probe);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'server_unavailable' });
  });

  test('E9: a folder list 404 with a null body is server_unavailable', async () => {
    const h = makeHarness();
    h.server.on('folders', () => reply(404, null)).on('probe', () => reply(404, null));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'server_unavailable' });
    expect(h.server.of('scans')).toHaveLength(0);
  });

  describe.each([
    ['folder_in_bin', inBinFolder, null],
    ['folder_deleted', notFound, notFound],
  ])('E10: %s in the middle of a run', (state, failure, probe) => {
    test.each(['scans', 'entries', 'upload', 'finish'])('from %s', async (route) => {
      const h = fiveFiles();
      if (probe) h.server.on('probe', probe);
      h.server.on(route, failure);
      if (route === 'upload') {
        h.server.on('upload', async (call, next) => {
          if (call.n === 1) return failure();
          await delay(60);
          return next();
        });
      }
      const summary = await h.engine.backupFolder(ID);
      expect(summary).toMatchObject({ state, complete: false });
      const routes = h.server.routes();
      if (route === 'scans') expect(routes).not.toContain('entries');
      if (route === 'scans' || route === 'entries') expect(routes).not.toContain('upload');
      if (route === 'upload') expect(h.server.of('upload').length).toBeLessThanOrEqual(2);
      if (route !== 'finish') expect(routes).not.toContain('finish');
      else expect(summary.uploaded).toBe(5);
    });
  });

  test('E10: an upload 404 for a folder that still exists is a file error and the run goes on', async () => {
    const h = fiveFiles();
    h.server.on('upload', (call, next) => (call.query.get('path') === 'b' ? notFound() : next()));
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 4, errors: [{ path: 'b', code: 'upload_404' }],
    });
    expect(h.server.of('probe')).toHaveLength(1);
    expect(h.server.of('finish')).toHaveLength(1);
  });

  test('E10: a 404 on entries for a folder that still exists is server_unavailable', async () => {
    const h = fiveFiles();
    h.server.on('entries', notFound);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'server_unavailable' });
    expect(h.server.of('finish')).toHaveLength(0);
  });

  describe.each([
    ['E11', 'signed_out', unauthorized],
    ['E11', 'signed_out', throwTransport('signed_out')],
    ['E12', 'auth_unavailable', authDown],
  ])('%s: %s stops the run', (_id, state, failure) => {
    test('at the start', async () => {
      const h = fiveFiles();
      h.server.on('folders', failure);
      await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state, complete: false, uploaded: 0 });
      expect(h.server.routes()).toEqual(['exclusions', 'folders']);
      expect(h.sleep).not.toHaveBeenCalled();
    });

    test('at the end of the last upload, with the earlier counts kept and no finish', async () => {
      const h = harnessWith({ a: '1', b: '2', c: '3' });
      h.server.on('upload', async (call, next) => {
        if (call.n !== 3) return next();
        await delay(40);
        return failure();
      });
      await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state, complete: false, uploaded: 2 });
      expect(h.server.of('finish')).toHaveLength(0);
      expect(h.sleep).not.toHaveBeenCalled();
    });
  });

  test('E11: a TransportError no_server gives not_linked', async () => {
    const h = fiveFiles();
    h.server.on('scans', throwTransport('no_server'));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'not_linked' });
    expect(h.server.routes()).toEqual(['exclusions', 'folders', 'files', 'scans']);
  });

  test.each(['network', 'timeout', 'response_too_large'])(
    'E11: a TransportError %s on a control request gives server_unavailable', async (code) => {
      const h = fiveFiles();
      h.server.on('entries', throwTransport(code));
      await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'server_unavailable' });
      expect(h.server.of('upload')).toHaveLength(0);
      expect(h.server.of('finish')).toHaveLength(0);
    });

  test.each([[5000, 5000], [600000, 60000], [null, 5000]])(
    'E13: a busy server with retry-after %j is retried after %d ms', async (retryAfter, waited) => {
      const h = harnessWith({ a: '1' });
      h.server.on('entries', (call, next) => (call.n <= 2 ? busy(retryAfter) : next()));
      await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', complete: true, uploaded: 1 });
      expect(h.server.of('entries')).toHaveLength(3);
      expect(h.sleep.mock.calls).toEqual([[waited], [waited]]);
    });

  test('E13: a busy upload is retried and then counted once', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('upload', (call, next) => (call.n <= 2 ? busy(5000) : next()));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', uploaded: 1, errors: [] });
    expect(h.server.of('upload')).toHaveLength(3);
    expect(h.sleep.mock.calls).toEqual([[5000], [5000]]);
  });

  test('E14: three busy answers on entries stop the run with the last retry-after', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('entries', (call) => busy(call.n * 1000));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({
      state: 'server_unavailable', complete: false, retryAfterMs: 3000,
    });
    expect(h.server.of('entries')).toHaveLength(3);
    expect(h.sleep.mock.calls).toEqual([[1000], [2000]]);
    expect(h.server.of('finish')).toHaveLength(0);
  });

  test('E14: three 408 answers on finish give server_unavailable with the default retry-after', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('finish', bodyTimeout);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({
      state: 'server_unavailable', complete: false, retryAfterMs: 5000, uploaded: 1,
    });
    expect(h.server.of('finish')).toHaveLength(3);
  });

  test('E14: an upload that stays busy stops the run', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('upload', () => busy());
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'server_unavailable', retryAfterMs: 5000 });
    expect(h.server.of('upload')).toHaveLength(3);
    expect(h.server.of('finish')).toHaveLength(0);
  });

  test('E15: an upload that keeps getting 408 is one file error, and the other files upload', async () => {
    const h = fiveFiles();
    h.server.on('upload', (call, next) => (call.query.get('path') === 'a' ? bodyTimeout() : next()));
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({
      state: 'done', complete: false, uploaded: 4, errors: [{ path: 'a', code: 'upload_408' }],
    });
    expect(h.server.of('upload').filter((c) => c.query.get('path') === 'a')).toHaveLength(3);
    expect(h.server.of('finish')[0].body).toEqual({ complete: false });
  });

  test('E16: refused uploads are file errors, and the run finishes complete', async () => {
    const h = fiveFiles();
    write(h.root, 'f', '6');
    const answers = {
      a: () => reply(400, { error: 'checksum or size mismatch' }),
      b: () => reply(413, { error: 'file is too large' }),
      c: () => reply(500, { error: 'server_error' }),
      d: () => reply(507, { error: 'server storage is full' }),
      e: () => reply(409, { error: 'blob size mismatch' }),
    };
    h.server.on('upload', (call, next) => (answers[call.query.get('path')] || next)());
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'done', complete: true, uploaded: 1 });
    expect(byPath(summary.errors)).toEqual([
      { path: 'a', code: 'changed_during_upload' },
      { path: 'b', code: 'upload_413' },
      { path: 'c', code: 'upload_500' },
      { path: 'd', code: 'upload_507' },
      { path: 'e', code: 'upload_409' },
    ]);
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
  });

  test.each([
    ['network', undefined, 'upload_network'],
    ['timeout', undefined, 'upload_timeout'],
    ['local_read', { fsCode: 'EACCES' }, 'EACCES'],
    ['local_read', undefined, 'read_failed'],
    ['invalid_path', undefined, 'server_unavailable'],
    ['response_too_large', undefined, 'server_unavailable'],
  ])('E16: a TransportError %s %j on one upload is the file error %s', async (code, extra, reported) => {
    const h = harnessWith({ a: '1', b: '2' });
    h.server.on('upload', (call, next) => (call.query.get('path') === 'a' ? throwTransport(code, extra)() : next()));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({
      state: 'done', complete: true, uploaded: 1, errors: [{ path: 'a', code: reported }],
    });
  });

  const net = throwTransport('network');
  test.each([
    ['network failures', [net, net, net]],
    ['a mix of timeout, 502 and 504', [throwTransport('timeout'), () => reply(502), () => reply(504)]],
    ['503 answers from a proxy', [() => reply(503), () => reply(503), () => reply(503, { error: 'maintenance' })]],
  ])('E17: three %s in a row stop the run', async (_label, failures) => {
    const h = fiveFiles();
    write(h.root, 'f', '6');
    scriptedUploads(h.server, [...failures, ...Array(6).fill(net)]);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({
      state: 'server_unavailable', complete: false, uploaded: 0,
    });
    expect(h.server.of('upload').length).toBeGreaterThanOrEqual(3);
    expect(h.server.of('upload').length).toBeLessThanOrEqual(4);
    expect(h.server.of('finish')).toHaveLength(0);
  });

  test('E17: a successful upload resets the failure count', async () => {
    const h = fiveFiles();
    write(h.root, 'f', '6');
    scriptedUploads(h.server, [net, net, 'ok', net, net, 'ok']);
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'done', uploaded: 2 });
    expect(summary.errors.map((e) => e.code)).toEqual(Array(4).fill('upload_network'));
    expect(h.server.of('upload')).toHaveLength(6);
    expect(h.server.of('finish')).toHaveLength(1);
  });

  const results = (call, change) => reply(200, {
    results: change(call.body.entries.map((e) => ({ path: e.path, status: 'upload', in_bin: false }))),
  });

  test.each([
    ['a null upload body', 'upload', () => reply(200, null)],
    ['an upload body with no version_id', 'upload', () => reply(200, { version: 1, created: true, in_bin: false })],
    ['an upload body with a text flag', 'upload', () => reply(200, { version_id: 1, version: 1, created: 'yes', in_bin: false })],
    ['a folder list with no array', 'folders', () => reply(200, null)],
    ['no scan_id', 'scans', () => reply(201, {})],
    ['a text scan_id', 'scans', () => reply(201, { scan_id: '5' })],
    ['status 200 from scans', 'scans', () => reply(200, { scan_id: 5 })],
    ['results that lack a path', 'entries', (call) => results(call, (r) => r.slice(1))],
    ['results with a path twice', 'entries', (call) => results(call, (r) => [r[0], r[0]])],
    ['results with an extra path', 'entries', (call) => results(call, (r) => [...r, { path: 'not-sent', status: 'upload', in_bin: true }])],
    ['an unknown result status', 'entries', (call) => results(call, (r) => r.map((x) => ({ ...x, status: 'ok' })))],
    ['a result with no in_bin', 'entries', (call) => results(call, (r) => r.map(({ path: p }) => ({ path: p, status: 'upload' })))],
    ['a conflict result without a current version', 'entries', (call) => reply(200, {
      results: call.body.entries.map((e) => ({ path: e.path, status: 'conflict', in_bin: false })),
    })],
    ['a conflict result with a bad current version', 'entries', (call) => reply(200, {
      results: call.body.entries.map((e) => ({
        path: e.path, status: 'conflict', in_bin: false,
        current: { id: 1, version: 1, size: 0, sha256: 'x' },
      })),
    })],
    ['409 scan is closed on entries', 'entries', () => reply(409, { error: 'scan is closed' })],
    ['a negative missing count', 'finish', () => reply(200, { missing: -1 })],
    ['a null finish body', 'finish', () => reply(200, null)],
  ])('E18: %s gives server_unavailable', async (_label, route, answer) => {
    const h = harnessWith({ a: '1', b: '2' });
    // More files than upload workers, to show that no new upload starts.
    if (route === 'upload') for (const rel of ['c', 'd', 'e', 'f']) write(h.root, rel, rel);
    h.server.on(route, answer);
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'server_unavailable', complete: false, errors: [], inBinReadded: 0 });
    if (route === 'upload') expect(h.server.of('upload').length).toBeLessThanOrEqual(2);
    else if (route !== 'finish') expect(h.server.of('upload')).toHaveLength(0);
    if (route !== 'finish') {
      expect(summary.uploaded).toBe(0);
      expect(h.server.of('finish')).toHaveLength(0);
    }
  });

  test('E19: a file that changed after hashing is not sent', async () => {
    const h = harnessWith({ 'a.txt': 'a', 'b.txt': 'b' });
    h.server.on('entries', (call, next) => {
      write(h.root, 'a.txt', 'changed and longer');
      return next();
    });
    const summary = await h.engine.backupFolder(ID);
    expect(uploadPaths(h.server)).toEqual(['b.txt']);
    expect(summary.errors).toEqual([{ path: 'a.txt', code: 'changed_during_upload' }]);
  });

  test('E19: a file replaced with the same size and mtime is not sent', async () => {
    const h = harnessWith({ 'a.txt': 'aaaa' });
    setMtime(path.join(h.root, 'a.txt'));
    h.server.on('entries', (call, next) => {
      const other = write(h.base, 'replacement', 'bbbb');
      setMtime(other);
      fs.renameSync(other, path.join(h.root, 'a.txt'));
      return next();
    });
    const summary = await h.engine.backupFolder(ID);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(summary.errors).toEqual([{ path: 'a.txt', code: 'changed_during_upload' }]);
  });

  testLinks('E19: a parent replaced by a link to outside is not sent', async () => {
    const h = harnessWith({ 'sub/a.txt': 'a' });
    write(h.outside, 'a.txt', 'a');
    h.server.on('entries', (call, next) => {
      fs.renameSync(path.join(h.root, 'sub'), path.join(h.base, 'moved'));
      fs.symlinkSync(h.outside, path.join(h.root, 'sub'));
      return next();
    });
    const summary = await h.engine.backupFolder(ID);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(summary.errors).toEqual([{ path: 'sub/a.txt', code: 'outside_root' }]);
  });

  test('E19: an unexpected path check error is a file error with the fs code', async () => {
    let armed = false;
    const injected = fsWith({
      realpath: async (p, ...rest) => {
        if (armed && String(p).endsWith('sub')) throw fsError('EACCES');
        return fs.promises.realpath(p, ...rest);
      },
    });
    const h = harnessWith({ 'sub/a.txt': 'a', 'b.txt': 'b' }, { fs: injected });
    h.server.on('entries', (call, next) => { armed = true; return next(); });
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'done', uploaded: 1, errors: [{ path: 'sub/a.txt', code: 'EACCES' }] });
  });

  test('E20: two linked results with in_bin count 2, and unchanged results do not count', async () => {
    const h = harnessWith({ a: '1', b: '2', c: '3' });
    h.server.statusFor.set('a', { status: 'linked', in_bin: true });
    h.server.statusFor.set('b', { status: 'linked', in_bin: true });
    h.server.statusFor.set('c', { status: 'unchanged', in_bin: true });
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ linked: 2, unchanged: 1, inBinReadded: 2 });
  });

  test.each([
    ['both the scan result and the upload response', true, true, 1],
    ['only the scan result', true, false, 1],
    ['only the upload response', false, true, 1],
    ['neither', false, false, 0],
  ])('E20: in_bin on %s counts once per path', async (_label, onScan, onUpload, count) => {
    const h = harnessWith({ a: '1' });
    h.server.statusFor.set('a', { status: 'upload', in_bin: onScan });
    h.server.on('upload', (call, next) => {
      const result = next();
      result.body.in_bin = onUpload;
      return result;
    });
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ uploaded: 1, inBinReadded: count });
  });

  test('E20: a failed or unsent upload does not count', async () => {
    const h = harnessWith({ a: '1', b: '2' });
    h.server.statusFor.set('a', { status: 'upload', in_bin: true });
    h.server.statusFor.set('b', { status: 'upload', in_bin: true });
    h.server.on('entries', (call, next) => { write(h.root, 'b', 'changed'); return next(); });
    h.server.on('upload', () => reply(500, { error: 'server_error' }));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', inBinReadded: 0 });
  });

  test.each([
    ['folders', 'server URL', ['exclusions', 'folders']],
    ['folders', 'local path', ['exclusions', 'folders']],
    ['scans', 'link', ['exclusions', 'folders', 'files', 'scans']],
    ['entries', 'local path', ['exclusions', 'folders', 'files', 'scans', 'entries']],
    ['upload', 'server URL', ['exclusions', 'folders', 'files', 'scans', 'entries', 'upload']],
  ])('E21: after a change during %s of the %s, no later request is sent', async (route, what, expected) => {
    const h = harnessWith({ a: '1' });
    h.server.on(route, (call, next) => {
      const result = next();
      if (what === 'server URL') h.config.serverUrl = 'https://other.example';
      else if (what === 'local path') h.config.folders[ID] = { localPath: h.outside };
      else delete h.config.folders[ID];
      return result;
    });
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'not_linked', complete: false });
    expect(h.server.routes()).toEqual(expected);
  });

  test('E22: IDs near 1.7e12 work for the folder, the scan and the version', async () => {
    const folderId = 1700000000001;
    const server = new FakeServer({ folderIds: [folderId], scanId: 1700000000002, versionId: 1700000000003 });
    const h = harnessWith({ 'a.txt': 'new' }, { server, folderId });
    const old = server.addVersion('a.txt', 'old');
    await expect(h.engine.backupFolder(String(folderId))).resolves.toMatchObject({ state: 'done', uploaded: 1 });
    expect(server.of('finish')[0].url).toBe('/backup/api/folders/1700000000001/scans/1700000000002/finish');
    await expect(h.engine.restore({ folderId, path: 'a.txt', versionId: String(old.id) }))
      .resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
    expect(server.of('content')[0].query.get('version_id')).toBe('1700000000003');
    expect(read(h.root, 'a.txt')).toBe('old');
  });

  const BAD_IDS = ['../1', 0, -1, 1.5, 2 ** 53, '07', '1e3', ' 7', null, undefined];

  test.each(BAD_IDS)('E22: the folder ID %j throws invalid_argument before any I/O', async (id) => {
    const h = harnessWith({ a: '1' });
    for (const call of [
      () => h.engine.backupFolder(id),
      () => h.engine.backupFile(id, 'a'),
      () => h.engine.moveToCloudOnly(id, 'a'),
      () => h.engine.restore({ folderId: id, path: 'a' }),
      () => h.engine.localStatus(id),
    ]) {
      await expect(attempt(call)).rejects.toMatchObject(engineError('invalid_argument'));
    }
    await expect(h.engine.readServerPreview({ folderId: id, path: 'a' })).resolves.toEqual({ error: 'invalid_argument' });
    expect(h.server.calls).toEqual([]);
    expect(h.scanFolder).not.toHaveBeenCalled();
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(read(h.root, 'a')).toBe('1');
  });

  test.each(['../1', 0, 1.5, 2 ** 53, ''])('E22: the version ID %j is invalid_argument with no calls', async (versionId) => {
    const h = harnessWith({ a: '1' });
    await expect(attempt(() => h.engine.restore({ folderId: ID, path: 'a', versionId })))
      .rejects.toMatchObject(engineError('invalid_argument'));
    await expect(h.engine.readServerPreview({ folderId: ID, path: 'a', versionId }))
      .resolves.toEqual({ error: 'invalid_argument' });
    expect(h.server.calls).toEqual([]);
  });

  test('E23: two concurrent calls share one run, and a later call starts a new one', async () => {
    const h = harnessWith({ a: '1' });
    const first = h.engine.backupFolder(ID);
    const second = h.engine.backupFolder(ID);
    expect(second).toBe(first);
    await first;
    expect(h.scanFolder).toHaveBeenCalledTimes(1);
    const third = h.engine.backupFolder(ID);
    expect(third).not.toBe(first);
    await third;
    expect(h.scanFolder).toHaveBeenCalledTimes(2);
  });

  test('E23: a rejected operation does not block the next one on the folder', async () => {
    const h = harnessWith({ a: '1' });
    const failed = h.engine.backupFile(ID, 'none');
    const run = h.engine.backupFolder(ID);
    await expect(failed).rejects.toMatchObject(engineError('local_missing'));
    await expect(run).resolves.toMatchObject({ state: 'done' });
  });

  test.each([
    ['the folder list', 'folders', false],
    ['an upload', 'upload', false],
    ['finish', 'finish', true],
  ])('E24: a run stopped at %s keeps old entries, and only synced uploads get new entries', async (_label, route, syncedC) => {
    const h = harnessWith({ a: '1', b: '2' });
    await h.engine.backupFolder(ID);
    fs.rmSync(path.join(h.root, 'b'));
    write(h.root, 'c', '3');
    h.server.on(route, unauthorized);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'signed_out' });
    // c gets an index entry only when its upload was synced before the stop.
    expect(h.indexKeys()).toEqual(syncedC ? ['a', 'b', 'c'] : ['a', 'b']);
    if (syncedC) expect(h.readIndex().entries.c.sha256).toBe(sha256('3'));
    else expect(h.readIndex().entries.c).toBeUndefined();
    delete h.server.hooks[route];
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', complete: true });
    expect(h.indexKeys()).toEqual(['a', 'c']);
  });

  test('E24: a done run that is incomplete does not prune the index', async () => {
    const h = harnessWith({ a: '1', b: '2' });
    await h.engine.backupFolder(ID);
    fs.rmSync(path.join(h.root, 'b'));
    h.scanFolder.mockImplementation(async (root, options) => ({
      ...(await scanner.scanFolder(root, options)), complete: false,
    }));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', complete: false });
    expect(h.indexKeys()).toEqual(['a', 'b']);
  });

  test('E24: the saved index has the server URL, root, size, mtime, ino and sha', async () => {
    const h = harnessWith({ a: '1' });
    await h.engine.backupFolder(ID);
    const real = fs.statSync(path.join(h.root, 'a'), { bigint: true });
    const index = h.readIndex();
    expect(index).toMatchObject({ version: 2, serverUrl: SERVER_URL, root: h.root });
    expect(index.entries.a).toEqual({
      size: 1, mtimeMs: Number(real.mtimeMs), ino: real.ino.toString(),
      sha256: sha256('1'), serverSha256: sha256('1'),
    });
  });

  test('E26: a replaced file with the same size and mtime is hashed again', async () => {
    const h = harnessWith({ 'a.txt': 'aaaa', 'still.txt': 's' });
    const target = path.join(h.root, 'a.txt');
    setMtime(target);
    await h.engine.backupFolder(ID);
    const other = write(h.base, 'replacement', 'bbbb');
    setMtime(other);
    const oldIno = fs.statSync(target, { bigint: true }).ino;
    fs.renameSync(other, target);
    const now = fs.statSync(target, { bigint: true });
    expect(now.ino).not.toBe(oldIno);
    expect(Number(now.mtimeMs)).toBe(MTIME);
    h.hashFile.mockClear();
    await h.engine.backupFolder(ID);
    expect(h.hashedPaths()).toEqual(['a.txt']);
    const sent = h.server.of('entries')[1].body.entries.find((e) => e.path === 'a.txt');
    expect(sent.sha256).toBe(sha256('bbbb'));
  });

  test('E26: an index entry with a null ino is hashed again', async () => {
    const h = harnessWith({ a: '1', b: '2' });
    await h.engine.backupFolder(ID);
    const index = loadIndex(h.indexPath());
    index.entries.a.ino = null;
    saveIndex(h.indexPath(), index);
    h.hashFile.mockClear();
    await h.engine.backupFolder(ID);
    expect(h.hashedPaths()).toEqual(['a']);
  });

  test('E26: a scan entry with a null ino is hashed again, also when the index ino is null', async () => {
    const h = harnessWith({ a: '1' });
    h.scanFolder.mockImplementation(async (root, options) => {
      const real = await scanner.scanFolder(root, options);
      return { ...real, entries: real.entries.map((e) => ({ ...e, ino: null })) };
    });
    await h.engine.backupFolder(ID);
    h.hashFile.mockClear();
    await h.engine.backupFolder(ID);
    expect(h.hashedPaths()).toEqual(['a']);
    const index = loadIndex(h.indexPath());
    index.entries.a.ino = null;
    saveIndex(h.indexPath(), index);
    h.hashFile.mockClear();
    await h.engine.backupFolder(ID);
    expect(h.hashedPaths()).toEqual(['a']);
  });
});

// ---------------------------------------------------------------------------
// Three-way backup decisions: server_newer, conflict, counts and base fields
// ---------------------------------------------------------------------------

describe('three-way backup decisions', () => {
  test('backupFolder holds conflict and server_newer files without upload and keeps the base', async () => {
    const h = harnessWith({ 'newer.txt': 'base', 'conflict.txt': 'local-side' });
    setMtime(path.join(h.root, 'newer.txt'), MTIME);
    setMtime(path.join(h.root, 'conflict.txt'), MTIME);
    h.server.addVersion('newer.txt', 'server-side', { mtime_ms: MTIME });
    h.server.addVersion('conflict.txt', 'server-other', { mtime_ms: MTIME });
    seedIndex(h, {
      'newer.txt': statEntryFor(h, 'newer.txt', sha256('base'), sha256('base')),
      'conflict.txt': statEntryFor(h, 'conflict.txt', sha256('local-side'), sha256('base')),
    });
    const before = h.readIndex();

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 0, added: 0, updated: 0,
      conflicts: 1, serverNewer: 1, errors: [],
    });
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.current('newer.txt').sha256).toBe(sha256('server-side'));
    expect(h.server.current('conflict.txt').sha256).toBe(sha256('server-other'));
    // The held rows are sent again from the server's current version, so finish keeps them live.
    expect(byPath(h.server.sentEntries().filter((e) => e.kind !== 'dir'))).toEqual(byPath([
      { path: 'newer.txt', sha256: sha256('server-side'), size: 11, mtime_ms: MTIME,
        base_sha256: sha256('server-side') },
      { path: 'conflict.txt', sha256: sha256('server-other'), size: 12, mtime_ms: MTIME,
        base_sha256: sha256('server-other') },
    ]));
    expect(h.server.of('finish')).toHaveLength(1);
    // A blocked file's index entry and base are not changed.
    const saved = h.readIndex();
    expect(saved.entries['newer.txt']).toEqual(before.entries['newer.txt']);
    expect(saved.entries['conflict.txt']).toEqual(before.entries['conflict.txt']);
  });

  test('backupFolder counts a new file as added:1 and uploaded:1 with an empty base', async () => {
    const h = harnessWith({ 'new.txt': 'new' });

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 1, added: 1, updated: 0, conflicts: 0, serverNewer: 0,
    });
    expect(h.server.of('entries').at(-1).body.entries.find((e) => e.path === 'new.txt')).toEqual({
      path: 'new.txt', sha256: sha256('new'), size: 3, mtime_ms: expect.any(Number), base_sha256: '',
    });
    expect(header(h.server.of('upload')[0].headers, 'X-Base-Sha256')).toBe('absent');
  });

  test('a changed synced file counts updated:1 and sends its base sha', async () => {
    const h = harnessWith({ 'a.txt': 'v1' });
    setMtime(path.join(h.root, 'a.txt'));
    h.server.addVersion('a.txt', 'v1');
    await h.engine.backupFolder(ID);
    write(h.root, 'a.txt', 'v2 changed');
    setMtime(path.join(h.root, 'a.txt'), MTIME + 5000);

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 1, added: 0, updated: 1, conflicts: 0, serverNewer: 0,
    });
    expect(h.server.of('entries').at(-1).body.entries.find((e) => e.path === 'a.txt')).toEqual({
      path: 'a.txt', sha256: sha256('v2 changed'), size: 10, mtime_ms: MTIME + 5000,
      base_sha256: sha256('v1'),
    });
    const put = h.server.of('upload').at(-1);
    expect(header(put.headers, 'X-Base-Sha256')).toBe(sha256('v1'));
    expect(header(put.headers, 'X-Checksum-SHA256')).toBe(sha256('v2 changed'));
  });

  test('added plus updated equals uploaded in one run', async () => {
    const h = harnessWith({ 'old.txt': 'v1' });
    setMtime(path.join(h.root, 'old.txt'));
    h.server.addVersion('old.txt', 'v1');
    await h.engine.backupFolder(ID);
    write(h.root, 'old.txt', 'v2');
    setMtime(path.join(h.root, 'old.txt'), MTIME + 5000);
    write(h.root, 'new.txt', 'n');

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({ state: 'done', complete: true, uploaded: 2, added: 1, updated: 1 });
    expect(summary.added + summary.updated).toBe(summary.uploaded);
  });

  test('a server scan conflict result increments conflicts with no upload or index entry', async () => {
    const h = harnessWith({ 'a.txt': 'local' });
    let added = false;
    h.server.on('entries', (call, next) => {
      // Another device creates the file after this device listed the server files.
      if (!added) {
        added = true;
        h.server.addVersion('a.txt', 'other device', { mtime_ms: MTIME + 9000 });
      }
      return next();
    });

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 0, added: 0, updated: 0,
      conflicts: 1, serverNewer: 0, errors: [],
    });
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.current('a.txt').sha256).toBe(sha256('other device'));
    expect(h.server.files.get('a.txt')).toHaveLength(1);
    expect(h.server.of('finish')).toHaveLength(1);
    expect(h.readIndex().entries['a.txt']).toBeUndefined();
  });

  test('an upload 409 version_conflict increments conflicts and the run still finishes done', async () => {
    const h = harnessWith({ 'a.txt': 'local', 'b.txt': 'ok' });
    h.server.on('upload', (call, next) => (
      call.query.get('path') === 'a.txt'
        ? reply(409, { error: 'version_conflict' })
        : next()));

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 1, added: 1, updated: 0,
      conflicts: 1, serverNewer: 0, errors: [],
    });
    expect(h.server.current('a.txt')).toBeUndefined();
    const saved = h.readIndex();
    expect(saved.entries['a.txt']).toBeUndefined();
    expect(saved.entries['b.txt']).toMatchObject({
      sha256: sha256('ok'), serverSha256: sha256('ok'),
    });
    expect(h.server.of('finish')).toHaveLength(1);
  });

  test('a pending restore marker forces an upload of the local content over a newer server version', async () => {
    const h = harnessWith({ 'a.txt': 'one' });
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    h.server.addVersion('a.txt', 'two', { mtime_ms: MTIME });
    seedIndex(h, {
      'a.txt': statEntryFor(h, 'a.txt', sha256('one'), sha256('one')),
    }, {
      'a.txt': { versionId: 7, sha256: sha256('one') },
    });

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 1, added: 0, updated: 1,
      conflicts: 0, serverNewer: 0, errors: [],
    });
    expect(h.server.current('a.txt').sha256).toBe(sha256('one'));
    const put = h.server.of('upload')[0];
    expect(header(put.headers, 'X-Restored-From-Version-Id')).toBe('7');
    expect(header(put.headers, 'X-Base-Sha256')).toBe(sha256('two'));
    const saved = h.readIndex();
    expect(saved.entries['a.txt']).toMatchObject({
      sha256: sha256('one'), serverSha256: sha256('one'),
    });
    expect(saved.pendingRestore['a.txt']).toBeUndefined();
  });

  test('a legacy server without conflict_check gets no base fields but still blocks conflict and server_newer', async () => {
    const server = new FakeServer({ folderIds: [ID], conflictCheck: false });
    const h = harnessWith({
      'newer.txt': 'base', 'conflict.txt': 'local-side', 'legacy-upload.txt': 'new',
    }, { server });
    setMtime(path.join(h.root, 'newer.txt'), MTIME);
    setMtime(path.join(h.root, 'conflict.txt'), MTIME);
    h.server.addVersion('newer.txt', 'server-side', { mtime_ms: MTIME });
    h.server.addVersion('conflict.txt', 'server-other', { mtime_ms: MTIME });
    seedIndex(h, {
      'newer.txt': statEntryFor(h, 'newer.txt', sha256('base'), sha256('base')),
      'conflict.txt': statEntryFor(h, 'conflict.txt', sha256('local-side'), sha256('base')),
    });

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 1, added: 1, updated: 0,
      conflicts: 1, serverNewer: 1, errors: [],
    });
    expect(uploadPaths(h.server)).toEqual(['legacy-upload.txt']);
    expect(h.server.current('newer.txt').sha256).toBe(sha256('server-side'));
    expect(h.server.current('conflict.txt').sha256).toBe(sha256('server-other'));
    for (const entry of h.server.sentEntries()) {
      expect(Object.hasOwn(entry, 'base_sha256')).toBe(false);
    }
    expect(header(h.server.of('upload')[0].headers, 'X-Base-Sha256')).toBeUndefined();
    h.server.assertSafe();
  });
});

describe('skipped files', () => {
  /** Puts the skip list on the linked folder in the in-memory config. */
  const skip = (h, paths) => {
    h.config.folders[ID] = { localPath: h.root, skipped: paths };
    return h;
  };
  const heldFor = (h, rel) => h.server.sentEntries().find((e) => e.path === rel);

  test('E-skip-1: a skipped file is held with the server row, not hashed or uploaded', async () => {
    const h = harnessWith({ 'a.txt': 'local content', 'b.txt': 'same' });
    setMtime(path.join(h.root, 'a.txt'));
    setMtime(path.join(h.root, 'b.txt'));
    const serverA = h.server.addVersion('a.txt', 'server content');
    h.server.addVersion('b.txt', 'same');
    // A stale index entry must not supply the held hash.
    const index = emptyIndex();
    index.serverUrl = SERVER_URL;
    index.root = h.root;
    const stat = fs.statSync(path.join(h.root, 'a.txt'), { bigint: true });
    index.entries['a.txt'] = {
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
      ino: stat.ino.toString(),
      sha256: sha256('index content'),
    };
    saveIndex(h.indexPath(), index);
    skip(h, ['a.txt']);

    const summary = await h.engine.backupFolder(ID);

    expect(h.hashedPaths()).toEqual(['b.txt']);
    expect(h.server.of('files')).toHaveLength(2); // the first list and the held re-read
    expect(h.server.sentEntries().map((e) => e.path).sort()).toEqual(['a.txt', 'b.txt']);
    expect(heldFor(h, 'a.txt')).toEqual({
      path: 'a.txt', sha256: serverA.sha256, size: serverA.size, mtime_ms: serverA.mtime_ms,
      base_sha256: serverA.sha256,
    });
    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 0, unchanged: 1,
      skipped: [{ path: 'a.txt', reason: 'user' }],
    });
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
    // A complete run keeps the index entry of a skipped path (8b-3 step 6).
    expect(h.indexKeys()).toContain('a.txt');
  });

  test('E-skip-2: a local change to a skipped file does not change the held hash', async () => {
    const h = harnessWith({ 'a.txt': 'changed locally', 'b.txt': 'same' });
    const serverA = h.server.addVersion('a.txt', 'server content');
    h.server.addVersion('b.txt', 'same');
    skip(h, ['a.txt']);

    const summary = await h.engine.backupFolder(ID);

    expect(h.hashedPaths()).toEqual(['b.txt']);
    expect(heldFor(h, 'a.txt')).toEqual({
      path: 'a.txt', sha256: serverA.sha256, size: serverA.size, mtime_ms: serverA.mtime_ms,
      base_sha256: serverA.sha256,
    });
    expect(summary).toMatchObject({
      state: 'done', complete: true, uploaded: 0,
      skipped: [{ path: 'a.txt', reason: 'user' }],
    });
    expect(h.server.of('upload')).toHaveLength(0);
  });

  test('E-skip-3: a skipped file deleted locally is still sent from the server row', async () => {
    const h = harnessWith({ 'a.txt': 'only' });
    const serverA = h.server.addVersion('a.txt', 'only');
    skip(h, ['a.txt']);
    fs.rmSync(path.join(h.root, 'a.txt'));

    const summary = await h.engine.backupFolder(ID);

    expect(h.server.of('files')).toHaveLength(2); // the first list and the held re-read
    expect(h.server.sentEntries()).toEqual([{
      path: 'a.txt', sha256: serverA.sha256, size: serverA.size, mtime_ms: serverA.mtime_ms,
      base_sha256: serverA.sha256,
    }]);
    expect(summary).toMatchObject({
      state: 'done', complete: true, missing: 0,
      skipped: [{ path: 'a.txt', reason: 'user' }],
    });
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
  });

  test('E-skip-4: a skipped file moved to cloud only is still held', async () => {
    const h = harnessWith({ 'a.txt': 'only' });
    skip(h, ['a.txt']);
    await expect(h.engine.moveToCloudOnly(ID, 'a.txt')).resolves.toEqual({ status: 'moved' });
    expect(fs.existsSync(path.join(h.root, 'a.txt'))).toBe(false);
    const uploads = h.server.of('upload').length;
    const current = h.server.current('a.txt');

    const summary = await h.engine.backupFolder(ID);

    expect(h.server.of('files')).toHaveLength(2); // the first list and the held re-read
    expect(h.server.of('entries').at(-1).body.entries).toEqual([{
      path: 'a.txt', sha256: current.sha256, size: current.size, mtime_ms: current.mtime_ms,
      base_sha256: current.sha256,
    }]);
    expect(h.server.of('upload')).toHaveLength(uploads);
    expect(summary).toMatchObject({
      state: 'done', complete: true, missing: 0,
      skipped: [{ path: 'a.txt', reason: 'user' }],
    });
  });

  test('E-skip-5: a moved-on-server version is listed again and never overwritten', async () => {
    const h = harnessWith({ 'a.txt': 'local' });
    h.server.addVersion('a.txt', 'v1');
    skip(h, ['a.txt']);
    await h.engine.backupFolder(ID);

    const v2 = h.server.addVersion('a.txt', 'v2');
    expect(h.server.files.get('a.txt')).toHaveLength(2);

    const summary = await h.engine.backupFolder(ID);

    expect(h.server.of('files')).toHaveLength(4); // two runs, each with a held re-read
    expect(h.server.of('entries').at(-1).body.entries).toEqual([{
      path: 'a.txt', sha256: v2.sha256, size: v2.size, mtime_ms: v2.mtime_ms,
      base_sha256: v2.sha256,
    }]);
    expect(h.server.files.get('a.txt')).toHaveLength(2);
    expect([...h.server.files.keys()]).toEqual(['a.txt']);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(summary).toMatchObject({ state: 'done', complete: true, uploaded: 0 });
  });

  test('E-skip-6: a skipped path with no live row sends no entry and still counts', async () => {
    const h = harnessWith({ 'a.txt': 'local' });
    skip(h, ['a.txt']);

    const summary = await h.engine.backupFolder(ID);

    expect(h.server.of('entries')).toHaveLength(0);
    expect(h.server.sentEntries()).toEqual([]);
    expect(summary).toMatchObject({
      state: 'done', complete: true, errors: [],
      skipped: [{ path: 'a.txt', reason: 'user' }],
    });
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
  });

  test('E-skip-7: a failed skip list stops the run before any scan or finish', async () => {
    const h = harnessWith({ 'a.txt': 'local' });
    h.server.addVersion('a.txt', 'local');
    skip(h, ['a.txt']);
    h.server.on('files', () => reply(500, { error: 'server_error' }));

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({ state: 'server_unavailable', complete: false });
    expect(h.server.of('scans')).toHaveLength(0);
    expect(h.server.of('finish')).toHaveLength(0);
  });

  test('E-skip-8: localStatus reports the paths, does not hash them and leaves statuses out', async () => {
    const h = harnessWith({ 'a.txt': 'local a', 'b.txt': 'local b' });
    h.server.addVersion('a.txt', 'local a');
    skip(h, ['a.txt']);

    const result = await h.engine.localStatus(ID);

    expect(result.skippedPaths).toEqual(['a.txt']);
    expect(result.skippedPaths).not.toBe(h.config.folders[ID].skipped);
    // The skipped path is never hashed; the new file is hashed and indexed.
    expect(h.hashedPaths()).toEqual(['b.txt']);
    expect(Object.hasOwn(result.statuses, 'a.txt')).toBe(false);
    expect(result.statuses['b.txt']).toBe('new');
    expect(h.indexKeys()).toEqual(['b.txt']);
    expect(h.readIndex().entries['b.txt']).toMatchObject({
      sha256: sha256('local b'), serverSha256: null,
    });
  });

  test('E-skip-9: a scanner error for a skipped path is dropped and keeps the run complete', async () => {
    const h = harnessWith({ 'a.txt': 'local a', 'b.txt': 'b' });
    skip(h, ['a.txt']);
    // The scanner marks the whole scan incomplete for the skipped path's own error.
    h.scanFolder.mockImplementation(async (root, options) => {
      const real = await scanner.scanFolder(root, options);
      return { ...real, complete: false, errors: [...real.errors, { path: 'a.txt', code: 'read_failed' }] };
    });

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({
      state: 'done', complete: true, errors: [],
      skipped: [{ path: 'a.txt', reason: 'user' }],
    });
    expect(summary.errors.some((e) => e.path === 'a.txt')).toBe(false);
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
  });

  test('E-skip-14: a non-skipped scan error keeps the run incomplete and stays in the summary', async () => {
    const h = harnessWith({ 'a.txt': 'a', 'bad.txt': 'b' });
    skip(h, ['a.txt']);
    // Both errors mark the scan incomplete: one is the skip's own, one is genuine.
    h.scanFolder.mockImplementation(async (root, options) => {
      const real = await scanner.scanFolder(root, options);
      return {
        ...real,
        complete: false,
        errors: [
          ...real.errors,
          { path: 'a.txt', code: 'read_failed' },
          { path: 'bad.txt', code: 'read_failed' },
        ],
      };
    });

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({ state: 'done', complete: false });
    expect(summary.errors.map((e) => e.path)).toContain('bad.txt');
    expect(summary.errors.map((e) => e.path)).not.toContain('a.txt');
    expect(h.server.of('finish')[0].body).toEqual({ complete: false });
  });

  testLinks('E-skip-13: a skipped path the scanner also skips is counted once', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    fs.symlinkSync(path.join(h.root, 'a.txt'), path.join(h.root, 'link'));
    skip(h, ['link']);

    const summary = await h.engine.backupFolder(ID);

    expect(summary.skipped.filter((s) => s.path === 'link')).toHaveLength(1);
    expect(engineSummaryToast(summary).message).toContain('1 skipped');
  });

  test('E-skip-10: a folder with only skipped files has no folder_empty warning', async () => {
    const h = harnessWith({ 'only.txt': 'only' });
    const serverOnly = h.server.addVersion('only.txt', 'only');
    h.server.folderStats = { file_count: 1, missing_count: 0 };
    skip(h, ['only.txt']);

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({ state: 'done', complete: true, uploaded: 0 });
    expect(summary.warning).toBeUndefined();
    expect(heldFor(h, 'only.txt')).toEqual({
      path: 'only.txt', sha256: serverOnly.sha256, size: serverOnly.size, mtime_ms: serverOnly.mtime_ms,
      base_sha256: serverOnly.sha256,
    });
  });

  test('E-skip-15: a skipped server row changed meanwhile is sent with the new sha, size and mtime', async () => {
    const h = harnessWith({ 'a.txt': 'local' });
    h.server.addVersion('a.txt', 'old');
    skip(h, ['a.txt']);
    let fresh;
    h.server.on('files', (call, next) => {
      const res = next();
      if (call.n === 1) fresh = h.server.addVersion('a.txt', 'new content', { mtime_ms: 1700000000000 });
      return res;
    });

    const summary = await h.engine.backupFolder(ID);

    expect(heldFor(h, 'a.txt')).toEqual({
      path: 'a.txt', sha256: fresh.sha256, size: fresh.size, mtime_ms: fresh.mtime_ms,
      base_sha256: fresh.sha256,
    });
    expect(summary).toMatchObject({ state: 'done' });
  });

  test('E-skip-16: a skipped server row binned meanwhile gets no entry', async () => {
    const h = harnessWith({ 'a.txt': 'local' });
    h.server.addVersion('a.txt', 'old');
    skip(h, ['a.txt']);
    h.server.on('files', (call, next) => {
      const res = next();
      if (call.n === 1) h.server.files.delete('a.txt');
      return res;
    });

    const summary = await h.engine.backupFolder(ID);

    expect(heldFor(h, 'a.txt')).toBeUndefined();
    expect(summary).toMatchObject({ state: 'done' });
  });

  test('E-skip-11: single-file actions still work on a skipped path', async () => {
    const h = harnessWith({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'local c' });
    skip(h, ['a.txt', 'b.txt', 'c.txt']);
    const serverC = h.server.addVersion('c.txt', 'server c');

    await expect(h.engine.backupFile(ID, 'a.txt')).resolves.toMatchObject({ status: 'uploaded' });
    await expect(h.engine.moveToCloudOnly(ID, 'b.txt')).resolves.toEqual({ status: 'moved' });
    await expect(h.engine.restore({ folderId: ID, path: 'c.txt', versionId: serverC.id }))
      .resolves.toMatchObject({ status: 'restored' });
    expect(read(h.root, 'c.txt')).toBe('server c');
    expect(fs.existsSync(path.join(h.root, 'b.txt'))).toBe(false);
  });

  test.each([
    ['a string', 'a.txt'],
    ['a number', 42],
    ['an object', {}],
    ['an array with no strings', [5, null]],
  ])('E-skip-12: an invalid skipped value (%s) is ignored', async (_label, value) => {
    const h = harnessWith({ 'a.txt': 'a', 'b.txt': 'b' });
    h.config.folders[ID] = { localPath: h.root, skipped: value };

    const summary = await h.engine.backupFolder(ID);

    expect(h.hashedPaths()).toEqual(['a.txt', 'b.txt']);
    expect(h.server.sentEntries().map((e) => e.path).sort()).toEqual(['a.txt', 'b.txt']);
    expect(summary).toMatchObject({ state: 'done', complete: true, uploaded: 2, skipped: [] });
  });
});

// ---------------------------------------------------------------------------
// Source exclusions: the server's rules decide what leaves the machine.
// ---------------------------------------------------------------------------

describe('source exclusions', () => {
  const rules = (h, patterns) => h.server.setExclusions(ID, patterns);

  test('a local excluded file is not uploaded, and the summary counts it', async () => {
    const h = harnessWith({ 'saves/w/session.lock': 'lock', 'saves/w/level.dat': 'world' });
    rules(h, ['session.lock']);

    const summary = await h.engine.backupFolder(ID);

    expect(uploadPaths(h.server)).toEqual(['saves/w/level.dat']);
    expect(summary).toMatchObject({ state: 'done', complete: true, excluded: 1 });
    // One rules fetch for the whole run.
    expect(h.server.of('exclusions')).toHaveLength(1);
  });

  test('an excluded local file is reported as skipped, so its folder is not "not backed up"', async () => {
    const h = harnessWith({ 'saves/w/session.lock': 'lock', 'saves/w/level.dat': 'world' });
    rules(h, ['session.lock']);

    const result = await h.engine.localStatus(ID);

    expect(result.skippedPaths).toContain('saves/w/session.lock');
    expect(result.skippedPaths).not.toContain('saves/w/level.dat');
    expect(result.statuses['saves/w/session.lock']).toBeUndefined();
  });

  test('a server file at an excluded path with no local copy is held, not dropped', async () => {
    const h = makeHarness();
    const held = h.server.addVersion('saves/w/session.lock', 'server lock');
    rules(h, ['session.lock']);

    const summary = await h.engine.backupFolder(ID);

    const sent = h.server.sentEntries().find((e) => e.path === 'saves/w/session.lock');
    expect(sent).toEqual({
      path: 'saves/w/session.lock', sha256: held.sha256, size: held.size, mtime_ms: held.mtime_ms,
      base_sha256: held.sha256,
    });
    expect(sent.restored_from_version_id).toBeUndefined();
    expect(summary).toMatchObject({ state: 'done', complete: true, missing: 0 });
  });

  test('a server dir at an excluded path is held as a dir entry', async () => {
    const h = makeHarness();
    h.server.addDir('saves/old');
    rules(h, ['saves/old']);

    const summary = await h.engine.backupFolder(ID);

    expect(h.server.sentEntries()).toContainEqual({ path: 'saves/old', kind: 'dir' });
    expect(summary).toMatchObject({ state: 'done', complete: true, missing: 0 });
  });

  test('a path that is both a local file and a held server dir is sent once, as the file', async () => {
    const h = harnessWith({ old: 'local content' });
    h.server.addDir('old');
    // A dir-only rule holds the server dir and leaves the local file alone.
    rules(h, ['old/']);

    const summary = await h.engine.backupFolder(ID);

    const sent = h.server.sentEntries().filter((e) => e.path === 'old');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      path: 'old', sha256: sha256('local content'), size: 13, mtime_ms: expect.any(Number),
      base_sha256: '',
    });
    expect(sent[0].kind).toBeUndefined();
    // One row per path: a second one for the held dir would make the server answer invalid.
    expect(summary).toMatchObject({ state: 'done', complete: true });
  });

  test('a negation brings a file back', async () => {
    const h = harnessWith({ 'x.log': 'x', 'keep.log': 'keep', 'other.txt': 'o' });
    rules(h, ['*.log', '!keep.log']);

    const summary = await h.engine.backupFolder(ID);

    expect(uploadPaths(h.server)).toEqual(['keep.log', 'other.txt']);
    expect(summary).toMatchObject({ state: 'done', excluded: 1 });
  });

  test('an excluded-only root with a live server file has no folder_empty warning', async () => {
    const h = harnessWith({ 'x.log': 'x' });
    h.server.addVersion('keep.txt', 'keep');
    rules(h, ['*.log']);

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({ state: 'done', complete: true });
    expect(summary.warning).toBeUndefined();
  });

  test('a failed rules fetch ends the run with nothing uploaded', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('exclusions', () => reply(500, { error: 'server_error' }));

    await expect(h.engine.backupFolder(ID))
      .resolves.toMatchObject({ state: 'server_unavailable', complete: false, uploaded: 0 });
    expect(h.server.routes()).toEqual(['exclusions']);
    expect(h.server.of('upload')).toHaveLength(0);
  });

  test('previewExclusions lists exactly the paths the backup skips', async () => {
    const h = harnessWith({ 'a/session.lock': 'l', 'keep.txt': 'k', 'b/x.log': 'x' });
    rules(h, ['*.log', 'session.lock']);

    const preview = await h.engine.previewExclusions(ID);

    expect(preview.count).toBe(2);
    expect([...preview.paths].sort()).toEqual(['a/session.lock', 'b/x.log']);
    expect(preview.truncated).toBe(false);
    await h.engine.backupFolder(ID);
    expect(uploadPaths(h.server)).toEqual(['keep.txt']);
  });

  test('backupFile on an excluded path rejects excluded, with no upload', async () => {
    const h = harnessWith({ 'x.log': 'x' });
    rules(h, ['*.log']);

    await expect(h.engine.backupFile(ID, 'x.log')).rejects.toMatchObject(engineError('excluded'));
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(h.server.routes()).toEqual(['exclusions']);
    expect(h.server.of('upload')).toHaveLength(0);
  });

  test('moveToCloudOnly on an excluded path rejects and keeps the local file', async () => {
    const h = harnessWith({ 'x.log': 'x' });
    rules(h, ['*.log']);

    await expect(h.engine.moveToCloudOnly(ID, 'x.log')).rejects.toMatchObject(engineError('excluded'));
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(h.server.routes()).toEqual(['exclusions']);
    expect(read(h.root, 'x.log')).toBe('x');
    expect(h.server.of('upload')).toHaveLength(0);
  });

  test('restore of an excluded server path rejects excluded, with no local change and no temp file', async () => {
    const h = makeHarness();
    write(h.root, 'session.lock', 'local');
    const v = h.server.addVersion('session.lock', 'server');
    rules(h, ['session.lock']);

    await expect(h.engine.restore({ folderId: ID, path: 'session.lock', versionId: v.id }))
      .rejects.toMatchObject(engineError('excluded'));
    expect(h.server.routes()).toEqual(['exclusions']);
    expect(read(h.root, 'session.lock')).toBe('local');
    expect(listTree(h.root)).toEqual(['session.lock']);
    expect(h.server.of('content')).toHaveLength(0);
  });

  test('localStatus keeps an excluded server file out of cloudOnly', async () => {
    const h = makeHarness();
    h.server.addVersion('session.lock', 'x');
    h.server.addVersion('gone.txt', 'g');
    rules(h, ['session.lock']);

    const result = await h.engine.localStatus(ID);

    expect(result.cloudOnly.map((f) => f.path)).toEqual(['gone.txt']);
    expect(h.server.of('exclusions')).toHaveLength(1);
  });

  test.each([
    ['darwin', 'sensitive', { realpath: async () => { throw fsError('ENOENT'); } }],
    ['darwin', 'insensitive', { realpath: async (p) => String(p).toLowerCase() }],
    ['win32', 'insensitive', {}],
  ])('a preview download on %s sends X-Exclusion-Case: %s', async (platform, mode, overrides) => {
    const h = makeHarness({ platform, fs: fsWith(overrides) });
    const v = h.server.addVersion('a.txt', 'data');
    const dest = path.join(h.outside, 'clip');

    await expect(h.engine.saveServerPreview({ folderId: ID, path: 'a.txt', versionId: v.id, dest }))
      .resolves.toEqual({ size: 4 });

    expect(h.server.of('content')[0].options.headers).toEqual({ 'X-Exclusion-Case': mode });
  });

  test('a held-by-rules path keeps its index entry after a complete run', async () => {
    const h = harnessWith({ 'keep.txt': 'k' });
    h.server.addVersion('session.lock', 'server lock');
    rules(h, ['session.lock']);
    const index = emptyIndex();
    index.serverUrl = SERVER_URL;
    index.root = h.root;
    index.entries['session.lock'] = { size: 11, mtimeMs: MTIME, ino: '1', sha256: sha256('server lock') };
    saveIndex(h.indexPath(), index);

    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', complete: true });

    expect(h.indexKeys()).toEqual(['keep.txt', 'session.lock']);
  });
});

// ---------------------------------------------------------------------------
// The volume's case mode, probed once per root.
// ---------------------------------------------------------------------------

describe('volume case', () => {
  const rules = (h, patterns) => h.server.setExclusions(ID, patterns);
  // A realpath that folds case, as on a macOS volume.
  const folding = () => {
    const realpath = jest.fn(async (p) => String(p).toLowerCase());
    return { realpath, fs: fsWith({ realpath }) };
  };

  test('the volume is probed once per root and cached', async () => {
    const { realpath, fs } = folding();
    const h = makeHarness({ platform: 'darwin', fs });

    await expect(h.engine.exclusionCase(ID)).resolves.toBe('insensitive');
    await expect(h.engine.exclusionCase(ID)).resolves.toBe('insensitive');
    expect(realpath).toHaveBeenCalledTimes(2);
  });

  test('a failed probe is not cached, so the next call probes again', async () => {
    let calls = 0;
    const realpath = jest.fn(async (p) => {
      calls += 1;
      if (calls === 1) throw fsError('EIO');
      return String(p).toLowerCase();
    });
    const h = makeHarness({ platform: 'darwin', fs: fsWith({ realpath }) });

    await expect(h.engine.exclusionCase(ID)).resolves.toBe('sensitive');
    await expect(h.engine.exclusionCase(ID)).resolves.toBe('insensitive');
    expect(realpath).toHaveBeenCalledTimes(3);
  });

  test('the matcher uses the probed case mode', async () => {
    const { fs } = folding();
    const h = harnessWith({ 'a.tmp': 'x' }, { platform: 'darwin', fs });
    rules(h, ['*.TMP']);

    const summary = await h.engine.backupFolder(ID);

    expect(summary).toMatchObject({ state: 'done', excluded: 1 });
  });
});

// ---------------------------------------------------------------------------
// Held rows are re-read after the first list and before they are sent.
// ---------------------------------------------------------------------------

describe('held rows are re-read before they are sent', () => {
  const rules = (h, patterns) => h.server.setExclusions(ID, patterns);
  const heldFor = (h, rel) => h.server.sentEntries().find((e) => e.path === rel);
  // Runs fn after the first response of a route is built, so the row is already in it.
  const afterFirst = (h, route, fn) => h.server.on(route, (call, next) => {
    const res = next();
    if (call.n === 1) fn();
    return res;
  });

  test('a held file whose server row changed is sent with the new sha, size and mtime', async () => {
    const h = makeHarness();
    h.server.addVersion('saves/w/session.lock', 'old');
    rules(h, ['session.lock']);
    let fresh;
    afterFirst(h, 'files', () => {
      fresh = h.server.addVersion('saves/w/session.lock', 'new content', { mtime_ms: 1700000000000 });
    });

    const summary = await h.engine.backupFolder(ID);

    expect(heldFor(h, 'saves/w/session.lock')).toEqual({
      path: 'saves/w/session.lock', sha256: fresh.sha256, size: fresh.size, mtime_ms: fresh.mtime_ms,
      base_sha256: fresh.sha256,
    });
    expect(h.server.of('files')).toHaveLength(2);
    expect(summary).toMatchObject({ state: 'done' });
  });

  test('a held file binned after the first list is not sent', async () => {
    const h = makeHarness();
    h.server.addVersion('saves/w/session.lock', 'old');
    rules(h, ['session.lock']);
    afterFirst(h, 'files', () => h.server.files.delete('saves/w/session.lock'));

    const summary = await h.engine.backupFolder(ID);

    expect(heldFor(h, 'saves/w/session.lock')).toBeUndefined();
    expect(summary).toMatchObject({ state: 'done' });
  });

  test('a held dir row deleted after the first list is not sent', async () => {
    const h = makeHarness();
    h.server.addDir('saves/old');
    rules(h, ['saves/old']);
    afterFirst(h, 'dirs', () => {
      h.server.dirs = h.server.dirs.filter((d) => d.path !== 'saves/old');
    });

    await h.engine.backupFolder(ID);

    expect(h.server.sentEntries()).not.toContainEqual({ path: 'saves/old', kind: 'dir' });
  });

  test('a held dir only marked missing is still sent', async () => {
    const h = makeHarness();
    h.server.addDir('saves/old');
    rules(h, ['saves/old']);
    afterFirst(h, 'dirs', () => { h.server.dirs[0].missing_since = 123; });

    await h.engine.backupFolder(ID);

    expect(h.server.sentEntries()).toContainEqual({ path: 'saves/old', kind: 'dir' });
  });

  test('getExclusions waits for the folder queue behind a running backup', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    rules(h, ['*.log']);
    const gate = deferred();
    h.server.on('entries', async (call, next) => {
      await gate.promise;
      return next();
    });

    const run = h.engine.backupFolder(ID);
    await waitFor(() => h.server.of('entries').length === 1);
    expect(h.server.of('exclusions')).toHaveLength(1);

    const queued = h.engine.getExclusions(ID);
    await delay(10);
    expect(h.server.of('exclusions')).toHaveLength(1);

    gate.resolve();
    await run;
    await queued;
    expect(h.server.of('exclusions')).toHaveLength(2);
    const routes = h.server.routes();
    expect(routes.lastIndexOf('exclusions')).toBeGreaterThan(routes.lastIndexOf('finish'));
  });
});

// ---------------------------------------------------------------------------
// Windows names. No case here touches the real file system below the root.
// ---------------------------------------------------------------------------

describe('Windows names that cannot be confined', () => {
  const WIN_ROOT = 'C:\\r';
  const SHA = sha256('ok');
  const stat = (p, ino) => ({ path: p, size: 2, mtimeMs: MTIME, ino });
  const ENTRIES = [stat('notes.', '11'), stat('x ', '12'), stat('ok.txt', '13')];

  function winHarness(entries, indexed = ['ok.txt']) {
    const h = makeHarness({ platform: 'win32' });
    h.config.folders[ID] = { localPath: WIN_ROOT };
    h.scanFolder.mockImplementation(async () => ({
      rootOk: true, complete: true, entries: entries.map((e) => ({ ...e })), errors: [], skipped: [],
    }));
    h.hashFile.mockImplementation(async () => { throw new Error('hashFile must not be called'); });
    const index = emptyIndex();
    index.serverUrl = SERVER_URL;
    index.root = WIN_ROOT;
    for (const name of indexed) {
      const e = ENTRIES.find((x) => x.path === name);
      index.entries[name] = { size: e.size, mtimeMs: e.mtimeMs, ino: e.ino, sha256: SHA };
    }
    saveIndex(h.indexPath(), index);
    h.server.defaultStatus = 'unchanged';
    return h;
  }

  const INVALID = [{ path: 'notes.', code: 'invalid_local_name' }, { path: 'x ', code: 'invalid_local_name' }];

  test.each([
    ['only the good file in the index', ['ok.txt']],
    ['a matching index entry for a bad name too', ['ok.txt', 'notes.']],
  ])('E25: with %s, bad names are errors and are not sent', async (_label, indexed) => {
    const h = winHarness(ENTRIES, indexed);
    const summary = await h.engine.backupFolder(ID);
    expect(byPath(summary.errors)).toEqual(INVALID);
    expect(h.server.sentEntries().map((e) => e.path)).toEqual(['ok.txt']);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(h.server.of('finish')[0].body).toEqual({ complete: false });
    expect(summary).toMatchObject({ state: 'done', complete: false, unchanged: 1 });
  });

  test('E25: a folder with only bad names finishes incomplete', async () => {
    const h = winHarness(ENTRIES.slice(0, 2), []);
    h.server.folderStats = { file_count: 3, missing_count: 0 };
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', complete: false });
    expect(h.server.of('entries')).toHaveLength(0);
    expect(h.server.of('finish')[0].body).toEqual({ complete: false });
    expect(h.hashFile).not.toHaveBeenCalled();
  });

  test('E25: localStatus gives bad names no status and does not list them as cloud only', async () => {
    const h = winHarness(ENTRIES);
    for (const name of ['notes.', 'x ', 'ok.txt']) h.server.addVersion(name, 'ok');
    const result = await h.engine.localStatus(ID);
    expect(Object.keys(result.statuses)).toEqual(['ok.txt']);
    expect(result.statuses['ok.txt']).toBe('done');
    expect(result.cloudOnly).toEqual([]);
    expect(result.complete).toBe(false);
    expect(h.hashFile).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// backupFile and moveToCloudOnly
// ---------------------------------------------------------------------------

describe('the clean flag of the finish request', () => {
  const finishBody = (h) => h.server.of('finish')[0].body;
  /** A server whose folder list has the field. */
  const checking = (files, lastCheckedAt = null) => {
    const h = harnessWith(files);
    h.server.folderStats = { last_checked_at: lastCheckedAt };
    return h;
  };

  test.each([null, 1600000000000])('a good run sends clean:true when last_checked_at is %s', async (at) => {
    const h = checking({ a: '1' }, at);
    await h.engine.backupFolder(ID);
    expect(finishBody(h)).toStrictEqual({ complete: true, clean: true });
  });

  test('a run with one upload error sends complete:true and clean:false', async () => {
    const h = checking({ a: '1', b: '2' });
    h.server.on('upload', (call, next) => (
      call.query.get('path') === 'a' ? reply(507, { error: 'server storage is full' }) : next()));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({
      state: 'done', complete: true, errors: [{ path: 'a', code: 'upload_507' }],
    });
    expect(finishBody(h)).toStrictEqual({ complete: true, clean: false });
  });

  test('an incomplete run is not clean', async () => {
    const h = checking({});
    h.server.folderStats.file_count = 3;
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ warning: 'folder_empty' });
    expect(finishBody(h)).toStrictEqual({ complete: false, clean: false });
  });

  // Windows cannot create these names, so there is no such file to leave out there.
  (onWindows ? test.skip : test).each(['a\\b', 'line\nbreak'])(
    'a file left out for its name %j makes a complete run unclean', async (name) => {
      const h = checking({ ok: '1', [name]: '2' });
      const summary = await h.engine.backupFolder(ID);
      expect(summary).toMatchObject({
        state: 'done', complete: true, errors: [], skipped: [{ path: name, reason: 'unsupported_name' }],
      });
      expect(h.server.sentEntries().map((e) => e.path)).toEqual(['ok']);
      expect(finishBody(h)).toStrictEqual({ complete: true, clean: false });
    },
  );

  (onWindows ? test.skip : test)('a left-out link does not make the run unclean', async () => {
    const h = checking({ ok: '1' });
    fs.symlinkSync(path.join(h.root, 'ok'), path.join(h.root, 'link'));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({
      skipped: [{ path: 'link', reason: 'symlink' }],
    });
    expect(finishBody(h)).toStrictEqual({ complete: true, clean: true });
  });

  test('a server without the field gets complete only, also after a file error', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('upload', () => reply(507, { error: 'server storage is full' }));
    await h.engine.backupFolder(ID);
    expect(finishBody(h)).toStrictEqual({ complete: true });
  });
});

describe('backupFile', () => {
  test('F1: uploads one file with no scan_id and reports the result', async () => {
    const h = harnessWith({ 'd/a #.txt': 'alpha' });
    setMtime(path.join(h.root, 'd', 'a #.txt'));
    const result = await h.engine.backupFile(ID, 'd/a #.txt');
    expect(result).toEqual({ status: 'uploaded', version: 1, sha256: sha256('alpha'), inBin: false });
    expect(h.server.routes()).toEqual(['exclusions', 'upload']);
    const [put] = h.server.of('upload');
    expect(put.query.has('scan_id')).toBe(false);
    expect(put.url).toBe('/backup/api/folders/7/file/content?path=' + encodeURIComponent('d/a #.txt'));
    expect(header(put.headers, 'X-Checksum-SHA256')).toBe(sha256('alpha'));
    expect(header(put.headers, 'X-File-Size')).toBe('5');
    expect(header(put.headers, 'X-Mtime-Ms')).toBe(String(MTIME));
    // An explicit single-file backup sends no base precondition.
    expect(header(put.headers, 'X-Base-Sha256')).toBeUndefined();
    expect(h.readIndex().version).toBe(2);
    expect(h.readIndex().entries['d/a #.txt']).toMatchObject({
      sha256: sha256('alpha'), serverSha256: sha256('alpha'),
    });
  });

  test('F1: backupFile replaces a newer server current and sets the new base', async () => {
    const h = harnessWith({ a: 'local-new' });
    h.server.addVersion('a', 'server-new');
    const result = await h.engine.backupFile(ID, 'a');
    expect(result).toEqual({ status: 'uploaded', version: 2, sha256: sha256('local-new'), inBin: false });
    const [put] = h.server.of('upload');
    expect(header(put.headers, 'X-Base-Sha256')).toBeUndefined();
    expect(h.server.current('a').sha256).toBe(sha256('local-new'));
    expect(h.server.files.get('a')).toHaveLength(2);
    expect(h.readIndex().entries.a).toMatchObject({
      sha256: sha256('local-new'), serverSha256: sha256('local-new'),
    });
  });

  test('F1: an unchanged file is reported as unchanged, with inBin', async () => {
    const h = harnessWith({ a: '1' });
    h.server.addVersion('a', '1');
    h.server.on('upload', (call, next) => {
      const result = next();
      result.body.in_bin = true;
      return result;
    });
    await expect(h.engine.backupFile(String(ID), 'a'))
      .resolves.toEqual({ status: 'unchanged', version: 1, sha256: sha256('1'), inBin: true });
  });

  test('F1: the file is hashed again even when the index matches', async () => {
    const h = harnessWith({ a: '1' });
    await h.engine.backupFolder(ID);
    h.hashFile.mockClear();
    await h.engine.backupFile(ID, 'a');
    expect(h.hashFile).toHaveBeenCalled();
  });

  test.each(['../x', '/etc/x', 'a\\b', '', 'a//b', 'a\uD800'])('F2: the path %j is unsupported_path', async (rel) => {
    const h = makeHarness();
    await expect(h.engine.backupFile(ID, rel)).rejects.toMatchObject(engineError('unsupported_path'));
    expect(h.server.calls).toEqual([]);
  });

  test('F2: an unlinked folder is not_linked', async () => {
    const h = harnessWith({ a: '1' });
    h.config.folders = {};
    await expect(h.engine.backupFile(ID, 'a')).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.calls).toEqual([]);
  });

  test('F2: a missing file is local_missing, and a directory is local_not_file', async () => {
    const h = harnessWith({ 'd/x': '1' });
    await expect(h.engine.backupFile(ID, 'none')).rejects.toMatchObject(engineError('local_missing'));
    await expect(h.engine.backupFile(ID, 'd')).rejects.toMatchObject(engineError('local_not_file'));
    expect(h.server.routes()).toEqual(['exclusions', 'exclusions']);
  });

  test('F2: a missing root is root_unavailable', async () => {
    const h = makeHarness();
    fs.rmdirSync(h.root);
    await expect(h.engine.backupFile(ID, 'a')).rejects.toMatchObject(engineError('root_unavailable'));
    expect(fs.existsSync(h.root)).toBe(false);
  });

  testLinks('F2: a linked target is symlink_target', async () => {
    const h = makeHarness();
    write(h.outside, 'o', 'x');
    fs.symlinkSync(path.join(h.outside, 'o'), path.join(h.root, 'a'));
    await expect(h.engine.backupFile(ID, 'a')).rejects.toMatchObject(engineError('symlink_target'));
    expect(h.server.routes()).toEqual(['exclusions']);
  });

  test.each([
    ['changed_during_read', 'changed_during_read'],
    ['EACCES', 'read_failed'],
  ])('F2: a hash failure %s is %s', async (code, reported) => {
    const h = harnessWith({ a: '1' });
    h.hashFile.mockImplementation(async () => { throw fsError(code); });
    await expect(h.engine.backupFile(ID, 'a')).rejects.toMatchObject(engineError(reported));
    expect(h.server.routes()).toEqual(['exclusions']);
  });

  test.each([
    ['410', inBinFolder, 'folder_in_bin', {}],
    ['404 for a deleted folder', notFound, 'folder_deleted', {}],
    ['401', unauthorized, 'signed_out', {}],
    ['auth 503', authDown, 'auth_unavailable', {}],
    ['lasting busy', () => busy(2000), 'server_unavailable', { retryAfterMs: 2000 }],
    ['lasting 408', bodyTimeout, 'server_unavailable', { retryAfterMs: 5000 }],
    ['a bad 200 shape', () => reply(200, { ok: true }), 'server_unavailable', {}],
    ['a network error', throwTransport('network'), 'server_unavailable', {}],
    ['a timeout', throwTransport('timeout'), 'server_unavailable', {}],
    ['a local read error', throwTransport('local_read', { fsCode: 'EIO' }), 'read_failed', {}],
    ['500', () => reply(500, { error: 'server_error' }), 'upload_failed', { status: 500 }],
    ['507', () => reply(507, { error: 'full' }), 'upload_failed', { status: 507 }],
  ])('F2: an upload answer of %s throws %s', async (_label, answer, code, extra) => {
    const h = harnessWith({ a: '1' });
    h.server.on('upload', answer);
    if (answer === notFound) h.server.on('probe', notFound);
    await expect(h.engine.backupFile(ID, 'a')).rejects.toMatchObject(engineError(code, extra));
  });
});

describe('moveToCloudOnly', () => {
  test('F3: removes the file after a good upload', async () => {
    const h = harnessWith({ 'd/a': '1', 'd/b': '2' });
    await expect(h.engine.moveToCloudOnly(ID, 'd/a')).resolves.toEqual({ status: 'moved' });
    expect(listTree(h.root)).toEqual(['d', 'd/b']);
    expect(h.server.of('upload')[0].bytes.toString()).toBe('1');
  });

  test('F3: a file that changed after the upload is kept', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('upload', (call, next) => {
      const result = next();
      write(h.root, 'a', 'newer');
      return result;
    });
    await expect(h.engine.moveToCloudOnly(ID, 'a')).rejects.toMatchObject(engineError('local_changed'));
    expect(read(h.root, 'a')).toBe('newer');
  });

  test.each([
    ['500', () => reply(500, { error: 'server_error' }), 'upload_failed'],
    ['410', inBinFolder, 'folder_in_bin'],
    ['a bad shape', () => reply(200, null), 'server_unavailable'],
    ['a network error', throwTransport('network'), 'server_unavailable'],
    ['401', unauthorized, 'signed_out'],
  ])('F3: after an upload answer of %s the file is kept', async (_label, answer, code) => {
    const h = harnessWith({ a: '1' });
    h.server.on('upload', answer);
    await expect(h.engine.moveToCloudOnly(ID, 'a')).rejects.toMatchObject(engineError(code));
    expect(read(h.root, 'a')).toBe('1');
  });

  test('F3: a link that changes during the upload keeps the file', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('upload', (call, next) => {
      const result = next();
      delete h.config.folders[ID];
      return result;
    });
    await expect(h.engine.moveToCloudOnly(ID, 'a')).rejects.toMatchObject(engineError('not_linked'));
    expect(read(h.root, 'a')).toBe('1');
  });

  const failingUnlink = (code) => fsWith({ unlink: async () => { throw fsError(code); } });

  test.each(['EPERM', 'EBUSY', 'EACCES', 'EIO'])('F3: %s from unlink is file_in_use', async (code) => {
    const h = harnessWith({ a: '1' }, { fs: failingUnlink(code) });
    await expect(h.engine.moveToCloudOnly(ID, 'a')).rejects.toMatchObject(engineError('file_in_use'));
    expect(read(h.root, 'a')).toBe('1');
  });

  test('F3: a file that is already gone at unlink counts as moved', async () => {
    const h = harnessWith({ a: '1' }, { fs: failingUnlink('ENOENT') });
    await expect(h.engine.moveToCloudOnly(ID, 'a')).resolves.toEqual({ status: 'moved' });
  });

  test('F3: an unexpected path check error is read_failed with its cause', async () => {
    const injected = fsWith({
      realpath: async (p, ...rest) => {
        if (String(p).endsWith('sub')) throw fsError('EIO');
        return fs.promises.realpath(p, ...rest);
      },
    });
    const h = harnessWith({ 'sub/a': '1' }, { fs: injected });
    for (const call of [
      () => h.engine.backupFile(ID, 'sub/a'),
      () => h.engine.moveToCloudOnly(ID, 'sub/a'),
      () => h.engine.restore({ folderId: ID, path: 'sub/a' }),
    ]) {
      const error = await attempt(call).catch((e) => e);
      expect(error).toMatchObject(engineError('read_failed'));
      expect(error.cause).toMatchObject({ code: 'EIO' });
    }
    expect(read(h.root, 'sub/a')).toBe('1');
  });
});

describe('ignored names in single-file operations', () => {
  const NAMES = ['desktop.ini', 'd/~$a.docx', '._dir/a'];

  test.each(NAMES)('F4: %j is unsupported_path, with no call, and the file stays', async (rel) => {
    const h = harnessWith({ [rel]: 'x' });
    await expect(h.engine.backupFile(ID, rel)).rejects.toMatchObject(engineError('unsupported_path'));
    await expect(h.engine.moveToCloudOnly(ID, rel)).rejects.toMatchObject(engineError('unsupported_path'));
    expect(h.server.calls).toEqual([]);
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(read(h.root, rel)).toBe('x');
  });

  test.each(NAMES)('F4: a restore over a differing %j still uploads the local content first', async (rel) => {
    const h = harnessWith({ [rel]: 'local only' });
    const v = h.server.addVersion(rel, 'server');
    await expect(h.engine.restore({ folderId: ID, path: rel }))
      .resolves.toEqual({ status: 'restored', preserved: true, uploaded: true });
    // The preserve made a new current version, so the restored content is uploaded too.
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'upload', 'content', 'upload']);
    const puts = h.server.of('upload');
    expect(puts[0].bytes.toString()).toBe('local only');
    expect(header(puts[1].headers, 'X-Restored-From-Version-Id')).toBe(String(v.id));
    expect(puts[1].bytes.toString()).toBe('server');
    expect(read(h.root, rel)).toBe('server');
  });
});

// ---------------------------------------------------------------------------
// restore
// ---------------------------------------------------------------------------

/** a.txt has versions "one" and "two" on the server. local is the content on this computer. */
function restoreHarness(local, options) {
  const h = makeHarness(options);
  if (local !== undefined) write(h.root, 'a.txt', local);
  h.v1 = h.server.addVersion('a.txt', 'one');
  h.v2 = h.server.addVersion('a.txt', 'two');
  h.restore = (versionId, rel = 'a.txt') => h.engine.restore({ folderId: ID, path: rel, versionId });
  return h;
}

/** Leaves a stale pending-restore marker in the saved index, as an earlier failed upload would. */
function seedPendingRestore(h, rel = 'a.txt') {
  const index = emptyIndex();
  index.serverUrl = SERVER_URL;
  index.root = h.root;
  index.pendingRestore[rel] = { versionId: h.v1.id, sha256: h.v1.sha256 };
  saveIndex(h.indexPath(), index);
}

describe('restore', () => {
  test('R1: local content that the server lacks is uploaded before the download', async () => {
    const h = restoreHarness('unsynced');
    await expect(h.restore(h.v1.id)).resolves.toEqual({ status: 'restored', preserved: true, uploaded: true });
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'upload', 'content', 'upload']);
    expect(h.server.of('upload')[0].bytes.toString()).toBe('unsynced');
    expect(h.server.of('upload')[0].query.has('scan_id')).toBe(false);
    const [details] = h.server.of('details');
    expect(details.url).toBe('/backup/api/folders/7/file?path=a.txt');
    const [get] = h.server.of('content');
    expect(get.url.startsWith('/backup/api/folders/7/file/content?')).toBe(true);
    expect(get.query.get('version_id')).toBe(String(h.v1.id));
    expect(get.options.maxBytes).toBe(3);
    expect(path.dirname(get.destPath)).toBe(h.root);
    expect(path.basename(get.destPath)).toMatch(/^\.a\.txt\.cbtmp-[0-9a-f]{8}$/);
    expect(read(h.root, 'a.txt')).toBe('one');
    expect(listTree(h.root)).toEqual(['a.txt']);
    // Unlisted local content was preserved first; the final base is the restored target.
    const saved = h.readIndex();
    expect(saved.entries['a.txt']).toMatchObject({
      sha256: sha256('one'), serverSha256: sha256('one'), mtimeMs: h.v1.mtime_ms,
    });
    expect(saved.pendingRestore['a.txt']).toBeUndefined();
    expect(h.server.files.get('a.txt').map((v) => v.sha256))
      .toContain(sha256('unsynced'));
  });

  test('R2: local content that matches an older version is not uploaded', async () => {
    const h = restoreHarness('one');
    await expect(h.restore(h.v2.id)).resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
    expect(h.server.of('upload')).toHaveLength(0);
    expect(read(h.root, 'a.txt')).toBe('two');
  });

  test.each([null, undefined])('R2: version ID %j restores the current version', async (versionId) => {
    const h = restoreHarness('one');
    await expect(h.restore(versionId)).resolves.toMatchObject({ status: 'restored' });
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(h.server.of('content')[0].query.get('version_id')).toBe(String(h.v2.id));
  });

  test('R3: local content that equals the target needs no download', async () => {
    const h = restoreHarness('one');
    await expect(h.restore(h.v1.id)).resolves.toEqual({ status: 'already', preserved: false, uploaded: true });
    // An older target is uploaded now, so the server's current version becomes the restored content.
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'upload']);
    const [put] = h.server.of('upload');
    expect(put.bytes.toString()).toBe('one');
    expect(header(put.headers, 'X-Restored-From-Version-Id')).toBe(String(h.v1.id));
  });

  test.each([
    ['500', () => reply(500, { error: 'server_error' }), 'upload_failed'],
    ['401', unauthorized, 'signed_out'],
    ['a network error', throwTransport('network'), 'server_unavailable'],
  ])('R4: a preserving upload that gets %s stops the restore', async (_label, answer, causeCode) => {
    const h = restoreHarness('unsynced');
    h.server.on('upload', answer);
    const error = await h.restore(h.v1.id).catch((e) => e);
    expect(error).toMatchObject(engineError('preserve_failed'));
    expect(error.cause).toMatchObject({ code: causeCode });
    expect(h.server.of('content')).toHaveLength(0);
    expect(read(h.root, 'a.txt')).toBe('unsynced');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test.each([
    ['a sha mismatch', (call) => {
      fs.writeFileSync(call.destPath, 'bad', { flag: 'wx' });
      return { status: 200, body: null, retryAfterMs: null, sha256: sha256('bad'), bytes: 3 };
    }],
    ['a 500', () => reply(500, { error: 'server_error' })],
    ['a broken download', (call) => {
      fs.writeFileSync(call.destPath, 'o', { flag: 'wx' });
      throw new TransportError('network');
    }],
    ['a local write error', throwTransport('local_write', { fsCode: 'ENOSPC' })],
    ['an oversized body', throwTransport('response_too_large')],
  ])('R5: %s is download_failed, with the local file unchanged and no temp file', async (_label, answer) => {
    const h = restoreHarness('two');
    h.server.on('content', answer);
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('download_failed'));
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('R5: a busy download is retried', async () => {
    const h = restoreHarness('two');
    h.server.on('content', (call, next) => (call.n <= 2 ? busy(100) : next()));
    await expect(h.restore(h.v1.id)).resolves.toMatchObject({ status: 'restored' });
    expect(h.sleep.mock.calls).toEqual([[100], [100]]);
    expect(read(h.root, 'a.txt')).toBe('one');
  });

  test.each([
    ['changes during the download', 'two'],
    ['appears during the download', undefined],
  ])('R6: a local file that %s is kept', async (_label, local) => {
    const h = restoreHarness(local);
    h.server.on('content', (call, next) => {
      write(h.root, 'a.txt', 'typed meanwhile');
      return next();
    });
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('local_changed'));
    expect(read(h.root, 'a.txt')).toBe('typed meanwhile');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('R6: a local file that disappears during the download is restored', async () => {
    const h = restoreHarness('two');
    h.server.on('content', (call, next) => {
      fs.rmSync(path.join(h.root, 'a.txt'));
      return next();
    });
    await expect(h.restore(h.v1.id)).resolves.toMatchObject({ status: 'restored' });
    expect(read(h.root, 'a.txt')).toBe('one');
  });

  test('R6: a stat that fails after the rename leaves no index entry and no pending marker', async () => {
    let renamed = false;
    let target = null;
    const injected = fsWith({
      rename: async (...args) => {
        const result = await fs.promises.rename(...args);
        renamed = true;
        return result;
      },
      lstat: async (p, options) => {
        if (renamed && String(p) === target && options && options.bigint) throw fsError('EIO');
        return fs.promises.lstat(p, options);
      },
    });
    const h = restoreHarness(undefined, { fs: injected });
    target = path.join(h.root, 'a.txt');
    seedIndex(
      h,
      {
        'a.txt': {
          size: 3, mtimeMs: MTIME, ino: '1', sha256: sha256('one'), serverSha256: sha256('one'),
        },
      },
      { 'a.txt': { versionId: h.v1.id, sha256: h.v1.sha256 } },
    );
    await expect(h.restore(h.v2.id)).resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
    expect(read(h.root, 'a.txt')).toBe('two');
    const saved = h.readIndex();
    expect(saved.entries['a.txt']).toBeUndefined();
    expect(saved.pendingRestore['a.txt']).toBeUndefined();
  });

  test.each([
    ['is touched', (h, file) => setMtime(file, 1400000000000)],
    // The old file exists while the new one is made, so the inode differs.
    ['is replaced by a file with the same content', (h, file) => {
      const other = write(h.base, 'replacement', 'two');
      fs.renameSync(other, file);
    }],
  ])('R6: a local file that %s during the download is still restored', async (_label, change) => {
    const h = restoreHarness('two');
    const file = path.join(h.root, 'a.txt');
    h.server.on('content', (call, next) => {
      change(h, file);
      return next();
    });
    await expect(h.restore(h.v1.id)).resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
    expect(read(h.root, 'a.txt')).toBe('one');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  testLinks('R7: a linked target is refused', async () => {
    const h = restoreHarness();
    write(h.outside, 'o', 'outside');
    fs.symlinkSync(path.join(h.outside, 'o'), path.join(h.root, 'a.txt'));
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('symlink_target'));
    expect(h.server.of('content')).toHaveLength(0);
    expect(read(h.outside, 'o')).toBe('outside');
  });

  testLinks('R7: a link swapped in during the download is refused', async () => {
    const h = restoreHarness('two');
    write(h.outside, 'o', 'two');
    const target = path.join(h.root, 'a.txt');
    h.server.on('content', (call, next) => {
      fs.rmSync(target);
      fs.symlinkSync(path.join(h.outside, 'o'), target);
      return next();
    });
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('symlink_target'));
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(read(h.outside, 'o')).toBe('two');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('R7: a missing root is root_unavailable and nothing is created', async () => {
    const mkdir = jest.fn((...args) => fs.promises.mkdir(...args));
    const h = restoreHarness(undefined, { fs: fsWith({ mkdir }) });
    h.server.addVersion('d/e/f.txt', 'x');
    fs.rmdirSync(h.root);
    await expect(h.restore(null, 'd/e/f.txt')).rejects.toMatchObject(engineError('root_unavailable'));
    expect(mkdir).not.toHaveBeenCalled();
    expect(fs.existsSync(h.root)).toBe(false);
    expect(h.server.of('content')).toHaveLength(0);
  });

  test.each(['../x', 'a\\b', '/x', ''])('R7: the path %j is invalid_local_name', async (rel) => {
    const h = restoreHarness();
    await expect(h.restore(null, rel)).rejects.toMatchObject(engineError('invalid_local_name'));
    expect(h.server.calls).toEqual([]);
  });

  test('R7: an unlinked folder is not_linked', async () => {
    const h = restoreHarness('two');
    h.config.folders = {};
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.calls).toEqual([]);
  });

  test.each(['details', 'content'])('R7: a link that changes during %s leaves the local file alone', async (route) => {
    const h = restoreHarness('two');
    h.server.on(route, (call, next) => {
      const result = next();
      h.config.serverUrl = 'https://other.example';
      return result;
    });
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('not_linked'));
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(listTree(h.root)).toEqual(['a.txt']);
    if (route === 'details') expect(h.server.of('content')).toHaveLength(0);
  });

  test('R8: creates missing directories and sets the mtime of the version', async () => {
    const h = restoreHarness();
    const v = h.server.addVersion('deep/er/est/f.txt', 'deep', { mtime_ms: 1500000000000 });
    await expect(h.restore(v.id, 'deep/er/est/f.txt')).resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
    expect(read(h.root, 'deep/er/est/f.txt')).toBe('deep');
    expect(fs.statSync(path.join(h.root, 'deep/er/est/f.txt'), { bigint: true }).mtimeMs).toBe(1500000000000n);
    expect(listTree(h.root)).toEqual(['deep', 'deep/er', 'deep/er/est', 'deep/er/est/f.txt']);
    const index = h.readIndex();
    const real = fs.statSync(path.join(h.root, 'deep/er/est/f.txt'), { bigint: true });
    expect(index.version).toBe(2);
    expect(index.entries['deep/er/est/f.txt']).toEqual({
      size: 4, mtimeMs: 1500000000000, ino: real.ino.toString(),
      sha256: sha256('deep'), serverSha256: sha256('deep'),
    });
    // The target was already the server's current version, so nothing is pending.
    expect(index.pendingRestore['deep/er/est/f.txt']).toBeUndefined();
  });

  test('R8: an already-current restore clears a stale pending marker', async () => {
    const h = restoreHarness('two');
    seedPendingRestore(h);
    await expect(h.restore(h.v2.id)).resolves.toEqual({ status: 'already', preserved: false, uploaded: true });
    expect(h.server.of('upload')).toHaveLength(0);
    // The current version is the restored content, so an earlier failed restore must not make
    // the next backup send this file again.
    expect(h.readIndex().pendingRestore['a.txt']).toBeUndefined();
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: h.v2.sha256, serverSha256: h.v2.sha256,
    });
  });

  test('R8: a restore of the current version clears a stale pending marker', async () => {
    const h = restoreHarness('one');
    seedPendingRestore(h);
    await expect(h.restore(h.v2.id)).resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
    expect(h.server.of('upload')).toHaveLength(0);
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(fs.statSync(path.join(h.root, 'a.txt')).mtimeMs).toBe(h.v2.mtime_ms);
    expect(h.readIndex().pendingRestore['a.txt']).toBeUndefined();
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: h.v2.sha256, serverSha256: h.v2.sha256,
    });
  });

  (onWindows ? test.skip : test)('R8: keeps the mode of the replaced local file', async () => {
    const h = restoreHarness('two');
    fs.chmodSync(path.join(h.root, 'a.txt'), 0o751);
    await h.restore(h.v1.id);
    expect(fs.statSync(path.join(h.root, 'a.txt')).mode & 0o777).toBe(0o751);
  });

  test.each([
    ['ASCII', 'n'.repeat(255)],
    ['multibyte', '\u00E9'.repeat(127) + 'n'],
  ])('R8: restores a 255-byte %s name through a shorter temp name', async (_label, name) => {
    const h = restoreHarness();
    const v = h.server.addVersion(name, 'long');
    await expect(h.restore(v.id, name)).resolves.toMatchObject({ status: 'restored' });
    expect(read(h.root, name)).toBe('long');
    const temp = path.basename(h.server.of('content')[0].destPath);
    expect(temp).toMatch(/^\..+\.cbtmp-[0-9a-f]{8}$/);
    expect(temp).not.toContain('\uFFFD');
    expect(Buffer.byteLength(temp)).toBeLessThanOrEqual(1 + 200 + '.cbtmp-'.length + 8);
    expect(listTree(h.root)).toEqual([name]);
  });

  test.each(['EPERM', 'EBUSY', 'EACCES'])('R9: rename %s is file_in_use and removes the temp file', async (code) => {
    const h = restoreHarness('two', { fs: fsWith({ rename: async () => { throw fsError(code); } }) });
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('file_in_use'));
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('R10: an unknown version is version_not_found', async () => {
    const h = restoreHarness('two');
    await expect(h.restore(99999)).rejects.toMatchObject(engineError('version_not_found'));
    expect(h.server.of('content')).toHaveLength(0);
  });

  test.each(['details', 'content'])('R10: a 404 from %s in a live folder is file_not_found', async (route) => {
    const h = restoreHarness('two');
    h.server.on(route, notFound);
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('file_not_found'));
    expect(h.server.of('probe')).toHaveLength(1);
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test.each([
    ['410', inBinFolder, 'folder_in_bin'],
    ['401', unauthorized, 'signed_out'],
    ['auth 503', authDown, 'auth_unavailable'],
    ['a captive portal page', () => reply(200, null), 'server_unavailable'],
    ['a version with a bad sha', () => reply(200, {
      file: { path: 'a.txt', current: { id: 1, version: 1, size: 3, sha256: 'x' } },
      versions: [{ id: 1, version: 1, size: 3, sha256: 'x' }],
    }), 'server_unavailable'],
  ])('R10: file details that give %s throw %s', async (_label, answer, code) => {
    const h = restoreHarness('two');
    h.server.on('details', answer);
    await expect(h.restore(1)).rejects.toMatchObject(engineError(code));
    expect(read(h.root, 'a.txt')).toBe('two');
  });

  test.each([
    ['410', inBinFolder, 'folder_in_bin'],
    ['401', unauthorized, 'signed_out'],
    ['auth 503', authDown, 'auth_unavailable'],
  ])('R10: a download that gets %s throws %s', async (_label, answer, code) => {
    const h = restoreHarness('two');
    h.server.on('content', answer);
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError(code));
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('R10: a directory in place of the file is local_not_file', async () => {
    const h = restoreHarness();
    write(h.root, 'a.txt/inner', 'x');
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('local_not_file'));
    expect(h.server.of('content')).toHaveLength(0);
    expect(read(h.root, 'a.txt/inner')).toBe('x');
  });
});

// ---------------------------------------------------------------------------
// upload after restore
// ---------------------------------------------------------------------------

describe('upload of the restored content', () => {
  test('R14: an older target is uploaded with the restored version marker', async () => {
    const h = restoreHarness('two');
    await expect(h.restore(h.v1.id))
      .resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'content', 'upload']);
    const [put] = h.server.of('upload');
    expect(put.bytes.toString()).toBe('one');
    expect(header(put.headers, 'X-Checksum-SHA256')).toBe(sha256('one'));
    // The header exists only if the marker was saved before the upload: uploadHeaders reloads the index.
    expect(header(put.headers, 'X-Restored-From-Version-Id')).toBe(String(h.v1.id));
    // The successful upload cleared the marker and recorded the restored target as the base.
    expect(h.readIndex().pendingRestore['a.txt']).toBeUndefined();
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: sha256('one'), serverSha256: sha256('one'),
    });
  });

  test('R14: a failed restore upload returns uploaded:false and keeps pendingRestore for the next backup', async () => {
    const h = restoreHarness('two');
    h.server.on('upload', (call, next) => (call.n === 1 ? reply(500, { error: 'server_error' }) : next()));

    await expect(h.restore(h.v1.id))
      .resolves.toEqual({ status: 'restored', preserved: false, uploaded: false });
    expect(h.readIndex().pendingRestore['a.txt']).toEqual({ versionId: h.v1.id, sha256: sha256('one') });

    await expect(h.newEngine().backupFolder(ID)).resolves.toMatchObject({ state: 'done' });
    const puts = h.server.of('upload');
    expect(puts).toHaveLength(2);
    expect(header(puts[1].headers, 'X-Restored-From-Version-Id')).toBe(String(h.v1.id));
    expect(header(puts[1].headers, 'X-Checksum-SHA256')).toBe(sha256('one'));
    expect(h.readIndex().pendingRestore['a.txt']).toBeUndefined();
  });

  test('R14: a current target that already matches makes no upload and sets no pending restore', async () => {
    const h = restoreHarness('two');
    await expect(h.restore(null))
      .resolves.toEqual({ status: 'already', preserved: false, uploaded: true });
    expect(h.server.routes()).toEqual(['exclusions', 'details']);
    expect(loadIndex(h.indexPath()).pendingRestore['a.txt']).toBeUndefined();
  });

  test('R14: a current target with unversioned local content preserves, then uploads the restored content', async () => {
    const h = restoreHarness('unsynced');
    await expect(h.restore(null))
      .resolves.toEqual({ status: 'restored', preserved: true, uploaded: true });
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'upload', 'content', 'upload']);
    const puts = h.server.of('upload');
    expect(puts).toHaveLength(2);
    expect(puts[0].bytes.toString()).toBe('unsynced');
    expect(header(puts[0].headers, 'X-Restored-From-Version-Id')).toBeUndefined();
    expect(puts[1].bytes.toString()).toBe('two');
    expect(header(puts[1].headers, 'X-Restored-From-Version-Id')).toBe(String(h.v2.id));
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(h.readIndex().pendingRestore['a.txt']).toBeUndefined();
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: h.v2.sha256, serverSha256: h.v2.sha256,
    });
  });
});

describe('restore, then backup', () => {
  // The restore's own upload is made to fail, so the marker waits for the next backup.
  // A successful restore upload consumes the marker itself (covered above).
  async function restored() {
    const h = restoreHarness('two');
    h.server.on('upload', (call, next) => (call.n === 1 ? reply(500, { error: 'server_error' }) : next()));
    await h.restore(h.v1.id);
    delete h.server.hooks.upload;
    return h;
  }
  const sentIds = (h) => h.server.of('entries')
    .map((c) => c.body.entries.find((e) => e.path === 'a.txt').restored_from_version_id);

  test('R11: a new engine sends the restored version ID once', async () => {
    const h = await restored();
    h.server.statusFor.set('a.txt', { status: 'linked' });
    await h.newEngine().backupFolder(ID);
    await h.newEngine().backupFolder(ID);
    expect(sentIds(h)).toEqual([h.v1.id, undefined]);
  });

  test('R11: an upload result also sends the header, and then clears it', async () => {
    const h = await restored();
    h.server.statusFor.set('a.txt', { status: 'upload' });
    await h.newEngine().backupFolder(ID);
    await h.newEngine().backupFolder(ID);
    // Skip the failed restore upload that the helper made.
    const puts = h.server.of('upload').slice(1);
    expect(header(puts[0].headers, 'X-Restored-From-Version-Id')).toBe(String(h.v1.id));
    expect(header(puts[1].headers, 'X-Restored-From-Version-Id')).toBeUndefined();
    expect(sentIds(h)).toEqual([h.v1.id, undefined]);
  });

  test('R11: a failed upload keeps the restored version ID for the next run', async () => {
    const h = await restored();
    h.server.statusFor.set('a.txt', { status: 'upload' });
    h.server.on('upload', () => reply(500, { error: 'server_error' }));
    await h.newEngine().backupFolder(ID);
    await h.newEngine().backupFolder(ID);
    expect(sentIds(h)).toEqual([h.v1.id, h.v1.id]);
  });

  test('R11: a stopped run keeps the restored version ID', async () => {
    const h = await restored();
    h.server.on('entries', unauthorized);
    await h.newEngine().backupFolder(ID);
    delete h.server.hooks.entries;
    await h.newEngine().backupFolder(ID);
    expect(sentIds(h)).toEqual([h.v1.id, h.v1.id]);
  });

  test('R11: changed content drops the restored version ID for good', async () => {
    const h = await restored();
    write(h.root, 'a.txt', 'edited after restore');
    await h.newEngine().backupFolder(ID);
    write(h.root, 'a.txt', 'one');
    await h.newEngine().backupFolder(ID);
    expect(sentIds(h)).toEqual([undefined, undefined]);
  });

  test('R11: backupFile sends the header and clears it', async () => {
    const h = await restored();
    await h.newEngine().backupFile(ID, 'a.txt');
    await h.newEngine().backupFile(ID, 'a.txt');
    // Skip the failed restore upload that the helper made.
    const puts = h.server.of('upload').slice(1);
    expect(header(puts[0].headers, 'X-Restored-From-Version-Id')).toBe(String(h.v1.id));
    expect(header(puts[1].headers, 'X-Restored-From-Version-Id')).toBeUndefined();
  });
});

describe('per-folder lock', () => {
  function blockedRestore(options) {
    const h = restoreHarness('two', options);
    const gate = deferred();
    h.server.on('content', async (call, next) => {
      await gate.promise;
      return next();
    });
    return { h, gate };
  }

  test('R12: backupFolder waits for a restore on the same folder, and shares one queued run', async () => {
    const { h, gate } = blockedRestore();
    const restore = h.restore(h.v1.id);
    restore.catch(() => {});
    await waitFor(() => h.server.of('content').length === 1);
    const first = h.engine.backupFolder(ID);
    const second = h.engine.backupFolder(ID);
    expect(second).toBe(first);
    await delay(60);
    expect(h.scanFolder).not.toHaveBeenCalled();
    expect(h.server.of('folders')).toHaveLength(0);
    gate.resolve();
    await restore;
    await expect(first).resolves.toMatchObject({ state: 'done' });
    expect(h.scanFolder).toHaveBeenCalledTimes(1);
    expect(h.server.sentEntries().find((e) => e.path === 'a.txt').sha256).toBe(sha256('one'));
  });

  test('R12: another folder runs while one folder is busy', async () => {
    const server = new FakeServer({ folderIds: [7, 8] });
    const { h, gate } = blockedRestore({ server });
    const root8 = path.join(h.base, 'root8');
    write(root8, 'z', 'z');
    h.config.folders['8'] = { localPath: root8 };
    const restore = h.restore(h.v1.id);
    restore.catch(() => {});
    await waitFor(() => h.server.of('content').length === 1);
    await expect(h.engine.backupFolder(8)).resolves.toMatchObject({ state: 'done', uploaded: 1 });
    expect(read(h.root, 'a.txt')).toBe('two');
    gate.resolve();
    await restore;
  });

  test('V1: a preview does not wait for the folder lock', async () => {
    const { h, gate } = blockedRestore();
    const restore = h.restore(h.v1.id);
    restore.catch(() => {});
    await waitFor(() => h.server.of('content').length === 1);
    delete h.server.hooks.content;
    const preview = await h.engine.readServerPreview({ folderId: ID, path: 'a.txt' });
    expect(Buffer.from(preview.buffer).toString()).toBe('two');
    gate.resolve();
    await restore;
  });
});

describe('local errors in restore', () => {
  test.each(['f/x', 'f/g/x'])('R13: %j below a regular file is local_not_file, with no download', async (rel) => {
    const h = restoreHarness();
    write(h.root, 'f', 'keep');
    h.server.addVersion(rel, 'server');
    await expect(h.restore(null, rel)).rejects.toMatchObject(engineError('local_not_file'));
    expect(h.server.of('content')).toHaveLength(0);
    expect(read(h.root, 'f')).toBe('keep');
    expect(listTree(h.root)).toEqual(['f']);
  });

  test.each([
    ['EACCES', 'download_failed'],
    ['ENOTDIR', 'local_not_file'],
    ['EEXIST', 'local_not_file'],
  ])('R13: mkdir %s is %s', async (code, reported) => {
    const h = restoreHarness(undefined, { fs: fsWith({ mkdir: async () => { throw fsError(code); } }) });
    const v = h.server.addVersion('new/dir/file', 'x');
    const error = await h.restore(v.id, 'new/dir/file').catch((e) => e);
    expect(error).toMatchObject(engineError(reported));
    if (reported === 'download_failed') expect(error.cause).toMatchObject({ code });
    expect(listTree(h.root)).toEqual([]);
  });

  test.each([
    ['ENOSPC', 'download_failed'],
    ['EISDIR', 'local_not_file'],
    ['ENOTDIR', 'local_not_file'],
    ['ENOTEMPTY', 'local_not_file'],
  ])('R13: rename %s is %s, with the temp file removed', async (code, reported) => {
    const h = restoreHarness('two', { fs: fsWith({ rename: async () => { throw fsError(code); } }) });
    const error = await h.restore(h.v1.id).catch((e) => e);
    expect(error).toMatchObject(engineError(reported));
    if (reported === 'download_failed') expect(error.cause).toMatchObject({ code });
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('R13: another error while looking for the local file is read_failed with its cause', async () => {
    let target;
    const injected = fsWith({
      lstat: async (p, options) => {
        // Only the engine's own size lookups use bigint. The link check does not.
        if (String(p) === target && options && options.bigint) throw fsError('EIO');
        return fs.promises.lstat(p, options);
      },
    });
    const h = restoreHarness('two', { fs: injected });
    target = path.join(h.root, 'a.txt');
    const error = await h.restore(h.v1.id).catch((e) => e);
    expect(error).toMatchObject(engineError('read_failed'));
    expect(error.cause).toMatchObject({ code: 'EIO' });
    expect(h.server.of('content')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// localStatus
// ---------------------------------------------------------------------------

describe('localStatus', () => {
  test('L1: reports done, outdated and new over two pages, and lists server-only files', async () => {
    const h = harnessWith({ 'done.txt': 'same', 'old.txt': 'local', 'new.txt': 'n' });
    // Equal mtime and size with no base is done; a newer local mtime is outdated.
    setMtime(path.join(h.root, 'done.txt'), MTIME);
    setMtime(path.join(h.root, 'old.txt'), MTIME + 5000);
    h.server.addVersion('done.txt', 'same');
    h.server.addVersion('old.txt', 'server');
    h.server.addVersion('cloud/x y&z#.txt', 'x');
    h.server.pageSize = 2;
    const result = await h.engine.localStatus(ID);
    expect(result).toMatchObject({ rootOk: true, complete: true });
    expect(Object.keys(result.statuses).sort()).toEqual(['done.txt', 'new.txt', 'old.txt']);
    expect(result.statuses['done.txt']).toBe('done');
    expect(result.statuses['old.txt']).toBe('outdated');
    expect(result.statuses['new.txt']).toBe('new');
    expect(result.cloudOnly).toEqual([h.server.fileObject('cloud/x y&z#.txt')]);
    const pages = h.server.of('files');
    expect(pages.map((c) => c.query.get('after'))).toEqual(['', 'done.txt']);
    expect(pages.map((c) => c.query.get('limit'))).toEqual(['1000', '1000']);
    expect(h.server.routes().filter((r) => r !== 'files' && r !== 'dirs' && r !== 'exclusions')).toEqual([]);
  });

  test('L1: saves new hashes, keeps old entries and uses the index next time', async () => {
    const h = harnessWith({ a: '1', b: '2' });
    setMtime(path.join(h.root, 'a'));
    setMtime(path.join(h.root, 'b'));
    h.server.addVersion('a', '1');
    h.server.addVersion('b', '2');
    await h.engine.backupFolder(ID);
    // a changes locally and the server moves to different content, so a must be hashed.
    write(h.root, 'a', 'local-a-new');
    setMtime(path.join(h.root, 'a'), MTIME + 5000);
    h.server.addVersion('a', 'server-a-new', { mtime_ms: MTIME + 9000 });
    fs.rmSync(path.join(h.root, 'b'));
    write(h.root, 'c', '3');
    h.hashFile.mockClear();
    const result = await h.engine.localStatus(ID);
    expect(h.hashedPaths()).toEqual(['a', 'c']);
    expect(result.statuses.a).toBe('conflict');
    expect(result.statuses.c).toBe('new');
    expect(Object.hasOwn(result.statuses, 'b')).toBe(false);
    // b keeps its old entry; c, a new file, is hashed and saved with no base.
    expect(h.indexKeys()).toEqual(['a', 'b', 'c']);
    expect(h.readIndex().entries.a).toMatchObject({
      sha256: sha256('local-a-new'), serverSha256: sha256('1'),
    });
    expect(h.readIndex().entries.c).toMatchObject({
      sha256: sha256('3'), serverSha256: null,
    });
    h.hashFile.mockClear();
    const second = await h.engine.localStatus(ID);
    expect(h.hashedPaths()).toEqual([]);
    expect(second.statuses.a).toBe('conflict');
  });

  test('L1: a hash failure gives no status and an incomplete result', async () => {
    const h = harnessWith({ a: 'aaaa', b: '2' });
    h.server.addVersion('a', 'server-a');
    // A stale base and a changed stat make a an unknown state that must be hashed.
    seedIndex(h, {
      a: { size: 4, mtimeMs: MTIME, ino: '1', sha256: sha256('old'), serverSha256: sha256('base') },
    });
    h.hashFile.mockImplementation(async (abs, options) => {
      if (abs.endsWith('a')) throw fsError('EIO');
      return scanner.hashFile(abs, options);
    });
    const result = await h.engine.localStatus(ID);
    expect(Object.keys(result.statuses)).toEqual(['b']);
    expect(result.complete).toBe(false);
    expect(result.cloudOnly).toEqual([]);
  });

  test('L1: works for files named like object properties', async () => {
    const h = harnessWith({ constructor: 'c' });
    fs.writeFileSync(path.join(h.root, '__proto__'), 'p');
    setMtime(path.join(h.root, '__proto__'));
    h.server.addVersion('__proto__', 'p');
    h.server.addVersion('toString', 't');
    const result = await h.engine.localStatus(ID);
    expect(Object.hasOwn(result.statuses, '__proto__')).toBe(true);
    expect(result.statuses.__proto__).toBe('done');
    expect(result.statuses.constructor).toBe('new');
    expect(result.cloudOnly.map((f) => f.path)).toEqual(['toString']);
  });

  test('L1: an unlinked folder throws not_linked', async () => {
    const h = makeHarness();
    h.config.folders = {};
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.calls).toEqual([]);
  });

  test.each([
    ['401', unauthorized, 'signed_out'],
    ['410', inBinFolder, 'folder_in_bin'],
    ['auth 503', authDown, 'auth_unavailable'],
    ['a null body', () => reply(200, null), 'server_unavailable'],
    ['no next_after', () => reply(200, { files: [] }), 'server_unavailable'],
    ['a network error', throwTransport('network'), 'server_unavailable'],
  ])('L1: a file list that gives %s throws %s', async (_label, answer, code) => {
    const h = makeHarness();
    h.server.on('files', answer);
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError(code));
  });

  test('L1: a 404 file list for a deleted folder throws folder_deleted', async () => {
    const h = makeHarness();
    h.server.on('files', notFound).on('probe', notFound);
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('folder_deleted'));
  });

  test('L1: a busy file list is retried', async () => {
    const h = makeHarness();
    h.server.on('files', (call, next) => (call.n <= 2 ? busy(100) : next()));
    await expect(h.engine.localStatus(ID)).resolves.toMatchObject({ rootOk: true, complete: true });
    expect(h.sleep.mock.calls).toEqual([[100], [100]]);
  });

  test('L2: an unavailable root reads the rules and makes no file calls', async () => {
    const h = makeHarness();
    fs.rmdirSync(h.root);
    const result = await h.engine.localStatus(ID);
    expect(result).toMatchObject({ rootOk: false, complete: false, cloudOnly: [] });
    expect(Object.keys(result.statuses)).toEqual([]);
    expect(h.server.routes()).toEqual(['exclusions']);
  });

  testLinks('L2: server files at or under a skipped link are not cloud only', async () => {
    const h = makeHarness();
    fs.symlinkSync(h.outside, path.join(h.root, 'link'));
    for (const p of ['link', 'link/inner.txt', 'linked.txt']) h.server.addVersion(p, p);
    const result = await h.engine.localStatus(ID);
    expect(result.cloudOnly.map((f) => f.path)).toEqual(['linked.txt']);
    expect(result.complete).toBe(true);
  });

  testLocked('L2: server files under an unreadable directory are not cloud only', async () => {
    const h = harnessWith({ 'locked/a.txt': 'a' });
    for (const p of ['locked/a.txt', 'locked/deep/b', 'lockedx']) h.server.addVersion(p, p);
    fs.chmodSync(path.join(h.root, 'locked'), 0o000);
    const result = await h.engine.localStatus(ID);
    expect(result.cloudOnly.map((f) => f.path)).toEqual(['lockedx']);
    expect(result.complete).toBe(false);
  });

  /** The fake returns one page per cursor, in the given order. */
  function cursorHarness(cursors) {
    const h = makeHarness();
    h.server.on('files', (call) => reply(200, {
      files: [{ path: 'p' + call.n, missing_since: null, current: { id: call.n, version: 1, size: 1, mtime_ms: 1, sha256: sha256(String(call.n)) } }],
      next_after: call.n <= cursors.length ? cursors[call.n - 1] : '',
    }));
    return h;
  }

  test('L3: cursors that rise in UTF-8 byte order are followed to the last page', async () => {
    const cursors = ['\uFF46', '\u{1F600}', ''];
    const h = cursorHarness(cursors);
    const result = await h.engine.localStatus(ID);
    expect(result.cloudOnly.map((f) => f.path).sort()).toEqual(['p1', 'p2', 'p3']);
    expect(h.server.of('files').map((c) => c.query.get('after'))).toEqual(['', '\uFF46', '\u{1F600}']);
  });

  test.each([
    ['a repeated cursor', ['\u{1F600}', '\u{1F600}']],
    ['a cursor that is lower in byte order', ['\u{1F600}', '\uFF46']],
  ])('L3: %s gives server_unavailable and no further request', async (_label, cursors) => {
    const h = cursorHarness(cursors);
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('server_unavailable'));
    expect(h.server.of('files')).toHaveLength(2);
  });

  test.each([
    ['absent from disk', false],
    ['present on disk', true],
  ])('L4: ignored names that are %s are never cloud only', async (_label, onDisk) => {
    const h = makeHarness();
    const ignored = ['desktop.ini', 'd/~$a.docx', '._dir/a'];
    if (onDisk) for (const p of ignored) write(h.root, p, p);
    for (const p of [...ignored, 'gone.txt']) h.server.addVersion(p, p);
    const result = await h.engine.localStatus(ID);
    expect(result.cloudOnly.map((f) => f.path)).toEqual(['gone.txt']);
    if (onDisk) {
      expect(result.statuses.d).toBe('new');
      expect(Object.keys(result.statuses)).toEqual(['d']);
    } else {
      expect(Object.keys(result.statuses)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Three-way localStatus states and cheap scan counts
// ---------------------------------------------------------------------------

describe('localStatus three-way states', () => {
  test('server newer while the local copy is unchanged since its base gives server_newer', async () => {
    const h = harnessWith({ 'a.txt': 'base' });
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    h.server.addVersion('a.txt', 'server-new', { mtime_ms: MTIME });
    seedIndex(h, {
      'a.txt': statEntryFor(h, 'a.txt', sha256('base'), sha256('base')),
    });
    const before = h.readIndex();

    const result = await h.engine.localStatus(ID);

    expect(result.statuses['a.txt']).toBe('server_newer');
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(h.readIndex().entries['a.txt']).toEqual(before.entries['a.txt']);
  });

  test('both sides changed since the base gives conflict', async () => {
    const h = harnessWith({ 'a.txt': 'local-side' });
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    h.server.addVersion('a.txt', 'server-other', { mtime_ms: MTIME });
    seedIndex(h, {
      'a.txt': statEntryFor(h, 'a.txt', sha256('local-side'), sha256('base')),
    });

    const result = await h.engine.localStatus(ID);

    expect(result.statuses['a.txt']).toBe('conflict');
    expect(h.hashFile).not.toHaveBeenCalled();
  });

  test('local changed only gives outdated after hashing', async () => {
    const h = harnessWith({ 'a.txt': 'changed' });
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    h.server.addVersion('a.txt', 'base', { mtime_ms: MTIME });
    seedIndex(h, {
      'a.txt': { size: 7, mtimeMs: MTIME - 1, ino: '1', sha256: sha256('base'), serverSha256: sha256('base') },
    });

    const result = await h.engine.localStatus(ID);

    expect(result.statuses['a.txt']).toBe('outdated');
    expect(h.hashedPaths()).toEqual(['a.txt']);
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: sha256('changed'), serverSha256: sha256('base'),
    });
  });

  test('a server file with no index entry is hashed to done and saved with the server as base', async () => {
    const h = harnessWith({ 'a.txt': 'same' });
    h.server.addVersion('a.txt', 'same', { mtime_ms: MTIME });

    const result = await h.engine.localStatus(ID);

    expect(result.statuses['a.txt']).toBe('done');
    expect(h.hashedPaths()).toEqual(['a.txt']);
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: sha256('same'), serverSha256: sha256('same'),
    });
  });

  test('local equal to the server gives done and updates the index base to the server sha', async () => {
    const h = harnessWith({ 'a.txt': 'server-new' });
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    h.server.addVersion('a.txt', 'server-new', { mtime_ms: MTIME });
    seedIndex(h, {
      'a.txt': { size: 10, mtimeMs: MTIME - 1, ino: '1', sha256: sha256('old'), serverSha256: sha256('old-base') },
    });

    const result = await h.engine.localStatus(ID);

    expect(result.statuses['a.txt']).toBe('done');
    expect(h.hashedPaths()).toEqual(['a.txt']);
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: sha256('server-new'), serverSha256: sha256('server-new'),
    });
  });

  test.each([
    ['local mtime newer', { localMtime: MTIME + 5000, serverMtime: MTIME, local: 'local', server: 'server', expected: 'outdated' }],
    ['server mtime newer', { localMtime: MTIME, serverMtime: MTIME + 5000, local: 'local', server: 'server', expected: 'server_newer' }],
    ['tie with different sizes', { localMtime: MTIME, serverMtime: MTIME, local: 'local', server: 'server', expected: 'conflict' }],
    ['tie with equal sizes and different content', { localMtime: MTIME, serverMtime: MTIME, local: 'abcd', server: 'wxyz', expected: 'conflict' }],
    ['tie with equal content', { localMtime: MTIME, serverMtime: MTIME, local: 'same', server: 'same', expected: 'done' }],
    ['server mtime 0 treated as oldest', { localMtime: MTIME, serverMtime: 0, local: 'local', server: 'server', expected: 'outdated' }],
  ])('no base: %s is %j', (_label, { localMtime, serverMtime, local, server, expected }) => {
    const h = harnessWith({ 'a.txt': local });
    setMtime(path.join(h.root, 'a.txt'), localMtime);
    h.server.addVersion('a.txt', server, { mtime_ms: serverMtime });

    return h.engine.localStatus(ID).then((result) => {
      expect(result.statuses['a.txt']).toBe(expected);
      expect(h.hashedPaths()).toEqual(['a.txt']);
      // The saved entry carries the actual local hash; done also records the server base.
      expect(h.readIndex().entries['a.txt']).toMatchObject({
        sha256: sha256(local),
        serverSha256: expected === 'done' ? sha256(server) : null,
      });
    });
  });

  test('the cheap scan leaves the index file alone and does not count conflicts or server_newer as changed', async () => {
    const h = harnessWith({
      'done.txt': 'd',
      'outdated.txt': 'local',
      'new.txt': 'n',
      'conflict.txt': 'c',
      'newer.txt': 'base',
    });
    for (const rel of ['done.txt', 'outdated.txt', 'new.txt', 'conflict.txt', 'newer.txt']) {
      setMtime(path.join(h.root, rel), MTIME);
    }
    h.server.addVersion('done.txt', 'd', { mtime_ms: MTIME });
    h.server.addVersion('outdated.txt', 'base', { mtime_ms: MTIME });
    h.server.addVersion('conflict.txt', 'server-c', { mtime_ms: MTIME });
    h.server.addVersion('newer.txt', 'server-n', { mtime_ms: MTIME });
    seedIndex(h, {
      'done.txt': statEntryFor(h, 'done.txt', sha256('d'), sha256('d')),
      'outdated.txt': statEntryFor(h, 'outdated.txt', sha256('local'), sha256('base')),
      'conflict.txt': statEntryFor(h, 'conflict.txt', sha256('c'), sha256('base')),
      'newer.txt': statEntryFor(h, 'newer.txt', sha256('base'), sha256('base')),
    });
    const before = fs.readFileSync(h.indexPath(), 'utf8');

    const result = await h.engine.countChanges(ID);

    expect(result).toEqual({
      ok: true, changed: 2, outdated: 1, fresh: 1, conflicts: 1, serverNewer: 1,
    });
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(fs.readFileSync(h.indexPath(), 'utf8')).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// localStatus replaceable candidates for newer server files
// ---------------------------------------------------------------------------

describe('localStatus replaceable candidates', () => {
  function candidateHarness() {
    const h = makeHarness();
    const local = {
      'done.txt': 'done',
      'outdated.txt': 'edited',
      'conflict.txt': 'local-c',
      'new.txt': 'local-new',
      'base.txt': 'base',
      'legacy-null.txt': 'legacy',
      'legacy-absent.txt': 'legacy-abs',
      'skip.txt': 'skip',
      'skip.log': 'skip-log',
    };
    for (const [rel, content] of Object.entries(local)) {
      write(h.root, rel, content);
      setMtime(path.join(h.root, ...rel.split('/')), MTIME);
    }
    h.server.addVersion('done.txt', 'done', { mtime_ms: MTIME });
    h.server.addVersion('outdated.txt', 'base', { mtime_ms: MTIME });
    h.server.addVersion('conflict.txt', 'base', { mtime_ms: MTIME });
    h.server.addVersion('conflict.txt', 'server-c', { mtime_ms: MTIME });
    h.server.addVersion('base.txt', 'base', { mtime_ms: MTIME });
    const baseCurrent = h.server.addVersion('base.txt', 'base-new', { mtime_ms: MTIME + 1000 });
    h.server.addVersion('legacy-null.txt', 'legacy', { mtime_ms: MTIME - 1000 });
    const legacyNullCurrent = h.server.addVersion('legacy-null.txt', 'legacy-new', { mtime_ms: MTIME + 5000 });
    h.server.addVersion('legacy-absent.txt', 'legacy-abs', { mtime_ms: MTIME - 1000 });
    const legacyAbsentCurrent = h.server.addVersion('legacy-absent.txt', 'legacy-abs-new', { mtime_ms: MTIME + 5000 });
    h.server.addVersion('skip.txt', 'skip-base', { mtime_ms: MTIME });
    h.server.addVersion('skip.txt', 'skip-new', { mtime_ms: MTIME + 5000 });
    h.server.addVersion('skip.log', 'log-base', { mtime_ms: MTIME });
    h.server.addVersion('skip.log', 'log-new', { mtime_ms: MTIME + 5000 });
    h.server.addVersion('cloud/only.txt', 'cloud', { mtime_ms: MTIME });
    h.server.setExclusions(ID, ['*.log']);
    h.config.folders[ID] = { localPath: h.root, skipped: ['skip.txt'] };
    const entry = (rel, sha, base) => statEntryFor(h, rel, sha, base);
    const absent = entry('legacy-absent.txt', sha256('legacy-abs'), null);
    delete absent.serverSha256;
    seedIndex(h, {
      'done.txt': entry('done.txt', sha256('done'), sha256('done')),
      'outdated.txt': entry('outdated.txt', sha256('edited'), sha256('base')),
      'conflict.txt': entry('conflict.txt', sha256('local-c'), sha256('base')),
      'base.txt': entry('base.txt', sha256('base'), sha256('base')),
      'legacy-null.txt': entry('legacy-null.txt', sha256('legacy'), null),
      'legacy-absent.txt': absent,
      'skip.txt': entry('skip.txt', sha256('skip'), sha256('skip-base')),
      'skip.log': entry('skip.log', sha256('skip-log'), sha256('log-base')),
    });
    return { h, baseCurrent, legacyNullCurrent, legacyAbsentCurrent };
  }

  test('lists base-matching and legacy base-less server_newer files only, with the current server sha', async () => {
    const { h, baseCurrent, legacyNullCurrent, legacyAbsentCurrent } = candidateHarness();
    const result = await h.engine.localStatus(ID);

    expect(result.statuses['done.txt']).toBe('done');
    expect(result.statuses['outdated.txt']).toBe('outdated');
    expect(result.statuses['conflict.txt']).toBe('conflict');
    expect(result.statuses['new.txt']).toBe('new');
    expect(result.statuses['base.txt']).toBe('server_newer');
    expect(result.statuses['legacy-null.txt']).toBe('server_newer');
    expect(result.statuses['legacy-absent.txt']).toBe('server_newer');
    expect(Object.hasOwn(result.statuses, 'skip.txt')).toBe(false);
    expect(Object.hasOwn(result.statuses, 'skip.log')).toBe(false);
    expect(result.cloudOnly.map((f) => f.path)).toEqual(['cloud/only.txt']);

    expect(result.replaceable.map((f) => f.path).sort())
      .toEqual(['base.txt', 'legacy-absent.txt', 'legacy-null.txt']);
    expect(result.replaceable).toContainEqual({
      path: 'base.txt', size: baseCurrent.size, sha256: baseCurrent.sha256,
    });
    expect(result.replaceable).toContainEqual({
      path: 'legacy-null.txt', size: legacyNullCurrent.size, sha256: legacyNullCurrent.sha256,
    });
    expect(result.replaceable).toContainEqual({
      path: 'legacy-absent.txt', size: legacyAbsentCurrent.size, sha256: legacyAbsentCurrent.sha256,
    });
  });

  test('a cheap status reports no replaceable files', async () => {
    const { h } = candidateHarness();
    const result = await h.engine._localStatusUnlocked(ID, { cheap: true });
    expect(result.statuses['base.txt']).toBe('server_newer');
    expect(result.replaceable).toEqual([]);
  });

  test('an unavailable root reports no replaceable files', async () => {
    const { h } = candidateHarness();
    fs.rmSync(h.root, { recursive: true, force: true });
    const result = await h.engine.localStatus(ID);
    expect(result.rootOk).toBe(false);
    expect(result.replaceable).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Directories in scans and backup status
// ---------------------------------------------------------------------------

describe('directories in backup and status', () => {
  const mkdir = (h, rel) => fs.mkdirSync(path.join(h.root, ...rel.split('/')));

  test('D1: an empty directory is sent alone, as a dir entry with no hash fields', async () => {
    const h = makeHarness();
    mkdir(h, 'd');
    const summary = await h.engine.backupFolder(ID);
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(h.server.sentEntries()).toEqual([{ path: 'd', kind: 'dir' }]);
    expect(summary).toMatchObject({ state: 'done', complete: true, dirsCreated: 1 });
    expect(h.server.of('finish')[0].body).toEqual({ complete: true });
  });

  test('D1: a dir-only folder has no folder_empty warning', async () => {
    const h = makeHarness();
    h.server.folderStats = { file_count: 3, missing_count: 0 };
    mkdir(h, 'd');
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'done', complete: true });
    expect(summary.warning).toBeUndefined();
  });

  test('D2: a known directory is unchanged on the next run', async () => {
    const h = makeHarness();
    mkdir(h, 'd');
    expect((await h.engine.backupFolder(ID)).dirsCreated).toBe(1);
    const second = await h.newEngine().backupFolder(ID);
    expect(second.dirsCreated).toBe(0);
    expect(h.server.sentEntries().filter((e) => e.kind === 'dir'))
      .toEqual([{ path: 'd', kind: 'dir' }, { path: 'd', kind: 'dir' }]);
    expect(h.hashFile).not.toHaveBeenCalled();
  });

  test('D3: localStatus marks a known directory done and an unknown one new', async () => {
    const h = makeHarness();
    mkdir(h, 'there');
    mkdir(h, 'gone');
    h.server.addDir('there');
    const result = await h.engine.localStatus(ID);
    expect(result.statuses.there).toBe('done');
    expect(result.statuses.gone).toBe('new');
    expect(h.hashFile).not.toHaveBeenCalled();
  });

  test('D4: localStatus reads dir pages with the same cursor', async () => {
    const h = makeHarness();
    mkdir(h, 'a');
    mkdir(h, 'd');
    for (const p of ['a', 'b', 'c', 'd']) h.server.addDir(p);
    h.server.pageSize = 2;
    const result = await h.engine.localStatus(ID);
    // A full page always carries a cursor, so 4 dirs at 2 per page need three reads.
    expect(h.server.of('dirs').map((c) => c.query.get('after'))).toEqual(['', 'b', 'd']);
    expect(result.statuses.a).toBe('done');
    expect(result.statuses.d).toBe('done');
  });

  test.each([
    ['a repeated cursor', ['same', 'same']],
    ['a cursor that is lower in byte order', ['\u{1F600}', '\uFF46']],
  ])('D4: %s on the dir list gives server_unavailable and no further request', async (_label, cursors) => {
    const h = makeHarness();
    let n = 0;
    h.server.on('dirs', () => reply(200, {
      dirs: [{ path: 'p' + (n += 1), missing_since: null }],
      next_after: cursors[Math.min(n - 1, cursors.length - 1)],
    }));
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('server_unavailable'));
    expect(h.server.of('dirs')).toHaveLength(2);
  });

  test.each([
    ['a null body', () => reply(200, null)],
    ['no next_after', () => reply(200, { dirs: [] })],
    ['a missing_since that is a string', () => reply(200, { dirs: [{ path: 'd', missing_since: '2020' }], next_after: '' })],
  ])('D4: a dir list that gives %s throws server_unavailable', async (_label, answer) => {
    const h = makeHarness();
    h.server.on('dirs', answer);
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('server_unavailable'));
  });

  test('D4: a 404 dir list for a deleted folder throws folder_deleted', async () => {
    const h = makeHarness();
    h.server.on('dirs', notFound).on('probe', notFound);
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('folder_deleted'));
  });

  test('D4: a 404 dir list for a folder that still exists is server_unavailable', async () => {
    const h = makeHarness();
    h.server.addDir('a');
    h.server.on('dirs', notFound);
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('server_unavailable'));
    expect(h.server.of('probe')).toHaveLength(1);
  });

  test('D6: a dir-only run keeps no dir key in the index and keeps another pending restore', async () => {
    const h = makeHarness();
    mkdir(h, 'd');
    const index = emptyIndex();
    index.serverUrl = SERVER_URL;
    index.root = h.root;
    index.pendingRestore['other.txt'] = { versionId: 9, sha256: sha256('other') };
    saveIndex(h.indexPath(), index);

    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'done', dirsCreated: 1 });

    const saved = h.readIndex();
    expect(Object.hasOwn(saved.entries, 'd')).toBe(false);
    expect(Object.keys(saved.entries)).toEqual([]);
    expect(saved.pendingRestore['other.txt']).toEqual({ versionId: 9, sha256: sha256('other') });
  });

  test('D5: an old server that refuses a dir entry stops the run incomplete', async () => {
    const h = makeHarness();
    mkdir(h, 'd');
    h.server.on('entries', () => reply(400, { error: 'invalid dir entry' }));
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({ state: 'server_unavailable', complete: false });
    expect(h.server.of('entries')[0].body.entries).toEqual([{ path: 'd', kind: 'dir' }]);
    expect(h.server.of('finish')).toHaveLength(0);
  });
});


// ---------------------------------------------------------------------------
// readServerPreview
// ---------------------------------------------------------------------------

describe('readServerPreview', () => {
  const preview = (h, extra = {}) => h.engine.readServerPreview({ folderId: ID, path: 'a.txt', ...extra });
  const isArrayBuffer = (value) => Object.prototype.toString.call(value) === '[object ArrayBuffer]';
  const leftovers = (h) => listTree(h.tmpdir);

  test('V1: returns exactly the bytes of the version and removes its temp directory', async () => {
    const h = restoreHarness('local');
    const result = await preview(h, { versionId: h.v1.id });
    expect(isArrayBuffer(result.buffer)).toBe(true);
    expect(result.buffer.byteLength).toBe(3);
    expect(Buffer.from(result.buffer).toString()).toBe('one');
    const [get] = h.server.of('content');
    expect(path.basename(get.destPath)).toBe('preview');
    expect(path.basename(path.dirname(get.destPath)).startsWith('cb-preview-')).toBe(true);
    expect(path.dirname(path.dirname(get.destPath))).toBe(h.tmpdir);
    expect(get.options.maxBytes).toBeDefined();
    expect(leftovers(h)).toEqual([]);
    expect(read(h.root, 'a.txt')).toBe('local');
  });

  test('V1: works for an unlinked folder and uses the current version by default', async () => {
    const h = restoreHarness();
    h.config.folders = {};
    const result = await preview(h);
    expect(Buffer.from(result.buffer).toString()).toBe('two');
    expect(leftovers(h)).toEqual([]);
  });

  test('V1: a version over maxBytes is too_large with no download', async () => {
    const h = restoreHarness();
    await expect(preview(h, { maxBytes: 2 })).resolves.toEqual({ error: 'too_large' });
    expect(h.server.of('content')).toHaveLength(0);
    expect(leftovers(h)).toEqual([]);
  });

  test('V1: the default limit applies', async () => {
    const h = restoreHarness();
    h.server.current('a.txt').size = DEFAULT_PREVIEW_BYTES + 1;
    await expect(preview(h)).resolves.toEqual({ error: 'too_large' });
    expect(h.server.of('content')).toHaveLength(0);
  });

  test.each([
    ['a sha mismatch', (call) => {
      fs.writeFileSync(call.destPath, 'bad', { flag: 'wx' });
      return { status: 200, body: null, retryAfterMs: null, sha256: sha256('bad'), bytes: 3 };
    }, 'download_failed'],
    ['a broken download', (call) => {
      fs.writeFileSync(call.destPath, 'o', { flag: 'wx' });
      throw new TransportError('network');
    }, 'download_failed'],
    ['an unexpected error', () => { throw new Error('boom'); }, 'download_failed'],
  ])('V1: %s returns an error and removes the temp directory', async (_label, answer, code) => {
    const h = restoreHarness();
    h.server.on('content', answer);
    await expect(preview(h)).resolves.toEqual({ error: code });
    expect(leftovers(h)).toEqual([]);
  });

  test.each([
    ['401', unauthorized, 'signed_out'],
    ['410', inBinFolder, 'folder_in_bin'],
    ['a 404 in a live folder', notFound, 'file_not_found'],
  ])('V1: file details that give %s return %s', async (_label, answer, code) => {
    const h = restoreHarness();
    h.server.on('details', answer);
    await expect(preview(h)).resolves.toEqual({ error: code });
  });

  test('V1: an unknown version and a bad path return their codes', async () => {
    const h = restoreHarness();
    await expect(preview(h, { versionId: 99999 })).resolves.toEqual({ error: 'version_not_found' });
    await expect(preview(h, { path: '../x' })).resolves.toEqual({ error: 'unsupported_path' });
    expect(h.server.of('content')).toHaveLength(0);
    expect(leftovers(h)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// saveServerPreview
// ---------------------------------------------------------------------------

describe('saveServerPreview', () => {
  function saveHarness() {
    const h = restoreHarness('local');
    h.dest = path.join(h.outside, 'clip');
    h.save = (extra = {}) => h.engine.saveServerPreview({ folderId: ID, path: 'a.txt', dest: h.dest, ...extra });
    return h;
  }

  test('writes exactly the bytes of the current version to dest', async () => {
    const h = saveHarness();
    await expect(h.save()).resolves.toEqual({ size: 3 });
    expect(fs.readFileSync(h.dest, 'utf8')).toBe('two');
    const [get] = h.server.of('content');
    expect(get.destPath).toBe(h.dest);
    expect(get.options.maxBytes).toBeDefined();
    expect(read(h.root, 'a.txt')).toBe('local');
    expect(listTree(h.tmpdir)).toEqual([]);
  });

  test('writes the asked version, also for a folder with no link', async () => {
    const h = saveHarness();
    h.config.folders = {};
    await expect(h.save({ versionId: h.v1.id })).resolves.toEqual({ size: 3 });
    expect(fs.readFileSync(h.dest, 'utf8')).toBe('one');
  });

  test('a version over maxBytes is too_large with its size and no download', async () => {
    const h = saveHarness();
    await expect(h.save({ maxBytes: 2 })).resolves.toEqual({ error: 'too_large', size: 3 });
    expect(h.server.of('content')).toHaveLength(0);
    expect(fs.existsSync(h.dest)).toBe(false);
  });

  test('the default limit applies, and a higher maxBytes lifts it', async () => {
    const h = saveHarness();
    h.server.current('a.txt').size = DEFAULT_PREVIEW_BYTES + 1;
    await expect(h.save()).resolves.toEqual({ error: 'too_large', size: DEFAULT_PREVIEW_BYTES + 1 });
    expect(h.server.of('content')).toHaveLength(0);
    await h.save({ maxBytes: DEFAULT_PREVIEW_BYTES + 1 });
    expect(h.server.of('content').length).toBeGreaterThan(0);
  });

  test.each([
    ['a wrong checksum', (call) => {
      fs.writeFileSync(call.destPath, 'bad', { flag: 'wx' });
      return { status: 200, body: null, retryAfterMs: null, sha256: sha256('bad'), bytes: 3 };
    }],
    ['a broken download', (call) => {
      fs.writeFileSync(call.destPath, 't', { flag: 'wx' });
      throw new TransportError('network');
    }],
    ['an unexpected error', (call) => {
      fs.writeFileSync(call.destPath, 't', { flag: 'wx' });
      throw new Error('boom');
    }],
  ])('%s gives download_failed and no file', async (_label, answer) => {
    const h = saveHarness();
    h.server.on('content', answer);
    await expect(h.save()).resolves.toEqual({ error: 'download_failed' });
    expect(fs.existsSync(h.dest)).toBe(false);
  });

  test.each([
    ['401', unauthorized, 'signed_out'],
    ['410', inBinFolder, 'folder_in_bin'],
    ['a 404 in a live folder', notFound, 'file_not_found'],
  ])('file details that give %s return an error code', async (_label, answer, code) => {
    const h = saveHarness();
    h.server.on('details', answer);
    await expect(h.save()).resolves.toEqual({ error: code });
    expect(fs.existsSync(h.dest)).toBe(false);
  });

  test.each([
    ['an unknown version', { versionId: 99999 }, 'version_not_found'],
    ['a bad path', { path: '../x' }, 'unsupported_path'],
    ['a bad folder ID', { folderId: 'a' }, 'invalid_argument'],
    ['a bad version ID', { versionId: -1 }, 'invalid_argument'],
    ['a bad maxBytes', { maxBytes: 1.5 }, 'invalid_argument'],
  ])('%s returns its code with no download', async (_label, extra, code) => {
    const h = saveHarness();
    await expect(h.save(extra)).resolves.toEqual({ error: code });
    expect(h.server.of('content')).toHaveLength(0);
    expect(fs.existsSync(h.dest)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The link is checked before every request, also before a retry and a probe.
// ---------------------------------------------------------------------------

describe('link check before every request', () => {
  const CHANGES = {
    'server URL': (h) => { h.config.serverUrl = 'https://other.example'; },
    'folder link': (h) => { h.config.folders[ID] = { localPath: h.outside }; },
  };

  /** Changes the link and notes how many requests were made up to then. */
  function changeLink(h, what = 'server URL') {
    CHANGES[what](h);
    h.callsAtChange = h.server.calls.length;
  }

  function expectNoLaterRequest(h) {
    expect(h.callsAtChange).toBeDefined();
    expect(h.server.routes().slice(h.callsAtChange)).toEqual([]);
  }

  /** The first request to the route is busy. The link changes during the wait. */
  function changeWhileWaiting(h, route, what) {
    h.server.on(route, (call, next) => (call.n === 1 ? busy(10) : next()));
    h.sleep.mockImplementation(async () => changeLink(h, what));
  }

  test.each([
    ['folders', 'server URL'],
    ['scans', 'server URL'],
    ['entries', 'server URL'],
    ['upload', 'server URL'],
    ['upload', 'folder link'],
    ['finish', 'server URL'],
  ])('backupFolder: no retry of %s after the %s changes during the wait', async (route, what) => {
    const h = harnessWith({ a: '1' });
    write(h.outside, 'a', '1');
    changeWhileWaiting(h, route, what);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'not_linked', complete: false, errors: [] });
    expect(h.server.of(route)).toHaveLength(1);
    expectNoLaterRequest(h);
  });

  test.each([
    ['backupFile', 'server URL'],
    ['backupFile', 'folder link'],
    ['moveToCloudOnly', 'server URL'],
  ])('%s: no upload retry after the %s changes during the wait', async (method, what) => {
    const h = harnessWith({ a: '1' });
    write(h.outside, 'a', '1');
    changeWhileWaiting(h, 'upload', what);
    await expect(h.engine[method](ID, 'a')).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.of('upload')).toHaveLength(1);
    expectNoLaterRequest(h);
    expect(read(h.root, 'a')).toBe('1');
  });

  test.each(['details', 'content'])('restore: no retry of %s after the link changes during the wait', async (route) => {
    const h = restoreHarness('two');
    changeWhileWaiting(h, route);
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.of(route)).toHaveLength(1);
    expectNoLaterRequest(h);
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test.each(Object.keys(CHANGES))('restore: no details request after the %s changes during the path check', async (what) => {
    let h;
    const injected = fsWith({
      realpath: async (...args) => {
        if (h.callsAtChange === undefined) changeLink(h, what);
        return fs.promises.realpath(...args);
      },
    });
    h = restoreHarness('two', { fs: injected });
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.routes()).toEqual(['exclusions']);
    expectNoLaterRequest(h);
  });

  test.each(Object.keys(CHANGES))('restore: no download after the %s changes just before it', async (what) => {
    let h;
    const injected = fsWith({
      mkdir: async (...args) => {
        changeLink(h, what);
        return fs.promises.mkdir(...args);
      },
    });
    h = restoreHarness('two', { fs: injected });
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.routes()).toEqual(['exclusions', 'details']);
    expectNoLaterRequest(h);
    expect(read(h.root, 'a.txt')).toBe('two');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  async function expectPreserveNotLinked(h) {
    const error = await h.restore(h.v1.id).catch((e) => e);
    expect(error).toMatchObject(engineError('preserve_failed'));
    expect(error.cause).toMatchObject(engineError('not_linked'));
    expectNoLaterRequest(h);
    expect(read(h.root, 'a.txt')).toBe('unsynced');
    expect(listTree(h.root)).toEqual(['a.txt']);
  }

  test.each(Object.keys(CHANGES))(
    'restore: preserving does not take up a new link when the %s changes before it', async (what) => {
      const h = restoreHarness('unsynced');
      write(h.outside, 'a.txt', 'content of the new folder');
      h.hashFile.mockImplementationOnce(async (abs, options) => {
        const result = await scanner.hashFile(abs, options);
        changeLink(h, what);
        return result;
      });
      await expectPreserveNotLinked(h);
      expect(h.server.routes()).toEqual(['exclusions', 'details']);
    });

  test('restore: no retry of the preserving upload after the link changes during the wait', async () => {
    const h = restoreHarness('unsynced');
    changeWhileWaiting(h, 'upload');
    await expectPreserveNotLinked(h);
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'upload']);
  });

  /** The answer of `route` leads to a folder probe. The link changes just before the probe. */
  function changeBeforeProbe(h, route, answer = notFound) {
    h.server.on('probe', notFound);
    h.server.on(route, () => {
      changeLink(h);
      return answer();
    });
  }

  test.each(['entries', 'upload', 'scans', 'finish'])('backupFolder: no probe after the link changes during %s', async (route) => {
    const h = harnessWith({ a: '1' });
    changeBeforeProbe(h, route);
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'not_linked' });
    expect(h.server.of('probe')).toHaveLength(0);
    expectNoLaterRequest(h);
  });

  test('backupFolder: no probe for a folder absent from the list after the link changes', async () => {
    const h = harnessWith({ a: '1' });
    changeBeforeProbe(h, 'folders', () => reply(200, { folders: [] }));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'not_linked' });
    expect(h.server.routes()).toEqual(['exclusions', 'folders']);
  });

  test('backupFile: no probe after the link changes during the upload', async () => {
    const h = harnessWith({ a: '1' });
    changeBeforeProbe(h, 'upload');
    await expect(h.engine.backupFile(ID, 'a')).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.routes()).toEqual(['exclusions', 'upload']);
  });

  test.each(['details', 'content'])('restore: no probe after the link changes during %s', async (route) => {
    const h = restoreHarness('two');
    changeBeforeProbe(h, route);
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.of('probe')).toHaveLength(0);
    expectNoLaterRequest(h);
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('backupFolder: no probe retry after the link changes during the wait', async () => {
    const h = harnessWith({ a: '1' });
    h.server.on('entries', notFound).on('probe', (call) => (call.n === 1 ? busy(10) : notFound()));
    h.sleep.mockImplementation(async () => changeLink(h));
    await expect(h.engine.backupFolder(ID)).resolves.toMatchObject({ state: 'not_linked' });
    expect(h.server.of('probe')).toHaveLength(1);
    expectNoLaterRequest(h);
  });
});

// ---------------------------------------------------------------------------
// After one upload worker stops the run, the other sends nothing more.
// ---------------------------------------------------------------------------

describe('a stopped run and the other upload worker', () => {
  const REASONS = [
    ['a wrong success answer', 'server_unavailable', () => reply(200, null)],
    ['a 401', 'signed_out', unauthorized],
    ['a deleted folder', 'folder_deleted', notFound],
  ];

  /** Resolves when the first upload worker to finish has reported. */
  function firstUploadReported(h) {
    const reported = deferred();
    h.emit.mockImplementation((event) => {
      if (event.phase === 'uploading' && event.done === 1) reported.resolve();
    });
    return reported.promise;
  }

  function expectStopped(h, summary, state) {
    expect(summary).toMatchObject({ state, complete: false, uploaded: 0, errors: [] });
    expect(h.server.of('finish')).toHaveLength(0);
  }

  test.each(REASONS)(
    'after %s, a worker still in its checks before sending sends nothing', async (_label, state, answer) => {
      let target = null;
      let release = null;
      let held = 0;
      const injected = fsWith({
        lstat: async (p, options) => {
          if (String(p) === target && options && options.bigint) {
            held += 1;
            await release;
          }
          return fs.promises.lstat(p, options);
        },
      });
      const h = harnessWith({ a: '1', b: '2', c: '3' }, { fs: injected });
      release = firstUploadReported(h);
      h.server.on('probe', notFound);
      h.server.on('entries', (call, next) => {
        target = path.join(h.root, 'a');
        return next();
      });
      h.server.on('upload', () => answer());
      const summary = await h.engine.backupFolder(ID);
      expect(held).toBe(1);
      expect(uploadPaths(h.server)).toEqual(['b']);
      expectStopped(h, summary, state);
    });

  test.each(REASONS)(
    'after %s, a worker that waits on a busy server does not send again', async (_label, state, answer) => {
      const h = harnessWith({ a: '1', b: '2', c: '3' });
      const asleep = deferred();
      const release = firstUploadReported(h);
      h.sleep.mockImplementation(() => {
        asleep.resolve();
        return release;
      });
      h.server.on('probe', notFound);
      h.server.on('upload', async (call, next) => {
        if (call.query.get('path') === 'a') {
          // A second send would succeed, so only the stop can prevent it.
          return h.server.of('upload').filter((c) => c.query.get('path') === 'a').length === 1 ? busy(10) : next();
        }
        await asleep.promise;
        return answer();
      });
      const summary = await h.engine.backupFolder(ID);
      expect(h.sleep).toHaveBeenCalledTimes(1);
      expect(uploadPaths(h.server)).toEqual(['a', 'b']);
      expectStopped(h, summary, state);
    });

  test('a local check that fails after the stop adds no file error, before the first send', async () => {
    let target = null;
    let release = null;
    const injected = fsWith({
      lstat: async (p, options) => {
        if (String(p) === target && options && options.bigint) {
          await release;
          throw fsError('EIO');
        }
        return fs.promises.lstat(p, options);
      },
    });
    const h = harnessWith({ a: '1', b: '2' }, { fs: injected });
    release = firstUploadReported(h);
    h.server.on('entries', (call, next) => {
      target = path.join(h.root, 'a');
      return next();
    });
    h.server.on('upload', unauthorized);
    const summary = await h.engine.backupFolder(ID);
    expect(uploadPaths(h.server)).toEqual(['b']);
    expectStopped(h, summary, 'signed_out');
  });

  test('a local check that fails after the stop adds no file error, after a busy wait', async () => {
    const h = harnessWith({ a: '1', b: '2' });
    const asleep = deferred();
    const release = firstUploadReported(h);
    h.sleep.mockImplementation(async () => {
      asleep.resolve();
      await release;
      write(h.root, 'a', 'changed and longer');
    });
    h.server.on('upload', async (call) => {
      if (call.query.get('path') === 'a') return busy(10);
      await asleep.promise;
      return unauthorized();
    });
    const summary = await h.engine.backupFolder(ID);
    expect(uploadPaths(h.server)).toEqual(['a', 'b']);
    expectStopped(h, summary, 'signed_out');
  });
});

// ---------------------------------------------------------------------------
// The local file is checked again before every upload attempt.
// ---------------------------------------------------------------------------

describe('local checks before every upload attempt', () => {
  const REL = 'sub/a.txt';
  const local = (h) => path.join(h.root, 'sub', 'a.txt');

  function swapForLink(h, target, linkTarget) {
    fs.renameSync(target, path.join(h.base, 'moved-away'));
    fs.symlinkSync(linkTarget, target);
  }

  // [name, change, backupFolder codes, backupFile code, needs links]
  const CHANGES = [
    ['the content changes', (h) => write(h.root, REL, 'different and longer'),
      ['changed_during_upload'], 'changed_during_read'],
    ['the file is replaced, with the same size and mtime', (h) => {
      const other = write(h.base, 'replacement', 'bbbb');
      setMtime(other);
      fs.renameSync(other, local(h));
    }, ['changed_during_upload'], 'changed_during_read'],
    ['the file becomes a link to outside the root',
      (h) => swapForLink(h, local(h), path.join(h.outside, 'a.txt')), ['symlink_target'], 'symlink_target', true],
    ['the parent becomes a link to outside the root',
      (h) => swapForLink(h, path.join(h.root, 'sub'), h.outside), ['outside_root'], 'outside_root', true],
    // The plan does not name the folder code for a file that is gone.
    ['the file is removed', (h) => fs.rmSync(local(h)), ['ENOENT', 'changed_during_upload'], 'local_missing'],
    ['the file becomes a directory', (h) => {
      fs.rmSync(local(h));
      fs.mkdirSync(local(h));
    }, ['changed_during_upload'], 'local_not_file'],
    ['the file lookup fails', (h) => { h.failLookup = local(h); }, ['EIO'], 'read_failed'],
    ['the root goes away', (h) => fs.renameSync(h.root, path.join(h.base, 'root-moved')),
      ['root_unavailable'], 'root_unavailable'],
  ].map((row) => ({ name: row[0], change: row[1], folderCodes: row[2], fileCode: row[3], links: Boolean(row[4]) }))
    .filter((c) => !(c.links && onWindows));

  /** The first upload is busy. The local file changes during the wait. A second send would succeed. */
  function busyThenChange(change) {
    let h;
    const injected = fsWith({
      lstat: async (p, options) => {
        if (h.failLookup === String(p) && options && options.bigint) throw fsError('EIO');
        return fs.promises.lstat(p, options);
      },
    });
    h = harnessWith({ [REL]: 'aaaa' }, { fs: injected });
    setMtime(local(h));
    setMtime(write(h.outside, 'a.txt', 'aaaa'));
    h.server.on('upload', (call) => (call.n === 1
      ? busy(10)
      : reply(200, { version_id: 1, version: 1, created: true, in_bin: false })));
    h.sleep.mockImplementation(async () => change(h));
    return h;
  }

  describe.each(CHANGES)('when $name during the wait', ({ change, folderCodes, fileCode }) => {
    test('backupFolder sends nothing more and records a file error', async () => {
      const h = busyThenChange(change);
      const summary = await h.engine.backupFolder(ID);
      expect(h.sleep).toHaveBeenCalledTimes(1);
      expect(h.server.of('upload')).toHaveLength(1);
      expect(summary).toMatchObject({ state: 'done', uploaded: 0 });
      expect(summary.errors).toHaveLength(1);
      expect(summary.errors[0].path).toBe(REL);
      expect(folderCodes).toContain(summary.errors[0].code);
    });

    test(`backupFile sends nothing more and throws ${fileCode}`, async () => {
      const h = busyThenChange(change);
      await expect(h.engine.backupFile(ID, REL)).rejects.toMatchObject(engineError(fileCode));
      expect(h.sleep).toHaveBeenCalledTimes(1);
      expect(h.server.of('upload')).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// The folder lock stays held until every upload worker ends.
// ---------------------------------------------------------------------------

describe('an unexpected error in one upload worker', () => {
  const runUploads = (server) => server.of('upload')
    .filter((c) => c.query.has('scan_id'))
    .map((c) => c.query.get('path'))
    .sort();

  /**
   * Files a, b and c. The upload of b in the folder run is held. fail(h) sets up the error.
   * afterRelease gives the answer for b.
   */
  async function expectLockHeld(h, error, { afterRelease = (next) => next(), indexKeys = ['a', 'b', 'c'] } = {}) {
    const gate = deferred();
    // a gets no result and no error until b is at the server.
    const bSent = deferred();
    h.server.on('upload', async (call, next) => {
      if (call.query.has('scan_id') && call.query.get('path') === 'a') {
        await bSent.promise;
        return h.failA ? h.failA() : next();
      }
      if (call.query.has('scan_id') && call.query.get('path') === 'b') {
        bSent.resolve();
        await gate.promise;
        return afterRelease(next);
      }
      return next();
    });

    let settled = false;
    const run = h.engine.backupFolder(ID);
    const outcome = run.then((value) => ({ value }), (reason) => ({ reason }))
      .then((result) => {
        settled = true;
        return result;
      });
    const queued = h.engine.backupFile(ID, 'c').then((value) => ({ value }), (reason) => ({ reason }));
    try {
      await waitFor(() => runUploads(h.server).includes('b') && h.failed());
      await delay(60);
      expect(settled).toBe(false);
      expect(h.server.of('upload')).toHaveLength(2);

      gate.resolve();
      const result = await outcome;
      expect(result.reason).toBe(error);
      await expect(queued).resolves.toMatchObject({ value: { status: 'uploaded' } });
      expect(runUploads(h.server)).toEqual(['a', 'b']);
      expect(h.server.of('upload').filter((c) => !c.query.has('scan_id')).map((c) => c.query.get('path')))
        .toEqual(['c']);
      expect(h.server.of('finish')).toHaveLength(0);
      expect(h.indexKeys()).toEqual(indexKeys);
    } finally {
      bSent.resolve();
      gate.resolve();
      await Promise.all([outcome, queued]);
      await delay(30);
    }
  }

  const threeFiles = () => harnessWith({ a: '1', b: '2', c: '3' });

  /** The upload of a throws error. */
  function uploadThrows(h, error) {
    let thrown = false;
    h.failA = () => {
      thrown = true;
      throw error;
    };
    h.failed = () => thrown;
  }

  test('A1: an upload that throws keeps the lock until the other upload ends, then rejects', async () => {
    const h = threeFiles();
    const error = new Error('unexpected upload failure');
    uploadThrows(h, error);
    // a never synced, so only the synced uploads b and c get index entries.
    await expectLockHeld(h, error, { indexKeys: ['b', 'c'] });
  });

  test('A2: an emit that throws keeps the lock until the other upload ends, then rejects', async () => {
    const h = threeFiles();
    const error = new Error('unexpected emit failure');
    let thrown = false;
    h.failed = () => thrown;
    h.emit.mockImplementation((event) => {
      if (!thrown && event.phase === 'uploading' && event.done === 1) {
        thrown = true;
        throw error;
      }
    });
    await expectLockHeld(h, error);
  });

  test('A1: when both workers throw, the run rejects with the first error', async () => {
    const h = threeFiles();
    const first = new Error('first failure');
    uploadThrows(h, first);
    await expectLockHeld(h, first, {
      afterRelease: () => { throw new Error('second failure'); },
      indexKeys: ['c'],
    });
  });

  test('A1: a later stop from the other upload does not hide the error', async () => {
    const h = threeFiles();
    const first = new Error('first failure');
    uploadThrows(h, first);
    const gate = deferred();
    const bSent = deferred();
    h.server.on('upload', async (call) => {
      if (call.query.get('path') === 'a') {
        await bSent.promise;
        return h.failA();
      }
      bSent.resolve();
      await gate.promise;
      return unauthorized();
    });
    const outcome = h.engine.backupFolder(ID).then((value) => ({ value }), (reason) => ({ reason }));
    await waitFor(() => h.server.of('upload').length === 2 && h.failed());
    await delay(30);
    gate.resolve();
    expect((await outcome).reason).toBe(first);
    await delay(30);
    expect(uploadPaths(h.server)).toEqual(['a', 'b']);
    expect(h.server.of('finish')).toHaveLength(0);
  });

  test('A1: an error that follows a run stop still rejects the run', async () => {
    const h = threeFiles();
    const error = new Error('failure after the stop');
    const stopped = deferred();
    h.emit.mockImplementation((event) => {
      if (event.phase === 'uploading' && event.done === 1) stopped.resolve();
    });
    const bSent = deferred();
    h.server.on('upload', async (call) => {
      if (call.query.get('path') === 'a') {
        await bSent.promise;
        return unauthorized();
      }
      bSent.resolve();
      await stopped.promise;
      throw error;
    });
    await expect(h.engine.backupFolder(ID)).rejects.toBe(error);
    expect(uploadPaths(h.server)).toEqual(['a', 'b']);
    expect(h.server.of('finish')).toHaveLength(0);
  });
});

describe('restore keeps content that changes while it is preserved', () => {
  test('A3: when the uploaded content is not the content to replace, restore throws local_changed', async () => {
    const h = restoreHarness('content A');
    h.hashFile.mockImplementationOnce(async (abs, options) => {
      const result = await scanner.hashFile(abs, options);
      write(h.root, 'a.txt', 'content B, which is longer');
      return result;
    });
    h.server.on('upload', (call, next) => {
      const result = next();
      write(h.root, 'a.txt', 'content A');
      return result;
    });
    await expect(h.restore(h.v1.id)).rejects.toMatchObject(engineError('local_changed'));
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'upload']);
    expect(h.server.of('upload')[0].bytes.toString()).toBe('content B, which is longer');
    expect(read(h.root, 'a.txt')).toBe('content A');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });
});

describe('a parent that stops being a folder before the upload', () => {
  // Windows reports ENOENT, not ENOTDIR, for a path below a file.
  (onWindows ? test.skip : test)('A4: backupFile throws local_not_file with its cause and uploads nothing', async () => {
    const h = harnessWith({ 'd/a': '1' });
    h.hashFile.mockImplementationOnce(async (abs, options) => {
      const result = await scanner.hashFile(abs, options);
      fs.rmSync(path.join(h.root, 'd'), { recursive: true });
      write(h.root, 'd', 'now a file');
      return result;
    });
    const error = await h.engine.backupFile(ID, 'd/a').catch((e) => e);
    expect(error).toMatchObject(engineError('local_not_file'));
    expect(error.cause).toMatchObject({ code: 'ENOTDIR' });
    expect(h.server.routes()).toEqual(['exclusions']);
  });
});

describe('localStatus checks every item of a file page', () => {
  const SHA = sha256('x');
  const GOOD = { path: 'good', current: { sha256: SHA } };

  test.each([
    ['a null item', [null]],
    ['a path that is not a string', [{ path: 5, current: { sha256: SHA } }]],
    ['no current version', [{ path: 'a' }]],
    ['a null current version', [{ path: 'a', current: null }]],
    ['a bad sha', [{ path: 'a', current: { sha256: 'x' } }]],
    ['a bad item after a good one', [GOOD, null]],
  ])('A6: a page with %s throws server_unavailable', async (_label, files) => {
    const h = makeHarness();
    h.server.on('files', () => reply(200, { files, next_after: '' }));
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('server_unavailable'));
  });

  test('A6: a bad item on a later page throws server_unavailable', async () => {
    const h = makeHarness();
    h.server.on('files', (call) => (call.n === 1
      ? reply(200, { files: [GOOD], next_after: 'good' })
      : reply(200, { files: [{ path: 'z' }], next_after: '' })));
    await expect(h.engine.localStatus(ID)).rejects.toMatchObject(engineError('server_unavailable'));
    expect(h.server.of('files')).toHaveLength(2);
  });
});

describe('single-file operations do not go through a linked folder', () => {
  function aliasHarness() {
    const h = harnessWith({ 'real/a.txt': 'local content' });
    fs.symlinkSync(path.join(h.root, 'real'), path.join(h.root, 'alias'));
    h.server.addVersion('alias/a.txt', 'server content');
    return h;
  }

  testLinks.each([
    ['backupFile', (h) => h.engine.backupFile(ID, 'alias/a.txt')],
    ['moveToCloudOnly', (h) => h.engine.moveToCloudOnly(ID, 'alias/a.txt')],
    ['restore', (h) => h.engine.restore({ folderId: ID, path: 'alias/a.txt' })],
  ])('A13: %s below a link inside the root throws symlink_target before any upload', async (_name, run) => {
    const h = aliasHarness();
    await expect(run(h)).rejects.toMatchObject(engineError('symlink_target'));
    expect(h.server.routes()).toEqual(['exclusions']);
    expect(read(h.root, 'real/a.txt')).toBe('local content');
    expect(listTree(h.root)).toEqual(['alias', 'real', 'real/a.txt']);
  });

  /** Moves the folder sub to real2 in the same root, and leaves a link named sub. */
  function swapParentForInsideLink(h) {
    fs.renameSync(path.join(h.root, 'sub'), path.join(h.root, 'real2'));
    fs.symlinkSync(path.join(h.root, 'real2'), path.join(h.root, 'sub'));
  }

  /** The first upload is busy. The parent becomes a link during the wait. A second send would succeed. */
  function swapDuringBusyWait() {
    const h = harnessWith({ 'sub/a.txt': 'local content' });
    h.server.on('upload', (call, next) => (call.n === 1 ? busy(10) : next()));
    h.sleep.mockImplementation(async () => swapParentForInsideLink(h));
    return h;
  }

  testLinks('A13: backupFile does not send again after the parent becomes a link inside the root', async () => {
    const h = swapDuringBusyWait();
    await expect(h.engine.backupFile(ID, 'sub/a.txt')).rejects.toMatchObject(engineError('symlink_target'));
    expect(h.sleep).toHaveBeenCalledTimes(1);
    expect(h.server.of('upload')).toHaveLength(1);
  });

  testLinks('A13: backupFolder records a file error when the parent becomes a link inside the root', async () => {
    const h = swapDuringBusyWait();
    const summary = await h.engine.backupFolder(ID);
    expect(summary).toMatchObject({
      state: 'done', uploaded: 0, errors: [{ path: 'sub/a.txt', code: 'symlink_target' }],
    });
    expect(h.server.of('upload')).toHaveLength(1);
  });

  testLinks('A13: moveToCloudOnly keeps the file when the parent becomes a link during the upload', async () => {
    const h = harnessWith({ 'sub/a.txt': 'local content' });
    h.server.on('upload', (call, next) => {
      const result = next();
      swapParentForInsideLink(h);
      return result;
    });
    await expect(h.engine.moveToCloudOnly(ID, 'sub/a.txt')).rejects.toMatchObject(engineError('symlink_target'));
    expect(read(h.root, 'real2/a.txt')).toBe('local content');
  });

  testLinks('A13: restore replaces nothing when the parent becomes a link during the download', async () => {
    const h = harnessWith({ 'sub/a.txt': 'two' });
    const old = h.server.addVersion('sub/a.txt', 'one');
    h.server.addVersion('sub/a.txt', 'two');
    h.server.on('content', (call, next) => {
      const result = next();
      swapParentForInsideLink(h);
      return result;
    });
    await expect(h.engine.restore({ folderId: ID, path: 'sub/a.txt', versionId: old.id }))
      .rejects.toMatchObject(engineError('symlink_target'));
    expect(read(h.root, 'real2/a.txt')).toBe('two');
    expect(listTree(h.root)).toEqual(['real2', 'real2/a.txt', 'sub']);
  });
});

// ---------------------------------------------------------------------------
// The local path is checked again after each long wait, before the next file operation.
// ---------------------------------------------------------------------------

describe.each([
  ['inside the root', 'symlink_target', (h) => path.join(h.root, 'real2')],
  ['outside the root', 'outside_root', (h) => path.join(h.outside, 'moved')],
])('a parent that becomes a link to a folder %s during a wait', (_where, code, destination) => {
  /** Moves the folder sub away and leaves a link named sub. Runs once. */
  function swapParent(h) {
    if (h.moved) return;
    h.moved = destination(h);
    fs.renameSync(path.join(h.root, 'sub'), h.moved);
    fs.symlinkSync(h.moved, path.join(h.root, 'sub'));
  }

  /** sub holds files. The server has the versions "one" and "two" of rel. */
  function swapHarness(files, { rel = 'sub/a.txt', options, versionExtra } = {}) {
    const h = harnessWith(files, options);
    h.old = h.server.addVersion(rel, 'one', versionExtra);
    h.server.addVersion(rel, 'two', versionExtra);
    h.restore = () => h.engine.restore({ folderId: ID, path: rel, versionId: h.old.id });
    return h;
  }

  /** The n-th hash call returns its true result, after the parent is swapped. */
  function swapAfterHash(h, n) {
    let calls = 0;
    h.hashFile.mockImplementation(async (abs, options) => {
      const result = await scanner.hashFile(abs, options);
      calls += 1;
      if (calls === n) swapParent(h);
      return result;
    });
  }

  /** The moved folder holds exactly these files, with this content. So no temporary file is left. */
  function expectMovedFolder(h, files) {
    expect(h.moved).toBeDefined();
    expect(listTree(h.moved)).toEqual(Object.keys(files).sort());
    for (const [rel, content] of Object.entries(files)) expect(read(h.moved, rel)).toBe(content);
  }

  // Before the parent folders are made.

  testLinks('restore makes no folder after a swap during the details request', async () => {
    const h = swapHarness({ 'sub/keep': 'k' }, { rel: 'sub/new/a.txt' });
    h.server.on('details', (call, next) => {
      const result = next();
      swapParent(h);
      return result;
    });
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { keep: 'k' });
    expect(h.server.routes()).toEqual(['exclusions', 'details']);
  });

  testLinks('restore makes no folder after a swap during the look for the local file', async () => {
    let h;
    const injected = fsWith({
      lstat: async (p, options) => {
        const isLocalLook = options && options.bigint && String(p) === path.join(h.root, 'sub', 'new', 'a.txt');
        try {
          return await fs.promises.lstat(p, options);
        } finally {
          if (isLocalLook) swapParent(h);
        }
      },
    });
    h = swapHarness({ 'sub/keep': 'k' }, { rel: 'sub/new/a.txt', options: { fs: injected } });
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { keep: 'k' });
    expect(h.server.routes()).toEqual(['exclusions', 'details']);
  });

  testLinks('restore downloads nothing after a swap during the hash of the local file', async () => {
    const h = swapHarness({ 'sub/a.txt': 'two' });
    swapAfterHash(h, 1);
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { 'a.txt': 'two' });
    expect(h.server.routes()).toEqual(['exclusions', 'details']);
  });

  testLinks('restore downloads nothing after a swap during the preserving upload', async () => {
    const h = swapHarness({ 'sub/a.txt': 'unsynced' });
    h.server.on('upload', (call, next) => {
      const result = next();
      swapParent(h);
      return result;
    });
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { 'a.txt': 'unsynced' });
    expect(h.server.routes()).toEqual(['exclusions', 'details', 'upload']);
  });

  // Before each download attempt.

  testLinks('restore downloads nothing after a swap while the parent folders are made', async () => {
    let h;
    const injected = fsWith({
      mkdir: async (...args) => {
        const result = await fs.promises.mkdir(...args);
        swapParent(h);
        return result;
      },
    });
    h = swapHarness({ 'sub/a.txt': 'two' }, { options: { fs: injected } });
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { 'a.txt': 'two' });
    expect(h.server.routes()).toEqual(['exclusions', 'details']);
  });

  testLinks('restore does not download again after a swap during a busy wait', async () => {
    const h = swapHarness({ 'sub/a.txt': 'two' });
    h.server.on('content', (call, next) => (call.n === 1 ? busy(10) : next()));
    h.sleep.mockImplementation(async () => swapParent(h));
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { 'a.txt': 'two' });
    expect(h.sleep).toHaveBeenCalledTimes(1);
    expect(h.server.of('content')).toHaveLength(1);
  });

  // Before the rename onto the target.

  testLinks('restore replaces nothing after a swap during the last content check', async () => {
    const h = swapHarness({ 'sub/a.txt': 'two' });
    swapAfterHash(h, 2);
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { 'a.txt': 'two' });
    expect(h.hashFile).toHaveBeenCalledTimes(2);
  });

  /** utimes is the last wait before the rename. */
  function utimesSwapHarness(files) {
    let h;
    const injected = fsWith({
      utimes: async (...args) => {
        await fs.promises.utimes(...args);
        swapParent(h);
      },
    });
    h = swapHarness(files, { options: { fs: injected }, versionExtra: { mtime_ms: MTIME } });
    return h;
  }

  testLinks('restore replaces nothing after a swap while the time of the download is set', async () => {
    const h = utimesSwapHarness({ 'sub/a.txt': 'two' });
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { 'a.txt': 'two' });
  });

  testLinks('restore creates no target after a swap while the time of the download is set', async () => {
    const h = utimesSwapHarness({ 'sub/keep': 'k' });
    await expect(h.restore()).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { keep: 'k' });
  });

  // Before the unlink.

  testLinks('moveToCloudOnly keeps the file after a swap during the last hash', async () => {
    const h = harnessWith({ 'sub/a.txt': 'local content' });
    // The first hash is for the upload. The second is the last content check.
    swapAfterHash(h, 2);
    await expect(h.engine.moveToCloudOnly(ID, 'sub/a.txt')).rejects.toMatchObject(engineError(code));
    expectMovedFolder(h, { 'a.txt': 'local content' });
    expect(h.hashFile).toHaveBeenCalledTimes(2);
    expect(h.server.routes()).toEqual(['exclusions', 'upload']);
  });
});

// ---------------------------------------------------------------------------
// A save that lands after the last content hash is not lost.
// ---------------------------------------------------------------------------

describe('a local change after the last content hash', () => {
  const REL = 'sub/a.txt';

  /**
   * h.at(stage, fn) runs fn once, at one of these points:
   *  'lastWait'  the last wait before the final path check ends: the last hash of a move,
   *              or utimes on the download of a restore.
   *  'pathCheck' the last lookup of the final path check, which is the parent sub.
   *  'finalStat' the first stat of the local file after the final path check.
   */
  function gapHarness(files) {
    let h;
    let lastWaitDone = false;
    let pathChecked = false;
    const hooks = {};
    const fire = (stage) => {
      const fn = hooks[stage];
      if (!fn) return;
      delete hooks[stage];
      h.fired = true;
      fn();
    };
    const passLastWait = () => {
      lastWaitDone = true;
      fire('lastWait');
    };
    const injected = fsWith({
      utimes: async (...args) => {
        await fs.promises.utimes(...args);
        passLastWait();
      },
      lstat: async (p, options) => {
        const bigint = Boolean(options && options.bigint);
        if (pathChecked && bigint && String(p) === h.file) fire('finalStat');
        try {
          return await fs.promises.lstat(p, options);
        } finally {
          if (lastWaitDone && !bigint && String(p) === path.join(h.root, 'sub')) {
            pathChecked = true;
            fire('pathCheck');
          }
        }
      },
    });
    h = harnessWith(files, { fs: injected });
    h.file = path.join(h.root, 'sub', 'a.txt');
    if (fs.existsSync(h.file)) setMtime(h.file);
    h.at = (stage, fn) => { hooks[stage] = fn; };
    h.passLastWait = passLastWait;
    return h;
  }

  function moveHarness() {
    const h = gapHarness({ [REL]: 'local content' });
    let calls = 0;
    // The first hash is for the upload. The second is the last content check.
    h.hashFile.mockImplementation(async (abs, options) => {
      const result = await scanner.hashFile(abs, options);
      calls += 1;
      if (calls === 2) h.passLastWait();
      return result;
    });
    h.run = () => h.engine.moveToCloudOnly(ID, REL);
    return h;
  }

  /** The server has the versions "one" and "two". The restore asks for "one". */
  function replaceHarness(files = { [REL]: 'two' }) {
    const h = gapHarness({ 'sub/keep': 'k', ...files });
    const old = h.server.addVersion(REL, 'one');
    h.server.addVersion(REL, 'two');
    h.run = () => h.engine.restore({ folderId: ID, path: REL, versionId: old.id });
    return h;
  }

  /** Each change differs from the hashed file in one way. content is what must stay. */
  const CHANGES = [
    ['a longer save with the same mtime', (h, text) => {
      fs.writeFileSync(h.file, text + ' and more');
      setMtime(h.file);
      return text + ' and more';
    }],
    ['a save of the same size with a new mtime', (h, text) => {
      fs.writeFileSync(h.file, text.toUpperCase());
      setMtime(h.file, MTIME + 5000);
      return text.toUpperCase();
    }],
    // The old file exists while the new one is made, so the inode differs.
    ['a new file with the same size and mtime', (h, text) => {
      const other = write(h.base, 'replacement', text.toUpperCase());
      setMtime(other);
      fs.renameSync(other, h.file);
      return text.toUpperCase();
    }],
    ['a folder in place of the file', (h) => {
      fs.rmSync(h.file);
      fs.mkdirSync(h.file);
      return null;
    }],
  ];

  function expectStays(h, content) {
    expect(h.fired).toBe(true);
    if (content === null) expect(fs.statSync(h.file).isDirectory()).toBe(true);
    else expect(read(h.root, REL)).toBe(content);
  }

  /** Runs the call with one change at one stage, and returns the content that must stay. */
  async function expectLocalChanged(h, stage, change) {
    let content;
    h.at(stage, () => { content = change(); });
    await expect(h.run()).rejects.toMatchObject(engineError('local_changed'));
    expectStays(h, content);
  }

  describe.each([
    ['as the last wait ends', 'lastWait'],
    ['during the final path check', 'pathCheck'],
  ])('%s', (_when, stage) => {
    test.each(CHANGES)('moveToCloudOnly does not unlink after %s', async (_label, change) => {
      const h = moveHarness();
      await expectLocalChanged(h, stage, () => change(h, 'local content'));
      expect(h.server.routes()).toEqual(['exclusions', 'upload']);
      expect(listTree(h.root)).toEqual(['sub', REL]);
    });

    test.each(CHANGES)('restore does not replace %s', async (_label, change) => {
      const h = replaceHarness();
      await expectLocalChanged(h, stage, () => change(h, 'two'));
      expect(listTree(h.root)).toEqual(['sub', REL, 'sub/keep']);
    });

    test('restore does not replace a file that appears where there was none', async () => {
      const h = replaceHarness({});
      await expectLocalChanged(h, stage, () => {
        write(h.root, REL, 'new save');
        return 'new save';
      });
      expect(listTree(h.root)).toEqual(['sub', REL, 'sub/keep']);
    });

    test('restore does not replace a file that appears after the old one went away', async () => {
      const h = replaceHarness();
      h.server.on('content', (call, next) => {
        const result = next();
        fs.rmSync(h.file);
        return result;
      });
      await expectLocalChanged(h, stage, () => {
        write(h.root, REL, 'new save');
        return 'new save';
      });
      expect(listTree(h.root)).toEqual(['sub', REL, 'sub/keep']);
    });
  });

  test.each([
    ['moveToCloudOnly', moveHarness, 'local content'],
    ['restore', replaceHarness, 'two'],
  ])('%s checks the link again after the final stat of the local file', async (_name, make, text) => {
    const h = make();
    h.at('finalStat', () => { h.config.serverUrl = 'https://other.example'; });
    await expect(h.run()).rejects.toMatchObject(engineError('not_linked'));
    expectStays(h, text);
    expect(listTree(h.root).filter((p) => p !== 'sub/keep')).toEqual(['sub', REL]);
  });
});

// ---------------------------------------------------------------------------
// downloadMissing
// ---------------------------------------------------------------------------

/** lstat that finds a name in any case, as NTFS and APFS do. */
function caseBlindFs() {
  const fold = async (p) => {
    try {
      await fs.promises.lstat(p);
      return p;
    } catch (err) {
      if (err.code !== 'ENOENT' || path.dirname(p) === p) throw err;
      const dir = await fold(path.dirname(p));
      const name = (await fs.promises.readdir(dir))
        .find((n) => n.toLowerCase() === path.basename(p).toLowerCase());
      if (name === undefined) throw err;
      return path.join(dir, name);
    }
  };
  return fsWith({ lstat: async (p, options) => fs.promises.lstat(await fold(String(p)), options) });
}

describe('downloadMissing', () => {
  const linkOf = (h) => ({ serverUrl: SERVER_URL, root: h.root });
  const get = (h, rel, link = linkOf(h)) => attempt(() => h.engine.downloadMissing(ID, rel, link));
  /** The server has `rel` with the content "server". */
  function setup(rel = 'd/a.txt', options) {
    const h = makeHarness(options);
    h.server.addVersion(rel, 'server');
    return h;
  }
  const expectNoWrite = (h) => {
    expect(h.server.of('content')).toHaveLength(0);
    expect(h.server.of('upload')).toHaveLength(0);
  };

  test('writes the current version through a temp file in the target folder', async () => {
    const h = makeHarness();
    h.server.addVersion('d/e/a.txt', 'old');
    const v = h.server.addVersion('d/e/a.txt', 'current', { mtime_ms: MTIME });
    await expect(get(h, 'd/e/a.txt')).resolves.toMatchObject({ status: 'restored' });
    expect(read(h.root, 'd/e/a.txt')).toBe('current');
    expect(listTree(h.root)).toEqual(['d', 'd/e', 'd/e/a.txt']);
    expect(fs.statSync(path.join(h.root, 'd/e/a.txt')).mtimeMs).toBe(MTIME);
    const [content] = h.server.of('content');
    expect(content.query.get('version_id')).toBe(String(v.id));
    expect(content.options.maxBytes).toBe(7);
    expect(path.dirname(content.destPath)).toBe(path.join(h.root, 'd', 'e'));
    expect(path.basename(content.destPath)).toMatch(/^\.a\.txt\.cbtmp-[0-9a-f]{8}$/);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.readIndex().entries['d/e/a.txt'].sha256).toBe(sha256('current'));
    expect(h.readIndex().pendingRestore).toEqual({});
  });

  test.each([
    ['different content', 'mine'],
    ['the same content', 'server'],
    ['no content', ''],
  ])('a file with %s is "exists": same bytes and time, no request for content, no upload', async (_l, local) => {
    const h = setup();
    setMtime(write(h.root, 'd/a.txt', local));
    await expect(get(h, 'd/a.txt')).resolves.toEqual({ status: 'exists' });
    expect(read(h.root, 'd/a.txt')).toBe(local);
    expect(fs.statSync(path.join(h.root, 'd/a.txt')).mtimeMs).toBe(MTIME);
    expect(listTree(h.root)).toEqual(['d', 'd/a.txt']);
    expectNoWrite(h);
    expect(fs.existsSync(h.indexPath())).toBe(false);
  });

  test.each(['d/a.txt', 'top.txt'])('the exact name %j is "exists" on a case-blind disk', async (rel) => {
    const h = setup(rel, { fs: caseBlindFs() });
    write(h.root, rel, 'mine');
    await expect(get(h, rel)).resolves.toEqual({ status: 'exists' });
    expectNoWrite(h);
  });

  test.each([
    ['the file name', 'a.jpg', 'A.jpg'],
    ['a folder name', 'Dir/x.txt', 'dir/x.txt'],
    ['a file below a folder', 'd/e/photo.JPG', 'd/e/photo.jpg'],
  ])('another case in %s is "name_clash" and changes nothing', async (_label, onDisk, onServer) => {
    const h = setup(onServer, { fs: caseBlindFs() });
    write(h.root, onDisk, 'mine');
    const tree = listTree(h.root);
    await expect(get(h, onServer)).resolves.toEqual({ status: 'name_clash' });
    expect(listTree(h.root)).toEqual(tree);
    expect(read(h.root, onDisk)).toBe('mine');
    expectNoWrite(h);
  });

  test.each(['0', 'x', -1, 1.5, null, '7/..'])('the folder id %j is invalid_argument', async (id) => {
    const h = setup();
    await expect(attempt(() => h.engine.downloadMissing(id, 'd/a.txt', linkOf(h))))
      .rejects.toMatchObject(engineError('invalid_argument'));
    expect(h.server.calls).toEqual([]);
  });

  test.each(['../x', 'd/../../x', '/etc/x', 'a\\b', 'a//b', '', '.', 'a/.'])(
    'the path %j is refused with no request', async (rel) => {
      const h = setup();
      const error = await get(h, rel).catch((e) => e);
      expect(['invalid_local_name', 'unsupported_path']).toContain(error.code);
      expect(h.server.calls).toEqual([]);
      expect(listTree(h.root)).toEqual([]);
    });

  testLinks.each([
    ['a parent that links outside', 'sub/a.txt', (h) => fs.symlinkSync(h.outside, path.join(h.root, 'sub'))],
    ['a deeper parent that links outside', 'sub/n/a.txt', (h) => fs.symlinkSync(h.outside, path.join(h.root, 'sub'))],
    ['a parent that links inside', 'sub/a.txt', (h) => {
      fs.mkdirSync(path.join(h.root, 'real'));
      fs.symlinkSync(path.join(h.root, 'real'), path.join(h.root, 'sub'));
    }],
    ['a dangling parent link', 'sub/a.txt',
      (h) => fs.symlinkSync(path.join(h.outside, 'gone'), path.join(h.root, 'sub'))],
    ['a target that links to a file', 'a.txt', (h) => {
      write(h.outside, 'o', 'outside');
      fs.symlinkSync(path.join(h.outside, 'o'), path.join(h.root, 'a.txt'));
    }],
    ['a dangling target link', 'a.txt',
      (h) => fs.symlinkSync(path.join(h.outside, 'a.txt'), path.join(h.root, 'a.txt'))],
  ])('%s is refused and nothing is written', async (_label, rel, arrange) => {
    const h = setup(rel);
    arrange(h);
    const inside = listTree(h.root);
    const outside = listTree(h.outside);
    const error = await get(h, rel).catch((e) => e);
    expect(['symlink_target', 'outside_root']).toContain(error.code);
    expectNoWrite(h);
    expect(listTree(h.root)).toEqual(inside);
    expect(listTree(h.outside)).toEqual(outside);
  });

  test.each([
    ['server address', { serverUrl: 'https://other.example' }],
    ['root', { root: 'OUTSIDE' }],
  ])('an expected link with another %s is not_linked', async (_label, change) => {
    const h = setup();
    const link = { ...linkOf(h), ...change };
    if (link.root === 'OUTSIDE') link.root = h.outside;
    await expect(get(h, 'd/a.txt', link)).rejects.toMatchObject(engineError('not_linked'));
    expectNoWrite(h);
    expect(listTree(h.root)).toEqual([]);
    expect(listTree(h.outside)).toEqual([]);
  });

  test('a folder linked to another place after the job began is not written', async () => {
    const h = setup();
    const link = linkOf(h);
    h.config.folders[ID] = { localPath: h.outside };
    await expect(get(h, 'd/a.txt', link)).rejects.toMatchObject(engineError('not_linked'));
    expect(listTree(h.outside)).toEqual([]);
    expect(listTree(h.root)).toEqual([]);
  });

  test('an unlinked folder is not_linked', async () => {
    const h = setup();
    h.config.folders = {};
    await expect(get(h, 'd/a.txt')).rejects.toMatchObject(engineError('not_linked'));
    expect(h.server.calls).toEqual([]);
  });

  test('a missing root is root_unavailable and is not made again', async () => {
    const h = setup();
    fs.rmdirSync(h.root);
    await expect(get(h, 'd/a.txt')).rejects.toMatchObject(engineError('root_unavailable'));
    expect(fs.existsSync(h.root)).toBe(false);
  });

  test.each([
    ['a wrong checksum', (call) => {
      fs.writeFileSync(call.destPath, 'wrong!', { flag: 'wx' });
      return { status: 200, body: null, retryAfterMs: null, sha256: sha256('wrong!'), bytes: 6 };
    }],
    ['a broken connection', (call) => {
      fs.writeFileSync(call.destPath, 'ser', { flag: 'wx' });
      throw new TransportError('network');
    }],
    ['a full disk', (call) => {
      fs.writeFileSync(call.destPath, 'ser', { flag: 'wx' });
      throw new TransportError('local_write', { fsCode: 'ENOSPC' });
    }],
  ])('%s leaves no file and no temp file', async (_label, answer) => {
    const h = setup();
    h.server.on('content', answer);
    await expect(get(h, 'd/a.txt')).rejects.toMatchObject(engineError('download_failed'));
    expect(listTree(h.root)).toEqual(['d']);
  });

  test('a file that appears during the download keeps its bytes', async () => {
    const h = setup();
    h.server.on('content', (call, next) => {
      write(h.root, 'd/a.txt', 'typed meanwhile');
      return next();
    });
    await expect(get(h, 'd/a.txt')).rejects.toMatchObject(engineError('local_changed'));
    expect(read(h.root, 'd/a.txt')).toBe('typed meanwhile');
    expect(listTree(h.root)).toEqual(['d', 'd/a.txt']);
    expect(h.server.of('upload')).toHaveLength(0);
  });

  testLinks('a parent that becomes a link during the download writes nothing outside', async () => {
    const h = setup();
    h.server.on('content', (call, next) => {
      const result = next();
      fs.renameSync(path.join(h.root, 'd'), path.join(h.base, 'moved'));
      fs.symlinkSync(h.outside, path.join(h.root, 'd'));
      return result;
    });
    const error = await get(h, 'd/a.txt').catch((e) => e);
    expect(['symlink_target', 'outside_root']).toContain(error.code);
    expect(listTree(h.outside)).toEqual([]);
  });

  test('a folder at the file path is not replaced', async () => {
    const h = setup();
    write(h.root, 'd/a.txt/inner', 'keep');
    expect(typeof h.engine.downloadMissing).toBe('function');
    const result = await get(h, 'd/a.txt').catch((e) => ({ status: e.code }));
    expect(result.status).not.toBe('restored');
    expect(read(h.root, 'd/a.txt/inner')).toBe('keep');
    expectNoWrite(h);
  });

  test('waits for the folder queue, and lets other work run between two files', async () => {
    const h = setup('a');
    h.server.addVersion('b', 'server b');
    const gate = deferred();
    h.server.on('content', async (call, next) => {
      if (call.query.get('path') === 'a') await gate.promise;
      return next();
    });
    const first = get(h, 'a');
    await waitFor(() => h.server.of('content').length === 1);
    const status = h.engine.localStatus(ID);
    const second = get(h, 'b');
    await delay(20);
    expect(h.server.of('files')).toHaveLength(0);
    expect(h.server.of('details')).toHaveLength(1);
    gate.resolve();
    await Promise.all([first, status, second]);
    const routes = h.server.routes();
    expect(routes.indexOf('files')).toBeLessThan(routes.lastIndexOf('details'));
  });

  describe('the publish step never replaces a file', () => {
    const REL = 'd/a.txt';
    /** Writes the user's file at the target immediately before the real call. */
    const late = (call) => async (from, to) => {
      if (to.endsWith('a.txt')) fs.writeFileSync(to, 'late file');
      return fs.promises[call](from, to);
    };
    const noLinks = (code) => async () => { throw fsError(code); };
    const expectOnlyLateFile = (h) => {
      expect(read(h.root, REL)).toBe('late file');
      expect(listTree(h.root)).toEqual(['d', REL]);
      expect(h.server.of('upload')).toHaveLength(0);
    };

    test('a file that appears after the last check keeps its bytes', async () => {
      const h = setup(REL, { fs: fsWith({ link: late('link'), rename: late('rename') }) });
      await expect(get(h, REL)).rejects.toMatchObject(engineError('local_changed'));
      expectOnlyLateFile(h);
    });

    test('the published file has one name, and no temp file stays', async () => {
      const h = setup(REL);
      await expect(get(h, REL)).resolves.toEqual({ status: 'restored' });
      expect(listTree(h.root)).toEqual(['d', REL]);
      expect(fs.statSync(path.join(h.root, REL)).nlink).toBe(1);
    });

    test('a temp file that cannot be removed at once is removed after', async () => {
      let failed = 0;
      const h = setup(REL, {
        fs: fsWith({
          unlink: async (p) => {
            if (String(p).includes('.cbtmp-') && failed++ === 0) throw fsError('EBUSY');
            return fs.promises.unlink(p);
          },
        }),
      });
      await expect(get(h, REL)).resolves.toEqual({ status: 'restored' });
      expect(read(h.root, REL)).toBe('server');
      expect(listTree(h.root)).toEqual(['d', REL]);
    });

    test.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR'])(
      'a disk without hard links (%s) still gets the file', async (code) => {
        const h = setup(REL, { fs: fsWith({ link: noLinks(code) }) });
        await expect(get(h, REL)).resolves.toEqual({ status: 'restored' });
        expect(read(h.root, REL)).toBe('server');
        expect(listTree(h.root)).toEqual(['d', REL]);
        expect(h.readIndex().entries[REL].sha256).toBe(sha256('server'));
      });

    test.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR'])(
      'without hard links (%s), a file that appears during the link call keeps its bytes', async (code) => {
        const h = setup(REL, {
          fs: fsWith({
            link: async (_from, to) => {
              fs.writeFileSync(to, 'late file');
              throw fsError(code);
            },
          }),
        });
        await expect(get(h, REL)).rejects.toMatchObject(engineError('local_changed'));
        expectOnlyLateFile(h);
      });

    test.each([
      ['EACCES', 'file_in_use'], ['EIO', 'download_failed'], ['EMLINK', 'download_failed'],
      ['ENOSPC', 'download_failed'],
    ])('a link that fails with %s is %s, with no rename, file or temp file', async (code, expected) => {
      const rename = jest.fn((...args) => fs.promises.rename(...args));
      const h = setup(REL, { fs: fsWith({ link: noLinks(code), rename }) });
      await expect(get(h, REL)).rejects.toMatchObject(engineError(expected));
      expect(listTree(h.root)).toEqual(['d']);
      expect(rename.mock.calls.filter(([, to]) => to.endsWith('a.txt'))).toEqual([]);
    });
  });

  describe('parent folders on a case-blind disk', () => {
    test.each([
      ['the top folder', 'photos', 'Photos/new.jpg'],
      ['a deeper folder', 'a/photos', 'a/Photos/new.jpg'],
      ['a folder above a new one', 'photos', 'Photos/2026/new.jpg'],
    ])('another case in %s is "name_clash" and writes nothing', async (_label, onDisk, onServer) => {
      const h = setup(onServer, { fs: caseBlindFs() });
      fs.mkdirSync(path.join(h.root, onDisk), { recursive: true });
      const tree = listTree(h.root);
      await expect(get(h, onServer)).resolves.toEqual({ status: 'name_clash' });
      expect(listTree(h.root)).toEqual(tree);
      expectNoWrite(h);
    });

    test('exact parent folders take the file', async () => {
      const h = setup('Photos/2026/new.jpg', { fs: caseBlindFs() });
      fs.mkdirSync(path.join(h.root, 'Photos'));
      await expect(get(h, 'Photos/2026/new.jpg')).resolves.toEqual({ status: 'restored' });
      expect(listTree(h.root)).toEqual(['Photos', 'Photos/2026', 'Photos/2026/new.jpg']);
    });

    test('on a disk that sees case, a folder of another case is a different folder', async () => {
      const h = setup('Photos/new.jpg');
      write(h.root, 'photos/mine', 'keep');
      // This test needs a case-sensitive temp directory.
      if (fs.existsSync(path.join(h.root, 'PHOTOS'))) return;
      await expect(get(h, 'Photos/new.jpg')).resolves.toEqual({ status: 'restored' });
      expect(listTree(h.root)).toEqual(['Photos', 'Photos/new.jpg', 'photos', 'photos/mine']);
    });
  });
});

// ---------------------------------------------------------------------------
// countChanges: the cheap scan behind the folder card
// ---------------------------------------------------------------------------

describe('countChanges', () => {
  const indexText = (h) => (fs.existsSync(h.indexPath()) ? fs.readFileSync(h.indexPath(), 'utf8') : null);

  test('C1: 50 files that are fresh in the index and on the server give 0 and no hash', async () => {
    const files = {};
    for (let i = 0; i < 50; i += 1) files['f' + i + '.txt'] = 'content ' + i;
    const h = harnessWith(files);
    for (const [rel, content] of Object.entries(files)) {
      h.server.addVersion(rel, content);
      setMtime(path.join(h.root, rel), MTIME);
    }
    await h.engine.backupFolder(ID);
    h.hashFile.mockClear();
    h.server.calls.length = 0;

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({
      ok: true, changed: 0, outdated: 0, fresh: 50, conflicts: 0, serverNewer: 0,
    });
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(h.server.of('files').length).toBeGreaterThanOrEqual(1);
    expect(h.server.routes().filter((r) => r !== 'files' && r !== 'dirs' && r !== 'exclusions')).toEqual([]);
  });

  test('C2: an edited file with a different size is outdated, with no hash and the index untouched', async () => {
    const h = harnessWith({ 'a.txt': 'v1', 'b.txt': 'same' });
    setMtime(path.join(h.root, 'a.txt'));
    setMtime(path.join(h.root, 'b.txt'));
    h.server.addVersion('a.txt', 'v1');
    h.server.addVersion('b.txt', 'same');
    await h.engine.backupFolder(ID);
    write(h.root, 'a.txt', 'a much longer second version');
    const before = indexText(h);
    h.hashFile.mockClear();

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({
      ok: true, changed: 1, outdated: 1, fresh: 1, conflicts: 0, serverNewer: 0,
    });
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(indexText(h)).toBe(before);
  });

  test('C2: an index that already holds the edited hash does not hide the change', async () => {
    // The index holds the local hash, but its base is the old server sha: the file is still outdated.
    const h = harnessWith({ 'a.txt': 'bbbb' });
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    h.server.addVersion('a.txt', 'aaaa', { mtime_ms: MTIME });
    seedIndex(h, {
      'a.txt': statEntryFor(h, 'a.txt', sha256('bbbb'), sha256('aaaa')),
    });
    const before = indexText(h);
    h.hashFile.mockClear();

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({
      ok: true, changed: 1, outdated: 1, fresh: 0, conflicts: 0, serverNewer: 0,
    });
    expect(h.hashFile).not.toHaveBeenCalled();
    expect(indexText(h)).toBe(before);
  });

  test('C3: a new file is counted with no hash and no index entry', async () => {
    const h = harnessWith({ 'old.txt': 'o' });
    setMtime(path.join(h.root, 'old.txt'), MTIME);
    // The server row is newer than the local mtime and has the same size, with no index base.
    h.server.addVersion('old.txt', 'o', { mtime_ms: MTIME + 9000 });
    const before = indexText(h);
    write(h.root, 'sub/new.txt', 'brand new');
    h.hashFile.mockClear();

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({ ok: true, changed: 1, outdated: 0, fresh: 1 });
    // The new file has no server row and is not hashed; old.txt hashes once to compare content.
    expect(h.hashedPaths()).toEqual(['old.txt']);
    expect(indexText(h)).toBe(before);
  });

  test('C4: no base and equal-size server content hashes once and counts done with no index write', async () => {
    const h = harnessWith({ 'note.txt': 'same' });
    setMtime(path.join(h.root, 'note.txt'), MTIME);
    h.server.addVersion('note.txt', 'same', { mtime_ms: MTIME + 9000 });
    const before = indexText(h);

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({
      ok: true, changed: 0, outdated: 0, fresh: 1, conflicts: 0, serverNewer: 0,
    });
    expect(h.hashedPaths()).toEqual(['note.txt']);
    expect(indexText(h)).toBe(before);
  });

  test('C4: no base, equal size and server newer mtime with different content is server_newer, with no index write', async () => {
    const h = harnessWith({ 'note.txt': 'bbbb' });
    setMtime(path.join(h.root, 'note.txt'), MTIME);
    h.server.addVersion('note.txt', 'aaaa', { mtime_ms: MTIME + 9000 });
    const before = indexText(h);

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({
      ok: true, changed: 0, outdated: 0, fresh: 0, conflicts: 0, serverNewer: 1,
    });
    expect(h.hashedPaths()).toEqual(['note.txt']);
    expect(indexText(h)).toBe(before);
  });

  test('C4: an unknown file whose content matches the server hashes once and counts 0', async () => {
    const h = harnessWith({ 'a.txt': 'same bytes' });
    setMtime(path.join(h.root, 'a.txt'), MTIME + 9000);
    h.server.addVersion('a.txt', 'same bytes');
    // The base and server differ and the stat is stale, so the cheap scan must hash the file.
    seedIndex(h, {
      'a.txt': { size: 10, mtimeMs: MTIME, ino: '1', sha256: sha256('old'), serverSha256: sha256('base') },
    });
    const before = indexText(h);

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({
      ok: true, changed: 0, outdated: 0, fresh: 1, conflicts: 0, serverNewer: 0,
    });
    expect(h.hashedPaths()).toEqual(['a.txt']);
    // The cheap scan never writes the index, so the same file is hashed again on the next scan.
    expect(indexText(h)).toBe(before);
    h.hashFile.mockClear();
    await expect(h.engine.countChanges(ID)).resolves.toMatchObject({ ok: true, changed: 0, fresh: 1 });
    expect(h.hashedPaths()).toEqual(['a.txt']);
  });

  test('C4: same size but different content is a conflict after one hash', async () => {
    const h = harnessWith({ 'a.txt': 'bbbb' });
    h.server.addVersion('a.txt', 'aaaa');
    seedIndex(h, {
      'a.txt': { size: 4, mtimeMs: MTIME, ino: '1', sha256: sha256('old'), serverSha256: sha256('base') },
    });
    const before = indexText(h);

    const result = await h.engine.countChanges(ID);

    expect(result).toMatchObject({
      ok: true, changed: 0, outdated: 0, fresh: 0, conflicts: 1, serverNewer: 0,
    });
    expect(h.hashedPaths()).toEqual(['a.txt']);
    expect(indexText(h)).toBe(before);
  });

  test('C5: a skipped path is not counted and not hashed', async () => {
    const h = harnessWith({ 'skip.txt': 'local', 'keep.txt': 'k' });
    h.config.folders[ID] = { localPath: h.root, skipped: ['skip.txt'] };
    setMtime(path.join(h.root, 'keep.txt'), MTIME);
    h.server.addVersion('keep.txt', 'k');

    const result = await h.engine.countChanges(ID);

    expect(result.ok).toBe(true);
    expect(result.changed).toBe(0);
    expect(h.hashedPaths()).not.toContain('skip.txt');
  });

  test('C5: a new directory is not a changed file', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    h.server.addVersion('a.txt', 'a');
    fs.mkdirSync(path.join(h.root, 'emptydir'));

    await expect(h.engine.countChanges(ID)).resolves.toMatchObject({ ok: true, changed: 0 });
  });

  test('C6: an unavailable root gives ok:false after the rules fetch', async () => {
    const h = makeHarness();
    fs.rmdirSync(h.root);
    const result = await h.engine.countChanges(ID);
    expect(result.ok).toBe(false);
    expect(h.server.routes()).toEqual(['exclusions']);
  });

  test('C6: an incomplete scan gives ok:false', async () => {
    const h = harnessWith({ 'a.txt': 'aaaa', 'b.txt': 'b' });
    h.server.addVersion('a.txt', 'server-a');
    seedIndex(h, {
      'a.txt': { size: 4, mtimeMs: MTIME, ino: '1', sha256: sha256('old'), serverSha256: sha256('base') },
    });
    h.hashFile.mockImplementation(async () => { throw fsError('EIO'); });
    const result = await h.engine.countChanges(ID);
    expect(result).toMatchObject({ ok: false, changed: 0, conflicts: 0, serverNewer: 0 });
  });

  test('C6: a server error gives ok:false with its code', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    h.server.on('files', throwTransport('network'));
    await expect(h.engine.countChanges(ID)).resolves.toMatchObject({ ok: false, code: 'server_unavailable' });
  });

  test('C6: a 401 gives ok:false with signed_out', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    h.server.on('files', unauthorized);
    await expect(h.engine.countChanges(ID)).resolves.toMatchObject({ ok: false, code: 'signed_out' });
  });

  test('C6: an unlinked folder gives ok:false with not_linked', async () => {
    const h = makeHarness();
    h.config.folders = {};
    await expect(h.engine.countChanges(ID)).resolves.toMatchObject({ ok: false, code: 'not_linked' });
    expect(h.server.calls).toEqual([]);
  });

  test('C7: countChanges queues behind a running backup of the same folder', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    const gate = deferred();
    h.server.on('upload', async (call, next) => { await gate.promise; return next(); });
    const run = h.engine.backupFolder(ID);
    await waitFor(() => h.server.of('upload').length > 0);
    let settled = false;
    const counted = h.engine.countChanges(ID).then((r) => { settled = true; return r; });
    await delay(30);
    expect(settled).toBe(false);
    gate.resolve();
    await run;
    await expect(counted).resolves.toMatchObject({ ok: true, changed: 0 });
  });

  test('C8: localStatus hashes a new file and saves its index entry with no base', async () => {
    const h = harnessWith({ 'new.txt': 'n' });
    const result = await h.engine.localStatus(ID);
    expect(result.statuses['new.txt']).toBe('new');
    expect(h.hashedPaths()).toEqual(['new.txt']);
    expect(h.readIndex().entries['new.txt']).toMatchObject({
      sha256: sha256('n'), serverSha256: null,
    });
  });

  test('C8: localStatus hashes an edited file when the server moved and keeps the old base', async () => {
    const h = harnessWith({ 'a.txt': 'v1' });
    setMtime(path.join(h.root, 'a.txt'));
    h.server.addVersion('a.txt', 'v1');
    await h.engine.backupFolder(ID);
    write(h.root, 'a.txt', 'a much longer second version');
    h.server.addVersion('a.txt', 'server changed', { mtime_ms: MTIME + 9000 });
    h.hashFile.mockClear();
    const result = await h.engine.localStatus(ID);
    expect(result.statuses['a.txt']).toBe('conflict');
    expect(h.hashedPaths()).toEqual(['a.txt']);
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: sha256('a much longer second version'), serverSha256: sha256('v1'),
    });
  });
});

// ---------------------------------------------------------------------------
// The hash cap of the cheap scan, and engine.isBusy
// ---------------------------------------------------------------------------

describe('countChanges hash cap', () => {
  // Each file has a stale base and a changed stat, so the cheap scan hashes it to compare content.
  function manyStale(n) {
    const files = {};
    for (let i = 0; i < n; i += 1) files['f' + String(i).padStart(4, '0') + '.txt'] = 'same ' + String(i).padStart(4, '0');
    const h = harnessWith(files);
    const entries = {};
    for (const [rel, content] of Object.entries(files)) {
      h.server.addVersion(rel, content);
      setMtime(path.join(h.root, rel), MTIME + 9000);
      const stat = fs.lstatSync(path.join(h.root, rel), { bigint: true });
      entries[rel] = {
        size: content.length,
        mtimeMs: MTIME,
        ino: stat.ino.toString(),
        sha256: sha256('old-' + rel),
        serverSha256: sha256('base-' + rel),
      };
    }
    seedIndex(h, entries);
    return h;
  }

  test('H1: exactly 200 files that need a hash are all counted', async () => {
    const h = manyStale(200);
    const before = fs.readFileSync(h.indexPath(), 'utf8');
    const result = await h.engine.countChanges(ID);
    expect(result).toMatchObject({ ok: true, changed: 0, fresh: 200 });
    expect(h.hashedPaths()).toHaveLength(200);
    expect(fs.readFileSync(h.indexPath(), 'utf8')).toBe(before);
  });

  test('H1: 201 files that need a hash give ok:false, never a clean count', async () => {
    const h = manyStale(201);
    const result = await h.engine.countChanges(ID);
    expect(result.ok).toBe(false);
    expect(result.changed).toBe(0);
    expect(h.hashedPaths().length).toBeLessThanOrEqual(200);
  });

  test('H1: a capped scan writes no hashes to the index, so the next scan is capped too', async () => {
    const h = manyStale(201);
    const before = fs.readFileSync(h.indexPath(), 'utf8');
    await expect(h.engine.countChanges(ID)).resolves.toMatchObject({ ok: false });
    expect(fs.readFileSync(h.indexPath(), 'utf8')).toBe(before);
    h.hashFile.mockClear();
    const second = await h.engine.countChanges(ID);
    expect(second).toMatchObject({ ok: false, changed: 0, conflicts: 0, serverNewer: 0 });
    expect(h.hashedPaths().length).toBeLessThanOrEqual(200);
  });

  test('H1: files that need no hash do not count towards the cap', async () => {
    const files = {};
    for (let i = 0; i < 300; i += 1) files['n' + String(i).padStart(4, '0') + '.txt'] = 'x';
    const h = harnessWith(files);
    // 300 new files: no server row, so no hash is needed for any of them.
    const result = await h.engine.countChanges(ID);
    expect(result).toMatchObject({ ok: true, changed: 300 });
    expect(h.hashFile).not.toHaveBeenCalled();
  });

  test('H1: localStatus has no cap', async () => {
    const h = manyStale(201);
    const result = await h.engine.localStatus(ID);
    expect(result.complete).toBe(true);
    expect(h.hashedPaths()).toHaveLength(201);
  });
});

describe('isBusy', () => {
  test('B1: an idle folder is not busy', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    expect(h.engine.isBusy(ID)).toBe(false);
  });

  test.each([[null], [undefined], ['x'], [0], [-1], [1.5], [{}], [[]], [NaN]])(
    'B1: %p is not busy and does not throw', (value) => {
      const h = harnessWith({ 'a.txt': 'a' });
      expect(h.engine.isBusy(value)).toBe(false);
    });

  test('B2: a running backup makes the folder busy until it ends', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    const gate = deferred();
    h.server.on('upload', async (call, next) => { await gate.promise; return next(); });
    const run = h.engine.backupFolder(ID);
    await waitFor(() => h.server.of('upload').length > 0);
    expect(h.engine.isBusy(ID)).toBe(true);
    expect(h.engine.isBusy(String(ID))).toBe(true);
    expect(h.engine.isBusy(ID + 1)).toBe(false);
    gate.resolve();
    await run;
    await waitFor(() => !h.engine.isBusy(ID));
    expect(h.engine.isBusy(ID)).toBe(false);
  });

  test('B2: a single-file backup makes the folder busy', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    const gate = deferred();
    h.server.on('upload', async (call, next) => { await gate.promise; return next(); });
    const run = h.engine.backupFile(ID, 'a.txt');
    await waitFor(() => h.server.of('upload').length > 0);
    expect(h.engine.isBusy(ID)).toBe(true);
    gate.resolve();
    await run;
    await waitFor(() => !h.engine.isBusy(ID));
    expect(h.engine.isBusy(ID)).toBe(false);
  });

  // The post-action scan starts in the continuation of the awaited call. If the folder still reads
  // busy there, that scan is skipped and the card stays out of date until the next timer.
  test.each([
    ['backupFolder', (h) => h.engine.backupFolder(ID)],
    ['backupFile', (h) => h.engine.backupFile(ID, 'a.txt')],
    ['localStatus', (h) => h.engine.localStatus(ID)],
    ['countChanges', (h) => h.engine.countChanges(ID)],
  ])('B3: the folder is not busy when the awaited %s call returns', async (_name, call) => {
    const h = harnessWith({ 'a.txt': 'a' });
    await call(h);
    expect(h.engine.isBusy(ID)).toBe(false);
  });

  test('B2: a failed run does not leave the folder busy', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    h.server.on('upload', throwTransport('network'));
    await h.engine.backupFolder(ID).catch(() => {});
    await waitFor(() => !h.engine.isBusy(ID));
    expect(h.engine.isBusy(ID)).toBe(false);
  });
});

describe('a cancelled download', () => {
  const linkOf = (h) => ({ serverUrl: SERVER_URL, root: h.root });
  const hasTemp = (h) => listTree(h.root).some((n) => n.includes('.cbtmp-'));
  const started = (h) => waitFor(() => h.server.of('content').some((c) => c.started === true));
  /** Settles, or reports that it hangs, so a missing abort path fails fast. */
  const settles = async (promise, ms = 1500) => {
    let limit;
    const out = await Promise.race([
      promise.then((value) => ({ value }), (error) => ({ error })),
      new Promise((resolve) => { limit = setTimeout(() => resolve({ hung: true }), ms); }),
    ]);
    clearTimeout(limit);
    expect(out.hung).toBeUndefined();
    return out;
  };
  const restoreWith = (h, signal, versionId) => h.engine.restore({ folderId: ID, path: 'a.txt', versionId, signal });

  describe('restore', () => {
    test('an abort in the middle of the body gives cancelled, removes the temp file and keeps the local file', async () => {
      const h = restoreHarness('two');
      seedPendingRestore(h);
      const indexBefore = fs.readFileSync(h.indexPath(), 'utf8');
      h.server.on('content', (call) => stallUntilAbort(call));
      const controller = new AbortController();
      const pending = restoreWith(h, controller.signal, h.v1.id);
      await started(h);
      expect(hasTemp(h)).toBe(true);
      controller.abort();
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(listTree(h.root)).toEqual(['a.txt']);
      expect(read(h.root, 'a.txt')).toBe('two');
      expect(h.server.of('upload')).toHaveLength(0);
      expect(fs.readFileSync(h.indexPath(), 'utf8')).toBe(indexBefore);
      expect(h.readIndex().pendingRestore['a.txt']).toEqual({ versionId: h.v1.id, sha256: h.v1.sha256 });
    });

    test('an abort for a file that is not on this PC leaves no file, no temp file and no index entry', async () => {
      const h = restoreHarness();
      h.server.on('content', (call) => stallUntilAbort(call));
      const controller = new AbortController();
      const pending = restoreWith(h, controller.signal, h.v1.id);
      await started(h);
      controller.abort();
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(listTree(h.root)).toEqual([]);
      if (fs.existsSync(h.indexPath())) {
        expect(h.readIndex().entries['a.txt']).toBeUndefined();
        expect(h.readIndex().pendingRestore['a.txt']).toBeUndefined();
      }
      expect(h.server.of('upload')).toHaveLength(0);
    });

    test('the cancelled code is not download_failed', async () => {
      const h = restoreHarness('two');
      h.server.on('content', (call) => stallUntilAbort(call));
      const controller = new AbortController();
      const pending = restoreWith(h, controller.signal, h.v1.id);
      await started(h);
      controller.abort();
      const { error } = await settles(pending);
      expect(error.name).toBe('EngineError');
      expect(error.code).toBe('cancelled');
    });

    test('a signal that is already aborted gives cancelled and sends no request', async () => {
      const h = restoreHarness('two');
      const controller = new AbortController();
      controller.abort();
      const { error } = await settles(restoreWith(h, controller.signal, h.v1.id));
      expect(error).toMatchObject(engineError('cancelled'));
      expect(h.server.calls).toHaveLength(0);
      expect(listTree(h.root)).toEqual(['a.txt']);
      expect(read(h.root, 'a.txt')).toBe('two');
    });

    test('a job that waits behind another job never starts its request when it is aborted', async () => {
      const h = restoreHarness('two');
      const gate = deferred();
      h.server.on('content', async (call, next) => {
        await gate.promise;
        return next();
      });
      const first = restoreWith(h, undefined, h.v1.id);
      first.catch(() => {});
      await waitFor(() => h.server.of('content').length === 1);
      const controller = new AbortController();
      const queued = restoreWith(h, controller.signal, h.v2.id);
      controller.abort();
      gate.resolve();
      await first;
      const { error } = await settles(queued);
      expect(error).toMatchObject(engineError('cancelled'));
      // One details request and one content request: only the first job asked.
      expect(h.server.of('details')).toHaveLength(1);
      expect(h.server.of('content')).toHaveLength(1);
      expect(read(h.root, 'a.txt')).toBe('one');
      expect(listTree(h.root)).toEqual(['a.txt']);
    });

    test('an abort during the wait after a busy answer ends the call at once', async () => {
      const h = restoreHarness('two');
      // The wait is long and never ends by itself.
      h.sleep.mockImplementation(() => new Promise(() => {}));
      h.server.on('content', () => busy(60000));
      const controller = new AbortController();
      const pending = restoreWith(h, controller.signal, h.v1.id);
      await waitFor(() => h.sleep.mock.calls.length === 1);
      expect(h.sleep.mock.calls[0]).toEqual([60000]);
      controller.abort();
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(h.server.of('content')).toHaveLength(1);
      expect(listTree(h.root)).toEqual(['a.txt']);
      expect(read(h.root, 'a.txt')).toBe('two');
    });

    test('an abort right after the download returns gives cancelled, with no temp file, no change and no upload', async () => {
      const h = restoreHarness('two');
      const controller = new AbortController();
      h.server.on('content', async (call, next) => {
        const result = await next();
        controller.abort();
        return result;
      });
      const { error } = await settles(restoreWith(h, controller.signal, h.v1.id));
      expect(error).toMatchObject(engineError('cancelled'));
      expect(listTree(h.root)).toEqual(['a.txt']);
      expect(read(h.root, 'a.txt')).toBe('two');
      expect(h.server.of('upload')).toHaveLength(0);
    });

    test('an abort after the rename is too late: the restore reports restored', async () => {
      const h = restoreHarness('two');
      const controller = new AbortController();
      h.server.on('upload', async (call, next) => {
        controller.abort();
        return next();
      });
      await expect(restoreWith(h, controller.signal, h.v1.id))
        .resolves.toEqual({ status: 'restored', preserved: false, uploaded: true });
      expect(read(h.root, 'a.txt')).toBe('one');
      expect(listTree(h.root)).toEqual(['a.txt']);
    });

    test('a restore with a signal that is never aborted works as before', async () => {
      const h = restoreHarness('two');
      const controller = new AbortController();
      await expect(restoreWith(h, controller.signal, h.v1.id)).resolves.toMatchObject({ status: 'restored' });
      expect(read(h.root, 'a.txt')).toBe('one');
      expect(h.server.of('content')[0].options.signal).toBe(controller.signal);
      expect(h.server.of('content')[0].options.maxBytes).toBe(3);
    });
  });

  describe('_call', () => {
    test('an aborted signal throws cancelled and does not send', async () => {
      const h = makeHarness();
      const controller = new AbortController();
      controller.abort();
      const send = jest.fn(async () => reply(200, {}));
      await expect(h.engine._call(send, controller.signal)).rejects.toMatchObject(engineError('cancelled'));
      expect(send).not.toHaveBeenCalled();
    });

    test('the sleep between two attempts ends at once on an abort', async () => {
      const h = makeHarness();
      h.sleep.mockImplementation(() => new Promise(() => {}));
      const controller = new AbortController();
      const send = jest.fn(async () => busy(60000));
      const pending = h.engine._call(send, controller.signal);
      await waitFor(() => h.sleep.mock.calls.length === 1);
      controller.abort();
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(send).toHaveBeenCalledTimes(1);
    });

    test('an abort while send() settles is not lost, even when the answer is a success', async () => {
      const h = makeHarness();
      const controller = new AbortController();
      const answer = deferred();
      const send = jest.fn(() => answer.promise);
      const pending = h.engine._call(send, controller.signal);
      await waitFor(() => send.mock.calls.length === 1);
      controller.abort();
      answer.resolve(reply(200, {}));
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(send).toHaveBeenCalledTimes(1);
    });

    test('an abort while send() settles with a busy answer does not wait or send again', async () => {
      const h = makeHarness();
      const controller = new AbortController();
      const answer = deferred();
      const send = jest.fn(() => answer.promise);
      const pending = h.engine._call(send, controller.signal);
      await waitFor(() => send.mock.calls.length === 1);
      controller.abort();
      answer.resolve(busy(60000));
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(h.sleep).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
    });

    describe('with the real sleep', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      test('an abort during the wait clears the timer, so no 60 s timer stays', async () => {
        const h = makeHarness();
        const engine = h.newEngine({ sleep: undefined });
        const controller = new AbortController();
        const send = jest.fn(async () => busy(60000));
        const pending = engine._call(send, controller.signal);
        const caught = pending.catch((e) => e);
        await jest.advanceTimersByTimeAsync(10);
        expect(jest.getTimerCount()).toBe(1);
        controller.abort();
        await expect(caught).resolves.toMatchObject(engineError('cancelled'));
        expect(jest.getTimerCount()).toBe(0);
        expect(send).toHaveBeenCalledTimes(1);
      });

      test('without an abort the real sleep waits for the retry-after and sends again', async () => {
        const h = makeHarness();
        const engine = h.newEngine({ sleep: undefined });
        const controller = new AbortController();
        const send = jest.fn(async () => (send.mock.calls.length < 2 ? busy(5000) : reply(200, {})));
        const pending = engine._call(send, controller.signal);
        await jest.advanceTimersByTimeAsync(4999);
        expect(send).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({ status: 200 });
        expect(jest.getTimerCount()).toBe(0);
      });
    });

    test('without a signal the retries work as before', async () => {
      const h = makeHarness();
      const send = jest.fn(async () => (send.mock.calls.length < 3 ? busy(100) : reply(200, {})));
      await expect(h.engine._call(send)).resolves.toMatchObject({ status: 200 });
      expect(h.sleep.mock.calls).toEqual([[100], [100]]);
    });
  });

  describe('downloadMissing', () => {
    const REL = 'd/a.txt';
    const setup = (options) => {
      const h = makeHarness(options);
      h.server.addVersion(REL, 'server');
      return h;
    };

    test('an abort in the middle of the body gives cancelled and leaves nothing', async () => {
      const h = setup();
      h.server.on('content', (call) => stallUntilAbort(call));
      const controller = new AbortController();
      const pending = h.engine.downloadMissing(ID, REL, linkOf(h), { signal: controller.signal });
      await started(h);
      controller.abort();
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(listTree(h.root).filter((n) => n !== 'd')).toEqual([]);
      expect(h.server.of('upload')).toHaveLength(0);
      if (fs.existsSync(h.indexPath())) expect(h.readIndex().entries[REL]).toBeUndefined();
    });

    test('a file that the user made during the download keeps its bytes when the download is aborted', async () => {
      const h = setup();
      h.server.on('content', async (call) => {
        write(h.root, REL, 'typed by the user');
        return stallUntilAbort(call);
      });
      const controller = new AbortController();
      const pending = h.engine.downloadMissing(ID, REL, linkOf(h), { signal: controller.signal });
      await started(h);
      controller.abort();
      const { error } = await settles(pending);
      expect(error).toMatchObject(engineError('cancelled'));
      expect(read(h.root, REL)).toBe('typed by the user');
      expect(listTree(h.root)).toEqual(['d', REL]);
    });

    test('an abort after the body is complete never reaches the link step, so no file is published', async () => {
      const link = jest.fn((...args) => fs.promises.link(...args));
      const rename = jest.fn((...args) => fs.promises.rename(...args));
      const h = setup({ fs: fsWith({ link, rename }) });
      const controller = new AbortController();
      h.server.on('content', async (call, next) => {
        const result = await next();
        controller.abort();
        return result;
      });
      const { error } = await settles(h.engine.downloadMissing(ID, REL, linkOf(h), { signal: controller.signal }));
      expect(error).toMatchObject(engineError('cancelled'));
      expect(link).not.toHaveBeenCalled();
      expect(rename.mock.calls.filter(([, to]) => String(to).endsWith('a.txt'))).toEqual([]);
      expect(listTree(h.root).filter((n) => n !== 'd')).toEqual([]);
    });

    test('a signal that is already aborted sends nothing and writes nothing', async () => {
      const h = setup();
      const controller = new AbortController();
      controller.abort();
      const { error } = await settles(h.engine.downloadMissing(ID, REL, linkOf(h), { signal: controller.signal }));
      expect(error).toMatchObject(engineError('cancelled'));
      expect(h.server.calls).toHaveLength(0);
      expect(listTree(h.root)).toEqual([]);
    });

    test('a call without options still works', async () => {
      const h = setup();
      await expect(h.engine.downloadMissing(ID, REL, linkOf(h))).resolves.toEqual({ status: 'restored' });
      expect(read(h.root, REL)).toBe('server');
    });

    test('the signal reaches the transport', async () => {
      const h = setup();
      const controller = new AbortController();
      await h.engine.downloadMissing(ID, REL, linkOf(h), { signal: controller.signal });
      expect(h.server.of('content')[0].options.signal).toBe(controller.signal);
    });
  });
});

// ---------------------------------------------------------------------------
// downloadServerNewer: bulk replace of server_newer files without uploads
// ---------------------------------------------------------------------------

describe('downloadServerNewer', () => {
  const TARGET_MTIME = 1500000000000;
  const linkOf = (h) => ({ serverUrl: SERVER_URL, root: h.root });
  const get = (h, rel = 'a.txt', link = linkOf(h), options) =>
    attempt(() => h.engine.downloadServerNewer(ID, rel, link, options));
  const hasTemp = (h) => listTree(h.root).some((n) => n.includes('.cbtmp-'));
  const expectNoWrite = (h) => {
    expect(h.server.of('content')).toHaveLength(0);
    expect(h.server.of('upload')).toHaveLength(0);
  };
  const settles = async (promise, ms = 1500) => {
    let limit;
    const out = await Promise.race([
      promise.then((value) => ({ value }), (error) => ({ error })),
      new Promise((resolve) => { limit = setTimeout(() => resolve({ hung: true }), ms); }),
    ]);
    clearTimeout(limit);
    expect(out.hung).toBeUndefined();
    return out;
  };

  /**
   * a.txt has the given server versions in order. The local file and index entry
   * carry `local` as content and `base` (or null/absent) as the server base.
   */
  function seededHarness({
    local = 'base', base = 'base', versions = ['base', 'server-new'],
    mtime = TARGET_MTIME, pending = false, omitBase = false,
  } = {}) {
    const h = makeHarness();
    write(h.root, 'a.txt', local);
    const added = versions.map((content, i) => h.server.addVersion('a.txt', content, {
      mtime_ms: i === versions.length - 1 ? mtime : 1000,
    }));
    const entry = statEntryFor(h, 'a.txt', sha256(local), base === null ? null : sha256(base));
    if (omitBase) delete entry.serverSha256;
    seedIndex(
      h,
      { 'a.txt': entry },
      pending ? { 'a.txt': { versionId: added[0].id, sha256: added[0].sha256 } } : {},
    );
    return { h, added, current: added[added.length - 1] };
  }

  test('replaces with the current server bytes, preserves mode and mtime, updates the index and clears pending restore', async () => {
    const { h, current } = seededHarness({ pending: true });
    const file = path.join(h.root, 'a.txt');
    fs.chmodSync(file, 0o640);

    await expect(get(h)).resolves.toEqual({ status: 'restored' });

    expect(read(h.root, 'a.txt')).toBe('server-new');
    expect(listTree(h.root)).toEqual(['a.txt']);
    expect(hasTemp(h)).toBe(false);
    const st = fs.statSync(file);
    expect(st.mtimeMs).toBe(TARGET_MTIME);
    expect(st.mode & 0o777).toBe(0o640);
    expect(h.server.of('upload')).toHaveLength(0);
    const contents = h.server.of('content');
    expect(contents).toHaveLength(1);
    expect(contents[0].query.get('version_id')).toBe(String(current.id));
    expect(h.server.files.get('a.txt').map((v) => v.sha256))
      .toEqual([sha256('base'), sha256('server-new')]);
    const saved = h.readIndex();
    expect(saved.entries['a.txt']).toMatchObject({
      sha256: sha256('server-new'),
      serverSha256: sha256('server-new'),
      mtimeMs: TARGET_MTIME,
    });
    expect(saved.pendingRestore['a.txt']).toBeUndefined();
  });

  test('a file that already matches the current server version is already, with no download or upload', async () => {
    const { h } = seededHarness({ local: 'server-new', base: 'base', pending: true });
    const file = path.join(h.root, 'a.txt');
    setMtime(file, MTIME);

    await expect(get(h)).resolves.toEqual({ status: 'already' });

    expect(read(h.root, 'a.txt')).toBe('server-new');
    expect(fs.statSync(file).mtimeMs).toBe(MTIME);
    expect(listTree(h.root)).toEqual(['a.txt']);
    expect(h.server.of('content')).toHaveLength(0);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.files.get('a.txt')).toHaveLength(2);
    const saved = h.readIndex();
    expect(saved.entries['a.txt']).toMatchObject({
      sha256: sha256('server-new'), serverSha256: sha256('server-new'),
    });
    expect(saved.pendingRestore['a.txt']).toBeUndefined();
  });

  test('takes the server current version when the server advanced again after the list', async () => {
    const { h } = seededHarness();
    const listed = await h.engine.localStatus(ID);
    expect(listed.replaceable).toEqual([
      { path: 'a.txt', size: 10, sha256: sha256('server-new') },
    ]);
    const newest = h.server.addVersion('a.txt', 'server-newest', { mtime_ms: 1600000000000 });

    await expect(get(h)).resolves.toEqual({ status: 'restored' });

    expect(read(h.root, 'a.txt')).toBe('server-newest');
    expect(h.server.of('content')[0].query.get('version_id')).toBe(String(newest.id));
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.files.get('a.txt')).toHaveLength(3);
    expect(h.readIndex().entries['a.txt']).toMatchObject({
      sha256: newest.sha256, serverSha256: newest.sha256,
    });
  });

  test('a local edit before the replace whose content is not in live history is local_changed and uploads nothing', async () => {
    const { h } = seededHarness();
    const before = h.readIndex();
    write(h.root, 'a.txt', 'edited locally');
    setMtime(path.join(h.root, 'a.txt'), MTIME);
    const st = fs.statSync(path.join(h.root, 'a.txt'));
    const mtime = st.mtimeMs;

    await expect(get(h)).rejects.toMatchObject(engineError('local_changed'));

    expect(read(h.root, 'a.txt')).toBe('edited locally');
    expect(fs.statSync(path.join(h.root, 'a.txt')).mtimeMs).toBe(mtime);
    expect(listTree(h.root)).toEqual(['a.txt']);
    expectNoWrite(h);
    expect(h.server.files.get('a.txt')).toHaveLength(2);
    expect(h.readIndex().entries).toEqual(before.entries);
    expect(h.readIndex().pendingRestore['a.txt']).toBeUndefined();
  });

  test('a base-matching candidate edited to content that is in history but differs from the base is local_changed', async () => {
    const h = makeHarness();
    write(h.root, 'a.txt', 'base');
    h.server.addVersion('a.txt', 'base', { mtime_ms: 1000 });
    h.server.addVersion('a.txt', 'edited', { mtime_ms: 2000 });
    h.server.addVersion('a.txt', 'server-new', { mtime_ms: 3000 });
    seedIndex(h, {
      'a.txt': statEntryFor(h, 'a.txt', sha256('base'), sha256('base')),
    });
    const before = h.readIndex();
    write(h.root, 'a.txt', 'edited');
    setMtime(path.join(h.root, 'a.txt'), MTIME);

    await expect(get(h)).rejects.toMatchObject(engineError('local_changed'));

    expect(read(h.root, 'a.txt')).toBe('edited');
    expect(listTree(h.root)).toEqual(['a.txt']);
    expectNoWrite(h);
    expect(h.server.files.get('a.txt')).toHaveLength(3);
    expect(h.readIndex().entries).toEqual(before.entries);
  });

  test('a local edit during the download is local_changed, keeping the changed bytes and no temp file', async () => {
    const { h } = seededHarness();
    const before = h.readIndex();
    h.server.on('content', (call, next) => {
      write(h.root, 'a.txt', 'typed during');
      return next();
    });

    await expect(get(h)).rejects.toMatchObject(engineError('local_changed'));

    expect(read(h.root, 'a.txt')).toBe('typed during');
    expect(listTree(h.root)).toEqual(['a.txt']);
    expect(hasTemp(h)).toBe(false);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.files.get('a.txt')).toHaveLength(2);
    expect(h.readIndex().entries).toEqual(before.entries);
  });

  test('a local file deleted during the download is local_changed, stays absent and leaves no temp file', async () => {
    const { h } = seededHarness();
    const before = h.readIndex();
    h.server.on('content', (call, next) => {
      fs.rmSync(path.join(h.root, 'a.txt'));
      return next();
    });

    await expect(get(h)).rejects.toMatchObject(engineError('local_changed'));

    expect(fs.existsSync(path.join(h.root, 'a.txt'))).toBe(false);
    expect(listTree(h.root)).toEqual([]);
    expect(hasTemp(h)).toBe(false);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.files.get('a.txt')).toHaveLength(2);
    expect(h.readIndex().entries).toEqual(before.entries);
  });

  test('a legacy entry with serverSha256 null is replaced when the local content is in live history', async () => {
    const { h, current } = seededHarness({
      local: 'legacy', base: null, versions: ['legacy', 'legacy-new'], pending: true,
    });

    await expect(get(h)).resolves.toEqual({ status: 'restored' });

    expect(read(h.root, 'a.txt')).toBe('legacy-new');
    expect(listTree(h.root)).toEqual(['a.txt']);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.of('content')[0].query.get('version_id')).toBe(String(current.id));
    const saved = h.readIndex();
    expect(saved.entries['a.txt']).toMatchObject({
      sha256: current.sha256, serverSha256: current.sha256,
    });
    expect(saved.pendingRestore['a.txt']).toBeUndefined();
  });

  test.each([false, true])('a legacy entry (absent serverSha256 property: %s) is replaced when listed', async (omitBase) => {
    const { h, current } = seededHarness({
      local: 'legacy', base: null, versions: ['legacy', 'legacy-new'], omitBase,
    });
    await expect(get(h)).resolves.toEqual({ status: 'restored' });
    expect(read(h.root, 'a.txt')).toBe('legacy-new');
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.readIndex().entries['a.txt'].serverSha256).toBe(current.sha256);
  });

  test('a legacy entry whose local edit is not in live history is local_changed and uploads nothing', async () => {
    const { h } = seededHarness({ local: 'legacy', base: null, versions: ['legacy', 'legacy-new'] });
    const before = h.readIndex();
    write(h.root, 'a.txt', 'edited locally');
    setMtime(path.join(h.root, 'a.txt'), MTIME);

    await expect(get(h)).rejects.toMatchObject(engineError('local_changed'));

    expect(read(h.root, 'a.txt')).toBe('edited locally');
    expect(listTree(h.root)).toEqual(['a.txt']);
    expectNoWrite(h);
    expect(h.server.files.get('a.txt')).toHaveLength(2);
    expect(h.readIndex().entries).toEqual(before.entries);
  });

  test('a missing local file is local_changed and writes nothing', async () => {
    const { h } = seededHarness();
    fs.rmSync(path.join(h.root, 'a.txt'));

    await expect(get(h)).rejects.toMatchObject(engineError('local_changed'));

    expect(fs.existsSync(path.join(h.root, 'a.txt'))).toBe(false);
    expect(listTree(h.root)).toEqual([]);
    expectNoWrite(h);
  });

  test('a directory at the target path is local_changed and keeps its content', async () => {
    const { h } = seededHarness();
    fs.rmSync(path.join(h.root, 'a.txt'));
    fs.mkdirSync(path.join(h.root, 'a.txt'));
    write(h.root, 'a.txt/inner.txt', 'inside');

    await expect(get(h)).rejects.toMatchObject(engineError('local_changed'));

    expect(read(h.root, 'a.txt/inner.txt')).toBe('inside');
    expect(listTree(h.root)).toEqual(['a.txt', 'a.txt/inner.txt']);
    expectNoWrite(h);
  });

  test.each([
    ['server address', { serverUrl: 'https://other.example' }],
    ['root', { root: 'OUTSIDE' }],
  ])('an expected link with another %s is not_linked and writes nothing', async (_label, change) => {
    const { h } = seededHarness();
    const link = { ...linkOf(h), ...change };
    if (link.root === 'OUTSIDE') link.root = h.outside;

    await expect(get(h, 'a.txt', link)).rejects.toMatchObject(engineError('not_linked'));

    expect(h.server.calls).toEqual([]);
    expect(read(h.root, 'a.txt')).toBe('base');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('an excluded path is excluded and writes nothing', async () => {
    const { h } = seededHarness();
    h.server.setExclusions(ID, ['*.txt']);

    await expect(get(h)).rejects.toMatchObject(engineError('excluded'));

    expect(read(h.root, 'a.txt')).toBe('base');
    expect(listTree(h.root)).toEqual(['a.txt']);
    expectNoWrite(h);
  });

  testLinks('a symlink target is refused and the link stays', async () => {
    const { h } = seededHarness();
    const target = path.join(h.root, 'a.txt');
    fs.rmSync(target);
    write(h.outside, 'o', 'outside');
    fs.symlinkSync(path.join(h.outside, 'o'), target);

    await expect(get(h)).rejects.toMatchObject(engineError('symlink_target'));

    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(read(h.outside, 'o')).toBe('outside');
    expectNoWrite(h);
  });

  test('a signal that is already aborted gives cancelled and sends no request', async () => {
    const { h } = seededHarness();
    const controller = new AbortController();
    controller.abort();

    await expect(get(h, 'a.txt', linkOf(h), { signal: controller.signal }))
      .rejects.toMatchObject(engineError('cancelled'));

    expect(h.server.calls).toEqual([]);
    expect(read(h.root, 'a.txt')).toBe('base');
    expect(listTree(h.root)).toEqual(['a.txt']);
  });

  test('an abort in the middle of the body gives cancelled, removes the temp file and keeps the local file', async () => {
    const { h } = seededHarness();
    h.server.on('content', (call) => stallUntilAbort(call));
    const controller = new AbortController();
    const pending = h.engine.downloadServerNewer(ID, 'a.txt', linkOf(h), { signal: controller.signal });
    await waitFor(() => h.server.of('content').some((c) => c.started === true));
    expect(hasTemp(h)).toBe(true);
    controller.abort();
    const { error } = await settles(pending);
    expect(error).toMatchObject(engineError('cancelled'));
    expect(read(h.root, 'a.txt')).toBe('base');
    expect(listTree(h.root)).toEqual(['a.txt']);
    expect(hasTemp(h)).toBe(false);
    expect(h.server.of('upload')).toHaveLength(0);
    expect(h.server.files.get('a.txt')).toHaveLength(2);
  });

  test.each(['0', 'x', -1, 1.5, null, '7/..'])('the folder id %j is invalid_argument', async (id) => {
    const { h } = seededHarness();
    await expect(attempt(() => h.engine.downloadServerNewer(id, 'a.txt', linkOf(h))))
      .rejects.toMatchObject(engineError('invalid_argument'));
    expect(h.server.calls).toEqual([]);
  });
});

describe('transferKinds', () => {
  const NONE = { backup: false, download: false };
  const BACKUP = { backup: true, download: false };
  const DOWNLOAD = { backup: false, download: true };
  const link = (h) => ({ serverUrl: SERVER_URL, root: h.root });

  // Each operation waits on the request named `route` until the gate opens.
  const UPLOADS = [
    ['backupFolder', () => harnessWith({ 'a.txt': 'a' }), 'upload', (h) => h.engine.backupFolder(ID), BACKUP],
    ['backupFile', () => harnessWith({ 'a.txt': 'a' }), 'upload', (h) => h.engine.backupFile(ID, 'a.txt'), BACKUP],
    ['moveToCloudOnly', () => harnessWith({ 'a.txt': 'a' }), 'upload',
      (h) => h.engine.moveToCloudOnly(ID, 'a.txt'), BACKUP],
  ];
  const DOWNLOADS = [
    ['restore', () => restoreHarness('two'), 'content',
      (h) => h.engine.restore({ folderId: ID, path: 'a.txt', versionId: h.v1.id }), DOWNLOAD],
    ['downloadMissing', () => {
      const h = makeHarness();
      h.server.addVersion('a.txt', 'one');
      return h;
    }, 'content', (h) => h.engine.downloadMissing(ID, 'a.txt', link(h)), DOWNLOAD],
    ['downloadServerNewer', () => {
      const h = harnessWith({ 'a.txt': 'one' });
      h.server.addVersion('a.txt', 'one');
      h.server.addVersion('a.txt', 'two');
      seedIndex(h, { 'a.txt': statEntryFor(h, 'a.txt', sha256('one'), sha256('one')) });
      return h;
    }, 'content', (h) => h.engine.downloadServerNewer(ID, 'a.txt', link(h)), DOWNLOAD],
  ];

  test('an idle engine has none', () => {
    expect(makeHarness().engine.transferKinds()).toStrictEqual(NONE);
  });

  test.each([...UPLOADS, ...DOWNLOADS])('%s counts while it runs, and not after', async (_name, build, route, call, kinds) => {
    const h = build();
    const gate = deferred();
    h.server.on(route, async (request, next) => { await gate.promise; return next(); });
    const run = call(h);
    await waitFor(() => h.server.of(route).length > 0);
    expect(h.engine.transferKinds()).toStrictEqual(kinds);
    gate.resolve();
    await run;
    expect(h.engine.transferKinds()).toStrictEqual(NONE);
  });

  test.each([...UPLOADS, ...DOWNLOADS])('a %s that fails does not stay counted', async (_name, build, route, call, kinds) => {
    const h = build();
    const gate = deferred();
    h.server.on(route, async () => { await gate.promise; throw new TransportError('network'); });
    const run = call(h);
    run.catch(() => {});
    await waitFor(() => h.server.of(route).length > 0);
    expect(h.engine.transferKinds()).toStrictEqual(kinds);
    gate.resolve();
    await run.catch(() => {});
    expect(h.engine.transferKinds()).toStrictEqual(NONE);
  });

  test('a second backupFolder that joins the run counts once', async () => {
    const h = harnessWith({ 'a.txt': 'a' });
    const gate = deferred();
    h.server.on('upload', async (request, next) => { await gate.promise; return next(); });
    const first = h.engine.backupFolder(ID);
    const second = h.engine.backupFolder(ID);
    expect(second).toBe(first);
    gate.resolve();
    await first;
    expect(h.engine.transferKinds()).toStrictEqual(NONE);
  });

  test('an upload and a download at once are both counted', async () => {
    const h = restoreHarness('two');
    const gate = deferred();
    h.server.on('content', async (request, next) => { await gate.promise; return next(); });
    const restore = h.engine.restore({ folderId: ID, path: 'a.txt', versionId: h.v1.id });
    const backup = h.engine.backupFolder(ID);
    await waitFor(() => h.server.of('content').length > 0);
    expect(h.engine.transferKinds()).toStrictEqual({ backup: true, download: true });
    gate.resolve();
    await Promise.all([restore, backup]);
    expect(h.engine.transferKinds()).toStrictEqual(NONE);
  });

  test.each([
    ['localStatus', (h) => h.engine.localStatus(ID)],
    ['countChanges', (h) => h.engine.countChanges(ID)],
    ['previewExclusions', (h) => h.engine.previewExclusions(ID)],
  ])('%s is a scan and is not counted', async (_name, call) => {
    const h = harnessWith({ 'a.txt': 'a' });
    const gate = deferred();
    h.scanFolder.mockImplementation(async (...args) => {
      await gate.promise;
      return scanner.scanFolder(...args);
    });
    const run = call(h);
    await waitFor(() => h.scanFolder.mock.calls.length > 0);
    expect(h.engine.transferKinds()).toStrictEqual(NONE);
    gate.resolve();
    await run;
  });
});
