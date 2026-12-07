'use strict';

// Drives the running harness over the Chrome DevTools Protocol.
//
//   node scripts/dev/drive.js shot /tmp/shot.png
//   node scripts/dev/drive.js eval "document.title"
//   node scripts/dev/drive.js click "#folder-list .folder-card"
//   node scripts/dev/drive.js wait "document.querySelector('.folder-card')"
//   node scripts/dev/drive.js scroll ".modal-body" 400
//   node scripts/dev/drive.js run scripts/dev/steps/example.js
//
// Node 24 has fetch and WebSocket, so this needs no packages.

const fs = require('fs');
const path = require('path');

const DEBUG_BASE = process.env.HARNESS_DEBUG_URL || 'http://127.0.0.1:9222';

async function pageTarget() {
  const res = await fetch(DEBUG_BASE + '/json/list');
  const targets = await res.json();
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith('file:'));
  if (!page) throw new Error('no harness page found at ' + DEBUG_BASE + ' (is `npm run harness` running?)');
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

async function connect() {
  const page = await pageTarget();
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

async function step(cdp, item) {
  if (item.eval) {
    const value = await evaluate(cdp, item.eval);
    console.log(value === undefined ? 'undefined' : JSON.stringify(value));
    return;
  }
  if (item.click) {
    await evaluate(cdp, `(() => { const el = document.querySelector(${JSON.stringify(item.click)});
      if (!el) throw new Error('no element: ' + ${JSON.stringify(item.click)});
      el.click(); return true; })()`);
    return;
  }
  if (item.wait) { await wait(cdp, item.wait, item.timeoutMs); return; }
  if (item.shot) { await shot(cdp, item.shot); return; }
  if (item.sleep) { await new Promise((resolve) => setTimeout(resolve, item.sleep)); return; }
  if (item.scroll) {
    await evaluate(cdp, `(() => { const el = document.querySelector(${JSON.stringify(item.scroll[0])});
      if (!el) throw new Error('no element: ' + ${JSON.stringify(item.scroll[0])});
      el.scrollTop = ${Number(item.scroll[1])}; return el.scrollTop; })()`);
    return;
  }
  throw new Error('unknown step: ' + JSON.stringify(item));
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const arg = rest.join(' ');
  if (!command) {
    console.error('usage: drive.js shot <file> | eval <js> | click <selector> | wait <js>'
      + ' | scroll "<selector>" <top> | run <file>');
    process.exit(2);
  }
  const cdp = await connect();
  try {
    if (command === 'shot') return await shot(cdp, arg);
    if (command === 'eval') {
      const value = await evaluate(cdp, arg);
      console.log(value === undefined ? 'undefined' : JSON.stringify(value, null, 2));
      return;
    }
    if (command === 'click') return await step(cdp, { click: arg });
    if (command === 'wait') return await wait(cdp, arg);
    if (command === 'scroll') {
      const m = /^(.*)\s+(\d+)$/.exec(arg || '');
      if (!m) throw new Error('usage: scroll "<selector>" <top>');
      return await step(cdp, { scroll: [m[1].replace(/^"|"$/g, ''), Number(m[2])] });
    }
    if (command === 'run') {
      const steps = require(path.resolve(arg));
      for (const item of steps) await step(cdp, item);
      return;
    }
    throw new Error('unknown command: ' + command);
  } finally {
    cdp.close();
  }
}

main().catch((err) => {
  console.error('drive: ' + (err && err.message ? err.message : err));
  process.exit(1);
});
