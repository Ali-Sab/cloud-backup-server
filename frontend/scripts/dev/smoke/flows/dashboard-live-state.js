'use strict';

// Dashboard live state: every card shows the scheduler's own record for that
// folder — waiting, running with real counts, failed with a retry time — and
// hides the line once the run is done (the stats row already says the last
// successful backup). A third seeded folder parks behind the two-slot gate, a terminal
// run reloads the server counts and the missing line, and the tray tooltip
// reports the overall state through the same mapping, including
// "Auto-backup off". Every wait is a poll; no sleeps.

const fs = require('fs');
const path = require('path');

const DOCS_TEXT = 'Written while the dashboard watches.\n';
const PROJECTS_TEXT = 'The second folder reports its own live state.\n';
const HOLD_DOCS_TEXT = 'Holds a scheduler slot open.\n';
const HOLD_PROJECTS_TEXT = 'Holds the second scheduler slot open.\n';
const ERROR_TEXT = 'This upload fails once, so the card shows a retry time.\n';
const THIRD_TEXT = 'The third folder waits for a free slot.\n';
const COUNTS = /^\d+ \/ \d+ uploaded$/;

async function setAutoBackup(t, value) {
  await t.eval('window.electronAPI.setSettings({ autoBackup: ' + value + ' })');
  await t.waitFor(async () => {
    const state = await t.getAppState();
    return !!(state && state.ok && state.data && state.data.autoBackup === value);
  }, 'autoBackup ' + value, 10000);
}

/** Asks the harness to act; the 'tooltip' action is read-only. */
function probe(t, action, nonce) {
  fs.writeFileSync(path.join(t.root, 'tray-probe.json'), JSON.stringify({ action, nonce }));
}

/** The result of one probe, or null until it answers this exact action. */
function probeResult(t, nonce, action) {
  try {
    const result = JSON.parse(fs.readFileSync(path.join(t.root, 'tray-probe-result.json'), 'utf8'));
    // A result from another action must never satisfy this wait.
    return result && result.action === action && String(result.nonce) === String(nonce)
      ? result : null;
  } catch { return null; }
}

async function probeTooltip(t, nonce, expected) {
  probe(t, 'tooltip', nonce);
  const result = await t.waitFor(() => probeResult(t, nonce, 'tooltip'), 'the tooltip probe result', 15000);
  if (result.text !== expected) {
    t.fail('tooltip read ' + JSON.stringify(result.text) + ', expected ' + JSON.stringify(expected));
  }
}

function lineJs(t, folderId) {
  return `(() => {
    const card = ${t.cardJs(folderId)};
    const line = card && card.querySelector('.folder-live-line');
    return line ? line.textContent : null;
  })()`;
}

/** Polls the card's live line until `match` accepts its text. */
async function waitLine(t, folderId, match, what, timeoutMs = 30000) {
  await t.waitFor(async () => {
    const text = await t.eval(lineJs(t, folderId));
    return text !== null && match(text) ? text : null;
  }, 'the ' + what, timeoutMs);
}

/** Polls until the card's live line is hidden (empty text). */
async function waitLineHidden(t, folderId, what, timeoutMs = 30000) {
  await t.waitFor(async () => {
    const text = await t.eval(lineJs(t, folderId));
    return text === '' ? true : null;
  }, 'the ' + what, timeoutMs);
}

/** Polls until the card's status words and tone match. */
async function waitStatus(t, folderId, words, tone, timeoutMs = 30000) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return !!span && span.textContent === ${JSON.stringify(words)}
      && span.dataset.tone === ${JSON.stringify(tone)};
  })()`, timeoutMs);
}

async function waitOverall(t, words, timeoutMs = 30000) {
  await t.wait(`(document.querySelector('#dashboard-overall') || {}).textContent
    === ${JSON.stringify(words)}`, timeoutMs);
}

/** Polls the scheduler snapshot until no run is in flight and every `ids`
 *  folder holds a done record. */
function waitSettled(t, ids, what, timeoutMs = 60000) {
  return t.waitFor(async () => {
    const state = await t.getSchedulerState();
    if (!state || !state.ok || !state.data) return null;
    if ((state.data.running || []).length > 0) return null;
    const states = state.data.states || {};
    return ids.every((id) => states[id] && states[id].state === 'done') ? state.data : null;
  }, what, timeoutMs);
}

module.exports = {
  name: 'dashboard-live-state',
  env: { HARNESS_TRAY_PROBE: '1', HARNESS_THIRD_FOLDER: '1' },
  keepAlive: true,
  timeoutMs: 240000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const docsId = await t.folderId();
    const projectsId = await t.secondFolderId();
    const thirdId = await t.thirdFolderId();

    // The third folder is seeded linked (HARNESS_THIRD_FOLDER=1), so the
    // boot fetch already drew its card; prove the link took.
    await t.wait(`(() => {
      const card = ${t.cardJs(thirdId)};
      return !!(card && card.querySelector('.open-folder-btn'));
    })()`);

    const projectsBefore = await t.folder(projectsId);
    if ((projectsBefore.file_count || 0) !== 0) {
      t.fail('Projects starts with ' + projectsBefore.file_count + ' files, expected 0');
    }
    await setAutoBackup(t, true);

    // The boot catch-up runs every linked folder; it must be over before the
    // delay scenarios can prove they hold both slots.
    await waitSettled(t, [docsId, projectsId, thirdId], 'the boot catch-up to settle');

    for (const id of [docsId, projectsId, thirdId]) await waitStatus(t, id, 'Up to date', 'ok');

    // (a) Running on both first folders at once, with real engine counts.
    t.writeScenario([
      { match: { route: 'put-file-content', path: 'live-docs.txt' }, action: { type: 'delay', ms: 15000 } },
      { match: { route: 'put-file-content', path: 'live-projects.txt' }, action: { type: 'delay', ms: 15000 } },
    ]);
    t.writeLocal('live-docs.txt', DOCS_TEXT);
    t.writeSecondLocal('live-projects.txt', PROJECTS_TEXT);
    // The delay holds the upload, so the engine's real counts are on screen. The
    // status words say "Backing up", so the line holds only the counts.
    await waitLine(t, docsId, (s) => COUNTS.test(s), 'Documents running live line with counts');
    await waitLine(t, projectsId, (s) => COUNTS.test(s), 'Projects running live line with counts');
    await waitStatus(t, docsId, 'Backing up', 'busy');
    await waitStatus(t, projectsId, 'Backing up', 'busy');
    await waitOverall(t, 'Backing up…');
    await t.shot('running-line');
    await probeTooltip(t, 1, 'Backing up 2 folders');

    // (b) Done hides the line; the terminal reload refreshes the server counts.
    t.clearScenario();
    await waitSettled(t, [docsId, projectsId], 'both delayed runs to finish');
    await t.waitFor(async () => {
      const folder = await t.folder(projectsId);
      return folder.file_count === 1 ? folder : null;
    }, 'the server to count 1 file in Projects', 30000);
    await t.waitFor(async () => {
      const stats = await t.eval(`(() => {
        const card = ${t.cardJs(projectsId)};
        const el = card && card.querySelector('.folder-card-stats');
        return el ? el.textContent : null;
      })()`);
      return stats && stats.includes('1 file') ? stats : null;
    }, 'the Projects card to report 1 file', 30000);
    await waitLineHidden(t, docsId, 'Documents live line to hide on done');
    await waitStatus(t, docsId, 'Up to date', 'ok');
    await probeTooltip(t, 2, 'All folders up to date');

    // (c) A deleted local file makes the missing line current after the run.
    const docsBase = await t.folder(docsId);
    t.removeLocal('live-docs.txt');
    const missingExpected = (docsBase.missing_count || 0) + 1;
    await t.waitFor(async () => {
      const folder = await t.folder(docsId);
      return folder.missing_count === missingExpected ? folder : null;
    }, 'the server to count ' + missingExpected + ' missing in Documents', 60000);
    const expectedLabel = missingExpected + ' item'
      + (missingExpected === 1 ? '' : 's') + ' not on this computer';
    await t.wait(`(() => {
      const card = ${t.cardJs(docsId)};
      const control = card && card.querySelector('.folder-attention');
      return !!control && control.textContent === ${JSON.stringify(expectedLabel)};
    })()`, 60000);
    await waitSettled(t, [docsId], 'the missing-file run to settle');

    // (d) Queued: both slots are held, so the third folder waits behind the gate.
    t.writeScenario([
      { match: { route: 'put-file-content', path: 'live-hold-docs.txt' }, action: { type: 'delay', ms: 15000 } },
      { match: { route: 'put-file-content', path: 'live-hold-projects.txt' }, action: { type: 'delay', ms: 15000 } },
    ]);
    t.writeLocal('live-hold-docs.txt', HOLD_DOCS_TEXT);
    t.writeSecondLocal('live-hold-projects.txt', HOLD_PROJECTS_TEXT);
    await waitLine(t, docsId, (s) => COUNTS.test(s), 'Documents holding live line');
    await waitLine(t, projectsId, (s) => COUNTS.test(s), 'Projects holding live line');
    // Both slots are provably busy now; the watcher enqueues this folder
    // behind the gate and the scheduler reports it queued.
    t.writeLocalAt('files3', 'live-queued.txt', THIRD_TEXT);
    await waitStatus(t, thirdId, 'Waiting to back up', 'busy');
    // The line would only repeat the status words.
    await waitLineHidden(t, thirdId, 'Notebook live line to stay hidden while queued');
    await t.shot('queued-line');
    await probeTooltip(t, 3, 'Backing up 2 folders');
    t.clearScenario();
    await t.waitFor(async () => {
      const res = await t.fileResponse(thirdId, 'live-queued.txt');
      return res.status === 200 ? res : null;
    }, 'live-queued.txt to reach Notebook', 60000);
    await waitSettled(t, [docsId, projectsId, thirdId], 'the held runs and the queued folder to finish', 90000);

    // (e) Error: one 500 names a retry time on the card. The tooltip names the
    // folder through the local path segment — the harness links Documents to
    // <root>/files, so the name is 'files', not 'Documents' (config-name
    // decision). The scheduled retry succeeds once the scenario is gone.
    t.writeScenario([
      { match: { route: 'put-file-content', path: 'live-error.txt' },
        action: { type: 'respond', status: 500, error: 'internal error' } },
    ]);
    t.writeLocal('live-error.txt', ERROR_TEXT);
    await waitLine(t, docsId, (s) => /^Retrying at /.test(s),
      'Documents failed live line with a retry time', 60000);
    await waitStatus(t, docsId, 'Backup failed', 'bad');
    await waitOverall(t, '1 folder needs attention');
    await t.shot('error-line');
    await probeTooltip(t, 4, 'Last error in files');
    t.clearScenario();
    await waitSettled(t, [docsId], 'Documents to recover on the scheduled retry', 90000);
    await probeTooltip(t, 5, 'All folders up to date');
    await waitStatus(t, docsId, 'Up to date', 'ok');
    await waitOverall(t, 'All folders up to date');

    // (f) The off setting reads in the tray (Settings stays the only toggle).
    await setAutoBackup(t, false);
    await probeTooltip(t, 6, 'Auto-backup off');
    // The dashboard reads the setting when it is drawn again.
    await t.click('#logo-btn');
    await waitOverall(t, 'Automatic backup is off');
    // Nothing watches the folders now, so no card says "Up to date".
    for (const id of [docsId, projectsId, thirdId]) {
      await t.wait(`(() => {
        const card = ${t.cardJs(id)};
        const span = card && card.querySelector('.folder-card-name-row .folder-status');
        return !!span && /^Checked /.test(span.textContent) && span.dataset.tone === 'info';
      })()`, 30000);
    }
  },
};
