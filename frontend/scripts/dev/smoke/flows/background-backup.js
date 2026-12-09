'use strict';

// Background backup: with keepAlive the app must outlive its window. Closing the
// window leaves no page target and the harness process alive, both linked
// folders still upload, the tray Open handler brings the window back, and the
// tray Quit handler ends the process.
//
// The tray icon cannot be shown under xvfb. The flow drives the real Open and
// Quit handlers through HARNESS_TRAY_PROBE, so the code under test is the same
// function the tray menu calls.

const fs = require('fs');
const path = require('path');

const DOCS_TEXT = 'Backed up with no window open.\n';
const PROJECTS_TEXT = 'The second folder also backs up in the background.\n';

async function setAutoBackupOn(t) {
  await t.eval("window.electronAPI.setSettings({ autoBackup: true })");
  await t.waitFor(async () => {
    const state = await t.getAppState();
    return !!(state && state.ok && state.data && state.data.autoBackup === true);
  }, 'autoBackup true', 10000);
}

/** Asks the harness to run one real tray handler. */
function probe(t, action, nonce) {
  fs.writeFileSync(path.join(t.root, 'tray-probe.json'), JSON.stringify({ action, nonce }));
}

function probeResult(t, nonce) {
  try {
    return JSON.parse(fs.readFileSync(path.join(t.root, 'tray-probe-result.json'), 'utf8'));
  } catch {
    return null;
  }
}

function exited(harness) {
  return harness.child.exitCode !== null || harness.child.signalCode !== null;
}

function waitVersions(t, folderId, name, timeoutMs = 30000) {
  return t.waitFor(async () => {
    const res = await t.fileResponse(folderId, name);
    const versions = (res.body && res.body.versions) || [];
    return res.status === 200 && versions.length >= 1 ? res.body : null;
  }, '1 version(s) of ' + name, timeoutMs);
}

module.exports = {
  name: 'background-backup',
  env: { HARNESS_TRAY_PROBE: '1' },
  keepAlive: true,
  timeoutMs: 240000,

  async run(t, harness) {
    await t.wait("document.querySelector('.folder-card')");
    const docsId = await t.folderId();
    const projectsId = await t.secondFolderId();
    await setAutoBackupOn(t);

    await t.closeWindow();

    // The window is gone: no page target. The harness must stay alive; if it
    // exits now, the wait gives it a short window to do so and fails clearly.
    await t.waitFor(async () => {
      const targets = await t.pageTargets();
      return !targets.some((target) => target.type === 'page');
    }, 'the page target to close', 20000);
    const quitEarly = await t.waitFor(
      () => (exited(harness) ? 'exited' : null),
      'the harness to stay alive after its window closed',
      3000,
    ).catch(() => null);
    if (quitEarly) t.fail('the harness quit after its window closed');

    // Both linked folders still upload without a renderer.
    t.writeLocal('background-docs.txt', DOCS_TEXT);
    t.writeSecondLocal('background-projects.txt', PROJECTS_TEXT);
    await waitVersions(t, docsId, 'background-docs.txt');
    await waitVersions(t, projectsId, 'background-projects.txt');

    // Tray Open: the real handler builds a window. The probe result is written
    // before the handler runs, so retry the reconnect until the new page target
    // exists and its dashboard is up.
    probe(t, 'open', 1);
    await t.waitFor(() => probeResult(t, 1), 'the harness to run the tray Open handler', 15000);
    await t.waitFor(async () => {
      try {
        await t.reconnect();
      } catch {
        return null;
      }
      try {
        return await t.wait("document.querySelector('.folder-card')", 1000) ? true : null;
      } catch {
        return null;
      }
    }, 'the reopened window to show the dashboard', 15000);

    // Tray Quit: the real handler ends the app, so the child process exits.
    probe(t, 'quit', 2);
    await t.waitFor(() => probeResult(t, 2), 'the harness to run the tray Quit handler', 15000);
    const outcome = await Promise.race([
      harness.exitPromise.then((result) => ({ result })),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 15000)),
    ]);
    if (outcome.timeout) t.fail('the harness did not exit after the tray Quit handler');
    if (!exited(harness)) t.fail('the harness is still running after the tray Quit handler');
  },
};
