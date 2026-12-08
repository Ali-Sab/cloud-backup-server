'use strict';

// Version gone: v1 is still listed in the open history, but the server no longer
// returns it. The restore must fail with the clear "could not find" message,
// leave the local bytes alone and leave no restore marker. Then v2 must still
// restore on the same modal.

module.exports = {
  name: 'version-gone-restore',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('.folder-card .open-folder-btn');
    await t.waitRow('readme.txt');

    const folderId = await t.folderId();
    const localBefore = t.readLocal('readme.txt');
    if (!localBefore) t.fail('readme.txt is missing on the PC before the restore');

    const v1 = await t.versionByNumber(folderId, 'readme.txt', 1);

    // The history loads v1 while the server still returns it, so the button the
    // flow clicks is the same button a user would click.
    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait("document.querySelector('#metadata-modal .backup-history-item')");

    t.writeScenario([{
      match: { route: 'get-file', path: 'readme.txt' },
      count: 1,
      action: { type: 'hideVersions', ids: [v1.id] },
    }]);

    await t.clickVersionRestore('readme.txt', 1);
    await t.waitToast('Could not find this version on the server.', 20000);

    await t.waitIndexNoPending(folderId, 'readme.txt');
    const localAfter = t.readLocal('readme.txt');
    if (!localAfter || !localAfter.equals(localBefore)) {
      t.fail('readme.txt local bytes changed after a failed restore');
    }

    // Recovery: with v1 back the same modal can still restore v2. Its content is
    // already local, so the app recognises it instead of writing again.
    t.clearScenario();
    await t.clickVersionRestore('readme.txt', 2);
    await t.waitToast('Local file already matches v2', 20000);
    await t.waitIndexNoPending(folderId, 'readme.txt');
  },
};
