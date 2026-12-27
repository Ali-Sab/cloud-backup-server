'use strict';

// The header Download button opens a list of the files it will fetch. The list is
// read from the main process at the click, so it holds a file that arrived after the
// view loaded. It scrolls, and search changes only what is shown: Download gets
// every file in the view. Cancel writes nothing. The clear button and a real first
// Escape empty the search; the next Escape closes the dialog.

const js = (value) => JSON.stringify(value);

const SET = 'list-set';
const EARLY = Array.from({ length: 60 }, (_, i) => SET + '/photo-' + String(i + 1).padStart(3, '0') + '.txt')
  .concat(SET + '/sub/needle.txt');
const LATE = SET + '/late.txt';
const ALL = EARLY.concat(LATE);
const NAMES = ALL.map((p) => p.slice(SET.length + 1)).sort();

const MODAL = "document.getElementById('download-modal')";
const ROWS = "Array.from(document.querySelectorAll('#download-modal .download-list li'))";
const rowsShown = `${ROWS}.filter((li) => li.getClientRects().length > 0)`;
const textOf = (selector) => `(() => {
  const el = document.querySelector(${js('#download-modal ' + selector)});
  return el && el.getClientRects().length > 0 ? el.textContent.trim() : null;
})()`;
const confirmReads = (label) => `(() => {
  const b = document.querySelector('#download-modal .download-confirm-btn');
  return !!b && !b.disabled && b.textContent.trim() === ${js(label)};
})()`;

const search = (t, value) => t.eval(`(() => {
  const input = document.querySelector('#download-modal #download-search');
  input.value = ${js(value)};
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);

async function openList(t) {
  await t.click('#download-all-btn');
  await t.waitDownloadList(20000);
  await t.wait(`${ROWS}.length === ${ALL.length}`, 20000);
}

const INPUT = "document.querySelector('#download-modal #download-search')";
const CLEAR = "document.querySelector('#download-modal #download-search-clear')";
const clearShown = `(() => { const b = ${CLEAR}; return !!b && b.getClientRects().length > 0; })()`;
/** The dialog is open with an empty search and every row. */
const unfiltered = `!!${MODAL} && ${INPUT}.value === '' && ${rowsShown}.length === ${ALL.length}
  && ${textOf('.download-shown')} === null && !(${clearShown})`;

module.exports = {
  name: 'download-list',
  timeoutMs: 150000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    for (const p of EARLY) await t.putServerFile(folderId, p, p);
    await t.openFolderCard(folderId);
    await t.waitRowClass(SET, 'is-dir');
    await t.clickRowButton(SET, '.file-name');
    await t.wait(`(() => {
      const b = document.getElementById('download-all-btn');
      return !!b && b.getClientRects().length > 0 && b.textContent.trim() === 'Download 61 files';
    })()`, 20000);

    // The view does not know this file. The list must.
    await t.putServerFile(folderId, LATE, LATE);
    await openList(t);
    const names = await t.eval(`${ROWS}.map((li) => li.querySelector('.download-name').textContent).sort()`);
    if (js(names) !== js(NAMES)) t.fail('the list holds ' + js(names));
    const title = await t.eval(textOf('#download-modal-title'));
    if (title !== 'Download 62 files?') t.fail('the title is ' + js(title));

    const scroll = await t.eval(`(() => {
      const body = document.querySelector('#download-modal .modal-body');
      const before = {
        overflowY: getComputedStyle(body).overflowY,
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
      };
      body.scrollTop = body.scrollHeight;
      const box = body.getBoundingClientRect();
      const rows = ${ROWS};
      const last = rows[rows.length - 1].getBoundingClientRect();
      return { ...before, box: [box.top, box.bottom], last: [last.top, last.bottom] };
    })()`);
    if (!['auto', 'scroll'].includes(scroll.overflowY)) t.fail('the list does not scroll: ' + js(scroll));
    if (!(scroll.scrollHeight > scroll.clientHeight)) t.fail('the list is not longer than its box: ' + js(scroll));
    if (!(scroll.last[0] >= scroll.box[0] - 1 && scroll.last[1] <= scroll.box[1] + 1)) {
      t.fail('the last row is not reachable by scrolling: ' + js(scroll));
    }
    await t.shot('download-list');

    await search(t, 'NEEDLE');
    await t.wait(`(() => {
      const shown = ${rowsShown};
      return shown.length === 1 && shown[0].querySelector('.download-name').textContent === 'sub/needle.txt';
    })()`);
    const count = await t.eval(textOf('.download-shown'));
    if (count !== 'Showing 1 of 62 files. Download gets all 62 files.') t.fail('the count line is ' + js(count));
    if (!(await t.eval(confirmReads('Download 62 files')))) {
      t.fail('the confirm button reads ' + js(await t.eval(textOf('.download-confirm-btn'))));
    }
    await t.shot('download-list-search');

    await search(t, 'zzz');
    await t.wait(`${rowsShown}.length === 0 && ${textOf('.file-search-empty')} !== null`);

    await t.click('#download-modal .modal-close');
    await t.wait(`!${MODAL}`);
    if (t.localExists(SET)) t.fail(SET + ' is on the PC after Cancel');
    const job = await t.eval('window.electronAPI.getDownload()');
    if (!job || job.ok !== true || job.data !== null) t.fail('there is a download job after Cancel: ' + js(job));

    // A new dialog starts with an empty search and every row.
    await openList(t);
    const again = await t.eval(`({
      value: document.querySelector('#download-modal #download-search').value,
      shown: ${rowsShown}.length,
    })`);
    if (again.value !== '' || again.shown !== ALL.length) t.fail('the new dialog is ' + js(again));

    // The clear button: only with text, and it gives every row and the focus back.
    if (await t.eval(clearShown)) t.fail('the clear button shows with an empty search');
    await search(t, 'needle');
    await t.wait(`${rowsShown}.length === 1`);
    if (!(await t.eval(clearShown))) t.fail('no clear button with search text');
    // A real click moves the focus to the button first.
    await t.eval(`(() => { const b = ${CLEAR}; b.focus(); b.click(); return true; })()`);
    await t.wait(unfiltered);
    if (!(await t.eval(`document.activeElement === ${INPUT}`))) t.fail('the search box lost the focus on clear');

    // Real Escape keys. The first empties the search, the second closes the dialog.
    await search(t, 'needle');
    await t.wait(`${rowsShown}.length === 1`);
    await t.pressKey('Escape');
    await t.wait(unfiltered);
    await t.pressKey('Escape');
    await t.wait(`!${MODAL}`);

    await openList(t);
    await search(t, 'needle');
    await t.wait(`${rowsShown}.length === 1`);
    await t.click('#download-modal .download-confirm-btn');
    await t.wait(`(() => {
      const bar = document.getElementById('download-bar');
      return !!bar && bar.getClientRects().length > 0
        && bar.innerText.replace(/\\s+/g, ' ').includes('Downloaded 62 files.');
    })()`, 60000);
    for (const p of ALL) {
      const local = t.readLocal(p);
      if (!local || local.toString() !== p) t.fail('local ' + p + ' is ' + js(local && local.toString()));
    }
  },
};
