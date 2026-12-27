'use strict';

// Backup status in words. Each folder card says its own state beside the name,
// and one line above the list sums them up. Only a complete backup with no file
// errors counts as a check: a recent upload alone never says "Up to date". The
// main process keeps a failed manual backup while the user moves between views,
// reloads the page or closes the window, also when the server never heard of the
// run. A folder that nothing watches
// (auto-backup off, or not linked) only says when it was checked. The fake
// server starts with Documents (uploaded just now, never checked), Projects
// (nothing) and Notebook (HARNESS_AGED_FOLDER: uploaded 10 days ago).
// Auto-backup is off until the later steps. Every state is checked against the
// last_* fields from the server.

const fs = require('fs');
const path = require('path');

const DAY = 24 * 60 * 60 * 1000;
// This flow runs with automatic backup off, so the overall line says so while a card warns.
const OFF = ' · automatic backup is off';
const STORAGE_FULL = 'Server storage is full. Empty the bin to free space.';
const RECENT_UPLOAD = /^Last upload (just now|1 minute ago|\d+ minutes ago)$/;
const RECENT_CHECK = /^Checked (just now|1 minute ago|\d+ minutes ago)$/;
// The engine reads the folder list first, so one refused read fails one run
// before the server hears of it. The server counts the uses of a rule by its
// content, so each use needs its own `why`.
const unreachable = (why) => [{
  match: { route: 'get-folders' },
  count: 1,
  action: { type: 'respond', status: 500, error: why },
}];

const js = (value) => JSON.stringify(value);

/** The status words, tone and stats text of one card. */
function card(t, folderId) {
  return t.eval(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return card ? {
      words: span ? span.textContent : null,
      tone: span ? span.dataset.tone : null,
      stats: card.querySelector('.folder-card-stats').textContent,
      text: card.textContent,
    } : null;
  })()`);
}

async function waitCard(t, folderId, words, tone) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return !!span && span.textContent === ${js(words)} && span.dataset.tone === ${js(tone)};
  })()`, 30000);
}

/** Polls until the card says words that match, in the given tone. */
async function waitCardLike(t, folderId, pattern, tone) {
  await t.waitFor(async () => {
    const state = await card(t, folderId);
    return state && pattern.test(state.words) && state.tone === tone ? state : null;
  }, 'folder ' + folderId + ' to say ' + pattern + ' (' + tone + ')', 30000);
}

/** Opens a folder and comes back, so that the dashboard is drawn again. */
async function leaveAndReturn(t, folderId) {
  await t.openFolderCard(folderId);
  await t.wait("!document.getElementById('file-browser').classList.contains('hidden')");
  await goHome(t);
}

async function goHome(t) {
  await t.click('#logo-btn');
  await t.wait("!document.getElementById('dashboard').classList.contains('hidden')"
    + " && document.querySelectorAll('.folder-card').length === 3", 30000);
}

async function mustSayFailed(t, folderId, when) {
  const state = await card(t, folderId);
  if (state.words !== 'Backup failed' || state.tone !== 'bad') t.fail(when + ', the card says ' + js(state));
  await waitOverall(t, '1 folder needs attention' + OFF);
}

async function waitOverall(t, words) {
  await t.wait(`(document.querySelector('#dashboard-overall') || {}).textContent === ${js(words)}`, 30000);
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

/** Closes the window and opens a new one with the real tray Open handler. */
async function closeAndReopen(t) {
  await t.closeWindow();
  await t.waitFor(async () => !(await t.pageTargets()).some((target) => target.type === 'page'),
    'the page target to close', 20000);
  fs.writeFileSync(path.join(t.root, 'tray-probe.json'), JSON.stringify({ action: 'open', nonce: 1 }));
  await t.waitFor(async () => {
    try {
      await t.reconnect();
      return await t.wait("document.querySelectorAll('.folder-card').length === 3", 1000) ? true : null;
    } catch {
      return null;
    }
  }, 'the reopened window to show the dashboard', 20000);
}

/** A reload drops the state that only the page holds. */
async function reload(t) {
  await t.eval('window.__before = true; true');
  await t.cdp.send('Page.reload');
  await t.wait("!window.__before && document.querySelectorAll('.folder-card').length === 3", 30000);
}

module.exports = {
  name: 'backup-summary',
  env: { HARNESS_THIRD_FOLDER: '1', HARNESS_AGED_FOLDER: '1', HARNESS_TRAY_PROBE: '1' },
  keepAlive: true,
  timeoutMs: 180000,

  async run(t) {
    await t.wait("document.querySelectorAll('.folder-card').length === 3");
    const docsId = await t.folderId();
    const projectsId = await t.secondFolderId();
    const notebookId = await t.thirdFolderId();

    // --- The seeded server data.
    const docs = await t.folder(docsId);
    const projects = await t.folder(projectsId);
    const notebook = await t.folder(notebookId);
    if (docs.last_checked_at !== null || !(Date.now() - docs.last_backup_at < DAY)) {
      t.fail('Documents is not a recent upload with no check: ' + js(docs));
    }
    if (projects.last_checked_at !== null || projects.last_backup_at !== null) {
      t.fail('Projects is not empty: ' + js(projects));
    }
    const age = Date.now() - notebook.last_backup_at;
    if (notebook.last_checked_at !== null || !(age > 9 * DAY && age < 11 * DAY)) {
      t.fail('Notebook is not 10 days old and unchecked: ' + js(notebook));
    }

    // --- The words of each card and of the overall line.
    await t.wait("document.querySelector('#dashboard-overall')");
    let state = await card(t, docsId);
    if (!RECENT_UPLOAD.test(state.words) || state.tone !== 'info') t.fail('Documents says ' + js(state));
    if (/Up to date|Checked/.test(state.text)) t.fail('an unchecked upload reads ' + js(state.text));
    if (state.stats.includes('Last upload ')) t.fail('Documents says its upload twice: ' + js(state));
    await waitCard(t, projectsId, 'Nothing backed up yet', 'warn');
    await waitCard(t, notebookId, 'Last upload 10 days ago', 'warn');
    await waitOverall(t, '2 folders need attention' + OFF);
    const old = await t.eval("document.querySelectorAll('.folder-health-dot, .folder-freshness-bar').length");
    if (old !== 0) t.fail('the dashboard still has ' + old + ' dots or bars');
    await t.shot('backup-summary-start');

    // --- A full server: the run completes with a file error.
    t.writeLocal('summary-full.txt', 'This upload meets a full server.\n');
    t.writeScenario([{
      match: { route: 'put-file-content', path: 'summary-full.txt' },
      count: 1,
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    }]);
    await backUp(t, docsId);
    await t.waitToast(STORAGE_FULL, 30000);
    await waitCard(t, docsId, 'Backup failed', 'bad');
    await waitOverall(t, '3 folders need attention' + OFF);
    await t.shot('backup-summary-failed');
    await leaveAndReturn(t, docsId);
    await waitCard(t, docsId, 'Backup failed', 'bad');
    await waitOverall(t, '3 folders need attention' + OFF);
    state = await card(t, docsId);
    if (!state.stats.includes('Last upload ')) t.fail('the failed card shows no last upload: ' + js(state.stats));
    const failed = await t.fileResponse(docsId, 'summary-full.txt');
    if (failed.status !== 404) t.fail('the refused file answers ' + failed.status);
    const afterFailure = await t.folder(docsId);
    if (afterFailure.last_checked_at !== null) {
      t.fail('a run with a file error counts as a check: ' + afterFailure.last_checked_at);
    }
    await reload(t);
    await waitCard(t, docsId, 'Backup failed', 'bad');
    await waitOverall(t, '3 folders need attention' + OFF);
    state = await card(t, docsId);
    if (/Up to date|Checked/.test(state.text)) {
      t.fail('after the failed run and a reload, Documents says ' + js(state));
    }

    // --- Good runs are checks. Nothing watches the folders, so none is "Up to date".
    t.clearScenario();
    await backUp(t, docsId);
    await waitChecked(t, docsId, 0);
    await waitCardLike(t, docsId, RECENT_CHECK, 'info');
    state = await card(t, docsId);
    if (state.stats.includes('Last checked ') || state.stats.includes('Checked ')) t.fail('Documents says its check twice: ' + js(state));

    // An empty folder uploads nothing and is still checked.
    await backUp(t, projectsId);
    const checked = await waitChecked(t, projectsId, 0);
    if (checked.last_backup_at !== null) t.fail('Projects uploaded something: ' + js(checked));
    await waitCardLike(t, projectsId, RECENT_CHECK, 'info');
    await waitOverall(t, '1 folder needs attention' + OFF);

    t.writeLocalAt('files3', 'summary-notebook.txt', 'Notebook is backed up again.\n');
    await backUp(t, notebookId);
    await waitChecked(t, notebookId, 0);
    await waitCardLike(t, notebookId, RECENT_CHECK, 'info');
    // Every folder is fine, but the setting is off.
    await waitOverall(t, 'Automatic backup is off');

    // --- A manual run that never reaches the server. The server still holds the
    // last check, so only the app knows that this run failed.
    const before = (await t.folder(docsId)).last_checked_at;
    t.writeScenario(unreachable('dashboard run'));
    await backUp(t, docsId);
    await waitCard(t, docsId, 'Backup failed', 'bad');
    if ((await t.folder(docsId)).last_checked_at !== before) {
      t.fail('the refused run changed the check on the server');
    }
    await leaveAndReturn(t, docsId);
    await mustSayFailed(t, docsId, 'after a failed run and a visit to the folder');
    state = await card(t, docsId);
    if (!state.stats.includes('Last checked ')) t.fail('the failed card lost its last check: ' + js(state.stats));
    // The server holds a recent check, so a new page can only learn of the
    // failure from the main process.
    await reload(t);
    await mustSayFailed(t, docsId, 'after a failed run and a page reload');
    await closeAndReopen(t);
    await mustSayFailed(t, docsId, 'after a failed run and a new window');
    if ((await t.folder(docsId)).last_checked_at !== before) {
      t.fail('a run reached the server while the card said failed');
    }
    t.clearScenario();
    await backUp(t, docsId);
    await waitCardLike(t, docsId, RECENT_CHECK, 'info');

    // --- The same failure from "Backup Now" in the folder view.
    await t.openFolderCard(docsId);
    await t.waitRow('readme.txt');
    // The folder view reads the folder list too: wait for its statuses first.
    await t.waitRowStatus('readme.txt', 'done', 30000);
    t.writeScenario(unreachable('folder view run'));
    await t.wait("document.getElementById('backup-now-btn') && !document.getElementById('backup-now-btn').disabled");
    await t.click('#backup-now-btn');
    await t.wait("document.getElementById('backup-now-btn').textContent === 'Backup Now'"
      + " && !!document.querySelector('.toast')", 30000);
    t.clearScenario();
    await goHome(t);
    await mustSayFailed(t, docsId, 'after a failed run in the folder view');
    await leaveAndReturn(t, docsId);
    await mustSayFailed(t, docsId, 'after a second visit to the folder');
    await backUp(t, docsId);
    await waitCardLike(t, docsId, RECENT_CHECK, 'info');

    // --- A file whose name the server cannot hold is not backed up.
    t.writeLocal('back\\slash.txt', 'This name cannot go to the server.\n');
    await backUp(t, docsId);
    await t.waitFor(async () => ((await t.folder(docsId)).last_checked_at === null ? true : null),
      'the run with a left-out name to clear the check', 60000);
    await waitCardLike(t, docsId, RECENT_UPLOAD, 'info');
    await leaveAndReturn(t, docsId);
    await waitCardLike(t, docsId, RECENT_UPLOAD, 'info');
    state = await card(t, docsId);
    if (/Up to date|Checked/.test(state.text)) t.fail('with a left-out file, Documents reads ' + js(state.text));
    t.removeLocal('back\\slash.txt');
    await backUp(t, docsId);
    await waitCardLike(t, docsId, RECENT_CHECK, 'info');

    // --- With auto-backup on, all is up to date.
    await t.eval('window.electronAPI.setSettings({ autoBackup: true })');
    await goHome(t);
    for (const id of [docsId, projectsId, notebookId]) await waitCard(t, id, 'Up to date', 'ok');
    await waitOverall(t, 'All folders up to date');
    state = await card(t, docsId);
    if (!state.stats.includes('Last checked ')) t.fail('Documents stats are ' + js(state.stats));
    await t.shot('backup-summary-done');

    // --- A folder that is not linked here is never "Up to date".
    await t.eval(`window.electronAPI.unlinkFolder(${notebookId})`);
    await goHome(t);
    await waitCardLike(t, notebookId, RECENT_CHECK, 'info');
    await waitOverall(t, 'No folder needs attention');

    // --- A list that does not load has no overall line. The dashboard stays
    // drawn: removing a link reloads the list in place.
    // Every read is refused: a rule with no count fires once, and a background
    // backup run can take that one before the dashboard reads the list.
    t.writeScenario([{
      match: { route: 'get-folders' },
      count: 1000,
      action: { type: 'respond', status: 500, error: 'internal error' },
    }]);
    await t.eval(`(${t.cardJs(projectsId)}).querySelector('.remove-folder-btn').click(); true`);
    await t.wait("!!document.querySelector('.modal-overlay')");
    await t.eval(`Array.from(document.querySelectorAll('.modal-action-btn'))
      .find((b) => b.textContent === 'Stop backing up on this PC').click(); true`);
    await t.wait("document.querySelector('#folder-list').textContent.includes('Could not load folders')", 30000);
    const line = await t.eval(`(() => {
      const el = document.querySelector('#dashboard-overall');
      return { text: el.textContent, shown: el.getClientRects().length > 0 };
    })()`);
    if (line.text !== '' || line.shown) t.fail('with no folder list the overall line is ' + js(line));
    t.clearScenario();
  },
};
