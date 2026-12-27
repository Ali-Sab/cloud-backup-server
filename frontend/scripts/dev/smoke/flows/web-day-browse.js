'use strict';

// Browsing by day on the web page: month headings and a month jump on the top of a
// backup folder, rows that are tappable across their width, a day page that shows
// photos and videos together, Previous, Next and swipe across days. This flow drives
// the shipping page files against the fake server (web-run.js, folder `Camera` with
// HARNESS_DAY_EXTRAS), on a phone viewport.

const { TOKEN, DEVICE_NAME } = require('../../consts');
const {
  js, weekday, dayLong, dayShort, dayTitle, monthLong, monthShort, dateTime,
  H1, STATE_TITLE, TOAST, DIALOG_OPEN, ROW_NAMES, ENTRIES,
  linkJs, dayLinkJs, buttonJs, click, open, openDay, up, setSort,
  CRUMB,
} = require('../web-page');

/** The whole path line: [text, tag, aria-current] of each step. */
const PATH = `Array.from(document.querySelectorAll('#view .crumbs .crumb-full > :not(.sep)'))
  .map((e) => [e.textContent, e.tagName, e.getAttribute('aria-current')])`;
const pathOf = (...links) => links.map((text, i) => (i === links.length - 1 ? [text, 'SPAN', 'page'] : [text, 'A', null]));
const rowOfDayJs = (dir) => `document.querySelector('#view .drow[data-day=${js(dir)}]')`;

async function go(t, hash) {
  await t.eval(`window.scrollTo({ top: 0, behavior: 'instant' }); location.hash = ${js(hash)}; true`);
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

async function rows(t, names, expression = ROW_NAMES) {
  try {
    await t.wait(`JSON.stringify(${expression}) === ${js(js(names))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('rows are ' + js(await t.eval(expression)) + ', expected ' + js(names));
  }
}

/** The rows of the top of a folder: a day row by its folder name. */
const entries = (t, names) => rows(t, names, ENTRIES);

/** A month heading in the outline: the month of its block, then its words. */
const monthHead = (month) => month + ' = ' + monthLong(month);

/** Headings and rows in page order. */
async function outlineIs(t, wanted) {
  const code = `Array.from(document.querySelectorAll('#view h3.mtitle, #view .drow')).map((e) => (
    e.matches('h3.mtitle') ? e.parentElement.id.replace(/^m-/, '') + ' = ' + e.textContent
      : e.getAttribute('data-day') || e.querySelector('a.rowlink').textContent))`;
  try {
    await t.wait(`JSON.stringify(${code}) === ${js(js(wanted))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('the folder top is ' + js(await t.eval(code)) + ', expected ' + js(wanted));
  }
}

/**
 * The top of the page, and it stays there. A smooth month jump that still runs can
 * take the page back after one instant scroll, so scroll again until ten frames agree.
 */
async function toTop(t) {
  await t.waitFor(() => t.eval(`new Promise((done) => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    let left = 10;
    const tick = () => {
      if (window.scrollY !== 0) done(false);
      else if (--left) requestAnimationFrame(tick);
      else done(true);
    };
    requestAnimationFrame(tick);
  })`), 'the page to stay at the top');
}

/** The month jump: a chip for each month in the order of the list, the first one current. */
async function jumpIs(t, months) {
  await t.wait("document.querySelector('#view .mchip')");
  // A sort keeps the page scroll, so go to the top before the strip and the rows are measured.
  await toTop(t);
  const state = await t.eval(`(() => {
    const chips = Array.from(document.querySelectorAll('#view .mchip'));
    const bottom = chips[0].closest('.monthstrip').getBoundingClientRect().bottom;
    const first = document.querySelector('#view h3.mtitle');
    const row = document.querySelector('#view .drow');
    return {
      chips: chips.map((c) => [c.tagName, c.getAttribute('data-month'), c.textContent, c.getAttribute('aria-current')]),
      aboveList: bottom <= first.getBoundingClientRect().top && bottom <= row.getBoundingClientRect().top,
    };
  })()`);
  const wanted = {
    chips: months.map((month, i) => ['BUTTON', month, monthShort(month), i === 0 ? 'true' : null]),
    aboveList: true,
  };
  if (js(state) !== js(wanted)) t.fail('the month jump is ' + js(state) + ', expected ' + js(wanted));
}

/**
 * A click on a month chip from the top of the page. The heading lands under the sticky
 * strip and takes the focus. The last month can be too near the end of the page.
 */
async function jumpTo(t, month) {
  await toTop(t);
  await click(t, `document.querySelector('#view .mchip[data-month="${month}"]')`);
  const state = `(() => {
    const head = document.querySelector('#m-${month} h3');
    const chip = document.querySelector('#view .mchip[data-month="${month}"]');
    const strip = chip.closest('.monthstrip').getBoundingClientRect().bottom;
    return {
      scrolled: window.scrollY > 0,
      top: Math.round(head.getBoundingClientRect().top),
      strip: Math.round(strip),
      atEnd: window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2,
      focused: document.activeElement === head,
      current: chip.getAttribute('aria-current'),
    };
  })()`;
  try {
    await t.wait(`(() => {
      const s = ${state};
      return s.scrolled && s.top >= s.strip - 1 && (s.top <= s.strip + 40 || s.atEnd)
        && s.focused && s.current === 'true';
    })()`);
  } catch (err) {
    t.checkCancelled();
    t.fail('after a jump to ' + month + ': ' + js(await t.eval(state)));
  }
}

/** A point near each edge of every `.drow` is on its own link. */
async function rowsTappable(t, what) {
  await t.wait("document.querySelector('#view .drow')");
  await tapsHit(t, what, '#view .drow', 'a.rowlink');
}

async function tapsHit(t, what, rowSelector, linkSelector) {
  // A toast of an earlier delete can lie over the last row.
  await t.eval("(document.querySelector('#toast .tdismiss') || { click() {} }).click(); true");
  const bad = await t.eval(`(() => {
    const out = [];
    const all = Array.from(document.querySelectorAll(${js(rowSelector)}));
    if (all.length === 0) out.push('no rows');
    for (const row of all) {
      const a = row.querySelector(${js(linkSelector)});
      const name = a ? a.textContent : row.textContent;
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = row.getBoundingClientRect();
      for (const [x, y] of [[r.right - 3, r.top + r.height / 2], [r.left + 6, r.bottom - 6],
        [r.right - 6, r.top + 6]]) {
        const hit = document.elementFromPoint(x, y);
        if (a === null || hit === null || !a.contains(hit)) out.push(name + ': a tap at ' + [x, y] + ' misses the link');
      }
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
    return out;
  })()`);
  if (bad.length !== 0) t.fail(what + ': ' + js(bad.slice(0, 4)));
}

/** A row with buttons is not a link as a whole: its left middle is on no link or button. */
async function noTapRows(t, what, rowSelector) {
  await t.wait(`document.querySelector(${js('#view ' + rowSelector + ' button')})`);
  const bad = await t.eval(`Array.from(document.querySelectorAll(${js('#view ' + rowSelector)})).filter((row) => {
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = row.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + 3, r.top + r.height / 2);
    return hit === null || hit.closest('a, button') !== null;
  }).length`);
  if (bad !== 0) t.fail(what + ': ' + bad + ' rows with buttons are tappable as a whole');
}

async function inViewport(t, expression) {
  await t.wait(`(() => {
    const a = ${expression};
    if (!a || window.scrollY <= 0) return false;
    const r = a.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  })()`);
}

/** The page of a day folder: the path, a back link to the folder, then one heading with the day. */
async function dayPageIs(t, title) {
  await t.wait(`${H1} === ${js(title)}`);
  const state = await t.eval(`({
    headings: Array.from(document.querySelectorAll('#view h1')).map((h) => h.textContent),
    path: ${PATH},
    back: Array.from(document.querySelectorAll('#view .crumbs a')).filter((a) => a.getClientRects().length > 0)
      .map((a) => [a.textContent, a.getBoundingClientRect().height >= 44]),
    types: document.querySelectorAll('#view .kinds').length,
    panels: document.querySelectorAll('#view .manage').length,
    folderButtons: Array.from(document.querySelectorAll('#view button'))
      .filter((b) => b.textContent === 'Rename' || b.textContent === 'Delete from server\\u2026').length,
  })`);
  const wanted = {
    headings: [title], path: pathOf('Folders', 'Camera', title), back: [['Camera', true]],
    types: 0, panels: 0, folderButtons: 0,
  };
  if (js(state) !== js(wanted)) t.fail('the day page is ' + js(state) + ', expected ' + js(wanted));
}

/** [h1, the line under it, the step row] of a file page. `day` is null when that line has no day. */
const fileState = (day) => `(() => {
  const h1 = document.querySelector('#view h1');
  const sub = document.querySelector('#view .pagehead .sub');
  const count = document.querySelector('.pnav .pcount');
  const strong = count && count.querySelector('strong');
  return [h1 && h1.textContent,
    Boolean(sub) && sub.textContent.startsWith(${js(day)} + ' \\u00b7 ') && sub.getClientRects().length > 0,
    count && count.getClientRects().length > 0
      ? { strong: strong && [strong.textContent, getComputedStyle(strong).display], count: count.lastChild.textContent }
      : null];
})()`;

const RAW_FILE_STATE = `[location.hash, (document.querySelector('#view h1') || {}).textContent,
  (document.querySelector('#view .pagehead .sub') || {}).textContent,
  (document.querySelector('.pnav .pcount') || {}).textContent]`;

/**
 * A file page in a day folder: the file name, the day, the step count and the way back.
 * In day browsing the day is also over the count in the step row.
 */
async function fileIs(t, path, count) {
  const parts = path.split('/');
  const day = dayLong(parts[0]);
  const byDay = await t.eval("location.hash.endsWith('&type=day')");
  // A step changes the address after the click, so take the mode from the wanted count.
  const dayMode = count === undefined ? byDay : /^\d+ of \d+$/.test(count);
  const head = [parts[parts.length - 1], true];
  const wanted = count === undefined ? head
    : [...head, { strong: dayMode ? [dayTitle(parts[0]), 'block'] : null, count }];
  const code = count === undefined ? `${fileState(day)}.slice(0, 2)` : fileState(day);
  try {
    await t.wait(`JSON.stringify(${code}) === ${js(js(wanted))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('expected ' + js([path, wanted]) + ', the page has ' + js(await t.eval(RAW_FILE_STATE)));
  }
}

/** A file page in day browsing with no step row: the line under the name still has the day. */
async function dayLineShows(t, path) {
  const parts = path.split('/');
  const wanted = [parts[parts.length - 1], true, null];
  const code = fileState(dayLong(parts[0]));
  try {
    await t.wait(`JSON.stringify(${code}) === ${js(js(wanted))}`);
  } catch (err) {
    t.checkCancelled();
    t.fail('expected ' + js(wanted) + ' with no step row, the page has ' + js(await t.eval(RAW_FILE_STATE)));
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

/** The back link of a file page names where it goes. */
async function backIs(t, hash, text) {
  await t.wait(`!!(${CRUMB})`);
  const state = await t.eval(`(() => {
    const a = ${CRUMB};
    return { text: a.textContent, href: a.getAttribute('href'), tall: a.getBoundingClientRect().height >= 44 };
  })()`);
  const wanted = { text, href: hash, tall: true };
  if (js(state) !== js(wanted)) t.fail('the back link is ' + js(state) + ', expected ' + js(wanted));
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
  const button = buttonJs('Delete file\u2026');
  await t.wait(button);
  await t.eval(`(${button}).click(); true`);
  await t.wait(DIALOG_OPEN);
  await t.click('#dlgOk');
}

const toastJs = (name) => `${TOAST} === ${js('Moved ' + name + ' to the bin.')}`;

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
    window.scrollTo({ top: 0, behavior: 'instant' });
    const el = document.querySelector(${js(selector)});
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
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

    const mar15 = '2026-03-15';
    const feb10 = '2026-02-10';
    const jan20 = '2026-01-20 Snow walk';
    const jan05 = '2026-01-05';
    const topNewest = ['Extras', mar15, feb10, jan20, jan05, 'old.png'];

    // --- The top of a folder: readable days under month headings.
    await open(t, 'Camera');
    await outlineIs(t, [
      'Extras', monthHead('2026-03'), mar15, monthHead('2026-02'), feb10,
      monthHead('2026-01'), jan20, jan05, 'old.png',
    ]);
    await jumpIs(t, ['2026-03', '2026-02', '2026-01']);
    const topPath = await t.eval(PATH);
    if (js(topPath) !== js(pathOf('Folders', 'Camera'))) t.fail('the path line of the folder top is ' + js(topPath));
    await rowsTappable(t, 'the folder top');
    await noSidewaysScroll(t, 'the folder top');
    await t.shot('web-day-browse-top');

    // --- The keyboard ring of a row goes around the whole row.
    await t.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft' });
    await t.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft' });
    const ring = await t.eval(`(() => {
      const a = ${dayLinkJs(feb10)};
      a.focus();
      const after = getComputedStyle(a, '::after');
      return {
        visible: a.matches(':focus-visible'),
        link: getComputedStyle(a).outlineStyle,
        row: [after.outlineStyle, after.outlineWidth, after.outlineOffset, after.left, after.right],
      };
    })()`);
    if (js(ring) !== js({ visible: true, link: 'none', row: ['solid', '3px', '-3px', '0px', '0px'] })) {
      t.fail('the focus ring of a row is ' + js(ring));
    }
    await t.shot('web-day-browse-focus');

    // --- The month jump scrolls to the heading under the strip and marks its chip.
    await viewport(t, 390, 420, 2, true);
    await t.eval("window.scrollTo({ top: 0, behavior: 'instant' }); true");
    if (!(await t.eval("document.querySelector('#m-2026-03 h3').getBoundingClientRect().top > 100"))) {
      t.fail('the March heading starts at the top');
    }
    for (const month of ['2026-03', '2026-01', '2026-03']) await jumpTo(t, month);
    await viewport(t, 390, 844, 2, true);

    // --- The headings and the jump follow the sort order.
    await setSort(t, 'oldest');
    await outlineIs(t, [
      'Extras', monthHead('2026-01'), jan05, jan20, monthHead('2026-02'), feb10,
      monthHead('2026-03'), mar15, 'old.png',
    ]);
    await jumpIs(t, ['2026-01', '2026-02', '2026-03']);
    await setSort(t, 'newest');
    await entries(t, topNewest);

    // --- A click at the right end of a day row opens the day.
    await viewport(t, 390, 420, 2, true);
    await t.eval(`(() => {
      const row = ${rowOfDayJs(feb10)};
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = row.getBoundingClientRect();
      document.elementFromPoint(r.right - 3, r.top + r.height / 2).click();
      return true;
    })()`);
    await hashIs(t, dayHash('2026-02-10'));

    // --- A day shows its photos and the videos of its Video folder. Not Live, not Video.
    await dayPageIs(t, dayTitle(feb10));
    await rows(t, ['VID_0001.MOV', 'IMG_0003.JPG', 'BURST_10.JPG', 'BURST_2.JPG']);
    const dayRows = await t.eval(`Array.from(document.querySelectorAll('#view .drow')).map((row) => [
      row.querySelector('a.rowlink').getAttribute('href'),
      Array.from(row.querySelectorAll('.dmeta')).filter((m) => /^[\\d.]+ (B|KiB|MiB)$/.test(m.textContent)).length,
      Array.from(row.querySelectorAll('.chip.warn')).map((b) => b.textContent).join(),
    ])`);
    const wantedRows = [
      ['Video/VID_0001.MOV', ''], ['IMG_0003.JPG', ''], ['BURST_10.JPG', ''], ['BURST_2.JPG', 'Not on computer'],
    ].map(([name, badge]) => [fileHash('2026-02-10/' + name, 'day'), 1, badge]);
    if (js(dayRows) !== js(wantedRows)) t.fail('[link, size, badge] of the day rows is ' + js(dayRows));
    await rowsTappable(t, 'a day page');

    // --- The folder top returns to the row of the day, once.
    await open(t, 'Camera');
    await hashIs(t, folderHash);
    await inViewport(t, dayLinkJs(feb10));
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await go(t, folderHash);
    await entries(t, topNewest);
    await frames(t);
    if (await t.eval('window.scrollY') !== 0) t.fail('a second visit of the folder top scrolls to the day again');
    await viewport(t, 390, 844, 2, true);

    // --- A clip with no photo stays in its day. A clip of a photo does not show.
    await go(t, dayHash('2026-01-05'));
    await dayPageIs(t, dayTitle(jan05));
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
    await up(t);
    await dayPageIs(t, dayTitle(jan20));
    await setSort(t, 'newest');
    await rows(t, ['IMG_0301.JPG', 'IMG_0300.JPG']);

    // --- Another subfolder of a day comes first, above Sort. Other files have a plain link.
    await go(t, dayHash('2026-03-15'));
    await dayPageIs(t, dayTitle(mar15));
    await rows(t, ['Edits', 'notes.txt', 'IMG_0004.JPG', 'IMG_0005.JPG', 'VID_0002.MP4']);
    const mixed = await t.eval(`(() => {
      const all = Array.from(document.querySelectorAll('#view .drow'));
      const sort = Array.from(document.querySelectorAll('#view select[data-sort]'))
        .find((s) => s.getClientRects().length > 0).closest('label').getBoundingClientRect();
      return {
        links: all.slice(0, 3).map((row) => row.querySelector('a.rowlink').getAttribute('href')),
        order: sort.bottom <= all[0].getBoundingClientRect().top,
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
    await dayPageIs(t, dayTitle(mar15));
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
    await backIs(t, dayHash('2026-03-15'), dayTitle('2026-03-15'));

    // --- The version line says that the time is the backup time.
    const file = await t.fileResponse(folderId, '2026-03-15/IMG_0004.JPG');
    if (file.status !== 200) t.fail('GET IMG_0004.JPG answered ' + file.status);
    const current = file.body.file.current;
    const version = await t.eval(`({
      sub: document.querySelector('#view .pagehead .sub').textContent,
      facts: Object.fromEntries(Array.from(document.querySelectorAll('#view .kv dt'))
        .map((dt) => [dt.textContent, dt.nextElementSibling.textContent])),
    })`);
    if (!version.sub.endsWith(' \u00b7 Version 1')) t.fail('the line under the name is ' + js(version.sub));
    if (version.facts['Backed up'] !== dateTime(current.created_at)
      || version.facts.Device !== (current.device_name || DEVICE_NAME)) {
      t.fail('the details are ' + js(version.facts) + ', expected the backup time ' + dateTime(current.created_at));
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
    await backIs(t, dayHash('2026-02-10'), dayTitle('2026-02-10'));
    await step(t, 'photo-prev');
    await fileIs(t, '2026-03-15/VID_0002.MP4', '3 of 3');

    // --- The day page keeps the file list. The folder top drops it.
    await up(t);
    await dayPageIs(t, dayTitle(mar15));
    await open(t, 'IMG_0005.JPG');
    await fileIs(t, '2026-03-15/IMG_0005.JPG', '2 of 3');
    await listsIs(t, 10, 'a second file from a day page');
    await up(t);
    await open(t, 'Camera');
    await openDay(t, mar15);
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
    await up(t);
    await dayPageIs(t, dayTitle(mar15));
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
    await t.wait(toastJs('VID_0001.MOV'));
    await rows(t, ['IMG_0003.JPG', 'BURST_10.JPG', 'BURST_2.JPG']);
    let gone = await t.fileResponse(folderId, '2026-02-10/Video/VID_0001.MOV');
    if (gone.status !== 404) t.fail('the deleted video answers ' + gone.status);

    // The clip of a deleted photo has no photo now, so the day shows it.
    await open(t, 'IMG_0003.JPG');
    await fileIs(t, '2026-02-10/IMG_0003.JPG', '1 of 3');
    await confirmDelete(t);
    await hashIs(t, dayHash('2026-02-10'));
    await t.wait(toastJs('IMG_0003.JPG'));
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
    await t.eval("window.scrollTo({ top: 0, behavior: 'instant' }); true");
    await open(t, 'BURST_2.JPG');
    await fileIs(t, '2026-02-10/BURST_2.JPG');
    await up(t);
    await hashIs(t, dayHash('2026-02-10'));
    await inViewport(t, linkJs('BURST_2.JPG'));
    await viewport(t, 390, 844, 2, true);

    // --- A link from Search keeps the steps and the Back of the folder of the file.
    await go(t, '#/search?f=' + folderId + '&q=BURST_10');
    await rows(t, ['BURST_10.JPG']);
    const found = await t.eval("(document.querySelector('#view .drow .dsub') || {}).textContent");
    if (found !== dayShort('2026-02-10')) t.fail('the search result shows the day ' + js(found));
    await rowsTappable(t, 'the search results');
    await open(t, 'BURST_10.JPG');
    await fileIs(t, '2026-02-10/BURST_10.JPG', 'Photo 1 of 2');
    await backIs(t, dayHash('2026-02-10'), dayTitle('2026-02-10'));

    // --- The day type in an address outside a day folder is ignored.
    for (const [path, dir, parent] of [['old.png', '', 'Camera'], ['Extras/notes.txt', 'Extras', 'Extras']]) {
      await go(t, fileHash(path, 'day'));
      const name = path.slice(path.lastIndexOf('/') + 1);
      await t.wait(`${H1} === ${js(name)} && document.querySelector('#view .kv')`);
      await backIs(t, dayHash(dir), parent);
      const sub = await t.eval("document.querySelector('#view .pagehead .sub').textContent");
      const days = [0, 1, 2, 3, 4, 5, 6].map((i) => weekday('2026-02-0' + (i + 1)));
      if (days.some((day) => sub.includes(day))) t.fail(path + ' shows a day: ' + js(sub));
    }

    // --- The other lists have tappable rows. Rows with buttons do not.
    await go(t, '#/');
    await t.wait(linkJs('Papers'));
    await tapsHit(t, 'the folder list', '#view .ledger tbody tr', 'a.fname');
    await go(t, '#/f/' + folderId + '/type?kind=photos');
    await t.wait("document.querySelector('#view .countline')");
    await rowsTappable(t, 'the Photos list');
    await go(t, fileHash('old.png'));
    await noTapRows(t, 'the versions', '.vrow');
    await go(t, '#/devices');
    await noTapRows(t, 'the devices', '.devrow');

    // --- A folder with one month has no jump. A folder that is not a day keeps its
    // name, its time order and the full path of its files.
    const tripId = await t.folderIdByName('Trip');
    await go(t, '#/f/' + tripId + '?dir=');
    await outlineIs(t, ['Scans', monthHead('2026-05'), '2026-05-01']);
    const chips = await t.eval("Array.from(document.querySelectorAll('#view .mchip')).map((c) => c.textContent)");
    if (js(chips) !== js([monthShort('2026-05')])) t.fail('a folder with one month has the chips ' + js(chips));
    await open(t, 'Scans');
    await rows(t, ['b.jpg', 'a.jpg']);
    await open(t, 'b.jpg');
    await t.wait(`${H1} === 'b.jpg'
      && (document.querySelector('.pnav .pcount') || {}).textContent === 'Photo 1 of 2'`);
    const scanPath = await t.eval(PATH);
    if (js(scanPath) !== js(pathOf('Folders', 'Trip', 'Scans', 'b.jpg'))) t.fail('the path line of b.jpg is ' + js(scanPath));

    // --- A sign-out forgets the last day.
    await viewport(t, 390, 420, 2, true);
    await go(t, dayHash('2026-01-05'));
    await dayPageIs(t, dayTitle(jan05));
    await patchFetch(t, "() => Promise.resolve(new Response('{}', { status: 401 }))");
    await go(t, '#/devices');
    await t.wait("document.querySelector('#view').textContent.startsWith('You are signed out.')");
    await restoreFetch(t);
    await go(t, folderHash);
    await entries(t, topNewest);
    await frames(t);
    if (await t.eval('window.scrollY') !== 0) t.fail('after a sign-out the folder top still scrolls to the day');
    await viewport(t, 390, 844, 2, true);

    // --- Screenshots for design review: dark phone, then light desktop.
    await theme(t, 'dark');
    await t.shot('web-day-browse-top-dark');
    await go(t, dayHash('2026-03-15'));
    await dayPageIs(t, dayTitle(mar15));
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
    await entries(t, topNewest);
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
    await t.wait(`${STATE_TITLE} === 'This file is no longer in the backup'`);
    const backTo = await t.eval(`(${linkJs('Back to Camera')}).getAttribute('href')`);
    if (backTo !== folderHash) t.fail('Back to Camera goes to ' + js(backTo));
    await open(t, 'Back to Camera');
    await hashIs(t, folderHash);
    await t.wait(`!!(${dayLinkJs(snow)})`);
    await go(t, dayHash(snow));
    await dayPageIs(t, dayTitle(jan20));
    await rows(t, ['IMG_0301.JPG']);
    // The newer day is Feb 10, so Previous is on and Next goes past the deleted file.
    await open(t, 'IMG_0301.JPG');
    await fileIs(t, snow + '/IMG_0301.JPG', '1 of 1');
    await step(t, 'photo-next');
    await fileIs(t, '2026-01-05/IMG_0002.JPG', '1 of 3');

    // The Back of a missing file with no type goes to its folder.
    await go(t, fileHash('Extras/gone.txt'));
    await t.wait(`${STATE_TITLE} === 'This file is no longer in the backup'`);
    const goneTo = await t.eval(`(${linkJs('Back to Camera')}).getAttribute('href')`);
    if (goneTo !== folderHash) t.fail('Back to Camera of a missing file goes to ' + js(goneTo));

    // --- A day page that is opened straight from the missing file reads the list again.
    // The folder top drops the list by itself, so this goes past it.
    await go(t, dayHash('2026-01-05'));
    await dayPageIs(t, dayTitle(jan05));
    await open(t, 'IMG_0001.JPG');
    await fileIs(t, '2026-01-05/IMG_0001.JPG', '2 of 3');
    t.checkCancelled();
    const clip = await fetch(t.apiBaseUrl + '/backup/api/folders/' + folderId + '/file?path='
      + encodeURIComponent('2026-01-05/Live/IMG_0099.MOV'), { method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN } });
    if (!clip.ok) t.fail('the delete of the clip from the other device answered ' + clip.status);
    await step(t, 'photo-next');
    await t.wait(`${STATE_TITLE} === 'This file is no longer in the backup'`);
    await go(t, dayHash('2026-01-05'));
    await dayPageIs(t, dayTitle(jan05));
    await open(t, 'IMG_0002.JPG');
    await fileIs(t, '2026-01-05/IMG_0002.JPG', '1 of 2');
  },
};
