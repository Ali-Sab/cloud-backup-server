/** @jest-environment node */

'use strict';

const { EventEmitter } = require('events');
const { createScheduler, DEFAULTS } = require('../src/main/scheduler');
const { createTrayStatus } = require('../src/main/tray-status');
const { createFailureNotifier } = require('../src/main/failure-notifier');

const STATE = 'backup-scheduler-state';
const CHANGED = 'directory-changed';

function setup({
  migrated = true, autoBackup = true, folders = { 7: { localPath: '/root/7' } },
  token = 'tok', opts = {}, watchThrows = false,
} = {}) {
  const config = {
    serverUrl: 'https://h', account: null, folders, autoBackup, autoBackupMigrated: migrated,
  };
  const watchers = [];
  const watchState = { throws: watchThrows };
  const fs = {
    watch: jest.fn((root, options, listener) => {
      if (watchState.throws) throw new Error('watch failed');
      const watcher = new EventEmitter();
      watcher.close = jest.fn();
      watchers.push({ root, options, listener, watcher });
      return watcher;
    }),
  };
  const runs = [];
  const backupFolder = jest.fn((id) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    runs.push({ id, resolve });
    return promise;
  });
  const events = [];
  const send = jest.fn((channel, payload) => events.push([channel, payload]));
  const states = [];
  const cancelAll = jest.fn();
  const onFolderChange = jest.fn();
  const scheduler = createScheduler({
    onFolderChange,
    getConfig: () => config,
    getToken: () => token,
    backupFolder,
    send,
    cancelAll,
    fs,
    now: () => Date.now(),
    opts: { ...opts, onState: (record) => states.push(record) },
  });
  const emitted = (id, state) => states.filter((s) => s.folderId === id && s.state === state);
  return {
    config, watchers, fs, runs, backupFolder, events, states, emitted, scheduler, cancelAll, onFolderChange,
    setWatchThrows: (value) => { watchState.throws = value; },
  };
}

const flush = async (ms = 0) => {
  if (ms > 0) await jest.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

/** Resolves the oldest in-flight run with a summary. */
async function finishRun(t, summary = { state: 'done', errors: [] }) {
  const run = t.runs.shift();
  run.resolve(summary);
  await flush();
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
});

afterEach(() => {
  jest.useRealTimers();
});

test('DEFAULTS match the contract', () => {
  expect(DEFAULTS).toMatchObject({
    debounceMs: 5000,
    maxWaitMs: 30000,
    maxConcurrentFolders: 2,
    retryDelaysMs: [30000, 60000, 120000, 300000],
    watchRetryMs: 300000,
    recheckMs: 24 * 60 * 60 * 1000,
  });
});

test('S1: no token is a no-op', async () => {
  const t = setup({ token: null });
  t.scheduler.start();
  await flush();
  expect(t.fs.watch).not.toHaveBeenCalled();
  expect(t.backupFolder).not.toHaveBeenCalled();
  expect(t.scheduler.snapshot()).toMatchObject({ started: false, running: [], queued: [] });
});

test('S2: the migration hold queues the catch-up until the settings commit', async () => {
  const t = setup({ migrated: false, autoBackup: true });
  t.scheduler.start();
  await flush();
  expect(t.fs.watch).toHaveBeenCalledTimes(1);
  expect(t.backupFolder).not.toHaveBeenCalled();
  expect(t.scheduler.snapshot()).toMatchObject({ held: true, queued: [7] });

  t.config.autoBackupMigrated = true;
  t.scheduler.onSettingsSet();
  await flush();
  expect(t.backupFolder).toHaveBeenCalledWith(7);
  expect(t.scheduler.snapshot()).toMatchObject({ held: false });
});

test('S3: an already migrated user starts without a hold', async () => {
  const t = setup({ migrated: true, autoBackup: true });
  t.scheduler.start();
  await flush();
  expect(t.backupFolder).toHaveBeenCalledWith(7);
});

test('S3: a still-unmigrated user gets no dispatch and no clear', async () => {
  const t = setup({ migrated: false, autoBackup: true });
  t.scheduler.start();
  t.scheduler.onSettingsSet();
  await flush();
  expect(t.backupFolder).not.toHaveBeenCalled();
  expect(t.scheduler.snapshot().queued).toEqual([7]);
});

test('S4: a migrated-off user clears the queue and keeps the watcher', async () => {
  const t = setup({ migrated: true, autoBackup: true });
  t.scheduler.start();
  await flush();
  await finishRun(t);
  expect(t.emitted(7, 'done')).toHaveLength(1);

  t.config.autoBackup = false;
  t.scheduler.onSettingsSet();
  t.watchers[0].listener();
  await flush(10000);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  expect(t.watchers[0].watcher.close).not.toHaveBeenCalled();
});

test('S5: a burst of events coalesces into one run after the debounce', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t);
  t.backupFolder.mockClear();

  t.watchers[0].listener();
  await flush(1000);
  t.watchers[0].listener();
  await flush(3999);
  expect(t.backupFolder).not.toHaveBeenCalled();
  await flush(1001);
  expect(t.backupFolder).toHaveBeenCalledWith(7);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
});

test('S6: a steady stream of events starts a run at max wait', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t);
  t.backupFolder.mockClear();

  for (let elapsed = 0; elapsed < 30000; elapsed += 4000) {
    t.watchers[0].listener();
    await flush(4000);
    if (elapsed < 28000) expect(t.backupFolder).not.toHaveBeenCalled();
  }
  await flush(1000);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
});

test('S7: the 2-folder gate holds the third folder', async () => {
  const t = setup({
    folders: { 7: { localPath: '/a' }, 8: { localPath: '/b' }, 9: { localPath: '/c' } },
  });
  t.scheduler.start();
  await flush();
  expect(t.backupFolder.mock.calls.map((c) => c[0])).toEqual([7, 8]);
  expect(t.scheduler.snapshot().queued).toEqual([9]);
  expect(t.emitted(9, 'queued')).toHaveLength(1);
  expect(t.scheduler.snapshot()).toMatchObject({ linked: [7, 8, 9] });

  // A fourth folder links while both slots are still full: the gate-closed
  // enqueue reports it once and the pump sweep does not repeat the parked
  // third folder.
  t.config.folders[10] = { localPath: '/d' };
  t.scheduler.refresh();
  await flush();
  expect(t.emitted(10, 'queued')).toHaveLength(1);
  expect(t.emitted(9, 'queued')).toHaveLength(1);
  expect(t.scheduler.snapshot().queued).toEqual([9, 10]);

  await finishRun(t);
  expect(t.backupFolder.mock.calls.map((c) => c[0])).toEqual([7, 8, 9]);
});

test('S8: an event during a run reruns the folder after it finishes', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  expect(t.runs).toHaveLength(1);

  t.watchers[0].listener();
  await finishRun(t);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  await flush(5000);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  expect(t.emitted(7, 'done')).toHaveLength(1);
});

test('S9: done with errors climbs the ladder, and a clean run resets it', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();

  await finishRun(t, { state: 'done', errors: [{ path: 'a', code: 'read_failed' }] });
  const [first] = t.emitted(7, 'error');
  expect(first.retryAt).toBe(30000);

  await flush(30000);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await finishRun(t, { state: 'done', errors: [{ path: 'a', code: 'read_failed' }] });
  expect(t.emitted(7, 'error')[1].retryAt).toBe(90000);

  await flush(60000);
  await finishRun(t);
  expect(t.emitted(7, 'done')).toHaveLength(1);

  // The ladder restarted from the first rung.
  t.watchers[0].listener();
  await flush(5000);
  await finishRun(t, { state: 'done', errors: [{ path: 'a', code: 'read_failed' }] });
  const third = t.emitted(7, 'error')[2];
  expect(third.retryAt - third.at).toBe(30000);
});

test('S10: a new event cancels a pending retry', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t, { state: 'done', errors: [{ path: 'a', code: 'read_failed' }] });
  expect(t.backupFolder).toHaveBeenCalledTimes(1);

  t.watchers[0].listener();
  await flush(5000);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await finishRun(t);
  // Well past the original retry time: no extra run.
  await flush(600000);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
});

test('S11: signed_out pauses with no retry', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t, { state: 'signed_out' });
  expect(t.emitted(7, 'paused')).toHaveLength(1);
  expect(t.emitted(7, 'paused')[0].reason).toBe('signed_out');
  expect(t.emitted(7, 'paused')[0].retryAt).toBeUndefined();
  await flush(600000);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
});

test('S12: unavailable retries after 300 s', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t, { state: 'unavailable', errors: [] });
  expect(t.emitted(7, 'error')[0].retryAt).toBe(300000);
  await flush(299999);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  await flush(1);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
});

test('S13: a deleted folder is dropped with no event and no retry', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  const watcher = t.watchers[0].watcher;
  await finishRun(t, { state: 'folder_deleted' });
  expect(watcher.close).toHaveBeenCalled();
  expect(t.states.filter((s) => s.state === 'error' || s.state === 'paused')).toEqual([]);
  expect(t.scheduler.snapshot().states[7]).toBeUndefined();
  await flush(600000);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
});

test('S14: stop clears every timer', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  t.watchers[0].listener();
  await flush();
  expect(jest.getTimerCount()).toBeGreaterThan(0);
  t.scheduler.stop();
  expect(jest.getTimerCount()).toBe(0);
});

test('S15: a late completion after stop schedules nothing and emits nothing', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  t.scheduler.stop();
  await finishRun(t);
  await flush(600000);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
  expect(t.scheduler.snapshot().running).toEqual([]);
});

test('S16: stop then start frees the old slot and pumps the new epoch', async () => {
  const t = setup({
    folders: { 7: { localPath: '/a' }, 8: { localPath: '/b' } },
  });
  t.scheduler.start();
  await flush();
  expect(t.runs.map((r) => r.id)).toEqual([7, 8]);
  const old = t.runs.slice();
  const before = t.events.length;
  const queuedBefore = t.emitted(7, 'queued').length;

  t.scheduler.stop();
  t.scheduler.start();
  await flush();
  // The new epoch queues both folders but the two old runs still hold the slots.
  expect(t.scheduler.snapshot().queued).toEqual([7, 8]);
  // A stale run is not "waiting": it already holds a slot from the old epoch,
  // so the restart adds no queued record for it.
  expect(t.emitted(7, 'queued')).toHaveLength(queuedBefore);

  old[0].resolve({ state: 'done', errors: [] });
  await flush();
  expect(t.scheduler.snapshot().queued).toEqual([8]);
  expect(t.scheduler.snapshot().running).toEqual([8, 7]);

  // The stale completion emitted nothing for the old epoch.
  const stale = t.events.slice(before).filter(([channel, payload]) =>
    channel === STATE && payload.state === 'done');
  expect(stale).toEqual([]);
});

test('S17: disable stops new runs; enable catches every folder up', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t);
  t.backupFolder.mockClear();

  t.config.autoBackup = false;
  t.scheduler.onSettingsSet();
  t.watchers[0].listener();
  await flush(10000);
  expect(t.backupFolder).not.toHaveBeenCalled();

  t.config.autoBackup = true;
  t.scheduler.onSettingsSet();
  await flush();
  expect(t.backupFolder).toHaveBeenCalledWith(7);
});

test('S18: refresh watches a new link, re-links a changed path, and drops a removed one', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t);

  t.config.folders = { 7: { localPath: '/a' }, 8: { localPath: '/b' } };
  t.scheduler.refresh();
  await flush();
  // Folder 7's root changed, so its old watcher was replaced.
  expect(t.fs.watch.mock.calls.map((c) => c[0])).toEqual(['/root/7', '/a', '/b']);
  expect(t.backupFolder).toHaveBeenCalledWith(8);

  const old = t.watchers.find((w) => w.root === '/root/7').watcher;
  t.config.folders = { 8: { localPath: '/b' } };
  t.scheduler.refresh();
  t.scheduler.removeFolder(9);
  expect(old.close).toHaveBeenCalled();
});

test('S19: one watch_failed per failure streak, reset by a successful watch', async () => {
  const t = setup({ watchThrows: true });
  t.scheduler.start();
  await flush();
  expect(t.emitted(7, 'watch_failed')).toHaveLength(1);
  // The folder still dispatches without a watcher.
  expect(t.backupFolder).toHaveBeenCalledWith(7);
  expect(jest.getTimerCount()).toBe(1);

  // The 5-minute retry fails again: still one toast for this streak.
  await flush(300000);
  expect(t.fs.watch).toHaveBeenCalledTimes(2);
  expect(t.emitted(7, 'watch_failed')).toHaveLength(1);

  // The next retry succeeds and ends the streak.
  t.setWatchThrows(false);
  await flush(300000);
  expect(t.fs.watch).toHaveBeenCalledTimes(3);
  expect(t.emitted(7, 'watch_failed')).toHaveLength(1);

  // A later failure is a new streak and is reported once.
  t.setWatchThrows(true);
  t.watchers[t.watchers.length - 1].watcher.emit('error');
  await flush();
  expect(t.emitted(7, 'watch_failed')).toHaveLength(2);
  await flush(300000);
  expect(t.emitted(7, 'watch_failed')).toHaveLength(2);
});

test('S20: watcher changes send directory-changed at once', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  t.watchers[0].listener();
  expect(t.events.filter(([channel]) => channel === CHANGED))
    .toEqual([[CHANGED, { folderId: 7 }]]);
});

test('S21: the snapshot reports the scheduler state', async () => {
  const t = setup({ migrated: false });
  t.scheduler.start();
  await flush();
  expect(t.scheduler.snapshot()).toMatchObject({
    started: true, held: true, enabled: true, running: [], queued: [7],
  });
  expect(t.states.length).toBe(0);
});

test('S22: auth_unavailable pauses with retryAt on the ladder', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();

  await finishRun(t, { state: 'auth_unavailable' });
  const [first] = t.emitted(7, 'paused');
  expect(first.reason).toBe('auth_unavailable');
  expect(first.retryAt).toBe(30000);

  await flush(30000);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await finishRun(t, { state: 'auth_unavailable' });
  expect(t.emitted(7, 'paused')[1].retryAt).toBe(90000);
});

test('S23: stop cancels the in-flight runs before their next upload', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  expect(t.runs).toHaveLength(1);
  t.scheduler.stop();
  expect(t.cancelAll).toHaveBeenCalledTimes(1);
});

test('S24: stop clears every last state, so no signed-out folder is reported', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t, { state: 'done', errors: [] });
  expect(t.scheduler.snapshot().states[7]).toMatchObject({ state: 'done' });

  t.scheduler.stop();
  expect(t.scheduler.snapshot().states).toEqual({});
});

test('S25: a dropped result is not re-enqueued when the folder changed during the run', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  // A change during the run would normally ask for a rerun.
  t.watchers[0].listener();
  await finishRun(t, { state: 'folder_in_bin' });
  await flush(600000);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  expect(t.scheduler.snapshot().states).toEqual({});
});

test('S26: a recovered watch clears a watch_failed line with idle', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t);
  // A late watcher error is the last record, so the card shows the failure.
  t.watchers[0].watcher.emit('error');
  await flush();
  expect(t.emitted(7, 'watch_failed')).toHaveLength(1);

  t.setWatchThrows(false);
  await flush(300000);
  expect(t.emitted(7, 'idle')).toHaveLength(1);
  // The streak logic is unchanged: the recovery did not log another failure.
  expect(t.emitted(7, 'watch_failed')).toHaveLength(1);
});

test('S26: a successful first watch emits no idle', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  expect(t.emitted(7, 'idle')).toEqual([]);
});

test('S27: the off edge clears a parked queued record and notifies the observer', async () => {
  const t = setup({
    folders: { 7: { localPath: '/a' }, 8: { localPath: '/b' }, 9: { localPath: '/c' } },
  });
  t.scheduler.start();
  await flush();
  expect(t.scheduler.snapshot().states[9]).toMatchObject({ state: 'queued' });
  expect(t.scheduler.snapshot().states[7]).toMatchObject({ state: 'running' });

  t.config.autoBackup = false;
  t.scheduler.onSettingsSet();
  await flush();
  expect(t.scheduler.snapshot().states[9]).toBeUndefined();
  // Done and running records survive the off edge; only queued ones go.
  expect(t.scheduler.snapshot().states[7]).toMatchObject({ state: 'running' });
  expect(t.scheduler.snapshot().states[8]).toMatchObject({ state: 'running' });
  expect(t.states.some((record) => record.state === 'disabled')).toBe(true);
});

test('S28: stop notifies the observer and sends nothing on the renderer channel', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  const before = t.events.length;
  t.scheduler.stop();
  expect(t.states.some((record) => record.state === 'stopped')).toBe(true);
  expect(t.events.slice(before).filter(([channel, payload]) =>
    channel === STATE && payload.state === 'stopped')).toEqual([]);
});


test('S29: a link made while auto-backup is off emits no queued record', async () => {
  const t = setup({
    folders: { 7: { localPath: '/a' }, 8: { localPath: '/b' } },
  });
  t.scheduler.start();
  await flush();
  expect(t.scheduler.snapshot().running).toEqual([7, 8]);

  t.config.autoBackup = false;
  t.scheduler.onSettingsSet();
  // Both slots are still held by the runs that were already in flight.
  t.config.folders[9] = { localPath: '/c' };
  t.scheduler.refresh();
  await flush();
  expect(t.emitted(9, 'queued')).toEqual([]);
  expect(t.scheduler.snapshot().states[9]).toBeUndefined();
});

test('S30: a stopped scheduler reports no running folder, and a cancelled run adds none', async () => {
  const t = setup();
  const tray = createTrayStatus({
    getSnapshot: () => t.scheduler.snapshot(),
    nameOf: () => 'Documents',
    applyTooltip: () => {},
  });
  t.scheduler.start();
  await flush();
  expect(t.scheduler.snapshot().running).toEqual([7]);
  expect(tray.update()).toBe('Backing up 1 folder');

  t.scheduler.stop();
  // The cancelled run still holds its slot in the scheduler, but it is not a
  // backup any more: the snapshot and the tooltip must not report it.
  expect(t.scheduler.snapshot().running).toEqual([]);
  expect(tray.update()).toBe('Cloud Backup');

  await finishRun(t);
  expect(t.scheduler.snapshot().running).toEqual([]);
  expect(tray.update()).toBe('Cloud Backup');
});

test('S31: a recovered watch does not clear a running line with idle', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  // A late watcher error is the last record, so the card shows the failure —
  // while the folder's run is still in flight.
  t.watchers[0].watcher.emit('error');
  await flush();
  expect(t.emitted(7, 'watch_failed')).toHaveLength(1);
  expect(t.scheduler.snapshot().running).toEqual([7]);

  t.setWatchThrows(false);
  await flush(300000);
  // The watch recovered, but the run owns the line: no idle, and the failure
  // record is still the one the renderer holds.
  expect(t.emitted(7, 'idle')).toEqual([]);
  expect(t.scheduler.snapshot().states[7]).toMatchObject({ state: 'watch_failed' });
});

// ---- The daily check of an unchanged folder ---------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Starts and finishes the boot run of folder 7. */
async function startAndFinish(t) {
  t.scheduler.start();
  await flush();
  await finishRun(t);
}

test('R1: a clean run is checked again after recheckMs, and again after that', async () => {
  const t = setup();
  await startAndFinish(t);
  await flush(DAY_MS - 1);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  await flush(1);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await finishRun(t);
  await flush(DAY_MS);
  expect(t.backupFolder).toHaveBeenCalledTimes(3);
});

test('R2: opts can change recheckMs', async () => {
  const t = setup({ opts: { recheckMs: 60000 } });
  await startAndFinish(t);
  await flush(59999);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  await flush(1);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
});

test('R3: a file change replaces the pending check', async () => {
  const t = setup();
  await startAndFinish(t);
  await flush(DAY_MS / 2);
  t.watchers[0].listener();
  await flush(5000);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await finishRun(t);
  const secondDoneAt = Date.now();

  // The first check time passes with no run.
  await flush(DAY_MS - 1 - (Date.now() - secondDoneAt));
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await flush(1);
  expect(t.backupFolder).toHaveBeenCalledTimes(3);
});

test('R4: auto-backup off stops the checks', async () => {
  const t = setup();
  await startAndFinish(t);
  await flush(DAY_MS);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await finishRun(t);

  t.config.autoBackup = false;
  t.scheduler.onSettingsSet();
  await flush(3 * DAY_MS);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
});

test('R5: a removed folder is not checked again', async () => {
  const t = setup({ folders: { 7: { localPath: '/root/7' }, 8: { localPath: '/root/8' } } });
  t.scheduler.start();
  await flush();
  await finishRun(t);
  await finishRun(t);
  delete t.config.folders['7'];
  t.scheduler.removeFolder(7);
  await flush(DAY_MS);
  expect(t.backupFolder.mock.calls.map(([id]) => id)).toEqual([7, 8, 8]);
});

// ---- Runs that were not clean ----------------------------------------------

const CLEAN = { state: 'done', complete: true, errors: [], skipped: [] };
const FILE_ERROR = { ...CLEAN, errors: [{ path: 'a', code: 'upload_507' }] };
const LEFT_OUT = [
  ['an incomplete scan', { ...CLEAN, complete: false }],
  ['a name the server cannot hold', { ...CLEAN, skipped: [{ path: 'a\\b', reason: 'unsupported_name' }] }],
];
const FAILED_SUMMARIES = [
  ['a file error', FILE_ERROR],
  ['unavailable', { state: 'unavailable', complete: false }],
  ['server_unavailable', { state: 'server_unavailable', complete: false }],
  ['auth_unavailable', { state: 'auth_unavailable', complete: false }],
];
const GONE_STATES = ['not_linked', 'folder_deleted', 'folder_in_bin'];

/** Reports one manual run of folder 7. */
const manual = (t, summary) => t.scheduler.trackRun(7)(summary);
const marks = (t) => t.scheduler.snapshot().unclean;

test('U1: a new scheduler has no mark', () => {
  expect(marks(setup())).toEqual({});
});

test.each(FAILED_SUMMARIES)('U2: an automatic run with %s marks the folder failed', async (_label, summary) => {
  const t = setup();
  t.scheduler.start();
  await flush(1000);
  await finishRun(t, summary);
  expect(marks(t)).toEqual({ 7: { failed: true, at: 1000 } });
});

test.each(LEFT_OUT)('U3: an automatic run with %s marks left-out files, not a failure', async (_label, summary) => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t, summary);
  expect(marks(t)).toEqual({ 7: { failed: false, at: 0 } });
  // The run's record is done, but the folder is not up to date.
  const tray = createTrayStatus({
    getSnapshot: t.scheduler.snapshot, nameOf: () => 'Documents', applyTooltip: () => {},
  });
  expect(t.scheduler.snapshot().states[7].state).toBe('done');
  expect(tray.update()).toBe('Cloud Backup');
});

test('U4: a skip that the user or a link causes leaves no mark', () => {
  const t = setup();
  manual(t, { ...CLEAN, skipped: [{ path: 'a', reason: 'user' }, { path: 'l', reason: 'symlink' }] });
  expect(marks(t)).toEqual({});
});

test('U5: a later clean automatic run clears the mark', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  await finishRun(t, FILE_ERROR);
  expect(marks(t)[7]).toMatchObject({ failed: true });
  await flush(30000);
  await finishRun(t, CLEAN);
  expect(marks(t)).toEqual({});
});

test('U6: an automatic run that throws marks the folder failed', async () => {
  const t = setup();
  t.backupFolder.mockImplementationOnce(() => { throw new Error('boom'); });
  t.scheduler.start();
  await flush();
  expect(marks(t)).toEqual({ 7: { failed: true, at: 0 } });
});

test.each([...FAILED_SUMMARIES, ['no summary', undefined], ['no state', {}]])(
  'U7: a manual run with %s marks the folder failed and tells the observer',
  async (_label, summary) => {
    const t = setup();
    const done = t.scheduler.trackRun('7');
    expect(marks(t)).toEqual({});
    await flush(5000);
    done(summary);
    expect(marks(t)).toEqual({ 7: { failed: true, at: 5000 } });
    expect(t.states).toEqual([{ state: 'manual_run' }]);
    expect(t.events).toEqual([]);
  },
);

test.each(LEFT_OUT)('U8: a manual run with %s marks left-out files', (_label, summary) => {
  const t = setup();
  manual(t, summary);
  expect(marks(t)).toEqual({ 7: { failed: false, at: 0 } });
});

test('U9: a clean manual run clears the mark of that folder only', () => {
  const t = setup({ folders: { 7: { localPath: '/root/7' }, 8: { localPath: '/root/8' } } });
  manual(t, FILE_ERROR);
  t.scheduler.trackRun(8)(FILE_ERROR);
  manual(t, CLEAN);
  expect(Object.keys(marks(t))).toEqual(['8']);
});

test.each(GONE_STATES)('U10: a run that ends %s clears the mark', (state) => {
  const t = setup();
  manual(t, FILE_ERROR);
  manual(t, { state });
  expect(marks(t)).toEqual({});
});

test('U11: a signed_out run says nothing about the folder', () => {
  const t = setup();
  manual(t, { state: 'signed_out' });
  expect(marks(t)).toEqual({});
  manual(t, FILE_ERROR);
  manual(t, { state: 'signed_out' });
  expect(marks(t)[7]).toMatchObject({ failed: true });
});

test.each(['removeFolder', 'refresh'])('U12: an unlink seen by %s drops the mark', async (how) => {
  const t = setup({ folders: { 7: { localPath: '/root/7' }, 8: { localPath: '/root/8' } } });
  t.scheduler.start();
  await flush();
  await finishRun(t, FILE_ERROR);
  await finishRun(t, FILE_ERROR);
  delete t.config.folders['7'];
  if (how === 'removeFolder') t.scheduler.removeFolder(7);
  else t.scheduler.refresh();
  expect(Object.keys(marks(t))).toEqual(['8']);
});

test('U13: stop drops every mark', () => {
  const t = setup();
  manual(t, FILE_ERROR);
  t.scheduler.stop();
  expect(marks(t)).toEqual({});
});

test('U14: a manual run that outlives stop() marks nothing, also after a new start', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  const done = t.scheduler.trackRun(7);
  t.scheduler.stop();
  t.scheduler.start();
  await flush();
  done(FILE_ERROR);
  expect(marks(t)).toEqual({});
});

test('U15: a folder id that is not an integer is ignored', () => {
  const t = setup();
  t.scheduler.trackRun('x')(FILE_ERROR);
  expect(marks(t)).toEqual({});
});

// ---- A manual run after an automatic failure --------------------------------

/** Starts, and fails the boot run of folder 7. The retry is due 30 s later. */
async function startAndFail(t) {
  t.scheduler.start();
  await flush();
  await finishRun(t, FILE_ERROR);
}

// The change scan found nothing in any linked folder, so the done records decide.
const tooltip = (t) => createTrayStatus({
  getSnapshot: () => {
    const snapshot = t.scheduler.snapshot();
    const changes = {};
    for (const id of snapshot.linked || []) changes[id] = { ok: true, changed: 0 };
    return { ...snapshot, changes };
  },
  nameOf: () => 'Documents', applyTooltip: () => {},
}).update();

test('M1: a good manual run replaces the error record with done', async () => {
  const t = setup();
  await startAndFail(t);
  expect(tooltip(t)).toBe('Last error in Documents');
  await flush(1000);
  manual(t, CLEAN);
  expect(t.scheduler.snapshot().states[7]).toEqual({ folderId: 7, state: 'done', at: 1000 });
  expect(t.events.filter(([channel]) => channel === STATE).pop()[1])
    .toEqual({ folderId: 7, state: 'done', at: 1000 });
  expect(marks(t)).toEqual({});
  expect(tooltip(t)).toBe('All folders up to date');
});

test('M2: a good manual run cancels the retry and sets the next check', async () => {
  const t = setup();
  await startAndFail(t);
  manual(t, CLEAN);
  await flush(DAY_MS - 1);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
  await flush(1);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
});

test('M3: a good manual run starts the retry delays again', async () => {
  const t = setup();
  await startAndFail(t);
  manual(t, CLEAN);
  t.watchers[0].listener();
  await flush(5000);
  await finishRun(t, FILE_ERROR);
  await flush(29999);
  expect(t.backupFolder).toHaveBeenCalledTimes(2);
  await flush(1);
  expect(t.backupFolder).toHaveBeenCalledTimes(3);
});

test('M4: a good manual run starts the failure-notice count again', async () => {
  const t = setup();
  const show = jest.fn();
  const notifier = createFailureNotifier({ isEnabled: () => true, nameOf: () => 'Documents', show });
  let seen = 0;
  const feed = () => {
    t.states.slice(seen).forEach(notifier.onRecord);
    seen = t.states.length;
  };
  const failAfterChange = async () => {
    t.watchers[0].listener();
    await flush(5000);
    await finishRun(t, FILE_ERROR);
    feed();
  };
  await startAndFail(t);
  feed();
  manual(t, CLEAN);
  feed();
  await failAfterChange();
  expect(show).not.toHaveBeenCalled();
  await failAfterChange();
  await flush(5000);
  expect(show).toHaveBeenCalledTimes(1);
});

test('M5: with auto-backup off, a good manual run ends the error and schedules nothing', async () => {
  const t = setup();
  await startAndFail(t);
  t.config.autoBackup = false;
  t.scheduler.onSettingsSet();
  manual(t, CLEAN);
  expect(t.scheduler.snapshot().states[7].state).toBe('done');
  await flush(3 * DAY_MS);
  expect(t.backupFolder).toHaveBeenCalledTimes(1);
});

test.each(LEFT_OUT)('M6: a manual run with %s ends the error and keeps its mark', async (_label, summary) => {
  const t = setup();
  await startAndFail(t);
  manual(t, summary);
  expect(t.scheduler.snapshot().states[7].state).toBe('done');
  expect(marks(t)[7]).toMatchObject({ failed: false });
  expect(tooltip(t)).toBe('Cloud Backup');
});

test.each([...FAILED_SUMMARIES, ['signed_out', { state: 'signed_out' }]])(
  'M7: a manual run with %s keeps the error record and the retry',
  async (_label, summary) => {
    const t = setup();
    await startAndFail(t);
    manual(t, summary);
    expect(t.scheduler.snapshot().states[7].state).toBe('error');
    expect(t.emitted(7, 'done')).toEqual([]);
    await flush(30000);
    expect(t.backupFolder).toHaveBeenCalledTimes(2);
  },
);

test('M8: a good manual run with no earlier error emits no record', async () => {
  const t = setup();
  await startAndFinish(t);
  manual(t, CLEAN);
  expect(t.emitted(7, 'done')).toHaveLength(1);
  expect(t.states[t.states.length - 1]).toEqual({ state: 'manual_run' });
});

test('M9: a good manual run during an automatic run leaves its running record', async () => {
  const t = setup();
  t.scheduler.start();
  await flush();
  manual(t, CLEAN);
  expect(t.scheduler.snapshot().states[7].state).toBe('running');
});

// ---- A manual run of a folder that is not linked ----------------------------

test.each([['a failed', FILE_ERROR], ['a left-out', { ...CLEAN, complete: false }]])(
  'M10: %s manual run that ends after the unlink leaves no mark',
  (_label, summary) => {
    const t = setup();
    const done = t.scheduler.trackRun(7);
    delete t.config.folders['7'];
    t.scheduler.removeFolder(7);
    done(summary);
    expect(marks(t)).toEqual({});
    expect(tooltip(t)).toBe('Cloud Backup');
  },
);

test('M11: a good manual run that ends after the unlink emits no record', async () => {
  const t = setup();
  await startAndFail(t);
  const done = t.scheduler.trackRun(7);
  delete t.config.folders['7'];
  const before = t.states.length;
  done(CLEAN);
  expect(t.states).toHaveLength(before);
});

describe('onFolderChange (the change scan hook)', () => {
  test('SC1: a watcher event calls it with the folder id, with automatic backup on', async () => {
    const t = setup();
    t.scheduler.start();
    await flush();
    await finishRun(t);
    t.onFolderChange.mockClear();
    t.watchers[0].listener();
    expect(t.onFolderChange).toHaveBeenCalledTimes(1);
    expect(t.onFolderChange).toHaveBeenCalledWith(7);
  });

  test('SC2: it is called with automatic backup off, and no run starts', async () => {
    const t = setup({ migrated: true, autoBackup: false });
    t.scheduler.start();
    await flush();
    expect(t.watchers).toHaveLength(1);
    t.watchers[0].listener();
    await flush(60000);
    expect(t.onFolderChange).toHaveBeenCalledWith(7);
    expect(t.backupFolder).not.toHaveBeenCalled();
  });

  test('SC3: it is called while the folder runs', async () => {
    const t = setup();
    t.scheduler.start();
    await flush();
    expect(t.runs).toHaveLength(1);
    t.onFolderChange.mockClear();
    t.watchers[0].listener();
    expect(t.onFolderChange).toHaveBeenCalledWith(7);
  });

  test('SC4: it is called while the migration hold is on', async () => {
    const t = setup({ migrated: false, autoBackup: true });
    t.scheduler.start();
    await flush();
    t.watchers[0].listener();
    expect(t.onFolderChange).toHaveBeenCalledWith(7);
  });

  test('SC5: a throwing hook does not stop the debounce or the directory event', async () => {
    const t = setup();
    t.scheduler.start();
    await flush();
    await finishRun(t);
    t.backupFolder.mockClear();
    t.onFolderChange.mockImplementation(() => { throw new Error('boom'); });
    expect(() => t.watchers[0].listener()).not.toThrow();
    expect(t.onFolderChange).toHaveBeenCalledTimes(1);
    await flush(6000);
    expect(t.backupFolder).toHaveBeenCalledWith(7);
    expect(t.events.filter(([channel]) => channel === 'directory-changed').length).toBeGreaterThan(0);
  });

  test('SC6: a scheduler without the dep still works', async () => {
    const config = { serverUrl: 'https://h', account: null, folders: { 7: { localPath: '/r' } },
      autoBackup: true, autoBackupMigrated: true };
    const watchers = [];
    const scheduler = createScheduler({
      getConfig: () => config, getToken: () => 't', backupFolder: jest.fn(() => new Promise(() => {})),
      fs: { watch: jest.fn((root, options, listener) => {
        const w = new EventEmitter(); w.close = jest.fn(); watchers.push({ listener }); return w;
      }) },
    });
    scheduler.start();
    await flush();
    expect(() => watchers[0].listener()).not.toThrow();
  });
});
