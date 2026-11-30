'use strict';

// A fake of the injected net object: net.fetch and net.request.

const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

class FakeRequest extends EventEmitter {
  constructor(options, script) {
    super();
    this.options = options;
    this.script = script;
    this.headers = {};
    this.writes = [];
    this.chunkedAtWrite = [];
    this.ended = false;
    this.aborted = false;
    this.writeAfterEnd = false;
    this.chunkedEncoding = false;
    for (const [k, v] of Object.entries(options.headers || {})) this.setHeader(k, v);
  }

  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }

  getHeader(name) {
    return this.headers[name.toLowerCase()];
  }

  write(chunk, encoding, callback) {
    if (this.ended) this.writeAfterEnd = true;
    this.chunkedAtWrite.push(this.chunkedEncoding);
    this.writes.push(Buffer.from(chunk));
    const cb = typeof encoding === 'function' ? encoding : callback;
    if (cb) process.nextTick(cb);
    const result = this.script.onWrite ? this.script.onWrite(this) : true;
    return result !== false;
  }

  end(chunk, encoding, callback) {
    if (chunk && typeof chunk !== 'function') this.write(chunk);
    this.ended = true;
    const cb = [chunk, encoding, callback].find((a) => typeof a === 'function');
    if (cb) process.nextTick(cb);
    if (this.script.onEnd) setImmediate(() => this.script.onEnd(this));
  }

  // Electron emits 'abort' on a later tick.
  abort() {
    if (this.aborted) return;
    this.aborted = true;
    process.nextTick(() => this.emit('abort'));
  }

  /** Emits a response. With body === null the caller writes and ends the stream. */
  respond(status, body = '', headers = {}) {
    const res = new PassThrough();
    res.statusCode = status;
    res.headers = headers;
    this.response = res;
    this.emit('response', res);
    if (body !== null) res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    return res;
  }

  body() {
    return Buffer.concat(this.writes);
  }
}

/**
 * script: { onStart(req), onWrite(req) -> boolean, onEnd(req), fetch(url, init) -> Response }
 */
function fakeNet(script = {}) {
  const net = {
    requests: [],
    fetches: [],
    request(options) {
      const req = new FakeRequest(options, script);
      net.requests.push(req);
      if (script.onStart) setImmediate(() => script.onStart(req));
      return req;
    },
    async fetch(url, init) {
      net.fetches.push({ url: String(url), init });
      if (!script.fetch) return new Response('{}', { status: 200 });
      return script.fetch(url, init);
    },
  };
  return net;
}

module.exports = { fakeNet };
