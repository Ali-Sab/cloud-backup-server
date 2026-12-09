'use strict';

// Second folder: a change under the Projects folder's local dir uploads to
// folder 8 while Documents is the folder on screen. The same name stays absent
// from folder 7, so a per-folder watch and a per-folder server tree are proven.

const DASH_TEXT = 'Auto-backup of the second folder.\n';

async function setAutoBackupOn(t) {
  await t.eval("window.electronAPI.setSettings({ autoBackup: true })");
  await t.waitFor(async () => {
    const state = await t.getAppState();
    return !!(state && state.ok && state.data && state.data.autoBackup === true);
  }, 'autoBackup true', 10000);
}

module.exports = {
  name: 'auto-backup-second-folder',
  timeoutMs: 180000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const docsId = await t.folderId();
    const projectsId = await t.secondFolderId();
    if (docsId === projectsId) t.fail('Documents and Projects share id ' + docsId);
    await setAutoBackupOn(t);

    // Documents stays open; the Projects folder is never shown.
    await t.openFolderCard(docsId);
    await t.wait("document.querySelector('#backup-now-btn')");

    t.writeSecondLocal('second-folder.txt', DASH_TEXT);

    const stored = await t.waitFor(async () => {
      const res = await t.fileResponse(projectsId, 'second-folder.txt');
      const versions = (res.body && res.body.versions) || [];
      return res.status === 200 && versions.length >= 1 ? res.body : null;
    }, 'second-folder.txt to upload to Projects', 30000);

    if (stored.versions[0].size !== Buffer.byteLength(DASH_TEXT)) {
      t.fail('second-folder.txt size is ' + stored.versions[0].size);
    }

    // The same relative path must not appear in Documents.
    const leaked = await t.fileResponse(docsId, 'second-folder.txt');
    if (leaked.status !== 404) {
      t.fail('second-folder.txt answered ' + leaked.status
        + ' in Documents, expected 404');
    }
  },
};
