'use strict';

// The Versions panel of a file page gets a checkbox per row, a select-all box
// that skips the current version, and a bulk move to the bin. This flow drives
// the shipping page files against the fake server (web-run.js, folder
// `Versions`) on a phone viewport, with a narrow and a desktop layout check.

const { js, H1, BANNER, TOAST, DIALOG_OPEN, open } = require('../web-page');

const COMPUTER = 'This file was on a computer at the last backup. A computer that still has it copies it back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';
const BULK = 'Move selected to bin\u2026';
const OK = 'Move to bin';
const ALLBOX = "document.querySelector('#view .vselbar input[type=checkbox]')";
const rowInputJs = (label) => `document.querySelector('#view .vrow input[aria-label=${js(label)}]')`;
const countIs = (text) => `(document.querySelector('#view .vselcount') || {}).textContent === ${js(text)}`;

const TOOLBAR = `(() => {
  const bar = document.querySelector('#view .vselbar');
  if (!bar) return null;
  const all = bar.querySelector('input[type=checkbox]');
  const count = bar.querySelector('.vselcount');
  const btn = bar.querySelector('.vselgo');
  const boxes = Array.from(document.querySelectorAll('#view .vrow input[type=checkbox]'));
  return {
    allLabel: all && all.labels && all.labels.length === 1 ? all.labels[0].textContent : null,
    allChecked: all ? all.checked : null,
    allIndeterminate: all ? all.indeterminate : null,
    allDisabled: all ? all.disabled : null,
    count: count ? count.textContent : null,
    countLive: count ? count.getAttribute('aria-live') : null,
    button: btn ? btn.textContent : null,
    buttonDisabled: btn ? btn.disabled : null,
    rowLabels: boxes.map((b) => b.getAttribute('aria-label')),
    rowChecked: boxes.map((b) => b.checked),
  };
})()`;

/** A closed dialog fires `close` on the next frame: let it pass before the next one opens. */
const frames = (t) => t.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');

async function getFile(t, folderId, name) {
  const res = await t.fileResponse(folderId, name);
  if (res.status !== 200) t.fail('GET ' + name + ' answered ' + res.status);
  return res.body;
}

async function toolbarIs(t, what, wanted) {
  await t.wait(`!!document.querySelector('#view .vselbar')`);
  const state = await t.eval(TOOLBAR);
  if (js(state) !== js(wanted)) t.fail(what + ' toolbar is ' + js(state) + ', expected ' + js(wanted));
}

async function tick(t, label) {
  await t.wait(rowInputJs(label));
  await t.eval(`(() => { const b = ${rowInputJs(label)}; b.click(); return true; })()`);
}

async function clickAll(t) {
  await t.wait(ALLBOX);
  await t.eval(`(${ALLBOX}).click(); true`);
}

async function openBulkDialog(t) {
  await t.wait(`(() => { const b = document.querySelector('#view .vselbar .vselgo'); return !!b && !b.disabled; })()`);
  await t.eval("document.querySelector('#view .vselbar .vselgo').click(); true");
  await t.wait(DIALOG_OPEN);
}

async function dialogIs(t, what, wanted) {
  const state = await t.eval(`(() => {
    const warn = document.querySelector('#dialog .warnbox span');
    const ok = document.getElementById('dlgOk');
    return {
      title: document.getElementById('dlgTitle').textContent,
      desc: document.getElementById('dlgDesc').textContent,
      warn: warn ? warn.textContent : '',
      ok: ok ? ok.textContent : null,
    };
  })()`);
  if (js(state) !== js(wanted)) t.fail(what + ' dialog is ' + js(state) + ', expected ' + js(wanted));
}

async function cancelDialog(t) {
  await t.click('#dlgCancel');
  await t.wait('!' + DIALOG_OPEN);
  await frames(t);
}

async function openFile(t, name) {
  await t.eval("location.hash = '#/'; true");
  await t.wait(`${H1} === 'Folders'`);
  await open(t, 'Versions');
  await t.wait(`${H1} === 'Versions'`);
  await open(t, name);
  await t.wait(`${H1} === ${js(name)}`);
  await t.wait("document.querySelectorAll('#view .vrow').length > 0");
}

/** No sideways scroll, and the toolbar and bulk button stay inside the Versions panel. */
async function layout(t, what) {
  const state = await t.eval(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    const panel = document.querySelector('#view .fversions');
    const bar = document.querySelector('#view .vselbar');
    const btn = document.querySelector('#view .vselbar .vselgo');
    if (!panel || !bar || !btn) return null;
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      panel: box(panel),
      bar: box(bar),
      button: box(btn),
    };
  })()`);
  if (!state) t.fail('on ' + what + ', the Versions panel or its toolbar is missing');
  if (state.scrollWidth > state.innerWidth) {
    t.fail('on ' + what + ', the page scrolls sideways: ' + js(state));
  }
  const inside = (b) => b.left >= state.panel.left - 1 && b.right <= state.panel.right + 1;
  if (!inside(state.bar) || !inside(state.button)) {
    t.fail('on ' + what + ', the toolbar or bulk button leaves the Versions panel: ' + js(state));
  }
}

async function setViewport(t, width, height, dpr, mobile) {
  await t.cdp.send('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: dpr, mobile });
  await t.wait(`window.innerWidth === ${width}`);
  await frames(t);
}

/** Scroll the window so the last version row is on screen, below the pinned toolbar. */
async function scrollToLastVersion(t) {
  await t.eval(`(() => {
    const rows = document.querySelectorAll('#view .vrow');
    rows[rows.length - 1].scrollIntoView({ block: 'end', behavior: 'instant' });
    return true;
  })()`);
  await t.wait(`(() => {
    const rows = document.querySelectorAll('#view .vrow');
    const r = rows[rows.length - 1].getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight + 1 && window.scrollY > 0;
  })()`);
}

/** The selected toolbar stays pinned in the viewport while old rows are on screen. */
async function stickyToolbar(t, what, expectedTop) {
  const state = await t.eval(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    const bar = document.querySelector('#view .vselbar');
    const btn = bar && bar.querySelector('.vselgo');
    const count = bar && bar.querySelector('.vselcount');
    const topbar = document.getElementById('topbar');
    const rows = document.querySelectorAll('#view .vrow');
    if (!bar || !btn || !count || rows.length === 0) return null;
    const style = getComputedStyle(bar);
    return {
      position: style.position,
      top: style.top,
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
      count: count.textContent,
      buttonDisabled: btn.disabled,
      bar: box(bar),
      button: box(btn),
      topbar: topbar ? box(topbar) : null,
      last: box(rows[rows.length - 1]),
    };
  })()`);
  if (!state) t.fail('on ' + what + ', the Versions toolbar, bulk button or last row is missing');
  if (state.position !== 'sticky') {
    t.fail('on ' + what + ', the Versions toolbar is not sticky: ' + js(state));
  }
  if (expectedTop !== undefined) {
    if (Math.abs(state.bar.top - expectedTop) > 1) {
      t.fail('on ' + what + ', the pinned toolbar top is ' + js(state.bar.top) + ', expected ' + expectedTop + ' (+/-1): ' + js(state));
    }
  }
  if (state.scrollY <= 0 || state.last.top < 0 || state.last.bottom > state.innerHeight + 1) {
    t.fail('on ' + what + ', the last version row did not scroll into view: ' + js(state));
  }
  if (state.count === '0 selected' || state.buttonDisabled) {
    t.fail('on ' + what + ', the toolbar has no enabled bulk action: ' + js(state));
  }
  const visible = (b) => b.top >= 0 && b.bottom <= state.innerHeight && b.width > 0 && b.height > 0;
  if (!visible(state.bar) || !visible(state.button)) {
    t.fail('on ' + what + ', the Versions toolbar or bulk button left the viewport: ' + js(state));
  }
  if (expectedTop !== undefined && !state.topbar) {
    t.fail('on ' + what + ', the topbar is missing: ' + js(state));
  }
  if (state.topbar && state.bar.top < state.topbar.bottom - 0.5) {
    t.fail('on ' + what + ', the Versions toolbar covers the topbar: ' + js(state));
  }
  if (state.bar.bottom > state.last.top) {
    t.fail('on ' + what + ', the Versions toolbar overlaps the last version row: ' + js(state));
  }
}

module.exports = {
  name: 'web-version-checklist',
  web: true,
  env: { HARNESS_VERSIONS_CHECKLIST: '1' },
  timeoutMs: 120000,

  async run(t) {
    await setViewport(t, 390, 844, 2, true);
    const folderId = await t.folderIdByName('Versions');
    const folderHash = '#/f/' + folderId + '?dir=';

    // --- The server holds the seeded files with the planned version counts.
    const COUNTS = { 'many.txt': 5, 'single.txt': 1, 'allsel.txt': 2, 'partial.txt': 3, 'missing.txt': 2 };
    const files = {};
    for (const name of Object.keys(COUNTS)) {
      files[name] = await getFile(t, folderId, name);
      const got = files[name].versions.length;
      if (got !== COUNTS[name]) t.fail(name + ' has ' + got + ' versions, expected ' + COUNTS[name]);
    }
    const manyNumbers = files['many.txt'].versions.map((v) => v.version);
    if (js(manyNumbers) !== js([5, 4, 3, 2, 1])) {
      t.fail('many.txt versions are ' + js(manyNumbers) + ', expected newest first');
    }
    for (const name of Object.keys(COUNTS)) {
      const since = files[name].file.missing_since;
      if ((since !== null) !== (name === 'missing.txt')) t.fail(name + ' missing_since is ' + js(since));
    }
    const partialV2Id = files['partial.txt'].versions.find((v) => v.version === 2).id;

    // --- A one-version file shows no checklist, and keeps its single Delete.
    await openFile(t, 'single.txt');
    await t.wait("document.querySelectorAll('#view .vrow').length === 1");
    const single = await t.eval(`({
      bars: document.querySelectorAll('#view .vselbar').length,
      boxes: document.querySelectorAll('#view .vrow input[type=checkbox]').length,
      deleteButton: !!document.querySelector('#view button[aria-label="Delete version 1"]'),
    })`);
    if (js(single) !== js({ bars: 0, boxes: 0, deleteButton: true })) {
      t.fail('single.txt checklist is ' + js(single));
    }

    // --- many.txt: labels, selection states, dialogs and layouts.
    await openFile(t, 'many.txt');
    await t.wait("document.querySelectorAll('#view .vrow').length === 5");
    await toolbarIs(t, 'initial many.txt', {
      allLabel: 'Select all except current',
      allChecked: false,
      allIndeterminate: false,
      allDisabled: false,
      count: '0 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: true,
      rowLabels: [
        'Select version 5 (current)', 'Select version 4', 'Select version 3',
        'Select version 2', 'Select version 1',
      ],
      rowChecked: [false, false, false, false, false],
    });

    await tick(t, 'Select version 3');
    await tick(t, 'Select version 2');
    await t.wait(countIs('2 selected'));
    await toolbarIs(t, 'many.txt with v3 and v2', {
      allLabel: 'Select all except current',
      allChecked: false,
      allIndeterminate: true,
      allDisabled: false,
      count: '2 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: false,
      rowLabels: [
        'Select version 5 (current)', 'Select version 4', 'Select version 3',
        'Select version 2', 'Select version 1',
      ],
      rowChecked: [false, false, true, true, false],
    });
    await layout(t, 'phone 390');
    await t.shot('web-version-checklist-phone-selection');

    // F1: on a phone, the selected toolbar stays pinned above the old rows.
    await scrollToLastVersion(t);
    await stickyToolbar(t, 'phone 390 scrolled to the last version');
    await t.shot('web-version-checklist-phone-sticky');
    await t.eval("window.scrollTo({ top: 0, behavior: 'instant' }); true");
    await t.wait('window.scrollY === 0');

    await openBulkDialog(t);
    await dialogIs(t, 'two versions', {
      title: 'Move 2 versions to the bin?',
      desc: '2 versions of many.txt go to the bin. The other 3 versions stay in the backup.',
      warn: '',
      ok: OK,
    });
    await t.shot('web-version-checklist-dialog');
    await cancelDialog(t);
    const unchanged = await getFile(t, folderId, 'many.txt');
    if (unchanged.versions.length !== 5) t.fail('Cancel left ' + unchanged.versions.length + ' versions, expected 5');
    if ((await t.eval(TOOLBAR)).count !== '2 selected') t.fail('Cancel cleared the selection');

    // Layout checks at the narrow phone and the desktop while v3 and v2 stay selected.
    await setViewport(t, 320, 568, 2, true);
    await layout(t, 'narrow 320');
    await setViewport(t, 1280, 900, 1, false);
    await layout(t, 'desktop 1280');
    await t.shot('web-version-checklist-desktop');

    // F1 desktop: with v3 and v2 selected, the pinned toolbar stays below the
    // topbar while the oldest rows are on screen. The viewport is short enough
    // that scrolling to the last row reaches the toolbar's sticky offset.
    await setViewport(t, 1280, 360, 1, false);
    await toolbarIs(t, 'desktop many.txt with v3 and v2', {
      allLabel: 'Select all except current',
      allChecked: false,
      allIndeterminate: true,
      allDisabled: false,
      count: '2 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: false,
      rowLabels: [
        'Select version 5 (current)', 'Select version 4', 'Select version 3',
        'Select version 2', 'Select version 1',
      ],
      rowChecked: [false, false, true, true, false],
    });
    await scrollToLastVersion(t);
    await stickyToolbar(t, 'desktop 1280 scrolled to the last version', 100);
    await t.shot('web-version-checklist-desktop-sticky');
    await t.eval("window.scrollTo({ top: 0, behavior: 'instant' }); true");
    await t.wait('window.scrollY === 0');
    await setViewport(t, 390, 844, 2, true);

    // Select all except current from the partial selection.
    await clickAll(t);
    await t.wait(countIs('4 selected'));
    await toolbarIs(t, 'many.txt with select-all', {
      allLabel: 'Select all except current',
      allChecked: true,
      allIndeterminate: false,
      allDisabled: false,
      count: '4 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: false,
      rowLabels: [
        'Select version 5 (current)', 'Select version 4', 'Select version 3',
        'Select version 2', 'Select version 1',
      ],
      rowChecked: [false, true, true, true, true],
    });
    await openBulkDialog(t);
    await dialogIs(t, 'four versions', {
      title: 'Move 4 versions to the bin?',
      desc: '4 versions of many.txt go to the bin. The other 1 version stays in the backup.',
      warn: '',
      ok: OK,
    });
    await cancelDialog(t);

    // Uncheck all.
    await clickAll(t);
    await t.wait(countIs('0 selected'));
    await toolbarIs(t, 'many.txt with select-all cleared', {
      allLabel: 'Select all except current',
      allChecked: false,
      allIndeterminate: false,
      allDisabled: false,
      count: '0 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: true,
      rowLabels: [
        'Select version 5 (current)', 'Select version 4', 'Select version 3',
        'Select version 2', 'Select version 1',
      ],
      rowChecked: [false, false, false, false, false],
    });

    // Only the current version: it can be selected by hand and gets the computer warning.
    await tick(t, 'Select version 5 (current)');
    await t.wait(countIs('1 selected'));
    await openBulkDialog(t);
    await dialogIs(t, 'the current version', {
      title: 'Move version 5 to the bin?',
      desc: 'v5 of many.txt goes to the bin. The other 4 versions stay in the backup.',
      warn: COMPUTER,
      ok: OK,
    });
    await cancelDialog(t);
    await tick(t, 'Select version 5 (current)');
    await t.wait(countIs('0 selected'));

    // --- A missing file has no computer warning.
    await openFile(t, 'missing.txt');
    await t.wait("document.querySelectorAll('#view .vrow').length === 2");
    await tick(t, 'Select version 2 (current)');
    await t.wait(countIs('1 selected'));
    await openBulkDialog(t);
    await dialogIs(t, 'the missing file current version', {
      title: 'Move version 2 to the bin?',
      desc: 'v2 of missing.txt goes to the bin. The other 1 version stays in the backup.',
      warn: '',
      ok: OK,
    });
    await cancelDialog(t);
    await tick(t, 'Select version 2 (current)');
    await t.wait(countIs('0 selected'));

    // --- partial.txt: the second delete fails after the first one moved.
    await openFile(t, 'partial.txt');
    await t.wait("document.querySelectorAll('#view .vrow').length === 3");
    await tick(t, 'Select version 1');
    await tick(t, 'Select version 2');
    await t.wait(countIs('2 selected'));
    // picked is oldest first [v1, v2], so the 500 on v2's id lets v1 move first.
    t.writeScenario([{
      match: { route: 'delete-version', version_id: String(partialV2Id) },
      action: { type: 'respond', status: 500, error: 'internal_error' },
    }]);
    await openBulkDialog(t);
    await dialogIs(t, 'the partial delete', {
      title: 'Move 2 versions to the bin?',
      desc: '2 versions of partial.txt go to the bin. The other 1 version stays in the backup.',
      warn: '',
      ok: OK,
    });
    await t.click('#dlgOk');
    await t.wait('!' + DIALOG_OPEN);
    const PARTIAL = 'Moved 1 of 2 versions to the bin. Then the server answered HTTP 500.';
    await t.wait(`${BANNER} === ${js(PARTIAL)}`, 20000);
    await t.wait("document.querySelectorAll('#view .vrow').length === 2", 20000);
    const partialLeft = await getFile(t, folderId, 'partial.txt');
    const partialNums = partialLeft.versions.map((v) => v.version);
    if (js(partialNums) !== js([3, 2])) t.fail('partial.txt versions on the server are ' + js(partialNums));
    if (partialLeft.file.current.version !== 3) {
      t.fail('partial.txt current is v' + partialLeft.file.current.version + ', expected v3');
    }
    await toolbarIs(t, 'partial.txt after the reload', {
      allLabel: 'Select all except current',
      allChecked: false,
      allIndeterminate: false,
      allDisabled: false,
      count: '0 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: true,
      rowLabels: ['Select version 3 (current)', 'Select version 2'],
      rowChecked: [false, false],
    });
    t.clearScenario();

    // --- many.txt: moving v1 and v2 leaves v3..v5 on the server.
    await openFile(t, 'many.txt');
    await t.wait("document.querySelectorAll('#view .vrow').length === 5");
    await tick(t, 'Select version 1');
    await tick(t, 'Select version 2');
    await t.wait(countIs('2 selected'));
    await openBulkDialog(t);
    await dialogIs(t, 'the many.txt delete', {
      title: 'Move 2 versions to the bin?',
      desc: '2 versions of many.txt go to the bin. The other 3 versions stay in the backup.',
      warn: '',
      ok: OK,
    });
    await t.click('#dlgOk');
    await t.wait(`${TOAST} === ${js('Moved 2 versions to the bin.')}`, 20000);
    await t.wait("document.querySelectorAll('#view .vrow').length === 3", 20000);
    await t.wait(countIs('0 selected'), 20000);
    const manyAfter = await getFile(t, folderId, 'many.txt');
    const manyLeft = manyAfter.versions.map((v) => v.version);
    if (js(manyLeft) !== js([5, 4, 3])) t.fail('many.txt versions on the server are ' + js(manyLeft));
    if (manyAfter.file.current.version !== 5) {
      t.fail('many.txt current is v' + manyAfter.file.current.version + ', expected v5');
    }

    // --- allsel.txt: selecting all versions moves the whole file to the bin.
    await openFile(t, 'allsel.txt');
    await t.wait("document.querySelectorAll('#view .vrow').length === 2");
    await clickAll(t);
    await t.wait(countIs('1 selected'));
    await toolbarIs(t, 'allsel.txt with select-all', {
      allLabel: 'Select all except current',
      allChecked: true,
      allIndeterminate: false,
      allDisabled: false,
      count: '1 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: false,
      rowLabels: ['Select version 2 (current)', 'Select version 1'],
      rowChecked: [false, true],
    });
    await tick(t, 'Select version 2 (current)');
    await t.wait(countIs('2 selected'));
    await toolbarIs(t, 'allsel.txt with every version', {
      allLabel: 'Select all except current',
      allChecked: true,
      allIndeterminate: false,
      allDisabled: false,
      count: '2 selected',
      countLive: 'polite',
      button: BULK,
      buttonDisabled: false,
      rowLabels: ['Select version 2 (current)', 'Select version 1'],
      rowChecked: [true, true],
    });
    await openBulkDialog(t);
    await dialogIs(t, 'the whole-file delete', {
      title: 'Move 2 versions to the bin?',
      desc: '2 versions of allsel.txt go to the bin. The whole file goes to the bin.',
      warn: 'All 2 versions are selected. The whole file goes to the bin. ' + COMPUTER,
      ok: OK,
    });
    await t.click('#dlgOk');
    await t.wait(`location.hash === ${js(folderHash)}`, 20000);
    await t.wait(`${TOAST} === ${js('Moved allsel.txt to the bin.')}`, 20000);
    const gone = await t.fileResponse(folderId, 'allsel.txt');
    if (gone.status !== 404) t.fail('GET allsel.txt answered ' + gone.status + ' after the whole-file delete');
    const other = await getFile(t, folderId, 'many.txt');
    if (other.versions.length !== 3) t.fail('many.txt has ' + other.versions.length + ' versions, expected 3');
  },
};
