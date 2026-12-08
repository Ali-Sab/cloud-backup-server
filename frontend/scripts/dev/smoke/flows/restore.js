'use strict';

// Restore: v1 of readme.txt (deliberately unlike the current file) is restored
// over the local copy, then uploaded as a new version. The DOM, the local
// bytes, the server and the engine index must all agree. This is the strongest
// flow: a regression in any one of the four surfaces must fail it.

const { SEED_V1_TEXT } = require('../../consts');
const sha256 = require('../../sha256');

module.exports = {
  name: 'restore',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('.folder-card .open-folder-btn');
    // The first paint can be the "Empty folder" placeholder, which is also a
    // list item, so wait for the named row instead of any li.
    await t.waitRow('readme.txt');

    const folderId = await t.folderId();
    const pathQuery = encodeURIComponent('readme.txt');

    // The version whose public number is 1 (the list is newest first, so not versions[0]).
    const before = await t.api('GET', 'folders/' + folderId + '/file?path=' + pathQuery);
    if (before.status !== 200) t.fail('GET readme.txt answered ' + before.status);
    const v1 = ((before.body && before.body.versions) || []).find((v) => v.version === 1);
    if (!v1) t.fail('readme.txt has no v1 on the server');

    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait("document.querySelector('#metadata-modal .backup-history-list .backup-history-item')");

    await t.clickVersionButton('v1', '.version-restore-btn');
    await t.waitToast('Restored v1', 20000);

    // The version-list reload is fire-and-forget. Assert the server and the
    // index first so a skipped upload fails on the server version count, not on
    // the DOM poll (which reads the same server and would time out either way).
    const local = t.readLocal('readme.txt');
    if (!local || local.toString() !== SEED_V1_TEXT) {
      t.fail('local readme.txt is ' + JSON.stringify(local && local.toString())
        + ', expected ' + JSON.stringify(SEED_V1_TEXT));
    }

    const after = await t.api('GET', 'folders/' + folderId + '/file?path=' + pathQuery);
    if (after.status !== 200) t.fail('GET readme.txt answered ' + after.status);
    const versions = (after.body && after.body.versions) || [];
    if (versions.length !== 4) {
      t.fail('readme.txt has ' + versions.length + ' versions on the server, expected 4');
    }
    const newest = versions[0];
    if (newest.sha256 !== sha256(SEED_V1_TEXT)) {
      t.fail('newest version sha is ' + newest.sha256 + ', expected ' + sha256(SEED_V1_TEXT));
    }
    if (newest.restored_from_version_id !== v1.id) {
      t.fail('newest restored_from_version_id is ' + newest.restored_from_version_id
        + ', expected ' + v1.id);
    }

    // Requires the index and its readme.txt entry to exist first, then asserts
    // pendingRestore has no readme.txt key (a missing index must not pass).
    await t.waitIndexNoPending(folderId, 'readme.txt');

    // Poll the final DOM state: four rows, and the newest (first) one is the
    // restore of v1. The "Refreshing…" row also carries .backup-history-item, so
    // the row count guards against a partially reloaded list.
    await t.wait(`(() => {
      const items = document.querySelectorAll('#metadata-modal .backup-history-item');
      if (items.length !== 4) return false;
      const prov = items[0].querySelector('.version-provenance');
      return prov && prov.textContent === 'restored from v1';
    })()`, 20000);

    // Final-state guard only: the status was already 'done' before the restore,
    // so this cannot prove the upload; the version count above does that.
    await t.waitRowStatus('readme.txt', 'done', 20000);

    await t.shot('restore-done');
  },
};
