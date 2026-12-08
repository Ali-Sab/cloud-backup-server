'use strict';

// Revoke device: the Account panel revokes old-laptop over the real API. Both
// tokens must answer before the click, so the later 401 proves the revoke hit
// that device rather than the whole session.

const { TOKEN, OLD_LAPTOP_TOKEN, DEVICE_NAME } = require('../../consts');

module.exports = {
  name: 'revoke-device',
  timeoutMs: 90000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");

    // Pre-conditions: both devices are live now, so the 401 below is meaningful.
    const oldBefore = await t.apiAs(OLD_LAPTOP_TOKEN, 'GET', 'session');
    if (oldBefore.status !== 200) {
      t.fail('old-laptop session before the revoke answered ' + oldBefore.status + ', expected 200');
    }
    const currentBefore = await t.apiAs(TOKEN, 'GET', 'session');
    if (currentBefore.status !== 200) {
      t.fail('current session before the revoke answered ' + currentBefore.status + ', expected 200');
    }

    await t.autoConfirm();
    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-account');
    await t.wait("document.querySelectorAll('.device-item').length === 2");

    await t.click('[aria-label="Revoke old-laptop"]');

    // The click handler is async and the fake lives in the Electron main
    // process, so poll the server list instead of reading it once: a single
    // read races the DELETE and would look like the deliberate mutation.
    const list = await t.waitFor(async () => {
      const devices = await t.api('GET', 'devices');
      if (devices.status !== 200) t.fail('GET devices answered ' + devices.status);
      const found = (devices.body && devices.body.devices) || [];
      return found.length === 1 ? found : null;
    }, 'the server to drop old-laptop');
    if (list[0].device_name !== DEVICE_NAME) {
      t.fail('remaining device is ' + list[0].device_name + ', expected ' + DEVICE_NAME);
    }

    await t.wait("document.querySelectorAll('.device-item').length === 1");

    const oldAfter = await t.apiAs(OLD_LAPTOP_TOKEN, 'GET', 'session');
    if (oldAfter.status !== 401) {
      t.fail('old-laptop session after the revoke answered ' + oldAfter.status + ', expected 401');
    }
    const currentAfter = await t.apiAs(TOKEN, 'GET', 'session');
    if (currentAfter.status !== 200) {
      t.fail('current session after the revoke answered ' + currentAfter.status + ', expected 200');
    }

    await t.shot('revoked-old-laptop');
  },
};
