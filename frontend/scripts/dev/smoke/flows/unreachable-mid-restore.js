'use strict';

// Unreachable mid-restore: the server drops the connection on the restore's
// re-upload, after the local bytes are already restored. The app must say the
// file is not backed up yet, keep the pendingRestore marker, and leave the
// server at three versions. A later backup must send it with the provenance.

const { SEED_V1_TEXT } = require('../../consts');
const sha256 = require('../../sha256');

module.exports = {
  name: 'unreachable-mid-restore',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('.folder-card .open-folder-btn');
    await t.waitRow('readme.txt');

    const folderId = await t.folderId();
    const v1 = await t.versionByNumber(folderId, 'readme.txt', 1);

    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait("document.querySelector('#metadata-modal .backup-history-item')");

    t.writeScenario([{
      match: { route: 'put-file-content', path: 'readme.txt' },
      count: 1,
      action: { type: 'reset' },
    }]);

    await t.clickVersionRestore('readme.txt', 1);
    await t.waitToast('It is not backed up yet', 30000);

    // The download already succeeded: the local bytes are v1's.
    const local = t.readLocal('readme.txt');
    if (!local || local.toString() !== SEED_V1_TEXT) {
      t.fail('local readme.txt is ' + JSON.stringify(local && local.toString())
        + ', expected ' + JSON.stringify(SEED_V1_TEXT));
    }

    // The marker was saved before the upload, so the failed upload keeps it.
    const marker = await t.waitIndexPending(folderId, 'readme.txt');
    if (marker.versionId !== v1.id) {
      t.fail('pendingRestore points at v' + marker.versionId + ', expected v1 (' + v1.id + ')');
    }
    if (marker.sha256 !== sha256(SEED_V1_TEXT)) {
      t.fail('pendingRestore sha is ' + marker.sha256 + ', expected ' + sha256(SEED_V1_TEXT));
    }

    const mid = await t.fileResponse(folderId, 'readme.txt');
    const versionsMid = (mid.body && mid.body.versions) || [];
    if (versionsMid.length !== 3) {
      t.fail('readme.txt has ' + versionsMid.length + ' versions after the dropped upload, expected 3');
    }

    // Recovery: a backup must send the marked content with its provenance and
    // then clear the marker.
    t.clearScenario();
    await t.click('#backup-now-btn');

    const after = await t.waitFor(async () => {
      const res = await t.fileResponse(folderId, 'readme.txt');
      return res.status === 200 && (res.body.versions || []).length === 4 ? res.body : null;
    }, 'readme.txt to have 4 versions', 60000);
    const newest = after.versions[0];
    if (newest.sha256 !== sha256(SEED_V1_TEXT)) {
      t.fail('newest version sha is ' + newest.sha256 + ', expected ' + sha256(SEED_V1_TEXT));
    }
    if (newest.restored_from_version_id !== v1.id) {
      t.fail('newest restored_from_version_id is ' + newest.restored_from_version_id
        + ', expected ' + v1.id);
    }
    await t.waitIndexNoPending(folderId, 'readme.txt');
  },
};
