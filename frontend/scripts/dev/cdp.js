'use strict';

// The Chrome DevTools Protocol primitives shared by drive.js and the smoke
// suite. Node 24 has fetch and WebSocket, so this needs no packages.

const fs = require('fs');
const path = require('path');

async function pageTarget(debugBaseUrl) {
  const res = await fetch(debugBaseUrl + '/json/list');
  const targets = await res.json();
  const page = targets.find((t) => t.type === 'page'
    && (t.url.startsWith('cbapp://app/') || /^http:\/\/127\.0\.0\.1:\d+\/backup\//.test(t.url)));
  if (!page) throw new Error('no page found at ' + debugBaseUrl + ' (is the app running with remote debugging on that URL?)');
  return page;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message));
      else entry.resolve(msg.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

async function connect(debugBaseUrl = process.env.HARNESS_DEBUG_URL || 'http://127.0.0.1:9222') {
  const page = await pageTarget(debugBaseUrl);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('debug socket failed')), { once: true });
  });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return cdp;
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.exception
      ? result.exceptionDetails.exception.description
      : result.exceptionDetails.text;
    throw new Error(text);
  }
  return result.result.value;
}

async function shot(cdp, file) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from(result.data, 'base64'));
  console.log(abs);
}

async function wait(cdp, expression, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(cdp, '!!(' + expression + ')')) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for: ' + expression);
}

module.exports = {
  pageTarget, CDP, connect, evaluate, wait, shot,
};
