'use strict';

// Updates in Settings, against the fake updater (HARNESS_FAKE_UPDATER=1).
// It proves the renderer route only: check, download with progress, install,
// and the state kept when Settings is reopened. A real update cannot run here.

const fs = require('fs');
const path = require('path');

const { version } = require('../../../../package.json');

const VERSION = "document.getElementById('about-version').textContent";
const STATUS = "document.getElementById('update-status').textContent";
const ACTION = "document.getElementById('update-action-btn')";

async function openSettings(t) {
  await t.click('#header-avatar');
  await t.click('#avatar-dropdown-settings');
  await t.wait("!document.getElementById('settings').classList.contains('hidden')");
  await t.click('#settings-tab-about');
}

module.exports = {
  name: 'update-settings',
  timeoutMs: 90000,
  env: { HARNESS_FAKE_UPDATER: '1' },

  async run(t) {
    const installFile = path.join(t.root, 'update-install.json');

    await t.wait("document.querySelector('.folder-card')");
    await openSettings(t);

    // The installed version comes from the app, and the first state is idle.
    await t.wait(`${VERSION} === ${JSON.stringify('Version ' + version)}`);
    await t.wait(`${STATUS} === 'Check for the newest version.'`);

    // A check offers the fake version for download.
    await t.click('#update-action-btn');
    await t.wait(`${STATUS} === 'Version 9.9.9 is ready to download.'`);
    await t.wait(`${ACTION}.textContent === 'Download'`);

    // Every percent the download passes is kept, so the 50% step cannot be
    // missed between two polls.
    await t.eval(`(() => {
      const el = document.getElementById('update-percent');
      window.__updatePercents = [el.textContent];
      new MutationObserver(() => window.__updatePercents.push(el.textContent))
        .observe(el, { childList: true, characterData: true, subtree: true });
      return true;
    })()`);
    await t.click('#update-action-btn');
    await t.wait(`${STATUS} === 'Version 9.9.9 is ready to install.'`);
    const seen = await t.eval('window.__updatePercents');
    if (!seen.includes('50%')) {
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
    await t.wait(`${STATUS} === 'Version 9.9.9 is ready to install.'`);
    await t.shot('update-settings-ready');
  },
};
