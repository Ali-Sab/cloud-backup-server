/** @jest-environment node */

'use strict';

const { createTrayStatus } = require('../src/main/tray-status');

const nameOf = (id) => (id === 7 ? 'Documents' : '');

function make(overrides = {}) {
  const applied = [];
  const deps = {
    getSnapshot: () => ({ running: [7, 8] }),
    nameOf,
    applyTooltip: (text) => applied.push(text),
    ...overrides,
  };
  return { status: createTrayStatus(deps), applied };
}

test('update applies the running text and text() returns it', () => {
  const { status, applied } = make();
  expect(status.update()).toBe('Backing up 2 folders');
  expect(applied).toEqual(['Backing up 2 folders']);
  expect(status.text()).toBe('Backing up 2 folders');
});

test('a throwing getSnapshot falls back to the app name', () => {
  const { status, applied } = make({
    getSnapshot: () => { throw new Error('no scheduler'); },
  });
  expect(status.update()).toBe('Cloud Backup');
  expect(applied).toEqual(['Cloud Backup']);
});

test('a throwing applyTooltip survives and text() still returns the value', () => {
  const { status } = make({
    applyTooltip: () => { throw new Error('no tray host'); },
  });
  expect(() => status.update()).not.toThrow();
  expect(status.text()).toBe('Backing up 2 folders');
});

test('a null snapshot is the app name', () => {
  const { status, applied } = make({ getSnapshot: () => null });
  expect(status.update()).toBe('Cloud Backup');
  expect(applied).toEqual(['Cloud Backup']);
});

test('the name comes from nameOf for an error record', () => {
  const { status } = make({
    getSnapshot: () => ({
      running: [], states: { 7: { folderId: 7, state: 'error', at: 1 } },
    }),
  });
  expect(status.update()).toBe('Last error in Documents');
});

test('a conflict in a done folder gives the decision tooltip', () => {
  const { status, applied } = make({
    getSnapshot: () => ({
      running: [],
      linked: [7],
      states: { 7: { state: 'done' } },
      changes: { 7: { ok: true, changed: 0, conflicts: 1, serverNewer: 0 } },
    }),
  });
  expect(status.update()).toBe('1 file needs a decision');
  expect(applied).toEqual(['1 file needs a decision']);
});

test('changes with conflicts and newer versions sum into the decision tooltip', () => {
  const { status } = make({
    getSnapshot: () => ({
      running: [],
      linked: [7],
      states: { 7: { state: 'done' } },
      changes: { 7: { ok: true, changed: 0, conflicts: 2, serverNewer: 3 } },
    }),
  });
  expect(status.update()).toBe('5 files need a decision');
});
