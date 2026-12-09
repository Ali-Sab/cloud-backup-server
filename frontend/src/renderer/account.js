/**
 * Account panel — the signed-in subject, this account's devices, and sign-out.
 *
 * Server data (subject, device names, server URL) is set with textContent only.
 *
 * Exposes: window.Account = { show, hide }
 */

'use strict';

(function () {

  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const HIDE_FOR_ACCOUNT = ['session-status', 'dashboard', 'file-browser', 'history', 'settings'];
  const LOAD_FAILED = 'Could not load devices.';
  const REVOKE_FAILED = 'Could not revoke the device.';
  const CONFIRM_WORD = 'DELETE ALL';
  const DELETE_FAILED = 'Could not delete server data. Nothing was deleted.';
  const NOTHING_LEFT = 'There is no live server data to delete.';
  const UNCONFIRMED = 'Could not confirm the delete. Check the server before retrying.';
  const DELETED = 'All your server data moved to the server bin.';
  const DELETED_UNLINK_FAILED =
    'All your server data moved to the server bin, but a folder link on this PC could not be removed.';
  const NOTHING_LEFT_STATE = 'No live server data — nothing to delete.';
  const COPY_DONE = 'Server page link copied.';
  const COPY_FAILED = 'Could not copy the server page link.';

  let _returnToFiles = false;

  function make(tag, text, attrs) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    for (const name of Object.keys(attrs || {})) node.setAttribute(name, attrs[name]);
    return node;
  }

  function action(label, onClick, attrs) {
    const btn = make('button', label, attrs);
    btn.addEventListener('click', onClick);
    return btn;
  }

  /** Auth failures: the sign-in card, or the check message. Other errors return false. */
  function handleAuthError(err) {
    if (err.name === 'AuthExpiredError') {
      window.Auth.checkSession();
      return true;
    }
    if (err.message === 'auth_check_unavailable') {
      window.UI.toast(window.AUTH_CHECK_MESSAGE, 'error');
      return true;
    }
    return false;
  }

  async function loadDevices(list) {
    list.textContent = '';
    list.appendChild(make('p', 'Loading devices…', { class: 'account-note' }));

    let devices;
    try {
      const resp = await window.API.getDevices();
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      devices = (await resp.json()).devices || [];
    } catch (err) {
      list.textContent = '';
      if (!handleAuthError(err)) list.appendChild(make('p', LOAD_FAILED, { class: 'account-note' }));
      return;
    }

    list.textContent = '';
    if (devices.length === 0) {
      list.appendChild(make('p', 'No devices.', { class: 'account-note' }));
      return;
    }

    const ul = make('ul', undefined, { class: 'device-list' });
    for (const d of devices) {
      const li = make('li', undefined, { class: 'device-item list-row' });
      li.appendChild(make('span', d.device_name, { class: 'device-name' }));
      if (d.current) {
        li.appendChild(make('span', 'This device', { class: 'device-current' }));
      }
      li.appendChild(make('span',
        'Last used ' + window.DateFormat.formatDateTime(d.last_used_at),
        { class: 'device-meta' }));
      if (!d.current) {
        li.appendChild(action('Revoke', function () { revoke(d, list); },
          { 'aria-label': 'Revoke ' + d.device_name, class: 'btn-secondary' }));
      }
      ul.appendChild(li);
    }
    list.appendChild(ul);
  }

  async function revoke(device, list) {
    if (!window.confirm('Revoke "' + device.device_name + '"? That computer must sign in again.')) return;
    try {
      const resp = await window.API.revokeDevice(device.id);
      if (!resp.ok) {
        window.UI.toast(REVOKE_FAILED, 'error');
        return;
      }
    } catch (err) {
      if (!handleAuthError(err)) window.UI.toast(REVOKE_FAILED, 'error');
      return;
    }
    loadDevices(list);
  }

  // A confirm modal, the same shape as the one in dashboard.js. Kept local:
  // a shared module would move dashboard.js and its Jest harness for no
  // behaviour change; extract when a third copy appears.
  function makeModal(titleText, labelId, canClose) {
    const overlay = make('div', undefined, { class: 'modal-overlay modal-overlay--confirm' });

    const card = make('div', undefined, { class: 'modal-card', role: 'dialog' });
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', labelId);

    const header = make('div', undefined, { class: 'modal-header' });
    const titleEl = make('h3', titleText, { class: 'modal-title', id: labelId });
    header.appendChild(titleEl);

    const body = make('div', undefined, { class: 'modal-body' });
    const actions = make('div', undefined, { class: 'modal-actions' });

    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    function close() {
      document.removeEventListener('keydown', overlay._keyHandler);
      overlay.remove();
    }

    overlay._keyHandler = function (e) {
      if (e.key === 'Escape') {
        if (!canClose || canClose()) close();
      }
      if (e.key === 'Tab') {
        const focusable = Array.from(card.querySelectorAll(
          'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ));
        if (focusable.length === 0) { e.preventDefault(); return; }
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', overlay._keyHandler);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay && (!canClose || canClose())) close();
    });
    requestAnimationFrame(function () { overlay.classList.add('modal-visible'); });

    return { overlay, card, body, actions, close };
  }

  /** Best-effort: drop every folder link on this PC. Local files stay;
   *  only the link config goes. Returns true when a link could not be
   *  removed — a failed link read counts, because the link state is then
   *  unknown. Object.keys gives strings; the unlink IPC takes a number,
   *  so each id is converted with Number(). */
  async function unlinkLinkedFolders() {
    let ids;
    try {
      const r = await window.electronAPI.getFolderLinks();
      if (!r || !r.ok) return true;
      ids = Object.keys(r.data.links || {});
    } catch {
      return true;
    }
    let failed = false;
    for (const id of ids) {
      try {
        const r = await window.electronAPI.unlinkFolder(Number(id));
        if (!r || !r.ok) failed = true;
      } catch {
        failed = true;
      }
    }
    return failed;
  }

  /** After a delete request that did not clearly succeed, read the live
   *  folder list to learn what happened: 'committed' (200 with no live
   *  folder), 'kept' (200 with live folders) or 'unknown' (the read
   *  failed). Auth errors propagate — the sign-in card must not appear
   *  under the destructive modal. */
  async function reconcileAfterDelete() {
    const resp = await window.API.getFolders();
    if (!resp.ok) return 'unknown';
    const data = await resp.json();
    return (data.folders || []).length === 0 ? 'committed' : 'kept';
  }

  function showDeleteAllDataModal(onDeleted) {
    // busy keeps the modal open and the controls still while the request
    // or a reconcile read is in flight.
    let busy = false;
    const modal = makeModal('Delete all server data?', 'del-all-title', () => !busy);
    modal.overlay.classList.add('account-delete-modal');
    modal.body.appendChild(make('p',
      'Every folder and every file in your account moves to the server bin. '
      + 'The server deletes binned data after 90 days.'));
    modal.body.appendChild(make('p',
      'Files on this PC are not touched. Folder links on this PC are removed. '
      + 'Your account and other devices stay.'));
    const instruction = make('p', 'Type ');
    instruction.appendChild(make('strong', CONFIRM_WORD));
    instruction.appendChild(document.createTextNode(' in capitals, exactly.'));
    modal.body.appendChild(instruction);

    const input = make('input', undefined, {
      type: 'text', class: 'account-delete-input', placeholder: CONFIRM_WORD,
      'aria-label': 'Type ' + CONFIRM_WORD + ' to confirm',
    });
    modal.body.appendChild(input);
    const hint = make('p', '', { class: 'account-delete-hint', 'aria-live': 'polite' });
    modal.body.appendChild(hint);

    const deleteBtn = make('button', 'Delete all server data', {
      class: 'modal-action-btn modal-action-danger', type: 'button',
    });
    deleteBtn.disabled = true;
    const cancelBtn = make('button', 'Cancel', { class: 'modal-action-btn', type: 'button' });

    function matches() {
      const value = input.value.trim();
      const ok = value === CONFIRM_WORD;
      deleteBtn.disabled = busy || !ok;
      hint.textContent = (!ok && value !== '') ? 'The word must match exactly.' : '';
      return ok;
    }
    function setBusy(value) {
      busy = value;
      deleteBtn.textContent = busy ? 'Deleting…' : 'Delete all server data';
      deleteBtn.classList.toggle('is-busy', busy);
      if (busy) deleteBtn.setAttribute('aria-busy', 'true');
      else deleteBtn.removeAttribute('aria-busy');
      cancelBtn.disabled = busy;
      matches();
    }
    input.addEventListener('input', matches);
    input.addEventListener('change', matches);
    input.addEventListener('keyup', matches);

    /** The delete is done (the server confirmed it, or a read shows no
     *  live folder): close, unlink this PC's links, toast the outcome. */
    async function finishDeleted() {
      modal.close();
      if (onDeleted) onDeleted();
      const unlinkFailed = await unlinkLinkedFolders();
      window.UI.toast(unlinkFailed ? DELETED_UNLINK_FAILED : DELETED,
        unlinkFailed ? 'error' : 'success');
    }

    /** Terminal failure: say only what is known and keep the modal open,
     *  so the same modal can retry. */
    function failOpen(message) {
      window.UI.toast(message, 'error');
      setBusy(false);
    }

    /** Reads the server after an unclear delete. Returns 'committed',
     *  'kept' or 'unknown'; null when auth expired (the modal is closed
     *  and the auth flow owns the screen). */
    async function reconcile() {
      try {
        return await reconcileAfterDelete();
      } catch (err) {
        if (handleAuthError(err)) {
          modal.close();
          return null;
        }
        return 'unknown';
      }
    }

    cancelBtn.addEventListener('click', modal.close);
    deleteBtn.addEventListener('click', async function () {
      if (deleteBtn.disabled) return;
      setBusy(true);
      let resp = null;
      let answered = false;
      try {
        // The typed word, trimmed, goes to the server; the server is the
        // gate (400 'confirm does not match', Go-pinned).
        resp = await window.API.deleteAccountData(input.value.trim());
        answered = true;
      } catch (err) {
        // Auth failures: the sign-in card must not sit under a
        // destructive overlay, so close and let the auth flow own the
        // screen.
        if (handleAuthError(err)) {
          modal.close();
          return;
        }
      }
      if (answered && resp.ok) {
        // A 2xx is only proof when the body names the account-wide move.
        let body = null;
        try { body = await resp.json(); } catch { body = null; }
        const confirmed = !!body && body.kind === 'all' && typeof body.trash_id === 'number';
        if (confirmed) {
          await finishDeleted();
          return;
        }
        // A 2xx without the expected body is unconfirmed: read the server,
        // but never unlink or claim the delete.
        const state = await reconcile();
        if (state === null) return;
        failOpen(UNCONFIRMED);
        return;
      }
      if (answered && resp.status === 404) {
        // Ambiguous: no live folder, or an old server without the route.
        // Only a read that shows no live folder licenses the claim.
        const state = await reconcile();
        if (state === null) return;
        if (state === 'committed') {
          window.UI.toast(NOTHING_LEFT, 'info');
          modal.close();
          if (onDeleted) onDeleted();
          return;
        }
        failOpen(UNCONFIRMED);
        return;
      }
      // A refused answer (400/500) or a lost request: the outcome is
      // unknown until the server is read.
      const state = await reconcile();
      if (state === null) return;
      if (state === 'committed') {
        // The delete committed before the answer was lost.
        await finishDeleted();
        return;
      }
      if (answered && state === 'kept') {
        // The server answered this request and every folder is still
        // live, so the delete provably did not run.
        failOpen(DELETE_FAILED);
        return;
      }
      // A lost request is never proof: the server may still be running
      // it, so the folder list is not evidence against a later commit.
      failOpen(UNCONFIRMED);
    });

    modal.actions.appendChild(deleteBtn);
    modal.actions.appendChild(cancelBtn);
    input.focus();
  }

  async function show(subject) {
    _returnToFiles = !document.getElementById('file-browser').classList.contains('hidden');
    for (const id of HIDE_FOR_ACCOUNT) document.getElementById(id).classList.add('hidden');
    const root = document.getElementById('account');
    root.textContent = '';
    root.classList.remove('hidden');

    const panel = make('div', undefined, { class: 'account-panel' });

    const header = make('div', undefined, { class: 'view-header account-panel-header' });
    header.appendChild(action('Back', hide, { class: 'view-back-btn', 'aria-label': 'Back' }));
    header.appendChild(make('h2', 'Account', { class: 'view-title' }));
    panel.appendChild(header);

    const signedIn = make('section', undefined, { class: 'account-section' });
    const info = make('div', undefined, { class: 'account-info-row' });
    info.appendChild(make('span', 'Signed in as ', { class: 'account-info-label' }));
    info.appendChild(make('span', subject, { class: 'account-info-value' }));
    signedIn.appendChild(info);
    panel.appendChild(signedIn);

    const devices = make('section', undefined, { class: 'account-section' });
    devices.appendChild(make('h3', 'Devices', { class: 'account-section-title' }));
    const list = make('div', undefined, { class: 'device-section' });
    devices.appendChild(list);
    panel.appendChild(devices);

    const serverData = make('section', undefined, { class: 'account-section' });
    serverData.appendChild(make('h3', 'Server data', { class: 'account-section-title' }));
    const description = make('p',
      'Every folder and every file in your account goes to the server bin. Files on this PC stay.',
      { class: 'account-note account-describe-note' });
    serverData.appendChild(description);

    const emptyNote = make('p', NOTHING_LEFT_STATE,
      { class: 'account-note account-empty-note hidden' });
    serverData.appendChild(emptyNote);

    const deleteBtn = action('Delete all server data…', function () {
      showDeleteAllDataModal(function () { setServerDataEmpty(true); });
    }, { class: 'btn-danger', id: 'delete-server-data-btn' });
    serverData.appendChild(deleteBtn);

    /** The account has no live folders: say so and disable the action.
     *  A later non-empty read restores the description and the action. */
    function setServerDataEmpty(empty) {
      deleteBtn.disabled = empty;
      emptyNote.classList.toggle('hidden', !empty);
      description.classList.toggle('hidden', empty);
    }

    // A failed read must leave the action available: never claim the
    // account is empty on an error. An auth error still has to reach the
    // sign-in flow.
    async function refreshServerDataState() {
      try {
        const resp = await window.API.getFolders();
        if (!resp.ok) return;
        const data = await resp.json();
        setServerDataEmpty((data.folders || []).length === 0);
      } catch (err) {
        handleAuthError(err);
      }
    }

    const serverNote = make('p', undefined, { class: 'account-note' });
    serverData.appendChild(serverNote);
    const copyBtn = action('Copy server page link', function () { copyServerPage(); },
      { class: 'btn-secondary account-copy-link hidden', id: 'copy-server-link-btn' });
    serverData.appendChild(copyBtn);
    let serverPageUrl = null;

    async function copyServerPage() {
      if (!serverPageUrl) return;
      try {
        if (!navigator.clipboard) throw new Error('no clipboard');
        await navigator.clipboard.writeText(serverPageUrl);
        window.UI.toast(COPY_DONE, 'success');
      } catch {
        window.UI.toast(COPY_FAILED, 'error');
      }
    }

    panel.appendChild(serverData);

    const actions = make('div', undefined, { class: 'account-actions' });
    actions.appendChild(action('Sign out', function () { window.Auth.signOut(); },
      { class: 'btn-secondary' }));
    panel.appendChild(actions);

    root.appendChild(panel);

    try {
      const state = await window.electronAPI.getAppState();
      if (state.ok && state.data.serverUrl) {
        serverPageUrl = state.data.serverUrl + '/backup/';
        serverNote.textContent = 'To restore binned data, use the web page at '
          + serverPageUrl + '.';
        copyBtn.classList.remove('hidden');
      }
    } catch (err) {
      // Leave the note empty. The rest of the panel still works.
    }

    refreshServerDataState();
    loadDevices(list);
  }

  function hide() {
    document.getElementById('account').classList.add('hidden');
    const cur = window.Files.getCurrent();
    if (_returnToFiles && cur.folderId != null) {
      window.Files.show(cur.folderId, cur.folderPath, cur.folderName);
    } else {
      window.Dashboard.show();
    }
  }

  window.Account = { show, hide };

}());
