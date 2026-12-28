'use strict';

// The "update available" dialog, against the fake updater with a short schedule.
// It proves the route from an automatic check to the dialog and back: each
// choice is read from the config file or the files the fake writes.

const fs = require('fs');
const path = require('path');

const REMIND_MS = 4000;
const DIALOG = "document.querySelector('#update-dialog[open]')";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  name: 'update-prompt',
  timeoutMs: 120000,
  env: {
    HARNESS_FAKE_UPDATER: '1',
    HARNESS_UPDATE_PROMPT: '1',
    HARNESS_REMIND_MS: String(REMIND_MS),
  },

  async run(t) {
    const configFile = path.join(t.root, 'userdata', 'config.json');
    const offerFile = path.join(t.root, 'update-offer.json');
    const checksFile = path.join(t.root, 'update-checks.json');
    const installFile = path.join(t.root, 'update-install.json');
    const pageFile = path.join(t.root, 'release-page.json');

    const prefs = () => (readJson(configFile) || {}).updatePrompt || {};
    const checks = () => (readJson(checksFile) || {}).count || 0;
    const setOffer = (offer) => fs.writeFileSync(offerFile, JSON.stringify(offer));
    const open = () => t.eval(`!!${DIALOG}`);
    const waitDialog = (version) => t.wait(
      `${DIALOG} && document.getElementById('update-dialog-text').textContent.includes('${version}')`,
    );
    const waitClosed = () => t.wait("!document.getElementById('update-dialog')");

    // Checks go on after an answer and ask nothing. An open question stops the
    // checks, so a second new check also shows that the first one asked nothing.
    async function noQuestionFor(more, what) {
      const from = checks();
      await t.waitFor(async () => (await open()) || checks() >= from + more, `${more} more checks ${what}`);
      if (await open()) t.fail('the dialog came back ' + what);
    }

    // 1. The automatic check asks by itself.
    await waitDialog('9.9.9');
    await waitDialog('0.1.0');
    await t.shot('update-prompt-offer');

    // 2. Remind me later is saved with a near time, and no question follows at once.
    await t.click('#update-dialog-later');
    await waitClosed();
    await t.waitFor(() => prefs().later && prefs().later.version === '9.9.9', 'the config to snooze 9.9.9');
    const wait = prefs().later.at - Date.now();
    if (!(wait > 0 && wait <= REMIND_MS)) t.fail('the reminder is ' + wait + ' ms away');
    await noQuestionFor(2, 'right after "Remind me later"');

    // 3. It asks again after the reminder time.
    await waitDialog('9.9.9');

    // 4. Don't ask again holds for this version.
    await t.click('#update-dialog-never');
    await waitClosed();
    await t.waitFor(() => prefs().skip === '9.9.9', 'the config to skip 9.9.9');
    // Long enough to pass the reminder time, so only the skip can keep it quiet.
    await noQuestionFor(6, 'after "Don\'t ask again"');

    // 5. A newer version is asked about. Without install, Update opens the page.
    setOffer({ version: '9.9.10', canInstall: false });
    await waitDialog('9.9.10');
    if (fs.existsSync(pageFile)) t.fail('the download page opened before Update');
    await t.click('#update-dialog-update');
    await t.waitFor(() => fs.existsSync(pageFile), 'release-page.json');
    await waitClosed();

    // 6. A sign-in that expires closes the question; the next sign-in asks again.
    setOffer({ version: '9.9.11', canInstall: true });
    await waitDialog('9.9.11');
    const session = await t.api('GET', 'session');
    await t.api('DELETE', 'devices/' + session.body.session_id);
    // Any server call shows the app that its token is dead.
    await t.eval("window.electronAPI.apiRequest({ method: 'GET', path: '/backup/api/devices' }).then(() => null)");
    await t.wait("document.querySelector('#sign-in-btn')");
    await waitClosed();
    await t.click('#sign-in-btn');

    // 7. Update installs what the server has at the click, not the old offer.
    await waitDialog('9.9.11');
    if (fs.existsSync(installFile)) t.fail('something installed before Update');
    setOffer({ version: '9.9.12', canInstall: true });
    await t.click('#update-dialog-update');
    const installed = await t.waitFor(() => readJson(installFile), 'update-install.json', 15000);
    if (installed.installed !== '9.9.12') {
      t.fail('installed ' + JSON.stringify(installed.installed) + ', expected 9.9.12');
    }
  },
};
