'use strict';

// Backup: two new local files go up through the real engine, and the DOM, the
// server and the "last backup" time must all agree. The empty file proves a
// zero-byte upload is a real version, not a skipped file.

const crypto = require('crypto');
const { assertIconGeometry } = require('../icon-check');

const FOLDER_ID = 7;
const NEW_TEXT = 'Smoke backup payload.\n';
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function folderLastBackup(t) {
  const res = await t.api('GET', 'folders');
  if (res.status !== 200) t.fail('GET folders answered ' + res.status);
  const folder = (res.body.folders || []).find((f) => f.id === FOLDER_ID);
  if (!folder) t.fail('folder ' + FOLDER_ID + ' is not on the server');
  return folder.last_backup_at;
}

function newestVersion(t, res, label) {
  if (res.status !== 200) t.fail('GET file ' + label + ' answered ' + res.status);
  const versions = (res.body && res.body.versions) || [];
  if (versions.length === 0) t.fail(label + ' has no versions on the server');
  return versions[0];
}

module.exports = {
  name: 'backup',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const before = await folderLastBackup(t);
    if (typeof before !== 'number') t.fail('the seeded folder has no last_backup_at');

    // Written before the folder opens, so the first listing sees them whether
    // or not the file watcher fires.
    t.writeLocal('smoke-new.txt', NEW_TEXT);
    t.writeLocal('smoke-empty.bin', Buffer.alloc(0));

    await t.click('.folder-card .open-folder-btn');
    await t.wait("document.querySelector('#backup-now-btn')");
    await t.waitRow('smoke-new.txt');
    await t.waitRow('smoke-empty.bin');

    await t.click('#backup-now-btn');
    // The button reads "Backing up…" while the run is in flight (files.js:746).
    await t.wait(`(() => {
      const btn = document.getElementById('backup-now-btn');
      return btn && !btn.disabled;
    })()`, 60000);

    await t.waitRowStatus('smoke-new.txt', 'done', 20000);
    await t.waitRowStatus('smoke-empty.bin', 'done', 20000);

    const newRes = await t.api('GET', 'folders/' + FOLDER_ID + '/file?path=' + encodeURIComponent('smoke-new.txt'));
    const newVersion = newestVersion(t, newRes, 'smoke-new.txt');
    if (newRes.body.versions.length !== 1) {
      t.fail('smoke-new.txt has ' + newRes.body.versions.length + ' versions, expected 1');
    }
    if (newVersion.sha256 !== sha256(NEW_TEXT)) {
      t.fail('smoke-new.txt sha is ' + newVersion.sha256 + ', expected ' + sha256(NEW_TEXT));
    }
    if (newVersion.size !== Buffer.byteLength(NEW_TEXT)) {
      t.fail('smoke-new.txt size is ' + newVersion.size);
    }

    const emptyRes = await t.api('GET', 'folders/' + FOLDER_ID + '/file?path=' + encodeURIComponent('smoke-empty.bin'));
    const emptyVersion = newestVersion(t, emptyRes, 'smoke-empty.bin');
    if (emptyRes.body.versions.length !== 1) {
      t.fail('smoke-empty.bin has ' + emptyRes.body.versions.length + ' versions, expected 1');
    }
    if (emptyVersion.size !== 0) t.fail('smoke-empty.bin size is ' + emptyVersion.size);
    if (emptyVersion.sha256 !== EMPTY_SHA) t.fail('smoke-empty.bin sha is ' + emptyVersion.sha256);

    const after = await folderLastBackup(t);
    if (!(typeof after === 'number' && after > before)) {
      t.fail('last_backup_at did not increase: ' + before + ' -> ' + after);
    }

    await assertIconGeometry(
      t,
      `(${t.rowJs('smoke-new.txt')}) && (${t.rowJs('smoke-new.txt')}).querySelector('.icon-slot')`,
      'smoke-new.txt status',
    );
    await assertIconGeometry(
      t,
      `(${t.rowJs('smoke-empty.bin')}) && (${t.rowJs('smoke-empty.bin')}).querySelector('.icon-slot')`,
      'smoke-empty.bin status',
    );
  },
};
