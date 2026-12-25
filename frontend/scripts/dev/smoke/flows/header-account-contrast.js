'use strict';

// Header and Account contrast in BOTH themes. The audit's "dark avatar
// initials (~3.2:1)" was the pre-polish --color-primary fill (white on
// #4f8ef7 is 3.2:1); UI-DR-10 moved the avatar to --color-primary-fill
// (4.74:1 dark, 5.17:1 light) and UI-DR-17 darkened the light success token
// (the "This device" pill reads 5.48:1 light, 8.53:1 dark). Those values
// must not regress: the flow measures every rest-state text pair in the
// header and the Account panel, picks the other theme, and measures
// the other theme. The boot theme is the host's preference (light under
// xvfb), so the flow reads it and requires the two sweeps to differ.

const { assertContrast } = require('../contrast-check');
const { SUBJECT } = require('../../consts');
const js = (value) => JSON.stringify(value);

// Poll condition: no colour transition is still running. Only transitions
// count, so an infinite CSS animation on an unrelated element cannot time
// the wait out.
const TRANSITIONS_SETTLED =
  "document.getAnimations().filter(function (a) { return a.transitionProperty !== undefined && a.playState === 'running'; }).length === 0";

// [page JS returning the element, pair name, WCAG bar]. 4.5 is the
// small-text bar; the icon-only theme toggle is non-text UI (3:1).
// Sign out is a .btn-secondary since UI-DR-9; the Delete all server data
// action is the panel's only .btn-danger, so it is named by id. The two
// account notes are distinct: the description note is not the restore note
// that carries the /backup/. URL, so each is named and measured on its own.
// The two seeded device rows are measured individually, and both Account
// section titles ("Devices" and "Server data") are swept.
const PAIRS = [
  ["document.querySelector('#header-avatar')", 'avatar initials', 4.5],
  ["document.querySelector('#logo-btn')", 'brand title', 4.5],
  ["document.querySelector('.header-activity-btn')", 'Activity button', 4.5],
  ["document.querySelector('#theme-btn')", 'theme button icon', 3],
  ["document.querySelector('.view-title')", 'Account title', 4.5],
  ["document.querySelector('.view-back-btn')", 'Back button', 4.5],
  ["document.querySelector('.account-info-label')", 'Signed-in label', 4.5],
  ["document.querySelector('.account-info-value')", 'Signed-in value', 4.5],
  ["document.querySelectorAll('.account-section-title')[0]", 'Devices section title', 4.5],
  ["document.querySelectorAll('.account-section-title')[1]", 'Server data section title', 4.5],
  ["document.querySelectorAll('.device-name')[0]", 'device 1 name', 4.5],
  ["document.querySelectorAll('.device-name')[1]", 'device 2 name', 4.5],
  ["document.querySelector('.device-current')", 'This device pill', 4.5],
  ["document.querySelectorAll('.device-meta')[0]", 'device 1 meta', 4.5],
  ["document.querySelectorAll('.device-meta')[1]", 'device 2 meta', 4.5],
  ["document.querySelector('.device-item .btn-secondary')", 'Revoke button', 4.5],
  ["Array.from(document.querySelectorAll('.account-note')).find(function (n) { return n.textContent.indexOf('/backup/.') !== -1; })", 'restore note', 4.5],
  ["document.querySelector('.account-describe-note')", 'description note', 4.5],
  ["document.querySelector('#copy-server-link-btn')", 'copy link button', 4.5],
  ["document.querySelector('#delete-server-data-btn')", 'delete all button', 4.5],
  ["document.querySelector('.account-actions .btn-secondary')", 'Sign out button', 4.5],
];

// The dropdown items are only measured while the dropdown is open, so they
// are swept right after each open rather than with the rest of the panel.
const DROPDOWN_PAIRS = [
  ["document.querySelector('#avatar-dropdown-account')", 'Account menu item', 4.5],
  ["document.querySelector('#avatar-dropdown-settings')", 'Settings menu item', 4.5],
  ["document.querySelector('#avatar-dropdown-signout')", 'Sign Out menu item', 4.5],
];

async function sweep(t, theme, pairs) {
  for (const pair of pairs) {
    await assertContrast(t, pair[0], theme + ' ' + pair[1], pair[2]);
  }
}

module.exports = {
  name: 'header-account-contrast',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");

    // --- The avatar carries the seeded subject's initials (auth.js
    // setHeaderUser): 1-2 characters, never empty.
    const subject = await t.eval(
      "document.querySelector('#header-avatar').getAttribute('data-subject')");
    if (subject !== SUBJECT) {
      t.fail('avatar subject is ' + js(subject)
        + ', expected ' + js(SUBJECT));
    }
    const initials = await t.eval(
      "document.querySelector('#header-avatar').textContent");
    if (!/^[A-Z0-9?]{1,2}$/.test(initials)) {
      t.fail('avatar initials are ' + js(initials)
        + ', expected 1-2 characters from the subject');
    }

    // --- The avatar keeps its shipped size and shape.
    const geo = await t.eval(`(() => {
      const cs = getComputedStyle(document.querySelector('#header-avatar'));
      return { w: cs.width, h: cs.height, r: cs.borderRadius };
    })()`);
    if (!geo || geo.w !== '32px' || geo.h !== '32px' || geo.r !== '50%') {
      t.fail('avatar is ' + js(geo) + ', expected 32x32 with 50% radius');
    }

    // --- First theme: the host's preference (light under xvfb).
    const first = await t.eval(
      "(document.documentElement.getAttribute('data-theme') || 'dark')");

    // --- Open the dropdown through the real button and sweep its items while
    // it is open, then Account through the real menu item. The server note
    // fills in after the AppState read, so wait for its URL before the
    // sweep reads the pair; the copy button unhides with the same read.
    await t.click('#header-avatar');
    await t.wait("!document.getElementById('avatar-dropdown').classList.contains('hidden')");
    await sweep(t, first, DROPDOWN_PAIRS);
    await t.click('#avatar-dropdown-account');
    await t.wait("document.querySelectorAll('.device-item').length === 2");
    await t.wait(`(() => {
      return Array.from(document.querySelectorAll('.account-note')).some(function (n) {
        return n.textContent.indexOf('/backup/.') !== -1;
      });
    })()`);

    await sweep(t, first, PAIRS);
    await t.shot('header-account-' + first);

    // --- Pick the other family in the real theme panel.
    const other = first === 'paper' ? 'aurora' : 'paper';
    await t.click('#theme-btn');
    await t.wait("!document.getElementById('theme-panel').classList.contains('hidden')");
    await t.click('.theme-card[data-theme="' + other + '"]');
    await t.wait(`(document.documentElement.getAttribute('data-theme') || 'dark') !== '`
      + first + `'`);
    await t.click('#theme-btn');
    await t.wait("document.getElementById('theme-panel').classList.contains('hidden')");
    const second = await t.eval(
      "(document.documentElement.getAttribute('data-theme') || 'dark')");
    if (second === first) t.fail('the theme panel did not change the theme');
    // The theme change starts the buttons' 0.15 s colour transitions; the
    // text is still mid-fade for a moment and reads dimmer than it settles.
    // Poll the real transitions out before measuring.
    await t.wait(TRANSITIONS_SETTLED);

    // Reopen the dropdown so its items are measured in this theme too, then
    // close it again before the panel sweep.
    await t.click('#header-avatar');
    await t.wait("!document.getElementById('avatar-dropdown').classList.contains('hidden')");
    await sweep(t, second, DROPDOWN_PAIRS);
    await t.click('#header-avatar');
    await t.wait("document.getElementById('avatar-dropdown').classList.contains('hidden')");

    await sweep(t, second, PAIRS);
    await t.shot('header-account-' + second);

    // --- The Settings theme row follows a header toggle while Settings is open.
    // The Jest test "applying a theme updates documentElement, storage, the
    // swatch and the settings row" (renderer-ui.test.js) proves the panel
    // updates the hint; this proves the header toggle path in the running app
    // too. The shot stays before this block: Settings.hide() returns to the
    // dashboard.
    await t.click('#header-avatar');
    await t.wait("!document.getElementById('avatar-dropdown').classList.contains('hidden')");
    await t.click('#avatar-dropdown-settings');
    await t.wait("!document.getElementById('settings').classList.contains('hidden')");
    await t.wait("!!document.getElementById('theme-current')");
    const readHint = async () => t.eval(`(() => ({
      text: document.getElementById('theme-current').textContent,
      expected: window.Theme.name(window.Theme.get()),
      family: window.Theme.get().family,
    }))()`);
    const opened = await readHint();
    if (opened.family !== second || opened.text !== opened.expected) {
      t.fail('settings theme hint is ' + js(opened.text) + ', expected '
        + js(opened.expected) + ' for family ' + js(second));
    }
    await t.click('#theme-btn');
    await t.wait("!document.getElementById('theme-panel').classList.contains('hidden')");
    await t.click('.theme-card[data-theme="' + first + '"]');
    await t.wait("(document.documentElement.getAttribute('data-theme') || 'dark') === '" + first + "'");
    await t.click('#theme-btn');
    await t.wait("document.getElementById('theme-panel').classList.contains('hidden')");
    await t.wait(TRANSITIONS_SETTLED);
    const toggled = await readHint();
    if (toggled.family !== first) {
      t.fail('the header toggle left the theme family at ' + js(toggled.family)
        + ', expected ' + js(first));
    }
    if (toggled.text !== toggled.expected || toggled.text === opened.text) {
      t.fail('settings theme hint is ' + js(toggled.text) + ', expected '
        + js(toggled.expected) + ' (was ' + js(opened.text) + ')');
    }
    await t.click('#settings-close-btn');
    await t.wait("document.getElementById('settings').classList.contains('hidden')");
  },
};
