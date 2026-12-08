'use strict';

// Delete cloud backup: readme.txt leaves the cloud but stays on the PC. The
// network DELETE must happen (the API read-back is 404) and the local bytes
// must be untouched.

const { assertIconGeometry } = require('../icon-check');

module.exports = {
  name: 'delete-cloud',
  timeoutMs: 90000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('.folder-card .open-folder-btn');
    await t.waitRow('readme.txt');
    // Cloud-only rows arrive with the status refresh, after the local rows.
    await t.waitRow('server only.txt');

    const folderId = await t.folderId();
    const localBefore = t.readLocal('readme.txt');
    if (!localBefore) t.fail('readme.txt is missing on the PC before the delete');

    await t.autoConfirm();

    // The delete button only exists on a cloud-only row, so measure it there.
    await assertIconGeometry(
      t,
      `(${t.rowJs('server only.txt')}) && (${t.rowJs('server only.txt')}).querySelector('.cloud-delete-btn')`,
      'cloud-delete-btn',
    );

    // The menu's "Delete cloud backup" item needs readme.txt's backed-up status,
    // which arrives with the same refresh as the cloud-only rows.
    await t.waitRowStatus('readme.txt', 'done');

    await t.openRowMenu('readme.txt');
    await t.menuClick('Delete cloud backup');
    await t.waitToast('Moved "readme.txt" to the server bin.', 20000);

    // The API read-back first: the status poll would fail on a row that never
    // turns local-only, which hides whether DELETE was actually sent.
    const res = await t.fileResponse(folderId, 'readme.txt');
    if (res.status !== 404) {
      t.fail('GET readme.txt answered ' + res.status + ', expected 404');
    }

    // Before the row poll: a lost local file must read as that, not a timeout.
    const localAfter = t.readLocal('readme.txt');
    if (!localAfter || !localAfter.equals(localBefore)) {
      t.fail('readme.txt local bytes changed after deleting the cloud copy');
    }

    await t.waitRowStatus('readme.txt', 'local-only', 20000);

    await t.shot('deleted-from-cloud');
  },
};
