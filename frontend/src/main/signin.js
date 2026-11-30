'use strict';

const { normalizeServerUrl, ACCOUNT_ID } = require('./config');

const DEFAULT_TIMEOUT_MS = 300000;
const MAX_DEVICE_NAME = 64;

// Fixed strings only. A page never echoes request data.
const OK_PAGE = '<!doctype html><title>Signed in</title><p>Signed in. You can close this tab.</p>';
const FAIL_PAGE = '<!doctype html><title>Sign-in failed</title><p>Sign-in failed. Return to the app and try again.</p>';
const PAGE_HEADERS = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'",
  Connection: 'close',
});

/** @returns {string} 1..64 code points, never empty */
function cleanDeviceName(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  // The server refuses control, format, separator and unpaired surrogate characters.
  const cleaned = s.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '');
  const cut = Array.from(cleaned.trim()).slice(0, MAX_DEVICE_NAME).join('').trim();
  return cut === '' ? 'Desktop' : cut;
}

class SignInError extends Error {
  /** codes: access_denied | timeout | cancelled | exchange_failed | rate_limited | listen_failed | open_failed */
  constructor(code) {
    super(code);
    this.name = 'SignInError';
    this.code = code;
  }
}

function reply(res, status, body, done) {
  res.writeHead(status, PAGE_HEADERS);
  res.end(body, done);
}

/**
 * deps: { serverUrl, deviceName, openExternal(url)->Promise, postJson(url, body)->Promise<{status,body}>,
 *         http = require('http'), crypto = require('crypto'), timeoutMs = DEFAULT_TIMEOUT_MS }
 * @returns {{promise: Promise<{token:string, subject:string, deviceName:string, accountId:string}>, cancel():void}}
 *   (returns at once). accountId is the server's 32 lowercase hex account ID.
 */
function startSignIn(deps) {
  const {
    serverUrl, deviceName, openExternal, postJson,
    http = require('http'), crypto = require('crypto'), timeoutMs = DEFAULT_TIMEOUT_MS,
  } = deps;

  let origin;
  try {
    origin = normalizeServerUrl(serverUrl);
  } catch (err) {
    return { promise: Promise.reject(err), cancel() {} };
  }

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  const device = cleanDeviceName(deviceName);

  let resolveFlow;
  let rejectFlow;
  const promise = new Promise((resolve, reject) => {
    resolveFlow = resolve;
    rejectFlow = reject;
  });

  let finished = false;
  let taken = false;
  let pendingRes = null;
  let timer = null;
  let server = null;
  let closed = false;

  // Stops the listener once the given response has been sent.
  const close = (res) => {
    if (closed) return;
    closed = true;
    if (!server) return;
    const stop = () => {
      server.close();
      server.closeAllConnections();
    };
    if (res && !res.writableEnded) res.once('close', stop);
    else stop();
  };

  // The first call decides. A later result, such as a late exchange, changes nothing.
  const complete = (code, value, res, page) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    const target = res || pendingRes;
    pendingRes = null;
    if (target && !target.writableEnded) {
      // A destroyed response never ends, so do not wait for it.
      if (target.destroyed) {
        close(null);
      } else {
        target.once('close', () => close(null));
        reply(target, 200, res ? page : FAIL_PAGE, () => close(target));
      }
    } else {
      close(null);
    }
    if (code) rejectFlow(new SignInError(code));
    else resolveFlow(value);
  };

  // Returns { code } or { value }. It never throws.
  const exchange = async (code) => {
    let out;
    try {
      out = await postJson(origin + '/backup/api/device/token', { code, code_verifier: verifier });
    } catch (err) {
      return { code: 'exchange_failed' };
    }
    if (out && out.status === 429) return { code: 'rate_limited' };
    const body = out && out.body;
    const ok = out && out.status === 200 && body && typeof body === 'object'
      && typeof body.token === 'string' && body.token !== ''
      && typeof body.subject === 'string' && body.subject !== ''
      && typeof body.device_name === 'string' && body.device_name !== ''
      && typeof body.account_id === 'string' && ACCOUNT_ID.test(body.account_id);
    if (!ok) return { code: 'exchange_failed' };
    return { value: { token: body.token, subject: body.subject, deviceName: body.device_name, accountId: body.account_id } };
  };

  const onRequest = (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch (err) {
      // A malformed request target gets the same reply as an unknown path.
      reply(res, 404, '<!doctype html><p>Not found.</p>');
      return;
    }
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      reply(res, 404, '<!doctype html><p>Not found.</p>');
      return;
    }
    // Compare bytes in constant time. A length check comes first, because timingSafeEqual needs equal lengths.
    const got = Buffer.from(url.searchParams.get('state') || '', 'utf8');
    const want = Buffer.from(state, 'utf8');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      reply(res, 400, '<!doctype html><p>Bad request.</p>');
      return;
    }
    if (taken) {
      reply(res, 409, '<!doctype html><p>Sign-in already in progress.</p>');
      return;
    }
    if (url.searchParams.has('error')) {
      taken = true;
      complete('access_denied', null, res, FAIL_PAGE);
      return;
    }
    const code = url.searchParams.get('code');
    if (!code) {
      reply(res, 400, '<!doctype html><p>Bad request.</p>');
      return;
    }
    // Set before the await, so a second valid callback gets 409.
    taken = true;
    pendingRes = res;
    exchange(code).then((r) => {
      if (r.code) complete(r.code, null, res, FAIL_PAGE);
      else complete(null, r.value, res, OK_PAGE);
    });
  };

  timer = setTimeout(() => complete('timeout', null), timeoutMs);

  server = http.createServer(onRequest);
  server.on('error', () => complete('listen_failed', null));
  server.listen(0, '127.0.0.1', () => {
    // A cancel or timeout can happen while the listen is still pending.
    if (finished) {
      close(null);
      return;
    }
    const params = new URLSearchParams({
      mode: 'device',
      port: String(server.address().port),
      state,
      challenge,
      device_name: device,
    });
    Promise.resolve()
      .then(() => openExternal(origin + '/backup/oauth/start?' + params.toString()))
      .catch(() => complete('open_failed', null));
  });

  return {
    promise,
    cancel() {
      complete('cancelled', null);
    },
  };
}

module.exports = { startSignIn, cleanDeviceName, SignInError, DEFAULT_TIMEOUT_MS };
