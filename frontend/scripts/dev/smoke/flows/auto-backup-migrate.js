'use strict';

// Auto-backup migration: the harness seeds a token and a pre-migration config
// (auto-backup on, migrated false) plus a file written before boot. The
// scheduler must hold the catch-up until the renderer reports the migrated value.

const sha256 = require('../../sha256');

const MIGRATE_FILE = 'notes/migrate-preboot.txt';

module.exports = {
  name: 'auto-backup-migrate',
  env: { HARNESS_MIGRATE_SEED: 'on' },
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();

    // The renderer migrates the legacy setting on load; only then may a run start.
    await t.waitFor(async () => {
      const state = await t.getAppState();
      return !!(state && state.ok && state.data
        && state.data.autoBackup === true && state.data.autoBackupMigrated === true);
    }, 'the migrated, on setting', 20000);

    const local = t.readLocal(MIGRATE_FILE);
    if (local === null) t.fail(MIGRATE_FILE + ' was not written before boot');

    const body = await t.waitFor(async () => {
      const res = await t.fileResponse(folderId, MIGRATE_FILE);
      const versions = (res.body && res.body.versions) || [];
      return res.status === 200 && versions.length > 0 ? res.body : null;
    }, 'the pre-boot file on the server', 30000);

    if (body.versions.length !== 1) {
      t.fail(MIGRATE_FILE + ' has ' + body.versions.length + ' versions, expected 1');
    }
    if (body.versions[0].sha256 !== sha256(local)) {
      t.fail(MIGRATE_FILE + ' sha is ' + body.versions[0].sha256);
    }
    if (body.versions[0].size !== local.length) {
      t.fail(MIGRATE_FILE + ' size is ' + body.versions[0].size);
    }

    // The engine index settled for the same bytes, with no restore marker left.
    await t.waitIndexNoPending(folderId, MIGRATE_FILE, 15000);
  },
};
