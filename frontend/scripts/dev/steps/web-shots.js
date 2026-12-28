'use strict';

// Design-review screenshots of the web page, from the web-run.js harness.
//
//   node scripts/dev/steps/web-shots.js <out-dir>
//
// It writes the Folders list, its Desktop app panel and a folder page (Camera,
// By day) at 390 light, 390 dark and 1280 light into <out-dir>. The harness is the shipping web page
// against the fake server, with a session cookie in place of sign-in and
// generated media only. It starts one Electron and stops it before exit.
// Under a headless machine it wraps Electron in xvfb-run itself.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { connect, evaluate, wait, shot } = require('../cdp');

const DEV = path.resolve(__dirname, '..');
const WEB_RUN = path.join(DEV, 'web-run.js');
const ELECTRON = require('electron');

const VIEWS = [
  { width: 390, height: 844, scheme: 'light', tag: '390-light' },
  { width: 390, height: 844, scheme: 'dark', tag: '390-dark' },
  { width: 1280, height: 900, scheme: 'light', tag: '1280-light' },
];

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** Starts web-run.js and resolves with its debug port once the page is ready. */
async function startHarness(root, port) {
  const args = [WEB_RUN];
  const command = process.env.DISPLAY ? ELECTRON : 'xvfb-run';
  if (!process.env.DISPLAY) args.unshift('-a', ELECTRON);
  const child = spawn(command, args, {
    cwd: path.resolve(DEV, '..', '..'),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HARNESS_ROOT: root, HARNESS_DEBUG_PORT: String(port), HARNESS_RELEASE: '1' },
  });

  let pending = '';
  const tail = [];
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('web-run.js did not start:\n' + tail.join('\n'))), 60000);
    const onLine = (line) => {
      tail.push(line);
      if (tail.length > 30) tail.shift();
      if (line.includes('[harness] ready')) {
        clearTimeout(timer);
        resolve();
      }
    };
    const onData = (chunk) => {
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) onLine(line);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error('web-run.js exited (' + code + ' ' + signal + '):\n' + tail.join('\n')));
    });
  });
  await ready;
  return child;
}

async function main() {
  const out = process.argv[2];
  if (!out) {
    console.error('usage: web-shots.js <out-dir>');
    process.exit(2);
  }
  const outDir = path.resolve(out);
  fs.mkdirSync(outDir, { recursive: true });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-shots-'));
  const port = await freePort();
  const child = await startHarness(root, port);
  const cdp = await connect('http://127.0.0.1:' + port);
  try {
    for (const view of VIEWS) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: view.width, height: view.height, deviceScaleFactor: 1, mobile: view.width < 500,
      });
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: view.scheme }],
      });
      await evaluate(cdp, 'window.__webShotsOld = true');
      // theme.js reads the colour scheme only at load.
      await cdp.send('Page.reload');
      await wait(cdp, "!window.__webShotsOld && document.readyState === 'complete'");

      await evaluate(cdp, "location.hash = '#/'; true");
      await wait(cdp, "document.querySelector('#view .ledger a.fname')");
      await new Promise((resolve) => setTimeout(resolve, 250));
      await shot(cdp, path.join(outDir, 'folders-' + view.tag + '.png'));

      await wait(cdp, "document.querySelector('#view .apppanel')");
      await evaluate(cdp, "document.querySelector('#view .apppanel').scrollIntoView({block: 'center', behavior: 'instant'}); true");
      await shot(cdp, path.join(outDir, 'app-' + view.tag + '.png'));

      await evaluate(cdp, `(() => {
        const a = Array.from(document.querySelectorAll('#view a.fname'))
          .find((link) => link.textContent === 'Camera');
        if (!a) throw new Error('no Camera folder');
        a.click();
        return true;
      })()`);
      await wait(cdp, "document.querySelector('#view .kinds') && document.querySelector('#view .drow')");
      await new Promise((resolve) => setTimeout(resolve, 250));
      await shot(cdp, path.join(outDir, 'folder-' + view.tag + '.png'));
    }
  } finally {
    cdp.close();
    killGroup(child, 'SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, 5000).unref();
    });
    killGroup(child, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('web-shots: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
