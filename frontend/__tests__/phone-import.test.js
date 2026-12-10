/**
 * Unit tests for the pure functions of phone-import.js.
 */

'use strict';

global.window = global.window || {};
window._testMode = true;

const { IMPORT_POLL_MS, countFiles, importStatusText } = require('../src/renderer/phone-import');

const formatDate = () => 'D';

const status = (extra) => ({
  folder_id: 2, running: false, started_at: 1000, finished_at: 2000, ingested: 0, bytes: 0,
  skipped: 0, changing: 0, ignored: 0, failed: 0, failures: [], error: '', ...extra,
});
const words = (extra, flags = {}) => importStatusText(status(extra), flags, formatDate);

const IDLE = 'Copies the photos and videos your phone sent to the server into this folder on the server. '
  + 'They are not put on this PC, and your phone is not changed.';
const LOST = 'The server restarted during the import. Import again to continue. '
  + 'Files already imported are not copied twice.';
const TAIL = '. You can close this app; the server keeps going.';

test('the status is read every 2 seconds', () => {
  expect(IMPORT_POLL_MS).toBe(2000);
});

test.each([[0, '0 files'], [1, '1 file'], [2, '2 files'], [21, '21 files']])('countFiles(%i)', (n, expected) => {
  expect(countFiles(n)).toBe(expected);
});

describe('importStatusText before and during a run', () => {
  test('idle with no status and with a run that never started', () => {
    expect(importStatusText(null, {}, formatDate)).toEqual({ text: IDLE, state: 'idle' });
    expect(words({ started_at: null, finished_at: null })).toEqual({ text: IDLE, state: 'idle' });
  });

  test('starting wins over every other condition', () => {
    const expected = { text: 'Starting the import…', state: 'running' };
    expect(words({}, { starting: true, pollFailed: true, lost: true })).toEqual(expected);
    expect(words({ running: true }, { starting: true })).toEqual(expected);
  });

  test('a failed poll wins over the running counts', () => {
    expect(words({ running: true, ingested: 3 }, { pollFailed: true })).toEqual({
      text: 'Cannot check the import right now. Trying again…', state: 'running',
    });
  });

  test('a lost run is an error', () => {
    expect(words({ started_at: null, finished_at: null }, { lost: true }))
      .toEqual({ text: LOST, state: 'error' });
  });

  test('a running run wins over lost', () => {
    expect(words({ running: true }, { lost: true }).state).toBe('running');
  });

  test.each([
    [{}, 'Importing… 0 files added so far'],
    [{ ingested: 1 }, 'Importing… 1 file added so far'],
    [{ ingested: 2 }, 'Importing… 2 files added so far'],
    [{ ingested: 2, skipped: 3 }, 'Importing… 2 files added so far, 3 already imported before'],
    [{ failed: 1 }, 'Importing… 0 files added so far, 1 failed'],
    [{ ingested: 1, skipped: 1, failed: 4, changing: 9 },
      'Importing… 1 file added so far, 1 already imported before, 4 failed'],
  ])('running %j', (extra, head) => {
    expect(words({ running: true, finished_at: null, ...extra }))
      .toEqual({ text: head + TAIL, state: 'running' });
  });
});

describe('importStatusText after a run', () => {
  test.each([
    ['one added', { ingested: 1 }, 'added 1 file to this folder on the server.', 'done'],
    ['two added', { ingested: 2 }, 'added 2 files to this folder on the server.', 'done'],
    ['nothing new', { skipped: 2 }, 'nothing new to add. 2 already imported before.', 'done'],
    ['nothing found', {},
      'no phone files found on the server. Check that your phone has finished syncing.', 'done'],
    ['changing only', { changing: 1 },
      'added 0 files. 1 file still arriving from your phone. Import again later.', 'done'],
    ['skipped and changing', { skipped: 3, changing: 2 },
      'added 0 files. 3 already imported before. 2 files still arriving from your phone. Import again later.', 'done'],
    ['failed only', { failed: 1 }, 'added 0 files. 1 file could not be added. Import again to retry them.', 'error'],
    ['skipped and failed', { skipped: 1, failed: 2 },
      'added 0 files. 1 already imported before. 2 files could not be added. Import again to retry them.',
      'error'],
    ['everything', { ingested: 4, skipped: 3, changing: 2, failed: 5 },
      'added 4 files to this folder on the server. 3 already imported before. '
      + '2 files still arriving from your phone. Import again later. 5 files could not be added. '
      + 'Import again to retry them.', 'error'],
  ])('%s', (_label, extra, rest, state) => {
    expect(words(extra)).toEqual({ text: 'Last import (D): ' + rest, state });
  });

  test('the date is the finish time', () => {
    const spy = jest.fn(() => 'then');
    expect(importStatusText(status({ ingested: 1, started_at: 111, finished_at: 222 }), {}, spy).text)
      .toContain('Last import (then):');
    expect(spy).toHaveBeenCalledWith(222);
  });

  const SERVER_ERROR = 'Something went wrong on the server. Import again to try once more.';

  test.each([
    ['folder_in_bin', 'This folder is in the server bin. Restore it on the web page, then import again.'],
    ['folder_not_found', 'This folder is no longer on the server.'],
    ['storage_full', 'The server is out of space. Empty the bin on the web page, then import again.'],
    ['staging_unreadable', 'The server cannot read the phone files. Check the phone sync, then import again.'],
    ['interrupted', 'The server was stopping. Import again to continue.'],
    ['server_error', SERVER_ERROR],
    ['something_new', SERVER_ERROR],
    ['__proto__', SERVER_ERROR],
    ['constructor', SERVER_ERROR],
    ['toString', SERVER_ERROR],
  ])('the stop code %s', (error, reason) => {
    expect(words({ error })).toEqual({ text: 'Import stopped (D). ' + reason, state: 'error' });
  });

  test('a stopped run says what it added and what failed', () => {
    const base = 'Import stopped (D). The server was stopping. Import again to continue.';
    expect(words({ error: 'interrupted', ingested: 1 }).text).toBe(base + ' 1 file added before it stopped.');
    expect(words({ error: 'interrupted', failed: 2 }).text).toBe(base + ' 2 files could not be added.');
    expect(words({ error: 'interrupted', ingested: 3, failed: 1, skipped: 7 }).text)
      .toBe(base + ' 3 files added before it stopped. 1 file could not be added.');
  });
});
