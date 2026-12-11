'use strict';

const {
  formatClock, progressText, folderLiveLine, trayTooltipText, folderCardStatus, overallStatus,
  liveDetail,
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

  const allDone = (unclean, extra) => ({
    linked: [7, 8], states: { 7: { state: 'done' }, 8: { state: 'done' } }, unclean, ...extra,
  });

  test('a failed mark is an error, also when the record says done or there is none', () => {
    const unclean = { 8: { failed: true, at: 1 } };
    expect(trayTooltipText(allDone(unclean), nameOf)).toBe('Last error in Projects');
    expect(trayTooltipText({ unclean }, nameOf)).toBe('Last error in Projects');
  });

  test('the most recent failure wins between marks and error records', () => {
    expect(trayTooltipText({
      unclean: { 7: { failed: true, at: 5 }, 8: { failed: true, at: 3 } },
    }, nameOf)).toBe('Last error in Documents');
    const states = { 8: { folderId: 8, state: 'error', at: 4 } };
    expect(trayTooltipText({ states, unclean: { 7: { failed: true, at: 5 } } }, nameOf))
      .toBe('Last error in Documents');
    expect(trayTooltipText({ states, unclean: { 7: { failed: true, at: 3 } } }, nameOf))
      .toBe('Last error in Projects');
  });

  test('left-out files are no error and never up to date', () => {
    expect(trayTooltipText(allDone({ 7: { failed: false, at: 1 } }), nameOf)).toBe('Cloud Backup');
    expect(trayTooltipText(allDone({}), nameOf)).toBe('All folders up to date');
  });

  test('running, auto-backup off and queued still come before a failed mark', () => {
    const unclean = { 7: { failed: true, at: 1 } };
    expect(trayTooltipText({ unclean, running: [8] })).toBe('Backing up 1 folder');
    expect(trayTooltipText({ unclean, started: true, enabled: false })).toBe('Auto-backup off');
    expect(trayTooltipText({ unclean, queued: [8] })).toBe('Waiting to back up 1 folder');
  });

  test('an empty or missing snapshot is the app name', () => {
    expect(trayTooltipText(null)).toBe('Cloud Backup');
    expect(trayTooltipText(undefined)).toBe('Cloud Backup');
    expect(trayTooltipText({})).toBe('Cloud Backup');
    expect(trayTooltipText({ linked: [] })).toBe('Cloud Backup');
  });
});

const NOW = Date.UTC(2026, 5, 15, 12, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STALE = 7 * DAY;

const serverFolder = (checkedAgo, uploadAgo, extra) => ({
  id: 1,
  name: 'Docs',
  missing_count: 0,
  last_checked_at: checkedAgo === null ? null : NOW - checkedAgo,
  last_backup_at: uploadAgo === null ? null : NOW - uploadAgo,
  ...extra,
});
const status = (text, tone) => ({ text, tone });
const UP_TO_DATE = status('Up to date', 'ok');
const NOTHING = status('Nothing backed up yet', 'warn');

describe('folderCardStatus from the server data', () => {
  test.each([
    ['a check moments ago', 0, 0, UP_TO_DATE],
    ['a recent check of an unchanged folder with an old upload', HOUR, 90 * DAY, UP_TO_DATE],
    ['a recent check of an empty folder', HOUR, null, UP_TO_DATE],
    ['a check exactly 7 days old', STALE, null, UP_TO_DATE],
    ['an upload moments ago, never checked', null, 20 * SECOND, status('Last upload just now', 'info')],
    ['an upload 1 minute ago', null, MINUTE, status('Last upload 1 minute ago', 'info')],
    ['an upload 59 minutes ago', null, 59 * MINUTE, status('Last upload 59 minutes ago', 'info')],
    ['an upload 1 hour ago', null, HOUR, status('Last upload 1 hour ago', 'info')],
    ['an upload 23 hours ago', null, 23 * HOUR, status('Last upload 23 hours ago', 'info')],
    ['an upload 1 day ago', null, DAY, status('Last upload 1 day ago', 'info')],
    ['an upload 3 days ago', null, 3 * DAY, status('Last upload 3 days ago', 'info')],
    ['an upload exactly 7 days old', null, STALE, status('Last upload 7 days ago', 'info')],
    ['an upload just over 7 days old', null, STALE + 1, status('Last upload 7 days ago', 'warn')],
    ['an upload 10 days old', null, 10 * DAY, status('Last upload 10 days ago', 'warn')],
    ['a check just over 7 days old and a recent upload', STALE + 1, 2 * DAY,
      status('Last upload 2 days ago', 'info')],
    ['an old check and an old upload', 8 * DAY, 30 * DAY, status('Last upload 30 days ago', 'warn')],
    ['an old check and no upload', 8 * DAY, null, NOTHING],
    ['neither', null, null, NOTHING],
  ])('%s', (_label, checkedAgo, uploadAgo, expected) => {
    expect(folderCardStatus(serverFolder(checkedAgo, uploadAgo), undefined, NOW)).toEqual(expected);
  });

  test('a server without last_checked_at falls back to the upload time', () => {
    expect(folderCardStatus({ id: 1, last_backup_at: NOW - 2 * HOUR }, null, NOW))
      .toEqual(status('Last upload 2 hours ago', 'info'));
    expect(folderCardStatus({ id: 1, last_backup_at: null }, null, NOW)).toEqual(NOTHING);
  });

  test('a recent upload with no clean check never says Up to date or Checked', () => {
    for (const ago of [0, HOUR, DAY, STALE]) {
      const out = folderCardStatus(serverFolder(null, ago), { state: 'done' }, NOW);
      expect(out.tone).toBe('info');
      expect(out.text).toMatch(/^Last upload /);
    }
  });

  test('missing items do not change the status', () => {
    expect(folderCardStatus(serverFolder(HOUR, HOUR, { missing_count: 5 }), null, NOW))
      .toEqual(UP_TO_DATE);
  });
});

describe('folderCardStatus with a scheduler record', () => {
  const checked = serverFolder(HOUR, HOUR);
  const never = serverFolder(null, null);

  test.each([
    ['error', status('Backup failed', 'bad')],
    ['watch_failed', status('Backup failed', 'bad')],
    ['paused', status('Backup paused', 'warn')],
    ['running', status('Backing up', 'busy')],
    ['queued', status('Waiting to back up', 'busy')],
  ])('%s wins over the server data', (state, expected) => {
    expect(folderCardStatus(checked, { state }, NOW)).toEqual(expected);
    expect(folderCardStatus(never, { state }, NOW)).toEqual(expected);
  });

  test.each([
    ['done', { state: 'done' }],
    ['idle', { state: 'idle' }],
    ['an unknown state', { state: 'something_new' }],
    ['a null record', null],
    ['no record', undefined],
  ])('%s leaves the server data', (_label, record) => {
    expect(folderCardStatus(checked, record, NOW)).toEqual(UP_TO_DATE);
    expect(folderCardStatus(never, record, NOW)).toEqual(NOTHING);
  });
});

// A folder that can change unseen only says when it was checked.
describe('folderCardStatus for a folder that is not watched', () => {
  const checkedAgo = (ago, extra) => serverFolder(ago, ago, extra);

  test.each([
    ['not linked on this PC', { path: null }, true],
    ['not linked and auto-backup off', { path: null }, false],
    ['auto-backup off', { path: '/home/u/Docs' }, false],
  ])('%s: a recent check is never ok', (_label, extra, autoBackup) => {
    for (const [ago, words] of [
      [0, 'Checked just now'], [3 * HOUR, 'Checked 3 hours ago'], [STALE, 'Checked 7 days ago'],
    ]) {
      expect(folderCardStatus(checkedAgo(ago, extra), undefined, NOW, autoBackup))
        .toEqual(status(words, 'info'));
      expect(folderCardStatus(checkedAgo(ago, extra), { state: 'done' }, NOW, autoBackup))
        .toEqual(status(words, 'info'));
    }
  });

  test.each([true, undefined])('a linked folder is up to date when auto-backup is %s', (autoBackup) => {
    expect(folderCardStatus(checkedAgo(HOUR, { path: '/home/u/Docs' }), undefined, NOW, autoBackup))
      .toEqual(UP_TO_DATE);
  });

  test('a failed run and the old-age words still win', () => {
    expect(folderCardStatus(checkedAgo(HOUR, { path: null }), { state: 'error' }, NOW, false))
      .toEqual(status('Backup failed', 'bad'));
    expect(folderCardStatus(serverFolder(null, 10 * DAY, { path: null }), undefined, NOW, false))
      .toEqual(status('Last upload 10 days ago', 'warn'));
  });
});

describe('liveDetail', () => {
  test.each([
    ['Backing up', 'Backing up', null],
    ['Waiting to back up', 'Waiting to back up', null],
    ['Backup failed', 'Backup failed', null],
    ['Paused', 'Backup paused', null],
    ['Backing up · 3 / 12 uploaded', 'Backing up', '3 / 12 uploaded'],
    ['Backup failed · retrying at 14:32', 'Backup failed', 'Retrying at 14:32'],
    ['Paused · signed out', 'Backup paused', 'Signed out'],
    ['Paused · cannot check sign-in · retrying at 14:32', 'Backup paused',
      'Cannot check sign-in · retrying at 14:32'],
    ['Scanning…', 'Backing up', 'Scanning…'],
    ['Checking files · 3 / 12', 'Backing up', 'Checking files · 3 / 12'],
    ['Watching this folder failed · retrying', 'Backup failed', 'Watching this folder failed · retrying'],
  ])('line %j under status %j', (line, words, expected) => {
    expect(liveDetail(line, words)).toBe(expected);
  });

  test('no line gives no detail', () => {
    expect(liveDetail(null, 'Up to date')).toBeNull();
    expect(liveDetail('', 'Up to date')).toBeNull();
  });
});

describe('overallStatus', () => {
  const OK = UP_TO_DATE;
  const INFO = status('Last upload 1 hour ago', 'info');
  const WARN = NOTHING;
  const BAD = status('Backup failed', 'bad');
  const BUSY = status('Backing up', 'busy');

  test.each([
    ['one warn', [OK, WARN], '1 folder needs attention'],
    ['one bad', [BAD, OK], '1 folder needs attention'],
    ['a warn and a bad', [WARN, BAD, OK], '2 folders need attention'],
    ['three of four', [WARN, BAD, WARN, BUSY], '3 folders need attention'],
  ])('%s needs attention, also with auto-backup off', (_label, statuses, text) => {
    for (const autoBackup of [true, false]) {
      const out = overallStatus(statuses, autoBackup);
      expect(out.text).toBe(text);
      expect(['warn', 'bad']).toContain(out.tone);
    }
  });

  test.each([
    ['all ok', [OK, OK]],
    ['a busy folder', [OK, BUSY]],
    ['an info folder', [OK, INFO]],
  ])('with auto-backup off and %s, it says automatic backup is off', (_label, statuses) => {
    expect(overallStatus(statuses, false)).toEqual(status('Automatic backup is off', 'warn'));
  });

  test('a busy folder says Backing up', () => {
    expect(overallStatus([OK, BUSY, INFO], true)).toEqual(status('Backing up…', 'busy'));
  });

  test('all ok says all folders are up to date', () => {
    expect(overallStatus([OK, OK], true)).toEqual(status('All folders up to date', 'ok'));
  });

  test('an unknown auto-backup value is not off', () => {
    expect(overallStatus([OK], undefined)).toEqual(status('All folders up to date', 'ok'));
  });

  test.each([
    ['one info folder', [OK, INFO]],
    ['only info folders', [INFO, INFO]],
  ])('%s never claims up to date', (_label, statuses) => {
    const out = overallStatus(statuses, true);
    expect(out.text).toBe('No folder needs attention');
    expect(['ok', 'info']).toContain(out.tone);
  });
});
