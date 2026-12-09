'use strict';

// Per-file status words: every state a row can show must read as a word
// beside its mark, the marks and words must meet contrast, the cloud-only
// name keeps full text colour, the status slot is not a button, and the
// details button rests readable. Skipped means skipped: the file never
// reaches the server through the backup. The nested-file states are reached
// through the folder's real tree toggle, and auto-backup-off is asserted at
// boot so the edit cannot race an automatic backup.

const { assertContrast } = require('../contrast-check');
const { assertIconGeometry } = require('../icon-check');
const sha256 = require('../../sha256');

const NEW_TEXT = 'smoke status words body\n';
const EDITED = 'Smoke status words edit.\n';

module.exports = {
  name: 'file-status-words',
  timeoutMs: 150000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await t.openFolderCard(folderId);
    await t.wait("document.querySelector('#backup-now-btn')");

    // --- Boot guard: auto-backup off is the harness seed. If a seed change
    // ever turns it on, the edit below would race an automatic backup and
    // the Out of date wait would become an upload race — fail here instead.
    const bootState = await t.getAppState();
    const bootAuto = bootState && bootState.ok && bootState.data
      ? bootState.data.autoBackup : undefined;
    if (bootAuto !== false) {
      t.fail('expected autoBackup === false at boot, got ' + bootAuto);
    }

    // --- Boot states: done and cloud-only, each with its word and a named mark.
    await t.waitRowStatus('readme.txt', 'done');
    await t.waitRowStatusText('readme.txt', 'Backed up');
    await t.wait(`!!(${t.rowJs('readme.txt')}).querySelector('.backup-status[aria-label="Backed up"]')`);

    await t.waitRowClass('server only.txt', 'cloud-only');
    await t.waitRowStatusText('server only.txt', 'Cloud only');
    // The cloud-only name keeps the same colour as a local row's name.
    await t.wait(`(() => {
      const a = (${t.rowJs('readme.txt')}).querySelector('.file-name');
      const b = (${t.rowJs('server only.txt')}).querySelector('.file-name');
      return !!a && !!b && getComputedStyle(a).color === getComputedStyle(b).color;
    })()`);
    await assertContrast(t,
      `(${t.rowJs('server only.txt')}).querySelector('.file-name')`,
      'cloud-only name', 4.5);

    // --- A new local file: the not-backed-up ring and its word.
    t.writeLocal('smoke-status.txt', NEW_TEXT);
    await t.waitRow('smoke-status.txt');
    await t.waitRowStatusText('smoke-status.txt', 'Not backed up');
    await t.waitRowStatus('smoke-status.txt', 'local-only');
    await assertIconGeometry(
      t,
      `(${t.rowJs('smoke-status.txt')}) && (${t.rowJs('smoke-status.txt')}).querySelector('.icon-slot')`,
      'status slot',
    );
    await assertContrast(t,
      `(${t.rowJs('smoke-status.txt')}).querySelector('.backup-status')`,
      'not-backed-up mark', 3);
    await assertContrast(t,
      `(${t.rowJs('smoke-status.txt')}).querySelector('.file-status-text')`,
      'status word', 4.5);

    // --- The status slot is a status, not a button.
    const slotTag = await t.eval(`(${t.rowJs('smoke-status.txt')}).querySelector('.icon-slot').tagName`);
    if (slotTag !== 'SPAN') t.fail('status slot is a ' + slotTag + ', expected SPAN');

    // --- The details button rests readable (no row hover happens in this flow).
    await assertContrast(t,
      `(${t.rowJs('smoke-status.txt')}).querySelector('.file-info-btn')`,
      'details button at rest', 3);

    // --- An edit under notes/ turns the file and the folder Out of date.
    // notes is collapsed at boot, and rowJs matches .file-name text, so a
    // hidden child row still matches — the flow opens the folder through its
    // real toggle and waits for the child to be visible before editing.
    await t.clickInRow(t.rowJs('notes'), 'notes', 'row', '.tree-toggle');
    await t.waitRow('todo.md');
    await t.wait(`(() => {
      const row = (${t.rowJs('todo.md')});
      return !!row && !row.closest('.tree-children.hidden');
    })()`);
    t.writeLocal('notes/todo.md', EDITED);
    await t.waitRowStatusText('todo.md', 'Out of date', 20000);
    await assertContrast(t,
      `(${t.rowJs('todo.md')}).querySelector('.file-status-text')`,
      'out-of-date word', 4.5);
    await t.waitRowStatusText('notes', 'Out of date', 20000);
    await t.waitRowStatus('notes', 'outdated');

    // --- Skip through the real context menu; the word follows the reload.
    await t.openRowMenu('smoke-status.txt');
    await t.menuClick('Skip this file in backups');
    await t.waitRowClass('smoke-status.txt', 'skipped-file', 20000);
    await t.waitRowStatusText('smoke-status.txt', 'Skipped');
    await assertContrast(t,
      `(${t.rowJs('smoke-status.txt')}).querySelector('.file-status-text')`,
      'skipped word', 4.5);
    await t.waitRowStatus('smoke-status.txt', 'skipped');

    // --- One backup: the edited file and folder return to Backed up; the
    // skipped file never reaches the server. expandedPaths survives the
    // status reloads (cleared only on folder open/close, files.js show/hide),
    // so todo.md stays visible with no re-expand.
    await t.click('#backup-now-btn');
    await t.wait(`(() => {
      const btn = document.getElementById('backup-now-btn');
      return btn && !btn.disabled;
    })()`, 60000);
    await t.waitRowStatusText('todo.md', 'Backed up', 20000);
    await t.waitRowStatusText('notes', 'Backed up', 20000);
    // Skipped survives the post-backup status reload.
    await t.waitRowStatusText('smoke-status.txt', 'Skipped', 20000);

    const res = await t.fileResponse(folderId, 'notes/todo.md');
    if (res.status !== 200) t.fail('GET notes/todo.md answered ' + res.status);
    const versions = (res.body && res.body.versions) || [];
    if (versions.length === 0) t.fail('notes/todo.md has no versions on the server');
    if (versions[0].sha256 !== sha256(EDITED)) {
      t.fail('notes/todo.md newest sha is ' + versions[0].sha256 + ', expected ' + sha256(EDITED));
    }
    const skipped = await t.fileResponse(folderId, 'smoke-status.txt');
    if (skipped.status !== 404) {
      t.fail('GET smoke-status.txt answered ' + skipped.status + ', expected 404 (skipped)');
    }

    await t.shot('status-words');
  },
};
