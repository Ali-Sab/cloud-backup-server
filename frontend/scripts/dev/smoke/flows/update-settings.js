'use strict';

// Updates in Settings, against the fake updater (HARNESS_FAKE_UPDATER=1).
// It proves the renderer route only: check, download with progress, install,
// and the state kept when Settings is reopened. A real update cannot run here.

const fs = require('fs');
const path = require('path');

const TITLE = "document.getElementById('update-title').textContent";
const STATUS = "document.getElementById('update-status').textContent";
const ACTION = "document.getElementById('update-action-btn')";

async function openSettings(t) {
  await t.click('#header-avatar');
  await t.click('#avatar-dropdown-settings');
  await t.wait("!document.getElementById('settings').classList.contains('hidden')");
}

module.exports = {
  name: 'update-settings',
  timeoutMs: 90000,
  env: { HARNESS_FAKE_UPDATER: '1' },

  async run(t) {
    const installFile = path.join(t.root, 'update-install.json');

    await t.wait("document.querySelector('.folder-card')");
    await openSettings(t);

    // The installed version comes from the updater, and the first state is idle.
    await t.wait(`${TITLE}.includes('0.1.0')`);
    const idle = await t.eval(STATUS);
    if (!idle.includes('Check for the newest version.')) {
      t.fail('the idle status reads ' + JSON.stringify(idle));
    }

    // A check offers the fake version for download.
    await t.click('#update-action-btn');
    await t.wait(`${STATUS}.includes('9.9.9')`);
    await t.wait(`${ACTION}.textContent === 'Download'`);

    // Every status the download passes is kept, so the 50% step cannot be
    // missed between two polls.
    await t.eval(`(() => {
      const el = document.getElementById('update-status');
      window.__updateStatuses = [el.textContent];
      new MutationObserver(() => window.__updateStatuses.push(el.textContent))
        .observe(el, { childList: true, characterData: true, subtree: true });
      return true;
    })()`);
    await t.click('#update-action-btn');
    await t.wait(`${STATUS}.includes('ready to install')`);
    const seen = await t.eval('window.__updateStatuses');
    if (!seen.some((s) => s.includes('50%'))) {
      t.fail('the download never showed 50%: ' + JSON.stringify(seen));
    }
    await t.wait(`${ACTION}.textContent === 'Install and restart'`);

    // Install writes the fake's record instead of quitting the app.
    await t.click('#update-action-btn');
    await t.waitFor(() => {
      try {
        return JSON.parse(fs.readFileSync(installFile, 'utf8')).installed === '9.9.9';
      } catch {
        return false;
      }
    }, 'update-install.json to say 9.9.9', 10000);

    // The downloaded state survives closing and reopening Settings.
    await t.click('#settings-close-btn');
    await t.wait("document.getElementById('settings').classList.contains('hidden')");
    await openSettings(t);
    await t.wait(`${STATUS}.includes('ready to install')`);
    await t.shot('update-settings-ready');
  },
};
