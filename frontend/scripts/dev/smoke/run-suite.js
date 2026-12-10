'use strict';

// Runs the smoke flows, one fresh Electron process per flow.
//
//   npm run smoke                 all flows
//   npm run smoke -- --flow backup
//   npm run smoke -- --list
//
// Each flow gets its own HARNESS_ROOT under scripts/dev/.smoke/, its own fake
// server and its own debug port, so the order of flows cannot matter.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { connect } = require('../cdp');
const { SmokeClient } = require('./client');

const SMOKE_DIR = path.resolve(__dirname, '..', '.smoke');
const FLOWS_DIR = path.join(__dirname, 'flows');
const RUN_JS = path.resolve(__dirname, '..', 'run.js');
const WEB_RUN_JS = path.resolve(__dirname, '..', 'web-run.js');
const ELECTRON = require('electron');
const START_TIMEOUT_MS = 60000;

function loadFlows() {
  const flows = [];
  for (const file of fs.readdirSync(FLOWS_DIR).sort()) {
    if (!file.endsWith('.js')) continue;
    const base = file.slice(0, -3);
    if (!/^[a-z0-9-]+$/.test(base)) throw new Error('bad flow file name: ' + file);
    const flow = require(path.join(FLOWS_DIR, file));
    if (!flow || flow.name !== base) throw new Error('flow ' + file + ' must export name: ' + base);
    if (typeof flow.run !== 'function') throw new Error('flow ' + file + ' must export run()');
    flows.push(flow);
  }
  return flows;
}

async function waitFor(check, timeoutMs, what) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

function killGroup(child, signal) {
  // kill(2) with a negative PID signals the whole process group. The child is
  // spawned detached and xvfb-run wraps Electron, so child.kill() would leave
  // the xvfb-run process group (and Electron) behind.
  try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
}

// The harness that is still alive. A signal handler and the exit hook use it
// to kill the group so Electron cannot outlive the runner.
let currentChild = null;
let shuttingDown = false;

function onSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const child = currentChild;
  const code = signal === 'SIGTERM' ? 143 : 130;
  if (!child) { process.exit(code); return; }
  killGroup(child, 'SIGTERM');
  const timer = setTimeout(() => { killGroup(child, 'SIGKILL'); process.exit(code); }, 5000);
  timer.unref();
  child.once('exit', () => { clearTimeout(timer); process.exit(code); });
}
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('exit', () => { if (currentChild) killGroup(currentChild, 'SIGKILL'); });

function exitError(exited) {
  return new Error(exited.error
    ? 'harness failed to start: ' + exited.error
    : 'harness exited before ready (' + JSON.stringify(exited) + ')');
}

/** Starts one harness. Resolves once the page is ready and its port is known. */
async function startHarness(root, log, env = {}, script = RUN_JS) {
  fs.mkdirSync(root, { recursive: true });
  const child = spawn('xvfb-run', ['-a', ELECTRON, script], {
    cwd: path.resolve(__dirname, '..', '..', '..'),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, HARNESS_ROOT: root, HARNESS_DEBUG_PORT: '0' },
  });

  let apiPort = null;
  let ready = false;
  let exited = null;
  let pending = '';
  const tail = [];
  currentChild = child;

  function onLine(line) {
    tail.push(line);
    if (tail.length > 50) tail.shift();
    log(line);
    const server = /\[harness\] fake server on http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
    if (server) apiPort = Number(server[1]);
    if (line.includes('[harness] ready')) ready = true;
  }
  function onData(chunk) {
    pending += chunk.toString();
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) onLine(line);
  }
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = { code, signal };
      if (currentChild === child) currentChild = null;
      resolve(exited);
    });
    // A missing xvfb-run or a bad electron path emits 'error' and no 'exit';
    // without this the promise would never settle.
    child.once('error', (err) => {
      exited = { error: err.message };
      if (currentChild === child) currentChild = null;
      resolve(exited);
    });
  });

  try {
    await waitFor(() => (ready && apiPort ? true : exited), START_TIMEOUT_MS, 'the harness to be ready');
    if (exited) throw exitError(exited);

    const portFile = path.join(root, 'userdata', 'DevToolsActivePort');
    // The file can appear before it is fully written, so wait for a port that
    // parses; a one-shot read could see an empty first line and fail spuriously.
    const debugPort = await waitFor(() => {
      if (exited) return exited;
      try {
        const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
        return Number.isInteger(port) && port > 0 ? port : null;
      } catch {
        return null; // not written yet
      }
    }, START_TIMEOUT_MS, portFile + ' to contain a port');
    if (exited) throw exitError(exited);
    return {
      child, exitPromise, apiPort, debugPort, tail,
      debugBaseUrl: 'http://127.0.0.1:' + debugPort,
      apiBaseUrl: 'http://127.0.0.1:' + apiPort,
    };
  } catch (err) {
    err.tail = tail.slice(-20);
    if (!exited) {
      killGroup(child, 'SIGKILL');
      await exitPromise;
    }
    throw err;
  }
}

async function stopHarness(child, exitPromise) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  let done = false;
  exitPromise.then(() => { done = true; });
  killGroup(child, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (!done && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (done) return;
  killGroup(child, 'SIGKILL');
  await exitPromise;
}

function withTimeout(promise, timeoutMs, what, onTimeout) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (onTimeout) onTimeout();
      reject(new Error(what + ' timed out after ' + timeoutMs + ' ms'));
    }, timeoutMs);
  });
  // After the watchdog wins, the flow's eventual rejection must not go unhandled.
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runFlow(flow) {
  const root = path.join(SMOKE_DIR, flow.name);
  // The runner may only remove inside .smoke/.
  if (path.dirname(root) !== SMOKE_DIR) throw new Error('refusing to remove ' + root);
  fs.rmSync(root, { recursive: true, force: true });

  const started = Date.now();
  let harness;
  let cdp;
  try {
    const env = {
      ...(flow.env || {}),
      ...(flow.keepAlive ? { HARNESS_KEEP_ALIVE: 'on' } : {}),
    };
    harness = await startHarness(root, () => {}, env, flow.web ? WEB_RUN_JS : RUN_JS);
    cdp = await connect(harness.debugBaseUrl);
    const t = new SmokeClient({
      root, cdp, apiBaseUrl: harness.apiBaseUrl, debugBaseUrl: harness.debugBaseUrl,
    });
    await withTimeout(flow.run(t, harness), flow.timeoutMs || 120000, flow.name, () => t.cancel());
    return { pass: true, durationMs: Date.now() - started };
  } catch (err) {
    // A failure screenshot helps only while the app is still up.
    if (cdp) {
      try {
        const t = new SmokeClient({
          root, cdp, apiBaseUrl: harness.apiBaseUrl, debugBaseUrl: harness.debugBaseUrl,
        });
        await Promise.race([
          t.shot(flow.name + '-failure'),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      } catch { /* ignore */ }
    }
    return {
      pass: false,
      durationMs: Date.now() - started,
      error: err && err.message ? err.message : String(err),
      tail: err && err.tail ? err.tail : harness ? harness.tail.slice(-20) : [],
    };
  } finally {
    if (cdp) cdp.close();
    if (harness) await stopHarness(harness.child, harness.exitPromise);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let only = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--list') {
      for (const flow of loadFlows()) console.log(flow.name);
      return 0;
    }
    if (argv[i] === '--flow') {
      only = argv[i + 1];
      i += 1;
      if (!only) throw new Error('--flow needs a name');
      continue;
    }
    throw new Error('unknown argument: ' + argv[i]);
  }

  const flows = loadFlows();
  if (only && !flows.some((flow) => flow.name === only)) {
    console.error('[smoke] unknown flow: ' + only);
    console.error('[smoke] flows: ' + flows.map((flow) => flow.name).join(', '));
    return 2;
  }

  fs.mkdirSync(SMOKE_DIR, { recursive: true });
  const results = [];
  for (const flow of flows) {
    if (only && flow.name !== only) continue;
    const result = await runFlow(flow);
    results.push({ name: flow.name, ...result });
    console.log('[smoke] ' + flow.name + ': ' + (result.pass ? 'PASS' : 'FAIL')
      + (result.error ? ' — ' + result.error : ''));
    if (!result.pass && result.tail && result.tail.length) {
      console.log('[smoke] harness output tail:');
      for (const line of result.tail) console.log('  ' + line);
    }
  }

  fs.writeFileSync(path.join(SMOKE_DIR, 'results.json'), JSON.stringify(results, null, 2));
  return results.every((result) => result.pass) ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}).catch((err) => {
  console.error('[smoke] ' + (err && err.message ? err.message : err));
  process.exitCode = 1;
});
