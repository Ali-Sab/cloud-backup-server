'use strict';

// Every view and dialog at 320x400: no sideways scroll, and no dialog or
// button outside the window.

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
  env: { HARNESS_WINDOW: '320x400', HARNESS_FAKE_UPDATER: '1', HARNESS_UPDATE_PROMPT: '1' },
  timeoutMs: 120000,

  async run(t) {
    await t.wait('innerWidth <= 320');

    await t.wait("document.querySelector('#update-dialog[open]')");
    await check(t, 'update dialog');
    await t.click('#update-dialog-later');
    await t.wait("!document.getElementById('update-dialog')");

    await t.wait("document.querySelector('.folder-card')");
    await check(t, 'dashboard');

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

    await t.click('#settings-tab-about');
    await t.wait("!document.getElementById('settings-about').hidden");
    await check(t, 'settings about');
  },
};
