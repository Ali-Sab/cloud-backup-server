'use strict';

// The web page sorts folder lists, and lists the photos, Live Photos and videos
// of one backup folder. This flow drives the shipping page files against the
// fake server (web-run.js, folders `Camera` and `Papers`), mostly on a phone
// viewport.

const { TOKEN } = require('../../consts');

const SORT_OPTIONS = [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['name', 'Name (A to Z)']];
const TYPES = ['By day', 'Photos', 'Live Photos', 'Videos'];
const FOLDER_ACTIONS = ['Rename', 'Delete from server'];

const DAY_NEWEST = ['IMG_0004.JPG', 'IMG_0005.JPG', 'VID_0002.MP4'];
const DAY_OLDEST = ['VID_0002.MP4', 'IMG_0005.JPG', 'IMG_0004.JPG'];
const LIVE_PHOTOS = ['IMG_0004.JPG', 'IMG_0003.JPG', 'IMG_0001.JPG'];
const PHOTOS_NEWEST = [
  'IMG_0004.JPG', 'IMG_0005.JPG', 'IMG_0003.JPG', 'BURST_10.JPG', 'BURST_2.JPG',
  'IMG_0002.JPG', 'IMG_0001.JPG', 'old.png',
];
const PHOTOS_NAME = [
  'BURST_2.JPG', 'BURST_10.JPG', 'IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0003.JPG',
  'IMG_0004.JPG', 'IMG_0005.JPG', 'old.png',
];
const VIDEOS = ['VID_0002.MP4', 'VID_0001.MOV'];

const js = (value) => JSON.stringify(value);

const BUTTON = "document.querySelector('.photo-box.live button.live-button')";
const PLAYER = "document.querySelector('.video-box video.video')";
const ROW_NAMES = "Array.from(document.querySelectorAll('#view .row a')).map((a) => a.textContent)";

function linkJs(name) {
  return `Array.from(document.querySelectorAll('#view a')).find((a) => a.textContent === ${js(name)})`;
}

async function link(t, name) {
  await t.eval(`(() => {
    const a = ${linkJs(name)};
    if (!a) throw new Error('no link: ' + ${js(name)});
    a.click();
    return true;
  })()`);
}

async function open(t, name) {
  await t.wait(linkJs(name));
  await link(t, name);
}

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

/** `rule` is page code: (url, opts, real) gives a promise of a response, or undefined to pass. */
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

/** Counts the reads of the `files` route in `window.__lists`, and makes its pages `size` long. */
async function countLists(t, size) {
  await t.eval('window.__lists = 0; true');
  await patchFetch(t, `(url, opts, real) => {
    if (!url.includes('/files?')) return undefined;
    window.__lists += 1;
    return real(url.replace('limit=1000', 'limit=${size}'), opts);
  }`);
}

async function listsIs(t, count, what) {
  const lists = await t.eval('window.__lists');
  if (lists !== count) t.fail(what + ': the page read the file list ' + lists + ' times, expected ' + count);
}

/** The page can have no script context for a moment during a reload. */
async function waitReloaded(t) {
  const deadline = Date.now() + 10000;
  for (;;) {
    t.checkCancelled();
    try {
      await t.wait('window.__beforeReload === undefined');
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100)); // poll interval
    }
  }
}

async function reload(t) {
  await t.eval('window.scrollTo(0, 0); window.__beforeReload = true; true');
  await t.cdp.send('Page.reload');
  await waitReloaded(t);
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

async function sortIs(t, value) {
  const chosen = await t.eval("(document.querySelector('select#sort') || {}).value");
  if (chosen !== value) t.fail('the sort control says ' + js(chosen) + ', expected ' + js(value));
}

/** The four type buttons are there, and only `current` is marked. */
async function typeIs(t, current) {
  await t.wait("document.querySelector('.types a.button')");
  const state = await t.eval(`Array.from(document.querySelectorAll('.types a.button'))
    .map((a) => [a.textContent, a.getAttribute('aria-current')])`);
  const wanted = TYPES.map((name) => [name, name === current ? 'page' : null]);
  if (js(state) !== js(wanted)) t.fail('type buttons are ' + js(state) + ', expected ' + js(wanted));
}

/**
 * The top of a folder page: folder name, type buttons, and no path line (it would only
 * link to the page itself). Gives the place of the buttons.
 */
async function topIs(t, name) {
  await t.wait("document.querySelector('#view .types')");
  const top = await t.eval(`(() => {
    const heading = document.querySelector('#view h2');
    const types = document.querySelector('#view .types');
    return {
      headings: Array.from(document.querySelectorAll('#view h2')).map((h) => h.textContent),
      paths: document.querySelectorAll('#view .breadcrumb').length,
      adjacent: heading !== null && heading.nextElementSibling === types,
      y: Math.round(types.getBoundingClientRect().top + window.scrollY),
    };
  })()`);
  if (js(top.headings) !== js([name])) t.fail('the headings are ' + js(top.headings) + ', expected ' + js([name]));
  if (top.paths !== 0) t.fail('the folder page of ' + name + ' has a path line');
  if (!top.adjacent) t.fail('the type buttons are not directly under the folder name');
  return top.y;
}

/** Sort comes before the rows, and the folder buttons in `expected` come after them. */
async function actionsBelowList(t, what, expected) {
  const state = await t.eval(`(() => {
    const box = (e) => e.getBoundingClientRect();
    const sort = document.querySelector('#view select#sort').closest('label');
    const rows = Array.from(document.querySelectorAll('#view .row'));
    const buttons = Array.from(document.querySelectorAll('#view button'))
      .filter((b) => b.textContent === 'Rename' || b.textContent === 'Delete from server');
    const above = document.querySelector('#view .types') || document.querySelector('#view h2');
    return {
      buttons: buttons.map((b) => b.textContent),
      sortBelowTop: box(sort).top >= box(above).bottom,
      rowsBelowSort: box(rows[0]).top >= box(sort).bottom,
      buttonsBelowRows: buttons.every((b) => box(b).top >= box(rows[rows.length - 1]).bottom),
    };
  })()`);
  const wanted = {
    buttons: expected, sortBelowTop: true, rowsBelowSort: true, buttonsBelowRows: true,
  };
  if (js(state) !== js(wanted)) t.fail(what + ' has the wrong page order: ' + js(state));
}

/** The number of buttons on each line of the type buttons. */
async function typeLines(t) {
  return t.eval(`(() => {
    const lines = new Map();
    for (const a of document.querySelectorAll('.types a.button')) {
      const y = Math.round(a.getBoundingClientRect().top);
      lines.set(y, (lines.get(y) || 0) + 1);
    }
    return Array.from(lines.values());
  })()`);
}

async function countIs(t, text) {
  await t.wait(`(document.querySelector('#view p.count') || {}).textContent === ${js(text)}`);
}

async function headingIs(t, text) {
  await t.wait(`(document.querySelector('#view h2') || {}).textContent === ${js(text)}`);
}

/**
 * The heading of a file page. A file in a day folder shows its name, then its day: in
 * the step row when the page browses by day, else on a line of its own.
 */
async function fileIs(t, path) {
  const parts = path.split('/');
  const dated = /^(\d{4})-(\d{2})-(\d{2})$/.exec(parts[0]);
  if (!dated) {
    await headingIs(t, path);
    return;
  }
  const day = await dayLabel(t, Number(dated[1]), Number(dated[2]), Number(dated[3]));
  await t.wait(`(() => {
    const line = document.querySelector('#view h2 + p.day');
    if (!line || line.textContent !== ${js(day)}) return false;
    if (document.querySelector('#view h2').textContent !== ${js(parts[parts.length - 1])}) return false;
    const step = document.querySelector('.photo-nav .step-day span');
    return location.hash.endsWith('&type=day')
      ? line.getClientRects().length === 0 && step !== null && step.textContent === ${js(day)}
      : line.getClientRects().length > 0;
  })()`);
}

async function hashIs(t, hash) {
  await t.wait(`location.hash === ${js(hash)}`);
}

/** The step row loads after the page, so wait for the count and then check the buttons. */
async function navIs(t, text, prevDisabled, nextDisabled) {
  await t.wait(`(document.querySelector('.photo-nav .meta') || {}).textContent === ${js(text)}`);
  const state = await t.eval(`[
    document.querySelector('#photo-prev').disabled,
    document.querySelector('#photo-next').disabled,
  ]`);
  if (state[0] !== prevDisabled || state[1] !== nextDisabled) {
    t.fail(text + ': [prev, next] disabled is ' + js(state) + ', expected ' + js([prevDisabled, nextDisabled]));
  }
}

async function step(t, id) {
  await t.wait(`document.querySelector('#${id}') && !document.querySelector('#${id}').disabled`);
  await t.click('#' + id);
}

/** The name, the `.meta` texts and the link target of each list row. */
async function rowDetails(t) {
  return t.eval(`Array.from(document.querySelectorAll('#view .row')).map((row) => ({
    links: row.querySelectorAll('a').length,
    name: row.querySelector('a').textContent,
    href: row.querySelector('a').getAttribute('href'),
    meta: Array.from(row.querySelectorAll('.meta')).map((m) => m.textContent),
  }))`);
}

async function dayLabel(t, year, month, day) {
  return t.eval(`new Date(${year}, ${month - 1}, ${day})
    .toLocaleDateString(undefined, {weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'})`);
}

/** Presses a delete button on the file page and confirms. */
async function confirmDelete(t, label) {
  await t.wait(`Array.from(document.querySelectorAll('#view button')).some((b) => b.textContent === ${js(label)})`);
  await t.eval(`(() => {
    Array.from(document.querySelectorAll('#view button')).find((b) => b.textContent === ${js(label)}).click();
    return true;
  })()`);
  await t.wait("document.getElementById('confirm').open");
  await t.click('#confirm-ok');
}

const noticeJs = "(document.querySelector('#view p.notice') || {}).textContent === 'The file went to the bin.'";

async function shot(t, name) {
  await t.eval(`(async () => {
    const img = document.querySelector('img.photo');
    if (img) await img.decode();
    return true;
  })()`);
  await t.shot(name);
}

module.exports = {
  name: 'web-browse',
  web: true,
  timeoutMs: 120000,

  async run(t) {
    await theme(t, 'light');
    await viewport(t, 390, 844, 2, true);

    // --- The top of a backup folder: type buttons, and the newest day first.
    await open(t, 'Camera');
    const folderId = await t.folderIdByName('Camera');
    const folderHash = '#/f/' + folderId + '?dir=';
    const listHash = (kind) => '#/f/' + folderId + '/type?kind=' + kind;
    const fileHash = (path, kind) => '#/f/' + folderId + '/file?path=' + encodeURIComponent(path)
      + (kind ? '&type=' + kind : '');
    const march = await dayLabel(t, 2026, 3, 15);
    const byDayNewest = ['Extras', march, await dayLabel(t, 2026, 2, 10), await dayLabel(t, 2026, 1, 5), 'old.png'];
    const byDayOldest = ['Extras', ...byDayNewest.slice(1, 4).reverse(), 'old.png'];

    await rows(t, byDayNewest);
    await sortIs(t, 'newest');
    const options = await t.eval(`Array.from(document.querySelectorAll('select#sort option'))
      .map((o) => [o.value, o.textContent])`);
    if (js(options) !== js(SORT_OPTIONS)) t.fail('the sort options are ' + js(options));
    await typeIs(t, 'By day');
    const byDayTop = await topIs(t, 'Camera');
    await actionsBelowList(t, 'the folder page', FOLDER_ACTIONS);
    const lines = await typeLines(t);
    if (js(lines) !== js([2, 2])) t.fail('the type buttons on a phone are in lines of ' + js(lines));
    await noSidewaysScroll(t, 'the folder page');
    await shot(t, 'web-browse-by-day');

    // --- Oldest first. The control keeps the focus.
    await t.eval("document.querySelector('select#sort').focus(); true");
    await setSort(t, 'oldest');
    await rows(t, byDayOldest);
    await actionsBelowList(t, 'the folder page after a change of the order', FOLDER_ACTIONS);
    if (!(await t.eval("document.activeElement !== null && document.activeElement.id === 'sort'"))) {
      t.fail('a change of the sort order lost the focus of the control');
    }

    // --- A day folder sorts its files by time, and has no type buttons.
    await setSort(t, 'newest');
    await rows(t, byDayNewest);
    await open(t, march);
    await rows(t, DAY_NEWEST);
    if (await t.eval("document.querySelectorAll('.types').length") !== 0) {
      t.fail('a day folder shows the type buttons');
    }
    await actionsBelowList(t, 'a day folder', []);
    await setSort(t, 'oldest');
    await rows(t, DAY_OLDEST);

    // --- Previous and Next follow the order of the list, photos and videos together.
    // This is the newest day, so in this order its last file is the last of all.
    await open(t, 'IMG_0005.JPG');
    await fileIs(t, '2026-03-15/IMG_0005.JPG');
    await navIs(t, march + '2 of 3', false, false);
    await step(t, 'photo-next');
    await fileIs(t, '2026-03-15/IMG_0004.JPG');
    await navIs(t, march + '3 of 3', false, true);

    // --- The browser keeps the sort choice.
    await open(t, 'Back');
    await rows(t, DAY_OLDEST);
    await reload(t);
    await rows(t, DAY_OLDEST);
    await sortIs(t, 'oldest');
    await setSort(t, 'newest');
    await rows(t, DAY_NEWEST);

    // --- Live Photos of the whole folder, from a list that has more than one page.
    await open(t, 'Camera');
    await rows(t, byDayNewest);
    await countLists(t, 2);
    await open(t, 'Live Photos');
    await rows(t, LIVE_PHOTOS);
    await countIs(t, '3 Live Photos');
    await hashIs(t, listHash('live'));
    await typeIs(t, 'Live Photos');
    const liveTop = await topIs(t, 'Camera');
    if (js(liveTop) !== js(byDayTop)) {
      t.fail('the top of a type list is ' + js(liveTop) + ', the top of By day is ' + js(byDayTop));
    }
    await listsIs(t, 8, '15 files in pages of 2');
    const liveLabels = [
      await dayLabel(t, 2026, 3, 15), await dayLabel(t, 2026, 2, 10), await dayLabel(t, 2026, 1, 5),
    ];
    const livePaths = ['2026-03-15/IMG_0004.JPG', '2026-02-10/IMG_0003.JPG', '2026-01-05/IMG_0001.JPG'];
    const liveRows = await rowDetails(t);
    liveRows.forEach((row, i) => {
      if (row.links !== 1 || row.href !== fileHash(livePaths[i], 'live')) {
        t.fail('Live row ' + row.name + ' links to ' + js(row.href) + ' (' + row.links + ' links)');
      }
      if (row.meta.length !== 2 || row.meta[0] !== liveLabels[i] || !/^[\d.]+ (B|KiB|MiB)$/.test(row.meta[1])) {
        t.fail('Live row ' + row.name + ' shows ' + js(row.meta) + ', expected ' + js([liveLabels[i], 'size']));
      }
    });
    await noSidewaysScroll(t, 'the Live Photos list');
    await shot(t, 'web-browse-live');

    // --- The server agrees: 15 files, and each listed still has a clip in its Live folder.
    t.checkCancelled();
    const all = await fetch(t.apiBaseUrl + '/backup/api/folders/' + folderId + '/files?limit=1000',
      { headers: { authorization: 'Bearer ' + TOKEN } });
    if (all.status !== 200) t.fail('GET files answered ' + all.status);
    const files = (await all.json()).files;
    const paths = files.map((f) => f.path);
    if (paths.length !== 15) t.fail('the server has ' + paths.length + ' files, expected 15');
    const gone = files.filter((f) => f.missing_since !== null).map((f) => f.path);
    if (js(gone) !== js(['2026-02-10/BURST_2.JPG'])) t.fail('the server says these are missing: ' + js(gone));
    const lower = new Set(paths.map((p) => p.toLowerCase()));
    for (const still of livePaths) {
      const [dir, name] = still.toLowerCase().split('/');
      const clips = [name + '.mov', name.replace(/\.[^.]*$/, '') + '.mov'];
      if (!clips.some((clip) => lower.has(dir + '/live/' + clip))) t.fail(still + ' has no clip on the server');
    }

    // --- Previous and Next stay in the Live list, across day folders.
    await open(t, 'IMG_0003.JPG');
    await fileIs(t, '2026-02-10/IMG_0003.JPG');
    await navIs(t, 'Live Photo 2 of 3', false, false);
    await t.wait(`${BUTTON} && ${BUTTON}.textContent === 'Play motion'`);
    await step(t, 'photo-next');
    await fileIs(t, '2026-01-05/IMG_0001.JPG');
    await navIs(t, 'Live Photo 3 of 3', false, true);
    await hashIs(t, fileHash('2026-01-05/IMG_0001.JPG', 'live'));
    await step(t, 'photo-prev');
    await navIs(t, 'Live Photo 2 of 3', false, false);
    await step(t, 'photo-prev');
    await fileIs(t, '2026-03-15/IMG_0004.JPG');
    await navIs(t, 'Live Photo 1 of 3', true, false);
    await open(t, 'Back');
    await hashIs(t, listHash('live'));
    await rows(t, LIVE_PHOTOS);
    await listsIs(t, 8, 'steps and Back');
    await open(t, 'IMG_0001.JPG');
    await fileIs(t, '2026-01-05/IMG_0001.JPG');
    await t.eval('history.back(); true');
    await hashIs(t, listHash('live'));
    await rows(t, LIVE_PHOTOS);
    await listsIs(t, 8, 'the browser Back');
    await restoreFetch(t);

    // --- All photos, newest first. Only the ones with a clip say so.
    await open(t, 'Photos');
    await rows(t, PHOTOS_NEWEST);
    await countIs(t, '8 Photos');
    await typeIs(t, 'Photos');
    const photoRows = await rowDetails(t);
    const marked = photoRows.filter((row) => row.meta.includes('Live Photo')).map((row) => row.name);
    if (js(marked) !== js(LIVE_PHOTOS)) t.fail('the rows marked Live Photo are ' + js(marked));
    const badges = await t.eval(`Array.from(document.querySelectorAll('#view .row'))
      .flatMap((row) => Array.from(row.querySelectorAll('.badge'))
        .map((b) => [row.querySelector('a').textContent, b.textContent]))`);
    if (js(badges) !== js([['BURST_2.JPG', 'Not on computer']])) t.fail('the badges of the Photos list are ' + js(badges));
    const january = await dayLabel(t, 2026, 1, 5);
    const dated = photoRows.find((row) => row.name === 'IMG_0002.JPG');
    if (dated.meta[0] !== january) {
      t.fail('IMG_0002.JPG shows ' + js(dated.meta) + ', expected the day of its folder ' + js(january));
    }
    const june = await dayLabel(t, 2025, 6, 1);
    const oldRow = photoRows[photoRows.length - 1];
    if (oldRow.meta[0] !== june) t.fail('old.png shows ' + js(oldRow.meta) + ', expected the day ' + js(june));

    // --- Back from a photo scrolls to its row.
    await viewport(t, 390, 420, 2, true);
    await t.eval('window.scrollTo(0, 0); true');
    await open(t, 'old.png');
    await headingIs(t, 'old.png');
    await open(t, 'Back');
    await hashIs(t, listHash('photos'));
    await t.wait(`(() => {
      const a = ${linkJs('old.png')};
      if (!a || !document.querySelector('p.count') || window.scrollY <= 0) return false;
      const r = a.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    })()`);
    await viewport(t, 390, 844, 2, true);

    // --- The sort control works on a type list, and the steps follow it.
    await setSort(t, 'oldest');
    await rows(t, [...PHOTOS_NEWEST].reverse());
    await setSort(t, 'name');
    await rows(t, PHOTOS_NAME);
    await countIs(t, '8 Photos');
    await open(t, 'BURST_2.JPG');
    await navIs(t, 'Photo 1 of 8', true, false);
    await step(t, 'photo-next');
    await fileIs(t, '2026-02-10/BURST_10.JPG');
    await navIs(t, 'Photo 2 of 8', false, false);
    await open(t, 'Back');
    await rows(t, PHOTOS_NAME);
    await setSort(t, 'newest');
    await rows(t, PHOTOS_NEWEST);

    // --- A new order on a type list also applies to the steps of a folder that the page
    // listed before. A file link with no type lists the folder of the file.
    await t.eval(`location.hash = ${js(fileHash('2026-03-15/IMG_0005.JPG'))}; true`);
    await fileIs(t, '2026-03-15/IMG_0005.JPG');
    await navIs(t, 'Photo 2 of 2', false, true);
    await t.eval(`location.hash = ${js(listHash('photos'))}; true`);
    await rows(t, PHOTOS_NEWEST);
    await setSort(t, 'oldest');
    await rows(t, [...PHOTOS_NEWEST].reverse());
    await t.eval(`location.hash = ${js(fileHash('2026-03-15/IMG_0005.JPG'))}; true`);
    await fileIs(t, '2026-03-15/IMG_0005.JPG');
    await navIs(t, 'Photo 1 of 2', true, false);
    await t.eval(`location.hash = ${js(listHash('photos'))}; true`);
    await setSort(t, 'newest');
    await rows(t, PHOTOS_NEWEST);

    // --- Videos: no Live Photo clips, also not the clip that has no still.
    await open(t, 'Videos');
    await rows(t, VIDEOS);
    await countIs(t, '2 Videos');
    await typeIs(t, 'Videos');

    // --- A video from the list has step buttons. A step keeps them on screen.
    await viewport(t, 390, 420, 2, true);
    await open(t, 'VID_0002.MP4');
    await fileIs(t, '2026-03-15/VID_0002.MP4');
    await navIs(t, 'Video 1 of 2', true, false);
    await t.wait(PLAYER);
    await step(t, 'photo-next');
    await fileIs(t, '2026-02-10/Video/VID_0001.MOV');
    await navIs(t, 'Video 2 of 2', false, true);
    await t.wait("document.activeElement !== null && document.activeElement.id === 'photo-prev'");
    await t.wait('window.scrollY > 0');
    await viewport(t, 390, 844, 2, true);

    // --- A reload of a video page reads the list again.
    await step(t, 'photo-prev');
    await fileIs(t, '2026-03-15/VID_0002.MP4');
    await navIs(t, 'Video 1 of 2', true, false);
    await reload(t);
    await fileIs(t, '2026-03-15/VID_0002.MP4');
    await navIs(t, 'Video 1 of 2', true, false);
    await open(t, 'Back');
    await hashIs(t, listHash('videos'));
    await rows(t, VIDEOS);

    // --- A version delete that takes the whole file returns to the list. The server
    // does not get this request.
    await open(t, 'VID_0001.MOV');
    await fileIs(t, '2026-02-10/Video/VID_0001.MOV');
    await patchFetch(t, `(url, opts) => (opts && opts.method === 'DELETE'
      ? Promise.resolve(new Response('{"kind":"file"}', { status: 200 }))
      : undefined)`);
    await confirmDelete(t, 'Delete version');
    await hashIs(t, listHash('videos'));
    await t.wait(noticeJs);
    await rows(t, VIDEOS);
    await restoreFetch(t);

    // --- A deleted file leaves the list that it was opened from.
    await open(t, 'Live Photos');
    await rows(t, LIVE_PHOTOS);
    await open(t, 'IMG_0003.JPG');
    await fileIs(t, '2026-02-10/IMG_0003.JPG');
    await confirmDelete(t, 'Delete file from server');
    await hashIs(t, listHash('live'));
    await t.wait(noticeJs);
    await rows(t, ['IMG_0004.JPG', 'IMG_0001.JPG']);
    await countIs(t, '2 Live Photos');
    const deleted = await t.fileResponse(folderId, '2026-02-10/IMG_0003.JPG');
    if (deleted.status !== 404) t.fail('the deleted photo answers ' + deleted.status);

    // --- A list that fails keeps the buttons, and the failure is not kept.
    await open(t, 'By day');
    await hashIs(t, folderHash);
    await t.wait("document.querySelector('select#sort')");
    await patchFetch(t, `(url) => (url.includes('/files?')
      ? Promise.resolve(new Response('{}', { status: 500 }))
      : undefined)`);
    await open(t, 'Videos');
    await t.wait(`(document.querySelector('#view p.error') || {}).textContent === 'The request failed (HTTP 500).'`);
    await typeIs(t, 'Videos');
    await topIs(t, 'Camera');
    await restoreFetch(t);
    await open(t, 'Photos');
    await rows(t, PHOTOS_NEWEST.filter((name) => name !== 'IMG_0003.JPG'));

    // --- The type lists share one read. A visit to the folder page drops it.
    await countLists(t, 1000);
    await open(t, 'Videos');
    await rows(t, VIDEOS);
    await listsIs(t, 0, 'a second type list');
    await open(t, 'By day');
    await t.wait("document.querySelector('select#sort')");
    await open(t, 'Videos');
    await rows(t, VIDEOS);
    await listsIs(t, 1, 'a type list after the folder page');
    await restoreFetch(t);

    // --- A delete with a lost reply can have changed the server: the next list reads again.
    await countLists(t, 1000);
    await open(t, 'VID_0002.MP4');
    await fileIs(t, '2026-03-15/VID_0002.MP4');
    await patchFetch(t, `(url, opts) => (opts && opts.method === 'DELETE'
      ? Promise.reject(new TypeError('lost'))
      : undefined)`);
    await confirmDelete(t, 'Delete file from server');
    await t.wait("document.querySelector('#view p.error')");
    await countLists(t, 1000);
    await t.eval(`location.hash = ${js(listHash('videos'))}; true`);
    await rows(t, VIDEOS);
    await listsIs(t, 1, 'a type list after a lost delete');
    await restoreFetch(t);

    // --- An unknown kind in the address goes to the folder, or is ignored.
    for (const kind of ['nope', 'toString']) {
      await t.eval(`location.hash = ${js(listHash(kind))}; true`);
      await hashIs(t, folderHash);
      await rows(t, byDayNewest);
    }
    await t.eval(`location.hash = ${js(fileHash('2026-03-15/IMG_0004.JPG', 'toString'))}; true`);
    await fileIs(t, '2026-03-15/IMG_0004.JPG');
    await navIs(t, 'Photo 1 of 2', true, false);
    const back = await t.eval(`(${linkJs('Back')}).getAttribute('href')`);
    if (back !== folderHash + '2026-03-15') t.fail('Back of a page with an unknown kind goes to ' + js(back));

    // --- A folder with no video.
    await t.eval("location.hash = '#/'; true");
    await open(t, 'Papers');
    await rows(t, ['a.txt']);
    await open(t, 'Videos');
    await t.wait(`Array.from(document.querySelectorAll('#view p.meta'))
      .some((p) => p.textContent === 'No videos in this folder.')`);
    await typeIs(t, 'Videos');
    await topIs(t, 'Papers');
    const extra = await t.eval("document.querySelectorAll('#sort, p.count, #view .row').length");
    if (extra !== 0) t.fail('an empty list shows ' + extra + ' list elements');

    // --- Screenshots for design review: dark phone, then light desktop.
    await t.eval(`location.hash = ${js(listHash('live'))}; true`);
    await rows(t, ['IMG_0004.JPG', 'IMG_0001.JPG']);
    await theme(t, 'dark');
    await noSidewaysScroll(t, 'the dark Live Photos list');
    await shot(t, 'web-browse-live-dark');
    await viewport(t, 1280, 900, 1, false);
    await theme(t, 'light');
    await noSidewaysScroll(t, 'the desktop Live Photos list');
    const wide = await typeLines(t);
    if (js(wide) !== js([4])) t.fail('the type buttons on a desktop are in lines of ' + js(wide));
    await shot(t, 'web-browse-live-desktop');
  },
};
