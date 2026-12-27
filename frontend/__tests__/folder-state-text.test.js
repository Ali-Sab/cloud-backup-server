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
      changes: { 7: { ok: true, changed: 0 }, 8: { ok: true, changed: 0 } },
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

  const CLEAN_CHANGES = { 7: { ok: true, changed: 0 }, 8: { ok: true, changed: 0 } };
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
    expect(trayTooltipText(allDone({}, { changes: CLEAN_CHANGES }), nameOf)).toBe('All folders up to date');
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
/** A finished scan that found nothing to back up. */
const CLEAN = { ok: true, changed: 0 };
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
    expect(folderCardStatus(serverFolder(checkedAgo, uploadAgo), undefined, NOW, undefined, CLEAN))
      .toEqual(expected);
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
    expect(folderCardStatus(serverFolder(HOUR, HOUR, { missing_count: 5 }), null, NOW, undefined, CLEAN))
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
    expect(folderCardStatus(checked, record, NOW, undefined, CLEAN)).toEqual(UP_TO_DATE);
    expect(folderCardStatus(never, record, NOW, undefined, CLEAN)).toEqual(NOTHING);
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
    expect(folderCardStatus(checkedAgo(HOUR, { path: '/home/u/Docs' }), undefined, NOW, autoBackup, CLEAN))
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
  ])('%s needs attention, and says so when auto-backup is off', (_label, statuses, text) => {
    for (const autoBackup of [true, undefined]) {
      const out = overallStatus(statuses, autoBackup);
      expect(out.text).toBe(text);
      expect(['warn', 'bad']).toContain(out.tone);
    }
    const off = overallStatus(statuses, false);
    expect(off.text).toBe(text + ' · automatic backup is off');
    expect(['warn', 'bad']).toContain(off.tone);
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

// ---------------------------------------------------------------------------
// The scan of changed files
// ---------------------------------------------------------------------------

describe('folderCardStatus with the change scan', () => {
  const linked = serverFolder(HOUR, HOUR, { path: '/home/u/Docs' });
  const out = (changed) => ({ ok: true, changed });

  // On (or not yet known): a run starts by itself. Off: the user must start it.
  test.each([
    [true, ' waiting to back up'],
    [undefined, ' waiting to back up'],
    [false, ' to back up'],
  ])('changed files say Out of date, with auto-backup %s', (auto, tail) => {
    expect(folderCardStatus(linked, undefined, NOW, auto, out(1)))
      .toEqual(status('Out of date · 1 file' + tail, 'warn'));
    expect(folderCardStatus(linked, { state: 'done' }, NOW, auto, out(3)))
      .toEqual(status('Out of date · 3 files' + tail, 'warn'));
    expect(folderCardStatus(linked, undefined, NOW, auto, out(250)))
      .toEqual(status('Out of date · 250 files' + tail, 'warn'));
  });

  test('out of date beats Checked, Last upload and Nothing backed up yet', () => {
    const on = status('Out of date · 2 files waiting to back up', 'warn');
    expect(folderCardStatus(serverFolder(null, 2 * HOUR), undefined, NOW, true, out(2))).toEqual(on);
    expect(folderCardStatus(serverFolder(null, 20 * DAY), undefined, NOW, true, out(2))).toEqual(on);
    expect(folderCardStatus(serverFolder(null, null), undefined, NOW, true, out(2))).toEqual(on);
    expect(folderCardStatus(serverFolder(HOUR, HOUR, { path: '/x' }), undefined, NOW, false, out(2)))
      .toEqual(status('Out of date · 2 files to back up', 'warn'));
  });

  test.each([
    ['error', status('Backup failed', 'bad')],
    ['watch_failed', status('Backup failed', 'bad')],
    ['paused', status('Backup paused', 'warn')],
    ['running', status('Backing up', 'busy')],
    ['queued', status('Waiting to back up', 'busy')],
  ])('%s still wins over a changed count', (state, expected) => {
    for (const auto of [true, false]) {
      expect(folderCardStatus(linked, { state }, NOW, auto, out(4))).toEqual(expected);
    }
  });

  test.each([
    ['a failed scan', { ok: false, changed: 0 }],
    ['a failed scan that carries a count', { ok: false, changed: 5 }],
    ['no scan yet', undefined],
    ['a null scan', null],
  ])('%s with a fresh check says Checked, never Up to date', (_label, change) => {
    for (const auto of [true, false, undefined]) {
      const result = folderCardStatus(linked, undefined, NOW, auto, change);
      expect(result).toEqual(status('Checked 1 hour ago', 'info'));
    }
  });

  test('a scan that found nothing: auto-backup on is Up to date, off stays Checked', () => {
    expect(folderCardStatus(linked, { state: 'done' }, NOW, true, out(0))).toEqual(UP_TO_DATE);
    expect(folderCardStatus(linked, { state: 'done' }, NOW, false, out(0)))
      .toEqual(status('Checked 1 hour ago', 'info'));
  });

  test('a folder not linked here stays Checked even with a clean scan', () => {
    expect(folderCardStatus(serverFolder(HOUR, HOUR, { path: null }), undefined, NOW, true, out(0)))
      .toEqual(status('Checked 1 hour ago', 'info'));
  });

  test('a failed scan does not hide an old-age warning', () => {
    expect(folderCardStatus(serverFolder(null, 10 * DAY), undefined, NOW, true, { ok: false, changed: 0 }))
      .toEqual(status('Last upload 10 days ago', 'warn'));
  });
});

describe('folderCardStatus with conflicts and newer server versions', () => {
  const linked = serverFolder(HOUR, HOUR, { path: '/home/u/Docs' });
  const scan = (extra) => ({ ok: true, changed: 0, ...extra });

  test.each([
    [1, 'Conflict · 1 file changed here and on the server'],
    [3, 'Conflict · 3 files changed here and on the server'],
  ])('%s conflict(s) give the warn text', (conflicts, text) => {
    expect(folderCardStatus(linked, undefined, NOW, true, scan({ conflicts })))
      .toEqual(status(text, 'warn'));
  });

  test.each([
    [1, 'Newer on server · 1 file'],
    [2, 'Newer on server · 2 files'],
  ])('%s newer server file(s) give the warn text', (serverNewer, text) => {
    expect(folderCardStatus(linked, undefined, NOW, true, scan({ serverNewer })))
      .toEqual(status(text, 'warn'));
  });

  test('conflict wins over newer on server, changed and a fresh check', () => {
    const change = scan({ changed: 5, conflicts: 2, serverNewer: 3 });
    expect(folderCardStatus(linked, undefined, NOW, true, change))
      .toEqual(status('Conflict · 2 files changed here and on the server', 'warn'));
    expect(folderCardStatus(linked, { state: 'done' }, NOW, false, change))
      .toEqual(status('Conflict · 2 files changed here and on the server', 'warn'));
  });

  test('newer on server wins over changed and a fresh check', () => {
    const change = scan({ changed: 5, serverNewer: 2 });
    expect(folderCardStatus(linked, undefined, NOW, true, change))
      .toEqual(status('Newer on server · 2 files', 'warn'));
    expect(folderCardStatus(linked, { state: 'done' }, NOW, false, change))
      .toEqual(status('Newer on server · 2 files', 'warn'));
  });

  test('an old change object with only changed keeps the Out of date and clean results', () => {
    expect(folderCardStatus(linked, undefined, NOW, true, { ok: true, changed: 2 }))
      .toEqual(status('Out of date · 2 files waiting to back up', 'warn'));
    expect(folderCardStatus(linked, { state: 'done' }, NOW, true, { ok: true, changed: 0 }))
      .toEqual(UP_TO_DATE);
  });

  test('a failed scan with conflict and newer counts never shows them', () => {
    const change = { ok: false, changed: 0, conflicts: 2, serverNewer: 3 };
    expect(folderCardStatus(linked, undefined, NOW, true, change))
      .toEqual(status('Checked 1 hour ago', 'info'));
  });

  test('running, queued, paused and failed still win over decision counts', () => {
    const change = scan({ conflicts: 1, serverNewer: 1 });
    expect(folderCardStatus(linked, { state: 'running' }, NOW, true, change))
      .toEqual(status('Backing up', 'busy'));
    expect(folderCardStatus(linked, { state: 'queued' }, NOW, true, change))
      .toEqual(status('Waiting to back up', 'busy'));
    expect(folderCardStatus(linked, { state: 'paused' }, NOW, true, change))
      .toEqual(status('Backup paused', 'warn'));
    expect(folderCardStatus(linked, { state: 'error' }, NOW, true, change))
      .toEqual(status('Backup failed', 'bad'));
  });
});

describe('overallStatus with an out-of-date card', () => {
  const linked = serverFolder(HOUR, HOUR, { path: '/home/u/Docs' });
  const card = (change) => folderCardStatus(linked, undefined, NOW, true, change);

  test('one out-of-date card needs attention, and says so when auto-backup is off', () => {
    const cards = [card({ ok: true, changed: 0 }), card({ ok: true, changed: 2 })];
    expect(overallStatus(cards, true)).toEqual(status('1 folder needs attention', 'warn'));
    expect(overallStatus(cards, false))
      .toEqual(status('1 folder needs attention · automatic backup is off', 'warn'));
  });

  test('auto-backup off adds nothing when no card warns', () => {
    const clean = [card({ ok: true, changed: 0 })];
    expect(overallStatus(clean, false).text).not.toMatch(/automatic backup is off/);
    expect(overallStatus([], false).text).not.toMatch(/automatic backup is off/);
  });

  test('two out-of-date cards with auto-backup off say so too', () => {
    expect(overallStatus([card({ ok: true, changed: 1 }), card({ ok: true, changed: 9 })], false))
      .toEqual(status('2 folders need attention · automatic backup is off', 'warn'));
  });

  test('two out-of-date cards say 2 folders need attention', () => {
    expect(overallStatus([card({ ok: true, changed: 1 }), card({ ok: true, changed: 9 })], true))
      .toEqual(status('2 folders need attention', 'warn'));
  });
});

describe('trayTooltipText with the change scan', () => {
  const nameOf = (id) => ({ 7: 'Documents', 8: 'Projects' }[id] || '');
  const done = { 7: { state: 'done' }, 8: { state: 'done' } };
  const snap = (changes, extra) => ({ linked: [7, 8], states: done, changes, ...extra });
  const ok = (changed) => ({ ok: true, changed });

  test('changed files say how many are out of date', () => {
    expect(trayTooltipText(snap({ 7: ok(1), 8: ok(0) }), nameOf)).toBe('1 file to back up');
    expect(trayTooltipText(snap({ 7: ok(1), 8: ok(2) }), nameOf)).toBe('3 files to back up');
  });

  test('out of date shows with a folder that has no done record', () => {
    expect(trayTooltipText({ linked: [7], states: {}, changes: { 7: ok(4) } }, nameOf))
      .toBe('4 files to back up');
  });

  test('auto-backup off adds the count and keeps the plain text without one', () => {
    const off = { started: true, enabled: false };
    expect(trayTooltipText(snap({ 7: ok(1), 8: ok(0) }, off), nameOf))
      .toBe('Automatic backup is off · 1 file to back up');
    expect(trayTooltipText(snap({ 7: ok(2), 8: ok(3) }, off), nameOf))
      .toBe('Automatic backup is off · 5 files to back up');
    expect(trayTooltipText(snap({ 7: ok(0), 8: ok(0) }, off), nameOf)).toBe('Auto-backup off');
    expect(trayTooltipText(snap({}, off), nameOf)).toBe('Auto-backup off');
    expect(trayTooltipText(snap({ 7: { ok: false, changed: 0 } }, off), nameOf)).toBe('Auto-backup off');
  });

  test('running, queued, error and paused still come first', () => {
    const changes = { 7: ok(2), 8: ok(2) };
    expect(trayTooltipText(snap(changes, { running: [7] }), nameOf)).toBe('Backing up 1 folder');
    expect(trayTooltipText(snap(changes, { queued: [7] }), nameOf)).toBe('Waiting to back up 1 folder');
    expect(trayTooltipText(snap(changes, { unclean: { 8: { failed: true, at: 1 } } }), nameOf))
      .toBe('Last error in Projects');
    expect(trayTooltipText({ ...snap(changes), states: { 7: { state: 'paused', reason: 'signed_out' } } }, nameOf))
      .toBe('Backup paused · signed out');
    expect(trayTooltipText({ ...snap(changes), states: { 7: { folderId: 7, state: 'watch_failed' } } }, nameOf))
      .toBe('Watching Documents failed · retrying');
  });

  test('up to date needs a clean scan for every linked folder', () => {
    expect(trayTooltipText(snap({ 7: ok(0), 8: ok(0) }), nameOf)).toBe('All folders up to date');
    expect(trayTooltipText(snap({ 7: ok(0) }), nameOf)).toBe('Cloud Backup');
    expect(trayTooltipText(snap({ 7: ok(0), 8: { ok: false, changed: 0 } }), nameOf)).toBe('Cloud Backup');
    expect(trayTooltipText(snap(undefined), nameOf)).toBe('Cloud Backup');
    expect(trayTooltipText(snap({}), nameOf)).toBe('Cloud Backup');
  });

  test('a failed scan that carries a count is not an out-of-date count', () => {
    expect(trayTooltipText(snap({ 7: { ok: false, changed: 5 }, 8: ok(0) }), nameOf)).toBe('Cloud Backup');
  });

  test('changes for a folder that is not linked are ignored', () => {
    expect(trayTooltipText(snap({ 7: ok(0), 8: ok(0), 99: ok(6) }), nameOf)).toBe('All folders up to date');
  });

  test('a conflict or newer version in an all-done folder asks for a decision', () => {
    expect(trayTooltipText(snap({
      7: { ok: true, changed: 0, conflicts: 1, serverNewer: 0 }, 8: ok(0),
    }), nameOf)).toBe('1 file needs a decision');
    expect(trayTooltipText(snap({
      7: { ok: true, changed: 0, conflicts: 0, serverNewer: 1 }, 8: ok(0),
    }), nameOf)).toBe('1 file needs a decision');
  });

  test('decision counts sum conflicts and newer files across linked folders', () => {
    expect(trayTooltipText(snap({
      7: { ok: true, changed: 0, conflicts: 1, serverNewer: 1 },
      8: { ok: true, changed: 0, conflicts: 0, serverNewer: 2 },
    }), nameOf)).toBe('4 files need a decision');
    // Unlinked folders do not add to the count.
    expect(trayTooltipText(snap({
      7: { ok: true, changed: 0, conflicts: 1, serverNewer: 0 },
      8: ok(0),
      99: { ok: true, changed: 0, conflicts: 5, serverNewer: 5 },
    }), nameOf)).toBe('1 file needs a decision');
  });

  test('out of date still wins over decision counts', () => {
    expect(trayTooltipText(snap({
      7: { ok: true, changed: 2, conflicts: 1, serverNewer: 1 }, 8: ok(0),
    }), nameOf)).toBe('2 files to back up');
  });

  test('running, queued, error, paused and watch failed still win over decisions', () => {
    const changes = {
      7: { ok: true, changed: 0, conflicts: 1, serverNewer: 0 }, 8: ok(0),
    };
    expect(trayTooltipText(snap(changes, { running: [7] }), nameOf)).toBe('Backing up 1 folder');
    expect(trayTooltipText(snap(changes, { queued: [7] }), nameOf)).toBe('Waiting to back up 1 folder');
    expect(trayTooltipText(snap(changes, { unclean: { 8: { failed: true, at: 1 } } }), nameOf))
      .toBe('Last error in Projects');
    expect(trayTooltipText({ ...snap(changes), states: { 7: { state: 'paused', reason: 'signed_out' } } }, nameOf))
      .toBe('Backup paused · signed out');
    expect(trayTooltipText({ ...snap(changes), states: { 7: { folderId: 7, state: 'watch_failed' } } }, nameOf))
      .toBe('Watching Documents failed · retrying');
  });
});

describe('the card and the tray never disagree', () => {
  const now = NOW;
  const folderFor = (id) => serverFolder(HOUR, HOUR, { id, path: '/home/u/f' + id });
  const records = [
    ['no record', undefined],
    ['done', { state: 'done' }],
    ['idle', { state: 'idle' }],
  ];
  const scans = [
    ['no scan', undefined],
    ['failed scan', { ok: false, changed: 0 }],
    ['clean scan', { ok: true, changed: 0 }],
    ['one changed', { ok: true, changed: 1 }],
    ['many changed', { ok: true, changed: 12 }],
  ];
  const cases = [];
  for (const [rl, record] of records) {
    for (const [sl, scan] of scans) {
      for (const auto of [true, false]) cases.push([rl + ' / ' + sl + ' / auto ' + auto, record, scan, auto]);
    }
  }

  test.each(cases)('%s', (_label, record, scan, auto) => {
    const card = folderCardStatus(folderFor(7), record, now, auto, scan);
    const snapshot = {
      linked: [7],
      states: record ? { 7: record } : {},
      changes: scan ? { 7: scan } : undefined,
      started: true,
      enabled: auto,
    };
    const tray = trayTooltipText(snapshot, () => 'Docs');
    const changed = scan && scan.ok && scan.changed > 0;
    if (card.text.startsWith('Out of date')) {
      expect(changed).toBe(true);
      expect(tray).not.toBe('All folders up to date');
      expect(tray).toMatch(/to back up$/);
    }
    if (changed) expect(card.tone).toBe('warn');
    if (card.tone === 'ok') {
      expect(tray).not.toMatch(/to back up/);
    }
    if (tray === 'All folders up to date') expect(card.tone).toBe('ok');
    if (/\d+ files? to back up$/.test(tray)) expect(card.text).toMatch(/^Out of date/);
    // The same number in both places.
    if (changed) {
      const n = scan.changed;
      const word = n + (n === 1 ? ' file' : ' files');
      expect(tray.endsWith(word + ' to back up')).toBe(true);
      expect(card.text).toBe('Out of date · ' + word + (auto ? ' waiting to back up' : ' to back up'));
    }
  });
});
