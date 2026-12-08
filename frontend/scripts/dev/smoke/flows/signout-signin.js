'use strict';

// Sign out and in: the main process must send POST auth/logout (the server
// revokes the token, so the old token answers 401) and a second sign-in must
// work with a fresh token from the fake.

const { TOKEN } = require('../../consts');

// The signed-in dashboard. A hidden dashboard keeps its .folder-card in the
// DOM, so presence alone would let a failed re-sign-in pass.
const DASHBOARD_VISIBLE = `(() => {
  const d = document.getElementById('dashboard');
  return !!d && !d.classList.contains('hidden') && !!d.querySelector('.folder-card');
})()`;

async function isSignedIn(t) {
  const state = await t.getAppState();
  return !!(state && state.ok && state.data.signedIn === true);
}

module.exports = {
  name: 'signout-signin',
  timeoutMs: 90000,

  async run(t) {
    await t.wait(DASHBOARD_VISIBLE);
    if (!await isSignedIn(t)) t.fail('app is not signed in before sign-out');

    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-signout');
    await t.wait("document.querySelector('#sign-in-btn')");

    const out = await t.getAppState();
    if (!out.ok || out.data.signedIn !== false) t.fail('app still reports signed in after sign-out');

    // The server revoked the token: this proves POST auth/logout was sent.
    const revoked = await t.apiAs(TOKEN, 'GET', 'session');
    if (revoked.status !== 401) {
      t.fail('session with the signed-out token answered ' + revoked.status + ', expected 401');
    }

    await t.click('#sign-in-btn');
    await t.wait(DASHBOARD_VISIBLE);
    if (!await isSignedIn(t)) t.fail('app is not signed in after the second sign-in');

    // A fresh token served the session; the revoked one must stay dead.
    const old = await t.apiAs(TOKEN, 'GET', 'session');
    if (old.status !== 401) {
      t.fail('old token answered ' + old.status + ' after re-sign-in, expected 401');
    }

    await t.shot('signed-in-again');
  },
};
