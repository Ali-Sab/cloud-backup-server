'use strict';

// "Start with the computer". The operating system is the only record. The
// harness stands in for it with <root>/login-item.json, so the flow checks that
// the switch writes that record, reads it each time Settings opens, and keeps
// nothing in the app config. A real sign-in start cannot be tested here.

const fs = require('fs');
const path = require('path');

const TOGGLE = "document.getElementById('start-at-login-toggle')";

async function openSettings(t) {
  await t.click('#header-avatar');
  await t.click('#avatar-dropdown-settings');
  await t.wait(`!document.getElementById('settings').classList.contains('hidden') && ${TOGGLE}`);
}

async function closeSettings(t) {
  await t.click('#settings-close-btn');
  await t.wait("document.getElementById('settings').classList.contains('hidden')");
}

async function toggleIs(t, checked) {
  const actual = await t.eval(`${TOGGLE}.checked`);
  if (actual !== checked) t.fail('the switch is ' + actual + ', expected ' + checked);
}

module.exports = {
  name: 'start-at-login',
  timeoutMs: 90000,

  async run(t) {
    const record = path.join(t.root, 'login-item.json');
    const configFile = path.join(t.root, 'userdata', 'config.json');
    const recorded = () => {
      try {
        return JSON.parse(fs.readFileSync(record, 'utf8')).openAtLogin;
      } catch {
        return null;
      }
    };
    const waitRecord = (value) => t.waitFor(() => recorded() === value, 'login-item.json to say ' + value, 10000);
    const configUntouched = () => {
      const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (config.startAtLogin !== false) t.fail('the config saved startAtLogin ' + config.startAtLogin);
    };

    await t.wait("document.querySelector('.folder-card')");
    await openSettings(t);
    await toggleIs(t, false);
    if (recorded() !== null) t.fail('a login entry exists before the switch was used');
    const words = await t.eval(`${TOGGLE}.closest('.settings-row').textContent`);
    if (!words.includes('Start Cloud Backup when I sign in to this computer')) {
      t.fail('the switch row reads ' + JSON.stringify(words));
    }
    if (!words.includes('Starts hidden; open it from its icon. Backups run by themselves only if auto-backup is on')) {
      t.fail('the switch hint reads ' + JSON.stringify(words));
    }

    await t.eval(`${TOGGLE}.click(); true`);
    await waitRecord(true);
    configUntouched();
    await closeSettings(t);
    await openSettings(t);
    await toggleIs(t, true);
    await t.shot('start-at-login-on');

    // Removed outside the app: the switch follows the system, not a saved value.
    fs.rmSync(record);
    await closeSettings(t);
    await openSettings(t);
    await toggleIs(t, false);

    await t.eval(`${TOGGLE}.click(); true`);
    await waitRecord(true);
    await t.eval(`${TOGGLE}.click(); true`);
    await waitRecord(false);
    await closeSettings(t);
    await openSettings(t);
    await toggleIs(t, false);
    configUntouched();
  },
};
