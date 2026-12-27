'use strict';

// The web page plays videos, and the motion of a Live Photo when you tap the
// photo or press the button. This flow drives the shipping page files against
// the fake server (web-run.js), mostly on a phone viewport.
// The clip is H.264 that Chromium recorded. This flow does not prove that an
// iPhone (HEVC) clip plays.

const sha256 = require('../../sha256');
const { TOKEN } = require('../../consts');
const {
  js, H1, STATE_TITLE, BANNER, DIALOG_OPEN, linkJs, buttonJs, open, up, setSort,
} = require('../web-page');

const DIR = '2026-12';
const MOTION_ERROR = 'The motion could not be played here.';
const VIDEO_ERROR = 'This video could not be played here. Use Download to get the file.';
const LOST = 'The connection was lost. Reload the page to try again.';
const LOADING = 'Loading…';
const SIGN_IN_CHECK = 'The server cannot check your sign-in right now.';
const NOT_CHANGED_500 = 'The server answered HTTP 500. Nothing was changed.';
const MOTION_PARTS = 'video, .live-button, .live-note, .live';
const HEIC_ONLY = 'This browser cannot show HEIC photos. Use Download to get the file.';
const HEIC_CLIP = 'This browser cannot show HEIC photos. The picture below is from the motion clip. '
  + 'Use Download to get the photo.';
const NO_MOTION = 'This browser cannot play its motion either.';

const BOX = "document.querySelector('.photo-box')";
const LIVE = "document.querySelector('.photo-box.live video.live-video')";
const BUTTON = "document.querySelector('button.live-button')";
const PLAYER = "document.querySelector('.video-box video.video')";
const CLIP_BUTTON = "document.querySelector('.photo-box.clip-only > button.live-button')";

const headingJs = (name) => `${H1} === ${js(name)}`;

/** The page that replaces a media page when the server cannot check the sign-in. */
const SIGN_IN_SHOWN = `${STATE_TITLE} === ${js(SIGN_IN_CHECK)}
  && (document.querySelector('#view .state p') || {}).textContent === 'Try again later.'`;

const stillLoadedJs = (name) => `${headingJs(name)} && (() => {
  const img = document.querySelector('.photo-box img.photo');
  return img !== null && img.complete && img.naturalWidth === 640;
})()`;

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

async function noScriptRan(t, name) {
  const state = await t.eval('[typeof window.__pwned, document.title]');
  if (state[0] !== 'undefined' || state[1] !== name + ' \u00b7 Cloud Backup') {
    t.fail('uploaded content ran in the page: ' + js(state));
  }
}

async function previewResponse(t, folderId, name, headers = {}) {
  t.checkCancelled();
  return fetch(t.apiBaseUrl + '/backup/api/folders/' + folderId + '/file/preview?path='
    + encodeURIComponent(DIR + '/' + name), { headers: { authorization: 'Bearer ' + TOKEN, ...headers } });
}

async function currentVersion(t, folderId, name) {
  const file = await t.fileResponse(folderId, DIR + '/' + name);
  if (file.status !== 200) t.fail('GET ' + name + ' answered ' + file.status);
  return file.body.file.current;
}

/** The server gives the stored bytes of this version as this type. */
async function serves(t, folderId, name, type, version) {
  const res = await previewResponse(t, folderId, name);
  if (res.status !== 200 || res.headers.get('content-type') !== type) {
    t.fail('preview of ' + name + ' answered ' + res.status + ' ' + res.headers.get('content-type'));
  }
  if (sha256(Buffer.from(await res.arrayBuffer())) !== version.sha256) {
    t.fail('preview bytes of ' + name + ' are not the current version');
  }
}

async function touchMode(t, enabled) {
  await t.cdp.send('Emulation.setTouchEmulationEnabled', { enabled, maxTouchPoints: 1 });
}

/** A real finger tap in the middle of the photo. */
async function tapPhoto(t) {
  const [x, y] = await t.eval(`(() => {
    const img = document.querySelector('.photo-box img.photo');
    img.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = img.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  })()`);
  t.checkCancelled();
  await t.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await t.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** Clicks and reads the state in the same task: play() must run in the click handler. */
async function clickNow(t, targetJs) {
  return t.eval(`(() => {
    ${targetJs}.click();
    const video = ${LIVE};
    return { paused: video.paused, time: video.currentTime, label: ${BUTTON}.textContent };
  })()`);
}

async function waitPlaying(t) {
  await t.wait(`${BOX}.classList.contains('playing') && ${LIVE}.currentTime > 0
    && !${LIVE}.paused && ${BUTTON}.textContent === 'Stop'`);
}

async function waitStopped(t) {
  await t.wait(`!${BOX}.classList.contains('playing') && ${LIVE}.paused
    && ${BUTTON}.textContent === 'Play motion'`);
}

const playsIs = async (t, count, what) => {
  const plays = await t.eval('window.__plays');
  if (plays !== count) t.fail(what + ': the motion started ' + plays + ' times, expected ' + count);
};

async function videoPlayer(t, name) {
  await t.wait(`${headingJs(name)} && ${PLAYER} && ${PLAYER}.videoWidth === 320`);
}

async function videoErrorIs(t, name) {
  await t.wait(`${headingJs(name)} && document.querySelector('.video-box.failed p.meta.video-error')`);
  const state = await t.eval(`({
    videos: document.querySelectorAll('video').length,
    text: document.querySelector('.video-error').textContent,
  })`);
  if (state.videos !== 0) t.fail(name + ' keeps a video element after the error');
  if (state.text !== VIDEO_ERROR) t.fail(name + ' error text is ' + js(state.text));
}

const frames = (t) => t.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');

/** The mark (button or note) sits at the top of the picture, in its centre. */
async function aboveThePicture(t, selector, what) {
  // The button sits above the picture and never covers it.
  const [mark, img] = await t.eval(`[${js(selector)}, '.photo-box img.photo'].map((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  })`);
  const offCentre = Math.abs((mark.left + mark.right) - (img.left + img.right)) / 2;
  if (mark.bottom > img.top + 0.5 || offCentre > 2) {
    t.fail(what + ' is not above the picture, centred: ' + js({ mark, img }));
  }
}

async function onThePicture(t, selector, what) {
  const [mark, img] = await t.eval(`[${js(selector)}, '.photo-box img.photo'].map((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  })`);
  const offCentre = Math.abs((mark.left + mark.right) - (img.left + img.right)) / 2;
  if (mark.left < img.left || mark.right > img.right || mark.top < img.top
    || mark.top > img.top + 20 || offCentre > 2) {
    t.fail(what + ' is not at the top centre of the picture: ' + js({ mark, img }));
  }
}

/** The 320x240 clip fills the width, up to 60% of the screen height, with no empty box around it. */
async function videoFits(t, what) {
  const size = await t.eval(`(() => {
    const video = ${PLAYER}.getBoundingClientRect();
    const el = document.querySelector('.video-box');
    const style = getComputedStyle(el);
    const edges = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
      .reduce((sum, key) => sum + parseFloat(style[key]), 0);
    const box = el.getBoundingClientRect().height - edges;
    return { width: video.width, height: video.height, box, limit: window.innerHeight * 0.6 };
  })()`);
  const height = Math.min(size.width * 0.75, size.limit);
  if (Math.abs(size.height - height) > 2 || Math.abs(size.box - size.height) > 2) {
    t.fail(what + ' leaves a gap around the video: ' + js(size));
  }
}

/** A HEIC photo that this browser cannot show, with its motion clip as the picture. */
async function clipPicture(t, name) {
  await t.wait(`${headingJs(name)} && ${CLIP_BUTTON} && ${CLIP_BUTTON}.textContent === 'Play motion'`);
}

/** With no still, the button is between the note and the picture and does not cover it. */
async function buttonAboveClip(t, what) {
  const [note, button, video] = await t.eval(`['.photo-box p.photo-unsupported', 'button.live-button',
    '.photo-box video.live-video'].map((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: r.height };
  })`);
  if (video.height <= 0 || button.height <= 0 || button.bottom > video.top || note.bottom > button.top) {
    t.fail(what + ': the button is not between the note and the clip: ' + js({ note, button, video }));
  }
}

/** Presses a step button from the top of the page, so that only the new page can scroll it. */
async function step(t, id) {
  await t.wait(`document.getElementById(${js(id)})`);
  await t.eval(`window.scrollTo({ top: 0, behavior: 'instant' }); document.getElementById(${js(id)}).click(); true`);
}

/** The page scrolls at once, in the task that adds the button, so no poll is necessary. */
async function stepRowAtTop(t, what) {
  const [scrolled, top] = await t.eval(
    "[window.scrollY, document.querySelector('.stagepanel').getBoundingClientRect().top]",
  );
  if (!(scrolled > 0) || Math.abs(top) > 1) {
    t.fail(what + ': the step buttons are not at the top: ' + js({ scrolled, top }));
  }
}

/** The clip cannot be the picture: two notes, no motion parts, and Download stays. */
async function noClipPicture(t, name, why) {
  await t.wait(`${headingJs(name)} && document.querySelector('.photo-box p.clip-note')`);
  const state = await t.eval(`({
    note: document.querySelector('.clip-note').textContent,
    heic: document.querySelector('.photo-unsupported').textContent,
    parts: document.querySelectorAll('video, .live-button, .live, .clip-only, .live-note').length,
    download: (${linkJs('Download')}).getAttribute('href'),
  })`);
  if (state.note !== why) t.fail(name + ': the clip note is ' + js(state.note) + ', expected ' + js(why));
  if (state.heic !== HEIC_ONLY) t.fail(name + ': the HEIC note is ' + js(state.heic));
  if (state.parts !== 0) t.fail(name + ' keeps motion elements with no clip to show');
  if (!state.download.includes('/file/content?path=' + encodeURIComponent(DIR + '/' + name))) {
    t.fail(name + ': Download is not usable: ' + state.download);
  }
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

/**
 * Watches the next listing of the Live folder. `window.__listed` is true when the page
 * has read it. With `hold`, the request waits for `window.__release()`.
 */
async function watchLiveListing(t, hold) {
  await t.eval('window.__listed = false; window.__release = null; true');
  await patchFetch(t, `(url, opts, real) => {
    if (!url.endsWith('/tree?dir=' + ${js(encodeURIComponent(DIR + '/Live'))}) || window.__release) return undefined;
    const gate = new Promise((resolve) => { window.__release = () => { resolve(); return true; }; });
    ${hold ? '' : 'window.__release();'}
    return gate.then(() => real(url, opts)).then((res) => {
      const read = res.json.bind(res);
      res.json = () => read().then((value) => { window.__listed = true; return value; });
      return res;
    });
  }`);
}

/** The page has the listing and has had the chance to act on it. */
async function listingHandled(t) {
  await t.wait('window.__listed');
  await frames(t);
}

/** Presses Delete and confirms. The server does not get the request: it answers `status`. */
async function deleteAnswers(t, status, body) {
  await patchFetch(t, `(url, opts) => (opts && opts.method === 'DELETE'
    ? Promise.resolve(new Response(${js(JSON.stringify(body))}, { status: ${status} }))
    : undefined)`);
  const button = buttonJs('Delete file\u2026');
  await t.wait(button);
  await t.eval(`(${button}).click(); true`);
  await t.wait(DIALOG_OPEN);
  await t.click('#dlgOk');
}

/** Chromium cannot lose the connection on demand, so this fakes MediaError code 2. */
async function loseConnection(t, videoJs) {
  await t.eval(`(() => {
    const video = ${videoJs};
    Object.defineProperty(video, 'error', { configurable: true, get: () => ({ code: 2 }) });
    video.dispatchEvent(new Event('error'));
    return true;
  })()`);
}

const listJs = () => `!document.querySelector('.photo-box, .video-box') && (${linkJs('IMG_0201.JPG')})`;

/** The steps below expect the name order. */
const sortByName = (t) => setSort(t, 'name');

module.exports = {
  name: 'web-video',
  web: true,
  timeoutMs: 120000,

  async run(t) {
    await theme(t, 'light');
    await viewport(t, 390, 844, 2, true);

    await open(t, 'Phone photos');
    await sortByName(t);
    await open(t, DIR);
    const folderId = await t.folderIdByName('Phone photos');

    // --- A photo with a clip gets the button. The clip is the listed version.
    await open(t, 'IMG_0201.JPG');
    await t.wait(`${stillLoadedJs('IMG_0201.JPG')} && ${BUTTON} && ${BUTTON}.textContent === 'Play motion'`);
    const clipName = 'Live/IMG_0201.JPG.MOV';
    const clip = await currentVersion(t, folderId, clipName);
    const clipSrc = await t.eval(`${LIVE}.getAttribute('src')`);
    if (!clipSrc.includes('/file/preview?path=' + encodeURIComponent(DIR + '/' + clipName))
      || !clipSrc.endsWith('&version_id=' + clip.id)) {
      t.fail('the motion does not ask for the listed clip version ' + clip.id + ': ' + clipSrc);
    }
    await serves(t, folderId, clipName, 'video/quicktime', clip);
    const part = await previewResponse(t, folderId, clipName, { range: 'bytes=0-1' });
    if (part.status !== 206) t.fail('a range of the clip answered ' + part.status + ', expected 206');

    const idle = await t.eval(`(() => {
      const video = ${LIVE};
      const img = document.querySelector('.photo-box img.photo');
      img.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = img.getBoundingClientRect();
      return {
        muted: video.muted,
        inline: video.hasAttribute('playsinline'),
        controls: video.controls,
        paused: video.paused,
        preload: video.preload,
        hidden: video.getAttribute('aria-hidden'),
        label: video.getAttribute('aria-label'),
        opacity: getComputedStyle(video).opacity,
        cursor: getComputedStyle(${BOX}).cursor,
        tapColor: getComputedStyle(${BOX}).webkitTapHighlightColor,
        stillEvents: getComputedStyle(img).pointerEvents,
        stillOnTop: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === img,
      };
    })()`);
    const wanted = {
      muted: true, inline: true, controls: false, paused: true, preload: 'auto',
      opacity: '0', cursor: 'pointer', tapColor: 'rgba(0, 0, 0, 0)', hidden: 'true', label: null,
    };
    for (const [key, value] of Object.entries(wanted)) {
      if (idle[key] !== value) t.fail('idle Live Photo: ' + key + ' is ' + js(idle[key]) + ', expected ' + js(value));
    }
    // The long-press menu of the photo must keep working.
    if (idle.stillEvents === 'none') t.fail('the still ignores the pointer');
    if (!idle.stillOnTop) t.fail('something covers the still, so a long press does not reach it');

    await aboveThePicture(t, '.stagepanel > .live-button', 'the Play motion button');

    // --- A tap on the photo plays, and a second tap stops.
    await t.eval(`(() => {
      window.__plays = 0;
      window.__atPlaying = [];
      document.addEventListener('play', () => { window.__plays += 1; }, true);
      // A capture listener runs before the page's own: this is the label up to \`playing\`.
      document.addEventListener('playing', () => { window.__atPlaying.push(${BUTTON}.textContent); }, true);
      return true;
    })()`);
    await touchMode(t, true);
    await tapPhoto(t);
    await waitPlaying(t);
    await playsIs(t, 1, 'one tap');
    const atPlaying = await t.eval('window.__atPlaying');
    if (atPlaying[0] !== LOADING) t.fail('before the motion showed, the button said ' + js(atPlaying));
    await t.wait(`${LIVE}.currentTime > 0.5`);
    await tapPhoto(t);
    await waitStopped(t);
    if (await t.eval(`${LIVE}.ended`)) t.fail('the second tap did not stop the motion: it ran to the end');
    await playsIs(t, 1, 'two taps');

    // --- The next tap starts from the beginning, in the click handler itself.
    const again = await clickNow(t, "document.querySelector('.photo-box img.photo')");
    if (again.paused || again.label !== LOADING) t.fail('a click on the photo did not play at once: ' + js(again));
    if (again.time > 0.3) t.fail('the motion did not start again from the beginning: ' + again.time + ' s');
    await waitPlaying(t);
    const playing = await t.eval(`[
      getComputedStyle(${LIVE}).opacity,
      getComputedStyle(document.querySelector('.photo-box img.photo')).visibility,
    ]`);
    if (playing[0] !== '1' || playing[1] !== 'hidden') {
      t.fail('while playing, [video opacity, still visibility] is ' + js(playing));
    }
    await t.shot('web-video-live-playing');
    // The clip may have ended during the screenshot.
    await t.eval(`(() => { if (!${LIVE}.paused) ${BUTTON}.click(); return true; })()`);
    await waitStopped(t);
    await touchMode(t, false);

    // --- The button toggles once for each click: the box must not toggle it back.
    await t.eval('window.__plays = 0; true');
    const on = await clickNow(t, BUTTON);
    if (on.paused || on.label !== LOADING) t.fail('a button click did not toggle once to playing: ' + js(on));
    await waitPlaying(t);
    await playsIs(t, 1, 'one button click');
    const off = await clickNow(t, BUTTON);
    if (!off.paused || off.label !== 'Play motion') {
      t.fail('a button click did not toggle once to stopped: ' + js(off));
    }
    await waitStopped(t);
    await playsIs(t, 1, 'two button clicks');

    // --- While the clip loads, the still stays, and a second tap stops. This play() never starts.
    await t.eval(`${LIVE}.play = () => new Promise(() => {}); true`);
    await t.click('.live-button');
    const loading = await t.eval(`[
      ${BUTTON}.textContent,
      ${BOX}.classList.contains('playing'),
      getComputedStyle(document.querySelector('.photo-box img.photo')).visibility,
    ]`);
    if (js(loading) !== js([LOADING, false, 'visible'])) {
      t.fail('while the clip loads, [label, playing, still visibility] is ' + js(loading));
    }
    await t.click('.live-button');
    const cancelled = await t.eval(`${BUTTON}.textContent`);
    if (cancelled !== 'Play motion') t.fail('a second tap while loading did not stop: ' + js(cancelled));
    // The photo has its own listener.
    const first = await clickNow(t, "document.querySelector('.photo-box img.photo')");
    if (first.label !== LOADING) t.fail('a tap on the photo did not start loading: ' + js(first));
    const second = await clickNow(t, "document.querySelector('.photo-box img.photo')");
    if (second.label !== 'Play motion') t.fail('a second tap on the photo while loading did not stop: ' + js(second));
    await t.eval(`delete ${LIVE}.play; true`);

    // --- The natural end puts the still back.
    await t.click('.live-button');
    await waitPlaying(t);
    await t.wait(`${LIVE}.ended && !${BOX}.classList.contains('playing')
      && ${BUTTON}.textContent === 'Play motion'`);
    await t.shot('web-video-live');

    // --- Leaving a playing photo takes the source out of its clip. The next photo has
    // a clip that has the stem name.
    await t.click('.live-button');
    await waitPlaying(t);
    await t.eval(`window.__held = ${LIVE}; true`);
    await t.click('#photo-next');
    await t.wait(`${stillLoadedJs('IMG_0202.JPG')} && ${BUTTON}`);
    if (!(await t.eval("window.__held.getAttribute('src') === null"))) {
      t.fail('the clip keeps its source after the page is left');
    }
    const stemSrc = await t.eval(`${LIVE}.getAttribute('src')`);
    if (!stemSrc.includes(encodeURIComponent(DIR + '/Live/IMG_0202.MOV'))) {
      t.fail('IMG_0202.JPG plays the wrong clip: ' + stemSrc);
    }
    await t.click('.live-button');
    await waitPlaying(t);

    // --- A photo with no clip gets no motion parts.
    await t.eval('performance.clearResourceTimings(); true');
    await t.click('#photo-next');
    await t.wait(stillLoadedJs('IMG_0203.JPG'));
    await t.wait(`performance.getEntriesByType('resource')
      .some((e) => e.name.includes('/tree?dir=' + ${js(encodeURIComponent(DIR + '/Live'))}))`);
    await t.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
    const extra = await t.eval("document.querySelectorAll('.live-button, video, .live, .live-note').length");
    if (extra !== 0) t.fail('a photo with no clip has motion elements');

    // --- A clip that cannot play leaves the still and says so.
    await t.click('#photo-next');
    await t.wait(`${stillLoadedJs('IMG_0204.JPG')} && document.querySelector('.photo-box p.live-note')`);
    const broken = await t.eval(`({
      note: document.querySelector('.live-note').textContent,
      parts: document.querySelectorAll('video, .live-button, .live').length,
      visibility: getComputedStyle(document.querySelector('.photo-box img.photo')).visibility,
      cursor: getComputedStyle(${BOX}).cursor,
    })`);
    if (broken.note !== MOTION_ERROR) t.fail('the motion error text is ' + js(broken.note));
    if (broken.parts !== 0) t.fail('a broken clip leaves motion elements');
    if (broken.visibility !== 'visible') t.fail('a broken clip hides the still');
    if (broken.cursor === 'pointer') t.fail('a photo with a broken clip still looks tappable');
    await onThePicture(t, '.photo-box .live-note', 'the motion error note');

    // --- A video has a player that waits for the user.
    await up(t);
    await open(t, 'VID_0001.MOV');
    await videoPlayer(t, 'VID_0001.MOV');
    const movie = await currentVersion(t, folderId, 'VID_0001.MOV');
    const player = await t.eval(`(() => {
      const video = ${PLAYER};
      return {
        controls: video.controls,
        paused: video.paused,
        preload: video.preload,
        muted: video.muted,
        inline: video.hasAttribute('playsinline'),
        label: video.getAttribute('aria-label'),
        src: video.getAttribute('src'),
        photoParts: document.querySelectorAll('.pnav > *, .photo-box').length,
        download: !!(${linkJs('Download')}),
      };
    })()`);
    const expected = {
      controls: true, paused: true, preload: 'metadata', muted: false, inline: true,
      label: DIR + '/VID_0001.MOV', photoParts: 0, download: true,
    };
    for (const [key, value] of Object.entries(expected)) {
      if (player[key] !== value) t.fail('video page: ' + key + ' is ' + js(player[key]) + ', expected ' + js(value));
    }
    if (!player.src.includes('/file/preview?') || !player.src.endsWith('&version_id=' + movie.id + '#t=0.001')) {
      t.fail('the player does not ask for the listed version ' + movie.id + ': ' + player.src);
    }
    await serves(t, folderId, 'VID_0001.MOV', 'video/quicktime', movie);
    await t.eval(`${PLAYER}.play().then(() => true)`);
    await t.wait(`${PLAYER}.currentTime > 0.2`);
    await noSidewaysScroll(t, 'the video page');
    await videoFits(t, 'the phone video page');
    await t.shot('web-video-page');

    // --- Leaving the video page stops its download.
    await t.eval(`window.__held = ${PLAYER}; true`);
    await up(t);
    await t.wait(`!document.querySelector('.video-box') && (${linkJs('VID_0002.MP4')})`);
    if (!(await t.eval("window.__held.getAttribute('src') === null"))) {
      t.fail('the video keeps its source after the page is left');
    }

    await open(t, 'VID_0002.MP4');
    await videoPlayer(t, 'VID_0002.MP4');
    await serves(t, folderId, 'VID_0002.MP4', 'video/mp4',
      await currentVersion(t, folderId, 'VID_0002.MP4'));

    // --- A video that cannot play, and a video name on other content.
    await up(t);
    await open(t, 'VID_0003.MOV');
    await videoErrorIs(t, 'VID_0003.MOV');
    await t.shot('web-video-error');
    await up(t);
    await open(t, 'VID_0004.mp4');
    await videoErrorIs(t, 'VID_0004.mp4');
    const refused = await previewResponse(t, folderId, 'VID_0004.mp4');
    if (refused.status !== 415) t.fail('preview of VID_0004.mp4 answered ' + refused.status + ', expected 415');
    await noScriptRan(t, 'VID_0004.mp4');

    // --- This browser cannot show HEIC: the motion clip is the picture.
    await up(t);
    await t.wait(listJs());
    await t.eval('performance.clearResourceTimings(); true');
    await open(t, 'IMG_0205.HEIC');
    await clipPicture(t, 'IMG_0205.HEIC');
    // The button waits for a picture size, so the frame is known here.
    await t.wait(`${LIVE}.videoWidth === 320`);
    const heicClipName = 'Live/IMG_0205.HEIC.MOV';
    const heicClip = await currentVersion(t, folderId, heicClipName);
    const clipOnly = await t.eval(`(() => {
      const video = ${LIVE};
      video.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = video.getBoundingClientRect();
      return {
        note: document.querySelector('.photo-box p.photo-unsupported').textContent,
        preload: video.preload,
        paused: video.paused,
        muted: video.muted,
        inline: video.hasAttribute('playsinline'),
        controls: video.controls,
        opacity: getComputedStyle(video).opacity,
        events: getComputedStyle(video).pointerEvents,
        onTop: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === video,
        height: video.clientHeight,
        src: video.getAttribute('src'),
        hidden: video.getAttribute('aria-hidden'),
        label: video.getAttribute('aria-label'),
      };
    })()`);
    const clipWanted = {
      note: HEIC_CLIP, preload: 'metadata', paused: true, muted: true, inline: true,
      controls: false, opacity: '1', events: 'auto', onTop: true,
      hidden: null, label: DIR + '/IMG_0205.HEIC',
    };
    for (const [key, value] of Object.entries(clipWanted)) {
      if (clipOnly[key] !== value) {
        t.fail('clip as the picture: ' + key + ' is ' + js(clipOnly[key]) + ', expected ' + js(value));
      }
    }
    if (!(clipOnly.height > 0)) t.fail('the clip that is the picture has no height');
    if (!clipOnly.src.includes('/file/preview?path=' + encodeURIComponent(DIR + '/' + heicClipName))
      || !clipOnly.src.endsWith('&version_id=' + heicClip.id + '#t=0.001')) {
      t.fail('the picture does not ask for the listed clip version ' + heicClip.id + ': ' + clipOnly.src);
    }
    const stills = await t.eval(`performance.getEntriesByType('resource')
      .filter((e) => e.name.includes('path=' + ${js(encodeURIComponent(DIR + '/IMG_0205.HEIC'))} + '&')).length`);
    if (stills !== 0) t.fail('the browser downloaded a HEIC still that it cannot show');

    await t.click('.live-button');
    await waitPlaying(t);
    await t.click('.live-video');
    await waitStopped(t);
    await t.shot('web-video-heic-motion');
    await noSidewaysScroll(t, 'the HEIC motion page');
    await buttonAboveClip(t, 'the phone HEIC motion page');

    // --- A clip that cannot play either: the page says both things.
    await up(t);
    await t.wait(listJs());
    await open(t, 'IMG_0206.HEIC');
    await noClipPicture(t, 'IMG_0206.HEIC', NO_MOTION);
    await t.shot('web-video-heic-no-motion');

    // --- Until the browser reports a picture size, there is no button and a click does nothing.
    // This holds the metadata event back from the page.
    await up(t);
    await t.wait(listJs());
    await t.eval(`(() => {
      window.__meta = null;
      window.__hold = (e) => { e.stopPropagation(); window.__meta = e.target; };
      document.addEventListener('loadedmetadata', window.__hold, true);
      window.__plays = 0;
      return true;
    })()`);
    await open(t, 'IMG_0205.HEIC');
    await t.wait(`${headingJs('IMG_0205.HEIC')} && window.__meta !== null && window.__meta.isConnected`);
    const unproven = await t.eval(`(() => {
      ${BOX}.click();
      return {
        parts: document.querySelectorAll('.live-button, .live, .clip-only, .clip-note').length,
        note: document.querySelector('.photo-unsupported').textContent,
        paused: window.__meta.paused,
        opacity: getComputedStyle(window.__meta).opacity,
        hidden: window.__meta.getAttribute('aria-hidden'),
      };
    })()`);
    await t.eval("document.removeEventListener('loadedmetadata', window.__hold, true); true");
    await frames(t);
    if (js(unproven) !== js({ parts: 0, note: HEIC_ONLY, paused: true, opacity: '0', hidden: 'true' })) {
      t.fail('before the clip proved that it has a picture: ' + js(unproven));
    }
    await playsIs(t, 0, 'a click before the clip proved that it has a picture');

    // --- A lost connection takes the clip away and says why.
    await up(t);
    await t.wait(listJs());
    await open(t, 'IMG_0205.HEIC');
    await clipPicture(t, 'IMG_0205.HEIC');
    await t.click('.live-button');
    await waitPlaying(t);
    await loseConnection(t, LIVE);
    await noClipPicture(t, 'IMG_0205.HEIC', LOST);
    await t.shot('web-video-heic-lost');

    // --- After Next or Previous, the page scrolls to the step buttons when the clip picture shows.
    // The screen is short, so that the page is long enough to scroll.
    await up(t);
    await t.wait(listJs());
    await viewport(t, 390, 400, 2, true);
    await open(t, 'IMG_0204.JPG');
    await t.wait(stillLoadedJs('IMG_0204.JPG'));
    await step(t, 'photo-next');
    await clipPicture(t, 'IMG_0205.HEIC');
    await stepRowAtTop(t, 'Next onto a clip picture');
    await step(t, 'photo-next');
    await noClipPicture(t, 'IMG_0206.HEIC', NO_MOTION);
    await step(t, 'photo-prev');
    await clipPicture(t, 'IMG_0205.HEIC');
    await stepRowAtTop(t, 'Previous onto a clip picture');
    // An open from the list does not scroll.
    await up(t);
    await t.wait(listJs());
    await open(t, 'IMG_0205.HEIC');
    await clipPicture(t, 'IMG_0205.HEIC');
    const opened = await t.eval('window.scrollY');
    if (opened !== 0) t.fail('an open from the list scrolled the clip picture page to ' + opened + ' px');
    await viewport(t, 390, 844, 2, true);

    // --- A Live listing that arrives after the page is left attaches nothing.
    await up(t);
    await t.wait(listJs());
    await watchLiveListing(t, true);
    await open(t, 'IMG_0201.JPG');
    await t.wait(`${stillLoadedJs('IMG_0201.JPG')} && window.__release`);
    await t.eval(`window.__held = ${BOX}; true`);
    await up(t);
    await t.wait(listJs());
    await t.eval('window.__release()');
    await listingHandled(t);
    const late = await t.eval(`window.__held.querySelectorAll(${js(MOTION_PARTS)}).length
      + document.querySelectorAll(${js(MOTION_PARTS)}).length
      + (window.__held.classList.contains('live') ? 1 : 0)`);
    if (late !== 0) t.fail('a late Live listing attached motion to a page that was left');
    await restoreFetch(t);

    // --- The same when an error empties the page and the route does not change.
    await watchLiveListing(t, true);
    await open(t, 'IMG_0201.JPG');
    await t.wait(`${stillLoadedJs('IMG_0201.JPG')} && window.__release`);
    await t.eval(`window.__held = ${BOX}; true`);
    await deleteAnswers(t, 503, { error: 'auth_check_unavailable' });
    await t.wait(`${SIGN_IN_SHOWN} && !document.querySelector('.photo-box')`);
    await t.eval('window.__release()');
    await listingHandled(t);
    const emptied = await t.eval(`window.__held.querySelectorAll(${js(MOTION_PARTS)}).length`);
    if (emptied !== 0) t.fail('a late Live listing attached motion to a photo box that an error removed');
    await restoreFetch(t);

    // --- A failed delete leaves the video. An error that empties a video page takes the
    // source out of the video.
    for (const [name, status, body] of [
      ['VID_0001.MOV', 500, {}],
      ['VID_0002.MP4', 503, { error: 'auth_check_unavailable' }],
    ]) {
      await t.eval(`location.hash = ${js('#/f/' + folderId + '?dir=' + DIR)}; true`);
      await open(t, name);
      await videoPlayer(t, name);
      await t.eval(`window.__held = ${PLAYER}; window.__held.play().then(() => true)`);
      await deleteAnswers(t, status, body);
      if (status === 500) {
        await t.wait(`${BANNER} === ${js(NOT_CHANGED_500)}`);
        const kept = await t.eval(`[window.__held === ${PLAYER}, window.__held.getAttribute('src') !== null]`);
        if (js(kept) !== js([true, true])) t.fail('after HTTP 500, [video stays, has its source] is ' + js(kept));
      } else {
        await t.wait(`!document.querySelector('.video-box') && ${SIGN_IN_SHOWN}`);
        if (!(await t.eval("window.__held.getAttribute('src') === null"))) {
          t.fail('after HTTP ' + status + ', the removed video keeps its source');
        }
      }
      await restoreFetch(t);
    }

    // --- A lost connection does not say that the file is bad, and Download stays.
    await t.eval(`location.hash = ${js('#/f/' + folderId + '?dir=' + DIR)}; true`);
    await open(t, 'VID_0001.MOV');
    await videoPlayer(t, 'VID_0001.MOV');
    await loseConnection(t, PLAYER);
    await t.wait("document.querySelector('.video-box.failed p.meta.video-error')");
    const lostVideo = await t.eval(`({
      text: document.querySelector('.video-error').textContent,
      videos: document.querySelectorAll('video').length,
      download: (${linkJs('Download')}).getAttribute('href'),
    })`);
    if (lostVideo.text !== LOST) t.fail('a lost video connection says ' + js(lostVideo.text));
    if (lostVideo.videos !== 0) t.fail('a lost video connection keeps a video element');
    if (!lostVideo.download.includes('/file/content?path=' + encodeURIComponent(DIR + '/VID_0001.MOV'))) {
      t.fail('Download is not usable after a lost connection: ' + lostVideo.download);
    }

    await up(t);
    await open(t, 'IMG_0201.JPG');
    await t.wait(`${stillLoadedJs('IMG_0201.JPG')} && ${BUTTON}`);
    await t.click('.live-button');
    await waitPlaying(t);
    await loseConnection(t, LIVE);
    await t.wait("document.querySelector('.photo-box p.live-note')");
    const lostLive = await t.eval(`({
      text: document.querySelector('.live-note').textContent,
      parts: document.querySelectorAll('video, .live-button, .live').length,
      visibility: getComputedStyle(document.querySelector('.photo-box img.photo')).visibility,
      download: !!(${linkJs('Download')}),
    })`);
    if (lostLive.text !== LOST) t.fail('a lost motion connection says ' + js(lostLive.text));
    if (lostLive.parts !== 0 || lostLive.visibility !== 'visible' || !lostLive.download) {
      t.fail('after a lost motion connection: ' + js(lostLive));
    }
    await onThePicture(t, '.photo-box .live-note', 'the lost connection note');
    await t.shot('web-video-live-lost');

    // --- Screenshots for design review: dark phone, then light desktop.
    await up(t);
    await open(t, 'IMG_0201.JPG');
    await t.wait(`${stillLoadedJs('IMG_0201.JPG')} && ${BUTTON}`);
    await theme(t, 'dark');
    await noSidewaysScroll(t, 'the Live Photo page');
    await t.shot('web-video-live-dark');
    await viewport(t, 1280, 900, 1, false);
    await theme(t, 'light');
    await frames(t);
    await aboveThePicture(t, '.stagepanel > .live-button', 'the desktop Play motion button');
    await t.shot('web-video-live-desktop');
    await up(t);
    await open(t, 'IMG_0205.HEIC');
    await clipPicture(t, 'IMG_0205.HEIC');
    await buttonAboveClip(t, 'the desktop HEIC motion page');
    await noSidewaysScroll(t, 'the desktop HEIC motion page');
    await t.shot('web-video-heic-motion-desktop');
    await theme(t, 'dark');
    await t.shot('web-video-heic-motion-desktop-dark');
    await viewport(t, 390, 844, 2, true);
    await frames(t);
    await buttonAboveClip(t, 'the dark phone HEIC motion page');
    await t.shot('web-video-heic-motion-dark');
    await theme(t, 'light');
    await viewport(t, 1280, 900, 1, false);
    await up(t);
    await open(t, 'VID_0001.MOV');
    await videoPlayer(t, 'VID_0001.MOV');
    await noSidewaysScroll(t, 'the desktop video page');
    await videoFits(t, 'the desktop video page');
    await t.shot('web-video-desktop');
    // A short screen: here the height limit applies.
    await viewport(t, 844, 390, 2, true);
    await frames(t);
    await videoFits(t, 'the landscape video page');
  },
};
