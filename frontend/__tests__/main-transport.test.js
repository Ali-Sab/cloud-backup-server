/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createTransport, createPostJson, MAX_JSON_BYTES, MAX_ERROR_BYTES } = require('../src/main/transport');
const { fakeNet } = require('./helpers/fake-net');
const { makeTmp, cleanupTmp, write, sha256, delay, waitFor } = require('./helpers/tmp');

afterEach(cleanupTmp);

const BASE = 'https://backup.example';
const API = '/backup/api/folders/7/file/content?path=a%20b';
const SLOW = { jsonMs: 4000, idleMs: 4000, responseMs: 4000 };

function setup(script = {}, extra = {}) {
  const net = fakeNet(script);
  const state = { url: BASE + '/', token: 'tok-1' };
  const onUnauthorized = jest.fn();
  const transport = createTransport({
    getServerUrl: () => state.url,
    getToken: () => state.token,
    onUnauthorized,
    net,
    timeouts: SLOW,
    ...extra,
  });
  const dir = makeTmp();
  return { net, state, onUnauthorized, transport, dir, dest: path.join(dir, 'dest') };
}

const ok = (req) => req.respond(200, { fine: true });

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

const failsWith = (code, extra = {}) => ({ name: 'TransportError', code, ...extra });

const METHODS = {
  json: (t) => t.transport.json('GET', '/backup/api/session'),
  upload: (t) => t.transport.upload(API, write(t.dir, 'src', 'abc'), {}),
  download: (t) => t.transport.download(API, t.dest),
};

/** A script that answers every method with one status, body and headers. */
function answering(status, body, headers = {}, before = () => {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    onEnd: (req) => { before(); req.respond(status, text, headers); },
    fetch: async () => {
      before();
      const flat = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [].concat(v)[0]]));
      return new Response(text, { status, headers: flat });
    },
  };
}

describe('upload', () => {
  test('T1: streams a 5 MiB file in chunks of at most 64 KiB, with chunked encoding', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, { version_id: 1 }) });
    const data = crypto.randomBytes(5 * 1024 * 1024);
    const src = write(t.dir, 'big', data);
    const result = await t.transport.upload(API, src, { 'X-Checksum-SHA256': 'abc', 'X-File-Size': String(data.length) });
    expect(result).toEqual({ status: 200, body: { version_id: 1 }, retryAfterMs: null });
    expect(t.net.requests).toHaveLength(1);
    const [req] = t.net.requests;
    expect(req.options.method).toBe('PUT');
    expect(req.options.url).toBe(BASE + API);
    expect(req.chunkedAtWrite[0]).toBe(true);
    expect(req.headers['content-length']).toBeUndefined();
    expect(Math.max(...req.writes.map((w) => w.length))).toBeLessThanOrEqual(65536);
    expect(req.body().length).toBe(data.length);
    expect(sha256(req.body())).toBe(sha256(data));
    expect(req.headers.authorization).toBe('Bearer tok-1');
    expect(req.headers['content-type']).toBe('application/octet-stream');
    expect(req.headers['x-checksum-sha256']).toBe('abc');
    expect(req.headers['x-file-size']).toBe(String(data.length));
    expect(req.ended).toBe(true);
    expect(req.writeAfterEnd).toBe(false);
  });

  test('T1: a 0-byte file writes exactly one empty chunk before end', async () => {
    // Electron starts its chunked body only on the first write, so an unwritten empty body never ends.
    const t = setup({ onEnd: (req) => req.respond(200, { version_id: 1 }) });
    const src = write(t.dir, 'empty', '');
    const result = await t.transport.upload(API, src, { 'X-File-Size': '0' });
    expect(result).toEqual({ status: 200, body: { version_id: 1 }, retryAfterMs: null });
    const [req] = t.net.requests;
    expect(req.writes).toHaveLength(1);
    expect(req.writes[0]).toHaveLength(0);
    expect(req.chunkedAtWrite[0]).toBe(true);
    expect(req.body()).toHaveLength(0);
    expect(req.ended).toBe(true);
    expect(req.writeAfterEnd).toBe(false);
    expect(req.headers['content-length']).toBeUndefined();
  });

  test('T1: a non-empty file gets no extra empty chunk', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, { version_id: 1 }) });
    const src = write(t.dir, 'src', 'abc');
    await t.transport.upload(API, src, {});
    const [req] = t.net.requests;
    expect(req.writes).toHaveLength(1);
    expect(req.writes.filter((w) => w.length === 0)).toHaveLength(0);
    expect(req.body().toString()).toBe('abc');
    expect(req.ended).toBe(true);
  });

  test('T2: after write returns false, nothing more is written until drain', async () => {
    const t = setup({ onWrite: () => false, onEnd: ok });
    const data = crypto.randomBytes(300 * 1024);
    const done = t.transport.upload(API, write(t.dir, 'src', data), {});
    done.catch(() => {});
    await waitFor(() => t.net.requests.length === 1 && t.net.requests[0].writes.length === 1);
    const [req] = t.net.requests;
    let count = 1;
    while (!req.ended) {
      await delay(15);
      expect(req.writes.length).toBe(count);
      req.emit('drain');
      await waitFor(() => req.ended || req.writes.length > count);
      if (req.writes.length > count) count += 1;
    }
    await expect(done).resolves.toMatchObject({ status: 200 });
    expect(sha256(req.body())).toBe(sha256(data));
  });

  test('T9: an early 507 resolves with its body and stops the upload', async () => {
    const streams = [];
    const spyFs = {
      ...fs,
      createReadStream: (...args) => {
        const stream = fs.createReadStream(...args);
        streams.push(stream);
        return stream;
      },
    };
    const t = setup({
      onWrite: (req) => {
        if (req.writes.length === 1) setImmediate(() => req.respond(507, { error: 'server storage is full' }));
        return false;
      },
    }, { fs: spyFs });
    const result = await t.transport.upload(API, write(t.dir, 'src', Buffer.alloc(2 * 1024 * 1024)), {});
    expect(result).toEqual({ status: 507, body: { error: 'server storage is full' }, retryAfterMs: null });
    const [req] = t.net.requests;
    expect(streams).toHaveLength(1);
    expect(streams[0].destroyed).toBe(true);
    req.emit('drain');
    await delay(30);
    expect(req.writes).toHaveLength(1);
    expect(req.ended).toBe(false);
    expect(req.aborted).toBe(true);
  });

  test('T10: a request error gives network', async () => {
    const t = setup({ onEnd: (req) => req.emit('error', new Error('net::ERR_CONNECTION_RESET')) });
    await expect(METHODS.upload(t)).rejects.toMatchObject(failsWith('network'));
  });

  test('T10: a request abort before a response gives network', async () => {
    const t = setup({ onEnd: (req) => req.abort() });
    await expect(METHODS.upload(t)).rejects.toMatchObject(failsWith('network'));
  });

  test('T10: a broken response body gives network', async () => {
    const t = setup({
      onEnd: (req) => {
        const res = req.respond(200, null);
        res.write('{"a":');
        setImmediate(() => res.destroy(new Error('reset')));
      },
    });
    await expect(METHODS.upload(t)).rejects.toMatchObject(failsWith('network'));
  });

  test('T10: a missing file gives local_read with ENOENT', async () => {
    const t = setup();
    await expect(t.transport.upload(API, path.join(t.dir, 'none'), {}))
      .rejects.toMatchObject(failsWith('local_read', { fsCode: 'ENOENT' }));
    for (const req of t.net.requests) {
      expect(req.aborted).toBe(true);
      expect(req.ended).toBe(false);
    }
  });

  test('T10: a stalled body hits the idle timeout and aborts', async () => {
    const t = setup({ onWrite: () => false }, { timeouts: { jsonMs: 4000, idleMs: 60, responseMs: 4000 } });
    const src = write(t.dir, 'src', Buffer.alloc(200 * 1024));
    await expect(t.transport.upload(API, src, {})).rejects.toMatchObject(failsWith('timeout'));
    expect(t.net.requests[0].aborted).toBe(true);
  });

  test('T10: a slow body that keeps moving does not time out', async () => {
    const t = setup(
      { onWrite: (req) => { setTimeout(() => req.emit('drain'), 60); return false; }, onEnd: ok },
      { timeouts: { jsonMs: 4000, idleMs: 250, responseMs: 4000 } },
    );
    const src = write(t.dir, 'src', Buffer.alloc(8 * 65536));
    await expect(t.transport.upload(API, src, {})).resolves.toMatchObject({ status: 200 });
  });

  test('T10: no response after the body hits the response timeout and aborts', async () => {
    const t = setup({}, { timeouts: { jsonMs: 4000, idleMs: 4000, responseMs: 60 } });
    await expect(METHODS.upload(t)).rejects.toMatchObject(failsWith('timeout'));
    expect(t.net.requests[0].ended).toBe(true);
    expect(t.net.requests[0].aborted).toBe(true);
  });

  test('T10: after the body ends, the response timeout replaces the idle timeout', async () => {
    const t = setup(
      { onEnd: (req) => setTimeout(() => ok(req), 200) },
      { timeouts: { jsonMs: 4000, idleMs: 60, responseMs: 4000 } },
    );
    await expect(METHODS.upload(t)).resolves.toMatchObject({ status: 200 });
  });
});

describe('request rules', () => {
  test('T3: json, upload and download refuse redirects, omit credentials and send no Origin', async () => {
    const t = setup({ onEnd: ok });
    await METHODS.json(t);
    await METHODS.upload(t);
    await METHODS.download(t);
    expect(t.net.fetches).toHaveLength(1);
    expect(t.net.requests).toHaveLength(2);
    const { init, url } = t.net.fetches[0];
    expect(url).toBe(BASE + '/backup/api/session');
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('omit');
    expect(init.cache).toBe('no-store');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer tok-1');
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.has('origin')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    for (const req of t.net.requests) {
      expect(req.options.redirect).toBe('error');
      expect(req.options.credentials).toBe('omit');
      expect(req.options.useSessionCookies).toBeFalsy();
      expect(req.headers.authorization).toBe('Bearer tok-1');
      expect(req.headers.origin).toBeUndefined();
      expect(req.headers.cookie).toBeUndefined();
    }
    expect(t.net.requests[1].options.method || 'GET').toBe('GET');
    expect(t.net.requests[1].options.url).toBe(BASE + API);
  });

  const BAD_PATHS = [
    '/backup/healthz', 'https://other/backup/api/x', '//other/backup/api/x', '/backup/api/../x',
    '/backup/api/%2e%2e/x', 'backup/api/x', BASE + '/backup/api/x', '/backup/api/x#frag', '', null,
  ];

  test.each(BAD_PATHS)('T4: the path %j gives invalid_path and sends nothing', async (bad) => {
    const t = setup({ onEnd: ok });
    const src = write(t.dir, 'src', 'abc');
    await expect(t.transport.json('GET', bad)).rejects.toMatchObject(failsWith('invalid_path'));
    await expect(t.transport.upload(bad, src, {})).rejects.toMatchObject(failsWith('invalid_path'));
    await expect(t.transport.download(bad, t.dest)).rejects.toMatchObject(failsWith('invalid_path'));
    expect(t.net.fetches).toHaveLength(0);
    expect(t.net.requests).toHaveLength(0);
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test.each([
    ['no token', { token: null }, 'signed_out'],
    ['an empty token', { token: '' }, 'signed_out'],
    ['no server', { url: null }, 'no_server'],
    ['an empty server', { url: '' }, 'no_server'],
    ['a plain http server', { url: 'http://remote.example' }, 'no_server'],
    ['a server with a path', { url: BASE + '/backup' }, 'no_server'],
  ])('T5: %s rejects and sends nothing', async (_label, change, code) => {
    const t = setup({ onEnd: ok });
    Object.assign(t.state, change);
    for (const call of Object.values(METHODS)) {
      await expect(call(t)).rejects.toMatchObject(failsWith(code));
    }
    expect(t.net.fetches).toHaveLength(0);
    expect(t.net.requests).toHaveLength(0);
  });
});

describe('status handling', () => {
  test.each(Object.keys(METHODS))('T6: a 401 on %s resolves and calls onUnauthorized once', async (name) => {
    const t = setup(answering(401, { error: 'authentication required' }));
    await expect(METHODS[name](t)).resolves.toMatchObject({ status: 401, body: { error: 'authentication required' } });
    expect(t.onUnauthorized).toHaveBeenCalledTimes(1);
  });

  test.each(Object.keys(METHODS))('T6: a late 401 on %s for an old token does not call onUnauthorized', async (name) => {
    let t;
    t = setup(answering(401, { error: 'authentication required' }, {}, () => { t.state.token = 'tok-2'; }));
    await expect(METHODS[name](t)).resolves.toMatchObject({ status: 401 });
    expect(t.onUnauthorized).not.toHaveBeenCalled();
  });

  test.each([
    [503, { error: 'auth_check_unavailable' }],
    [503, { error: 'server is busy' }],
    [408, { error: 'request body timeout' }],
    [403, { error: 'cross-origin request rejected' }],
  ])('T7: %d %j resolves and keeps the sign-in', async (status, body) => {
    for (const name of Object.keys(METHODS)) {
      const t = setup(answering(status, body));
      await expect(METHODS[name](t)).resolves.toMatchObject({ status, body, retryAfterMs: null });
      expect(t.onUnauthorized).not.toHaveBeenCalled();
    }
  });

  test.each(Object.keys(METHODS))('T7: Retry-After 5 on %s gives 5000', async (name) => {
    const t = setup(answering(503, { error: 'server is busy' }, { 'retry-after': '5' }));
    await expect(METHODS[name](t)).resolves.toMatchObject({ retryAfterMs: 5000 });
  });

  test.each(['upload', 'download'])('T7: an array Retry-After header on %s gives 5000', async (name) => {
    const t = setup(answering(503, { error: 'server is busy' }, { 'retry-after': ['5'] }));
    await expect(METHODS[name](t)).resolves.toMatchObject({ retryAfterMs: 5000 });
  });

  test.each(['abc', '5.5', '-1', 'Wed, 21 Oct 2026 07:28:00 GMT', '5s'])(
    'T7: Retry-After %j gives null', async (value) => {
      for (const name of Object.keys(METHODS)) {
        const t = setup(answering(503, { error: 'server is busy' }, { 'retry-after': value }));
        await expect(METHODS[name](t)).resolves.toMatchObject({ status: 503, retryAfterMs: null });
      }
    });
});

describe('json', () => {
  /** A body of endless 1 MiB chunks that stops after 24, so a missing cap cannot fill memory. */
  function largeBody(seen) {
    let sent = 0;
    return new ReadableStream({
      pull(controller) {
        if (sent === 24) return controller.close();
        sent += 1;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
        return undefined;
      },
      cancel() { seen.cancelled = true; },
    });
  }

  test('T8: a body over the cap gives response_too_large and is cancelled', async () => {
    const seen = { cancelled: false };
    const t = setup({ fetch: async () => new Response(largeBody(seen), { status: 200 }) });
    expect(MAX_JSON_BYTES).toBeLessThan(24 * 1024 * 1024);
    await expect(METHODS.json(t)).rejects.toMatchObject(failsWith('response_too_large'));
    expect(seen.cancelled).toBe(true);
  });

  test.each([
    ['an empty body', () => new Response('', { status: 200 }), 200],
    ['no body', () => new Response(null, { status: 204 }), 204],
    ['an HTML body', () => new Response('<html>portal</html>', { status: 200 }), 200],
    ['a text error body', () => new Response('Bad Gateway', { status: 502 }), 502],
  ])('T8: %s gives body null', async (_label, make, status) => {
    const t = setup({ fetch: async () => make() });
    await expect(METHODS.json(t)).resolves.toEqual({ status, body: null, retryAfterMs: null });
  });

  test('T8: an undefined body sends no request body and no Content-Type', async () => {
    const t = setup();
    await t.transport.json('POST', '/backup/api/folders/7/scans');
    const { init } = t.net.fetches[0];
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).has('content-type')).toBe(false);
  });

  test('T8: a given body is sent as JSON and the JSON response is parsed', async () => {
    const t = setup({ fetch: async () => new Response('{"missing":2}', { status: 200 }) });
    const result = await t.transport.json('POST', '/backup/api/folders/7/scans/1/finish', { complete: false });
    expect(result).toEqual({ status: 200, body: { missing: 2 }, retryAfterMs: null });
    const { init } = t.net.fetches[0];
    expect(init.body).toBe('{"complete":false}');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
  });

  test('T10: a fetch failure gives network', async () => {
    const t = setup({ fetch: async () => { throw new TypeError('net::ERR_FAILED'); } });
    await expect(METHODS.json(t)).rejects.toMatchObject(failsWith('network'));
  });

  test('T10: a body that breaks gives network', async () => {
    const t = setup({
      fetch: async () => new Response(new ReadableStream({
        pull(controller) { controller.error(new Error('reset')); },
      }), { status: 200 }),
    });
    await expect(METHODS.json(t)).rejects.toMatchObject(failsWith('network'));
  });

  test('T10: no response within jsonMs gives timeout', async () => {
    const t = setup({
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(abortError()));
      }),
    }, { timeouts: { jsonMs: 60, idleMs: 4000, responseMs: 4000 } });
    await expect(METHODS.json(t)).rejects.toMatchObject(failsWith('timeout'));
    expect(t.net.fetches[0].init.signal.aborted).toBe(true);
  });

  test('T10: a body that stalls past jsonMs gives timeout', async () => {
    const t = setup({
      fetch: async (_url, init) => new Response(new ReadableStream({
        start(controller) {
          init.signal.addEventListener('abort', () => controller.error(abortError()));
        },
      }), { status: 200 }),
    }, { timeouts: { jsonMs: 60, idleMs: 4000, responseMs: 4000 } });
    await expect(METHODS.json(t)).rejects.toMatchObject(failsWith('timeout'));
  });
});

describe('download', () => {
  const data = crypto.randomBytes(256 * 1024);

  /** Sends a part of the body, waits for the file to appear, then runs after(res, req). */
  function partial(after, dest) {
    return {
      onEnd: async (req) => {
        const res = req.respond(200, null);
        res.write(data.subarray(0, 1000));
        await waitFor(() => fs.existsSync(dest()));
        after(res, req);
      },
    };
  }

  test('T11: writes the file and returns its sha and byte count', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    const result = await t.transport.download(API, t.dest);
    expect(result).toMatchObject({ status: 200, sha256: sha256(data), bytes: data.length, retryAfterMs: null });
    expect(sha256(fs.readFileSync(t.dest))).toBe(sha256(data));
  });

  test('T11: download headers are set on the request', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    await expect(t.transport.download(API, t.dest, { headers: { 'X-Exclusion-Case': 'sensitive' } }))
      .resolves.toMatchObject({ status: 200, bytes: data.length });
    const [req] = t.net.requests;
    expect(req.headers['x-exclusion-case']).toBe('sensitive');
    expect(req.headers.authorization).toBe('Bearer tok-1');
  });

  test('T11: a body of exactly maxBytes is accepted', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    await expect(t.transport.download(API, t.dest, { maxBytes: data.length }))
      .resolves.toMatchObject({ status: 200, bytes: data.length });
  });

  test.each([404, 410, 500, 503])('T11: status %d creates no file and returns the error body', async (status) => {
    const t = setup({ onEnd: (req) => req.respond(status, { error: 'nope' }) });
    await expect(t.transport.download(API, t.dest)).resolves.toEqual({
      status, body: { error: 'nope' }, retryAfterMs: null, sha256: null, bytes: 0,
    });
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test('T12: a stream that fails removes the partial file and gives network', async () => {
    let dest;
    const t = setup(partial((res) => res.destroy(new Error('reset')), () => dest));
    dest = t.dest;
    await expect(t.transport.download(API, t.dest)).rejects.toMatchObject(failsWith('network'));
    await waitFor(() => !fs.existsSync(t.dest));
  });

  test('T12: a stream that closes early removes the partial file and gives network', async () => {
    let dest;
    const t = setup(partial((res) => res.destroy(), () => dest));
    dest = t.dest;
    await expect(t.transport.download(API, t.dest)).rejects.toMatchObject(failsWith('network'));
    await waitFor(() => !fs.existsSync(t.dest));
  });

  test('T12: more than maxBytes gives response_too_large and removes the file', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    await expect(t.transport.download(API, t.dest, { maxBytes: data.length - 1 }))
      .rejects.toMatchObject(failsWith('response_too_large'));
    await waitFor(() => !fs.existsSync(t.dest));
  });

  test('T12: an existing destination gives local_write and stays unchanged', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    fs.writeFileSync(t.dest, 'mine');
    await expect(t.transport.download(API, t.dest))
      .rejects.toMatchObject(failsWith('local_write', { fsCode: 'EEXIST' }));
    expect(fs.readFileSync(t.dest, 'utf8')).toBe('mine');
  });

  test('T12: a destination that cannot be created gives local_write with the fs code', async () => {
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    await expect(t.transport.download(API, path.join(t.dir, 'no-dir', 'f')))
      .rejects.toMatchObject(failsWith('local_write', { fsCode: 'ENOENT' }));
  });

  test('T10: a request error gives network', async () => {
    const t = setup({ onEnd: (req) => req.emit('error', new Error('reset')) });
    await expect(METHODS.download(t)).rejects.toMatchObject(failsWith('network'));
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test('T10: no response within idleMs gives timeout and aborts', async () => {
    const t = setup({}, { timeouts: { jsonMs: 4000, idleMs: 60, responseMs: 4000 } });
    await expect(METHODS.download(t)).rejects.toMatchObject(failsWith('timeout'));
    expect(t.net.requests[0].aborted).toBe(true);
  });

  test('T10: a body that stalls gives timeout and removes the partial file', async () => {
    const t = setup({
      onEnd: (req) => req.respond(200, null).write(data.subarray(0, 1000)),
    }, { timeouts: { jsonMs: 4000, idleMs: 150, responseMs: 4000 } });
    await expect(METHODS.download(t)).rejects.toMatchObject(failsWith('timeout'));
    await waitFor(() => t.net.requests[0].aborted && !fs.existsSync(t.dest));
  });
});

describe('a download that fails before the file is open', () => {
  /** The real fs.createWriteStream. The open itself can be made slow. */
  function watchedFs(openDelayMs, onCreate = () => {}) {
    const seen = { streams: [], openDone: 0, openedBeforeCreateReturned: false };
    const createWriteStream = (target, options) => {
      const slow = openDelayMs === null ? {} : {
        fs: {
          open: (p, flags, mode, cb) => setTimeout(() => fs.open(p, flags, mode, (...result) => {
            seen.openDone += 1;
            cb(...result);
          }), openDelayMs),
          write: fs.write, writev: fs.writev, close: fs.close,
        },
      };
      const stream = fs.createWriteStream(target, { ...options, ...slow });
      seen.streams.push(stream);
      onCreate();
      return stream;
    };
    return { seen, fs: { ...fs, createWriteStream } };
  }

  /** Fails the test if the call does not settle. */
  async function settles(promise) {
    let limit;
    const result = await Promise.race([
      promise.then((value) => ({ value }), (error) => ({ error })),
      new Promise((resolve) => { limit = setTimeout(() => resolve({ hung: true }), 3000); }),
    ]);
    clearTimeout(limit);
    expect(result.hung).toBeUndefined();
    return result;
  }

  /** Waits until a late open would have happened, then checks the destination. */
  async function afterTheStream(seen) {
    await waitFor(() => seen.streams.length === 1 && seen.streams[0].closed);
    await delay(80);
  }

  const respondAndStall = (req) => req.respond(200, null).write(Buffer.alloc(1000, 1));
  const SHORT_IDLE = { jsonMs: 4000, idleMs: 60, responseMs: 4000 };

  test('an idle timeout during a slow open leaves no file', async () => {
    const w = watchedFs(250);
    const t = setup({ onEnd: respondAndStall }, { fs: w.fs, timeouts: SHORT_IDLE });
    const { error } = await settles(t.transport.download(API, t.dest));
    expect(error).toMatchObject(failsWith('timeout'));
    await afterTheStream(w.seen);
    expect(w.seen.openDone).toBe(1);
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test.each([
    ['a request abort', (t) => t.net.requests[0].abort()],
    ['a request error', (t) => t.net.requests[0].emit('error', new Error('reset'))],
    ['a response error', (t) => t.net.requests[0].response.destroy(new Error('reset'))],
  ])('%s during a slow open leaves no file', async (_label, fail) => {
    let t;
    const w = watchedFs(150, () => setTimeout(() => fail(t), 20));
    t = setup({ onEnd: respondAndStall }, { fs: w.fs });
    const { error } = await settles(t.transport.download(API, t.dest));
    expect(error).toMatchObject(failsWith('network'));
    await afterTheStream(w.seen);
    expect(w.seen.openDone).toBe(1);
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test('an error in the same tick as the response settles with the real write stream and leaves no file', async () => {
    const w = watchedFs(null);
    const t = setup({
      onEnd: (req) => {
        respondAndStall(req);
        // The stream exists now, and its open cannot have finished.
        req.emit('error', new Error('reset'));
      },
    }, { fs: w.fs });
    const { error } = await settles(t.transport.download(API, t.dest));
    expect(error).toMatchObject(failsWith('network'));
    await afterTheStream(w.seen);
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test.each([
    ['a slow open', 250],
    ['an open that fails before the timeout', null],
  ])('with %s, an existing destination is not removed and the call settles', async (_label, openDelay) => {
    const w = watchedFs(openDelay);
    // The real open must fail before the idle timer, so that row has a long one.
    const timeouts = openDelay === null ? { ...SHORT_IDLE, idleMs: 1000 } : SHORT_IDLE;
    const t = setup({ onEnd: respondAndStall }, { fs: w.fs, timeouts });
    fs.writeFileSync(t.dest, 'mine');
    const { error } = await settles(t.transport.download(API, t.dest));
    expect(error.name).toBe('TransportError');
    expect(error.code).toBe(openDelay === null ? 'local_write' : 'timeout');
    await afterTheStream(w.seen);
    expect(fs.readFileSync(t.dest, 'utf8')).toBe('mine');
  });
});

describe('oversized responses', () => {
  // Valid JSON over the cap. The stream stays open, so the result cannot wait for its end.
  const oversized = JSON.stringify({ error: 'x'.repeat(MAX_ERROR_BYTES) });

  test.each([
    ['upload', 507, 0],
    ['upload', 401, 1],
    ['download', 404, 0],
  ])('T13: an oversized %s %d body resolves with a null body and aborts', async (name, status, signOuts) => {
    const t = setup({
      onEnd: (req) => req.respond(status, null, { 'retry-after': '5' }).write(oversized),
    });
    const extra = name === 'download' ? { sha256: null, bytes: 0 } : {};
    await expect(METHODS[name](t)).resolves.toEqual({ status, body: null, retryAfterMs: 5000, ...extra });
    const [req] = t.net.requests;
    await waitFor(() => req.aborted && req.response.destroyed);
    expect(t.onUnauthorized).toHaveBeenCalledTimes(signOuts);
    if (name === 'download') expect(fs.existsSync(t.dest)).toBe(false);
  });
});

describe('a callback that fails on a 401', () => {
  /** Notes an error that comes out of a response listener. In Electron, nothing would catch it. */
  function guarded401(before = () => {}) {
    const escaped = [];
    const body = { error: 'authentication required' };
    const script = answering(401, body, {}, before);
    const { onEnd } = script;
    script.onEnd = (req) => {
      try {
        onEnd(req);
      } catch (err) {
        escaped.push(err);
      }
    };
    return { escaped, body, script };
  }

  test.each(Object.keys(METHODS))('A7: on %s the 401 still resolves when onUnauthorized throws', async (name) => {
    const g = guarded401();
    const onUnauthorized = jest.fn(() => { throw new Error('sign-out failed'); });
    const t = setup(g.script, { onUnauthorized, timeouts: { jsonMs: 500, idleMs: 500, responseMs: 500 } });
    await expect(METHODS[name](t)).resolves.toMatchObject({ status: 401, body: g.body });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(g.escaped).toEqual([]);
  });

  test.each(Object.keys(METHODS))('A7: on %s the 401 still resolves when getToken throws', async (name) => {
    let answered = false;
    const g = guarded401(() => { answered = true; });
    const t = setup(g.script, {
      getToken: () => {
        if (answered) throw new Error('token store failed');
        return 'tok-1';
      },
      timeouts: { jsonMs: 500, idleMs: 500, responseMs: 500 },
    });
    await expect(METHODS[name](t)).resolves.toMatchObject({ status: 401, body: g.body });
    expect(g.escaped).toEqual([]);
  });
});

describe('a JSON timeout when fetch ignores the abort signal', () => {
  const SHORT = { timeouts: { jsonMs: 30, idleMs: 4000, responseMs: 4000 } };

  /** The outcome of a call, or {hung: true} if it does not settle. */
  async function outcomeOf(promise) {
    let limit;
    const result = await Promise.race([
      promise.then((value) => ({ value }), (error) => ({ error })),
      new Promise((resolve) => { limit = setTimeout(() => resolve({ hung: true }), 1500); }),
    ]);
    clearTimeout(limit);
    return result;
  }

  async function expectTimeout(t) {
    const result = await outcomeOf(METHODS.json(t));
    expect(result.hung).toBeUndefined();
    expect(result.error).toMatchObject(failsWith('timeout'));
  }

  test('A8: a fetch that never settles gives timeout', async () => {
    const t = setup({ fetch: () => new Promise(() => {}) }, SHORT);
    await expectTimeout(t);
    expect(t.net.fetches[0].init.signal.aborted).toBe(true);
  });

  test.each([
    ['cancels', () => {}],
    ['fails to cancel', () => Promise.reject(new Error('cancel failed'))],
  ])('A8: a body that never ends gives timeout, and its stream %s', async (_label, onCancel) => {
    let cancelled = false;
    const t = setup({
      fetch: async () => new Response(new ReadableStream({
        cancel() {
          cancelled = true;
          return onCancel();
        },
      }), { status: 200 }),
    }, SHORT);
    await expectTimeout(t);
    await waitFor(() => cancelled);
    // Time for a rejection without a handler to be reported.
    await delay(30);
  });

  test('A8: a fetch that fails after the timeout causes no later error', async () => {
    let fail;
    const t = setup({ fetch: () => new Promise((_resolve, reject) => { fail = reject; }) }, SHORT);
    await expectTimeout(t);
    fail(new TypeError('net::ERR_FAILED'));
    // Jest fails the test on a rejection without a handler.
    await delay(30);
  });

  test('A8: a response that arrives after the timeout is cancelled and does not sign out', async () => {
    let answer;
    const onUnauthorized = jest.fn();
    const t = setup({ fetch: () => new Promise((resolve) => { answer = resolve; }) }, { ...SHORT, onUnauthorized });
    await expectTimeout(t);
    let cancelled = false;
    answer(new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 401 }));
    await waitFor(() => cancelled);
    await delay(30);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe('createPostJson', () => {
  const URL_ = BASE + '/backup/api/device/token';

  function setupPost(fetch, options = {}) {
    const net = fakeNet(fetch ? { fetch } : {});
    return { net, postJson: createPostJson({ net, ...options }) };
  }

  /** A JSON string body of exactly the given number of bytes. */
  const jsonOfSize = (bytes) => '"' + 'a'.repeat(bytes - 2) + '"';

  test('J1: posts JSON with no authorization, no redirects and no credentials', async () => {
    const t = setupPost(async () => new Response('{"token":"t"}', { status: 200 }));
    await expect(t.postJson(URL_, { code: 'c', code_verifier: 'v' }))
      .resolves.toStrictEqual({ status: 200, body: { token: 't' } });
    expect(t.net.fetches).toHaveLength(1);
    expect(t.net.requests).toHaveLength(0);
    const { url, init } = t.net.fetches[0];
    expect(url).toBe(URL_);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('omit');
    expect(init.cache).toBe('no-store');
    expect(init.signal).toBeDefined();
    expect(JSON.parse(init.body)).toEqual({ code: 'c', code_verifier: 'v' });
    const headers = new Headers(init.headers);
    expect(Object.fromEntries(headers)).toEqual({ accept: 'application/json', 'content-type': 'application/json' });
  });

  test.each([
    ['a 429', 429, '{"error":"rate"}', { error: 'rate' }],
    ['a 400', 400, '{"error":"invalid_grant"}', { error: 'invalid_grant' }],
    ['a 401', 401, '', null],
    ['a 500 HTML page', 500, '<html></html>', null],
  ])('J1: %s resolves with its status and body', async (_label, status, text, body) => {
    const t = setupPost(async () => new Response(text, { status, headers: { 'retry-after': '5' } }));
    await expect(t.postJson(URL_, {})).resolves.toStrictEqual({ status, body });
  });

  test('J1: a 204 gives body null', async () => {
    const t = setupPost(async () => new Response(null, { status: 204 }));
    await expect(t.postJson(URL_, {})).resolves.toStrictEqual({ status: 204, body: null });
  });

  test('J1: a body of exactly the error cap is accepted', async () => {
    const t = setupPost(async () => new Response(jsonOfSize(MAX_ERROR_BYTES), { status: 200 }));
    const result = await t.postJson(URL_, {});
    expect(result.body).toHaveLength(MAX_ERROR_BYTES - 2);
  });

  test('J1: a body over the error cap rejects, while json keeps its larger cap', async () => {
    const make = async () => new Response(jsonOfSize(MAX_ERROR_BYTES + 1), { status: 200 });
    const t = setupPost(make);
    await expect(t.postJson(URL_, {})).rejects.toMatchObject(failsWith('response_too_large'));
    const full = setup({ fetch: make });
    await expect(METHODS.json(full)).resolves.toMatchObject({ status: 200 });
  });

  test('J1: a fetch that never settles times out and aborts', async () => {
    const t = setupPost(() => new Promise(() => {}), { timeoutMs: 60 });
    await expect(t.postJson(URL_, {})).rejects.toMatchObject(failsWith('timeout'));
    expect(t.net.fetches[0].init.signal.aborted).toBe(true);
  });

  test('J1: a body that never ends times out', async () => {
    const t = setupPost(async () => new Response(new ReadableStream({}), { status: 200 }), { timeoutMs: 60 });
    await expect(t.postJson(URL_, {})).rejects.toMatchObject(failsWith('timeout'));
  });

  test('J1: a fetch failure gives network', async () => {
    const t = setupPost(async () => { throw new TypeError('net::ERR_FAILED'); });
    await expect(t.postJson(URL_, {})).rejects.toMatchObject(failsWith('network'));
  });
});

describe('a download that is cancelled', () => {
  const { getEventListeners } = require('events');
  const data = crypto.randomBytes(256 * 1024);

  /** The real fs.createWriteStream, with an open that can be made slow. */
  function watchedFs(openDelayMs, onCreate = () => {}) {
    const seen = { streams: [], openDone: 0 };
    const createWriteStream = (target, options) => {
      const slow = {
        fs: {
          open: (p, flags, mode, cb) => setTimeout(() => fs.open(p, flags, mode, (...result) => {
            seen.openDone += 1;
            cb(...result);
          }), openDelayMs),
          write: fs.write, writev: fs.writev, close: fs.close,
        },
      };
      const stream = fs.createWriteStream(target, { ...options, ...slow });
      seen.streams.push(stream);
      onCreate();
      return stream;
    };
    return { seen, fs: { ...fs, createWriteStream } };
  }

  /** Fails the test if the call does not settle soon. The idle timeout is 4 s, so a pass is not the timeout. */
  async function settles(promise) {
    let limit;
    const result = await Promise.race([
      promise.then((value) => ({ value }), (error) => ({ error })),
      new Promise((resolve) => { limit = setTimeout(() => resolve({ hung: true }), 1500); }),
    ]);
    clearTimeout(limit);
    expect(result.hung).toBeUndefined();
    return result;
  }

  const respondAndStall = (req) => req.respond(200, null).write(Buffer.alloc(1000, 1));

  /** Answers with a part of the body, waits for the file to appear, then aborts. */
  function stallThenAbort(controller, dest) {
    return {
      onEnd: async (req) => {
        const res = req.respond(200, null);
        res.write(data.subarray(0, 1000));
        await waitFor(() => fs.existsSync(dest()));
        controller.abort();
      },
    };
  }

  test('an abort in the middle of the body gives cancelled and leaves no file', async () => {
    const controller = new AbortController();
    let dest;
    const t = setup(stallThenAbort(controller, () => dest));
    dest = t.dest;
    const { error } = await settles(t.transport.download(API, t.dest, { signal: controller.signal }));
    expect(error).toMatchObject(failsWith('cancelled'));
    // The file is gone when the call settles, not later.
    expect(fs.existsSync(t.dest)).toBe(false);
    expect(t.net.requests).toHaveLength(1);
    expect(t.net.requests[0].aborted).toBe(true);
    expect(t.net.requests[0].response.destroyed).toBe(true);
  });

  test('an abort before the response gives cancelled, aborts the request and makes no file', async () => {
    const controller = new AbortController();
    const t = setup({ onEnd: () => setTimeout(() => controller.abort(), 20) });
    const { error } = await settles(t.transport.download(API, t.dest, { signal: controller.signal }));
    expect(error).toMatchObject(failsWith('cancelled'));
    expect(t.net.requests[0].aborted).toBe(true);
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test('an abort during a slow open gives cancelled and leaves no file after the open completes', async () => {
    const controller = new AbortController();
    const w = watchedFs(250, () => setTimeout(() => controller.abort(), 20));
    const t = setup({ onEnd: respondAndStall }, { fs: w.fs });
    const { error } = await settles(t.transport.download(API, t.dest, { signal: controller.signal }));
    expect(error).toMatchObject(failsWith('cancelled'));
    await waitFor(() => w.seen.streams.length === 1 && w.seen.streams[0].closed);
    await delay(80);
    expect(w.seen.openDone).toBe(1);
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test('an abort during a slow open does not remove a file that was already there', async () => {
    const controller = new AbortController();
    const w = watchedFs(250, () => setTimeout(() => controller.abort(), 20));
    const t = setup({ onEnd: respondAndStall }, { fs: w.fs });
    fs.writeFileSync(t.dest, 'mine');
    const { error } = await settles(t.transport.download(API, t.dest, { signal: controller.signal }));
    expect(error).toMatchObject(failsWith('cancelled'));
    await waitFor(() => w.seen.streams.length === 1 && w.seen.streams[0].closed);
    await delay(80);
    expect(fs.readFileSync(t.dest, 'utf8')).toBe('mine');
  });

  test('a signal that is already aborted gives cancelled before any request', async () => {
    const controller = new AbortController();
    controller.abort();
    const t = setup({ onEnd: ok });
    const { error } = await settles(t.transport.download(API, t.dest, { signal: controller.signal }));
    expect(error).toMatchObject(failsWith('cancelled'));
    expect(t.net.requests).toHaveLength(0);
    expect(t.net.fetches).toHaveLength(0);
    expect(fs.existsSync(t.dest)).toBe(false);
  });

  test('an abort after the download finished changes nothing', async () => {
    const controller = new AbortController();
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    const result = await t.transport.download(API, t.dest, { signal: controller.signal });
    expect(result).toMatchObject({ status: 200, sha256: sha256(data), bytes: data.length });
    controller.abort();
    await delay(50);
    expect(sha256(fs.readFileSync(t.dest))).toBe(sha256(data));
    expect(t.net.requests[0].aborted).toBe(false);
  });

  test('a signal that is never aborted does not change a normal download', async () => {
    const controller = new AbortController();
    const t = setup({ onEnd: (req) => req.respond(200, data) });
    await expect(t.transport.download(API, t.dest, { maxBytes: data.length, signal: controller.signal }))
      .resolves.toMatchObject({ status: 200, bytes: data.length });
  });

  test('the abort listener is removed after a success, a status error and a cancel', async () => {
    const ok200 = new AbortController();
    const t1 = setup({ onEnd: (req) => req.respond(200, data) });
    await t1.transport.download(API, t1.dest, { signal: ok200.signal });
    expect(getEventListeners(ok200.signal, 'abort')).toHaveLength(0);

    const notFound = new AbortController();
    const t2 = setup({ onEnd: (req) => req.respond(404, { error: 'nope' }) });
    await t2.transport.download(API, t2.dest, { signal: notFound.signal });
    expect(getEventListeners(notFound.signal, 'abort')).toHaveLength(0);

    const cancelled = new AbortController();
    let dest;
    const t3 = setup(stallThenAbort(cancelled, () => dest));
    dest = t3.dest;
    await expect(t3.transport.download(API, t3.dest, { signal: cancelled.signal }))
      .rejects.toMatchObject(failsWith('cancelled'));
    expect(getEventListeners(cancelled.signal, 'abort')).toHaveLength(0);
  });

  test('one signal cancels only its own download', async () => {
    const a = new AbortController();
    const b = new AbortController();
    let destA;
    const ta = setup(stallThenAbort(a, () => destA));
    destA = ta.dest;
    const tb = setup({ onEnd: (req) => req.respond(200, data) });
    const [ra, rb] = await Promise.allSettled([
      ta.transport.download(API, ta.dest, { signal: a.signal }),
      tb.transport.download(API, tb.dest, { signal: b.signal }),
    ]);
    expect(ra.status).toBe('rejected');
    expect(ra.reason).toMatchObject(failsWith('cancelled'));
    expect(rb.status).toBe('fulfilled');
    expect(fs.existsSync(tb.dest)).toBe(true);
  });
});
