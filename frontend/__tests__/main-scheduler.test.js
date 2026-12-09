/** @jest-environment node */

'use strict';

const { EventEmitter } = require('events');
const { createScheduler, DEFAULTS } = require('../src/main/scheduler');
const { createTrayStatus } = require('../src/main/tray-status');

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
  const scheduler = createScheduler({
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
    config, watchers, fs, runs, backupFolder, events, states, emitted, scheduler, cancelAll,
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
