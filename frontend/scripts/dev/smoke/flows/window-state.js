'use strict';

// The window: its size and background colour are saved at a close and used by
// the next window, which shows itself. The "still running" notice shows once.
//
// The tray cannot be shown under xvfb, so HARNESS_TRAY_PROBE drives Open, closes
// the window and reads the main-process window.

const fs = require('fs');
const path = require('path');

/** Asks the harness to run one probe action, and returns its answer. */
async function probe(t, action, nonce) {
  fs.writeFileSync(path.join(t.root, 'tray-probe.json'), JSON.stringify({ action, nonce }));
  return t.waitFor(() => {
    try {
      const read = JSON.parse(fs.readFileSync(path.join(t.root, 'tray-probe-result.json'), 'utf8'));
      return read.nonce === String(nonce) ? read : null;
    } catch {
      return null;
    }
  }, 'the harness to run the probe ' + action, 15000);
}

function savedState(t) {
  try {
    return JSON.parse(fs.readFileSync(path.join(t.root, 'userdata', 'window-state.json'), 'utf8'));
  } catch {
    return {};
  }
}

function notices(t) {
  try {
    return fs.readFileSync(path.join(t.root, 'notifications.log'), 'utf8').split('\n')
      .filter((line) => line.includes('still running')).length;
  } catch {
    return 0;
  }
}

const SIZE = '({ width: window.outerWidth, height: window.outerHeight })';

async function closeWindow(t, nonce) {
  if (!(await probe(t, 'close', nonce)).done) t.fail('the harness had no window to close');
  await t.waitFor(async () => {
    const targets = await t.pageTargets();
    return !targets.some((target) => target.type === 'page');
  }, 'the page target to close', 20000);
}

module.exports = {
  name: 'window-state',
  env: { HARNESS_TRAY_PROBE: '1', HARNESS_WINDOW: '900x640' },
  keepAlive: true,
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('.swatch[data-scheme="violet"]');
    const size = await t.eval(SIZE);

    await closeWindow(t, 1);
    const saved = await t.waitFor(() => {
      const read = savedState(t);
      return read.width ? read : null;
    }, 'window-state.json', 10000);
    if (saved.width !== size.width || saved.height !== size.height) {
      t.fail(`saved ${saved.width}x${saved.height}, expected ${size.width}x${size.height}`);
    }
    if (saved.background !== '#f7f5f0') t.fail('saved background ' + JSON.stringify(saved.background));
    if (notices(t) !== 1) t.fail('expected 1 still-running notice, saw ' + notices(t));

    await probe(t, 'open', 2);
    await t.waitFor(async () => {
      try {
        await t.reconnect();
        return await t.wait("document.querySelector('.folder-card')", 1000) ? true : null;
      } catch {
        return null;
      }
    }, 'the reopened window to show the dashboard', 15000);
    const again = await t.eval(SIZE);
    if (again.width !== size.width || again.height !== size.height) {
      t.fail(`reopened ${again.width}x${again.height}, expected ${size.width}x${size.height}`);
    }
    // Shown on ready-to-show, which can follow the page's own first content.
    let nonce = 3;
    const info = await t.waitFor(async () => {
      nonce += 1;
      const read = await probe(t, 'info', nonce);
      return read.visible ? read : null;
    }, 'the new window to be visible', 15000);
    if (String(info.background).toLowerCase() !== '#f7f5f0') t.fail('background ' + info.background);

    await closeWindow(t, 100);
    if (notices(t) !== 1) t.fail('the notice showed again: ' + notices(t));
  },
};
