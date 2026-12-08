'use strict';

// Move to cloud: a new local file is uploaded, then unlinked. The server must
// hold the captured bytes before the local copy is allowed to be gone, so a
// rename without an upload cannot pass.

const { assertIconGeometry } = require('../icon-check');
const sha256 = require('../../sha256');

const MOVE_TEXT = 'move to cloud body\n';

module.exports = {
  name: 'move-to-cloud',
  timeoutMs: 90000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");

    // Written before the folder opens, so the first listing sees it whether or
    // not the file watcher fires.
    t.writeLocal('smoke-move.txt', MOVE_TEXT);
    const expectedSha = sha256(MOVE_TEXT);

    await t.click('.folder-card .open-folder-btn');
    await t.waitRow('smoke-move.txt');

    const folderId = await t.folderId();

    await assertIconGeometry(
      t,
      `(${t.rowJs('smoke-move.txt')}) && (${t.rowJs('smoke-move.txt')}).querySelector('.cloud-archive-btn')`,
      'cloud-archive-btn',
    );

    // Archiving now asks before it removes the local copy.
    await t.autoConfirm();
    await t.clickRowButton('smoke-move.txt', '.cloud-archive-btn');
    await t.waitToast('Archived to cloud: smoke-move.txt', 20000);

    // The server first, before the DOM refresh: the captured bytes must be a
    // version before the flow accepts that the local copy is gone. Asserting the
    // row class first would hide a skipped upload behind a missing row.
    const res = await t.fileResponse(folderId, 'smoke-move.txt');
    if (res.status !== 200) t.fail('GET smoke-move.txt answered ' + res.status);
    const versions = (res.body && res.body.versions) || [];
    if (versions.length !== 1) {
      t.fail('smoke-move.txt has ' + versions.length + ' versions on the server, expected 1');
    }
    if (versions[0].sha256 !== expectedSha) {
      t.fail('smoke-move.txt sha is ' + versions[0].sha256 + ', expected ' + expectedSha);
    }

    // The local check comes before the row poll so a skipped unlink reads as
    // "still on the PC", not as a timeout.
    if (t.localExists('smoke-move.txt')) {
      t.fail('smoke-move.txt is still on the PC after archiving');
    }

    await t.waitRowClass('smoke-move.txt', 'cloud-only', 20000);

    await t.shot('archived');
  },
};
