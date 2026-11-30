/**
 * Unit tests for auth.js pure functions: renderSessionState and signInErrorText, and for escapeHtml.
 * All tests run in Jest/jsdom. No backend or Electron is required.
 */

'use strict';

global.window = global.window || {};
window._testMode = true;

const { escapeHtml } = require('../src/renderer/api-client');
const auth = require('../src/renderer/auth');

const { renderSessionState, signInErrorText } = auth;

describe('renderSessionState', () => {
  test('C5: a session with a subject is logged in, with the device name', () => {
    const data = {
      subject: 'user-1', account_id: 'a'.repeat(32), kind: 'device', device_name: 'My PC', session_id: 3,
    };
    expect(renderSessionState(data)).toStrictEqual({ type: 'logged-in', subject: 'user-1', deviceName: 'My PC' });
  });

  test('C5: data with no non-empty string subject is logged out', () => {
    const cases = [
      null, undefined, {}, { subject: '', device_name: 'My PC' }, { subject: 5 },
      { logged_in: true, user: { email: 'a@example.com' } },
    ];
    for (const data of cases) expect(renderSessionState(data)).toStrictEqual({ type: 'logged-out' });
  });
});

describe('signInErrorText', () => {
  test.each([
    ['cancelled', null],
    ['already_signed_in', null],
    ['timeout', 'Sign-in timed out.'],
    ['access_denied', 'Sign-in was refused.'],
    ['rate_limited', 'Too many sign-in attempts. Try again in a minute.'],
    ['open_failed', 'Could not open the browser.'],
    ['listen_failed', 'Could not start sign-in on this computer.'],
    ['sign_in_in_progress', 'Sign-in is already in progress.'],
    ['token_store_failed', 'Could not save the sign-in on this computer.'],
    ['exchange_failed', 'Sign-in failed. Try again.'],
    ['internal_error', 'Sign-in failed. Try again.'],
    [undefined, 'Sign-in failed. Try again.'],
    ['constructor', 'Sign-in failed. Try again.'],
    ['toString', 'Sign-in failed. Try again.'],
    ['__proto__', 'Sign-in failed. Try again.'],
  ])('C6: %s gives %j', (code, text) => {
    expect(signInErrorText(code)).toBe(text);
  });
});

describe('auth.js exports', () => {
  test('are renderSessionState and signInErrorText only', () => {
    expect(Object.keys(auth).sort()).toEqual(['renderSessionState', 'signInErrorText']);
  });
});

describe('escapeHtml', () => {
  test('escapes < and > characters', () => {
    expect(escapeHtml('<script>')).not.toContain('<script>');
    expect(escapeHtml('<script>')).toContain('&lt;');
  });

  test('escapes & character', () => {
    expect(escapeHtml('a & b')).toBe('a &amp; b');
  });

  test('returns plain strings unchanged', () => {
    expect(escapeHtml('hello world')).toBe('hello world');
  });

  test('coerces non-string input to string without throwing', () => {
    expect(() => escapeHtml(42)).not.toThrow();
    expect(escapeHtml(42)).toBe('42');
  });
});
