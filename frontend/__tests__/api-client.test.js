/**
 * Tests for api-client.js: APIClient on top of the preload bridge, and its errors.
 * All tests run in Jest/jsdom. No backend or Electron is required.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const {
  APIClient, AuthExpiredError, ApiError, escapeHtml, AUTH_CHECK_MESSAGE,
} = require('../src/renderer/api-client');

const reply = (status, body = null) => ({ ok: true, data: { status, body } });
const failure = (code) => ({ ok: false, error: { code } });

let apiRequest;

function bridge(result) {
  apiRequest = jest.fn(async () => result);
  window.electronAPI = { apiRequest };
}

beforeEach(() => {
  global.fetch = jest.fn();
});

afterEach(() => {
  // The page sends no requests itself.
  expect(global.fetch).not.toHaveBeenCalled();
  delete window.electronAPI;
});

const caught = (promise) => promise.then(
  (value) => { throw new Error('resolved: ' + JSON.stringify(value)); },
  (err) => err,
);

describe('APIClient.request', () => {
  test('C1: a request defaults to GET and has no body key', async () => {
    bridge(reply(200, {}));
    await APIClient.request('/backup/api/folders');
    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(apiRequest.mock.calls[0]).toStrictEqual([{ method: 'GET', path: '/backup/api/folders' }]);
  });

  test('C1: a method with no body sends no body key', async () => {
    bridge(reply(204));
    await APIClient.request('/backup/api/devices/3', { method: 'DELETE' });
    expect(apiRequest.mock.calls[0]).toStrictEqual([{ method: 'DELETE', path: '/backup/api/devices/3' }]);
  });

  test('C1: method, path and body are passed, with the body as an object', async () => {
    bridge(reply(201, { id: 1 }));
    await APIClient.request('/backup/api/folders', { method: 'POST', body: { name: 'Docs' } });
    expect(apiRequest.mock.calls[0])
      .toStrictEqual([{ method: 'POST', path: '/backup/api/folders', body: { name: 'Docs' } }]);
  });

  test.each([
    [200, true], [201, true], [204, true], [299, true], [199, false], [300, false],
    [403, false], [404, false], [409, false], [410, false], [500, false],
  ])('C1: status %d resolves with ok %s', async (status, ok) => {
    const body = { n: status };
    bridge(reply(status, body));
    const resp = await APIClient.request('/backup/api/folders');
    expect(resp.ok).toBe(ok);
    expect(resp.status).toBe(status);
    await expect(resp.json()).resolves.toEqual(body);
  });

  test('C2: a signed_out result throws AuthExpiredError', async () => {
    bridge(failure('signed_out'));
    const err = await caught(APIClient.request('/backup/api/session'));
    expect(err).toBeInstanceOf(AuthExpiredError);
  });

  test('C2: status 401 throws AuthExpiredError', async () => {
    bridge(reply(401, { error: 'authentication required' }));
    const err = await caught(APIClient.request('/backup/api/session'));
    expect(err).toBeInstanceOf(AuthExpiredError);
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });

  test.each(['network', 'timeout', 'no_server', 'invalid_argument', 'forbidden', 'internal_error'])(
    'C2: a %s result throws ApiError with that code', async (code) => {
      bridge(failure(code));
      const err = await caught(APIClient.request('/backup/api/session'));
      expect(err).toBeInstanceOf(ApiError);
      expect(err).not.toBeInstanceOf(AuthExpiredError);
      expect(err.name).toBe('ApiError');
      expect(err.code).toBe(code);
    });

  test('C2: a 503 auth_check_unavailable throws an error with that message', async () => {
    bridge(reply(503, { error: 'auth_check_unavailable' }));
    const err = await caught(APIClient.request('/backup/api/session'));
    expect(err.message).toBe('auth_check_unavailable');
    expect(err).not.toBeInstanceOf(AuthExpiredError);
    expect(err).not.toBeInstanceOf(ApiError);
  });

  test.each([
    ['a busy 503', 503, { error: 'server is busy' }],
    ['a 503 with no body', 503, null],
    ['a 500 that names the auth check', 500, { error: 'auth_check_unavailable' }],
  ])('C2: %s returns normally', async (_label, status, body) => {
    bridge(reply(status, body));
    const resp = await APIClient.request('/backup/api/session');
    expect(resp.ok).toBe(false);
    expect(resp.status).toBe(status);
    await expect(resp.json()).resolves.toEqual(body);
  });

  test('the client has no direct network or refresh functions', () => {
    for (const name of ['BASE_URL', 'post', 'put', 'tryRefresh']) {
      expect(APIClient).not.toHaveProperty(name);
    }
    expect(typeof APIClient.request).toBe('function');
  });
});

describe('errors and shared values', () => {
  test('AuthExpiredError is an Error with its name and message', () => {
    const err = new AuthExpiredError();
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('AuthExpiredError');
    expect(err.message).toBe('Session expired — please sign in again');
  });

  test('in a page, the script sets its globals and uses the bridge', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/renderer/api-client.js'), 'utf8');
    const pageBridge = jest.fn(async () => reply(200, { a: 1 }));
    const page = { electronAPI: { apiRequest: pageBridge } };
    // `module` is not in scope here, as in a page.
    new Function('window', 'document', source)(page, document);
    expect(typeof page.APIClient.request).toBe('function');
    expect(typeof page.AuthExpiredError).toBe('function');
    expect(typeof page.escapeHtml).toBe('function');
    expect(typeof page.ApiError).toBe('function');
    expect(page.AUTH_CHECK_MESSAGE).toBe(AUTH_CHECK_MESSAGE);
    expect(AUTH_CHECK_MESSAGE).toBe('The server cannot check your sign-in right now. Try again later.');
    const resp = await page.APIClient.request('/backup/api/session');
    expect(resp.status).toBe(200);
    expect(pageBridge).toHaveBeenCalledTimes(1);
  });
});

describe('escapeHtml', () => {
  test('is still exported and escapes markup', () => {
    // Documents existing behaviour.
    expect(escapeHtml('<b>&</b>')).toBe('&lt;b&gt;&amp;&lt;/b&gt;');
  });
});
