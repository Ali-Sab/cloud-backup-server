'use strict';

// Download a whole folder: server-only day folders are written into the linked
// folder. The prefix limits the files, Cancel stops the file that is held at once,
// and a second run gets the whole day. Nothing is uploaded and no temp file stays. The
// day folders then read as backed up, and stop when a file inside changes.

const fs = require('fs');
const { SERVER_DAY_FILES } = require('../../consts');
const sha256 = require('../../sha256');

const js = (value) => JSON.stringify(value);
const FIRST = SERVER_DAY_FILES.filter((f) => f.path.startsWith('2026-03-15/'));
// The server sorts by bytes, so IMG comes before Live.
const SECOND = SERVER_DAY_FILES.filter((f) => f.path.startsWith('2026-03-16/'));

const BUTTON = "document.getElementById('download-all-btn')";
const BAR = "document.getElementById('download-bar')";
const shown = (el) => `(() => { const el = ${el}; return !!el && el.getClientRects().length > 0; })()`;
const buttonReads = (label) => `(() => {
  const b = ${BUTTON};
  return !!b && b.getClientRects().length > 0 && !b.disabled && b.textContent.trim() === ${js(label)};
})()`;
const barHas = (words) => `(() => {
  const bar = ${BAR};
  return !!bar && bar.getClientRects().length > 0 && bar.innerText.replace(/\\s+/g, ' ').includes(${js(words)});
})()`;
const barButton = (label) => `Array.from((${BAR}).querySelectorAll('button'))
  .find((b) => b.textContent.trim() === ${js(label)})`;

function expectLocal(t, f) {
  const local = t.readSecondLocal(f.path);
  if (!local || local.toString() !== f.text) {
    t.fail('local ' + f.path + ' is ' + js(local && local.toString()) + ', expected ' + js(f.text));
  }
}

/** Every file below the second linked folder. */
function localFiles(t, dir = '') {
  const abs = t.secondFilesPath(dir || '.');
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((d) => {
    const rel = dir ? dir + '/' + d.name : d.name;
    return d.isDirectory() ? localFiles(t, rel) : [rel];
  }).sort();
}

const DONE = 'Folder backed up';

/** Waits for the status of a folder row; `parent` names the day of a nested row. */
async function waitFolder(t, name, label, parent) {
  const row = parent === undefined ? t.rowJs(name)
    : `Array.from((${t.rowJs(parent)}).nextElementSibling.querySelectorAll('li.file-item'))
      .find((li) => li.querySelector('.file-name').textContent === ${js(name)})`;
  const words = label === DONE
    ? " && row.querySelector('.file-status-text').textContent === 'Backed up'"
    : " && row.querySelector('.file-status-text').textContent !== 'Backed up'";
  await t.wait(`(() => {
    const row = ${row};
    const mark = row && row.querySelector('.backup-status');
    return !!mark && mark.getClientRects().length > 0
      && mark.getAttribute('aria-label') === ${js(label)}${words};
  })()`, 20000);
}

const expand = (t, name) => t.eval(`(${t.rowJs(name)}).querySelector('.tree-toggle').click(); true`);

async function expectOneVersion(t, folderId, f) {
  const res = await t.fileResponse(folderId, f.path);
  const versions = (res.body && res.body.versions) || [];
  if (res.status !== 200 || versions.length !== 1 || versions[0].sha256 !== sha256(f.text)) {
    t.fail('the server record of ' + f.path + ' changed: ' + res.status + ' ' + js(versions));
  }
}

module.exports = {
  name: 'download-folder',
  env: { HARNESS_PHONE_FOLDERS: '1' },
  timeoutMs: 150000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.secondFolderId();
    await t.openFolderCard(folderId);
    await t.waitRowClass('2026-03-15', 'is-dir');
    await t.wait(buttonReads('Download 4 files'), 20000);

    // One day folder only.
    await t.clickRowButton('2026-03-15', '.file-name');
    await t.wait(buttonReads('Download 2 files'));
    await t.click('#download-all-btn');
    await t.waitDownloadList();
    const size = FIRST.reduce((sum, f) => sum + Buffer.byteLength(f.text), 0);
    const dialog = await t.eval(`(() => {
      const m = document.getElementById('download-modal');
      return {
        title: m.querySelector('#download-modal-title').textContent,
        summary: m.querySelector('.download-summary').textContent,
        names: Array.from(m.querySelectorAll('.download-name'), (el) => el.textContent).sort(),
      };
    })()`);
    const end = 'files2/2026-03-15. Files already on this PC are not changed.';
    if (dialog.title !== 'Download 2 files?' || !dialog.summary.startsWith(size + ' B into ')
      || !dialog.summary.endsWith(end)) {
      t.fail('the download dialog reads ' + js(dialog));
    }
    const listed = FIRST.map((f) => f.path.slice('2026-03-15/'.length)).sort();
    if (js(dialog.names) !== js(listed)) t.fail('the dialog lists ' + js(dialog.names) + ', expected ' + js(listed));
    await t.click('#download-modal .download-confirm-btn');
    await t.wait(barHas('Downloaded 2 files.'), 30000);
    for (const f of FIRST) {
      expectLocal(t, f);
      await expectOneVersion(t, folderId, f);
      await t.waitIndexNoPending(folderId, f.path);
    }
    const after = localFiles(t);
    if (js(after) !== js(FIRST.map((f) => f.path).sort())) t.fail('after one day the PC holds ' + js(after));
    await t.wait(`!(${shown(BUTTON)})`);
    await t.shot('download-folder-done');
    await t.eval(`(${barButton('Dismiss')}).click(); true`);
    await t.wait(`!(${shown(BAR)})`);

    // The server has no folder rows for the days. Their files give the status.
    await waitFolder(t, 'Live', DONE);
    await t.waitRowStatusText('IMG_0001.jpg', 'Backed up');
    await t.click('.breadcrumb-root');
    await t.wait(buttonReads('Download 2 files'));
    await waitFolder(t, '2026-03-15', DONE);
    await expand(t, '2026-03-15');
    await waitFolder(t, 'Live', DONE, '2026-03-15');
    await t.waitRowStatusText('2026-03-16', 'Cloud only');
    await t.shot('download-folder-day-status');

    // Cancel while the first file of the other day is held by the server.
    t.writeScenario([{
      match: { route: 'get-file-content', path: SECOND[0].path },
      count: 1,
      action: { type: 'delay', ms: 8000 },
    }]);
    await t.downloadFromView();
    await t.waitFor(() => t.scenarioHit(), 'the held download');
    await t.wait(barHas('Downloading'));
    await t.wait(`!(${shown(BUTTON)}) || (${BUTTON}).disabled`);

    // The bar comes back when the folder is opened again.
    await t.click('#all-folders-btn');
    await t.wait(`!!(${t.cardJs(folderId)}) && !!(${t.cardJs(folderId)}).querySelector('.open-folder-btn')`);
    await t.openFolderCard(folderId);
    await t.wait(barHas('Downloading'));
    await t.shot('download-folder-running');
    await t.eval(`(${barButton('Cancel')}).click(); true`);
    // Cancel stops the held file at once, long before the server's delay ends.
    await t.wait(barHas('Cancelled. 0 of 2 downloaded.'), 5000);
    for (const f of SECOND) {
      if (t.readSecondLocal(f.path) !== null) t.fail(f.path + ' is on the PC after Cancel');
    }
    await t.shot('download-folder-cancelled');
    t.clearScenario();

    // A new run gets the whole day, as the cancelled file was not kept.
    await t.wait(buttonReads('Download 2 files'), 20000);
    await t.downloadFromView();
    await t.wait(barHas('Downloaded 2 files.'), 30000);
    for (const f of SERVER_DAY_FILES) {
      expectLocal(t, f);
      await expectOneVersion(t, folderId, f);
      await t.waitIndexNoPending(folderId, f.path);
    }
    // The exact list also shows that no .cbtmp- file stays.
    const all = localFiles(t);
    const want = SERVER_DAY_FILES.map((f) => f.path).sort();
    if (js(all) !== js(want)) t.fail('the PC holds ' + js(all) + ', expected ' + js(want));
    await t.wait(`!(${shown(BUTTON)})`);
    await waitFolder(t, '2026-03-15', DONE);
    await waitFolder(t, '2026-03-16', DONE);
    await t.shot('download-folder-all-status');

    // One changed file, a level down: its day is not backed up, the other day still is.
    t.writeSecondLocal(SECOND[1].path, 'edited on this PC');
    await waitFolder(t, '2026-03-16', 'Folder has changes not backed up');
    await waitFolder(t, '2026-03-15', DONE);
    // A new file makes its day not backed up.
    t.writeSecondLocal('2026-03-15/new.txt', 'only on this PC');
    await waitFolder(t, '2026-03-15', 'Folder not backed up yet');
    await t.shot('download-folder-changed');
  },
};
