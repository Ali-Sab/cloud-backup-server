'use strict';

// Folder status: a folder row must follow its contents. An edit under notes
// turns the notes row outdated, and one backup turns it done again with the
// new bytes on the server.

const sha256 = require('../../sha256');

const EDITED = 'Smoke folder status edit.\n';

module.exports = {
  name: 'folder-status',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();

    await t.click('.folder-card .open-folder-btn');
    await t.wait("document.querySelector('#backup-now-btn')");
    await t.waitRow('notes');
    // The seeded notes children are already on the server, so the folder starts done.
    await t.waitRowStatus('notes', 'done');

    t.writeLocal('notes/todo.md', EDITED);
    // The watcher refreshes the listing and the statuses; the folder aggregate
    // must follow the changed child, not only the folder's own dir row.
    await t.waitRowStatus('notes', 'outdated', 20000);

    await t.click('#backup-now-btn');
    // The button re-enables when the run has finished, after the scan batch and
    // the finish call.
    await t.wait(`(() => {
      const btn = document.getElementById('backup-now-btn');
      return btn && !btn.disabled;
    })()`, 60000);

    await t.waitRowStatus('notes', 'done', 20000);

    const res = await t.fileResponse(folderId, 'notes/todo.md');
    if (res.status !== 200) t.fail('GET notes/todo.md answered ' + res.status);
    const versions = (res.body && res.body.versions) || [];
    if (versions.length === 0) t.fail('notes/todo.md has no versions on the server');
    const expected = sha256(EDITED);
    if (versions[0].sha256 !== expected) {
      t.fail('notes/todo.md newest sha is ' + versions[0].sha256 + ', expected ' + expected);
    }
  },
};
