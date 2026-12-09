'use strict';

// Version current: the row that is the file's current version says so in a
// word and offers no Restore (the engine answers 'already'); Move to bin
// stays, because the API supports binning the current version safely. The
// pill must follow the server's file.current, not the first row, and after a
// restore or a bin the reloaded list must re-mark the new current.

const { SEED_V1_TEXT } = require('../../consts');
const { assertContrast } = require('../contrast-check');

module.exports = {
  name: 'version-current',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await t.openFolderCard(folderId);
    await t.waitRow('readme.txt');

    // The server's own current, read over the docs/api.md route, decides
    // which row the DOM may mark. The guards run before the .find() reads
    // cur.id, so a 200 without file.current fails with the message below,
    // not a TypeError (t.fail throws — client.js:212-214).
    const seed = await t.fileResponse(folderId, 'readme.txt');
    if (seed.status !== 200) t.fail('GET readme.txt answered ' + seed.status);
    const cur = seed.body && seed.body.file && seed.body.file.current;
    if (!cur) t.fail('readme.txt has no current version on the server');
    const curRow = ((seed.body && seed.body.versions) || []).find((v) => v.id === cur.id);
    if (!curRow) t.fail('readme.txt current version (id ' + cur.id
      + ') is missing from the versions list');
    const v3 = await t.versionByNumber(folderId, 'readme.txt', 3);
    if (curRow.version !== 3 || cur.id !== v3.id) {
      t.fail('readme.txt current is v' + curRow.version + ' (id ' + cur.id
        + '), expected v3 (id ' + v3.id + ')');
    }

    // --- The current row is marked with one word, offers no Restore and no
    // Compare, keeps Move to bin and Preview; the older rows keep everything.
    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait(`(() => {
      const pills = document.querySelectorAll('#metadata-modal .version-current');
      if (pills.length !== 1) return false;
      const pill = pills[0];
      if (pill.textContent !== 'Current') return false;
      if (pill.tagName !== 'SPAN') return false;
      if (pill.scrollWidth > pill.clientWidth + 1) return false;
      const row = pill.closest('.backup-history-item');
      const badge = row.querySelector('.version-badge');
      return badge && badge.textContent === 'v3'
        && !row.querySelector('.version-restore-btn')
        && !row.querySelector('.version-compare-btn')
        && !!row.querySelector('.version-delete-btn')
        && !!row.querySelector('.version-preview-btn');
    })()`, 20000);
    await assertContrast(t,
      "document.querySelector('#metadata-modal .version-current')",
      'current version pill', 4.5);

    await t.wait(`(() => {
      const old = (${t.versionRowJs('v1')});
      if (!old) return false;
      if (!old.querySelector('.version-restore-btn')) return false;
      if (!old.querySelector('.version-compare-btn')) return false;
      if (old.querySelector('.version-current')) return false;
      const mid = (${t.versionRowJs('v2')});
      return !!mid && !!mid.querySelector('.version-restore-btn')
        && !mid.querySelector('.version-current');
    })()`, 20000);

    // --- The pill follows file.current, not the first row: hide the current
    // version from the list the API returns and no row may be marked.
    t.writeScenario([{
      match: { route: 'get-file', path: 'readme.txt' },
      count: 1,
      action: { type: 'hideVersions', ids: [cur.id] },
    }]);
    await t.click('#metadata-modal .modal-close');
    await t.wait("!document.getElementById('metadata-modal')");
    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait(`(() => {
      const items = document.querySelectorAll('#metadata-modal .backup-history-item');
      return items.length === 2
        && document.querySelectorAll('#metadata-modal .version-current').length === 0;
    })()`, 20000);
    t.clearScenario();

    // --- Reopen clean, then restore v1: the restored upload becomes the new
    // current (v4), the pill moves to it, and the old current (v3) becomes a
    // fully usable old row again.
    await t.click('#metadata-modal .modal-close');
    await t.wait("!document.getElementById('metadata-modal')");
    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait(`(() => {
      const items = document.querySelectorAll('#metadata-modal .backup-history-item');
      if (items.length !== 3) return false;
      const pill = document.querySelector('#metadata-modal .version-current');
      return !!pill
        && pill.closest('.backup-history-item').querySelector('.version-badge').textContent === 'v3';
    })()`, 20000);

    await t.clickVersionButton('v1', '.version-restore-btn');
    await t.waitToast('Restored v1', 20000);
    await t.waitFor(async () => {
      const res = await t.fileResponse(folderId, 'readme.txt');
      return res.status === 200 && (res.body.versions || []).length === 4 ? res.body : null;
    }, 'readme.txt to have 4 versions', 60000);
    await t.wait(`(() => {
      const items = document.querySelectorAll('#metadata-modal .backup-history-item');
      if (items.length !== 4) return false;
      const pill = document.querySelector('#metadata-modal .version-current');
      if (!pill) return false;
      const row = pill.closest('.backup-history-item');
      const prov = row.querySelector('.version-provenance');
      return row.querySelector('.version-badge').textContent === 'v4'
        && !row.querySelector('.version-restore-btn')
        && !!row.querySelector('.version-delete-btn')
        && !!prov && prov.textContent === 'restored from v1';
    })()`, 20000);
    await t.wait(`(() => {
      const row = (${t.versionRowJs('v3')});
      return !!row
        && !!row.querySelector('.version-restore-btn')
        && !!row.querySelector('.version-compare-btn')
        && !row.querySelector('.version-current');
    })()`, 20000);

    // --- Move to bin on the current row: the server rolls current back to
    // the newest live version, the local copy is untouched, and the reloaded
    // list marks the rolled-back current.
    await t.autoConfirm();
    await t.clickVersionButton('v4', '.version-delete-btn');
    await t.waitToast('Moved v4 to the server bin.', 20000);
    const afterBin = await t.waitFor(async () => {
      const res = await t.fileResponse(folderId, 'readme.txt');
      return res.status === 200 && (res.body.versions || []).length === 3 ? res.body : null;
    }, 'readme.txt to have 3 versions after the bin', 60000);
    const rolled = afterBin.file && afterBin.file.current;
    if (!rolled || rolled.id !== v3.id) {
      t.fail('server current after the bin is id ' + (rolled && rolled.id)
        + ', expected v3 (id ' + v3.id + ')');
    }
    const local = t.readLocal('readme.txt');
    if (!local || local.toString() !== SEED_V1_TEXT) {
      t.fail('local readme.txt is ' + JSON.stringify(local && local.toString())
        + ' after the bin, expected the restored ' + JSON.stringify(SEED_V1_TEXT));
    }
    await t.wait(`(() => {
      const items = document.querySelectorAll('#metadata-modal .backup-history-item');
      if (items.length !== 3) return false;
      const pill = document.querySelector('#metadata-modal .version-current');
      if (!pill) return false;
      const row = pill.closest('.backup-history-item');
      return row.querySelector('.version-badge').textContent === 'v3'
        && !row.querySelector('.version-restore-btn');
    })()`, 20000);

    await t.shot('version-current');
  },
};
