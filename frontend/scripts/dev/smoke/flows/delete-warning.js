'use strict';

// The desktop delete dialogs of a file say whether a computer copies it back.
// A file that only phone import added gets a conditional warning, the same
// rule the web page uses (web-delete-warning). Opens and cancels each dialog
// of the seeded Documents files (HARNESS_DELETE_WARNINGS=1), then reads the
// server back.

const { DELETE_WARNING_FILES } = require('../../consts');

const js = (value) => JSON.stringify(value);

const FILE_BASE = (name) => 'Move "' + name + '" and all its versions to the server bin? It is kept for 90 days.';
const FILE_PHONE = ' Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete it there too.';
const FILE_COMPUTER = ' This file was on a computer at the last backup. The next backup will copy it again unless you delete it there too.';
const VERSION_BASE = (n) => 'Move v' + n + ' to the server bin? It is kept for 90 days.';
const VERSION_PHONE = " This version is the file's current version. Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete the file there too.";
const VERSION_COMPUTER = " This version is the file's current version, and the file was on a computer at the last backup. The next backup will copy it again unless you delete the file there too.";

module.exports = {
  name: 'delete-warning',
  env: { HARNESS_DELETE_WARNINGS: '1' },
  timeoutMs: 90000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await t.openFolderCard(folderId);

    for (const f of DELETE_WARNING_FILES) {
      t.writeLocal(f.path, f.versions[f.versions.length - 1].text);
    }
    for (const f of DELETE_WARNING_FILES) {
      await t.waitRow(f.path);
      await t.waitRowStatus(f.path, 'done', 30000);
    }

    await t.eval(`(() => {
      window.__confirms = [];
      window.confirm = (message) => { window.__confirms.push(message); return false; };
      return true;
    })()`);

    async function dialog(what, open, expected) {
      const before = await t.eval('window.__confirms.length');
      await open();
      await t.wait('window.__confirms.length === ' + (before + 1), 10000);
      const msg = await t.eval('window.__confirms[' + before + ']');
      if (msg !== expected) {
        t.fail(what + ' dialog is ' + js(msg) + ', expected ' + js(expected));
      }
    }

    const fileDialog = (name, tail) => dialog(
      name + ' file delete',
      async () => { await t.openRowMenu(name); await t.menuClick('Delete cloud backup'); },
      FILE_BASE(name) + tail,
    );
    await fileDialog('warn-phone.txt', FILE_PHONE);
    await fileDialog('warn-mixed.txt', FILE_COMPUTER);
    await fileDialog('warn-computer.txt', FILE_COMPUTER);

    const openVersions = async (name) => {
      await t.clickRowButton(name, '.file-info-btn');
      await t.wait("!!document.getElementById('metadata-modal') && !!(("
        + t.versionRowJs('v2') + ") && (" + t.versionRowJs('v2')
        + ").querySelector('.version-delete-btn'))", 10000);
    };
    const closeVersions = async () => {
      await t.click('#metadata-modal .modal-close');
      await t.wait("!document.getElementById('metadata-modal')");
    };
    const versionDialog = (name, label, tail) => dialog(
      name + ' ' + label + ' delete',
      () => t.clickVersionButton(label, '.version-delete-btn'),
      VERSION_BASE(Number(label.slice(1))) + tail,
    );

    await openVersions('warn-phone.txt');
    await versionDialog('warn-phone.txt', 'v2', VERSION_PHONE);
    await versionDialog('warn-phone.txt', 'v1', '');
    await closeVersions();
    await openVersions('warn-mixed.txt');
    await versionDialog('warn-mixed.txt', 'v2', VERSION_COMPUTER);
    await closeVersions();
    await openVersions('warn-computer.txt');
    await versionDialog('warn-computer.txt', 'v2', VERSION_COMPUTER);
    await closeVersions();

    for (const f of DELETE_WARNING_FILES) {
      const res = await t.fileResponse(folderId, f.path);
      if (res.status !== 200) t.fail('GET ' + f.path + ' answered ' + res.status);
      const count = ((res.body && res.body.versions) || []).length;
      if (count !== 2) t.fail(f.path + ' has ' + count + ' versions after Cancel, expected 2');
    }
    await t.shot('delete-warning-cancelled');
  },
};
