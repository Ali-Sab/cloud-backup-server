/** @jest-environment node */

'use strict';

const { createUpdatePrompt, DAY_MS, SCHEDULE } = require('../src/main/update-prompt');

const HOUR = 3600000;
const T0 = 1700000000000;
// Short ticks and no wait between checks: the test moves the clock itself.
const EVERY_TICK = { firstDelayMs: 10, tickMs: 10, everyMs: 1 };

beforeEach(() => {
  jest.useFakeTimers({ now: T0 });
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

/**
 * A started prompt over a fake updater. A check moves to 'checking' and reports it,
 * as the app wiring does; env.finish() then reports the result.
 */
function setup({ prefs = { skip: null, later: null }, ...options } = {}) {
  const env = {
    signedIn: true,
    prefs,
    state: {
      phase: 'idle', version: null, percent: null, errorCode: null,
      canInstall: true, currentVersion: '1.0.0',
    },
  };
  let prompt;
  env.push = (patch) => {
    env.state = { ...env.state, ...patch };
    prompt.onState({ ...env.state });
  };
  env.finish = (version, phase = 'available') => env.push({ phase, version });
  env.updater = {
    state: jest.fn(() => ({ ...env.state })),
    check: jest.fn(() => env.push({ phase: 'checking', version: null })),
    updateNow: jest.fn(() => 'updating'),
  };
  env.send = jest.fn();
  env.setPrefs = jest.fn((value) => { env.prefs = value; });
  env.log = {
    error: jest.fn(), warn: jest.fn(), log: jest.fn(), info: jest.fn(), debug: jest.fn(),
  };
  prompt = createUpdatePrompt({
    updater: env.updater,
    isSignedIn: () => env.signedIn,
    getPrefs: () => env.prefs,
    setPrefs: env.setPrefs,
    send: env.send,
    log: env.log,
    ...options,
  });
  env.prompt = prompt;
  prompt.start();
  return env;
}

/** A prompt where env.autoCheck(time, version) runs one automatic check at that time. */
function setupAt(options) {
  const env = setup({ schedule: EVERY_TICK, now: () => env.clock, ...options });
  env.clock = T0;
  env.autoCheck = (time, version) => {
    env.clock = time;
    const before = env.updater.check.mock.calls.length;
    jest.advanceTimersByTime(EVERY_TICK.tickMs);
    expect(env.updater.check.mock.calls.length).toBe(before + 1);
    env.finish(version);
  };
  return env;
}

const offer = (version, canInstall = true) => ({ version, currentVersion: '1.0.0', canInstall });
const asked = (env) => env.send.mock.calls;
const checks = (env) => env.updater.check.mock.calls.length;

describe('when it checks', () => {
  test('the default schedule is 5 seconds after start, then once an hour', () => {
    expect(SCHEDULE).toEqual({ firstDelayMs: 5000, tickMs: 60000, everyMs: HOUR });
    expect(DAY_MS).toBe(86400000);
    const env = setup();
    jest.advanceTimersByTime(4999);
    expect(checks(env)).toBe(0);
    jest.advanceTimersByTime(1);
    expect(checks(env)).toBe(1);
    env.finish(null, 'not-available');
    // The last tick before a full hour has passed, then the first one after it.
    jest.advanceTimersByTime(HOUR - 5000);
    expect(checks(env)).toBe(1);
    jest.advanceTimersByTime(60000);
    expect(checks(env)).toBe(2);
  });

  test('start reads no updater state', () => {
    const env = setup();
    expect(env.updater.state).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBeGreaterThan(0);
  });

  test('stop clears every timer', () => {
    const env = setup();
    env.prompt.stop();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(2 * HOUR);
    expect(checks(env)).toBe(0);
  });

  test('with a null schedule there is no timer and no check', () => {
    const env = setup({ schedule: null });
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(2 * HOUR);
    expect(checks(env)).toBe(0);
    env.finish('2.0.0');
    expect(asked(env)).toEqual([]);
  });

  test.each(['checking', 'downloading', 'downloaded', 'unsupported'])(
    'in the phase %s it does not check', (phase) => {
      const env = setup();
      env.state.phase = phase;
      jest.advanceTimersByTime(2 * HOUR);
      expect(checks(env)).toBe(0);
    },
  );

  test.each(['idle', 'available', 'not-available', 'error'])('in the phase %s it checks', (phase) => {
    const env = setup();
    env.state.phase = phase;
    jest.advanceTimersByTime(5000);
    expect(checks(env)).toBe(1);
  });

  test('signed out it does not check, and it checks at the next tick after sign-in', () => {
    const env = setup();
    env.signedIn = false;
    jest.advanceTimersByTime(2 * HOUR);
    expect(checks(env)).toBe(0);
    env.signedIn = true;
    jest.advanceTimersByTime(60000);
    expect(checks(env)).toBe(1);
  });

  test('a check that throws does not leave the timer callback', () => {
    const env = setup();
    env.updater.check.mockImplementation(() => { throw new Error('boom'); });
    expect(() => jest.advanceTimersByTime(5000)).not.toThrow();
    expect(checks(env)).toBe(1);
  });
});

describe('when it asks', () => {
  test('an automatic check with a new version sends one question', () => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    env.finish('2.0.0');
    env.push({ phase: 'available' });
    expect(asked(env)).toEqual([['update-prompt', offer('2.0.0')]]);
    expect(env.prompt.pending()).toStrictEqual(offer('2.0.0'));
  });

  test('the offer says when this computer cannot install', () => {
    const env = setup();
    env.state.canInstall = false;
    jest.advanceTimersByTime(5000);
    env.finish('2.0.0');
    expect(asked(env)).toEqual([['update-prompt', offer('2.0.0', false)]]);
  });

  test('a result that arrives inside the check call is asked about', () => {
    const env = setup();
    env.updater.check.mockImplementation(() => env.finish('2.0.0'));
    jest.advanceTimersByTime(5000);
    expect(asked(env)).toEqual([['update-prompt', offer('2.0.0')]]);
  });

  test('a check the app did not start sends nothing', () => {
    const env = setup();
    env.push({ phase: 'checking' });
    env.finish('2.0.0');
    expect(asked(env)).toEqual([]);
    expect(env.prompt.pending()).toBeNull();
  });

  test.each([
    ['no update', null, 'not-available'],
    ['an error', null, 'error'],
    ['an offer with no version', null, 'available'],
  ])('an automatic check with %s sends nothing, and a later manual one neither', (_l, version, phase) => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    env.finish(version, phase);
    expect(checks(env)).toBe(1);
    env.push({ phase: 'checking' });
    env.finish('2.0.0');
    expect(asked(env)).toEqual([]);
  });

  test('no check runs while a question is open', () => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    env.finish('2.0.0');
    jest.advanceTimersByTime(3 * HOUR);
    expect(checks(env)).toBe(1);
  });

  test('pending is null when the updater no longer offers that version', () => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    env.finish('2.0.0');
    env.state = { ...env.state, phase: 'downloading' };
    expect(env.prompt.pending()).toBeNull();
    env.state = { ...env.state, phase: 'available', version: '2.0.1' };
    expect(env.prompt.pending()).toBeNull();
    env.state = { ...env.state, version: '2.0.0' };
    expect(env.prompt.pending()).toStrictEqual(offer('2.0.0'));
  });

  test('a sign-out hides the question, and the next tick drops it', () => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    env.finish('2.0.0');
    env.signedIn = false;
    expect(env.prompt.pending()).toBeNull();
    jest.advanceTimersByTime(60000);
    env.signedIn = true;
    expect(env.prompt.pending()).toBeNull();
  });

  test('pending() while signed out drops the question before any tick', () => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    env.finish('2.0.0');
    env.signedIn = false;
    expect(env.prompt.pending()).toBeNull();
    env.signedIn = true;
    expect(env.prompt.pending()).toBeNull();
  });

  test.each([
    ['a tick', () => jest.advanceTimersByTime(60000)],
    ['pending()', (env) => env.prompt.pending()],
  ])('after %s drops the offer signed out, the first tick after sign-in checks', (_l, drop) => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    env.finish('2.0.0');
    env.signedIn = false;
    drop(env);
    expect(checks(env)).toBe(1);
    env.signedIn = true;
    jest.advanceTimersByTime(60000);
    expect(checks(env)).toBe(2);
    env.finish('2.0.0');
    expect(asked(env)).toHaveLength(2);
  });

  test('a result that arrives signed out sends no question and keeps none', () => {
    const env = setup();
    jest.advanceTimersByTime(5000);
    expect(checks(env)).toBe(1);
    env.signedIn = false;
    env.finish('2.0.0');
    expect(asked(env)).toEqual([]);
    env.signedIn = true;
    expect(env.prompt.pending()).toBeNull();
  });
});

describe('answers', () => {
  const asking = (env, version = '2.0.0') => env.autoCheck(env.clock, version);

  test('later asks again after a day and not a minute before', () => {
    const env = setupAt();
    asking(env);
    expect(env.prompt.answer('later')).toStrictEqual(env.state);
    expect(env.prefs).toEqual({ skip: null, later: { version: '2.0.0', at: T0 + 86400000 } });
    expect(env.updater.updateNow).not.toHaveBeenCalled();
    expect(env.prompt.pending()).toBeNull();

    env.autoCheck(T0 + 86400000 - 60000, '2.0.0');
    expect(asked(env)).toHaveLength(1);
    env.autoCheck(T0 + 86400000, '2.0.0');
    expect(asked(env)).toHaveLength(2);
  });

  test('later uses remindMs', () => {
    const env = setupAt({ remindMs: 4000 });
    asking(env);
    env.prompt.answer('later');
    expect(env.prefs.later).toEqual({ version: '2.0.0', at: T0 + 4000 });
  });

  test('later for one version does not silence the next one', () => {
    const env = setupAt();
    asking(env);
    env.prompt.answer('later');
    env.autoCheck(T0 + HOUR, '2.0.1');
    expect(asked(env)[1]).toEqual(['update-prompt', offer('2.0.1')]);
  });

  test('never silences that version for good, and not the next one', () => {
    const env = setupAt({ prefs: { skip: null, later: { version: '1.5.0', at: T0 } } });
    asking(env);
    env.prompt.answer('never');
    expect(env.prefs).toEqual({ skip: '2.0.0', later: null });
    expect(env.updater.updateNow).not.toHaveBeenCalled();
    env.autoCheck(T0 + 400 * 86400000, '2.0.0');
    expect(asked(env)).toHaveLength(1);
    env.autoCheck(T0 + 401 * 86400000, '2.0.1');
    expect(asked(env)).toHaveLength(2);
  });

  test('update starts the update once, keeps the skipped version and snoozes', () => {
    const env = setupAt({ prefs: { skip: '1.5.0', later: null } });
    asking(env);
    expect(env.prompt.answer('update')).toBe('updating');
    expect(env.updater.updateNow).toHaveBeenCalledTimes(1);
    expect(env.prefs).toEqual({ skip: '1.5.0', later: { version: '2.0.0', at: T0 + 86400000 } });
    env.autoCheck(T0 + HOUR, '2.0.0');
    expect(asked(env)).toHaveLength(1);
  });

  test('with no question open an answer changes nothing', () => {
    const env = setupAt();
    for (const choice of ['update', 'later', 'never']) {
      expect(env.prompt.answer(choice)).toStrictEqual(env.state);
    }
    expect(env.setPrefs).not.toHaveBeenCalled();
    expect(env.updater.updateNow).not.toHaveBeenCalled();
    // One question takes one answer.
    asking(env);
    env.prompt.answer('later');
    env.prompt.answer('never');
    expect(env.setPrefs).toHaveBeenCalledTimes(1);
    expect(env.prefs.skip).toBeNull();
  });

  test('a choice that cannot be saved still updates, and logs no error text', () => {
    const env = setupAt();
    asking(env);
    env.setPrefs.mockImplementation(() => { throw new Error('EACCES /home/jo/secret'); });
    expect(env.prompt.answer('update')).toBe('updating');
    const lines = Object.values(env.log).flatMap((fn) => fn.mock.calls.map((c) => c.join(' ')));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('secret');
  });
});
