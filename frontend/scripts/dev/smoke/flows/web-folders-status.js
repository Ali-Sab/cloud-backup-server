'use strict';

// The web folders page says how fresh each backup folder is, and links to the
// files that are not on the computer. The page cannot see a failure on the
// computer, so it never says that all is backed up. web-run.js seeds: Phone
// photos checked 3 days ago; Camera and Papers with a recent upload only;
// Never used (empty); Old (uploaded 10 days ago, its file missing). Camera
// has 2 missing files and a missing dir; Papers has a missing dir only.

const { TOKEN } = require('../../consts');
const sha256 = require('../../sha256');

const DAY = 24 * 60 * 60 * 1000;
const ALL_FINE = 'All folders checked or updated in the last 7 days';
const EMPTY_MISSING = 'No files are missing from the computer. Empty folders may be.';
const RECENT_UPLOAD = /Last upload (just now|1 minute ago|\d+ minutes ago)/;

const js = (value) => JSON.stringify(value);
const ROW_NAMES = "Array.from(document.querySelectorAll('#view .row a:not(.badge)')).map((a) => a.textContent)";

function rowJs(name) {
  return `Array.from(document.querySelectorAll('#view .row')).find((row) => {
    const a = row.querySelector('a.name');
    return a && a.textContent === ${js(name)};
  })`;
}

/** The text, warned texts and badges of one folder row. */
function row(t, name) {
  return t.eval(`(() => {
    const row = ${rowJs(name)};
    return row ? {
      text: row.textContent,
      warn: Array.from(row.querySelectorAll('.warn')).map((e) => e.textContent),
      badges: Array.from(row.querySelectorAll('.badge')).map((e) => [e.textContent, e.getAttribute('href')]),
    } : null;
  })()`);
}

async function pageText(t) {
  return t.eval("document.getElementById('view').textContent");
}

async function send(t, method, path, body, headers = {}) {
  t.checkCancelled();
  const res = await fetch(t.apiBaseUrl + '/backup/api/' + path, {
    method, headers: { authorization: 'Bearer ' + TOKEN, ...headers }, body,
  });
  if (res.status >= 300) t.fail(method + ' ' + path + ' answered ' + res.status);
  return res.json();
}

/** One complete scan that sees every file of the folder. */
async function scan(t, folderId, files, clean) {
  const base = 'folders/' + folderId + '/scans';
  const { scan_id: id } = await send(t, 'POST', base);
  await send(t, 'POST', base + '/' + id + '/entries', JSON.stringify({ entries: files }));
  await send(t, 'POST', base + '/' + id + '/finish', JSON.stringify({ complete: true, clean }));
}

function upload(t, folderId, path, text) {
  return send(t, 'PUT', 'folders/' + folderId + '/file/content?path=' + encodeURIComponent(path), text, {
    'x-checksum-sha256': sha256(text), 'x-file-size': String(Buffer.byteLength(text)),
  });
}

/** Leaves the folders page and comes back, so that it reads the server again. */
async function revisit(t) {
  await t.eval("location.hash = '#/bin'; true");
  await t.wait(`!(${rowJs('Papers')})`);
  await t.eval("location.hash = '#/'; true");
  await t.wait(`!!(${rowJs('Papers')})`);
}

async function summaryIs(t, wanted) {
  await t.wait(`Array.from(document.querySelectorAll('#view p'))
    .some((p) => p.textContent === ${js(wanted)})`);
  const above = await t.eval(`(() => {
    const p = Array.from(document.querySelectorAll('#view p')).find((e) => e.textContent === ${js(wanted)});
    return p.getBoundingClientRect().bottom <= document.querySelector('#view .row').getBoundingClientRect().top;
  })()`);
  if (!above) t.fail('the summary line is not above the list');
}

/** The count line above the list, in the body colour. */
async function countIs(t, wanted) {
  await t.wait(`(document.querySelector('#view p.count') || {}).textContent === ${js(wanted)}`);
  const colors = await t.eval(`[
    getComputedStyle(document.querySelector('#view p.count')).color,
    getComputedStyle(document.body).color,
  ]`);
  if (colors[0] !== colors[1]) t.fail('the count line is ' + colors[0] + ', the body text is ' + colors[1]);
}

module.exports = {
  name: 'web-folders-status',
  web: true,
  env: { HARNESS_STATUS_EXTRAS: '1' },
  timeoutMs: 120000,

  async run(t) {
    await t.cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await t.wait(`!!(${rowJs('Papers')})`);
    const cameraId = await t.folderIdByName('Camera');
    const papersId = await t.folderIdByName('Papers');
    const neverId = await t.folderIdByName('Never used');
    const oldId = await t.folderIdByName('Old');

    // --- The server data behind the words.
    const phone = await t.folder(await t.folderIdByName('Phone photos'));
    const papers = await t.folder(papersId);
    const never = await t.folder(neverId);
    const old = await t.folder(oldId);
    if (!(Date.now() - phone.last_checked_at > 2 * DAY)) t.fail('Phone photos: ' + js(phone));
    if (papers.last_checked_at !== null || !(Date.now() - papers.last_backup_at < DAY)) t.fail('Papers: ' + js(papers));
    if (never.last_checked_at !== null || never.last_backup_at !== null) t.fail('Never used: ' + js(never));
    if (old.last_checked_at !== null || !(Date.now() - old.last_backup_at > 9 * DAY)) t.fail('Old: ' + js(old));

    // --- The words of each row. Only old or empty folders are marked.
    let state = await row(t, 'Phone photos');
    if (!state.text.includes('Checked 3 days ago') || state.warn.length !== 0) t.fail('Phone photos reads ' + js(state));
    state = await row(t, 'Papers');
    if (!RECENT_UPLOAD.test(state.text) || /Checked/.test(state.text) || state.warn.length !== 0) {
      t.fail('Papers reads ' + js(state));
    }
    const newest = await t.eval(`new Date(${old.newest_file_at})
      .toLocaleDateString(undefined, {weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'})`);
    state = await row(t, 'Old');
    if (js(state.warn) !== js(['Last upload 10 days ago'])) t.fail('Old reads ' + js(state));
    if (!state.text.includes('Newest file dated ' + newest)) {
      t.fail('Old reads ' + js(state.text) + ', expected the newest file date ' + newest);
    }
    state = await row(t, 'Never used');
    if (js(state.warn) !== js(['Nothing backed up yet'])) t.fail('Never used reads ' + js(state));
    if (state.text.includes('Newest file')) t.fail('an empty folder reads ' + js(state.text));
    await summaryIs(t, '2 folders need attention');

    // --- The chips narrow the cards and come back.
    const chips = "Array.from(document.querySelectorAll('.filters button'))";
    const cardNames = () => t.eval("Array.from(document.querySelectorAll('#view a.name')).map((a) => a.textContent).sort()");
    const choose = (label) => t.eval(`${chips}.find((b) => b.textContent.startsWith(${js(label)})).click(); true`);
    const every = await cardNames();
    await choose('Needs attention');
    if (js(await cardNames()) !== js(['Never used', 'Old'])) t.fail('Needs attention lists ' + js(await cardNames()));
    await choose('Missing files');
    if (js(await cardNames()) !== js(['Camera', 'Old'])) t.fail('Missing files lists ' + js(await cardNames()));
    await choose('All');
    if (js(await cardNames()) !== js(every)) t.fail('All lists ' + js(await cardNames()));

    if (/all backed up/i.test(await pageText(t))) t.fail('the page says all is backed up');
    await t.shot('web-folders-status');

    // --- A complete scan with file errors is not a check. A clean one is.
    const file = await t.fileResponse(papersId, 'a.txt');
    const current = file.body.file.current;
    const entries = [{ path: 'a.txt', sha256: current.sha256, size: current.size, mtime_ms: current.mtime_ms }];
    await scan(t, papersId, entries, false);
    await revisit(t);
    state = await row(t, 'Papers');
    if (!RECENT_UPLOAD.test(state.text) || /Checked/.test(state.text)) {
      t.fail('after a run with errors, Papers reads ' + js(state.text));
    }
    await scan(t, papersId, entries, true);
    await revisit(t);
    state = await row(t, 'Papers');
    if (!/Checked (just now|1 minute ago)/.test(state.text)) t.fail('after a clean run, Papers reads ' + js(state.text));
    // A later run with errors takes the check away again.
    await scan(t, papersId, entries, false);
    await revisit(t);
    state = await row(t, 'Papers');
    if (!RECENT_UPLOAD.test(state.text) || /Checked/.test(state.text)) {
      t.fail('after a clean run and then errors, Papers reads ' + js(state.text));
    }

    // --- The attention count follows the folders.
    await upload(t, neverId, 'first.txt', 'first\n');
    await revisit(t);
    await summaryIs(t, '1 folder needs attention');
    await upload(t, oldId, 'new.txt', 'new\n');
    await revisit(t);
    await summaryIs(t, ALL_FINE);

    // --- The badge is its own tap target above the row link.
    const camera = await t.folder(cameraId);
    if (camera.missing_count !== 3 || camera.missing_file_count !== 2) {
      t.fail('the server counts for Camera are ' + js(camera));
    }
    const dirOnly = await t.folder(papersId);
    if (dirOnly.missing_count !== 1 || dirOnly.missing_file_count !== 0) t.fail('Papers: ' + js(dirOnly));
    const hash = '#/f/' + cameraId + '/type?kind=missing';
    state = await row(t, 'Camera');
    if (js(state.badges) !== js([['2 not on computer', hash]])) t.fail('the Camera badges are ' + js(state.badges));
    if ((await row(t, 'Papers')).badges.length !== 0) t.fail('Papers has a badge for a missing dir');
    const oldBadges = (await row(t, 'Old')).badges;
    if (js(oldBadges) !== js([['1 not on computer', '#/f/' + oldId + '/type?kind=missing']])) {
      t.fail('the Old badges are ' + js(oldBadges));
    }
    const tapped = await t.eval(`(() => {
      const badge = (${rowJs('Camera')}).querySelector('.badge');
      badge.scrollIntoView({block: 'center'});
      const r = badge.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (hit !== badge) return false;
      hit.click();
      return true;
    })()`);
    if (!tapped) t.fail('the row link covers the badge');

    // --- The list holds the missing files only, photos or not.
    await t.wait(`location.hash === ${js(hash)} && document.querySelector('p.count')`);
    const names = await t.eval(ROW_NAMES);
    if (js(names) !== js(['BURST_2.JPG', 'notes.txt'])) t.fail('the missing list is ' + js(names));
    const list = await t.eval(`({
      badges: Array.from(document.querySelectorAll('#view .row .badge')).map((b) => b.textContent),
      types: Array.from(document.querySelectorAll('.types a')).map((a) => a.textContent),
    })`);
    if (js(list.badges) !== js(['Not on computer', 'Not on computer'])) t.fail('the badges are ' + js(list.badges));
    if (js(list.types) !== js(['By day', 'Photos', 'Live Photos', 'Videos'])) t.fail('the types are ' + js(list.types));
    await countIs(t, '2 files not on computer');
    await t.shot('web-folders-status-missing');

    // --- Back returns to the folders page.
    await t.eval('history.back(); true');
    await t.wait(`(location.hash === '#/' || location.hash === '') && !!(${rowJs('Camera')})`);
    await t.eval('history.forward(); true');
    await t.wait(`location.hash === ${js(hash)} && document.querySelector('p.count')`);

    // --- Back from a file returns to the list.
    await t.eval(`Array.from(document.querySelectorAll('#view .row a'))
      .find((a) => a.textContent === 'BURST_2.JPG').click(); true`);
    await t.wait("location.hash.includes('/file?path=') && location.hash.includes('type=missing')");
    await t.wait("Array.from(document.querySelectorAll('#view a')).some((a) => a.textContent === 'Back')");
    await t.eval("Array.from(document.querySelectorAll('#view a')).find((a) => a.textContent === 'Back').click(); true");
    await t.wait(`location.hash === ${js(hash)} && document.querySelector('p.count')`);

    // --- One missing file is singular.
    await t.eval(`location.hash = ${js('#/f/' + oldId + '/type?kind=missing')}; true`);
    await countIs(t, '1 file not on computer');

    // --- A folder with nothing missing says so.
    await t.eval(`location.hash = ${js('#/f/' + papersId + '/type?kind=missing')}; true`);
    await t.wait(`Array.from(document.querySelectorAll('#view p')).some((p) => p.textContent === ${js(EMPTY_MISSING)})`);

    // --- A page that opens without a session starts sign-in by itself, once.
    const home = await t.eval("location.origin + '/backup/'");
    const open = async () => { await t.cdp.send('Page.navigate', { url: home }); };
    const signedOut = "((document.querySelector('#view') || {}).textContent || '').startsWith('You are signed out.')";
    await t.cdp.send('Network.deleteCookies', { name: 'cb_session', url: home });
    await open();
    await t.wait("location.pathname === '/backup/oauth/start'");
    await open();
    await t.wait(`location.pathname === '/backup/' && ${signedOut}`);
    // After Sign out it waits for the click, also in a new tab.
    await t.eval("sessionStorage.clear(); localStorage.setItem('cb-signed-out', '1'); true");
    await open();
    await t.wait(signedOut);
    await new Promise((r) => setTimeout(r, 500));
    if (await t.eval('location.pathname') !== '/backup/') t.fail('sign-in started after Sign out');
  },
};
