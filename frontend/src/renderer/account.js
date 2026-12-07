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

  let _returnToFiles = false;

  function make(tag, text, attrs) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (node.tagName === 'BUTTON' && typeof window !== 'undefined' && window.UI
      && typeof window.UI.splitIconLabel === 'function') {
      window.UI.splitIconLabel(node);
    }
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
      const li = make('li', undefined, { class: 'device-item' });
      li.appendChild(make('span', d.device_name, { class: 'device-name' }));
      if (d.current) {
        li.appendChild(make('span', 'This device', { class: 'device-current' }));
      }
      li.appendChild(make('span', 'Last used ' + new Date(d.last_used_at).toLocaleString(),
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

  async function show(subject) {
    _returnToFiles = !document.getElementById('file-browser').classList.contains('hidden');
    for (const id of HIDE_FOR_ACCOUNT) document.getElementById(id).classList.add('hidden');
    const root = document.getElementById('account');
    root.textContent = '';
    root.classList.remove('hidden');

    const panel = make('div', undefined, { class: 'account-panel' });

    const header = make('div', undefined, { class: 'view-header account-panel-header' });
    header.appendChild(action('← Back', hide, { class: 'view-back-btn', 'aria-label': 'Back' }));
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

    const serverNote = make('p', undefined, { class: 'account-note' });
    panel.appendChild(serverNote);

    const actions = make('div', undefined, { class: 'account-actions' });
    actions.appendChild(action('Sign out', function () { window.Auth.signOut(); },
      { class: 'btn-danger' }));
    panel.appendChild(actions);

    root.appendChild(panel);

    try {
      const state = await window.electronAPI.getAppState();
      if (state.ok) {
        serverNote.textContent = 'To delete server data, use the web page at '
          + state.data.serverUrl + '/backup/.';
      }
    } catch (err) {
      // Leave the note empty. The rest of the panel still works.
    }

    loadDevices(list);
  }

  function hide() {
    document.getElementById('account').classList.add('hidden');
    const cur = window.Files.getCurrent();
    if (_returnToFiles && cur.folderId != null) {
      window.Files.show(cur.folderId, cur.folderPath);
    } else {
      window.Dashboard.show();
    }
  }

  window.Account = { show, hide };

}());
