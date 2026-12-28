'use strict';

/**
 * The "update available" question for the main process: when to check, when to
 * ask, and what each answer does.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEDULE = Object.freeze({ firstDelayMs: 5000, tickMs: 60000, everyMs: 3600000 });

/**
 * Returns { start, stop, onState(state), pending(), answer(choice) }.
 * choice is 'update', 'later' or 'never'.
 * An offer is { version, currentVersion, canInstall }.
 * The prefs are { skip: string|null, later: { version, at }|null }.
 */
function createUpdatePrompt({
  updater, isSignedIn, getPrefs, setPrefs, send = () => {}, now = Date.now,
  schedule = SCHEDULE, remindMs = DAY_MS, log = console,
}) {
  let offer = null;
  // True while the check that is running is our own. A manual check never asks.
  let auto = false;
  let lastCheck = null;
  let firstTimer = null;
  let tickTimer = null;

  // The next tick after a new sign-in checks at once.
  function dropSignedOut() {
    offer = null;
    lastCheck = null;
  }

  function tick() {
    const { phase } = updater.state();
    if (phase === 'unsupported') return;
    if (!isSignedIn()) {
      dropSignedOut();
      auto = false;
      return;
    }
    // No checks while a question is open.
    if (offer) return;
    if (lastCheck !== null && now() - lastCheck < schedule.everyMs) return;
    if (!['idle', 'available', 'not-available', 'error'].includes(phase)) return;
    lastCheck = now();
    // Set before the check: its states can arrive inside the call.
    auto = true;
    updater.check();
  }

  function safeTick() {
    try {
      tick();
    } catch (err) {
      log.error('[update-prompt] check failed');
    }
  }

  function onState(state) {
    if (!auto || state.phase === 'checking') return;
    auto = false;
    if (!isSignedIn()) return;
    const { phase, version, currentVersion, canInstall } = state;
    if (phase !== 'available' || !version) return;
    const { skip, later } = getPrefs();
    if (skip === version) return;
    if (later && later.version === version && now() < later.at) return;
    offer = { version, currentVersion, canInstall };
    send('update-prompt', offer);
  }

  /** Signed out, it also drops the offer: a quick new sign-in can come before the next tick. */
  function pending() {
    if (!isSignedIn()) dropSignedOut();
    if (!offer) return null;
    const state = updater.state();
    return state.phase === 'available' && state.version === offer.version ? offer : null;
  }

  function answer(choice) {
    if (!offer) return updater.state();
    const { version } = offer;
    offer = null;
    try {
      // "Update" also snoozes: a Mac user, or a cancelled installer, is not asked again today.
      setPrefs(choice === 'never'
        ? { skip: version, later: null }
        : { skip: getPrefs().skip, later: { version, at: now() + remindMs } });
    } catch (err) {
      // A fixed line: the error can hold a path.
      log.error('[update-prompt] could not save the choice');
    }
    return choice === 'update' ? updater.updateNow() : updater.state();
  }

  function stop() {
    clearTimeout(firstTimer);
    clearInterval(tickTimer);
  }

  function start() {
    if (!schedule) return;
    firstTimer = setTimeout(safeTick, schedule.firstDelayMs);
    tickTimer = setInterval(safeTick, schedule.tickMs);
    for (const timer of [firstTimer, tickTimer]) {
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
  }

  return { start, stop, onState, pending, answer };
}

module.exports = { createUpdatePrompt, DAY_MS, SCHEDULE };
