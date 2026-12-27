'use strict';

// The web page shows JPG, PNG and HEIC photos. This flow drives the shipping
// page files in a browser window against the fake server (web-run.js), on a
// phone viewport: open a photo, step through the folder, refuse content that
// only has a photo name, and return to the list at the same row.
// Chromium cannot decode HEIC, so the flow checks the message for it, then
// fakes support to check the path that Safari takes.

const sha256 = require('../../sha256');
const { TOKEN } = require('../../consts');

const DIR = '2026-11';
const PHOTOS = 46; // IMG_0001 to IMG_0006 and IMG_0100 to IMG_0139.

const { js, H1, open, up, setSort, linkJs } = require('../web-page');

const headingJs = (name) => `${H1} === ${js(name)}`;

async function photoIs(t, name, width, dir = DIR) {
  await t.wait(`${headingJs(name)} && (() => {
    const img = document.querySelector('img.photo');
    return img !== null && img.complete && img.naturalWidth === ${width} && img.alt === ${js(dir + '/' + name)};
  })()`);
  // The loading line goes when the photo arrives.
  await t.wait(`!document.querySelector('.photo-box p') && document.querySelector('.photo-box').textContent === ''`);
}

/** A step keeps the buttons under the thumb and keeps the keyboard on the same one. */
async function stepKeptPlace(t, id) {
  await t.wait(`document.activeElement !== null && document.activeElement.id === ${js(id)}`);
  await t.wait(`window.scrollY > 0 && Math.abs(document.querySelector('.stagepanel').getBoundingClientRect().top) <= 1
    && (() => {
      const r = document.activeElement.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    })()`);
}

/** A photo that no step opened leaves the page at the top, with the focus on the heading. */
async function leftAlone(t, what) {
  const state = await t.eval(`[
    window.scrollY,
    document.activeElement === document.querySelector('#view h1'),
    (document.activeElement || {}).id || (document.activeElement || {}).tagName,
  ]`);
  if (state[0] !== 0) t.fail(what + ' scrolled the page to ' + state[0] + ' px');
  if (state[1] !== true) t.fail(what + ' moved the focus from the heading to ' + js(state[2]));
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

async function errorIs(t, name) {
  await t.wait(`${headingJs(name)} && document.querySelector('.photo-error')`);
  const state = await t.eval(`({
    images: document.querySelectorAll('img.photo').length,
    text: document.querySelector('.photo-error').textContent,
  })`);
  if (state.images !== 0) t.fail(name + ' still shows an image element after the error');
  if (state.text !== 'This photo could not be shown. Reload the page to try again, or use Download to get the file.') {
    t.fail(name + ' error text is ' + js(state.text));
  }
}

const previewRequestsJs = (name) => `performance.getEntriesByType('resource').map((e) => e.name)
  .filter((n) => n.includes('/file/preview?') && n.includes(${js(encodeURIComponent(DIR + '/' + name))}))`;

async function previewRequests(t, name) {
  return t.eval(previewRequestsJs(name));
}

async function unsupportedIs(t, name) {
  await t.wait(`${headingJs(name)} && document.querySelector('.photo-unsupported')`);
  const state = await t.eval(`({
    parts: document.querySelectorAll('img.photo, .photo-box picture, .photo-error').length,
    text: document.querySelector('.photo-unsupported').textContent,
  })`);
  if (state.parts !== 0) t.fail(name + ' keeps image or error elements');
  if (state.text !== 'This browser cannot show HEIC photos. Use Download to get the file.') {
    t.fail(name + ' message is ' + js(state.text));
  }
}

/** Chromium cannot decode HEIC. Make it take the HEIC source, as Safari does. A url replaces
 *  the source address, so that a picture that Chromium can decode goes through the same elements. */
async function fakeHeicSupport(t, url) {
  await t.eval(`(() => {
    window.__heicUrl = ${js(url)};
    if (window.__source) return true;
    const proto = HTMLSourceElement.prototype;
    const type = Object.getOwnPropertyDescriptor(proto, 'type');
    const srcset = Object.getOwnPropertyDescriptor(proto, 'srcset');
    window.__source = { type, srcset };
    Object.defineProperty(proto, 'type', { ...type,
      set(v) { type.set.call(this, v === 'image/heic' ? 'image/jpeg' : v); } });
    Object.defineProperty(proto, 'srcset', { ...srcset,
      set(v) { srcset.set.call(this, window.__heicUrl === null ? v : window.__heicUrl); } });
    return true;
  })()`);
}

async function endFakeHeicSupport(t) {
  await t.eval(`(() => {
    Object.defineProperty(HTMLSourceElement.prototype, 'type', window.__source.type);
    Object.defineProperty(HTMLSourceElement.prototype, 'srcset', window.__source.srcset);
    delete window.__source;
    return true;
  })()`);
}

/** The nav loads after the page, so wait for the count and then check the buttons. */
async function navIs(t, n, prevDisabled, nextDisabled) {
  const text = 'Photo ' + n + ' of ' + PHOTOS;
  await t.wait(`(document.querySelector('.pnav .pcount') || {}).textContent === ${js(text)}`);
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

async function shot(t, name) {
  await t.eval(`(async () => {
    const img = document.querySelector('img.photo');
    if (img) await img.decode();
    return true;
  })()`);
  await t.shot(name);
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

async function previewResponse(t, folderId, name) {
  t.checkCancelled();
  return fetch(t.apiBaseUrl + '/backup/api/folders/' + folderId + '/file/preview?path='
    + encodeURIComponent(DIR + '/' + name), { headers: { authorization: 'Bearer ' + TOKEN } });
}

async function noScriptRan(t, name) {
  const state = await t.eval('[typeof window.__pwned, document.title]');
  if (state[0] !== 'undefined' || state[1] !== name + ' \u00b7 Cloud Backup') {
    t.fail('uploaded content ran in the page: ' + js(state));
  }
}

/** The steps below expect the name order. */
const sortByName = (t) => setSort(t, 'name');

async function touch(t, type, touchPoints) {
  t.checkCancelled();
  await t.cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
}

/** One finger on `selector`, moved by `dx` across its middle. */
async function swipe(t, selector, dx) {
  const [x, y] = await t.eval(`(() => {
    const el = document.querySelector(${js(selector)});
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2 - (${dx}) / 2, r.top + Math.min(100, r.height / 3)];
  })()`);
  const points = (part) => [{ x: x + dx * part, y, id: 1 }];
  await touch(t, 'touchStart', points(0));
  for (const part of [0.25, 0.5, 0.75, 1]) await touch(t, 'touchMove', points(part));
  await touch(t, 'touchEnd', []);
}

module.exports = {
  name: 'web-photo',
  web: true,
  timeoutMs: 120000,

  async run(t) {
    await theme(t, 'light');
    await viewport(t, 390, 844, 2, true);

    await open(t, 'Phone photos');
    await sortByName(t);
    await open(t, DIR);
    await t.wait(linkJs('IMG_0001.JPG'));
    await shot(t, 'web-photo-list');
    const folderId = await t.folderIdByName('Phone photos');

    // --- The first photo, checked against the server's bytes.
    await open(t, 'IMG_0001.JPG');
    await photoIs(t, 'IMG_0001.JPG', 1200);
    await navIs(t, 1, true, false);
    await leftAlone(t, 'the first open of a photo');
    await noSidewaysScroll(t, 'the photo page');
    await shot(t, 'web-photo-phone');

    const file = await t.fileResponse(folderId, DIR + '/IMG_0001.JPG');
    if (file.status !== 200) t.fail('GET IMG_0001.JPG answered ' + file.status);
    const current = file.body.file.current;
    const src = await t.eval("document.querySelector('img.photo').getAttribute('src')");
    if (!src.includes('/file/preview?') || !src.endsWith('&version_id=' + current.id)) {
      t.fail('the image does not ask for the listed version ' + current.id + ': ' + src);
    }
    const preview = await previewResponse(t, folderId, 'IMG_0001.JPG');
    if (preview.status !== 200 || preview.headers.get('content-type') !== 'image/jpeg') {
      t.fail('preview answered ' + preview.status + ' ' + preview.headers.get('content-type'));
    }
    if (sha256(Buffer.from(await preview.arrayBuffer())) !== current.sha256) {
      t.fail('preview bytes are not the current version');
    }

    // --- Step forward, back and forward again.
    await step(t, 'photo-next');
    await photoIs(t, 'IMG_0002.JPG', 900); // v1 is 600 wide
    await navIs(t, 2, false, false);
    await stepKeptPlace(t, 'photo-next');
    await step(t, 'photo-next');
    await photoIs(t, 'IMG_0003.PNG', 800);
    await navIs(t, 3, false, false);
    await step(t, 'photo-prev');
    await photoIs(t, 'IMG_0002.JPG', 900);

    // --- A swipe to the left shows the next photo. Then one step back.
    await t.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await swipe(t, '.photo-box', -120);
    await photoIs(t, 'IMG_0003.PNG', 800);
    await navIs(t, 3, false, false);
    await t.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await step(t, 'photo-prev');
    await photoIs(t, 'IMG_0002.JPG', 900);

    await step(t, 'photo-next');
    await photoIs(t, 'IMG_0003.PNG', 800);

    // --- A photo name on other content shows the error and runs nothing.
    await step(t, 'photo-next');
    await errorIs(t, 'IMG_0004.jpg');
    await navIs(t, 4, false, false);
    await shot(t, 'web-photo-error');
    await step(t, 'photo-next');
    await errorIs(t, 'IMG_0005.jpg');
    await noScriptRan(t, 'IMG_0005.jpg');
    for (const name of ['IMG_0004.jpg', 'IMG_0005.jpg']) {
      const res = await previewResponse(t, folderId, name);
      if (res.status !== 415) t.fail('preview of ' + name + ' answered ' + res.status + ', expected 415');
    }

    // --- This browser cannot show HEIC: it says so and does not ask for the file.
    await t.eval('performance.clearResourceTimings(); true');
    await step(t, 'photo-next');
    await unsupportedIs(t, 'IMG_0006.HEIC');
    await navIs(t, 6, false, false);
    await t.wait(`document.activeElement !== null && document.activeElement.id === 'photo-next'`);
    if ((await previewRequests(t, 'IMG_0006.HEIC')).length !== 0) {
      t.fail('the browser asked for a HEIC photo that it cannot show');
    }
    await shot(t, 'web-photo-heic');
    const heic = (await t.fileResponse(folderId, DIR + '/IMG_0006.HEIC')).body.file.current;
    const heicPreview = await previewResponse(t, folderId, 'IMG_0006.HEIC');
    if (heicPreview.status !== 200 || heicPreview.headers.get('content-type') !== 'image/heic') {
      t.fail('preview of IMG_0006.HEIC answered ' + heicPreview.status + ' '
        + heicPreview.headers.get('content-type'));
    }
    if (sha256(Buffer.from(await heicPreview.arrayBuffer())) !== heic.sha256) {
      t.fail('preview bytes of IMG_0006.HEIC are not the current version');
    }
    await step(t, 'photo-next');
    await photoIs(t, 'IMG_0100.JPG', 64);
    await navIs(t, 7, false, false);
    await step(t, 'photo-prev');
    await unsupportedIs(t, 'IMG_0006.HEIC');
    await step(t, 'photo-next');
    await photoIs(t, 'IMG_0100.JPG', 64);

    // --- Steps replace the history entry: one Back returns to the list.
    await t.eval('history.back(); true');
    await t.wait(`document.querySelector('.crumbs')
      && location.hash.startsWith('#/f/') && !location.hash.includes('/file')`);

    // --- Back from a photo far down the list scrolls to its row.
    await t.wait(linkJs('IMG_0130.JPG'));
    await t.eval("window.scrollTo({ top: 0, behavior: 'instant' }); true");
    await open(t, 'IMG_0130.JPG');
    await photoIs(t, 'IMG_0130.JPG', 64);
    await up(t);
    await t.wait(`(() => {
      const a = ${linkJs('IMG_0130.JPG')};
      if (!a || window.scrollY <= 0) return false;
      const r = a.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    })()`);

    // --- The last photo has no next one. The focus that Next had goes to Previous.
    await open(t, 'IMG_0138.JPG');
    await photoIs(t, 'IMG_0138.JPG', 64);
    await step(t, 'photo-next');
    await photoIs(t, 'IMG_0139.JPG', 64);
    await navIs(t, PHOTOS, false, true);
    await t.wait(`document.activeElement !== null && document.activeElement.id === 'photo-prev'`);

    // --- A browser with HEIC support asks for the listed version. These bytes are not
    // a picture, so it shows the usual error.
    await up(t);
    await t.wait(linkJs('IMG_0006.HEIC'));
    await fakeHeicSupport(t, null);
    await t.eval('performance.clearResourceTimings(); true');
    await open(t, 'IMG_0006.HEIC');
    await errorIs(t, 'IMG_0006.HEIC');
    await t.wait(`${previewRequestsJs('IMG_0006.HEIC')}.length > 0`);
    const asked = await previewRequests(t, 'IMG_0006.HEIC');
    if (asked.length !== 1 || !asked[0].endsWith('&version_id=' + heic.id)) {
      t.fail('the HEIC source does not ask once for the listed version ' + heic.id + ': ' + js(asked));
    }

    // --- A HEIC source that decodes shows inside its box, also on a short screen.
    await up(t);
    await fakeHeicSupport(t, '/backup/api/folders/' + folderId + '/file/preview?path='
      + encodeURIComponent(DIR + '/IMG_0002.JPG'));
    await viewport(t, 844, 390, 2, true);
    await open(t, 'IMG_0006.HEIC');
    await t.wait(`${headingJs('IMG_0006.HEIC')} && (() => {
      const img = document.querySelector('.photo-box picture img.photo');
      return img !== null && img.complete && img.naturalWidth === 900;
    })() && !document.querySelector('.photo-box p')`);
    const [img, box] = await t.eval(`['img.photo', '.photo-box'].map((s) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { width: r.width, height: r.height };
    })`);
    if (img.height > box.height + 1 || img.width > box.width + 1) {
      t.fail('the HEIC photo does not fit its box: ' + js([img, box]));
    }
    await viewport(t, 390, 844, 2, true);
    await endFakeHeicSupport(t);

    // --- Leaving the page takes the source out of its picture, so that its download stops.
    await t.eval(`(() => {
      window.__heldSource = document.querySelector('.photo-box picture source');
      if (!window.__heldSource) throw new Error('the HEIC photo has no source element');
      return true;
    })()`);
    await up(t);
    await t.wait(`!document.querySelector('.photo-box') && (${linkJs('notes.txt')})`);
    if (!(await t.eval('window.__heldSource.parentNode === null'))) {
      t.fail('the HEIC source stays in its picture after the page is left');
    }

    // --- A file that is not a photo keeps the plain file page.
    await open(t, 'notes.txt');
    await t.wait(`${headingJs('notes.txt')} && (${linkJs('Download')})`);
    const extra = await t.eval("document.querySelectorAll('img.photo, .pnav, .photo-box').length");
    if (extra !== 0) t.fail('the text file page has photo elements');

    // --- A direct load of a photo page has no list yet and still gets the steps.
    await up(t);
    await open(t, 'IMG_0002.JPG');
    await photoIs(t, 'IMG_0002.JPG', 900);
    // From the top, so that the reload has no scroll position to restore.
    await t.eval("window.scrollTo({ top: 0, behavior: 'instant' }); window.__beforeReload = true; true");
    await t.cdp.send('Page.reload');
    await waitReloaded(t);
    await photoIs(t, 'IMG_0002.JPG', 900);
    await navIs(t, 2, false, false);
    await leftAlone(t, 'a reload of a photo page');

    // --- Screenshots for design review: dark phone, then light desktop.
    await up(t);
    await open(t, 'IMG_0001.JPG');
    await photoIs(t, 'IMG_0001.JPG', 1200);
    await navIs(t, 1, true, false);
    await theme(t, 'dark');
    await shot(t, 'web-photo-phone-dark');
    await viewport(t, 1280, 900, 1, false);
    await theme(t, 'light');
    await noSidewaysScroll(t, 'the desktop photo page');
    await shot(t, 'web-photo-desktop');

    // --- A folder with one photo has nothing to step to.
    await up(t);
    await open(t, 'Phone photos');
    await open(t, '2026-10');
    await open(t, 'IMG_0900.JPG');
    await photoIs(t, 'IMG_0900.JPG', 64, '2026-10');
    const steps = await t.eval("document.querySelectorAll('#photo-prev, #photo-next, .pnav > *').length");
    if (steps !== 0) t.fail('a one-photo folder shows ' + steps + ' step elements');
    await noScriptRan(t, 'IMG_0900.JPG');
  },
};
