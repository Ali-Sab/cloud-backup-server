'use strict';

// Every view and dialog at 320x400: no sideways scroll, and no dialog or
// button outside the window. The header is one row, every button of the update
// dialog is in view, and the download list keeps a usable height.
//
// HARNESS_TRAY_PROBE keeps the app able to run with no window, so Settings shows
// the close card.

// The header's items share one row when their centres are level.
const HEADER = `(() => {
  const mids = ['#logo-btn', '#theme-btn', '#history-nav-btn', '#header-avatar'].map((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return r.top + r.height / 2;
  });
  return Math.max(...mids) - Math.min(...mids);
})()`;

const UPDATE_BUTTONS_OUT = `['update', 'later', 'never'].filter((name) => {
  const el = document.getElementById('update-dialog-' + name);
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 2);
  return !(r.top >= 0 && r.bottom <= innerHeight && hit === el);
})`;

// The room for the list: from its top (or the top of the scroll area) to the
// bottom of that area. The first file must be whole inside it.
const LIST_ROOM = `(() => {
  const list = document.querySelector('#download-modal .download-list').getBoundingClientRect();
  const area = document.querySelector('#download-modal .download-scroll').getBoundingClientRect();
  const row = document.querySelector('#download-modal .download-list li').getBoundingClientRect();
  const top = Math.max(list.top, area.top);
  const bottom = Math.min(area.bottom, innerHeight);
  return { height: bottom - top, row: row.top >= top && row.bottom <= bottom };
})()`;

const CHECK = `(() => {
  const problems = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth) {
    problems.push('the page scrolls sideways: ' + root.scrollWidth + ' > ' + root.clientWidth);
  }
  const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '')
    + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : '');
  for (const el of document.querySelectorAll('.modal-card, dialog[open]')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    if (r.left < 0 || r.right > innerWidth + 0.5 || el.scrollWidth > el.clientWidth) {
      problems.push(name(el) + ' left=' + r.left + ' right=' + r.right
        + ' scroll=' + el.scrollWidth + '/' + el.clientWidth);
    }
  }
  for (const el of document.querySelectorAll('button')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && (r.left < -0.5 || r.right > innerWidth + 0.5)) {
      problems.push(name(el) + ' left=' + r.left + ' right=' + r.right);
    }
  }
  return problems;
})()`;

async function check(t, view) {
  await t.shot('narrow-' + view.replace(/\s+/g, '-'));
  const problems = await t.eval(CHECK);
  if (problems.length) t.fail(view + ': ' + problems.join('; '));
}

module.exports = {
  name: 'narrow-window',
  env: { HARNESS_WINDOW: '320x400', HARNESS_FAKE_UPDATER: '1', HARNESS_UPDATE_PROMPT: '1', HARNESS_TRAY_PROBE: '1' },
  keepAlive: true,
  timeoutMs: 120000,

  async run(t) {
    await t.wait('innerWidth <= 320');

    await t.wait("document.querySelector('#update-dialog[open]')");
    await check(t, 'update dialog');
    const out = await t.eval(UPDATE_BUTTONS_OUT);
    if (out.length) t.fail('update dialog buttons not in view: ' + out.join(', '));
    await t.click('#update-dialog-later');
    await t.wait("!document.getElementById('update-dialog')");

    await t.wait("document.querySelector('.folder-card')");
    await check(t, 'dashboard');
    const spread = await t.eval(HEADER);
    if (spread > 4) t.fail('the header is not one row: centres differ by ' + spread + ' px');

    await t.openFolderCard(await t.folderId());
    await t.waitRow('readme.txt');
    await check(t, 'folder');

    // A click before the button shows does nothing.
    await t.wait(`(() => {
      const b = document.getElementById('download-all-btn');
      return !!b && b.getClientRects().length > 0 && /^Download \\d/.test(b.textContent.trim());
    })()`, 20000);
    await t.click('#download-all-btn');
    await t.waitDownloadList(20000);
    await check(t, 'download dialog');
    const room = await t.eval(LIST_ROOM);
    if (!(room.height >= 80 && room.row)) {
      t.fail('the download list has ' + room.height + ' px of 80, first file in view: ' + room.row);
    }
    await t.click('#download-modal .modal-close');
    await t.wait("!document.getElementById('download-modal')");

    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait("document.querySelector('#metadata-modal .backup-history-item')");
    await t.clickVersionButton('v1', '.version-preview-btn');
    await t.wait("document.querySelector('#preview-modal .preview-text')", 20000);
    await check(t, 'preview dialog');
    await t.click('#preview-modal .modal-close');
    await t.wait("!document.getElementById('preview-modal')");
    await t.click('#metadata-modal .modal-close');
    await t.wait("!document.getElementById('metadata-modal')");

    await t.click('#history-nav-btn');
    await t.wait("document.querySelector('#history-list .history-item')");
    await check(t, 'history');

    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-account');
    await t.wait("document.querySelector('.device-list .device-item') && document.querySelector('#delete-server-data-btn')");
    await check(t, 'account');

    await t.click('#delete-server-data-btn');
    await t.wait("document.querySelector('.modal-overlay--confirm input.account-delete-input')");
    await check(t, 'delete-all dialog');
    await t.eval(`(() => {
      Array.from(document.querySelectorAll('.modal-overlay--confirm button'))
        .find((b) => b.textContent.trim() === 'Cancel').click();
      return true;
    })()`);
    await t.wait("!document.querySelector('.modal-overlay--confirm')");

    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-settings');
    await t.wait("!!document.getElementById('server-url-input')");
    await check(t, 'settings general');
    await t.wait("!!document.getElementById('close-action-section')");
    await t.eval("document.getElementById('close-action-section').scrollIntoView({ block: 'center', behavior: 'instant' }); true");
    await check(t, 'close card');

    await t.click('#settings-tab-about');
    await t.wait("!document.getElementById('settings-about').hidden");
    await check(t, 'settings about');
  },
};
