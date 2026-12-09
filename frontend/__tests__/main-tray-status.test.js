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
