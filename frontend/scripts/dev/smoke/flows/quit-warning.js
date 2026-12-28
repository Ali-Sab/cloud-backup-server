'use strict';

// Warnings while a backup runs: the install of an update, a window close with
// "Quit Cloud Backup", and Quit in the menu. A native dialog cannot be answered
// under xvfb: the harness logs the kind and reads the answer from a file.

const fs = require('fs');
const path = require('path');

const status = (text) => `document.getElementById('update-status').textContent === ${JSON.stringify(text)}`;
const button = (label) => `(() => {
  const b = document.getElementById('update-action-btn');
  return !!b && !b.disabled && b.textContent === ${JSON.stringify(label)};
})()`;

function read(t, ...parts) {
  try {
    return fs.readFileSync(path.join(t.root, ...parts), 'utf8');
  } catch {
    return '';
  }
}

const asked = (t) => read(t, 'quit-asked.log').split('\n').filter(Boolean);

function answer(t, quit) {
  fs.writeFileSync(path.join(t.root, 'quit-answer.json'), JSON.stringify({ quit }));
}

async function probe(t, action, nonce, label) {
  fs.writeFileSync(path.join(t.root, 'tray-probe.json'), JSON.stringify({ action, nonce, label }));
  const result = await t.waitFor(() => {
    try {
      const got = JSON.parse(read(t, 'tray-probe-result.json'));
      return got.nonce === String(nonce) ? got : null;
    } catch {
      return null;
    }
  }, 'the harness to run the probe ' + (label || action), 15000);
  if (!result.done) t.fail('the harness could not run ' + (label || action));
}

async function waitAsked(t, kinds) {
  await t.waitFor(() => asked(t).length >= kinds.length, 'the question ' + kinds.at(-1), 10000);
  if (asked(t).join() !== kinds.join()) t.fail('asked ' + asked(t).join() + ', expected ' + kinds.join());
}

module.exports = {
  name: 'quit-warning',
  env: { HARNESS_TRAY_PROBE: '1', HARNESS_FAKE_UPDATER: '1' },
  keepAlive: true,
  timeoutMs: 120000,

  async run(t, harness) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-settings');
    await t.wait("!!document.getElementById('close-action-quit')");
    await t.click('#close-action-quit');
    await t.waitFor(() => read(t, 'userdata', 'config.json').includes('"closeAction": "quit"'),
      'closeAction quit in config.json', 10000);
    await t.click('#auto-backup-toggle');
    await t.waitFor(async () => (await t.getAppState()).data.autoBackup === true, 'autoBackup true', 10000);

    // Holds one upload open, so a backup runs for the rest of the flow.
    t.writeScenario([{ match: { route: 'put-file-content', path: 'slow.txt' }, count: 1, action: { type: 'delay', ms: 30000 } }]);
    t.writeLocal('slow.txt', 'A slow upload.\n');
    await t.waitFor(() => t.scenarioHit(), 'the upload of slow.txt to start', 20000);

    // 1. Install: "Not now" installs nothing, "Install and restart" installs.
    await t.click('#settings-tab-about');
    await t.wait(button('Check for updates'));
    await t.click('#update-action-btn');
    await t.wait(button('Download'));
    await t.click('#update-action-btn');
    await t.wait(button('Install and restart'));
    answer(t, false);
    await t.click('#update-action-btn');
    await waitAsked(t, ['install']);
    await t.wait(button('Install and restart'));
    await t.wait(status('Version 9.9.9 is ready to install.'));
    if (read(t, 'update-install.json')) t.fail('the update installed after "Not now"');
    answer(t, true);
    await t.click('#update-action-btn');
    await waitAsked(t, ['install', 'install']);
    await t.waitFor(() => read(t, 'update-install.json'), 'update-install.json', 10000);

    // 2. Close with "Quit Cloud Backup": "Keep running" keeps the window.
    answer(t, false);
    await probe(t, 'close', 1);
    await waitAsked(t, ['install', 'install', 'backup']);
    const targets = await t.pageTargets();
    if (!targets.some((target) => target.type === 'page')) t.fail('the window closed after "Keep running"');
    if (harness.child.exitCode !== null) t.fail('the app quit after "Keep running"');
    await t.wait(status('Version 9.9.9 is ready to install.'));

    // 3. Quit in the menu: "Quit anyway" ends the process.
    answer(t, true);
    await probe(t, 'menu', 2, 'Quit');
    const outcome = await Promise.race([
      harness.exitPromise.then(() => 'exited'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 15000)),
    ]);
    if (outcome !== 'exited') t.fail('the app did not quit after "Quit anyway"');
  },
};
