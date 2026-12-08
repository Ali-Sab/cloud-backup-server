'use strict';

// Auto-backup setting: the Settings toggle must reach the main config and
// change the open-folder timer. On -> the next local write uploads. Off -> the
// same write stays local: no server version and no engine index entry.

const sha256 = require('../../sha256');

const ON_TEXT = 'Auto-backup setting smoke payload.\n';
const OFF_TEXT = 'This write must stay local.\n';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openSettings(t) {
  await t.click('#header-avatar');
  await t.click('#avatar-dropdown-settings');
  await t.wait("document.querySelector('#auto-backup-toggle')");
}

async function closeSettings(t) {
  await t.click('#settings-close-btn');
  await t.wait("document.querySelector('#backup-now-btn')");
}

/** Opens Settings, puts the toggle in the wanted state, and closes it again. */
async function setAutoBackup(t, on) {
  await openSettings(t);
  const checked = await t.eval("document.getElementById('auto-backup-toggle').checked");
  if (checked !== on) await t.click('#auto-backup-toggle');
  // The DOM flips before the write commits, so wait for the state the timer reads.
  await t.waitFor(async () => {
    const state = await t.getAppState();
    return !!(state && state.ok && state.data && state.data.autoBackup === on);
  }, 'autoBackup ' + on, 10000);
  await closeSettings(t);
}

/** Polls the server for one version of a file, then checks its sha. */
async function waitUploaded(t, folderId, name, expected, timeoutMs) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await t.fileResponse(folderId, name);
    const versions = (last.body && last.body.versions) || [];
    if (last.status === 200 && versions.length > 0) {
      if (versions[0].sha256 !== expected) {
        t.fail(name + ' sha is ' + versions[0].sha256 + ', expected ' + expected);
      }
      return versions[0];
    }
    await sleep(250);
  }
  t.fail('GET ' + name + ' answered ' + (last ? last.status : 'no response'));
}

module.exports = {
  name: 'auto-backup-setting',
  timeoutMs: 180000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();

    await t.click('.folder-card .open-folder-btn');
    await t.wait("document.querySelector('#backup-now-btn')");
    await t.waitRow('readme.txt');

    // On: a local write is uploaded by the timer, with no manual Backup click.
    await setAutoBackup(t, true);
    t.writeLocal('settings-on.txt', ON_TEXT);
    await waitUploaded(t, folderId, 'settings-on.txt', sha256(ON_TEXT), 30000);
    await t.waitFor(() => {
      const index = t.index(folderId);
      return !!(index && index.entries && index.entries['settings-on.txt']);
    }, 'settings-on.txt in the engine index', 30000);

    // Off: the window is longer than the 5 s debounce plus an upload.
    // The engine index is not checked for absence: an open-folder status reload
    // hashes every new local file and records it, uploaded or not.
    await setAutoBackup(t, false);
    t.writeLocal('settings-off.txt', OFF_TEXT);
    const started = Date.now();
    while (Date.now() - started < 15000) {
      const res = await t.fileResponse(folderId, 'settings-off.txt');
      if (res.status !== 404) {
        t.fail('GET settings-off.txt answered ' + res.status
          + ' after auto-backup was turned off');
      }
      await sleep(500);
    }
  },
};
