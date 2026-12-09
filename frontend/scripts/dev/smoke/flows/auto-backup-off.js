'use strict';

// Auto-backup off: a local write stays local for a window longer than the
// debounce plus an upload, then turning the setting on catches it up.

const sha256 = require('../../sha256');

const OFF_TEXT = 'This write must stay local while auto-backup is off.\n';

async function openSettings(t) {
  await t.click('#header-avatar');
  await t.click('#avatar-dropdown-settings');
  await t.wait("document.querySelector('#auto-backup-toggle')");
}

module.exports = {
  name: 'auto-backup-off',
  timeoutMs: 180000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();

    const state = await t.getAppState();
    if (!state || !state.ok || state.data.autoBackup !== false) {
      t.fail('the harness did not start with auto-backup off');
    }

    t.writeLocal('auto-off.txt', OFF_TEXT);

    // Longer than the 5 s debounce plus the upload. The server is checked, not the DOM.
    const started = Date.now();
    while (Date.now() - started < 15000) {
      const res = await t.fileResponse(folderId, 'auto-off.txt');
      if (res.status !== 404) {
        t.fail('GET auto-off.txt answered ' + res.status
          + ' after 15 s with auto-backup off');
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // The toggle commits to the main config, and the off -> on edge catches up.
    await openSettings(t);
    await t.click('#auto-backup-toggle');
    await t.waitFor(async () => {
      const next = await t.getAppState();
      return !!(next && next.ok && next.data && next.data.autoBackup === true);
    }, 'autoBackup true', 10000);
    await t.click('#settings-close-btn');

    const uploaded = await t.waitFor(async () => {
      const res = await t.fileResponse(folderId, 'auto-off.txt');
      const versions = (res.body && res.body.versions) || [];
      return res.status === 200 && versions.length === 1 ? versions[0] : null;
    }, 'the catch-up upload of auto-off.txt', 30000);
    if (uploaded.sha256 !== sha256(OFF_TEXT)) {
      t.fail('auto-off.txt sha is ' + uploaded.sha256);
    }
    if (uploaded.size !== Buffer.byteLength(OFF_TEXT)) {
      t.fail('auto-off.txt size is ' + uploaded.size);
    }
  },
};
