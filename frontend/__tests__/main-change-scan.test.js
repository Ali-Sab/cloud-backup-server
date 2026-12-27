/** @jest-environment node */

'use strict';

const { createChangeScan, CHANGES_EVENT } = require('../src/main/change-scan');

const T0 = 1700000000000;
const INTERVAL = 300000;

const flush = async (ms = 0) => {
  if (ms > 0) await jest.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

/** Engine whose scans end when the test says so. */
function setup({ linked = [7, 8], busy = [], results = {}, ...extra } = {}) {
  const state = { linked: [...linked], busy: new Set(busy) };
  const pending = [];
  const answers = { ...results };
  const countChanges = jest.fn((id) => {
    if (answers[id] === 'hold') {
      return new Promise((resolve, reject) => pending.push({ id, resolve, reject }));
    }
    return Promise.resolve(answers[id] || { ok: true, changed: 0, outdated: 0, fresh: 1 });
  });
  const send = jest.fn();
  const onResult = jest.fn();
  const scan = createChangeScan({
    engine: { countChanges },
    getLinked: () => state.linked,
    isBusy: (id) => state.busy.has(id),
    send,
    onResult,
    ...extra,
  });
  const ids = () => countChanges.mock.calls.map(([id]) => id);
  return { scan, state, pending, answers, countChanges, send, onResult, ids };
}

const found = (changed, conflicts = 0, serverNewer = 0) => ({
  ok: true, changed, outdated: changed, fresh: 0, conflicts, serverNewer,
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('createChangeScan', () => {
  test('CH1: the event name is folder-changes', () => {
    expect(CHANGES_EVENT).toBe('folder-changes');
  });

  test('CH2: a refresh scans the folder, keeps the counts and reports once', async () => {
    const t = setup({ results: { 7: found(3) } });
    t.scan.refresh(7);
    await flush();
    expect(t.ids()).toEqual([7]);
    expect(t.scan.get(7)).toEqual({ ok: true, changed: 3, conflicts: 0, serverNewer: 0, at: T0 });
    expect(t.scan.snapshot()).toEqual({ 7: { ok: true, changed: 3, conflicts: 0, serverNewer: 0, at: T0 } });
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send).toHaveBeenCalledWith('folder-changes', {
      folderId: 7, ok: true, changed: 3, conflicts: 0, serverNewer: 0, at: T0,
    });
    expect(t.onResult).toHaveBeenCalledTimes(1);
  });

  test('CH2: conflicts and serverNewer flow to the snapshot and the event', async () => {
    const t = setup({ results: { 7: found(1, 2, 3) } });
    t.scan.refresh(7);
    await flush();
    expect(t.scan.get(7)).toEqual({ ok: true, changed: 1, conflicts: 2, serverNewer: 3, at: T0 });
    expect(t.scan.snapshot()[7]).toMatchObject({ conflicts: 2, serverNewer: 3 });
    expect(t.send).toHaveBeenCalledWith('folder-changes', {
      folderId: 7, ok: true, changed: 1, conflicts: 2, serverNewer: 3, at: T0,
    });
  });

  test('CH2: the event carries counts only, never paths or other engine fields', async () => {
    const t = setup({ results: { 7: { ok: true, changed: 1, outdated: 1, fresh: 0, paths: ['secret/a.txt'], code: 'x' } } });
    t.scan.refresh(7);
    await flush();
    expect(Object.keys(t.send.mock.calls[0][1]).sort())
      .toEqual(['at', 'changed', 'conflicts', 'folderId', 'ok', 'serverNewer']);
    expect(JSON.stringify(t.scan.snapshot())).not.toMatch(/secret/);
  });

  test('CH2: a result that is not ok is kept as not ok', async () => {
    const t = setup({ results: { 7: { ok: false, changed: 0, outdated: 0, fresh: 0, code: 'server_unavailable' } } });
    t.scan.refresh(7);
    await flush();
    expect(t.scan.get(7)).toMatchObject({ ok: false });
    expect(t.send).toHaveBeenCalledWith('folder-changes', expect.objectContaining({ folderId: 7, ok: false }));
  });

  test('CH2: a not-ok or failed result zeroes conflicts and serverNewer', async () => {
    const t = setup({
      results: {
        7: { ok: false, changed: 0, conflicts: 4, serverNewer: 5, code: 'server_unavailable' },
        8: found(1, 2, 3),
      },
    });
    t.countChanges.mockImplementationOnce(() => Promise.reject(new Error('disk gone')));
    t.scan.refresh(7);
    t.scan.refresh(8);
    await flush();
    expect(t.scan.get(7)).toEqual({ ok: false, changed: 0, conflicts: 0, serverNewer: 0, at: T0 });
    expect(t.scan.get(8)).toMatchObject({ ok: true, changed: 1, conflicts: 2, serverNewer: 3 });
    expect(t.send).toHaveBeenCalledWith('folder-changes', {
      folderId: 7, ok: false, changed: 0, conflicts: 0, serverNewer: 0, at: T0,
    });
  });

  test('CH2: a folder that was never scanned has no result', () => {
    const t = setup();
    expect(t.scan.get(7)).toBeUndefined();
    expect(t.scan.snapshot()).toEqual({});
  });

  test('CH3: scans run one at a time', async () => {
    const t = setup({ results: { 7: 'hold', 8: 'hold' } });
    t.scan.refresh(7);
    t.scan.refresh(8);
    await flush();
    expect(t.ids()).toEqual([7]);
    t.pending[0].resolve(found(1));
    await flush();
    expect(t.ids()).toEqual([7, 8]);
    t.pending[1].resolve(found(2));
    await flush();
    expect(t.scan.snapshot()).toMatchObject({ 7: { changed: 1 }, 8: { changed: 2 } });
    expect(t.send).toHaveBeenCalledTimes(2);
    expect(t.onResult).toHaveBeenCalledTimes(2);
  });

  test('CH3: refreshes for a folder that waits are coalesced into one scan', async () => {
    const t = setup({ results: { 8: 'hold' } });
    t.scan.refresh(8);
    await flush();
    t.scan.refresh(7);
    t.scan.refresh(7);
    t.scan.refresh(7);
    t.pending[0].resolve(found(0));
    await flush();
    expect(t.ids()).toEqual([8, 7]);
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  test('CH4: a busy folder is not scanned and keeps its old result', async () => {
    const t = setup({ results: { 7: found(2) } });
    t.scan.refresh(7);
    await flush();
    t.countChanges.mockClear();
    t.send.mockClear();
    t.onResult.mockClear();
    t.state.busy.add(7);
    t.scan.refresh(7);
    await flush();
    expect(t.countChanges).not.toHaveBeenCalled();
    expect(t.scan.get(7)).toMatchObject({ ok: true, changed: 2 });
    expect(t.send).not.toHaveBeenCalled();
    expect(t.onResult).not.toHaveBeenCalled();
    t.state.busy.delete(7);
    t.scan.refresh(7);
    await flush();
    expect(t.ids()).toEqual([7]);
  });

  test('CH4: a folder that became busy while it waited in the queue is skipped', async () => {
    const t = setup({ results: { 8: 'hold' } });
    t.scan.refresh(8);
    await flush();
    t.scan.refresh(7);
    t.state.busy.add(7);
    t.pending[0].resolve(found(0));
    await flush();
    expect(t.ids()).toEqual([8]);
  });

  test('CH4: a folder that is not linked is not scanned', async () => {
    const t = setup({ linked: [7] });
    t.scan.refresh(99);
    await flush();
    expect(t.countChanges).not.toHaveBeenCalled();
    expect(t.scan.snapshot()).toEqual({});
  });

  test('CH5: refreshAll scans every linked folder that is free', async () => {
    const t = setup({ linked: [7, 8, 9], busy: [8] });
    t.scan.refreshAll();
    await flush();
    expect(t.ids().sort()).toEqual([7, 9]);
  });

  test('CH5: refreshAll with maxAgeMs skips a folder whose result is younger', async () => {
    const t = setup({ results: { 7: found(1), 8: found(0) } });
    t.scan.refresh(7);
    await flush();
    await flush(10000);
    t.countChanges.mockClear();

    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    // 7 is 10 s old: skipped. 8 was never scanned: scanned.
    expect(t.ids()).toEqual([8]);

    t.countChanges.mockClear();
    await flush(15000);
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    // 7 is 25 s old now, 8 is 15 s old.
    expect(t.ids()).toEqual([7]);
  });

  test('CH5: refreshAll with no age limit scans a fresh result again', async () => {
    const t = setup({ linked: [7] });
    t.scan.refresh(7);
    await flush();
    t.scan.refreshAll();
    await flush();
    expect(t.ids()).toEqual([7, 7]);
  });

  test('CH5: refreshAll with a limit still rescans a failed result', async () => {
    const t = setup({ linked: [7], results: { 7: { ok: false, changed: 0, outdated: 0, fresh: 0 } } });
    t.scan.refresh(7);
    await flush();
    t.answers[7] = found(1);
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7, 7]);
    expect(t.scan.get(7)).toMatchObject({ ok: true, changed: 1 });
  });

  test('CH6: noteChange waits 2 seconds after the last change of a folder', async () => {
    const t = setup();
    t.scan.noteChange(7);
    await flush(1000);
    t.scan.noteChange(7);
    await flush(1000);
    t.scan.noteChange(7);
    await flush(1999);
    expect(t.countChanges).not.toHaveBeenCalled();
    await flush(1);
    expect(t.ids()).toEqual([7]);
    await flush(10000);
    expect(t.ids()).toEqual([7]);
  });

  test('CH6: each folder has its own debounce', async () => {
    const t = setup();
    t.scan.noteChange(7);
    await flush(1500);
    t.scan.noteChange(8);
    await flush(500);
    expect(t.ids()).toEqual([7]);
    await flush(1500);
    expect(t.ids()).toEqual([7, 8]);
  });

  test('CH6: a change in a busy folder starts no scan', async () => {
    const t = setup({ busy: [7] });
    t.scan.noteChange(7);
    await flush(5000);
    expect(t.countChanges).not.toHaveBeenCalled();
  });

  test('CH7: start scans every 5 minutes and stop ends it', async () => {
    const t = setup({ linked: [7] });
    t.scan.start();
    await flush(INTERVAL - 1);
    expect(t.countChanges).not.toHaveBeenCalled();
    await flush(1);
    expect(t.ids()).toEqual([7]);
    await flush(INTERVAL);
    expect(t.ids()).toEqual([7, 7]);
    t.scan.stop();
    await flush(INTERVAL * 3);
    expect(t.ids()).toEqual([7, 7]);
  });

  test('CH7: start can run again after stop, and intervalMs is honoured', async () => {
    const t = setup({ linked: [7], intervalMs: 1000 });
    t.scan.start();
    await flush(1000);
    expect(t.ids()).toEqual([7]);
    t.scan.stop();
    t.scan.start();
    await flush(1000);
    expect(t.ids()).toEqual([7, 7]);
    t.scan.stop();
  });

  test('CH7: stop does not drop the results', async () => {
    const t = setup({ linked: [7], results: { 7: found(2) } });
    t.scan.refresh(7);
    await flush();
    t.scan.start();
    t.scan.stop();
    expect(t.scan.get(7)).toMatchObject({ changed: 2 });
  });

  test('CH8: reset clears the results', async () => {
    const t = setup({ results: { 7: found(2) } });
    t.scan.refresh(7);
    await flush();
    t.scan.reset();
    expect(t.scan.get(7)).toBeUndefined();
    expect(t.scan.snapshot()).toEqual({});
  });

  test('CH8: reset discards a scan that is still running', async () => {
    const t = setup({ results: { 7: 'hold' } });
    t.scan.refresh(7);
    await flush();
    t.scan.reset();
    t.pending[0].resolve(found(5));
    await flush();
    expect(t.scan.get(7)).toBeUndefined();
    expect(t.scan.snapshot()).toEqual({});
    expect(t.send).not.toHaveBeenCalled();
    expect(t.onResult).not.toHaveBeenCalled();
  });

  test('CH8: a scan after reset is kept', async () => {
    const t = setup({ results: { 7: 'hold' } });
    t.scan.refresh(7);
    await flush();
    t.scan.reset();
    t.pending[0].resolve(found(5));
    await flush();
    t.answers[7] = found(1);
    t.scan.refresh(7);
    await flush();
    expect(t.scan.get(7)).toMatchObject({ ok: true, changed: 1 });
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  test('CH8: reset drops a scan that waits in the queue', async () => {
    const t = setup({ results: { 8: 'hold' } });
    t.scan.refresh(8);
    await flush();
    t.scan.refresh(7);
    t.scan.reset();
    t.pending[0].resolve(found(0));
    await flush();
    expect(t.ids()).toEqual([8]);
    expect(t.send).not.toHaveBeenCalled();
  });

  test('CH8: reset cancels a pending file-change debounce', async () => {
    const t = setup();
    t.scan.noteChange(7);
    t.scan.reset();
    await flush(5000);
    expect(t.countChanges).not.toHaveBeenCalled();
  });

  test('CH9: a folder that is unlinked during its scan drops the result', async () => {
    const t = setup({ results: { 7: 'hold' } });
    t.scan.refresh(7);
    await flush();
    t.state.linked = [8];
    t.pending[0].resolve(found(4));
    await flush();
    expect(t.scan.get(7)).toBeUndefined();
    expect(t.send).not.toHaveBeenCalled();
  });

  test('CH10: an engine that rejects gives ok:false and the queue goes on', async () => {
    const t = setup();
    t.countChanges.mockImplementationOnce(() => Promise.reject(new Error('disk gone')));
    t.scan.refresh(7);
    t.scan.refresh(8);
    await flush();
    expect(t.scan.get(7)).toMatchObject({ ok: false });
    expect(t.scan.get(8)).toMatchObject({ ok: true, changed: 0 });
    expect(t.send).toHaveBeenCalledWith('folder-changes', expect.objectContaining({ folderId: 7, ok: false }));
    expect(t.send).toHaveBeenCalledTimes(2);
    expect(t.onResult).toHaveBeenCalledTimes(2);
  });

  test('CH10: an engine that throws at once gives ok:false', async () => {
    const t = setup({ linked: [7] });
    t.countChanges.mockImplementationOnce(() => { throw new Error('sync'); });
    t.scan.refresh(7);
    await flush();
    expect(t.scan.get(7)).toMatchObject({ ok: false });
  });

  test('CH10: the error text is not kept in the result or the event', async () => {
    const t = setup({ linked: [7] });
    t.countChanges.mockImplementationOnce(() => Promise.reject(new Error('/home/u/secret/file.txt')));
    t.scan.refresh(7);
    await flush();
    expect(JSON.stringify(t.scan.snapshot())).not.toMatch(/secret/);
    expect(JSON.stringify(t.send.mock.calls)).not.toMatch(/secret/);
  });

  test('CH10: a send that throws does not stop the queue', async () => {
    const t = setup();
    t.send.mockImplementationOnce(() => { throw new Error('window gone'); });
    t.scan.refresh(7);
    t.scan.refresh(8);
    await flush();
    expect(t.ids()).toEqual([7, 8]);
    expect(t.scan.get(8)).toBeDefined();
  });

  test('CH10: a rejected scan raises no unhandled rejection', async () => {
    jest.useRealTimers();
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const t = setup({ linked: [7, 8] });
      t.countChanges.mockImplementation(() => Promise.reject(new Error('boom')));
      t.scan.refresh(7);
      t.scan.refreshAll();
      t.scan.noteChange(8);
      await new Promise((resolve) => setTimeout(resolve, 2300));
      await new Promise((resolve) => setImmediate(resolve));
      expect(t.countChanges).toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

// ---------------------------------------------------------------------------
// Review round 1: max wait, age limit, unlink and a new root
// ---------------------------------------------------------------------------

describe('noteChange maximum wait', () => {
  test('CW1: a steady stream of changes still scans 10 seconds after the first', async () => {
    const t = setup();
    // One change every 1 s: the 2 s debounce alone would never fire.
    for (let i = 0; i < 9; i += 1) {
      t.scan.noteChange(7);
      await flush(1000);
    }
    expect(t.countChanges).not.toHaveBeenCalled();
    t.scan.noteChange(7); // 9 s after the first
    await flush(999);
    expect(t.countChanges).not.toHaveBeenCalled();
    await flush(1); // 10 s after the first
    expect(t.ids()).toEqual([7]);
  });

  test('CW1: the wait never passes 10 seconds, however late the last event comes', async () => {
    const t = setup();
    t.scan.noteChange(7);
    await flush(1900);
    t.scan.noteChange(7);
    await flush(1900);
    t.scan.noteChange(7);
    await flush(1900);
    t.scan.noteChange(7);
    await flush(1900);
    t.scan.noteChange(7);
    await flush(1900); // 9.5 s since the first
    t.scan.noteChange(7);
    await flush(499);
    expect(t.countChanges).not.toHaveBeenCalled();
    await flush(1);
    expect(t.ids()).toEqual([7]);
  });

  test('CW1: after the scan the next change starts a new 10 second window', async () => {
    const t = setup();
    t.scan.noteChange(7);
    await flush(2000);
    expect(t.ids()).toEqual([7]);
    for (let i = 0; i < 6; i += 1) {
      t.scan.noteChange(7);
      await flush(1000);
    }
    // 6 s into the new window and the stream goes on: still waiting.
    expect(t.ids()).toEqual([7]);
    await flush(2000);
    expect(t.ids()).toEqual([7, 7]);
  });

  test('CW1: the max wait is per folder', async () => {
    const t = setup();
    t.scan.noteChange(7);
    for (let i = 0; i < 4; i += 1) {
      await flush(1500);
      t.scan.noteChange(8);
    }
    expect(t.ids()).toEqual([7]);
    await flush(2000);
    expect(t.ids()).toEqual([7, 8]);
  });

  test('CW1: reset forgets the first-event time', async () => {
    const t = setup();
    t.scan.noteChange(7);
    await flush(1500);
    t.scan.reset();
    await flush(8000);
    t.scan.noteChange(7);
    await flush(1999);
    expect(t.countChanges).not.toHaveBeenCalled();
    await flush(1);
    expect(t.ids()).toEqual([7]);
  });
});

describe('refreshAll age limit', () => {
  test('CA1: a missing or null limit rescans every folder', async () => {
    const t = setup({ linked: [7] });
    t.scan.refresh(7);
    await flush();
    t.scan.refreshAll({ maxAgeMs: null });
    await flush();
    t.scan.refreshAll({ maxAgeMs: undefined });
    await flush();
    t.scan.refreshAll({});
    await flush();
    expect(t.ids()).toEqual([7, 7, 7, 7]);
  });

  test('CA1: a result of 19.9 s is kept and one of 20 s is scanned again', async () => {
    const t = setup({ linked: [7] });
    t.scan.refresh(7);
    await flush();
    await flush(19999);
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7]);
    await flush(1);
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7, 7]);
  });

  test('CA1: refresh of one folder always scans, however fresh the result', async () => {
    const t = setup({ linked: [7] });
    t.scan.refresh(7);
    await flush();
    t.scan.refresh(7);
    await flush();
    expect(t.ids()).toEqual([7, 7]);
  });
});

describe('unlink and a new root', () => {
  const rootsOf = (map) => (id) => (id in map ? map[id] : null);

  test('CU1: a folder that is unlinked loses its result at the next refresh', async () => {
    const t = setup({ results: { 7: found(2), 8: found(1) } });
    t.scan.refreshAll();
    await flush();
    expect(Object.keys(t.scan.snapshot()).sort()).toEqual(['7', '8']);
    t.state.linked = [8];
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.scan.get(7)).toBeUndefined();
    expect(Object.keys(t.scan.snapshot())).toEqual(['8']);
  });

  test('CU1: a folder that is unlinked and linked again is scanned, not shown from the old result', async () => {
    const t = setup({ linked: [7], results: { 7: found(5) } });
    t.scan.refresh(7);
    await flush();
    t.state.linked = [];
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    t.state.linked = [7];
    t.answers[7] = found(0);
    t.countChanges.mockClear();
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7]);
    expect(t.scan.get(7)).toMatchObject({ ok: true, changed: 0 });
  });

  test('CU1: an unlinked folder is not in the snapshot even before any refresh', async () => {
    const t = setup({ results: { 7: found(2), 8: found(1) } });
    t.scan.refreshAll();
    await flush();
    t.state.linked = [8];
    expect(t.scan.snapshot()[7]).toBeUndefined();
    expect(t.scan.get(7)).toBeUndefined();
  });

  test('CU2: a new root is scanned again inside the age limit', async () => {
    const roots = { 7: '/a' };
    const t = setup({ linked: [7], getRoot: (id) => roots[id] });
    t.scan.refresh(7);
    await flush();
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7]);
    roots[7] = '/b';
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7, 7]);
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7, 7]);
  });

  test('CU2: a root that changes during the scan voids that result', async () => {
    const roots = { 7: '/a' };
    const t = setup({ linked: [7], getRoot: (id) => roots[id], results: { 7: 'hold' } });
    t.scan.refresh(7);
    await flush();
    roots[7] = '/b';
    t.pending[0].resolve(found(9));
    await flush();
    expect(t.scan.get(7)).toBeUndefined();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.onResult).not.toHaveBeenCalled();
  });

  test('CU2: a root that stays the same keeps the age limit working', async () => {
    const t = setup({ linked: [7, 8], getRoot: rootsOf({ 7: '/a', 8: '/b' }) });
    t.scan.refreshAll();
    await flush();
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([7, 8]);
  });

  test('CU2: a failed result is also scanned again after a new root', async () => {
    const roots = { 7: '/a' };
    const t = setup({ linked: [7], getRoot: (id) => roots[id] });
    t.scan.refresh(7);
    await flush();
    roots[7] = '/b';
    t.scan.refresh(7);
    await flush();
    expect(t.scan.get(7)).toBeDefined();
    expect(t.ids()).toEqual([7, 7]);
  });
});

describe('a blocked folder', () => {
  test('CB1: a busy folder in refreshAll does not delay the folders after it', async () => {
    const t = setup({ linked: [7, 8, 9], busy: [7], results: { 8: found(1), 9: found(2) } });
    t.scan.refreshAll();
    await flush();
    expect(t.ids()).toEqual([8, 9]);
    expect(t.scan.get(9)).toMatchObject({ ok: true, changed: 2 });
  });

  test('CB1: a folder that turns busy later is scanned once it is free again', async () => {
    const t = setup({ linked: [7, 8] });
    t.state.busy.add(7);
    t.scan.refreshAll();
    await flush();
    expect(t.ids()).toEqual([8]);
    t.state.busy.delete(7);
    t.scan.refreshAll({ maxAgeMs: 20000 });
    await flush();
    expect(t.ids()).toEqual([8, 7]);
  });
});

