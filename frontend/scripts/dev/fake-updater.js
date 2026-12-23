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
 * Returns { state, check, download, install, openReleasePage, start, stop }.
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

  /** The state, always a frozen copy. */
  function state() {
    return Object.freeze({ ...current });
  }

  /** One transition, sent to the renderer as a frozen copy. */
  function set(patch) {
    Object.assign(current, patch);
    send('update-state', Object.freeze({ ...current }));
  }

  function check() {
    if (!CHECKABLE.has(current.phase)) return state();
    set({ phase: 'checking', errorCode: null });
    setTimeout(() => set({
      phase: 'available', version, percent: null, errorCode: null,
    }), 300);
    return state();
  }

  function download() {
    if (current.phase !== 'available' || !current.canInstall) return state();
    set({ phase: 'downloading', percent: 0, errorCode: null });
    setTimeout(() => set({ percent: 50 }), 200);
    setTimeout(() => set({
      phase: 'downloaded', version, percent: 100, errorCode: null,
    }), 400);
    return state();
  }

  function install() {
    // Install only a completed download this platform allows, as the real updater does.
    if (current.phase !== 'downloaded' || !current.canInstall) return state();
    fs.writeFileSync(path.join(root, 'update-install.json'), JSON.stringify({ installed: version }));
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

  return { state, check, download, install, openReleasePage, start, stop };
}

module.exports = { createFakeUpdater };
