'use strict';

// Empty folder: a new empty directory is registered on the server as a live
// directory, not as a file. The row must read as backed up, the server's dirs
// list must hold it with no missing_since, and the file count must not move.

const DIR = 'smoke-empty-folder';

module.exports = {
  name: 'empty-folder',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");

    t.mkdirLocal(DIR);
    const local = t.listLocalDir(DIR);
    if (!Array.isArray(local) || local.length !== 0) {
      t.fail('local ' + DIR + ' is not an empty directory');
    }

    const folderId = await t.folderId();
    const before = await t.folder(folderId);

    await t.click('.folder-card .open-folder-btn');
    await t.wait("document.querySelector('#backup-now-btn')");
    await t.waitRow(DIR);

    await t.click('#backup-now-btn');
    // The button re-enables when the run has finished, after the scan batch and
    // the finish call. Read the server before the DOM so a dropped dir batch
    // fails on the dirs read-back, not on a row-status timeout.
    await t.wait(`(() => {
      const btn = document.getElementById('backup-now-btn');
      return btn && !btn.disabled;
    })()`, 60000);

    const dirs = await t.api('GET', 'folders/' + folderId + '/dirs');
    if (dirs.status !== 200) t.fail('GET dirs answered ' + dirs.status);
    const found = (dirs.body.dirs || []).find((d) => d.path === DIR);
    if (!found) t.fail(DIR + ' is not in the server dirs list');
    if (found.missing_since !== null) {
      t.fail(DIR + ' has missing_since ' + found.missing_since + ', expected null');
    }

    await t.waitRowStatus(DIR, 'done', 20000);

    const label = await t.eval(`(() => {
      const row = ${t.rowJs(DIR)};
      const status = row && row.querySelector('.backup-status.done');
      return status ? status.getAttribute('aria-label') : null;
    })()`);
    if (label !== 'Folder backed up') {
      t.fail('empty folder status label is ' + JSON.stringify(label) + ', expected "Folder backed up"');
    }

    const files = await t.api('GET', 'folders/' + folderId + '/files');
    if (files.status !== 200) t.fail('GET files answered ' + files.status);
    if ((files.body.files || []).some((f) => f.path === DIR)) {
      t.fail(DIR + ' appears in the server files list');
    }

    // No new version was made, so last_backup_at is not asserted. The file
    // count is: a directory must not be counted as a file.
    const after = await t.folder(folderId);
    if (after.file_count !== before.file_count) {
      t.fail('file_count changed from ' + before.file_count + ' to ' + after.file_count);
    }
  },
};
