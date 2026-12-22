/** @jest-environment node */

'use strict';

const {
  createFailureNotifier, FAILURES_BEFORE_NOTICE, NOTICE_WINDOW_MS,
} = require('../src/main/failure-notifier');

const notice = (name) => ({
  title: 'Backup failed',
  body: 'Automatic backup of "' + name + '" keeps failing. Open Cloud Backup to check it.',
});
const manyNotice = (body) => ({ title: 'Backup failed', body });

function setup({ enabled = true, show = jest.fn(), windowMs = NOTICE_WINDOW_MS } = {}) {
  const env = { enabled, show };
  const notifier = createFailureNotifier({
    isEnabled: () => env.enabled,
    nameOf: (id) => 'name-' + id,
    show,
    windowMs,
  });
  env.send = (state, folderId = 7) => notifier.onRecord(
    folderId === null ? { state } : { folderId, state, at: 1 },
  );
  return env;
}

const flushWindow = () => jest.advanceTimersByTime(NOTICE_WINDOW_MS);

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllTimers();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

test('the threshold is two failures', () => {
  expect(FAILURES_BEFORE_NOTICE).toBe(2);
});

test('one error gives nothing, two give one notice, more give no second', () => {
  const env = setup();
  env.send('error');
  expect(env.show).not.toHaveBeenCalled();
  env.send('error');
  expect(env.show).not.toHaveBeenCalled(); // held for the window
  flushWindow();
  expect(env.show.mock.calls).toStrictEqual([[notice('name-7')]]);
  env.send('error');
  env.send('error');
  env.send('error');
  flushWindow();
  expect(env.show).toHaveBeenCalledTimes(1);
});

test('each folder has its own count', () => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 8);
  flushWindow();
  expect(env.show).not.toHaveBeenCalled();
  env.send('error', 8);
  flushWindow();
  expect(env.show.mock.calls).toStrictEqual([[notice('name-8')]]);
});

test('folders that fail in one burst give one notice', () => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 7);
  env.send('error', 8);
  env.send('error', 8);
  flushWindow();
  expect(env.show.mock.calls).toStrictEqual([[manyNotice(
    'Automatic backup of 2 folders keeps failing: "name-7" and "name-8". Open Cloud Backup to check it.',
  )]]);
});

test('the window restarts with every new failing folder', () => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 7);
  jest.advanceTimersByTime(NOTICE_WINDOW_MS - 1000);
  env.send('error', 8);
  env.send('error', 8);
  jest.advanceTimersByTime(NOTICE_WINDOW_MS - 1000);
  expect(env.show).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1000);
  expect(env.show).toHaveBeenCalledTimes(1);
});

test('more than three folders are summed up', () => {
  const env = setup();
  for (const id of [7, 8, 9, 10]) {
    env.send('error', id);
    env.send('error', id);
  }
  flushWindow();
  expect(env.show.mock.calls).toStrictEqual([[manyNotice(
    'Automatic backup of 4 folders keeps failing: "name-7", "name-8", "name-9" and 1 more. '
    + 'Open Cloud Backup to check it.',
  )]]);
});

test('done resets only that folder', () => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 8);
  env.send('done', 7);
  env.send('error', 7);
  flushWindow();
  expect(env.show).not.toHaveBeenCalled();
  env.send('error', 8);
  flushWindow();
  expect(env.show.mock.calls).toStrictEqual([[notice('name-8')]]);
});

test('a recovery inside the window does not cancel a due notice', () => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 7);
  env.send('done', 7);
  flushWindow();
  expect(env.show.mock.calls).toStrictEqual([[notice('name-7')]]);
});

test('after a done, a new run of failures gives a new notice', () => {
  const env = setup();
  env.send('error');
  env.send('error');
  flushWindow();
  env.send('done');
  env.send('error');
  env.send('error');
  flushWindow();
  expect(env.show).toHaveBeenCalledTimes(2);
});

test.each(['stopped', 'disabled'])('%s clears every folder', (state) => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 8);
  env.send(state, null);
  env.send('error', 7);
  env.send('error', 8);
  flushWindow();
  expect(env.show).not.toHaveBeenCalled();
});

test.each(['queued', 'running', 'paused', 'watch_failed'])('%s neither counts nor resets', (state) => {
  const env = setup();
  env.send(state);
  env.send(state);
  env.send('error');
  env.send(state);
  env.send('error');
  flushWindow();
  expect(env.show).toHaveBeenCalledTimes(1);
});

test('with notifications off, nothing is shown', () => {
  const env = setup({ enabled: false });
  env.send('error');
  env.send('error');
  env.send('error');
  flushWindow();
  expect(env.show).not.toHaveBeenCalled();
});

test('the setting is read when the notice is due', () => {
  const env = setup({ enabled: false });
  env.send('error');
  env.enabled = true;
  env.send('error');
  flushWindow();
  expect(env.show).toHaveBeenCalledTimes(1);
});

test('turning notifications off during the window drops the notice', () => {
  const env = setup();
  env.send('error');
  env.send('error');
  env.enabled = false;
  flushWindow();
  expect(env.show).not.toHaveBeenCalled();
});

test('a throwing show does not throw, and later folders still get a notice', () => {
  const show = jest.fn(() => { throw new Error('no notification host'); });
  const env = setup({ show });
  env.send('error', 7);
  env.send('error', 7);
  expect(() => flushWindow()).not.toThrow();
  env.send('error', 8);
  env.send('error', 8);
  expect(() => flushWindow()).not.toThrow();
  expect(show).toHaveBeenCalledTimes(2);
});
