'use strict';

const {
  formatClock, progressText, folderLiveLine, trayTooltipText, folderAgeWord,
} = require('../src/renderer/folder-state-text');

describe('progressText', () => {
  test('maps each engine phase to its pinned text', () => {
    expect(progressText({ phase: 'scanning' })).toBe('Scanning…');
    expect(progressText({ phase: 'hashing', done: 3, total: 12 })).toBe('Checking files · 3 / 12');
    expect(progressText({ phase: 'uploading', done: 3, total: 12 })).toBe('Backing up · 3 / 12 uploaded');
  });

  test('returns null for an unknown phase, missing progress or garbage', () => {
    expect(progressText({ phase: 'done' })).toBeNull();
    expect(progressText(null)).toBeNull();
    expect(progressText(undefined)).toBeNull();
    expect(progressText('scanning')).toBeNull();
    expect(progressText({})).toBeNull();
  });

  test('missing or non-numeric counts become 0', () => {
    expect(progressText({ phase: 'uploading' })).toBe('Backing up · 0 / 0 uploaded');
    expect(progressText({ phase: 'hashing', done: '3', total: null })).toBe('Checking files · 3 / 0');
  });
});

describe('folderLiveLine', () => {
  test('queued, running and done', () => {
    expect(folderLiveLine({ state: 'queued' })).toBe('Waiting to back up');
    expect(folderLiveLine({ state: 'running' })).toBe('Backing up');
    expect(folderLiveLine({ state: 'running' }, { phase: 'scanning' })).toBe('Scanning…');
    expect(folderLiveLine({ state: 'running' }, { phase: 'hashing', done: 3, total: 12 }))
      .toBe('Checking files · 3 / 12');
    expect(folderLiveLine({ state: 'running' }, { phase: 'uploading', done: 0, total: 1 }))
      .toBe('Backing up · 0 / 1 uploaded');
    expect(folderLiveLine({ state: 'done', at: 123 })).toBeNull();
    expect(folderLiveLine({ state: 'done' })).toBeNull();
  });

  test('error names a retry time when it has one', () => {
    const retryAt = Date.UTC(2026, 0, 1, 14, 32);
    expect(folderLiveLine({ state: 'error', retryAt }))
      .toBe('Backup failed · retrying at ' + formatClock(retryAt));
    expect(folderLiveLine({ state: 'error' })).toBe('Backup failed');
  });

  test('paused reports its reason', () => {
    expect(folderLiveLine({ state: 'paused', reason: 'signed_out' })).toBe('Paused · signed out');
    expect(folderLiveLine({ state: 'paused', reason: 'auth_unavailable' }))
      .toBe('Paused · cannot check sign-in');
    const retryAt = Date.UTC(2026, 0, 1, 14, 32);
    expect(folderLiveLine({ state: 'paused', reason: 'auth_unavailable', retryAt }))
      .toBe('Paused · cannot check sign-in · retrying at ' + formatClock(retryAt));
    expect(folderLiveLine({ state: 'paused', reason: 'other' })).toBe('Paused');
    expect(folderLiveLine({ state: 'paused' })).toBe('Paused');
  });

  test('watch_failed carries no clock even with a stray retryAt', () => {
    expect(folderLiveLine({ state: 'watch_failed' }))
      .toBe('Watching this folder failed · retrying');
    expect(folderLiveLine({ state: 'watch_failed', retryAt: 123 }))
      .toBe('Watching this folder failed · retrying');
  });

  test('idle and dropped states render nothing', () => {
    expect(folderLiveLine({ state: 'idle' })).toBeNull();
    expect(folderLiveLine({ state: 'not_linked' })).toBeNull();
    expect(folderLiveLine({ state: 'folder_deleted' })).toBeNull();
    expect(folderLiveLine({ state: 'folder_in_bin' })).toBeNull();
  });

  test('an unknown state and a missing or garbage record render nothing', () => {
    expect(folderLiveLine({ state: 'something_new' })).toBeNull();
    expect(folderLiveLine(null)).toBeNull();
    expect(folderLiveLine(undefined)).toBeNull();
    expect(folderLiveLine({})).toBeNull();
    expect(folderLiveLine({ state: 7 })).toBeNull();
  });
});

describe('trayTooltipText', () => {
  const nameOf = (id) => ({ 7: 'Documents', 8: 'Projects' }[id] || '');

  test('running beats everything and is pluralised', () => {
    expect(trayTooltipText({ running: [7] })).toBe('Backing up 1 folder');
    expect(trayTooltipText({ running: [7, 8], queued: [9] })).toBe('Backing up 2 folders');
  });

  test('queued says how many folders wait', () => {
    expect(trayTooltipText({ running: [], queued: [7] })).toBe('Waiting to back up 1 folder');
    expect(trayTooltipText({ running: [], queued: [7, 8] })).toBe('Waiting to back up 2 folders');
  });

  test('the most recent error names its folder', () => {
    const snapshot = {
      states: {
        7: { folderId: 7, state: 'error', at: 1 },
        8: { folderId: 8, state: 'error', at: 2 },
      },
    };
    expect(trayTooltipText(snapshot, nameOf)).toBe('Last error in Projects');
    expect(trayTooltipText({ states: { 7: { folderId: 7, state: 'error', at: 1 } } }))
      .toBe('Last error in a folder');
  });

  test('error beats paused and paused reports its reason', () => {
    const base = {
      states: {
        7: { folderId: 7, state: 'paused', reason: 'signed_out' },
        8: { folderId: 8, state: 'error', at: 1 },
      },
    };
    expect(trayTooltipText(base, nameOf)).toBe('Last error in Projects');
    expect(trayTooltipText({ states: { 7: { state: 'paused', reason: 'signed_out' } } }))
      .toBe('Backup paused · signed out');
    expect(trayTooltipText({ states: { 7: { state: 'paused', reason: 'auth_unavailable' } } }))
      .toBe('Backup paused · cannot check sign-in');
    expect(trayTooltipText({ states: { 7: { state: 'paused' } } })).toBe('Backup paused');
  });

  test('paused beats watch failed, and watch failed names its folder', () => {
    expect(trayTooltipText({
      states: {
        7: { state: 'paused', reason: 'signed_out' },
        8: { folderId: 8, state: 'watch_failed', at: 2 },
      },
    }, nameOf)).toBe('Backup paused · signed out');
    expect(trayTooltipText({ states: { 7: { folderId: 7, state: 'watch_failed' } } }, nameOf))
      .toBe('Watching Documents failed · retrying');
  });

  test('auto-backup off shows only while started and disabled', () => {
    expect(trayTooltipText({ started: true, enabled: false })).toBe('Auto-backup off');
    expect(trayTooltipText({ started: false, enabled: false })).toBe('Cloud Backup');
    // A stopped scheduler with a stale queue does not claim it is off.
    expect(trayTooltipText({ started: false, enabled: false, queued: [7] }))
      .toBe('Waiting to back up 1 folder');
  });

  test('all linked folders done is up to date, a missing record is not', () => {
    expect(trayTooltipText({
      linked: [7, 8],
      states: { 7: { state: 'done' }, 8: { state: 'done' } },
    })).toBe('All folders up to date');
    expect(trayTooltipText({
      linked: [7, 8],
      states: { 7: { state: 'done' } },
    })).toBe('Cloud Backup');
    // An idle record is not done.
    expect(trayTooltipText({
      linked: [7],
      states: { 7: { state: 'idle' } },
    })).toBe('Cloud Backup');
  });

  test('an empty or missing snapshot is the app name', () => {
    expect(trayTooltipText(null)).toBe('Cloud Backup');
    expect(trayTooltipText(undefined)).toBe('Cloud Backup');
    expect(trayTooltipText({})).toBe('Cloud Backup');
    expect(trayTooltipText({ linked: [] })).toBe('Cloud Backup');
  });
});

describe('folderAgeWord', () => {
  test('each age state maps to the word the card shows', () => {
    expect(folderAgeWord('green')).toBe('Backed up recently');
    expect(folderAgeWord('amber')).toBe('Backup is more than 24 hours old');
    expect(folderAgeWord('red')).toBe('Never backed up');
  });

  test('an unknown state is null, never a passthrough', () => {
    expect(folderAgeWord('blue')).toBeNull();
    expect(folderAgeWord('')).toBeNull();
    expect(folderAgeWord(null)).toBeNull();
    expect(folderAgeWord(undefined)).toBeNull();
    expect(folderAgeWord({})).toBeNull();
  });
});
