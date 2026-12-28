/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { createDownloader } = require('../src/main/download-all');
const { CHANNELS, createHandlers } = require('../src/main/ipc');
const { EngineError, TransportError } = require('../src/main/errors');
const { makeHarness, SERVER_URL } = require('./helpers/engine-harness');
const { stallUntilAbort, reply } = require('./helpers/fake-server');
const { compileExclusions } = require('../src/main/exclusions');
const {
  makeTmp, cleanupTmp, write, read, listTree, sha256, deferred, delay, waitFor, fsWith, fsError, onWindows,
} = require('./helpers/tmp');

afterEach(cleanupTmp);

const ID = 7;
const MiB = 1024 * 1024;
const MARGIN = 200 * MiB;
const PROGRESS = 'download-progress';

const item = (filePath, size = 10) => ({
  path: filePath, missing_since: null,
  current: { id: 1, version: 1, sha256: 'a'.repeat(64), size, mtime_ms: 1 },
});
const items = (...paths) => paths.map((p) => item(p));
const replaceableItem = (filePath, size = 10) => ({
  path: filePath, size, sha256: 'b'.repeat(64),
});
const copy = (value) => JSON.parse(JSON.stringify(value));
const restored = async () => ({ status: 'restored' });
const engineError = (code, extra) => new EngineError(code, extra);

/** A downloader over a fake engine. `cloud` is what localStatus reports as cloud-only. */
function setup(cloud = items('a', 'b', 'c'), { statfs, rootOk = true, replaceable = [] } = {}) {
  const root = makeTmp();
  const config = { serverUrl: SERVER_URL, folders: { [ID]: { localPath: root } } };
  const exclusions = compileExclusions([]);
  const engine = {
    getExclusions: jest.fn(async () => exclusions),
    localStatus: jest.fn(async () => ({
      rootOk, complete: true, statuses: {}, cloudOnly: cloud, replaceable, skippedPaths: [],
    })),
    downloadMissing: jest.fn(restored),
    downloadServerNewer: jest.fn(restored),
  };
  const events = [];
  const send = jest.fn((channel, payload) => events.push([channel, copy(payload)]));
  const space = statfs || jest.fn(async () => ({ bavail: 1e9, bsize: 4096 }));
  const downloader = createDownloader({
    engine, getConfig: () => config, send, fs: fsWith({ statfs: space }),
  });
  const paths = () => engine.downloadMissing.mock.calls.map((c) => c[1]);
  const newerPaths = () => engine.downloadServerNewer.mock.calls.map((c) => c[1]);
  return { root, config, engine, send, events, statfs: space, downloader, paths, newerPaths, exclusions };
}

const finished = (downloader) => waitFor(() => {
  const s = downloader.state();
  return s !== null && s.state !== 'running';
});

/** Starts a job and waits for its end. Returns a copy of the final state. */
async function run(t, prefix = '') {
  await expect(t.downloader.start(ID, prefix)).resolves.toMatchObject({ started: true });
  await finished(t.downloader);
  return copy(t.downloader.state());
}

/** Each downloadMissing call waits until the test settles it. */
function held(t) {
  const calls = [];
  t.engine.downloadMissing.mockImplementation(() => {
    const d = deferred();
    calls.push(d);
    return d.promise;
  });
  calls.ok = (i, status = 'restored') => calls[i].resolve({ status });
  return calls;
}

describe('what is downloaded', () => {
  test('with an empty prefix, every cloud-only file, in order, with the link of the start', async () => {
    const t = setup(items('a', 'd/b', 'd/e/c'));
    await run(t);
    const link = { serverUrl: SERVER_URL, root: t.root };
    const { exclusions } = t;
    expect(t.engine.getExclusions).toHaveBeenCalledTimes(1);
    expect(t.engine.localStatus.mock.calls).toEqual([[ID, { exclusions }]]);
    const signal = expect.any(AbortSignal);
    expect(t.engine.downloadMissing.mock.calls).toEqual([
      [ID, 'a', link, { signal, exclusions }],
      [ID, 'd/b', link, { signal, exclusions }],
      [ID, 'd/e/c', link, { signal, exclusions }],
    ]);
    // One signal for the whole job: the same one reaches every file.
    const signals = t.engine.downloadMissing.mock.calls.map((c) => c[3].signal);
    expect(new Set(signals).size).toBe(1);
  });

  test('a prefix takes only the files below that folder', async () => {
    const cloud = items('2026-03-1', '2026-03-1/a', '2026-03-1/d/b', '2026-03-15/c', '2026-03-1.txt', 'x/2026-03-1/d');
    const t = setup(cloud);
    const state = await run(t, '2026-03-1');
    expect(t.paths()).toEqual(['2026-03-1/a', '2026-03-1/d/b']);
    expect(state).toMatchObject({ prefix: '2026-03-1', total: 2, done: 2, bytesTotal: 20 });
  });

  test('a prefix of two levels', async () => {
    const t = setup(items('d/e/a', 'd/ee/b', 'd/f'));
    await run(t, 'd/e');
    expect(t.paths()).toEqual(['d/e/a']);
  });

  test.each([
    '..', '../x', 'a/..', 'a/../b', '/a', 'a/', 'a//b', 'a\\b', '.', 'a\0', null, undefined, 7, {}, ['a'],
  ])('the prefix %j is refused and nothing is downloaded', async (prefix) => {
    const t = setup(items('a/x'));
    const error = await (async () => t.downloader.start(ID, prefix))().catch((e) => e);
    expect(error.name).toBe('AppError');
    expect(['invalid_argument', 'unsupported_path']).toContain(error.code);
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    expect(t.statfs).not.toHaveBeenCalled();
    // The refused call does not block the next one.
    await run(t);
    expect(t.paths()).toEqual(['a/x']);
  });

  test.each([
    ['no cloud-only file', [], ''],
    ['no file below the prefix', items('d', 'e/a'), 'd'],
  ])('with %s, the result is "nothing" and no job exists', async (_label, cloud, prefix) => {
    const t = setup(cloud);
    await expect(t.downloader.start(ID, prefix)).resolves.toEqual({ started: false, reason: 'nothing' });
    expect(t.downloader.state()).toBeNull();
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    // The reservation is released.
    await expect(t.downloader.start(ID, prefix)).resolves.toEqual({ started: false, reason: 'nothing' });
  });

  test('an unavailable root is refused', async () => {
    const t = setup(items('a'), { rootOk: false });
    await expect(t.downloader.start(ID, '')).rejects.toMatchObject({ name: 'AppError', code: 'root_unavailable' });
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    await expect(t.downloader.start(ID, '')).rejects.toMatchObject({ code: 'root_unavailable' });
  });

  test('a failed status read rejects and releases the reservation', async () => {
    const t = setup(items('a'));
    t.engine.localStatus.mockRejectedValueOnce(engineError('signed_out'));
    await expect(t.downloader.start(ID, '')).rejects.toMatchObject({ code: 'signed_out' });
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    await run(t);
    expect(t.paths()).toEqual(['a']);
  });
});

describe('the list of the files of a view', () => {
  const sized = () => [item('z', 3), item('d/b', 5), item('d/e/a', 0), item('dx/a', 7)];

  test('with an empty prefix, every cloud-only file in the given order, and nothing else happens', async () => {
    const t = setup(sized());
    await expect(t.downloader.list(ID, '')).resolves.toStrictEqual({
      files: [
        { path: 'z', size: 3 }, { path: 'd/b', size: 5 }, { path: 'd/e/a', size: 0 }, { path: 'dx/a', size: 7 },
      ],
    });
    const { exclusions } = t;
    expect(t.engine.getExclusions).toHaveBeenCalledTimes(1);
    expect(t.engine.localStatus.mock.calls).toEqual([[ID, { exclusions }]]);
    await delay(10);
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.statfs).not.toHaveBeenCalled();
    expect(t.downloader.state()).toBeNull();
    expect(listTree(t.root)).toEqual([]);
  });

  test.each([
    ['d', [{ path: 'd/b', size: 5 }, { path: 'd/e/a', size: 0 }]],
    ['d/e', [{ path: 'd/e/a', size: 0 }]],
  ])('the prefix %s takes only the files below that folder', async (prefix, files) => {
    const t = setup(sized());
    await expect(t.downloader.list(ID, prefix)).resolves.toStrictEqual({ files });
  });

  test('the folder id may be a string of digits, as for a start', async () => {
    const t = setup(items('a'));
    await expect(t.downloader.list(String(ID), '')).resolves.toStrictEqual({ files: [{ path: 'a', size: 10 }] });
    expect(t.engine.localStatus.mock.calls[0][0]).toBe(ID);
  });

  test.each(['', 'd', 'd/e'])('for the prefix "%s" the listed paths are the downloaded paths', async (prefix) => {
    const t = setup(sized());
    const { files } = await t.downloader.list(ID, prefix);
    await run(t, prefix);
    expect(files.length).toBeGreaterThan(0);
    expect(files.map((f) => f.path)).toEqual(t.paths());
  });

  test('the list is read again each time', async () => {
    const t = setup(items('a'));
    await expect(t.downloader.list(ID, '')).resolves.toStrictEqual({ files: [{ path: 'a', size: 10 }] });
    t.engine.localStatus.mockResolvedValue({ rootOk: true, cloudOnly: items('a', 'b') });
    await expect(t.downloader.list(ID, '')).resolves.toStrictEqual({
      files: [{ path: 'a', size: 10 }, { path: 'b', size: 10 }],
    });
  });

  test.each([
    ['no cloud-only file', [], ''],
    ['no file below the prefix', items('d', 'dx/a'), 'd'],
  ])('with %s, the list is empty', async (_label, cloud, prefix) => {
    const t = setup(cloud);
    await expect(t.downloader.list(ID, prefix)).resolves.toStrictEqual({ files: [] });
  });

  test('an unavailable root is refused', async () => {
    const t = setup(items('a'), { rootOk: false });
    await expect(t.downloader.list(ID, '')).rejects.toMatchObject({ name: 'AppError', code: 'root_unavailable' });
  });

  test('a failed status read rejects with that error', async () => {
    const t = setup(items('a'));
    t.engine.localStatus.mockRejectedValueOnce(engineError('signed_out'));
    await expect(t.downloader.list(ID, '')).rejects.toMatchObject({ code: 'signed_out' });
  });

  test.each([-1, 1.5, NaN, '10', null, undefined, 2 ** 53])('a size of %j refuses the list', async (size) => {
    const t = setup([item('a'), { ...item('b'), current: { ...item('b').current, size } }]);
    await expect(t.downloader.list(ID, '')).rejects.toMatchObject({ name: 'AppError', code: 'server_unavailable' });
  });

  test.each(['../x', 'a/..', '/a', 'a/', null, undefined, 7])('the prefix %j is refused before any read', async (prefix) => {
    const t = setup(items('a/x'));
    await expect(t.downloader.list(ID, prefix)).rejects.toMatchObject({ name: 'AppError', code: 'invalid_argument' });
    expect(t.engine.getExclusions).not.toHaveBeenCalled();
    expect(t.engine.localStatus).not.toHaveBeenCalled();
  });

  test.each([0, -7, 1.5, '7x', '', null, undefined])('the folder id %j is refused before any read', async (id) => {
    const t = setup(items('a'));
    await expect(t.downloader.list(id, '')).rejects.toMatchObject({ name: 'AppError', code: 'invalid_argument' });
    expect(t.engine.getExclusions).not.toHaveBeenCalled();
    expect(t.engine.localStatus).not.toHaveBeenCalled();
  });

  test('a list while a job runs resolves and does not change the job', async () => {
    const t = setup(items('a', 'b'));
    const calls = held(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    const before = copy(t.downloader.state());
    const sent = t.send.mock.calls.length;
    await expect(t.downloader.list(ID, '')).resolves.toStrictEqual({
      files: [{ path: 'a', size: 10 }, { path: 'b', size: 10 }],
    });
    expect(t.downloader.state()).toEqual(before);
    expect(t.send.mock.calls.length).toBe(sent);
    expect(t.engine.downloadMissing.mock.calls[0][3].signal.aborted).toBe(false);
    // The job still holds its place, and runs to its end.
    await expect(t.downloader.start(ID, '')).rejects.toMatchObject({ code: 'download_running' });
    calls.ok(0);
    await waitFor(() => calls.length === 2);
    calls.ok(1);
    await finished(t.downloader);
    expect(t.downloader.state()).toMatchObject({ state: 'done', done: 2 });
  });

  test('a list that still reads does not block a start', async () => {
    const t = setup(items('a'));
    const status = deferred();
    t.engine.localStatus.mockReturnValueOnce(status.promise);
    const listed = t.downloader.list(ID, '');
    listed.catch(() => {});
    await run(t);
    status.resolve({ rootOk: true, cloudOnly: items('a') });
    await expect(listed).resolves.toStrictEqual({ files: [{ path: 'a', size: 10 }] });
  });

  test('with the real engine, an excluded file is not listed and no content is fetched', async () => {
    const h = makeHarness();
    h.server.addVersion('keep.txt', 'keep');
    h.server.addVersion('skip.log', 'skip');
    h.server.setExclusions(ID, ['*.log']);
    const downloader = createDownloader({ engine: h.engine, getConfig: () => h.config, send: () => {} });
    await expect(downloader.list(ID, '')).resolves.toStrictEqual({ files: [{ path: 'keep.txt', size: 4 }] });
    expect(h.server.of('content')).toHaveLength(0);
    expect(listTree(h.root)).toEqual([]);
  });
});

describe('free space', () => {
  const cloud = [item('d/a', 3 * MiB), item('d/b', 2 * MiB), item('other', 500 * MiB)];
  const free = (bytes) => jest.fn(async () => ({ bavail: bytes / 4096, bsize: 4096 }));

  test('too little space gives need and free, and downloads nothing', async () => {
    const need = 5 * MiB + MARGIN;
    const t = setup(cloud, { statfs: free(need - 4096) });
    await expect(t.downloader.start(ID, 'd'))
      .resolves.toEqual({ started: false, reason: 'not_enough_space', need, free: need - 4096 });
    expect(t.statfs.mock.calls[0][0]).toBe(t.root);
    await delay(10);
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    expect(t.downloader.state()).toBeNull();
    expect(listTree(t.root)).toEqual([]);
    // The reservation is released.
    await expect(t.downloader.start(ID, 'd')).resolves.toMatchObject({ reason: 'not_enough_space' });
  });

  test('exactly the needed space is enough, and files outside the prefix do not count', async () => {
    const t = setup(cloud, { statfs: free(5 * MiB + MARGIN) });
    await run(t, 'd');
    expect(t.paths()).toEqual(['d/a', 'd/b']);
  });

  test('a statfs that fails does not stop the download', async () => {
    const t = setup(items('a'), { statfs: jest.fn(async () => { throw fsError('ENOSYS'); }) });
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 1 });
    expect(t.statfs).toHaveBeenCalled();
  });
});

describe('state and progress', () => {
  test('before any job the state is null', () => {
    expect(setup().downloader.state()).toBeNull();
  });

  test('start answers while the first file is still running', async () => {
    const t = setup([item('d/a', 1), item('d/b', 2)]);
    const calls = held(t);
    const result = await t.downloader.start(ID, 'd');
    const initial = {
      folderId: ID, prefix: 'd', state: 'running', reason: null, total: 2, done: 0, failed: 0,
      bytesTotal: 3, bytesDone: 0, failures: [],
    };
    expect(copy(result)).toEqual({ started: true, state: initial });
    await waitFor(() => calls.length === 1);
    expect(t.downloader.state()).toEqual(initial);
    calls.ok(0);
    await waitFor(() => calls.length === 2);
    expect(t.downloader.state()).toMatchObject({ state: 'running', done: 1, bytesDone: 1 });
    calls.ok(1);
    await finished(t.downloader);
    expect(t.downloader.state()).toEqual({ ...initial, state: 'done', done: 2, bytesDone: 3 });
  });

  test('one file at a time', async () => {
    const t = setup();
    const calls = held(t);
    await t.downloader.start(ID, '');
    for (let i = 0; i < 3; i++) {
      await waitFor(() => calls.length === i + 1);
      await delay(10);
      expect(calls).toHaveLength(i + 1);
      calls.ok(i);
    }
    await finished(t.downloader);
  });

  test('the state is sent on download-progress after each file, and at the end', async () => {
    const t = setup();
    const final = await run(t);
    await delay(5);
    expect([...new Set(t.events.map(([channel]) => channel))]).toEqual([PROGRESS]);
    const counts = t.events.map(([, s]) => s.done);
    expect(counts).toEqual(expect.arrayContaining([1, 2, 3]));
    expect([...counts].sort()).toEqual(counts);
    for (const [, s] of t.events.slice(0, -1)) expect(['running', 'done']).toContain(s.state);
    expect(t.events[t.events.length - 1][1]).toEqual(final);
    expect(final).toMatchObject({ state: 'done', reason: null, done: 3, failed: 0 });
  });

  test('a file that already exists counts as done', async () => {
    const t = setup();
    t.engine.downloadMissing.mockResolvedValueOnce({ status: 'exists' });
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 3, failed: 0, failures: [] });
  });

  test('a second job counts from zero', async () => {
    const t = setup();
    t.engine.downloadMissing.mockRejectedValueOnce(engineError('download_failed'));
    await run(t);
    await expect(run(t)).resolves.toMatchObject({ done: 3, failed: 0, failures: [], bytesDone: 30 });
  });
});

describe('one job at a time', () => {
  const running = { name: 'AppError', code: 'download_running' };

  test('a second start is refused while the first one still reads the list', async () => {
    const t = setup();
    const status = deferred();
    t.engine.localStatus.mockReturnValueOnce(status.promise);
    const first = t.downloader.start(ID, '');
    await expect((async () => t.downloader.start(ID, ''))()).rejects.toMatchObject(running);
    await expect((async () => t.downloader.start(8, ''))()).rejects.toMatchObject(running);
    expect(t.engine.localStatus).toHaveBeenCalledTimes(1);
    status.resolve({ rootOk: true, cloudOnly: items('a') });
    await expect(first).resolves.toMatchObject({ started: true });
    await finished(t.downloader);
    expect(t.paths()).toEqual(['a']);
  });

  test('a second start is refused while files run, and allowed after the end', async () => {
    const t = setup(items('a'));
    const calls = held(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    await expect((async () => t.downloader.start(ID, ''))()).rejects.toMatchObject(running);
    // The refused call leaves the running job as it is.
    expect(t.downloader.state()).toMatchObject({ state: 'running', total: 1 });
    calls.ok(0);
    await finished(t.downloader);
    await expect(t.downloader.start(ID, '')).resolves.toMatchObject({ started: true });
    await waitFor(() => calls.length === 2);
    calls.ok(1);
  });
});

describe('cancel', () => {
  test('the current file finishes and counts; no later file starts', async () => {
    const t = setup();
    const calls = held(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    t.downloader.cancel();
    t.downloader.cancel();
    // The job still runs until the file ends, so a new one is refused.
    await expect((async () => t.downloader.start(ID, ''))())
      .rejects.toMatchObject({ code: 'download_running' });
    calls.ok(0);
    await finished(t.downloader);
    await delay(10);
    expect(calls).toHaveLength(1);
    expect(t.downloader.state()).toMatchObject({ state: 'cancelled', total: 3, done: 1, failed: 0 });
    expect(t.events[t.events.length - 1][1]).toMatchObject({ state: 'cancelled', done: 1 });
  });

  test('a cancel while the list is read downloads no file', async () => {
    const t = setup();
    const status = deferred();
    t.engine.localStatus.mockReturnValueOnce(status.promise);
    const first = t.downloader.start(ID, '').catch(() => {});
    t.downloader.cancel();
    status.resolve({ rootOk: true, cloudOnly: items('a', 'b') });
    await first;
    await delay(20);
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    const state = t.downloader.state();
    if (state !== null) expect(state.state).toBe('cancelled');
  });

  test('a cancel with no job does nothing, also to the next job', async () => {
    const t = setup();
    t.downloader.cancel();
    expect(t.downloader.state()).toBeNull();
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 3 });
    t.downloader.cancel();
    expect(t.downloader.state().state).toBe('done');
  });

  test('a job after a cancelled one runs to the end', async () => {
    const t = setup();
    const calls = held(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    t.downloader.cancel();
    calls.ok(0);
    await finished(t.downloader);
    t.engine.downloadMissing.mockImplementation(restored);
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 3 });
  });
});

describe('cancel stops the running file at once', () => {
  /** Each call stays open until its signal aborts; then it rejects as the engine does. */
  function abortable(t, { resolveFirst = false } = {}) {
    const calls = [];
    t.engine.downloadMissing.mockImplementation((folderId, relPath, link, options) => {
      const call = { relPath, options };
      calls.push(call);
      if (resolveFirst && calls.length === 1) return Promise.resolve({ status: 'restored' });
      return new Promise((resolve, reject) => {
        const { signal } = options || {};
        if (!signal) return;
        const stop = () => reject(engineError('cancelled'));
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      });
    });
    return calls;
  }

  test('every file gets the job signal as the fourth argument', async () => {
    const t = setup();
    const calls = abortable(t, { resolveFirst: true });
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 2);
    const [first, second] = t.engine.downloadMissing.mock.calls.map((c) => c[3]);
    expect(first.signal).toBeInstanceOf(AbortSignal);
    expect(second.signal).toBe(first.signal);
    expect(first.signal.aborted).toBe(false);
    t.downloader.cancel();
    expect(first.signal.aborted).toBe(true);
    await finished(t.downloader);
  });

  test('a cancel in the middle of a file ends the job at once as cancelled, counting only finished files', async () => {
    const t = setup(items('a', 'b', 'c'));
    const calls = abortable(t, { resolveFirst: true });
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 2);
    t.downloader.cancel();
    // No file is released by the test: the abort alone ends the job.
    await finished(t.downloader);
    await delay(10);
    expect(calls).toHaveLength(2);
    expect(t.downloader.state()).toMatchObject({
      state: 'cancelled', reason: null, total: 3, done: 1, failed: 0, bytesDone: 10, failures: [],
    });
    expect(t.events[t.events.length - 1][1]).toMatchObject({ state: 'cancelled', done: 1, failed: 0 });
  });

  test('a cancel in the first file counts nothing as done or failed', async () => {
    const t = setup();
    const calls = abortable(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    t.downloader.cancel();
    await finished(t.downloader);
    expect(t.downloader.state()).toMatchObject({ state: 'cancelled', done: 0, failed: 0, bytesDone: 0, failures: [] });
  });

  test('the slot is free as soon as the cancelled file has stopped', async () => {
    const t = setup();
    const calls = abortable(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    t.downloader.cancel();
    await finished(t.downloader);
    t.engine.downloadMissing.mockImplementation(restored);
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 3, failed: 0 });
    // The new job has its own signal, and the old abort does not reach it.
    const signals = t.engine.downloadMissing.mock.calls.map((c) => c[3].signal);
    expect(signals[0]).not.toBe(signals[1]);
    expect(signals[1].aborted).toBe(false);
  });

  test('a cancelled error is the end of the job, even when no cancel was asked for', async () => {
    const t = setup();
    t.engine.downloadMissing.mockRejectedValueOnce(engineError('cancelled'));
    await t.downloader.start(ID, '');
    await finished(t.downloader);
    expect(t.downloader.state()).toMatchObject({ state: 'cancelled', reason: null, done: 0, failed: 0, failures: [] });
    expect(t.engine.downloadMissing).toHaveBeenCalledTimes(1);
  });

  test('five cancelled errors are not counted as five failures', async () => {
    const t = setup(items('a', 'b', 'c', 'd', 'e', 'f'));
    abortable(t);
    await t.downloader.start(ID, '');
    await waitFor(() => t.engine.downloadMissing.mock.calls.length === 1);
    t.downloader.cancel();
    await finished(t.downloader);
    expect(t.downloader.state()).toMatchObject({ state: 'cancelled', reason: null, failed: 0 });
    expect(t.engine.downloadMissing).toHaveBeenCalledTimes(1);
  });

  test('a sign-out aborts the running file at once', async () => {
    const t = setup();
    const calls = abortable(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    const handlers = createHandlers({
      appState: { signOut: async () => {} },
      scheduler: { start() {}, stop() {} },
      media: { releaseAll: async () => {} },
      downloader: t.downloader,
    });
    await handlers[CHANNELS.signOut]();
    expect(t.engine.downloadMissing.mock.calls[0][3].signal.aborted).toBe(true);
    await delay(10);
    expect(calls).toHaveLength(1);
  });
});

describe('failures', () => {
  const fail = (code) => async () => { throw engineError(code); };
  /** outcomes: 'x' fails, 'c' is a name clash, '.' restores. */
  function script(t, outcomes) {
    let i = 0;
    t.engine.downloadMissing.mockImplementation(async () => {
      const o = outcomes[i++];
      if (o === 'x') throw engineError('download_failed');
      return { status: o === 'c' ? 'name_clash' : 'restored' };
    });
  }
  const names = (n) => items(...Array.from({ length: n }, (_, i) => 'f' + String(i).padStart(2, '0')));

  test('one failure is counted and the job goes on', async () => {
    const t = setup();
    t.engine.downloadMissing.mockImplementationOnce(restored).mockImplementationOnce(fail('local_changed'));
    await expect(run(t)).resolves.toMatchObject({
      state: 'done', reason: null, done: 2, failed: 1, failures: [{ path: 'b', code: 'local_changed' }],
    });
    expect(t.paths()).toEqual(['a', 'b', 'c']);
  });

  test('an error that is not an EngineError is a failure of that file only', async () => {
    const t = setup();
    t.engine.downloadMissing.mockRejectedValueOnce(new TypeError('boom'));
    const state = await run(t);
    expect(state).toMatchObject({ state: 'done', done: 2, failed: 1 });
    expect(state.failures[0].path).toBe('a');
    expect(typeof state.failures[0].code).toBe('string');
  });

  test('five failures in a row stop the job', async () => {
    const t = setup(names(9));
    script(t, '.xxxxx...');
    await expect(run(t)).resolves.toMatchObject({
      state: 'stopped', reason: 'too_many_errors', done: 1, failed: 5,
    });
    expect(t.paths()).toHaveLength(6);
  });

  test('a success resets the count of failures in a row', async () => {
    const t = setup(names(9));
    script(t, 'xxxx.xxxx');
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 1, failed: 8 });
    expect(t.paths()).toHaveLength(9);
  });

  test('only the first 20 failures are kept, and all are counted', async () => {
    const t = setup(names(30));
    script(t, 'xxxx.'.repeat(6));
    const state = await run(t);
    expect(state).toMatchObject({ state: 'done', done: 6, failed: 24 });
    const failed = names(30).map((f) => f.path).filter((_p, i) => i % 5 !== 4);
    expect(state.failures).toEqual(failed.slice(0, 20).map((p) => ({ path: p, code: 'download_failed' })));
  });

  test('a name clash is a failure, not done, and five of them do not stop the job', async () => {
    const t = setup(names(7));
    script(t, 'ccccc..');
    const state = await run(t);
    expect(state).toMatchObject({ state: 'done', done: 2, failed: 5, bytesDone: 20 });
    expect(state.failures).toEqual(['f00', 'f01', 'f02', 'f03', 'f04']
      .map((p) => ({ path: p, code: 'name_clash' })));
  });

  test.each([
    'signed_out', 'folder_in_bin', 'folder_deleted', 'not_linked', 'root_unavailable', 'auth_unavailable',
  ])('%s stops the job at once', async (code) => {
    const t = setup();
    t.engine.downloadMissing.mockImplementationOnce(restored).mockImplementationOnce(fail(code));
    await expect(run(t)).resolves.toMatchObject({ state: 'stopped', reason: code, done: 1, total: 3 });
    expect(t.paths()).toEqual(['a', 'b']);
  });

  test.each(['server_unavailable', 'download_failed', 'file_not_found', 'symlink_target', 'local_changed'])(
    '%s does not stop the job', async (code) => {
      const t = setup();
      t.engine.downloadMissing.mockImplementationOnce(fail(code));
      await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 2, failed: 1 });
    });

  test.each([
    ['ENOSPC in cause.fsCode', { fsCode: 'ENOSPC' }],
    ['EDQUOT in cause.fsCode', { fsCode: 'EDQUOT' }],
    ['ENOSPC in cause.code', { code: 'ENOSPC' }],
    ['EDQUOT in cause.code', { code: 'EDQUOT' }],
  ])('%s ends the job as disk_full at once', async (_label, cause) => {
    const t = setup();
    t.engine.downloadMissing.mockImplementationOnce(restored).mockImplementationOnce(async () => {
      throw engineError('download_failed', { cause: Object.assign(new Error('write'), cause) });
    });
    await expect(run(t)).resolves.toMatchObject({ state: 'disk_full', done: 1, total: 3 });
    expect(t.paths()).toEqual(['a', 'b']);
  });

  test('another write error is not disk_full', async () => {
    const t = setup();
    t.engine.downloadMissing.mockImplementationOnce(async () => {
      throw engineError('download_failed', { cause: new TransportError('local_write', { fsCode: 'EACCES' }) });
    });
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 2, failed: 1 });
  });
});

describe('listing sizes', () => {
  const sized = (size) => [item('a', 10), { ...item('b'), current: { ...item('b').current, size } }];

  test.each([
    ['negative', -1], ['very negative', -(2 ** 52)], ['a fraction', 1.5], ['NaN', NaN],
    ['Infinity', Infinity], ['a string', '10'], ['null', null], ['missing', undefined],
    ['above the safe integers', 2 ** 53],
  ])('a size that is %s refuses the whole job', async (_label, size) => {
    const t = setup(sized(size));
    await expect(t.downloader.start(ID, '')).rejects.toMatchObject({ name: 'AppError', code: 'server_unavailable' });
    await delay(10);
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.downloader.state()).toBeNull();
    // The reservation is released.
    await expect(t.downloader.start(ID, '')).rejects.toMatchObject({ code: 'server_unavailable' });
  });

  test('a size of zero is good', async () => {
    const t = setup(sized(0));
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 2, bytesTotal: 10 });
  });
});

describe('refusals of one path', () => {
  const names = (n) => items(...Array.from({ length: n }, (_, i) => 'f' + String(i).padStart(2, '0')));
  const script = (t, codes) => {
    let i = 0;
    t.engine.downloadMissing.mockImplementation(async () => {
      const code = codes[i++];
      if (code) throw engineError(code);
      return { status: 'restored' };
    });
  };

  test.each([
    'invalid_local_name', 'local_not_file', 'symlink_target', 'outside_root', 'unsupported_path',
    'local_changed', 'file_in_use', 'file_not_found', 'version_not_found',
  ])('seven %s in a row are counted and do not stop the job', async (code) => {
    const t = setup(names(8));
    script(t, Array(7).fill(code));
    await expect(run(t)).resolves.toMatchObject({ state: 'done', reason: null, done: 1, failed: 7 });
    expect(t.paths()).toHaveLength(8);
  });

  test('five excluded in a row are counted and do not stop the job', async () => {
    const t = setup(names(6));
    script(t, [...Array(5).fill('excluded'), null]);
    await expect(run(t)).resolves.toMatchObject({ state: 'done', reason: null, done: 1, failed: 5 });
    expect(t.paths()).toHaveLength(6);
    expect(t.downloader.state().failures).toEqual(
      names(6).slice(0, 5).map((f) => ({ path: f.path, code: 'excluded' })),
    );
  });

  test('they do not add to the other failures in a row', async () => {
    const t = setup(names(9));
    script(t, [...Array(4).fill('download_failed'), ...Array(4).fill('symlink_target')]);
    await expect(run(t)).resolves.toMatchObject({ state: 'done', done: 1, failed: 8 });
  });

  test.each(['download_failed', 'server_unavailable', 'read_failed'])(
    'five %s in a row still stop the job', async (code) => {
      const t = setup(names(9));
      script(t, Array(9).fill(code));
      await expect(run(t)).resolves.toMatchObject({ state: 'stopped', reason: 'too_many_errors', failed: 5 });
    });
});

describe('sign-in and sign-out forget the job', () => {
  function handlersFor(t) {
    return createHandlers({
      appState: {
        signIn: async () => ({}), signOut: async () => {}, setServerUrl: async () => ({ changed: true }),
      },
      scheduler: { start() {}, stop() {} },
      media: { releaseAll: async () => {} },
      downloader: t.downloader,
    });
  }

  test.each([
    ['signIn', []], ['signOut', []], ['setServerUrl', ['https://other.example']],
  ])('after %s the state of a finished job is gone', async (name, args) => {
    const t = setup();
    await run(t);
    const handlers = handlersFor(t);
    await handlers[CHANNELS[name]](...args);
    await expect(handlers[CHANNELS.getDownload]()).resolves.toBeNull();
  });

  test.each(['signIn', 'signOut'])('after %s a running job has no state and sends nothing', async (name) => {
    const t = setup();
    const calls = held(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    const handlers = handlersFor(t);
    await handlers[CHANNELS[name]]();
    await expect(handlers[CHANNELS.getDownload]()).resolves.toBeNull();
    const sentBefore = t.send.mock.calls.length;
    // signIn does not cancel by itself, so settle each file that starts.
    for (let i = 0; i < 3; i++) {
      if (calls[i]) calls.ok(i);
      await delay(10);
    }
    expect(t.send.mock.calls.length).toBe(sentBefore);
    expect(t.downloader.state()).toBeNull();
  });

  test('a sign-out while the list is read leaves no state and no event', async () => {
    const t = setup();
    const status = deferred();
    t.engine.localStatus.mockReturnValueOnce(status.promise);
    const first = t.downloader.start(ID, '').catch(() => {});
    await handlersFor(t)[CHANNELS.signOut]();
    status.resolve({ rootOk: true, cloudOnly: items('a') });
    await first;
    await delay(10);
    expect(t.downloader.state()).toBeNull();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
  });
});

describe('with the real engine', () => {
  /** A downloader on the engine harness. `files` are server-only unless written locally. */
  function real(files, engineDeps) {
    const h = makeHarness(engineDeps);
    for (const [rel, content] of Object.entries(files)) h.server.addVersion(rel, content);
    const downloader = createDownloader({ engine: h.engine, getConfig: () => h.config, send: () => {} });
    return Object.assign(h, { downloader });
  }

  const contentPaths = (h) => h.server.of('content').map((c) => c.query.get('path'));

  test('an excluded cloud-only file is not downloaded, is not in the totals, and the rules are fetched once', async () => {
    const h = real({ 'keep.txt': 'keep', 'skip.log': 'skip' });
    h.server.setExclusions(ID, ['*.log']);

    await expect(run(h)).resolves.toMatchObject({
      state: 'done', total: 1, done: 1, failed: 0, bytesTotal: 4,
    });

    expect(contentPaths(h)).toEqual(['keep.txt']);
    expect(read(h.root, 'keep.txt')).toBe('keep');
    expect(fs.existsSync(path.join(h.root, 'skip.log'))).toBe(false);
    expect(h.server.of('exclusions')).toHaveLength(1);
  });

  test('a 403 excluded on one file is recorded and the others still download', async () => {
    const h = real({ a: 'first', b: 'second', c: 'third' });
    h.server.on('content', (call, next) => (
      call.query.get('path') === 'b' ? reply(403, { error: 'excluded' }) : next()));

    await expect(run(h)).resolves.toMatchObject({
      state: 'done', total: 3, done: 2, failed: 1, failures: [{ path: 'b', code: 'excluded' }],
    });

    expect(contentPaths(h)).toEqual(['a', 'b', 'c']);
    expect(listTree(h.root)).toEqual(['a', 'c']);
  });

  test('writes only the missing files below the prefix, and changes nothing else', async () => {
    const h = real({ 'd/a': 'server a', 'd/e/b': 'server b', 'd/mine': 'server mine', 'other/c': 'c' });
    write(h.root, 'd/mine', 'local mine');
    await expect(run(h, 'd')).resolves.toMatchObject({ state: 'done', total: 2, done: 2, failed: 0 });
    expect(read(h.root, 'd/a')).toBe('server a');
    expect(read(h.root, 'd/e/b')).toBe('server b');
    expect(read(h.root, 'd/mine')).toBe('local mine');
    expect(listTree(h.root)).toEqual(['d', 'd/a', 'd/e', 'd/e/b', 'd/mine']);
    expect(h.server.of('upload')).toHaveLength(0);
    for (const p of ['d/a', 'd/e/b']) expect(h.server.files.get(p)).toHaveLength(1);
  });

  test('a file that the user makes during the job keeps its bytes', async () => {
    const h = real({ a: 'server a', b: 'server b' });
    h.server.on('content', (call, next) => {
      if (call.query.get('path') === 'a') write(h.root, 'b', 'typed by the user');
      return next();
    });
    await expect(run(h)).resolves.toMatchObject({ state: 'done', done: 2, failed: 0 });
    expect(read(h.root, 'b')).toBe('typed by the user');
    expect(contentPaths(h)).toEqual(['a']);
    expect(h.server.of('upload')).toHaveLength(0);
  });

  test('server paths that leave the folder write nothing outside it', async () => {
    const h = real({ '../escape': 'x', 'a/../../escape2': 'x', 'b\\..\\c': 'x', 'ok': 'fine' });
    const abs = path.join(h.outside, 'abs');
    h.server.addVersion(abs, 'x');
    const before = listTree(h.base).filter((p) => p !== 'root' && !p.startsWith('root/'));
    const state = await run(h);
    expect(state).toMatchObject({ state: 'done', done: 1, failed: 4 });
    expect(contentPaths(h)).toEqual(['ok']);
    expect(listTree(h.root)).toEqual(['ok']);
    const after = listTree(h.base).filter((p) => p !== 'root' && !p.startsWith('root/'));
    expect(after.filter((p) => !p.startsWith('index/'))).toEqual(before);
    expect(fs.existsSync(abs)).toBe(false);
  });

  (onWindows ? test.skip : test)('a parent that becomes a link during the job is not followed', async () => {
    const h = real({ a: '1', 'sub/b': '2' });
    h.server.on('content', (call, next) => {
      if (call.query.get('path') === 'a') fs.symlinkSync(h.outside, path.join(h.root, 'sub'));
      return next();
    });
    const state = await run(h);
    expect(state).toMatchObject({ state: 'done', done: 1, failed: 1 });
    expect(state.failures[0].path).toBe('sub/b');
    expect(['symlink_target', 'outside_root']).toContain(state.failures[0].code);
    expect(listTree(h.outside)).toEqual([]);
  });

  test('a full disk during a write stops the job and leaves no partial file', async () => {
    const h = real({ a: 'first', b: 'second', c: 'third' });
    h.server.on('content', (call, next) => {
      if (call.query.get('path') !== 'b') return next();
      fs.writeFileSync(call.destPath, 'sec', { flag: 'wx' });
      throw new TransportError('local_write', { fsCode: 'ENOSPC' });
    });
    await expect(run(h)).resolves.toMatchObject({ state: 'disk_full', done: 1, total: 3 });
    expect(contentPaths(h)).toEqual(['a', 'b']);
    expect(listTree(h.root)).toEqual(['a']);
    expect(read(h.root, 'a')).toBe('first');
  });

  const throws = (code) => async () => { throw fsError(code); };
  test.each([
    ['mkdir', 'ENOSPC', { mkdir: throws('ENOSPC') }],
    ['link', 'EDQUOT', { link: throws('EDQUOT') }],
    ['link', 'ENOSPC', { link: throws('ENOSPC') }],
    ['rename without hard links', 'EDQUOT', { link: throws('EPERM'), rename: throws('EDQUOT') }],
  ])('a %s that fails with %s stops the job as disk_full', async (_call, _code, overrides) => {
    const h = real({ 'd/a': '1', 'd/b': '2' }, { fs: fsWith(overrides) });
    await expect(run(h)).resolves.toMatchObject({ state: 'disk_full', done: 0 });
    expect(listTree(h.root).filter((p) => p !== 'd')).toEqual([]);
  });

  test('a cancel at once cuts file a: done is 0, no file and no temp file, and a new job gets both', async () => {
    const h = real({ a: 'first', b: 'second' });
    const gate = deferred();
    h.server.on('content', async (call, next) => {
      if (call.query.get('path') === 'a') await gate.promise;
      return next();
    });
    await h.downloader.start(ID, '');
    await waitFor(() => h.server.of('content').length === 1);
    h.downloader.cancel();
    gate.resolve();
    await finished(h.downloader);
    expect(h.downloader.state()).toMatchObject({ state: 'cancelled', done: 0, failed: 0, total: 2 });
    expect(listTree(h.root)).toEqual([]);
    await expect(run(h)).resolves.toMatchObject({ state: 'done', total: 2, done: 2 });
    expect(listTree(h.root)).toEqual(['a', 'b']);
    expect(sha256(fs.readFileSync(path.join(h.root, 'b')))).toBe(sha256('second'));
  });

  test('a cancel in the middle of a file stops at once and leaves only the finished files, with no temp file', async () => {
    const h = real({ a: 'first', b: 'second', c: 'third' });
    h.server.on('content', (call, next) => (call.query.get('path') === 'b' ? stallUntilAbort(call) : next()));
    await h.downloader.start(ID, '');
    await waitFor(() => h.server.of('content').length === 2 && h.server.of('content')[1].started === true);
    expect(listTree(h.root).filter((n) => n.includes('.cbtmp-'))).toHaveLength(1);
    h.downloader.cancel();
    await finished(h.downloader);
    expect(h.downloader.state()).toMatchObject({ state: 'cancelled', reason: null, total: 3, done: 1, failed: 0 });
    expect(listTree(h.root)).toEqual(['a']);
    expect(read(h.root, 'a')).toBe('first');
    expect(contentPaths(h)).toEqual(['a', 'b']);
    expect(h.server.of('upload')).toHaveLength(0);
    // A new job gets the rest.
    h.server.on('content', (call, next) => next());
    await expect(run(h)).resolves.toMatchObject({ state: 'done', total: 2, done: 2 });
    expect(listTree(h.root)).toEqual(['a', 'b', 'c']);
  });

  test.each([
    ['the server address', (h) => { h.config.serverUrl = 'https://other.example'; }],
    ['the folder link', (h) => { h.config.folders[ID] = { localPath: h.outside }; }],
  ])('a change of %s between two files writes nothing more', async (_label, change) => {
    const h = real({ a: '1', b: '2' });
    const original = h.engine.downloadMissing.bind(h.engine);
    h.engine.downloadMissing = async (...args) => {
      const result = await original(...args);
      change(h);
      return result;
    };
    await expect(run(h)).resolves.toMatchObject({ state: 'stopped', reason: 'not_linked', done: 1 });
    expect(contentPaths(h)).toEqual(['a']);
    expect(listTree(h.root)).toEqual(['a']);
    expect(listTree(h.outside)).toEqual([]);
  });

  /** lstat finds a name in any case, as NTFS and APFS do. */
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

  test('two folders that differ only in case give one folder, and the other file is a clash', async () => {
    const h = real({ 'Photos/a.jpg': 'upper', 'photos/b.jpg': 'lower' }, { fs: caseBlindFs() });
    await expect(run(h)).resolves.toMatchObject({
      state: 'done', done: 1, failed: 1, failures: [{ path: 'photos/b.jpg', code: 'name_clash' }],
    });
    expect(listTree(h.root)).toEqual(['Photos', 'Photos/a.jpg']);
    expect(contentPaths(h)).toEqual(['Photos/a.jpg']);
  });

  test('two server names that differ only in case give one file on a case-blind disk', async () => {
    const h = real({ 'A.jpg': 'upper', 'a.jpg': 'lower' }, { fs: caseBlindFs() });
    await expect(run(h)).resolves.toMatchObject({
      state: 'done', done: 1, failed: 1, failures: [{ path: 'a.jpg', code: 'name_clash' }],
    });
    expect(listTree(h.root)).toEqual(['A.jpg']);
    expect(read(h.root, 'A.jpg')).toBe('upper');
  });
});

describe('newer server files in the list and the start', () => {
  test('the list puts cloud-only files first, then replaceable files with replace:true', async () => {
    const cloud = [item('z', 3), item('d/b', 5), item('d/e/a', 0), item('dx/a', 7)];
    const replaceable = [replaceableItem('d/r', 4), replaceableItem('r2', 6)];
    const t = setup(cloud, { replaceable });
    await expect(t.downloader.list(ID, '')).resolves.toStrictEqual({
      files: [
        { path: 'z', size: 3 },
        { path: 'd/b', size: 5 },
        { path: 'd/e/a', size: 0 },
        { path: 'dx/a', size: 7 },
        { path: 'd/r', size: 4, replace: true },
        { path: 'r2', size: 6, replace: true },
      ],
    });
    await delay(10);
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    expect(t.engine.downloadServerNewer).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.statfs).not.toHaveBeenCalled();
    expect(listTree(t.root)).toEqual([]);
  });

  test('a prefix filters replaceable files below that folder with the same boundary rule', async () => {
    const cloud = [item('d/c', 1)];
    const replaceable = [
      replaceableItem('d/r', 4), replaceableItem('d/e/r', 5),
      replaceableItem('dx/r', 6), replaceableItem('top', 7),
    ];
    const t = setup(cloud, { replaceable });
    await expect(t.downloader.list(ID, 'd')).resolves.toStrictEqual({
      files: [
        { path: 'd/c', size: 1 },
        { path: 'd/r', size: 4, replace: true },
        { path: 'd/e/r', size: 5, replace: true },
      ],
    });
    await expect(t.downloader.list(ID, 'd/e')).resolves.toStrictEqual({
      files: [{ path: 'd/e/r', size: 5, replace: true }],
    });
    await expect(t.downloader.list(ID, 'dx')).resolves.toStrictEqual({
      files: [{ path: 'dx/r', size: 6, replace: true }],
    });
  });

  test('start sends cloud files to downloadMissing and replaceable files to downloadServerNewer', async () => {
    const cloud = [item('a', 2), item('d/b', 3)];
    const replaceable = [replaceableItem('r', 4), replaceableItem('d/s', 5)];
    const t = setup(cloud, { replaceable });
    await expect(run(t)).resolves.toMatchObject({
      state: 'done', total: 4, done: 4, failed: 0, bytesTotal: 14, bytesDone: 14,
    });
    const link = { serverUrl: SERVER_URL, root: t.root };
    const { exclusions } = t;
    const signal = expect.any(AbortSignal);
    expect(t.engine.downloadMissing.mock.calls).toEqual([
      [ID, 'a', link, { signal, exclusions }],
      [ID, 'd/b', link, { signal, exclusions }],
    ]);
    expect(t.engine.downloadServerNewer.mock.calls).toEqual([
      [ID, 'r', link, { signal, exclusions }],
      [ID, 'd/s', link, { signal, exclusions }],
    ]);
    const signals = [...t.engine.downloadMissing.mock.calls, ...t.engine.downloadServerNewer.mock.calls]
      .map((c) => c[3].signal);
    expect(new Set(signals).size).toBe(1);
  });

  test('a start with only replaceable files runs them through downloadServerNewer', async () => {
    const t = setup([], { replaceable: [replaceableItem('r', 6)] });
    await expect(run(t)).resolves.toMatchObject({ state: 'done', total: 1, done: 1, bytesTotal: 6, bytesDone: 6 });
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    expect(t.newerPaths()).toEqual(['r']);
  });

  test('the disk check adds cloud-only and replaceable bytes together', async () => {
    const total = 3 * MiB + 2 * MiB;
    const free = (bytes) => jest.fn(async () => ({ bavail: bytes / 4096, bsize: 4096 }));
    const cloud = [item('d/a', 3 * MiB)];
    const replaceable = [replaceableItem('d/r', 2 * MiB)];

    const ok = setup(cloud, { replaceable, statfs: free(total + MARGIN) });
    await expect(run(ok, 'd')).resolves.toMatchObject({
      state: 'done', total: 2, bytesTotal: total, bytesDone: total,
    });
    expect(ok.paths()).toEqual(['d/a']);
    expect(ok.newerPaths()).toEqual(['d/r']);

    const need = total + MARGIN;
    const short = free(need - 4096);
    const t = setup(cloud, { replaceable, statfs: short });
    await expect(t.downloader.start(ID, 'd'))
      .resolves.toEqual({ started: false, reason: 'not_enough_space', need, free: need - 4096 });
    expect(t.engine.downloadMissing).not.toHaveBeenCalled();
    expect(t.engine.downloadServerNewer).not.toHaveBeenCalled();
  });

  test.each([-1, 1.5, NaN, '10', null, undefined, 2 ** 53])(
    'a replaceable size of %j refuses the list and the start', async (size) => {
      const t = setup([item('a')], { replaceable: [{ ...replaceableItem('r'), size }] });
      await expect(t.downloader.list(ID, ''))
        .rejects.toMatchObject({ name: 'AppError', code: 'server_unavailable' });
      await expect(t.downloader.start(ID, ''))
        .rejects.toMatchObject({ name: 'AppError', code: 'server_unavailable' });
      expect(t.engine.downloadMissing).not.toHaveBeenCalled();
      expect(t.engine.downloadServerNewer).not.toHaveBeenCalled();
    });

  test('for each prefix the listed files are exactly the downloaded files, with replace flags', async () => {
    const cloud = [item('z', 3), item('d/b', 5), item('d/e/a', 0), item('dx/a', 7)];
    const replaceable = [
      replaceableItem('d/r', 4), replaceableItem('d/e/r', 5),
      replaceableItem('dx/r', 6), replaceableItem('top', 7),
    ];
    for (const prefix of ['', 'd', 'd/e', 'dx']) {
      const t = setup(cloud, { replaceable });
      const { files } = await t.downloader.list(ID, prefix);
      await run(t, prefix);
      expect(files.map((f) => f.path)).toEqual([...t.paths(), ...t.newerPaths()]);
      expect(files.filter((f) => f.replace === true).map((f) => f.path)).toEqual(t.newerPaths());
      expect(files.filter((f) => f.replace !== true).map((f) => f.path)).toEqual(t.paths());
    }
  });

  test('a cancel during a replace aborts the replace call and keeps only finished files', async () => {
    const t = setup([item('a', 10)], { replaceable: [replaceableItem('r', 5)] });
    t.engine.downloadServerNewer.mockImplementation((_folderId, _rel, _link, options) => new Promise((resolve, reject) => {
      const stop = () => reject(engineError('cancelled'));
      if (options.signal.aborted) stop();
      else options.signal.addEventListener('abort', stop, { once: true });
    }));
    await t.downloader.start(ID, '');
    await waitFor(() => t.engine.downloadServerNewer.mock.calls.length === 1);
    t.downloader.cancel();
    await finished(t.downloader);
    expect(t.downloader.state()).toMatchObject({
      state: 'cancelled', reason: null, total: 2, done: 1, failed: 0, bytesDone: 10, failures: [],
    });
    expect(t.engine.downloadServerNewer.mock.calls[0][3].signal.aborted).toBe(true);
    expect(t.newerPaths()).toEqual(['r']);
  });

  test('a stop error from downloadServerNewer stops the job with that reason', async () => {
    const t = setup([item('a', 10)], { replaceable: [replaceableItem('r', 5), replaceableItem('s', 5)] });
    t.engine.downloadServerNewer.mockRejectedValueOnce(engineError('folder_in_bin'));
    await expect(run(t)).resolves.toMatchObject({
      state: 'stopped', reason: 'folder_in_bin', total: 3, done: 1, failed: 0,
    });
    expect(t.newerPaths()).toEqual(['r']);
  });

  test('a name_clash from downloadServerNewer is a failure of that file and the job goes on', async () => {
    const t = setup([item('a', 10)], { replaceable: [replaceableItem('r', 5), replaceableItem('s', 5)] });
    t.engine.downloadServerNewer
      .mockResolvedValueOnce({ status: 'name_clash' })
      .mockResolvedValueOnce({ status: 'restored' });
    await expect(run(t)).resolves.toMatchObject({
      state: 'done', total: 3, done: 2, failed: 1, bytesDone: 15,
      failures: [{ path: 'r', code: 'name_clash' }],
    });
    expect(t.newerPaths()).toEqual(['r', 's']);
  });

  test('a local_changed from downloadServerNewer is a per-file failure and does not stop the job', async () => {
    const replaceable = Array.from({ length: 6 }, (_, i) => replaceableItem('r' + i, 1));
    const t = setup([item('a', 10)], { replaceable });
    t.engine.downloadServerNewer.mockRejectedValue(engineError('local_changed'));
    await expect(run(t)).resolves.toMatchObject({
      state: 'done', total: 7, done: 1, failed: 6, bytesDone: 10,
    });
    expect(t.downloader.state().failures).toEqual(replaceable.map((f) => ({ path: f.path, code: 'local_changed' })));
    expect(t.newerPaths()).toEqual(replaceable.map((f) => f.path));
  });

  test('a per-file failure from downloadServerNewer is counted and the next replace still runs', async () => {
    const t = setup([], { replaceable: [replaceableItem('r', 5), replaceableItem('s', 5)] });
    t.engine.downloadServerNewer
      .mockRejectedValueOnce(engineError('download_failed'))
      .mockResolvedValueOnce({ status: 'restored' });
    await expect(run(t)).resolves.toMatchObject({
      state: 'done', total: 2, done: 1, failed: 1, bytesDone: 5,
      failures: [{ path: 'r', code: 'download_failed' }],
    });
    expect(t.newerPaths()).toEqual(['r', 's']);
  });
});

describe('isRunning', () => {
  test('is true from the start of a job until its end', async () => {
    const t = setup(items('a'));
    const calls = held(t);
    expect(t.downloader.isRunning()).toBe(false);
    const started = t.downloader.start(ID, '');
    // The list is still being read.
    expect(t.downloader.isRunning()).toBe(true);
    await started;
    await waitFor(() => calls.length === 1);
    expect(t.downloader.isRunning()).toBe(true);
    calls.ok(0);
    await finished(t.downloader);
    expect(t.downloader.isRunning()).toBe(false);
  });

  test('stays true after cancel until the running file ends', async () => {
    const t = setup();
    const calls = held(t);
    await t.downloader.start(ID, '');
    await waitFor(() => calls.length === 1);
    t.downloader.cancel();
    expect(t.downloader.isRunning()).toBe(true);
    calls.ok(0);
    await finished(t.downloader);
    expect(t.downloader.isRunning()).toBe(false);
  });

  test('is false when there is nothing to download', async () => {
    const t = setup([]);
    await expect(t.downloader.start(ID, '')).resolves.toMatchObject({ started: false, reason: 'nothing' });
    expect(t.downloader.isRunning()).toBe(false);
  });

  test('is false after a start that fails', async () => {
    const t = setup(items('a'), { rootOk: false });
    await expect(t.downloader.start(ID, '')).rejects.toMatchObject({ code: 'root_unavailable' });
    expect(t.downloader.isRunning()).toBe(false);
  });
});
