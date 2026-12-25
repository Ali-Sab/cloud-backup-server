'use strict';

// Card changes: a folder card scans, finds what is not backed up, and says so
// at folder level. With automatic backup off the card says "Out of date" for a
// file that was edited, and so does the tray, until a backup finishes. With
// automatic backup on the count shows when the file change is seen, before the
// run starts. A scan that cannot run never says "Up to date".
// The scan reads the server's file list and the local stats only: the edited
// file is not hashed and the engine index is not written. Every wait is a poll;
// no sleeps.

const fs = require('fs');
const path = require('path');
const sha256 = require('../../sha256');

const EXTRA = 'Edited on this PC, so the size differs from the server.\n';
const AUTO_TEXT = 'Written while automatic backup is on.\n';
const RECENT_CHECK = /^Checked (just now|1 minute ago|\d+ minutes ago)$/;
const RECENT_UPLOAD = /^Last upload (just now|1 minute ago|\d+ minutes ago)$/;
// Automatic backup off: the user starts the run. On: a run starts by itself.
const OUT_OF_DATE_ONE = 'Out of date · 1 file to back up';
const OUT_OF_DATE_AUTO = 'Out of date · 1 file waiting to back up';

const js = (value) => JSON.stringify(value);

// ---- Tray tooltip (the text the app last computed; read-only probe) ---------

let nonce = 1000;

function probeResult(t, n) {
  try {
    const result = JSON.parse(fs.readFileSync(path.join(t.root, 'tray-probe-result.json'), 'utf8'));
    return result && result.action === 'tooltip' && String(result.nonce) === String(n) ? result : null;
  } catch { return null; }
}

async function tooltip(t) {
  nonce += 1;
  const n = nonce;
  fs.writeFileSync(path.join(t.root, 'tray-probe.json'), JSON.stringify({ action: 'tooltip', nonce: n }));
  const result = await t.waitFor(() => probeResult(t, n), 'the tooltip probe result', 15000);
  return result.text;
}

async function waitTooltip(t, expected, timeoutMs = 30000) {
  let last = null;
  try {
    await t.waitFor(async () => {
      last = await tooltip(t);
      return last === expected;
    }, 'the tray tooltip ' + js(expected), timeoutMs);
  } catch (err) {
    throw new Error(err.message + ' (last read ' + js(last) + ')');
  }
}

// ---- Cards -----------------------------------------------------------------

function card(t, folderId) {
  return t.eval(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return card ? {
      words: span ? span.textContent : null,
      tone: span ? span.dataset.tone : null,
      text: card.textContent,
    } : null;
  })()`);
}

async function waitCard(t, folderId, words, tone, timeoutMs = 30000) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return !!span && span.textContent === ${js(words)} && span.dataset.tone === ${js(tone)};
  })()`, timeoutMs);
}

async function waitCardLike(t, folderId, pattern, tone, timeoutMs = 30000) {
  await t.waitFor(async () => {
    const state = await card(t, folderId);
    return state && pattern.test(state.words) && state.tone === tone ? state : null;
  }, 'folder ' + folderId + ' to say ' + pattern + ' (' + tone + ')', timeoutMs);
}

async function waitOverall(t, words, timeoutMs = 30000) {
  await t.wait(`(document.querySelector('#dashboard-overall') || {}).textContent === ${js(words)}`,
    timeoutMs);
}

async function backUp(t, folderId) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const btn = card && card.querySelector('.backup-folder-btn');
    return !!btn && !btn.disabled;
  })()`, 30000);
  await t.eval(`(${t.cardJs(folderId)}).querySelector('.backup-folder-btn').click(); true`);
}

function waitChecked(t, folderId, after) {
  return t.waitFor(async () => {
    const folder = await t.folder(folderId);
    return folder.last_checked_at > after ? folder : null;
  }, 'the server to record a check of folder ' + folderId, 60000);
}

// ---- Server and disk -------------------------------------------------------

/** The newest version of a file on the server, from the real file route. */
async function newest(t, folderId, name) {
  const res = await t.fileResponse(folderId, name);
  if (res.status !== 200) t.fail('GET ' + name + ' answered ' + res.status);
  const versions = (res.body && res.body.versions) || [];
  if (versions.length === 0) t.fail(name + ' has no versions on the server');
  return { sha256: versions[0].sha256, count: versions.length };
}

/** What the paginated file list says about one file's current version. */
async function listed(t, folderId, name) {
  const res = await t.api('GET', 'folders/' + folderId + '/files');
  if (res.status !== 200) t.fail('GET files answered ' + res.status);
  const found = ((res.body && res.body.files) || []).find((f) => f.path === name);
  if (!found || !found.current) t.fail(name + ' is not in the file list');
  return found.current.sha256;
}

async function openSettings(t) {
  await t.click('#header-avatar');
  await t.click('#avatar-dropdown-settings');
  await t.wait("document.querySelector('#auto-backup-toggle')");
}

/** Polls the scheduler snapshot until no run is in flight and every id has a done record. */
function waitSettled(t, ids, what) {
  return t.waitFor(async () => {
    const state = await t.getSchedulerState();
    if (!state || !state.ok || !state.data) return null;
    if ((state.data.running || []).length > 0 || (state.data.queued || []).length > 0) return null;
    const states = state.data.states || {};
    return ids.every((id) => states[id] && states[id].state === 'done') ? state.data : null;
  }, what, 60000);
}

/** Starts recording every distinct status word of one card, in the page, and captures the stats of its last Out of date paint. */
function recordWords(t, folderId) {
  return t.eval(`(() => {
    window.__words = [];
    window.__out = null;
    const read = () => {
      const card = ${t.cardJs(folderId)};
      const span = card && card.querySelector('.folder-card-name-row .folder-status');
      const words = span ? span.textContent : null;
      if (words && window.__words[window.__words.length - 1] !== words) window.__words.push(words);
      if (words && /^Out of date /.test(words)) {
        const stats = card.querySelector('.folder-card-stats');
        window.__out = { words, stats: stats ? stats.textContent : '' };
      }
    };
    window.__wordsObserver && window.__wordsObserver.disconnect();
    window.__wordsObserver = new MutationObserver(read);
    window.__wordsObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
    read();
    return true;
  })()`);
}

function recordedWords(t) {
  return t.eval('window.__words.slice()');
}

module.exports = {
  name: 'card-changes',
  env: { HARNESS_TRAY_PROBE: '1' },
  keepAlive: true,
  timeoutMs: 240000,

  async run(t) {
    await t.wait("document.querySelectorAll('.folder-card').length >= 2");
    const docsId = await t.folderId();
    const projectsId = await t.secondFolderId();

    const state = await t.getAppState();
    if (!state || !state.ok || state.data.autoBackup !== false) {
      t.fail('the harness did not start with auto-backup off');
    }

    // Projects is empty, so one manual backup makes it "Checked" and takes it out of the count.
    await backUp(t, projectsId);
    await waitChecked(t, projectsId, 0);
    await waitCardLike(t, projectsId, RECENT_CHECK, 'info');

    // --- Auto-backup off: a clean folder says nothing is out of date.
    await waitCardLike(t, docsId, RECENT_UPLOAD, 'info');
    await waitOverall(t, 'Automatic backup is off');
    await waitTooltip(t, 'Auto-backup off');

    const before = await newest(t, docsId, 'readme.txt');
    const listedBefore = await listed(t, docsId, 'readme.txt');
    if (listedBefore !== before.sha256) t.fail('the file list and the file route disagree on readme.txt');
    const original = t.readLocal('readme.txt').toString('utf8');
    const edited = original + EXTRA;
    if (sha256(edited) === before.sha256) t.fail('the edit does not change readme.txt');
    const indexBefore = JSON.stringify(t.index(docsId));

    // --- Edit a synced file. The scan finds it without a backup and without a hash.
    t.writeLocal('readme.txt', edited);
    await waitCard(t, docsId, OUT_OF_DATE_ONE, 'warn');
    await waitOverall(t, '1 folder needs attention · automatic backup is off');
    await waitTooltip(t, 'Automatic backup is off · 1 file to back up');
    const cardState = await card(t, docsId);
    if (/Up to date/.test(cardState.text)) t.fail('an out-of-date card also says Up to date');
    await t.shot('card-changes-out-of-date');

    // The scan only reads. The server still has the old bytes, the disk the new
    // ones, and the engine index holds no hash of the edit.
    const during = await newest(t, docsId, 'readme.txt');
    if (during.sha256 !== before.sha256 || during.count !== before.count) {
      t.fail('the scan changed readme.txt on the server: ' + js(during));
    }
    if ((await listed(t, docsId, 'readme.txt')) !== before.sha256) {
      t.fail('the file list shows a new readme.txt before any backup');
    }
    if (t.readLocal('readme.txt').toString('utf8') !== edited) t.fail('the local readme.txt was changed');
    const indexDuring = t.index(docsId);
    const entry = indexDuring && indexDuring.entries && indexDuring.entries['readme.txt'];
    if (entry && entry.sha256 === sha256(edited)) t.fail('the scan wrote the new hash into the index');
    if (JSON.stringify(indexDuring) !== indexBefore) t.fail('the scan changed the engine index');

    // --- A backup ends it. The card says when it was checked: nothing watches the folder.
    await backUp(t, docsId);
    await waitChecked(t, docsId, 0);
    await waitCardLike(t, docsId, RECENT_CHECK, 'info');
    await waitOverall(t, 'Automatic backup is off');
    await waitTooltip(t, 'Auto-backup off');
    const after = await newest(t, docsId, 'readme.txt');
    if (after.sha256 !== sha256(edited) || after.count !== before.count + 1) {
      t.fail('the backup did not put the edit on the server: ' + js(after));
    }
    const index = t.index(docsId);
    if (!index || !index.entries['readme.txt'] || index.entries['readme.txt'].sha256 !== sha256(edited)) {
      t.fail('the engine index does not hold the backed-up readme.txt');
    }

    // --- Auto-backup on: the count shows before the run starts.
    await openSettings(t);
    await t.click('#auto-backup-toggle');
    await t.waitFor(async () => {
      const next = await t.getAppState();
      return !!(next && next.ok && next.data && next.data.autoBackup === true);
    }, 'autoBackup true', 10000);
    await t.click('#settings-close-btn');
    await t.wait("document.querySelector('.folder-card')");
    await waitSettled(t, [docsId, projectsId], 'both folders to settle after the toggle');
    await waitCard(t, docsId, 'Up to date', 'ok');
    await waitCard(t, projectsId, 'Up to date', 'ok');
    await waitOverall(t, 'All folders up to date');
    await waitTooltip(t, 'All folders up to date');

    await recordWords(t, docsId);
    t.writeLocal('card-auto.txt', AUTO_TEXT);
    await t.waitFor(async () => {
      const words = await recordedWords(t);
      return words.includes('Up to date') && words.includes('Backing up')
        && words.lastIndexOf('Up to date') > words.indexOf('Backing up') ? words : null;
    }, 'the card to go through Out of date and Backing up back to Up to date', 60000);
    const words = await recordedWords(t);
    const firstOut = words.findIndex((w) => /^Out of date /.test(w));
    const firstBusy = words.indexOf('Backing up');
    if (firstOut === -1) t.fail('the card never said Out of date: ' + js(words));
    if (firstOut > firstBusy) {
      t.fail('Out of date came after Backing up: ' + js(words));
    }
    if (words[firstOut] !== OUT_OF_DATE_AUTO) t.fail('the count was ' + js(words[firstOut]));
    const outState = await t.eval('window.__out');
    if (!outState || !/^Out of date /.test(outState.words || '')) {
      t.fail('no Out of date card stats were recorded: ' + js(outState));
    }
    if (!outState.stats.includes('Last checked ')) {
      t.fail('the Out of date card does not say when it was last checked: ' + js(outState.stats));
    }
    if (/(^| · )Checked /.test(outState.stats)) {
      t.fail('the Out of date card says Checked: ' + js(outState.stats));
    }
    const auto = await newest(t, docsId, 'card-auto.txt');
    if (auto.sha256 !== sha256(AUTO_TEXT)) t.fail('card-auto.txt on the server has sha ' + auto.sha256);
    await waitOverall(t, 'All folders up to date');
    await waitTooltip(t, 'All folders up to date');

    // --- A scan that cannot run is not "Up to date".
    t.writeScenario([{
      match: { route: 'list-files' },
      count: 50,
      action: { type: 'respond', status: 500, error: 'the file list is down' },
    }]);
    await t.eval(`window.electronAPI.refreshChanges(${docsId})`);
    await t.waitFor(async () => {
      const now = await card(t, docsId);
      return now && !/Up to date/.test(now.words || '') ? now : null;
    }, 'the card to leave Up to date after a failed scan', 30000);
    await waitCardLike(t, docsId, RECENT_CHECK, 'info');
    const unknown = await card(t, docsId);
    if (/Up to date/.test(unknown.text)) t.fail('a failed scan left Up to date on the card');
    await waitTooltip(t, 'Cloud Backup');

    // The next scan that works says so again.
    t.clearScenario();
    await t.eval(`window.electronAPI.refreshChanges(${docsId})`);
    await waitCard(t, docsId, 'Up to date', 'ok');
    await waitTooltip(t, 'All folders up to date');
  },
};
