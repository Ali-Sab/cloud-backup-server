'use strict';

// Double click: a second click on Backup while the first is in flight must not
// start a second run. The flow counts the click events the button delivers: the
// first click disables it synchronously, so the second click is never dispatched.
// The server state then proves the run itself happened once.

const DOUBLE_TEXT = 'Double-click payload.\n';

module.exports = {
  name: 'double-click-backup',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");

    t.writeLocal('smoke-double.txt', DOUBLE_TEXT);
    await t.click('.folder-card .open-folder-btn');
    await t.wait("document.querySelector('#backup-now-btn')");
    await t.waitRow('smoke-double.txt');

    const folderId = await t.folderId();

    // A capture listener counts clicks the button actually delivers. Disabled
    // buttons do not dispatch clicks, so the app's synchronous disable must keep
    // this at 1.
    const clicks = await t.eval(`(() => {
      window.__backupClicks = 0;
      const btn = document.getElementById('backup-now-btn');
      btn.addEventListener('click', function () {
        window.__backupClicks += 1;
      }, true);
      btn.click();
      btn.click();
      return window.__backupClicks;
    })()`);
    if (clicks !== 1) t.fail('the backup button delivered ' + clicks + ' clicks, expected 1');

    const stored = await t.waitFor(async () => {
      const res = await t.fileResponse(folderId, 'smoke-double.txt');
      return res.status === 200 && (res.body.versions || []).length === 1 ? res.body : null;
    }, 'smoke-double.txt to have one version', 60000);
    if (stored.versions.length !== 1) {
      t.fail('smoke-double.txt has ' + stored.versions.length + ' versions, expected 1');
    }

    const history = await t.waitFor(async () => {
      const res = await t.api('GET', 'history?folder_id=' + folderId);
      if (res.status !== 200) t.fail('GET history answered ' + res.status);
      const items = ((res.body && res.body.items) || [])
        .filter((h) => h.path === 'smoke-double.txt');
      return items.length === 1 ? items : null;
    }, 'one history item for smoke-double.txt', 20000);
    if (history.length !== 1) {
      t.fail('smoke-double.txt has ' + history.length + ' history items, expected 1');
    }

    await t.waitRowStatus('smoke-double.txt', 'done', 20000);
  },
};
