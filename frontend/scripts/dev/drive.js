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

const path = require('path');
const {
  connect, evaluate, wait, shot,
} = require('./cdp');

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
