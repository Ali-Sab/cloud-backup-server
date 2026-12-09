'use strict';

// Auto-backup: the main scheduler uploads from any screen, a subfolder, after the
// folder view closes, twice for a mid-run rewrite, keeps a skipped file local,
// and joins a manual Backup instead of scanning a second time.

const sha256 = require('../../sha256');

const DASH_TEXT = 'Written from the dashboard.\n';
const SUB_TEXT = 'Written in a subfolder.\n';
const LEAVE_TEXT = 'Written just before leaving the folder.\n';
const FIRST_TEXT = 'First write of the rerun file.\n';
const SECOND_TEXT = 'Second write while the first upload runs.\n';
const SKIP_TEXT = 'This file is skipped in backups.\n';
const SIBLING_TEXT = 'A sibling that must upload.\n';
const DEDUPE_TEXT = 'Written before a manual Backup joins the run.\n';

async function setAutoBackupOn(t) {
  await t.eval("window.electronAPI.setSettings({ autoBackup: true })");
  await t.waitFor(async () => {
    const state = await t.getAppState();
    return !!(state && state.ok && state.data && state.data.autoBackup === true);
  }, 'autoBackup true', 10000);
}

/** Polls the server until the file has at least `count` versions. */
function waitVersions(t, folderId, name, count, timeoutMs = 30000) {
  return t.waitFor(async () => {
    const res = await t.fileResponse(folderId, name);
    const versions = (res.body && res.body.versions) || [];
    return res.status === 200 && versions.length >= count ? res.body : null;
  }, count + ' version(s) of ' + name, timeoutMs);
}

async function openFolder(t, folderId) {
  await t.openFolderCard(folderId);
  await t.wait("document.querySelector('#backup-now-btn')");
}

async function backToDashboard(t) {
  await t.click('#all-folders-btn');
  await t.wait("document.querySelector('.folder-card')");
}

module.exports = {
  name: 'auto-backup',
  timeoutMs: 240000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await setAutoBackupOn(t);

    // (a) A write with no folder open is still uploaded.
    t.writeLocal('auto-dash.txt', DASH_TEXT);
    await waitVersions(t, folderId, 'auto-dash.txt', 1);
    await t.waitFor(() => {
      const index = t.index(folderId);
      return !!(index && index.entries && index.entries['auto-dash.txt']);
    }, 'auto-dash.txt in the engine index');

    // (b) A nested file is covered by the recursive watch.
    t.writeLocal('notes/auto-sub.txt', SUB_TEXT);
    await waitVersions(t, folderId, 'notes/auto-sub.txt', 1);

    // (c) Leaving the folder view before the debounce must not cancel the run.
    await openFolder(t, folderId);
    t.writeLocal('auto-leave.txt', LEAVE_TEXT);
    await backToDashboard(t);
    await waitVersions(t, folderId, 'auto-leave.txt', 1);

    // (d) A rewrite during the upload becomes a second version.
    // The delay holds the first PUT open. The scenario hit proves the server has
    // the first body, so the rewrite cannot race the engine's per-file re-stat.
    t.writeScenario([{
      match: { route: 'put-file-content', path: 'auto-rerun.txt' },
      action: { type: 'delay', ms: 8000 },
    }]);
    t.writeLocal('auto-rerun.txt', FIRST_TEXT);
    await t.waitFor(() => t.scenarioHit(), 'the first upload to reach the server', 20000);
    const rewriteAt = Date.now();
    t.writeLocal('auto-rerun.txt', SECOND_TEXT);
    const rerun = await waitVersions(t, folderId, 'auto-rerun.txt', 2);
    if (rerun.versions.length !== 2) {
      t.fail('auto-rerun.txt has ' + rerun.versions.length + ' versions, expected 2');
    }
    const shas = rerun.versions.map((v) => v.sha256);
    if (shas.indexOf(sha256(FIRST_TEXT)) === -1) {
      t.fail('auto-rerun.txt has no version of the first write');
    }
    if (rerun.versions[0].sha256 !== sha256(SECOND_TEXT)) {
      t.fail('auto-rerun.txt newest sha is ' + rerun.versions[0].sha256);
    }
    // The record must be from the rerun, not the first (delayed) run.
    await t.waitFor(async () => {
      const state = await t.getSchedulerState();
      if (!state || !state.ok) return false;
      const record = state.data.states && state.data.states[folderId];
      return !!(record && record.state === 'done' && record.at >= rewriteAt
        && state.data.running.indexOf(folderId) === -1);
    }, 'a fresh done run after the rewrite', 30000);

    // (e) A skipped file stays local while a sibling uploads in the same run.
    await t.eval(`window.electronAPI.setSkipFile(${folderId}, 'auto-skip.txt', true)`);
    t.writeLocal('auto-skip.txt', SKIP_TEXT);
    t.writeLocal('auto-sibling.txt', SIBLING_TEXT);
    await waitVersions(t, folderId, 'auto-sibling.txt', 1);
    await t.waitFor(async () => {
      const state = await t.getSchedulerState();
      const record = state && state.ok && state.data.states && state.data.states[folderId];
      return !!(record && record.state === 'done');
    }, 'a finished scheduler run', 15000);
    const skipped = await t.fileResponse(folderId, 'auto-skip.txt');
    if (skipped.status !== 404) {
      t.fail('skipped auto-skip.txt answered ' + skipped.status + ', expected 404');
    }

    // (f) A manual Backup during an auto run joins it: one scan, one version.
    // The delay keeps the auto run open long enough for the click to overlap it.
    t.writeScenario([{
      match: { route: 'put-file-content', path: 'auto-dedupe.txt' },
      action: { type: 'delay', ms: 8000 },
    }]);
    await openFolder(t, folderId);
    await t.eval(`(() => {
      window.__autoScans = 0;
      window.electronAPI.onBackupProgress((e) => {
        if (e && e.folderId === ${folderId} && e.phase === 'scanning') window.__autoScans += 1;
      });
      return true;
    })()`);
    t.writeLocal('auto-dedupe.txt', DEDUPE_TEXT);
    await t.waitFor(async () => {
      const state = await t.getSchedulerState();
      return !!(state && state.ok && state.data.running.indexOf(folderId) !== -1);
    }, 'the auto run before the manual click', 15000);
    await t.click('#backup-now-btn');
    await waitVersions(t, folderId, 'auto-dedupe.txt', 1);
    await t.wait("(() => { const b = document.getElementById('backup-now-btn'); return b && !b.disabled; })()", 30000);
    const scans = await t.eval('window.__autoScans');
    if (scans !== 1) t.fail('manual Backup made ' + scans + ' scanning runs, expected 1');
  },
};
