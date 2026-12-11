'use strict';

// A folder whose automatic backup fails twice in a row gives one system notice,
// and none when the Notifications switch is off. The harness writes each notice
// to <root>/notifications.log in place of the system's own.

const fs = require('fs');
const path = require('path');

const js = (value) => JSON.stringify(value);
const NOTICE = {
  title: 'Backup failed',
  // The server's name of the folder. Its local directory is `files`.
  body: 'Automatic backup of "Documents" keeps failing. Open Cloud Backup to check it.',
};

function notices(t) {
  try {
    return fs.readFileSync(path.join(t.root, 'notifications.log'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function onlyTheFirstNotice(t, what) {
  const found = notices(t);
  if (js(found) !== js([NOTICE])) t.fail(what + ': the notices are ' + js(found) + ', expected ' + js([NOTICE]));
}

/** The folder's scheduler record is `done`: the app handled every record before it. */
async function waitDone(t, folderId) {
  await t.waitFor(async () => {
    const state = await t.getSchedulerState();
    const record = state && state.ok && state.data.states && state.data.states[folderId];
    return !!(record && record.state === 'done' && state.data.running.indexOf(folderId) === -1);
  }, 'a done run of the folder', 30000);
}

/** Makes the next two uploads of `name` fail with 507, then writes the file. */
function writeFailingFile(t, name) {
  t.writeScenario([{
    match: { route: 'put-file-content', path: name },
    count: 2,
    action: { type: 'respond', status: 507, error: 'insufficient storage' },
  }]);
  t.writeLocal(name, 'Payload of ' + name + '.\n');
}

async function waitStored(t, folderId, name) {
  await t.waitFor(async () => (await t.fileResponse(folderId, name)).status === 200,
    name + ' on the server', 30000);
}

async function openSettings(t) {
  await t.click('#avatar-dropdown-settings');
  await t.wait("document.getElementById('notifications-toggle')");
}

module.exports = {
  name: 'backup-failure-notice',
  env: { HARNESS_FAST_RETRY: '1' },
  timeoutMs: 180000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await t.eval('window.electronAPI.setSettings({ autoBackup: true })');
    await waitDone(t, folderId);
    if (notices(t).length !== 0) t.fail('a good backup gave a notice: ' + js(notices(t)));

    writeFailingFile(t, 'notify.txt');
    await t.waitFor(() => notices(t).length > 0, 'the failure notice', 30000);
    onlyTheFirstNotice(t, 'after two failures');
    await waitStored(t, folderId, 'notify.txt');
    await waitDone(t, folderId);
    onlyTheFirstNotice(t, 'after the recovery');

    await openSettings(t);
    if (!(await t.eval("document.getElementById('notifications-toggle').checked"))) {
      t.fail('the notifications switch is not on by default');
    }
    await t.click('#notifications-toggle');
    await t.waitFor(async () => {
      const state = await t.getAppState();
      return !!(state && state.ok && state.data.notifications === false);
    }, 'notifications false in the app state', 10000);
    const saved = JSON.parse(fs.readFileSync(path.join(t.root, 'userdata', 'config.json'), 'utf8'));
    if (saved.notifications !== false) t.fail('config.json has notifications ' + js(saved.notifications));
    // The switch shows the saved value when Settings opens again.
    await t.click('#settings-close-btn');
    await openSettings(t);
    await t.wait("document.getElementById('notifications-toggle').checked === false");
    await t.shot('backup-failure-notice-settings');

    await t.eval(`(() => {
      window.__errors = 0;
      window.electronAPI.onSchedulerState((record) => {
        if (record && record.folderId === ${folderId} && record.state === 'error') window.__errors += 1;
      });
      return true;
    })()`);
    writeFailingFile(t, 'notify2.txt');
    await waitStored(t, folderId, 'notify2.txt');
    await waitDone(t, folderId);
    // Without two failed runs, a silent log would prove nothing.
    const errors = await t.eval('window.__errors');
    if (errors < 2) t.fail('notify2.txt failed ' + errors + ' runs, expected 2');
    onlyTheFirstNotice(t, 'with notifications off');
  },
};
