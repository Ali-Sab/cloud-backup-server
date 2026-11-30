/** @jest-environment node */

'use strict';

const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { startSignIn, cleanDeviceName } = require('../src/main/signin');
const { delay, deferred, waitFor } = require('./helpers/tmp');

const SERVER = 'https://backup.example';
const CODE = 'c'.repeat(20) + 'SECRETCODE' + 'd'.repeat(13);
const ACCOUNT_ID = 'a'.repeat(32);
const OK_BODY = {
  token: 'tok-9', session_id: 3, subject: 'user-1', account_id: ACCOUNT_ID, device_name: 'My PC',
};

const flows = [];
const listeners = [];

afterEach(async () => {
  for (const flow of flows.splice(0)) flow.cancel();
  await delay(20);
  // A listener that is still open would keep Jest running.
  for (const server of listeners.splice(0)) {
    if (server.listening) {
      server.closeAllConnections();
      server.close();
    }
  }
});

const recordingHttp = {
  ...http,
  createServer: (...args) => {
    const server = http.createServer(...args);
    listeners.push(server);
    return server;
  },
};

/** Starts a flow. `url` resolves with the URL that the flow opens in the browser. */
function start(overrides = {}) {
  const opened = deferred();
  const openExternal = jest.fn(async (url) => { opened.resolve(new URL(url)); });
  const postJson = jest.fn(async () => ({ status: 200, body: OK_BODY }));
  const deps = {
    serverUrl: SERVER + '/', deviceName: 'My PC', openExternal, postJson,
    http: recordingHttp, crypto, timeoutMs: 4000, ...overrides,
  };
  const flow = startSignIn(deps);
  flows.push(flow);
  const outcome = { state: 'pending' };
  flow.promise.then(
    (value) => Object.assign(outcome, { state: 'resolved', value }),
    (error) => Object.assign(outcome, { state: 'rejected', error }),
  );
  const url = opened.promise;
  return { flow, outcome, url, deps };
}

function request(port, target, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: target, method, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** The port and a callback builder for an opened sign-in URL. */
async function browser(url) {
  const u = await url;
  const port = Number(u.searchParams.get('port'));
  const state = u.searchParams.get('state');
  const callback = (params) => request(port, '/callback?' + new URLSearchParams(params));
  return { u, port, state, callback, good: () => callback({ code: CODE, state }) };
}

function connectError(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.on('connect', () => { socket.destroy(); resolve(null); });
    socket.on('error', (e) => resolve(e.code));
  });
}

async function expectClosed(port) {
  await delay(50);
  expect(await connectError(port)).toBe('ECONNREFUSED');
}

const signInError = (code) => ({ name: 'SignInError', code });

function expectPageHeaders(res) {
  expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['content-security-policy']).toBe("default-src 'none'");
  expect(res.headers.connection).toBe('close');
}

describe('startSignIn', () => {
  test('G1: opens the device sign-in URL, exchanges the code and answers the browser', async () => {
    const t = start();
    const b = await browser(t.url);
    expect(b.u.origin + b.u.pathname).toBe(SERVER + '/backup/oauth/start');
    expect([...b.u.searchParams.keys()].sort()).toEqual(['challenge', 'device_name', 'mode', 'port', 'state']);
    expect(b.u.searchParams.get('mode')).toBe('device');
    expect(b.u.searchParams.get('device_name')).toBe('My PC');
    expect(b.state).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(b.u.searchParams.get('challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.port).toBeGreaterThan(0);

    const page = await b.good();
    expect(page.status).toBe(200);
    expect(page.body).toContain('Signed in. You can close this tab.');
    await expect(t.flow.promise).resolves.toEqual({
      token: 'tok-9', subject: 'user-1', deviceName: 'My PC', accountId: ACCOUNT_ID,
    });

    expect(t.deps.openExternal).toHaveBeenCalledTimes(1);
    expect(t.deps.postJson).toHaveBeenCalledTimes(1);
    const [target, body] = t.deps.postJson.mock.calls[0];
    expect(target).toBe(SERVER + '/backup/api/device/token');
    expect(Object.keys(body).sort()).toEqual(['code', 'code_verifier']);
    expect(body.code).toBe(CODE);
    expect(body.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(crypto.createHash('sha256').update(body.code_verifier).digest('base64url'))
      .toBe(b.u.searchParams.get('challenge'));
    await expectClosed(b.port);
  });

  test('G1: each flow has its own state and challenge', async () => {
    const a = await browser(start().url);
    const b = await browser(start().url);
    expect(a.state).not.toBe(b.state);
    expect(a.u.searchParams.get('challenge')).not.toBe(b.u.searchParams.get('challenge'));
  });

  test('G1: returns at once with a promise and cancel', async () => {
    const t = start();
    expect(typeof t.flow.cancel).toBe('function');
    expect(typeof t.flow.promise.then).toBe('function');
    expect(t.outcome.state).toBe('pending');
    await t.url;
  });

  test.each(['http://remote.example', 'not a url'])('G1: the server URL %j rejects and opens nothing', async (serverUrl) => {
    const t = start({ serverUrl });
    await expect(t.flow.promise).rejects.toThrow('invalid_server_url');
    expect(t.deps.openExternal).not.toHaveBeenCalled();
  });

  test('G2: a wrong or missing state gets 400 and the flow waits until the timeout', async () => {
    const t = start({ timeoutMs: 1500 });
    const b = await browser(t.url);
    const sameLength = (b.state[0] === 'A' ? 'B' : 'A') + b.state.slice(1);
    for (const params of [
      { code: CODE, state: sameLength }, { code: CODE, state: 'short' }, { code: CODE, state: b.state + 'x' },
      { code: CODE }, { code: CODE, state: '' }, { error: 'access_denied', state: sameLength },
      { code: CODE, state: '\u00E9'.repeat(b.state.length) },
    ]) {
      expect((await b.callback(params)).status).toBe(400);
    }
    expect(t.outcome.state).toBe('pending');
    await expect(t.flow.promise).rejects.toMatchObject(signInError('timeout'));
    expect(t.deps.postJson).not.toHaveBeenCalled();
  });

  test('G2: another path or method gets 404 and the flow stays pending', async () => {
    const t = start();
    const b = await browser(t.url);
    const query = '?' + new URLSearchParams({ code: CODE, state: b.state });
    expect((await request(b.port, '/' + query)).status).toBe(404);
    expect((await request(b.port, '/callback/x' + query)).status).toBe(404);
    expect((await request(b.port, '/favicon.ico')).status).toBe(404);
    expect((await request(b.port, '/callback' + query, 'POST')).status).toBe(404);
    expect(t.deps.postJson).not.toHaveBeenCalled();
    expect(t.outcome.state).toBe('pending');
  });

  test('G2: a good state with no code gets 400, and a later full callback works', async () => {
    const t = start();
    const b = await browser(t.url);
    expect((await b.callback({ state: b.state })).status).toBe(400);
    expect(t.outcome.state).toBe('pending');
    expect((await b.good()).status).toBe(200);
    await expect(t.flow.promise).resolves.toMatchObject({ token: 'tok-9' });
  });

  test('G3: error=access_denied rejects and shows the failure page', async () => {
    const t = start();
    const b = await browser(t.url);
    const page = await b.callback({ error: 'access_denied', state: b.state });
    expect(page.body).toContain('Sign-in failed. Return to the app and try again.');
    expectPageHeaders(page);
    await expect(t.flow.promise).rejects.toMatchObject(signInError('access_denied'));
    expect(t.deps.postJson).not.toHaveBeenCalled();
    await expectClosed(b.port);
  });

  test('G3: any error value with a good state is access_denied, also with a code', async () => {
    const t = start();
    const b = await browser(t.url);
    await b.callback({ error: 'other', code: CODE, state: b.state });
    await expect(t.flow.promise).rejects.toMatchObject(signInError('access_denied'));
    expect(t.deps.postJson).not.toHaveBeenCalled();
  });

  test('G4: the timeout rejects and closes the port', async () => {
    const t = start({ timeoutMs: 50 });
    await expect(t.flow.promise).rejects.toMatchObject(signInError('timeout'));
    const u = await t.url;
    await expectClosed(Number(u.searchParams.get('port')));
  });

  test('G4: the timeout also covers a slow exchange, and a late result is ignored', async () => {
    const exchange = deferred();
    const t = start({ timeoutMs: 200, postJson: jest.fn(() => exchange.promise) });
    const b = await browser(t.url);
    const pending = b.good().catch(() => null);
    await expect(t.flow.promise).rejects.toMatchObject(signInError('timeout'));
    exchange.resolve({ status: 200, body: OK_BODY });
    await pending;
    await delay(20);
    expect(t.outcome.state).toBe('rejected');
    expect(t.outcome.error.code).toBe('timeout');
  });

  test('G5: the listener is bound to 127.0.0.1 on the port in the URL', async () => {
    const before = listeners.length;
    const t = start();
    const b = await browser(t.url);
    expect(listeners.length).toBe(before + 1);
    expect(listeners[before].address()).toMatchObject({ address: '127.0.0.1', port: b.port });
  });

  test('G5: a listen failure gives listen_failed and opens nothing', async () => {
    const failing = {
      ...http,
      createServer: () => {
        const server = new EventEmitter();
        server.listening = false;
        server.listen = () => {
          process.nextTick(() => server.emit('error', Object.assign(new Error('denied'), { code: 'EACCES' })));
          return server;
        };
        server.close = (cb) => { if (cb) process.nextTick(cb); return server; };
        server.closeAllConnections = () => {};
        server.address = () => null;
        return server;
      },
    };
    const t = start({ http: failing });
    await expect(t.flow.promise).rejects.toMatchObject(signInError('listen_failed'));
    expect(t.deps.openExternal).not.toHaveBeenCalled();
  });

  test('G6: cancel rejects cancelled, closes the port, and a second cancel does nothing', async () => {
    const t = start();
    const b = await browser(t.url);
    t.flow.cancel();
    t.flow.cancel();
    await expect(t.flow.promise).rejects.toMatchObject(signInError('cancelled'));
    await expectClosed(b.port);
    expect(() => t.flow.cancel()).not.toThrow();
  });

  test('G6: cancel right after the start leaves no listener', async () => {
    const t = start();
    t.flow.cancel();
    await expect(t.flow.promise).rejects.toMatchObject(signInError('cancelled'));
    await delay(80);
    expect(listeners.every((s) => !s.listening)).toBe(true);
  });

  test('G6: a result that arrives after cancel is ignored', async () => {
    const exchange = deferred();
    const t = start({ postJson: jest.fn(() => exchange.promise) });
    const b = await browser(t.url);
    const pending = b.good().catch(() => null);
    await waitFor(() => t.deps.postJson.mock.calls.length === 1);
    t.flow.cancel();
    await expect(t.flow.promise).rejects.toMatchObject(signInError('cancelled'));
    exchange.resolve({ status: 200, body: OK_BODY });
    await pending;
    await delay(20);
    expect(t.outcome.error.code).toBe('cancelled');
  });

  test('G6: cancel after success does nothing', async () => {
    const t = start();
    const b = await browser(t.url);
    await b.good();
    await t.flow.promise;
    t.flow.cancel();
    await delay(10);
    expect(t.outcome.state).toBe('resolved');
  });

  test('G7: two valid callbacks give one exchange, and the second gets 409', async () => {
    const exchange = deferred();
    const t = start({ postJson: jest.fn(() => exchange.promise) });
    const b = await browser(t.url);
    let firstAnswered = false;
    const first = b.good().then((r) => { firstAnswered = true; return r; });
    first.catch(() => {});
    await waitFor(() => t.deps.postJson.mock.calls.length === 1);
    expect((await b.good()).status).toBe(409);
    // The browser gets its page only after the exchange.
    expect(firstAnswered).toBe(false);
    exchange.resolve({ status: 200, body: OK_BODY });
    expect((await first).status).toBe(200);
    await expect(t.flow.promise).resolves.toMatchObject({ subject: 'user-1' });
    expect(t.deps.postJson).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a 400', async () => ({ status: 400, body: { error: 'invalid_grant' } }), 'exchange_failed'],
    ['a 500', async () => ({ status: 500, body: null }), 'exchange_failed'],
    ['a 201', async () => ({ status: 201, body: OK_BODY }), 'exchange_failed'],
    ['a 200 with a null body', async () => ({ status: 200, body: null }), 'exchange_failed'],
    ['a 200 with no token', async () => ({ status: 200, body: { ...OK_BODY, token: undefined } }), 'exchange_failed'],
    ['a 200 with an empty token', async () => ({ status: 200, body: { ...OK_BODY, token: '' } }), 'exchange_failed'],
    ['a 200 with a numeric subject', async () => ({ status: 200, body: { ...OK_BODY, subject: 5 } }), 'exchange_failed'],
    ['a 200 with no device name', async () => ({ status: 200, body: { ...OK_BODY, device_name: '' } }), 'exchange_failed'],
    ['a 200 with no account ID',
      async () => ({ status: 200, body: { ...OK_BODY, account_id: undefined } }), 'exchange_failed'],
    ['a 200 with a short account ID',
      async () => ({ status: 200, body: { ...OK_BODY, account_id: 'a'.repeat(31) } }), 'exchange_failed'],
    ['a 200 with an uppercase account ID',
      async () => ({ status: 200, body: { ...OK_BODY, account_id: 'A'.repeat(32) } }), 'exchange_failed'],
    ['a 200 with a numeric account ID',
      async () => ({ status: 200, body: { ...OK_BODY, account_id: Number('1'.repeat(32)) } }), 'exchange_failed'],
    ['a 200 with an account ID in an array',
      async () => ({ status: 200, body: { ...OK_BODY, account_id: [ACCOUNT_ID] } }), 'exchange_failed'],
    ['a throw', async () => { throw new Error('offline'); }, 'exchange_failed'],
    ['a 429', async () => ({ status: 429, body: null }), 'rate_limited'],
  ])('G8: %s from the exchange gives the matching error and the failure page', async (_label, impl, code) => {
    const t = start({ postJson: jest.fn(impl) });
    const b = await browser(t.url);
    const page = await b.good();
    expect(page.body).toContain('Sign-in failed. Return to the app and try again.');
    expect(page.body).not.toContain('SECRETCODE');
    expectPageHeaders(page);
    await expect(t.flow.promise).rejects.toMatchObject(signInError(code));
    await expectClosed(b.port);
  });

  test('G8: a rejected openExternal gives open_failed and closes the port', async () => {
    let port;
    const t = start({
      openExternal: jest.fn(async (url) => {
        port = Number(new URL(url).searchParams.get('port'));
        throw new Error('no browser');
      }),
    });
    await expect(t.flow.promise).rejects.toMatchObject(signInError('open_failed'));
    await expectClosed(port);
  });

  test('G9: the success page has the stated headers and echoes no request data', async () => {
    const t = start();
    const b = await browser(t.url);
    const page = await b.callback({ code: CODE, state: b.state, extra: 'ECHOCHECK' });
    expectPageHeaders(page);
    expect(page.body).not.toContain('SECRETCODE');
    expect(page.body).not.toContain(b.state);
    expect(page.body).not.toContain('ECHOCHECK');
    expect(page.body).not.toContain('tok-9');
  });
});

describe('device name in the sign-in URL', () => {
  test('G11: the URL has the cleaned name, and the result has the name from the server', async () => {
    const t = start({ deviceName: '  a\u0000' + 'b'.repeat(80) });
    const b = await browser(t.url);
    expect(b.u.searchParams.get('device_name')).toBe('a' + 'b'.repeat(63));
    await b.good();
    await expect(t.flow.promise).resolves.toMatchObject({ deviceName: 'My PC' });
  });
});

/** Sends a request line exactly as written. `reply` has the status, or null if no answer comes. */
function rawRequest(port, target) {
  const socket = net.connect({ host: '127.0.0.1', port });
  const reply = new Promise((resolve) => {
    let data = '';
    const finish = () => {
      clearTimeout(limit);
      socket.destroy();
      const match = /^HTTP\/1\.1 (\d{3})/.exec(data);
      resolve(match ? Number(match[1]) : null);
    };
    const limit = setTimeout(finish, 1500);
    socket.setEncoding('utf8');
    socket.on('data', (d) => { data += d; });
    socket.on('end', finish);
    socket.on('close', finish);
    socket.on('error', finish);
    socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  });
  return { socket, reply };
}

describe('request targets that do not parse', () => {
  test.each(['//', '//[', '//a:99999'])('the target %j gets 404, and sign-in still works', async (target) => {
    const t = start();
    const b = await browser(t.url);
    await expect(rawRequest(b.port, target).reply).resolves.toBe(404);
    expect(t.outcome.state).toBe('pending');
    expect(t.deps.postJson).not.toHaveBeenCalled();
    expect((await b.good()).status).toBe(200);
    await expect(t.flow.promise).resolves.toMatchObject({ token: 'tok-9' });
  });
});

describe('a browser that disconnects during the exchange', () => {
  /** Sends a valid callback, drops the connection while the exchange waits, and gives the server time to see it. */
  async function disconnectDuringExchange() {
    const exchange = deferred();
    const t = start({ postJson: jest.fn(() => exchange.promise) });
    const b = await browser(t.url);
    const listener = listeners[listeners.length - 1];
    let serverSawClose = false;
    listener.prependListener('request', (_req, res) => res.once('close', () => { serverSawClose = true; }));
    const raw = rawRequest(b.port, '/callback?' + new URLSearchParams({ code: CODE, state: b.state }));
    await waitFor(() => t.deps.postJson.mock.calls.length === 1);
    raw.socket.destroy();
    await waitFor(() => serverSawClose);
    expect(t.outcome.state).toBe('pending');
    expect(listener.listening).toBe(true);
    return { t, b, listener, exchange };
  }

  test('a good exchange still resolves, and the listener closes', async () => {
    const { t, b, listener, exchange } = await disconnectDuringExchange();
    exchange.resolve({ status: 200, body: OK_BODY });
    await expect(t.flow.promise).resolves.toEqual({
      token: 'tok-9', subject: 'user-1', deviceName: 'My PC', accountId: ACCOUNT_ID,
    });
    await waitFor(() => !listener.listening, 1000);
    await expectClosed(b.port);
  });

  test('a failed exchange still rejects, and the listener closes', async () => {
    const { t, b, listener, exchange } = await disconnectDuringExchange();
    exchange.resolve({ status: 500, body: null });
    await expect(t.flow.promise).rejects.toMatchObject(signInError('exchange_failed'));
    await waitFor(() => !listener.listening, 1000);
    await expectClosed(b.port);
  });
});

describe('cleanDeviceName', () => {
  test.each([
    ['trims spaces', '  My PC  ', 'My PC'],
    ['removes control characters', 'a\u0000b\nc\u007Fd\u009Fe', 'abcde'],
    ['removes format characters', 'a\u200Bb\u202Ec\uFEFFd', 'abcd'],
    ['removes line and paragraph separators', 'a\u2028b\u2029c', 'abc'],
    ['removes unpaired surrogates', 'a\uD800b\uDC00c', 'abc'],
    ['keeps an emoji', 'PC \u{1F600}', 'PC \u{1F600}'],
  ])('G10: %s', (_label, input, expected) => {
    expect(cleanDeviceName(input)).toBe(expected);
  });

  test('G10: keeps 64 code points and does not split an emoji', () => {
    expect(cleanDeviceName('a'.repeat(100))).toBe('a'.repeat(64));
    const cleaned = cleanDeviceName('a'.repeat(63) + '\u{1F600}tail');
    expect(cleaned).toBe('a'.repeat(63) + '\u{1F600}');
    expect(cleanDeviceName('\u{1F600}'.repeat(70))).toBe('\u{1F600}'.repeat(64));
  });

  test.each(['', '   ', '\u0000\u200B', null, undefined, 5, {}])('G10: %j becomes Desktop', (input) => {
    expect(cleanDeviceName(input)).toBe('Desktop');
  });
});
