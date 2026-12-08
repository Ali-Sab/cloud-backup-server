'use strict';

// Quota: the fake server answers 507 to the upload of a new file. The app must
// say the server is full, keep the file local-only with no server version and
// no restore marker, then recover after the quota is lifted. A 507 that still
// reached addVersion would show a version here.

const sha256 = require('../../sha256');

const NEW_TEXT = 'Quota injection payload.\n';
const STORAGE_FULL = 'Server storage is full. Empty the bin to free space.';

module.exports = {
  name: 'quota-507',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    const before = (await t.folder(folderId)).last_backup_at;
    if (typeof before !== 'number') t.fail('the seeded folder has no last_backup_at');

    t.writeLocal('smoke-quota.txt', NEW_TEXT);
    await t.click('.folder-card .open-folder-btn');
    await t.wait("document.querySelector('#backup-now-btn')");
    await t.waitRow('smoke-quota.txt');

    t.writeScenario([{
      match: { route: 'put-file-content', path: 'smoke-quota.txt' },
      count: 1,
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    }]);

    await t.click('#backup-now-btn');
    await t.waitToast(STORAGE_FULL, 30000);

    // The respond rule runs before addVersion, so no version may exist.
    const failed = await t.fileResponse(folderId, 'smoke-quota.txt');
    if (failed.status !== 404) {
      t.fail('GET smoke-quota.txt answered ' + failed.status + ' after a 507, expected 404');
    }
    if (!t.localExists('smoke-quota.txt')) t.fail('smoke-quota.txt was removed from the PC');
    await t.waitRowStatus('smoke-quota.txt', 'local-only', 20000);
    await t.waitIndexNoPending(folderId, 'smoke-quota.txt');

    // Recovery: the quota is gone, so the same file must back up normally.
    t.clearScenario();
    await t.wait(`(() => {
      const btn = document.getElementById('backup-now-btn');
      return btn && !btn.disabled;
    })()`, 20000);
    await t.click('#backup-now-btn');

    const stored = await t.waitFor(async () => {
      const res = await t.fileResponse(folderId, 'smoke-quota.txt');
      return res.status === 200 && (res.body.versions || []).length === 1 ? res.body : null;
    }, 'smoke-quota.txt to have one version', 60000);
    const version = stored.versions[0];
    if (version.sha256 !== sha256(NEW_TEXT)) {
      t.fail('smoke-quota.txt sha is ' + version.sha256 + ', expected ' + sha256(NEW_TEXT));
    }
    if (version.size !== Buffer.byteLength(NEW_TEXT)) {
      t.fail('smoke-quota.txt size is ' + version.size);
    }

    const after = (await t.folder(folderId)).last_backup_at;
    if (!(typeof after === 'number' && after > before)) {
      t.fail('last_backup_at did not increase: ' + before + ' -> ' + after);
    }
    await t.waitIndexNoPending(folderId, 'smoke-quota.txt');
  },
};
