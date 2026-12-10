'use strict';

// Phone import: the button is only on the import folder's card, a run reports
// progress and its result, a second run adds no version, and a backup from this
// PC afterwards does not label the imported files as missing. The server is
// read after each step, so the words in the card cannot pass alone.

const { PHONE_FILES } = require('../../consts');
const sha256 = require('../../sha256');

const NOTE_TEXT = 'from this PC\n';

function lineJs(t, folderId) {
  return `(() => {
    const card = ${t.cardJs(folderId)};
    const line = card && card.querySelector('.folder-import-status');
    return line ? line.textContent : '';
  })()`;
}

function buttonJs(t, folderId, selector) {
  return `(() => {
    const card = ${t.cardJs(folderId)};
    return card && card.querySelector(${JSON.stringify(selector)});
  })()`;
}

function statsHasJs(folderId, text) {
  return `(() => {
    const stats = document.getElementById(${JSON.stringify('folder-stats-' + folderId)});
    return !!stats && stats.textContent.includes(${JSON.stringify(text)});
  })()`;
}

async function expectOneVersionEach(t, folderId) {
  for (const file of PHONE_FILES) {
    const res = await t.fileResponse(folderId, file.path);
    if (res.status !== 200) t.fail('GET ' + file.path + ' answered ' + res.status);
    const versions = (res.body && res.body.versions) || [];
    if (versions.length !== 1) {
      t.fail(file.path + ' has ' + versions.length + ' versions, expected 1');
    }
    if (versions[0].sha256 !== sha256(file.text)) {
      t.fail(file.path + ' sha is ' + versions[0].sha256 + ', expected ' + sha256(file.text));
    }
  }
}

module.exports = {
  name: 'phone-import',
  env: { HARNESS_PHONE_IMPORT: '1' },
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const docs = await t.folderId();
    const projects = await t.secondFolderId();

    // Any block first, so a block on the wrong card fails by name and not by timeout.
    await t.wait("document.querySelector('.import-phone-btn')");
    if (await t.eval(`!!(${buttonJs(t, docs, '.folder-import')})`)) {
      t.fail('the Documents card shows the import block');
    }
    await t.wait(`!!(${buttonJs(t, projects, '.import-phone-btn')})`);
    const blocks = await t.eval("document.querySelectorAll('.folder-import').length");
    if (blocks !== 1) t.fail('the page has ' + blocks + ' import blocks, expected 1');

    await t.wait(`(${lineJs(t, projects)}).includes('your phone is not changed.')`);
    await t.shot('phone-import-idle');

    const button = buttonJs(t, projects, '.import-phone-btn');
    await t.clickInRow(t.cardJs(projects), 'Projects', 'folder card', '.import-phone-btn');
    await t.wait(`(${button}).disabled && (${lineJs(t, projects)}).startsWith('Importing…')`);
    await t.wait(`(${lineJs(t, projects)}).includes('1 file added so far')`);
    await t.shot('phone-import-running');

    await t.wait(`(${lineJs(t, projects)}).includes('added 2 files to this folder on the server.')`, 15000);
    await expectOneVersionEach(t, projects);

    await t.wait(statsHasJs(projects, '2 files'));
    await t.wait(`(() => { const b = ${button}; return !!b && !b.disabled; })()`);
    await t.shot('phone-import-done');

    // The end of a run rebuilds the cards. Only a new card is without this mark.
    await t.eval(`(${t.cardJs(projects)}).dataset.beforeReload = '1'`);
    await t.clickInRow(t.cardJs(projects), 'Projects', 'folder card', '.import-phone-btn');
    await t.wait(
      `(${lineJs(t, projects)}).includes('nothing new to add. 2 already imported before.')`, 15000,
    );
    await expectOneVersionEach(t, projects);
    // A Backup click on the old card would be lost in the rebuild.
    await t.wait(`(() => {
      const card = ${t.cardJs(projects)};
      const b = ${button};
      return !!card && !card.dataset.beforeReload && !!b && !b.disabled;
    })()`);

    t.writeSecondLocal('phone-note.txt', NOTE_TEXT);
    await t.clickInRow(t.cardJs(projects), 'Projects', 'folder card', '.backup-folder-btn');
    await t.wait(`(() => {
      const b = ${buttonJs(t, projects, '.backup-folder-btn')};
      return ${statsHasJs(projects, '3 files')} && !!b && !b.disabled;
    })()`, 60000);

    const note = await t.fileResponse(projects, 'phone-note.txt');
    if (note.status !== 200) t.fail('GET phone-note.txt answered ' + note.status);
    const missing = (await t.folder(projects)).missing_count;
    if (missing !== 0) t.fail('missing_count is ' + missing + ' after a backup, expected 0');
    const first = await t.fileResponse(projects, PHONE_FILES[0].path);
    if (first.status !== 200) t.fail('GET ' + PHONE_FILES[0].path + ' answered ' + first.status);
    if (first.body.file.missing_since !== null) {
      t.fail(PHONE_FILES[0].path + ' missing_since is ' + first.body.file.missing_since);
    }
  },
};
