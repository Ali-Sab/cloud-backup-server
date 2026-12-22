'use strict';

const crypto = require('crypto');
const { pipeline, Transform } = require('stream');
const { TransportError } = require('./errors');
const { normalizeServerUrl } = require('./config');

const DEFAULT_TIMEOUTS = Object.freeze({ jsonMs: 180000, idleMs: 180000, responseMs: 900000 });
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const API_PREFIX = '/backup/api/';
const UPLOAD_CHUNK_BYTES = 65536;

// Settles with promise, or rejects with 'timeout' when the signal aborts first.
// Late results are ignored, and a late rejection is handled, so nothing is unhandled.
function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new TransportError('timeout'));
    if (signal.aborted) {
      onAbort();
      promise.then(() => {}, () => {});
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

// Reads a web stream up to limit bytes. Over the cap, or on abort, it cancels and rejects.
async function readWebBody(stream, signal, limit) {
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  if (signal.aborted) {
    await cancel();
    throw new TransportError('timeout');
  }
  const onAbort = () => {
    cancel();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await cancel();
        throw new TransportError('response_too_large');
      }
      chunks.push(value);
    }
    // A cancel by abort ends the read as done, so a partial body is not returned.
    if (signal.aborted) throw new TransportError('timeout');
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

// Empty or unparseable bodies give null. A cut body is never parsed.
function parseBody(buf) {
  if (!buf || buf.length === 0) return null;
  try {
    return JSON.parse(Buffer.from(buf).toString('utf8'));
  } catch (err) {
    return null;
  }
}

/**
 * Returns:
 *  json(method, path, body?) -> Promise<{status:number, body:any, retryAfterMs:number|null}>
 *  upload(path, absPath, headers) -> Promise<{status, body, retryAfterMs}>
 *  download(path, destPath, { maxBytes, signal, headers = {} } = {}) -> Promise<{status, body, retryAfterMs, sha256:string|null, bytes:number}>
 * Every HTTP status resolves. Other failures reject with TransportError.
 */
function createTransport({ getServerUrl, getToken, onUnauthorized, net, fs = require('fs'), timeouts = DEFAULT_TIMEOUTS }) {
  // Checks run before any request is made, so a bad input sends nothing.
  function targetUrl(path) {
    let base;
    try {
      base = normalizeServerUrl(getServerUrl());
    } catch (err) {
      throw new TransportError('no_server');
    }
    if (typeof path !== 'string' || !path.startsWith(API_PREFIX)) throw new TransportError('invalid_path');
    let u;
    try {
      u = new URL(path, base);
    } catch (err) {
      throw new TransportError('invalid_path');
    }
    // Dot segments such as %2e%2e are resolved by URL, so the prefix check sees the real path.
    if (u.origin !== base || !u.pathname.startsWith(API_PREFIX) || u.hash !== '') {
      throw new TransportError('invalid_path');
    }
    return u.href;
  }

  function sentToken() {
    const token = getToken();
    if (!token) throw new TransportError('signed_out');
    return token;
  }

  // Digits only. Anything else, such as an HTTP date, is ignored.
  function parseRetryAfter(value) {
    const v = Array.isArray(value) ? value[0] : value;
    if (typeof v !== 'string' || !/^[0-9]+$/.test(v)) return null;
    return Number(v) * 1000;
  }

  // Signs out on a 401 for the token that was sent. A throwing listener must not stop the response.
  function noteUnauthorized(status, token) {
    if (status !== 401) return;
    try {
      if (getToken() === token) onUnauthorized();
    } catch (err) {
      // The response must still resolve. A throw here must not escape a listener.
    }
  }

  // Reads a Node response up to a cap. Over the cap, it resolves early so the caller can stop the response.
  function readCapped(res, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let complete = false;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > limit) {
          resolve({ over: true, buf: null });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        complete = true;
        resolve({ over: false, buf: Buffer.concat(chunks) });
      });
      res.on('error', () => reject(new TransportError('network')));
      res.on('close', () => {
        if (!complete) reject(new TransportError('network'));
      });
    });
  }

  async function json(method, path, body) {
    const url = targetUrl(path);
    const token = sentToken();
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeouts.jsonMs);
    let resp;
    let buf;
    try {
      // The timeout does not depend on net.fetch honouring the signal.
      const exchange = (async () => {
        const r = await net.fetch(url, {
          method,
          headers,
          body: payload,
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal: controller.signal,
        });
        return { resp: r, buf: await readWebBody(r.body, controller.signal, MAX_JSON_BYTES) };
      })();
      ({ resp, buf } = await raceAbort(exchange, controller.signal));
    } catch (err) {
      if (err instanceof TransportError) throw err;
      throw new TransportError(controller.signal.aborted ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }

    // Only after the race has settled, so a late 401 cannot sign out.
    noteUnauthorized(resp.status, token);
    return { status: resp.status, body: parseBody(buf), retryAfterMs: parseRetryAfter(resp.headers.get('retry-after')) };
  }

  async function upload(path, absPath, headers = {}) {
    const url = targetUrl(path);
    const token = sentToken();

    return new Promise((resolve, reject) => {
      let settled = false;
      let reqEnded = false;
      let timer = null;
      let readStream = null;
      let res = null;

      // Decides the result first, then stops the work. A later abort event changes nothing.
      const settle = (err, result, abort) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(result);
        if (readStream) readStream.destroy();
        if (res) res.destroy();
        if (abort) req.abort();
      };

      // Idle timer until the body is ended. After that, the server has the whole body and may still hash it.
      const clock = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => settle(new TransportError('timeout'), null, true),
          reqEnded ? timeouts.responseMs : timeouts.idleMs,
        );
      };

      const req = net.request({ method: 'PUT', url, redirect: 'error', credentials: 'omit' });
      // Never set Content-Length. Electron forbids it, and without chunked encoding it buffers the whole body.
      req.chunkedEncoding = true;
      req.setHeader('Authorization', `Bearer ${token}`);
      req.setHeader('Content-Type', 'application/octet-stream');
      for (const [name, value] of Object.entries(headers)) req.setHeader(name, value);

      req.on('response', (r) => {
        if (settled) return;
        res = r;
        noteUnauthorized(r.statusCode, token);
        // The server answered before the body was sent. Stop sending it.
        if (readStream) readStream.destroy();
        readCapped(r, MAX_ERROR_BYTES).then(
          ({ over, buf }) => {
            // Over the cap, the response is not complete, so the request is aborted.
            settle(null, {
              status: r.statusCode,
              body: over ? null : parseBody(buf),
              retryAfterMs: parseRetryAfter(r.headers['retry-after']),
            }, !reqEnded || over);
          },
          (err) => settle(err, null, true),
        );
      });
      req.on('error', () => settle(new TransportError('network'), null, true));
      req.on('abort', () => settle(new TransportError('network'), null, true));
      req.on('drain', () => {
        if (settled) return;
        clock();
        if (readStream) readStream.resume();
      });

      let wroteAny = false;
      readStream = fs.createReadStream(absPath, { highWaterMark: UPLOAD_CHUNK_BYTES });
      readStream.on('data', (chunk) => {
        if (settled) return;
        wroteAny = true;
        clock();
        if (!req.write(chunk)) readStream.pause();
      });
      readStream.on('end', () => {
        if (settled) return;
        // Electron starts its chunked body stream only on the first write. Without this write,
        // a 0-byte body is never sent and the request hangs until the timeout.
        if (!wroteAny) req.write(Buffer.alloc(0));
        reqEnded = true;
        req.end();
        clock();
      });
      readStream.on('error', (err) => settle(new TransportError('local_read', { fsCode: err.code }), null, true));

      clock();
    });
  }

  async function download(path, destPath, { maxBytes, signal, headers = {} } = {}) {
    const url = targetUrl(path);
    const token = sentToken();
    // Cancelled before any request: nothing to stop and no file to remove.
    if (signal && signal.aborted) throw new TransportError('cancelled');

    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      let res = null;
      let ws = null;
      let created = false;
      let writeErr = null;
      // Which side failed first. The pipeline destroys the other side with the same error.
      let cause = null;
      let bytes = 0;
      const hash = crypto.createHash('sha256');

      // Decides the result first. Then it stops the work and removes the partial file, if this call made it.
      const finish = async (err, result, abort) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (res) res.destroy();
        if (ws) ws.destroy();
        if (abort) req.abort();
        if (err && ws) {
          // Cleanup waits for the write stream to close, so a stalled disk keeps the folder lock.
          // Wait for the close, so the file is not open when it is removed. A destroyed write stream always closes.
          await new Promise((r) => {
            if (ws.closed) r();
            else ws.once('close', r);
          });
        }
        if (err && created) {
          try {
            await fs.promises.unlink(destPath);
          } catch (unlinkErr) {
            // Keep the original error.
          }
        }
        if (err) reject(err);
        else resolve(result);
      };

      const onAbort = () => finish(new TransportError('cancelled'), null, true);

      // The idle timer starts at the request and restarts on each chunk of body data.
      const clock = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(new TransportError('timeout'), null, true), timeouts.idleMs);
      };

      const onResponse = (r) => {
        if (done) return;
        res = r;
        const status = r.statusCode;
        const retryAfterMs = parseRetryAfter(r.headers['retry-after']);
        noteUnauthorized(status, token);

        if (status !== 200) {
          // No file is made for a failed download.
          readCapped(r, MAX_ERROR_BYTES).then(
            ({ over, buf }) => finish(null, {
              status,
              body: over ? null : parseBody(buf),
              retryAfterMs,
              sha256: null,
              bytes: 0,
            }, over),
            (err) => finish(err, null, true),
          );
          return;
        }

        ws = fs.createWriteStream(destPath, { flags: 'wx' });
        ws.on('open', () => {
          created = true;
        });
        ws.on('error', (err) => {
          writeErr = err;
          if (!cause) cause = 'write';
        });
        r.on('error', () => {
          if (!cause) cause = 'read';
        });
        // A close before the end means the source was cut.
        r.on('close', () => {
          if (!r.readableEnded && !cause) cause = 'read';
        });
        const counter = new Transform({
          transform(chunk, encoding, cb) {
            bytes += chunk.length;
            if (maxBytes !== undefined && bytes > maxBytes) {
              cb(new TransportError('response_too_large'));
              return;
            }
            hash.update(chunk);
            clock();
            cb(null, chunk);
          },
        });
        pipeline(r, counter, ws, (err) => {
          // A limit error comes first. Only a write that failed first is local_write.
          if (!err) {
            finish(null, { status: 200, body: null, retryAfterMs, sha256: hash.digest('hex'), bytes }, false);
          } else if (err instanceof TransportError) {
            finish(err, null, true);
          } else if (cause === 'write') {
            finish(new TransportError('local_write', { fsCode: writeErr.code }), null, true);
          } else {
            finish(new TransportError('network'), null, true);
          }
        });
      };

      const req = net.request({ method: 'GET', url, redirect: 'error', credentials: 'omit' });
      req.setHeader('Authorization', `Bearer ${token}`);
      for (const [name, value] of Object.entries(headers)) req.setHeader(name, value);
      req.on('response', onResponse);
      req.on('error', () => finish(new TransportError('network'), null, true));
      req.on('abort', () => finish(new TransportError('network'), null, true));
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      clock();
      req.end();
    });
  }

  return { json, upload, download };
}

/** Unauthenticated JSON POST for sign-in and sign-out. Returns async (url, body) -> {status, body}. */
function createPostJson({ net, timeoutMs = 30000 }) {
  return async function postJson(url, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let resp;
    let buf;
    try {
      // The timeout does not depend on net.fetch honouring the signal.
      const exchange = (async () => {
        const r = await net.fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal: controller.signal,
        });
        return { resp: r, buf: await readWebBody(r.body, controller.signal, MAX_ERROR_BYTES) };
      })();
      ({ resp, buf } = await raceAbort(exchange, controller.signal));
    } catch (err) {
      if (err instanceof TransportError) throw err;
      throw new TransportError(controller.signal.aborted ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }
    return { status: resp.status, body: parseBody(buf) };
  };
}

module.exports = { createTransport, createPostJson, DEFAULT_TIMEOUTS, MAX_JSON_BYTES, MAX_ERROR_BYTES };
