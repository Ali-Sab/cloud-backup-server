'use strict';

// Folders that exist only on the server (as after a phone import): they are real
// folder rows that open, expand one by one and survive a search, and a delete
// there does not talk about a computer copy.

const { SERVER_DAY_FILES } = require('../../consts');

const js = (value) => JSON.stringify(value);
const GONE = '2026-03-16/IMG_0002.jpg';
const INDENT_PX = 20;

/**
 * Each row of the open tree has its depth indent, its arrow is on top and clear
 * of the icon, and the actions keep one right edge. `rows` is [label, page JS,
 * depth, has an arrow]; the first row is at depth 0.
 */
async function treeGeometry(t, rows) {
  const boxes = [];
  for (const [label, rowJs, depth, isDir] of rows) {
    const box = await t.eval(`(() => {
      const row = ${rowJs};
      row.scrollIntoView({ block: 'center' });
      const rect = (sel) => row.querySelector(':scope > ' + sel).getBoundingClientRect();
      const out = {
        icon: rect('.file-icon').left,
        name: rect('.file-name').left,
        right: rect('.file-actions').right,
      };
      const toggle = row.querySelector(':scope > .tree-toggle');
      if (toggle) {
        const arrow = (toggle.querySelector('svg') || toggle).getBoundingClientRect();
        const hit = document.elementFromPoint(arrow.left + arrow.width / 2, arrow.top + arrow.height / 2);
        out.arrow = {
          left: arrow.left, width: arrow.width, height: arrow.height,
          onTop: !!hit && toggle.contains(hit),
          gap: out.icon - arrow.right,
        };
      }
      return out;
    })()`);
    if (!!box.arrow !== isDir) t.fail(label + ' arrow present is ' + !!box.arrow + ', expected ' + isDir);
    boxes.push({ label, depth, ...box });
  }
  const top = boxes[0];
  const near = (a, b) => Math.abs(a - b) <= 0.5;
  for (const box of boxes) {
    const indent = box.depth * INDENT_PX;
    for (const cell of ['icon', 'name']) {
      if (!near(box[cell] - top[cell], indent)) {
        t.fail(box.label + ' ' + cell + ' indent is ' + (box[cell] - top[cell]) + ' px, expected ' + indent);
      }
    }
    if (!near(box.right, top.right)) {
      t.fail(box.label + ' actions end at ' + box.right + ', the top row at ' + top.right);
    }
    const { arrow } = box;
    if (!arrow) continue;
    if (!(arrow.width > 0 && arrow.height > 0 && arrow.onTop && arrow.gap >= 0)) {
      t.fail(box.label + ' arrow is not visible: ' + js(arrow));
    }
    if (!near(arrow.left - top.arrow.left, indent)) {
      t.fail(box.label + ' arrow indent is ' + (arrow.left - top.arrow.left) + ' px, expected ' + indent);
    }
  }
}

module.exports = {
  name: 'server-folders',
  env: { HARNESS_PHONE_FOLDERS: '1' },
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.secondFolderId();
    for (const f of SERVER_DAY_FILES) {
      const res = await t.fileResponse(folderId, f.path);
      if (res.status !== 200) t.fail('the server does not hold ' + f.path + ': ' + res.status);
    }
    await t.openFolderCard(folderId);
    await t.waitRowClass('2026-03-15', 'is-dir');
    await t.waitRowStatusText('2026-03-15', 'Cloud only');

    // The `Live` row inside one day's own children list.
    const liveOf = (day) => `Array.from((${t.rowJs(day)}).nextElementSibling.querySelectorAll(':scope > li.file-item'))
      .find((li) => li.querySelector('.file-name').textContent === 'Live')`;
    const openJs = (row) => `!(${row}).nextElementSibling.classList.contains('hidden')`;

    await t.clickRowButton('2026-03-15', '.tree-toggle');
    await t.clickInRow(liveOf('2026-03-15'), 'Live of 2026-03-15', 'row', '.tree-toggle');
    // A sort change draws the list again from the stored open folders.
    await t.click('#file-sort-dir-btn');
    await t.wait("document.getElementById('file-sort-dir-btn').textContent === 'Desc'");
    if (!(await t.eval(openJs(liveOf('2026-03-15'))))) t.fail('Live of 2026-03-15 did not stay open');
    if (await t.eval(openJs(liveOf('2026-03-16')))) t.fail('Live of 2026-03-16 opened with the other Live');
    if (await t.eval(openJs(t.rowJs('2026-03-16')))) t.fail('2026-03-16 opened by itself');
    // day/Live/file: three levels, each one visibly inside the one above.
    await treeGeometry(t, [
      ['2026-03-15', t.rowJs('2026-03-15'), 0, true],
      ['2026-03-15/Live', liveOf('2026-03-15'), 1, true],
      ['2026-03-15/IMG_0001.jpg', t.rowJs('IMG_0001.jpg'), 1, false],
      ['2026-03-15/Live/IMG_0001.jpg.mov', t.rowJs('IMG_0001.jpg.mov'), 2, false],
    ]);
    await t.eval("window.scrollTo(0, 0); true");
    await t.shot('server-folders-tree');

    const crumbs = "Array.from(document.querySelectorAll('#breadcrumb .breadcrumb-seg')).map((s) => s.textContent)";
    const visible = (name) => `(() => { const row = ${t.rowJs(name)}; return !!row && row.getClientRects().length > 0; })()`;

    await t.clickRowButton('2026-03-15', '.file-name');
    await t.wait(`${crumbs}.length === 2 && ${crumbs}[1] === '2026-03-15'`);
    await t.wait(visible('IMG_0001.jpg'));
    await t.click('.breadcrumb-root');
    await t.wait(`${crumbs}.length === 1`);

    // A search for a folder name gives the folder, not a file with a backup button.
    await t.eval(`(() => {
      const input = document.getElementById('file-search-input');
      input.value = '2026-03-16';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await t.wait(`!(${t.rowJs('2026-03-15')}) && !!(${t.rowJs('2026-03-16')})`);
    const found = await t.eval(`({
      dir: (${t.rowJs('2026-03-16')}).classList.contains('is-dir'),
      notBackedUp: document.getElementById('file-list').textContent.includes('Not backed up'),
      archive: document.querySelectorAll('#file-list .cloud-archive-btn').length,
    })`);
    const clean = { dir: true, notBackedUp: false, archive: 0 };
    if (js(found) !== js(clean)) t.fail('the search result is ' + js(found) + ', expected ' + js(clean));
    await t.shot('server-folders-search');

    await t.clickRowButton('2026-03-16', '.file-name');
    await t.wait(visible('IMG_0002.jpg'));
    const search = await t.eval("document.getElementById('file-search-input').value");
    if (search !== '') t.fail('the search box still holds ' + js(search) + ' inside the folder');

    await t.eval(`(() => {
      window.__confirms = [];
      window.confirm = (message) => { window.__confirms.push(message); return true; };
      return true;
    })()`);
    await t.clickRowButton('IMG_0002.jpg', '.cloud-delete-btn');
    await t.waitToast('Moved "IMG_0002.jpg" to the server bin.', 20000);
    const confirms = await t.eval('window.__confirms');
    const base = 'Move "IMG_0002.jpg" and all its versions to the server bin? It is kept for 90 days.';
    if (js(confirms) !== js([base])) t.fail('the delete confirms are ' + js(confirms) + ', expected ' + js([base]));
    const res = await t.fileResponse(folderId, GONE);
    if (res.status !== 404) t.fail('GET ' + GONE + ' answered ' + res.status + ', expected 404');
    if (t.readSecondLocal(GONE) !== null) t.fail(GONE + ' appeared on the PC');
  },
};
