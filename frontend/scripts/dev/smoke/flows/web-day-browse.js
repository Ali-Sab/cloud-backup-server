'use strict';

// Browsing by day on the web page: month headings and a month jump on the top of a
// backup folder, rows that are tappable across their width, a day page that shows
// photos and videos together, Previous, Next and swipe across days. This flow drives
// the shipping page files against the fake server (web-run.js, folder `Camera` with
// HARNESS_DAY_EXTRAS), on a phone viewport.

const { TOKEN, DEVICE_NAME } = require('../../consts');

const js = (value) => JSON.stringify(value);

const ROW_NAMES = "Array.from(document.querySelectorAll('#view .row a')).map((a) => a.textContent)";
const MONTHS = "Array.from(document.querySelectorAll('#view h3.month')).map((h) => h.dataset.month)";
const NOTICE = "(document.querySelector('#view p.notice') || {}).textContent === 'The file went to the bin.'";

function linkJs(name) {
  return `Array.from(document.querySelectorAll('#view a')).find((a) => a.textContent === ${js(name)})`;
}

async function open(t, name) {
  await t.wait(linkJs(name));
  await t.eval(`(${linkJs(name)}).click(); true`);
}

async function go(t, hash) {
  await t.eval(`window.scrollTo(0, 0); location.hash = ${js(hash)}; true`);
}

async function hashIs(t, hash) {
  await t.wait(`location.hash === ${js(hash)}`);
}

const frames = (t) => t.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');

async function theme(t, value) {
  await t.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
}

async function viewport(t, width, height, deviceScaleFactor, mobile) {
  await t.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile });
}

async function noSidewaysScroll(t, what) {
  const size = await t.eval('[document.documentElement.scrollWidth, window.innerWidth]');
  if (size[0] > size[1]) t.fail(what + ' scrolls sideways: ' + size[0] + ' px in ' + size[1] + ' px');
}

async function rows(t, names) {
  try {
    await t.wait(`JSON.stringify(${ROW_NAMES}) === ${js(js(names))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('rows are ' + js(await t.eval(ROW_NAMES)) + ', expected ' + js(names));
  }
}

async function setSort(t, value) {
  await t.wait("document.querySelector('select#sort')");
  await t.eval(`(() => {
    const select = document.querySelector('select#sort');
    select.value = ${js(value)};
    select.dispatchEvent(new Event('change'));
    return true;
  })()`);
}

/** The same words as the page: the day of a date, then the rest of the folder name. */
async function dayTitle(t, name) {
  const [year, month, day] = name.slice(0, 10).split('-').map(Number);
  const label = await t.eval(`new Date(${year}, ${month - 1}, ${day})
    .toLocaleDateString(undefined, {weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'})`);
  return label + name.slice(10);
}

async function monthLabel(t, month) {
  const [year, number] = month.split('-').map(Number);
  return t.eval(`new Date(${year}, ${number - 1}, 1).toLocaleDateString(undefined, {month: 'long', year: 'numeric'})`);
}

/** Headings and rows in page order. */
async function outlineIs(t, wanted) {
  const code = `Array.from(document.querySelectorAll('#view h3.month, #view .row')).map((e) => (
    e.matches('h3.month') ? e.dataset.month + ' = ' + e.textContent : e.querySelector('a').textContent))`;
  try {
    await t.wait(`JSON.stringify(${code}) === ${js(js(wanted))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('the folder top is ' + js(await t.eval(code)) + ', expected ' + js(wanted));
  }
}

/** The month jump: its label, a first choice `Choose` with no value, then the months in the order of the list. */
async function jumpIs(t, labels) {
  const state = await t.eval(`(() => {
    const select = document.querySelector('#view select#month-jump');
    if (!select) return null;
    const label = select.closest('label');
    const first = document.querySelector('#view h3.month');
    const row = document.querySelector('#view .row');
    const bottom = label.getBoundingClientRect().bottom;
    return {
      sortClass: label.classList.contains('sort'),
      text: label.textContent.startsWith('Jump to month'),
      value: select.value,
      first: [select.options[0].value, select.options[0].textContent],
      months: Array.from(select.options).slice(1).map((o) => o.textContent),
      aboveList: bottom <= first.getBoundingClientRect().top && bottom <= row.getBoundingClientRect().top,
    };
  })()`);
  const wanted = { sortClass: true, text: true, value: '', first: ['', 'Choose'], months: labels, aboveList: true };
  if (js(state) !== js(wanted)) t.fail('the month jump is ' + js(state) + ', expected ' + js(wanted));
}

async function jump(t, index) {
  await t.eval(`(() => {
    window.scrollTo(0, 0);
    const select = document.querySelector('#view select#month-jump');
    select.selectedIndex = ${index};
    select.dispatchEvent(new Event('change'));
    return true;
  })()`);
}

/** Every row has class `tap`, and a point near each edge of it is on its own link. */
async function rowsTappable(t, what) {
  const bad = await t.eval(`(() => {
    const out = [];
    const all = Array.from(document.querySelectorAll('#view .row'));
    if (all.length === 0) out.push('no rows');
    for (const row of all) {
      const a = row.querySelector('a');
      const name = a ? a.textContent : row.textContent;
      if (!row.classList.contains('tap')) { out.push(name + ': no tap class'); continue; }
      row.scrollIntoView({ block: 'center' });
      const r = row.getBoundingClientRect();
      for (const [x, y] of [[r.right - 3, r.top + r.height / 2], [r.left + 3, r.bottom - 4],
        [r.right - 3, r.top + 4]]) {
        if (document.elementFromPoint(x, y) !== a) out.push(name + ': a tap at ' + [x, y] + ' misses the link');
      }
    }
    window.scrollTo(0, 0);
    return out;
  })()`);
  if (bad.length !== 0) t.fail(what + ': ' + js(bad.slice(0, 4)));
}

async function noTapRows(t, what) {
  await t.wait("document.querySelector('#view .row button')");
  const count = await t.eval("document.querySelectorAll('#view .row.tap').length");
  if (count !== 0) t.fail(what + ': ' + count + ' rows with buttons are tappable as a whole');
}

async function inViewport(t, name) {
  await t.wait(`(() => {
    const a = ${linkJs(name)};
    if (!a || window.scrollY <= 0) return false;
    const r = a.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  })()`);
}

/** The page of a day folder: a path with only the folder name, then one heading with the day. */
async function dayPageIs(t, title) {
  await t.wait(`(document.querySelector('#view h2') || {}).textContent === ${js(title)}`);
  const state = await t.eval(`({
    headings: Array.from(document.querySelectorAll('#view h2')).map((h) => h.textContent),
    path: Array.from(document.querySelectorAll('#view .breadcrumb > *'))
      .map((e) => [e.tagName, e.textContent, e.getBoundingClientRect().height >= 44]),
    under: (() => {
      const path = document.querySelector('#view .breadcrumb');
      return path !== null && path.nextElementSibling === document.querySelector('#view h2');
    })(),
    types: document.querySelectorAll('#view .types').length,
    folderButtons: Array.from(document.querySelectorAll('#view button'))
      .filter((b) => b.textContent === 'Rename' || b.textContent === 'Delete from server').length,
  })`);
  const wanted = {
    headings: [title], path: [['A', 'Camera', true]], under: true, types: 0, folderButtons: 0,
  };
  if (js(state) !== js(wanted)) t.fail('the day page is ' + js(state) + ', expected ' + js(wanted));
}

/** [h2, [day line text, on screen], step row] of a file page. */
const FILE_STATE = `(() => {
  const h2 = document.querySelector('#view h2');
  const line = document.querySelector('#view h2 + p.day');
  const meta = document.querySelector('.photo-nav .meta');
  let row = null;
  if (meta && meta.classList.contains('step-day')) {
    const parts = Array.from(meta.children);
    const stacked = parts.length === 2
      && parts[1].getBoundingClientRect().top >= parts[0].getBoundingClientRect().bottom - 1;
    row = { lines: parts.map((e) => e.textContent), stacked };
  } else if (meta) {
    row = meta.textContent;
  }
  return [h2 && h2.textContent, line && [line.textContent, line.getClientRects().length > 0], row];
})()`;

/**
 * A file page in a day folder: the file name, the day, the step count and the way back.
 * In day browsing the day is over the count in the step row and the day line is not on
 * screen. Else the day line shows.
 */
async function fileIs(t, path, count) {
  const parts = path.split('/');
  const day = await dayTitle(t, parts[0]);
  const byDay = await t.eval("location.hash.endsWith('&type=day')");
  // A step changes the address after the click, so take the mode from the wanted count.
  const dayMode = count === undefined ? byDay : /^\d+ of \d+$/.test(count);
  const head = [parts[parts.length - 1], [day, !dayMode]];
  const wanted = count === undefined ? head
    : [...head, dayMode ? { lines: [day, count], stacked: true } : count];
  const code = count === undefined ? `${FILE_STATE}.slice(0, 2)` : FILE_STATE;
  try {
    await t.wait(`JSON.stringify(${code}) === ${js(js(wanted))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('expected ' + js([path, wanted]) + ', the page has ' + js(await t.eval(`[location.hash, ${FILE_STATE}]`)));
  }
}

/** A file page in day browsing with no step row: the day line is on screen. */
async function dayLineShows(t, path) {
  const parts = path.split('/');
  const wanted = [parts[parts.length - 1], [await dayTitle(t, parts[0]), true], null];
  try {
    await t.wait(`JSON.stringify(${FILE_STATE}) === ${js(js(wanted))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('expected ' + js(wanted) + ' with no step row, the page has ' + js(await t.eval(FILE_STATE)));
  }
}

async function navEnds(t, prevDisabled, nextDisabled) {
  const state = await t.eval(`[document.querySelector('#photo-prev').disabled,
    document.querySelector('#photo-next').disabled]`);
  if (state[0] !== prevDisabled || state[1] !== nextDisabled) {
    t.fail('[prev, next] disabled is ' + js(state) + ', expected ' + js([prevDisabled, nextDisabled]));
  }
}

async function step(t, id) {
  await t.wait(`document.querySelector('#${id}') && !document.querySelector('#${id}').disabled`);
  await t.click('#' + id);
}

async function backIs(t, hash) {
  await t.wait("document.querySelector('#view a.back')");
  const state = await t.eval(`(() => {
    const a = document.querySelector('#view a.back');
    return { text: a.textContent, href: a.getAttribute('href'), tall: a.getBoundingClientRect().height >= 44 };
  })()`);
  const wanted = { text: 'Back', href: hash, tall: true };
  if (js(state) !== js(wanted)) t.fail('the Back link is ' + js(state) + ', expected ' + js(wanted));
}

async function patchFetch(t, rule) {
  await t.eval(`(() => {
    window.__realFetch = window.__realFetch || window.fetch;
    const rule = ${rule};
    window.fetch = (url, opts) => rule(String(url), opts, window.__realFetch) || window.__realFetch(url, opts);
    return true;
  })()`);
}

async function restoreFetch(t) {
  await t.eval('window.fetch = window.__realFetch; true');
}

async function listsIs(t, count, what) {
  const lists = await t.eval('window.__lists');
  if (lists !== count) t.fail(what + ': the page read the file list ' + lists + ' times, expected ' + count);
}

async function confirmDelete(t) {
  const button = `Array.from(document.querySelectorAll('#view button'))
    .find((b) => b.textContent === 'Delete file from server')`;
  await t.wait(button);
  await t.eval(`(${button}).click(); true`);
  await t.wait("document.getElementById('confirm').open");
  await t.click('#confirm-ok');
}

async function touch(t, type, touchPoints) {
  t.checkCancelled();
  await t.cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
}

/**
 * One finger on `selector`, moved by (dx, dy). `x` and `fromBottom` move the start from
 * the middle. `holdMs` keeps the finger down: it is the length of the gesture, not a wait
 * for the page.
 */
async function swipe(t, selector, dx, dy, { x, fromBottom, holdMs, fingers = 1 } = {}) {
  const box = await t.eval(`(() => {
    window.scrollTo(0, 0);
    const el = document.querySelector(${js(selector)});
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { left: r.left, width: r.width, top: r.top, bottom: r.bottom, height: r.height };
  })()`);
  const startX = x === undefined ? box.left + box.width / 2 - dx / 2 : x;
  const startY = fromBottom === undefined ? box.top + Math.min(100, box.height / 3) : box.bottom - fromBottom;
  const points = (part) => Array.from({ length: fingers }, (_, i) => ({
    x: startX + dx * part, y: startY + dy * part + i * 40, id: i + 1,
  }));
  await touch(t, 'touchStart', points(0));
  for (const part of [0.25, 0.5, 0.75, 1]) await touch(t, 'touchMove', points(part));
  if (holdMs) await new Promise((resolve) => setTimeout(resolve, holdMs));
  await touch(t, 'touchEnd', []);
  await frames(t);
}

async function countSteps(t) {
  await t.eval(`(() => {
    window.__steps = 0;
    if (!window.__counting) window.addEventListener('hashchange', () => { window.__steps += 1; });
    window.__counting = true;
    return true;
  })()`);
}

async function noStep(t, what, selector, dx, dy, options) {
  const before = await t.eval('location.hash');
  await countSteps(t);
  await swipe(t, selector, dx, dy, options);
  const [after, steps] = await t.eval('[location.hash, window.__steps]');
  if (after !== before || steps !== 0) t.fail(what + ' stepped to ' + js(after));
}

async function swipeTo(t, selector, dx, path, count, options) {
  await t.wait("document.querySelector('#photo-prev')");
  await countSteps(t);
  await swipe(t, selector, dx, 0, options);
  await fileIs(t, path, count);
  const steps = await t.eval('window.__steps');
  if (steps !== 1) t.fail('one swipe to ' + path + ' made ' + steps + ' steps');
}

const loadedPhoto = `(() => {
  const img = document.querySelector('.photo-box img.photo');
  return img !== null && img.complete && img.naturalWidth === 640;
})()`;

module.exports = {
  name: 'web-day-browse',
  web: true,
  env: { HARNESS_DAY_EXTRAS: '1' },
  timeoutMs: 150000,

  async run(t) {
    await theme(t, 'light');
    await viewport(t, 390, 844, 2, true);
    const folderId = await t.folderIdByName('Camera');
    const folderHash = '#/f/' + folderId + '?dir=';
    const dayHash = (dir) => folderHash + encodeURIComponent(dir);
    const fileHash = (path, kind) => '#/f/' + folderId + '/file?path=' + encodeURIComponent(path)
      + (kind ? '&type=' + kind : '');

    const mar15 = await dayTitle(t, '2026-03-15');
    const feb10 = await dayTitle(t, '2026-02-10');
    const jan20 = await dayTitle(t, '2026-01-20 Snow walk');
    const jan05 = await dayTitle(t, '2026-01-05');
    const march = await monthLabel(t, '2026-03');
    const february = await monthLabel(t, '2026-02');
    const january = await monthLabel(t, '2026-01');

    // --- The top of a folder: readable days under month headings.
    await open(t, 'Camera');
    await outlineIs(t, [
      'Extras', '2026-03 = ' + march, mar15, '2026-02 = ' + february, feb10,
      '2026-01 = ' + january, jan20, jan05, 'old.png',
    ]);
    await jumpIs(t, [march, february, january]);
    if (await t.eval("document.querySelectorAll('#view .breadcrumb').length") !== 0) {
      t.fail('the folder top has a path line, which links only to itself');
    }
    await rowsTappable(t, 'the folder top');
    await noSidewaysScroll(t, 'the folder top');
    await t.shot('web-day-browse-top');

    // --- The keyboard ring of a row goes around the whole row.
    await t.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft' });
    await t.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft' });
    const ring = await t.eval(`(() => {
      const a = ${linkJs(feb10)};
      a.focus();
      const after = getComputedStyle(a, '::after');
      return {
        visible: a.matches(':focus-visible'),
        link: getComputedStyle(a).outlineStyle,
        row: [after.outlineStyle, after.outlineWidth, after.left, after.right],
      };
    })()`);
    if (js(ring) !== js({ visible: true, link: 'none', row: ['solid', '3px', '-8px', '-8px'] })) {
      t.fail('the focus ring of a row is ' + js(ring));
    }
    await t.shot('web-day-browse-focus');

    // --- The month jump scrolls to the heading and is ready for the next choice.
    await viewport(t, 390, 420, 2, true);
    const headingTop = (month) => `document.querySelector('#view h3.month[data-month="${month}"]')
      .getBoundingClientRect().top`;
    await t.eval('window.scrollTo(0, 0); true');
    if (!(await t.eval(`${headingTop('2026-03')} > 100`))) t.fail('the March heading starts at the top');
    for (const [index, month] of [[1, '2026-03'], [3, '2026-01'], [1, '2026-03']]) {
      await jump(t, index);
      // The last month can be too near the end of the page to reach the top.
      await t.wait(`window.scrollY > 0 && ${headingTop(month)} >= -2 && (Math.abs(${headingTop(month)}) <= 2
        || window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2)`);
      const value = await t.eval("document.querySelector('#view select#month-jump').value");
      if (value !== '') t.fail('after a jump the month control says ' + js(value));
    }
    await viewport(t, 390, 844, 2, true);

    // --- The headings and the jump follow the sort order.
    await setSort(t, 'oldest');
    await outlineIs(t, [
      'Extras', '2026-01 = ' + january, jan05, jan20, '2026-02 = ' + february, feb10,
      '2026-03 = ' + march, mar15, 'old.png',
    ]);
    await jumpIs(t, [january, february, march]);
    await setSort(t, 'newest');
    await rows(t, ['Extras', mar15, feb10, jan20, jan05, 'old.png']);

    // --- A click at the right end of a day row opens the day.
    await viewport(t, 390, 420, 2, true);
    await t.eval(`(() => {
      const row = (${linkJs(feb10)}).closest('.row');
      row.scrollIntoView({ block: 'center' });
      const r = row.getBoundingClientRect();
      document.elementFromPoint(r.right - 3, r.top + r.height / 2).click();
      return true;
    })()`);
    await hashIs(t, dayHash('2026-02-10'));

    // --- A day shows its photos and the videos of its Video folder. Not Live, not Video.
    await dayPageIs(t, feb10);
    await rows(t, ['VID_0001.MOV', 'IMG_0003.JPG', 'BURST_10.JPG', 'BURST_2.JPG']);
    const dayRows = await t.eval(`Array.from(document.querySelectorAll('#view .row')).map((row) => [
      row.querySelector('a').getAttribute('href'),
      Array.from(row.querySelectorAll('.meta')).filter((m) => /^[\\d.]+ (B|KiB|MiB)$/.test(m.textContent)).length,
      Array.from(row.querySelectorAll('.badge')).map((b) => b.textContent).join(),
    ])`);
    const wantedRows = [
      ['Video/VID_0001.MOV', ''], ['IMG_0003.JPG', ''], ['BURST_10.JPG', ''], ['BURST_2.JPG', 'Not on computer'],
    ].map(([name, badge]) => [fileHash('2026-02-10/' + name, 'day'), 1, badge]);
    if (js(dayRows) !== js(wantedRows)) t.fail('[link, size, badge] of the day rows is ' + js(dayRows));
    await rowsTappable(t, 'a day page');

    // --- The folder top returns to the row of the day, once.
    await open(t, 'Camera');
    await hashIs(t, folderHash);
    await inViewport(t, feb10);
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await go(t, folderHash);
    await rows(t, ['Extras', mar15, feb10, jan20, jan05, 'old.png']);
    await frames(t);
    if (await t.eval('window.scrollY') !== 0) t.fail('a second visit of the folder top scrolls to the day again');
    await viewport(t, 390, 844, 2, true);

    // --- A clip with no photo stays in its day. A clip of a photo does not show.
    await go(t, dayHash('2026-01-05'));
    await dayPageIs(t, jan05);
    await rows(t, ['IMG_0002.JPG', 'IMG_0001.JPG', 'IMG_0099.MOV']);
    await setSort(t, 'oldest');
    await rows(t, ['IMG_0099.MOV', 'IMG_0001.JPG', 'IMG_0002.JPG']);
    await setSort(t, 'name');
    await rows(t, ['IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0099.MOV']);

    // --- In name order the steps go from the first day to the next, not by file name.
    await open(t, 'IMG_0099.MOV');
    await fileIs(t, '2026-01-05/Live/IMG_0099.MOV', '3 of 3');
    await step(t, 'photo-next');
    await fileIs(t, '2026-01-20 Snow walk/IMG_0300.JPG', '1 of 2');
    await open(t, 'Back');
    await dayPageIs(t, jan20);
    await setSort(t, 'newest');
    await rows(t, ['IMG_0301.JPG', 'IMG_0300.JPG']);

    // --- Another subfolder of a day comes first, above Sort. Other files have a plain link.
    await go(t, dayHash('2026-03-15'));
    await dayPageIs(t, mar15);
    await rows(t, ['Edits', 'notes.txt', 'IMG_0004.JPG', 'IMG_0005.JPG', 'VID_0002.MP4']);
    const mixed = await t.eval(`(() => {
      const all = Array.from(document.querySelectorAll('#view .row'));
      const sort = document.querySelector('#view select#sort').closest('label').getBoundingClientRect();
      return {
        links: all.slice(0, 3).map((row) => row.querySelector('a').getAttribute('href')),
        order: all[0].getBoundingClientRect().bottom <= sort.top && sort.bottom <= all[1].getBoundingClientRect().top,
      };
    })()`);
    const wantedMixed = {
      links: [dayHash('2026-03-15/Edits'), fileHash('2026-03-15/notes.txt'),
        fileHash('2026-03-15/IMG_0004.JPG', 'day')],
      order: true,
    };
    if (js(mixed) !== js(wantedMixed)) t.fail('the mixed day page is ' + js(mixed));
    await t.shot('web-day-browse-day');

    // --- The first file from a day shows before the whole file list arrives. The list
    // here has pages of 2. The folder list first: it drops the list of the steps above.
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await go(t, dayHash('2026-03-15'));
    await dayPageIs(t, mar15);
    await t.eval(`(() => {
      window.__lists = 0;
      window.__gate = new Promise((resolve) => { window.__release = () => { resolve(); return true; }; });
      return true;
    })()`);
    await patchFetch(t, `(url, opts, real) => {
      if (!url.includes('/files?')) return undefined;
      window.__lists += 1;
      return window.__gate.then(() => real(url.replace('limit=1000', 'limit=2'), opts));
    }`);
    await open(t, 'IMG_0004.JPG');
    await fileIs(t, '2026-03-15/IMG_0004.JPG');
    await t.wait(`${loadedPhoto} && window.__lists === 1`);
    if (await t.eval("document.querySelectorAll('#photo-prev, #photo-next').length") !== 0) {
      t.fail('the step buttons show before the file list arrived');
    }
    await t.eval('window.__release()');
    await fileIs(t, '2026-03-15/IMG_0004.JPG', '1 of 3');
    await navEnds(t, true, false);
    await listsIs(t, 10, '19 files in pages of 2');
    await backIs(t, dayHash('2026-03-15'));

    // --- The version line says that the time is the backup time.
    const file = await t.fileResponse(folderId, '2026-03-15/IMG_0004.JPG');
    if (file.status !== 200) t.fail('GET IMG_0004.JPG answered ' + file.status);
    const current = file.body.file.current;
    const backedUp = await t.eval(`new Date(${current.created_at}).toLocaleString()`);
    const wantedLine = new RegExp('^Version 1 — backed up '
      + backedUp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' — [\\d.]+ (B|KiB|MiB) — ');
    const line = await t.eval(`Array.from(document.querySelectorAll('#view p.meta'))
      .map((p) => p.textContent).find((x) => x.startsWith('Version ')) || ''`);
    if (!wantedLine.test(line) || !line.endsWith(current.device_name || DEVICE_NAME)) {
      t.fail('the version line is ' + js(line));
    }
    await noSidewaysScroll(t, 'a file page of a day');
    await t.shot('web-day-browse-file');

    // --- Next crosses into the older day, from a video too. The count is for each day.
    await step(t, 'photo-next');
    await fileIs(t, '2026-03-15/IMG_0005.JPG', '2 of 3');
    await step(t, 'photo-next');
    await fileIs(t, '2026-03-15/VID_0002.MP4', '3 of 3');
    await navEnds(t, false, false);
    await step(t, 'photo-next');
    await fileIs(t, '2026-02-10/Video/VID_0001.MOV', '1 of 4');
    await hashIs(t, fileHash('2026-02-10/Video/VID_0001.MOV', 'day'));
    await backIs(t, dayHash('2026-02-10'));
    await step(t, 'photo-prev');
    await fileIs(t, '2026-03-15/VID_0002.MP4', '3 of 3');

    // --- The day page keeps the file list. The folder top drops it.
    await open(t, 'Back');
    await dayPageIs(t, mar15);
    await open(t, 'IMG_0005.JPG');
    await fileIs(t, '2026-03-15/IMG_0005.JPG', '2 of 3');
    await listsIs(t, 10, 'a second file from a day page');
    await open(t, 'Back');
    await open(t, 'Camera');
    await open(t, mar15);
    await open(t, 'IMG_0005.JPG');
    await fileIs(t, '2026-03-15/IMG_0005.JPG', '2 of 3');
    await listsIs(t, 20, 'a file after the folder top');
    await restoreFetch(t);

    // --- A backup adds a file after the list was read: the page reads it once more. The
    // first answer here leaves IMG_0005.JPG out.
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await t.eval('window.__lists = 0; window.__hide = true; true');
    await patchFetch(t, `(url, opts, real) => {
      if (!url.includes('/files?')) return undefined;
      window.__lists += 1;
      if (!window.__hide) return undefined;
      return real(url, opts).then((res) => res.json()).then((data) => new Response(JSON.stringify({
        ...data, files: data.files.filter((f) => f.path !== '2026-03-15/IMG_0005.JPG'),
      }), { status: 200 }));
    }`);
    await go(t, fileHash('2026-03-15/IMG_0004.JPG', 'day'));
    await fileIs(t, '2026-03-15/IMG_0004.JPG', '1 of 2');
    await t.eval('window.__hide = false; true');
    await open(t, 'Back');
    await dayPageIs(t, mar15);
    await open(t, 'IMG_0005.JPG');
    await fileIs(t, '2026-03-15/IMG_0005.JPG', '2 of 3');
    await listsIs(t, 2, 'a file that the kept list does not have');

    // A clip of a photo is in no day list: one more read, then the day line and no steps.
    await go(t, fileHash('2026-03-15/Live/IMG_0004.JPG.MOV', 'day'));
    await dayLineShows(t, '2026-03-15/Live/IMG_0004.JPG.MOV');
    await listsIs(t, 3, 'a file that no list has');
    // A list that was just read is not read again.
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await go(t, fileHash('2026-03-15/Live/IMG_0004.JPG.MOV', 'day'));
    await dayLineShows(t, '2026-03-15/Live/IMG_0004.JPG.MOV');
    await listsIs(t, 4, 'a file that no list has, with no kept list');

    // A file with no steps, and a failed list, keep the day line.
    await go(t, fileHash('2026-03-15/notes.txt', 'day'));
    await dayLineShows(t, '2026-03-15/notes.txt');
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await patchFetch(t, `(url) => (url.includes('/files?')
      ? Promise.resolve(new Response('{}', { status: 500 })) : undefined)`);
    await go(t, fileHash('2026-03-15/IMG_0004.JPG', 'day'));
    await dayLineShows(t, '2026-03-15/IMG_0004.JPG');
    await restoreFetch(t);

    // --- The steps cross every day and end at the oldest. old.png and Extras are not days.
    await go(t, fileHash('2026-02-10/BURST_2.JPG', 'day'));
    await fileIs(t, '2026-02-10/BURST_2.JPG', '4 of 4');
    for (const [path, count] of [
      ['2026-01-20 Snow walk/IMG_0301.JPG', '1 of 2'], ['2026-01-20 Snow walk/IMG_0300.JPG', '2 of 2'],
      ['2026-01-05/IMG_0002.JPG', '1 of 3'], ['2026-01-05/IMG_0001.JPG', '2 of 3'],
      ['2026-01-05/Live/IMG_0099.MOV', '3 of 3'],
    ]) {
      await step(t, 'photo-next');
      await fileIs(t, path, count);
    }
    await navEnds(t, false, true);

    // --- Swipe. Only a short, flat, one-finger move away from the screen edges steps.
    await t.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    await go(t, fileHash('2026-03-15/IMG_0005.JPG', 'day'));
    await fileIs(t, '2026-03-15/IMG_0005.JPG', '2 of 3');
    await t.wait(loadedPhoto);
    const photo = '.photo-box';
    const touchAction = await t.eval("getComputedStyle(document.querySelector('.photo-box')).touchAction");
    if (touchAction !== 'pan-y pinch-zoom') t.fail('touch-action of the photo box is ' + js(touchAction));
    await noStep(t, 'a vertical move', photo, 0, -150);
    await noStep(t, 'a slanted move', photo, -80, -60);
    await noStep(t, 'a move of 20 px', photo, -20, 0);
    await noStep(t, 'a move of 50 px', photo, -50, 0);
    await noStep(t, 'a move from the left screen edge', photo, 120, 0, { x: 18 });
    await noStep(t, 'a move from the right screen edge', photo, -120, 0, { x: 372 });
    await noStep(t, 'a slow move', photo, -120, 0, { holdMs: 900 });
    await noStep(t, 'a two finger move', photo, -120, 0, { fingers: 2 });
    await t.eval("Object.defineProperty(window.visualViewport, 'scale', { configurable: true, get: () => 2 }); true");
    await noStep(t, 'a move on a zoomed page', photo, -120, 0);
    await t.eval('delete window.visualViewport.scale; true');
    await swipeTo(t, photo, -120, '2026-03-15/VID_0002.MP4', '3 of 3');

    // The lowest 80 px of a video are its controls.
    const video = '.video-box';
    await t.wait("document.querySelector('.video-box video.video').videoWidth === 320");
    const videoAction = await t.eval("getComputedStyle(document.querySelector('.video-box')).touchAction");
    if (videoAction !== 'pan-y pinch-zoom') t.fail('touch-action of the video box is ' + js(videoAction));
    await noStep(t, 'a move on the video controls', video, 120, 0, { fromBottom: 40 });
    await swipeTo(t, video, 120, '2026-03-15/IMG_0005.JPG', '2 of 3');
    await swipeTo(t, photo, -120, '2026-03-15/VID_0002.MP4', '3 of 3');
    await t.wait("document.querySelector('.video-box video.video').videoWidth === 320");
    await swipeTo(t, video, -120, '2026-02-10/Video/VID_0001.MOV', '1 of 4');

    // A video that failed has no controls, so its whole box takes a swipe.
    await t.wait("document.querySelector('.video-box video.video').videoWidth === 320");
    await t.eval("document.querySelector('.video-box video.video').dispatchEvent(new Event('error')); true");
    await t.wait("document.querySelector('.video-box.failed .video-error') && !document.querySelector('.video-box video')");
    await swipeTo(t, video, 120, '2026-03-15/VID_0002.MP4', '3 of 3', { fromBottom: 10 });

    // At the first file of all, a swipe to the right does nothing.
    await go(t, fileHash('2026-03-15/IMG_0004.JPG', 'day'));
    await fileIs(t, '2026-03-15/IMG_0004.JPG', '1 of 3');
    await t.wait(loadedPhoto);
    await noStep(t, 'a swipe before the first file', photo, 120, 0);
    await t.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });

    // --- A delete returns to the day, also from its Video folder.
    await go(t, dayHash('2026-02-10'));
    await open(t, 'VID_0001.MOV');
    await fileIs(t, '2026-02-10/Video/VID_0001.MOV', '1 of 4');
    await confirmDelete(t);
    await hashIs(t, dayHash('2026-02-10'));
    await t.wait(NOTICE);
    await rows(t, ['IMG_0003.JPG', 'BURST_10.JPG', 'BURST_2.JPG']);
    let gone = await t.fileResponse(folderId, '2026-02-10/Video/VID_0001.MOV');
    if (gone.status !== 404) t.fail('the deleted video answers ' + gone.status);

    // The clip of a deleted photo has no photo now, so the day shows it.
    await open(t, 'IMG_0003.JPG');
    await fileIs(t, '2026-02-10/IMG_0003.JPG', '1 of 3');
    await confirmDelete(t);
    await hashIs(t, dayHash('2026-02-10'));
    await rows(t, ['IMG_0003.MOV', 'BURST_10.JPG', 'BURST_2.JPG']);
    gone = await t.fileResponse(folderId, '2026-02-10/IMG_0003.JPG');
    if (gone.status !== 404) t.fail('the deleted photo answers ' + gone.status);
    t.checkCancelled();
    const left = await fetch(t.apiBaseUrl + '/backup/api/folders/' + folderId + '/files?limit=1000',
      { headers: { authorization: 'Bearer ' + TOKEN } });
    const paths = (await left.json()).files.map((f) => f.path);
    if (!paths.includes('2026-02-10/Live/IMG_0003.MOV')) t.fail('the delete also removed the clip');

    // --- Back from a file scrolls the day to its row.
    await viewport(t, 390, 420, 2, true);
    await t.eval('window.scrollTo(0, 0); true');
    await open(t, 'BURST_2.JPG');
    await fileIs(t, '2026-02-10/BURST_2.JPG');
    await open(t, 'Back');
    await hashIs(t, dayHash('2026-02-10'));
    await inViewport(t, 'BURST_2.JPG');
    await viewport(t, 390, 844, 2, true);

    // --- A link from Search keeps the steps and the Back of the folder of the file.
    await go(t, '#/search?f=' + folderId + '&q=BURST_10');
    await rows(t, ['2026-02-10/BURST_10.JPG']);
    await rowsTappable(t, 'the search results');
    await open(t, '2026-02-10/BURST_10.JPG');
    await fileIs(t, '2026-02-10/BURST_10.JPG', 'Photo 1 of 2');
    await backIs(t, dayHash('2026-02-10'));

    // --- The day type in an address outside a day folder is ignored.
    for (const [path, dir] of [['old.png', ''], ['Extras/notes.txt', 'Extras']]) {
      await go(t, fileHash(path, 'day'));
      await t.wait(`(document.querySelector('#view h2') || {}).textContent === ${js(path)}`);
      await backIs(t, dayHash(dir));
      if (await t.eval("document.querySelectorAll('#view p.day').length") !== 0) t.fail(path + ' shows a day');
    }

    // --- The other lists have tappable rows. Rows with buttons do not.
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await rowsTappable(t, 'the folder list');
    await go(t, '#/f/' + folderId + '/type?kind=photos');
    await t.wait("document.querySelector('#view p.count')");
    await rowsTappable(t, 'the Photos list');
    await go(t, fileHash('old.png'));
    await noTapRows(t, 'the versions');
    await go(t, '#/devices');
    await noTapRows(t, 'the devices');

    // --- A folder with one month has no jump. A folder that is not a day keeps its
    // name, its time order and the full path of its files.
    const tripId = await t.folderIdByName('Trip');
    await go(t, '#/f/' + tripId + '?dir=');
    const may = await monthLabel(t, '2026-05');
    await outlineIs(t, ['Scans', '2026-05 = ' + may, await dayTitle(t, '2026-05-01')]);
    if (await t.eval("document.querySelectorAll('#month-jump').length") !== 0) {
      t.fail('a folder with one month has a month jump');
    }
    await open(t, 'Scans');
    await rows(t, ['b.jpg', 'a.jpg']);
    await open(t, 'b.jpg');
    await t.wait(`(document.querySelector('#view h2') || {}).textContent === 'Scans/b.jpg'
      && (document.querySelector('.photo-nav .meta') || {}).textContent === 'Photo 1 of 2'`);

    // --- A sign-out forgets the last day.
    await viewport(t, 390, 420, 2, true);
    await go(t, dayHash('2026-01-05'));
    await dayPageIs(t, jan05);
    await patchFetch(t, "() => Promise.resolve(new Response('{}', { status: 401 }))");
    await go(t, '#/devices');
    await t.wait("document.querySelector('#view').textContent.startsWith('You are signed out.')");
    await restoreFetch(t);
    await go(t, folderHash);
    await rows(t, ['Extras', mar15, feb10, jan20, jan05, 'old.png']);
    await frames(t);
    if (await t.eval('window.scrollY') !== 0) t.fail('after a sign-out the folder top still scrolls to the day');
    await viewport(t, 390, 844, 2, true);

    // --- Screenshots for design review: dark phone, then light desktop.
    await theme(t, 'dark');
    await t.shot('web-day-browse-top-dark');
    await go(t, dayHash('2026-03-15'));
    await dayPageIs(t, mar15);
    await t.shot('web-day-browse-day-dark');
    await go(t, fileHash('2026-03-15/IMG_0004.JPG', 'day'));
    await fileIs(t, '2026-03-15/IMG_0004.JPG', '1 of 3');
    await t.wait(loadedPhoto);
    await t.shot('web-day-browse-file-dark');
    await viewport(t, 1280, 900, 1, false);
    await theme(t, 'light');
    await noSidewaysScroll(t, 'the desktop file page');
    await t.shot('web-day-browse-file-desktop');
    await go(t, folderHash);
    await rows(t, ['Extras', mar15, feb10, jan20, jan05, 'old.png']);
    await noSidewaysScroll(t, 'the desktop folder top');
    await t.shot('web-day-browse-top-desktop');

    // --- A step onto a file that another device deleted: a way back, and a new list.
    await viewport(t, 390, 844, 2, true);
    const snow = '2026-01-20 Snow walk';
    await go(t, fileHash(snow + '/IMG_0301.JPG', 'day'));
    await fileIs(t, snow + '/IMG_0301.JPG', '1 of 2');
    t.checkCancelled();
    const removed = await fetch(t.apiBaseUrl + '/backup/api/folders/' + folderId + '/file?path='
      + encodeURIComponent(snow + '/IMG_0300.JPG'), { method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN } });
    if (!removed.ok) t.fail('the delete from the other device answered ' + removed.status);
    await step(t, 'photo-next');
    await t.wait("(document.querySelector('#view p.error') || {}).textContent === 'The request failed (HTTP 404).'");
    await backIs(t, dayHash(snow));
    await open(t, 'Back');
    await dayPageIs(t, jan20);
    await rows(t, ['IMG_0301.JPG']);
    // The newer day is Feb 10, so Previous is on and Next goes past the deleted file.
    await open(t, 'IMG_0301.JPG');
    await fileIs(t, snow + '/IMG_0301.JPG', '1 of 1');
    await step(t, 'photo-next');
    await fileIs(t, '2026-01-05/IMG_0002.JPG', '1 of 3');

    // The Back of a missing file with no type goes to its folder.
    await go(t, fileHash('Extras/gone.txt'));
    await backIs(t, dayHash('Extras'));
  },
};
