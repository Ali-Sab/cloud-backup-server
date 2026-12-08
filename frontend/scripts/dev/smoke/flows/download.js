'use strict';

// Download: a server-only file is written to the PC through the real restore
// engine. The row must stop being cloud-only, the local bytes must match the
// server version, and the engine index must clear pendingRestore.

const { assertIconGeometry } = require('../icon-check');
const { SERVER_ONLY_TEXT } = require('../../consts');
const sha256 = require('../../sha256');

module.exports = {
  name: 'download',
  timeoutMs: 90000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('.folder-card .open-folder-btn');
    await t.waitRow('server only.txt');

    const folderId = await t.folderId();

    await assertIconGeometry(
      t,
      `(${t.rowJs('server only.txt')}) && (${t.rowJs('server only.txt')}).querySelector('.cloud-download-btn')`,
      'cloud-download-btn',
    );

    await t.clickRowButton('server only.txt', '.cloud-download-btn');
    await t.waitToast('Downloaded: server only.txt', 20000);

    // The toast fires before the status refresh lands, so poll the final state.
    await t.wait(`(() => {
      const row = ${t.rowJs('server only.txt')};
      return !!row && !!row.querySelector('.backup-status.done')
        && !row.classList.contains('cloud-only');
    })()`, 20000);

    const local = t.readLocal('server only.txt');
    if (!local || local.toString() !== SERVER_ONLY_TEXT) {
      t.fail('local server only.txt is ' + JSON.stringify(local && local.toString())
        + ', expected ' + JSON.stringify(SERVER_ONLY_TEXT));
    }

    // Requires the index entry to exist first, then asserts pendingRestore has
    // no server only.txt key (a missing index must not pass).
    await t.waitIndexNoPending(folderId, 'server only.txt');

    // The server record is unchanged by a download: same sha as the seeded
    // text. A download that wrote different bytes and re-uploaded them would
    // change this sha.
    const res = await t.fileResponse(folderId, 'server only.txt');
    if (res.status !== 200) t.fail('GET server only.txt answered ' + res.status);
    const versions = (res.body && res.body.versions) || [];
    if (!versions.length) t.fail('server only.txt has no versions on the server');
    if (versions[0].sha256 !== sha256(SERVER_ONLY_TEXT)) {
      t.fail('server only.txt sha is ' + versions[0].sha256 + ', expected ' + sha256(SERVER_ONLY_TEXT));
    }

    await t.shot('download-done');
  },
};
