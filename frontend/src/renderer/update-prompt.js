'use strict';

/** The "update available" dialog. */
(function () {
  // The rule of main/updater.js. The renderer cannot require main-process code.
  const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
  const FAILED = 'The update did not download. Try again in Settings, About tab.';

  const DOWNLOADING_HINT = 'Cloud Backup restarts when the download ends. '
    + 'The restart stops any backup or download.';

  // Closes the dialog that is open now, if any.
  let closeCurrent = null;

  function make(tag, text, attrs) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    for (const name of Object.keys(attrs || {})) node.setAttribute(name, attrs[name]);
    return node;
  }

  function button(id, label, extra = '') {
    return make('button', label, { type: 'button', id, class: `modal-action-btn ${extra}`.trim() });
  }

  function isVersion(value) {
    return typeof value === 'string' && VERSION.test(value);
  }

  function show(offer) {
    if (!offer || !isVersion(offer.version)) return;
    if (closeCurrent) closeCurrent();
    const bridge = window.electronAPI;
    const canInstall = offer.canInstall === true;

    const have = offer.currentVersion ? ` You have ${offer.currentVersion}.` : '';
    const ready = (version) => `Cloud Backup ${version} is ready.${have}`;
    const title = make('h3', 'Update available', { id: 'update-dialog-title', class: 'modal-title' });
    const line = make('p', ready(offer.version), { id: 'update-dialog-text' });
    const notes = make('button', "What's new", {
      type: 'button', id: 'update-dialog-notes', class: 'about-notes',
    });
    if (window.Icons) notes.append(window.Icons.icon('external-link', 'sm'));
    const nameNotes = (version) => notes.setAttribute('aria-label', `What's new in version ${version}`);
    nameNotes(offer.version);
    const hint = make('p', canInstall
      ? 'Update downloads it, then restarts Cloud Backup to install. '
        + 'Let any backup or download finish first. The restart stops it.'
      : 'Update opens the download page in your browser.', { class: 'update-dialog-hint' });
    const status = make('p', undefined, { id: 'update-dialog-status', role: 'status' });
    const update = button('update-dialog-update', 'Update', 'btn-primary');
    const later = button('update-dialog-later', 'Remind me later');
    const never = button('update-dialog-never', "Don't ask again");
    const close = button('update-dialog-close', 'Hide');
    close.hidden = true;
    const actions = make('div', undefined, { class: 'update-dialog-actions' });
    actions.append(update, later, never, close);
    const dialog = make('dialog', undefined, {
      id: 'update-dialog', class: 'update-dialog', 'aria-labelledby': 'update-dialog-title',
    });
    dialog.append(title, line, notes, hint, status, actions);

    let answered = false;
    // True while the download that "Update" started can still fail.
    let running = false;
    let unsubscribe = null;

    function unfollow() {
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
    }

    // A download that is hidden still installs: the main process owns it.
    // The state is still followed, so that a failure is not silent.
    function dismiss() {
      if (!running) unfollow();
      dialog.remove();
      if (closeCurrent === dismiss) closeCurrent = null;
    }

    async function decline(choice) {
      dismiss();
      await window.UI.call(() => bridge.answerUpdatePrompt(choice), 'Could not save the choice.');
    }

    // "Not now" at the quit warning: the download stays ready, and nothing restarts.
    function renderDeferred() {
      status.textContent = 'The update is ready. Install it in Settings, About tab.';
      hint.hidden = true;
      running = false;
      close.textContent = 'Close';
      if (close.hidden) {
        close.hidden = false;
        close.focus();
      }
    }

    function render(state) {
      if (state && state.phase === 'downloaded' && state.deferred === true) {
        renderDeferred();
        return;
      }
      const phase = state && state.phase;
      const progress = {
        checking: 'Checking for the update…',
        available: 'Starting the download…',
        downloading: `Downloading… ${(state && state.percent) || 0}%`,
      }[phase];
      const gone = phase === 'not-available';
      const failed = !progress && !gone && phase !== 'downloaded';
      if (progress) status.textContent = progress;
      else if (phase === 'downloaded') status.textContent = 'Restarting to install…';
      else status.textContent = gone ? 'No update is available now.' : FAILED;
      // "Update" installs what the server has now, which can be newer than the offer.
      if (state && isVersion(state.version)) {
        line.textContent = ready(state.version);
        nameNotes(state.version);
      }
      line.hidden = gone;
      notes.hidden = gone || failed;
      hint.hidden = gone || failed;
      running = !gone && !failed;
      if (running && canInstall) hint.textContent = DOWNLOADING_HINT;
      close.textContent = running ? 'Hide' : 'Close';
      if (close.hidden) {
        close.hidden = false;
        close.focus();
      }
    }

    function follow(state) {
      if (dialog.isConnected) {
        render(state);
        return;
      }
      if (state.phase === 'error') window.UI.toast(FAILED, 'error');
      // The download ended, so a later state is not about it.
      if (['error', 'not-available', 'idle'].includes(state.phase) || state.deferred === true) unfollow();
    }

    async function accept() {
      answered = true;
      running = true;
      for (const btn of [update, later, never]) {
        btn.disabled = true;
        btn.hidden = true;
      }
      // Subscribed before the answer, so no state is missed.
      unsubscribe = bridge.onUpdateState(follow);
      const r = await bridge.answerUpdatePrompt('update');
      if (!canInstall && r.ok) {
        unfollow();
        dismiss();
      } else if (dialog.isConnected) {
        // "available" in the reply means that nothing started: main had no offer.
        render(r.ok && r.data && r.data.phase !== 'available' ? r.data : null);
      }
    }

    notes.addEventListener('click', () => {
      window.UI.call(() => bridge.openReleaseNotes(), 'Could not open the link.');
    });
    update.addEventListener('click', accept);
    later.addEventListener('click', () => decline('later'));
    never.addEventListener('click', () => decline('never'));
    close.addEventListener('click', dismiss);
    // A modal below must not react to keys typed here.
    dialog.addEventListener('keydown', (event) => event.stopPropagation());
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (answered) dismiss();
      else decline('later');
    });

    closeCurrent = dismiss;
    document.body.append(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    update.focus();
  }

  async function init() {
    const bridge = window.electronAPI;
    if (!bridge || typeof bridge.getUpdatePrompt !== 'function') return;
    bridge.onUpdatePrompt(show);
    // The sign-in card must not be under a modal, and main drops the offer.
    bridge.onAuthExpired(() => { if (closeCurrent) closeCurrent(); });
    const r = await bridge.getUpdatePrompt();
    if (r.ok && r.data) show(r.data);
  }

  window.UpdatePrompt = { init };
}());
