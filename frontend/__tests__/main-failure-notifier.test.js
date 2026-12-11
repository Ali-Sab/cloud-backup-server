/** @jest-environment node */

'use strict';

const { createFailureNotifier, FAILURES_BEFORE_NOTICE } = require('../src/main/failure-notifier');

const notice = (name) => ({
  title: 'Backup failed',
  body: 'Automatic backup of "' + name + '" keeps failing. Open Cloud Backup to check it.',
});

function setup({ enabled = true, show = jest.fn() } = {}) {
  const env = { enabled, show };
  const notifier = createFailureNotifier({
    isEnabled: () => env.enabled,
    nameOf: (id) => 'name-' + id,
    show,
  });
  env.send = (state, folderId = 7) => notifier.onRecord(
    folderId === null ? { state } : { folderId, state, at: 1 },
  );
  return env;
}

test('the threshold is two failures', () => {
  expect(FAILURES_BEFORE_NOTICE).toBe(2);
});

test('one error gives nothing, two give one notice, more give no second', () => {
  const env = setup();
  env.send('error');
  expect(env.show).not.toHaveBeenCalled();
  env.send('error');
  expect(env.show.mock.calls).toStrictEqual([[notice('name-7')]]);
  env.send('error');
  env.send('error');
  env.send('error');
  expect(env.show).toHaveBeenCalledTimes(1);
});

test('each folder has its own count', () => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 8);
  expect(env.show).not.toHaveBeenCalled();
  env.send('error', 8);
  expect(env.show.mock.calls).toStrictEqual([[notice('name-8')]]);
});

test('done resets only that folder', () => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 8);
  env.send('done', 7);
  env.send('error', 7);
  expect(env.show).not.toHaveBeenCalled();
  env.send('error', 8);
  expect(env.show.mock.calls).toStrictEqual([[notice('name-8')]]);
});

test('after a done, a new run of failures gives a new notice', () => {
  const env = setup();
  env.send('error');
  env.send('error');
  env.send('done');
  env.send('error');
  env.send('error');
  expect(env.show).toHaveBeenCalledTimes(2);
});

test.each(['stopped', 'disabled'])('%s clears every folder', (state) => {
  const env = setup();
  env.send('error', 7);
  env.send('error', 8);
  env.send(state, null);
  env.send('error', 7);
  env.send('error', 8);
  expect(env.show).not.toHaveBeenCalled();
});

test.each(['queued', 'running', 'paused', 'watch_failed'])('%s neither counts nor resets', (state) => {
  const env = setup();
  env.send(state);
  env.send(state);
  expect(env.show).not.toHaveBeenCalled();
  env.send('error');
  env.send(state);
  env.send('error');
  expect(env.show).toHaveBeenCalledTimes(1);
});

test('with notifications off, nothing is shown', () => {
  const env = setup({ enabled: false });
  env.send('error');
  env.send('error');
  env.send('error');
  expect(env.show).not.toHaveBeenCalled();
});

test('the setting is read at the time of the notice', () => {
  const env = setup({ enabled: false });
  env.send('error');
  env.enabled = true;
  env.send('error');
  expect(env.show).toHaveBeenCalledTimes(1);
});

test('a throwing show does not throw, and later folders still get a notice', () => {
  const show = jest.fn(() => { throw new Error('no notification host'); });
  const env = setup({ show });
  env.send('error', 7);
  expect(() => env.send('error', 7)).not.toThrow();
  env.send('error', 8);
  expect(() => env.send('error', 8)).not.toThrow();
  expect(show).toHaveBeenCalledTimes(2);
});
