'use strict';

// A stand-in updater for the desktop harness.
//
// It has the same API as createUpdater, so run.js can pass it to the app
// through updaterFactory. It never touches the network or the real updater.

/**
 * Creates the fake updater.
 * Options:
 * - root: the harness data directory; files the fake writes go here.
 * - send: sends an event to the renderer.
 * - fs, path: injected so a flow can control the files it writes.
 * - version: the version the fake offers.
 *
 * A flow can change the offer with <root>/update-offer.json {version?, canInstall?}.
 * Each check writes the number of checks to <root>/update-checks.json.
 *
 * Returns { state, check, download, install, updateNow, openReleasePage, start, stop }.
 */
function createFakeUpdater({
  root, send = () => {}, fs = require('fs'), path = require('path'), version = '9.9.9',
} = {}) {
  // The version already installed, distinct from the one offered, as on a real
  // update, so a flow proves the title shows the installed version.
  const INSTALLED_VERSION = '0.1.0';
  // A check is allowed from these phases only, as in the real updater.
  const CHECKABLE = new Set(['idle', 'available', 'not-available', 'error']);
  const current = {
    phase: 'idle', version: null, percent: null, errorCode: null,
    canInstall: true, currentVersion: INSTALLED_VERSION,
  };

  let checks = 0;
  // Set by updateNow: the next offer downloads, and the download installs.
  let installWhenReady = false;

  function readOffer() {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, 'update-offer.json'), 'utf8'));
    } catch {
      return {};
    }
  }

  /** The state, always a frozen copy. */
  function state() {
    return Object.freeze({ ...current });
  }

  /** One transition, sent to the renderer as a frozen copy. */
  function set(patch) {
    Object.assign(current, patch);
    send('update-state', Object.freeze({ ...current }));
  }

  function runCheck() {
    if (!CHECKABLE.has(current.phase)) return;
    const offer = readOffer();
    checks += 1;
    fs.writeFileSync(path.join(root, 'update-checks.json'), JSON.stringify({ count: checks }));
    set({ phase: 'checking', errorCode: null });
    setTimeout(() => {
      set({
        phase: 'available', version: offer.version || version,
        canInstall: offer.canInstall !== false, percent: null, errorCode: null,
      });
      if (installWhenReady) download();
    }, 300);
  }

  function check() {
    if (!CHECKABLE.has(current.phase)) return state();
    installWhenReady = false;
    runCheck();
    return state();
  }

  function download() {
    if (current.phase !== 'available' || !current.canInstall) return state();
    set({ phase: 'downloading', percent: 0, errorCode: null });
    setTimeout(() => set({ percent: 50 }), 200);
    setTimeout(() => {
      set({ phase: 'downloaded', percent: 100, errorCode: null });
      if (installWhenReady) {
        installWhenReady = false;
        install();
      }
    }, 400);
    return state();
  }

  function install() {
    // Install only a completed download this platform allows, as the real updater does.
    if (current.phase !== 'downloaded' || !current.canInstall) return state();
    fs.writeFileSync(path.join(root, 'update-install.json'),
      JSON.stringify({ installed: current.version }));
    return state();
  }

  function updateNow() {
    if (!current.canInstall) return openReleasePage();
    if (current.phase === 'downloaded') return install();
    installWhenReady = true;
    runCheck();
    return state();
  }

  function openReleasePage() {
    fs.writeFileSync(path.join(root, 'release-page.json'), JSON.stringify({ opened: true }));
    return state();
  }

  function start() {
    return true;
  }

  function stop() {}

  return { state, check, download, install, updateNow, openReleasePage, start, stop };
}

module.exports = { createFakeUpdater };
