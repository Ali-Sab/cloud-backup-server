'use strict';

// Delete all server data: the account panel gates the destructive route
// behind a typed DELETE ALL. The flow proves the gate refuses a wrong
// word, that a refused delete (500) says "Nothing was deleted." only
// after reading the server, that a lost request (socket destroy) says
// only that it could not confirm and keeps the modal open, that the
// retry in the same modal empties the server (folders gone, folder
// routes 410, history empty) while the session, the devices and the
// local files stay, that the app drops its folder links and the
// scheduler list, and that the empty dashboard offers the bin restore
// path while a second visit to the panel states there is nothing left
// and disables the action.

const DELETE_BTN = '#delete-server-data-btn';
const MODAL_BTN = '.modal-overlay--confirm .modal-action-danger';
const MODAL_INPUT = '.modal-overlay--confirm input.account-delete-input';

module.exports = {
  name: 'delete-all-data',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const docsId = await t.folderId();

    // --- Pre-conditions: two live folders, a backed-up file, local bytes,
    // two links. Everything after is measured against this.
    const before = await t.api('GET', 'folders');
    const beforeFolders = (before.body && before.body.folders) || [];
    if (before.status !== 200 || beforeFolders.length !== 2) {
      t.fail('GET folders before the delete answered ' + before.status + ' with '
        + beforeFolders.length + ' folders, expected 2');
    }
    const readmeBefore = await t.fileResponse(docsId, 'readme.txt');
    if (readmeBefore.status !== 200) {
      t.fail('GET readme.txt answered ' + readmeBefore.status + ' before the delete');
    }
    const localBefore = t.readLocal('readme.txt');
    if (localBefore === null) t.fail('readme.txt is not on this PC before the delete');
    const linksBefore = await t.eval('window.electronAPI.getFolderLinks()');
    if (!linksBefore.ok || Object.keys(linksBefore.data.links || {}).length !== 2) {
      t.fail('expected 2 folder links before the delete, got '
        + JSON.stringify(linksBefore.data && linksBefore.data.links));
    }

    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-account');
    await t.wait("document.querySelector('" + DELETE_BTN + "')");
    await t.wait("document.querySelector('#account').textContent.includes('To restore binned data, use the web page at ')");

    // --- The gate: a wrong word never sends anything.
    await t.click(DELETE_BTN);
    await t.wait("document.querySelector('" + MODAL_INPUT + "')");
    await t.eval(typeJs('delete all'));
    await t.wait("document.querySelector('" + MODAL_BTN + "').disabled === true");
    await t.eval("document.querySelector('" + MODAL_BTN + "').click(); true"); // a no-op on a disabled button
    const stillTwo = await t.api('GET', 'folders');
    if ((stillTwo.body.folders || []).length !== 2) {
      t.fail('the wrong confirm word changed the server');
    }

    // Cancel closes and deletes nothing.
    await t.eval(clickModalButtonJs('Cancel'));
    await t.wait("!document.querySelector('.modal-overlay--confirm')");
    if (((await t.api('GET', 'folders')).body.folders || []).length !== 2) {
      t.fail('cancel changed the server');
    }

    // --- A refused delete (scenario 500, before any state change): the
    // app reads the server first, and only then — folders still live —
    // says "Nothing was deleted." Spaces around the word prove the trim.
    await t.click(DELETE_BTN);
    await t.wait("document.querySelector('" + MODAL_INPUT + "')");
    await t.eval(typeJs('  DELETE ALL  '));
    await t.wait("!document.querySelector('" + MODAL_BTN + "').disabled");
    t.writeScenario([{
      match: { route: 'delete-account-data' },
      count: 1,
      action: { type: 'respond', status: 500, error: 'server_error' },
    }, {
      // The delay writes the hit marker: it proves the app really read the
      // folder list before it said anything.
      match: { route: 'get-folders' },
      count: 1,
      action: { type: 'delay', ms: 5 },
    }]);
    await t.click(MODAL_BTN);
    await t.waitToast('Could not delete server data. Nothing was deleted.');
    await t.wait("!!document.querySelector('.modal-overlay--confirm')");
    await t.waitFor(() => t.scenarioHit(), 'the reconcile read of the server');
    const afterFail = await t.api('GET', 'folders');
    if ((afterFail.body.folders || []).length !== 2) {
      t.fail('a failed delete changed the server');
    }
    const linksAfterFail = await t.eval('window.electronAPI.getFolderLinks()');
    if (Object.keys(linksAfterFail.data.links || {}).length !== 2) {
      t.fail('a failed delete dropped a folder link');
    }
    t.clearScenario();

    // --- A lost request is never proof. The fake destroys the socket once
    // (the reset action runs before the route, so no state changes): the
    // app must say only that it could not confirm, keep the modal open,
    // and the same modal must still be able to retry.
    await t.wait("!document.querySelector('" + MODAL_BTN + "').disabled");
    t.writeScenario([{
      match: { route: 'delete-account-data' },
      // net.fetch may retry a dropped idempotent request; every attempt must
      // lose its socket so the app truly sees a network error.
      count: 10,
      action: { type: 'reset' },
    }]);
    await t.click(MODAL_BTN);
    await t.waitToast('Could not confirm the delete. Check the server before retrying.');
    await t.wait("!!document.querySelector('.modal-overlay--confirm')");
    if (((await t.api('GET', 'folders')).body.folders || []).length !== 2) {
      t.fail('a lost delete changed the server');
    }
    const linksAfterReset = await t.eval('window.electronAPI.getFolderLinks()');
    if (Object.keys(linksAfterReset.data.links || {}).length !== 2) {
      t.fail('a lost delete dropped a folder link');
    }
    t.clearScenario();

    // --- The retry succeeds: the server empties, the app reports it.
    await t.click(MODAL_BTN);
    await t.waitFor(async () => {
      const res = await t.api('GET', 'folders');
      return (res.body.folders || []).length === 0 ? true : null;
    }, 'the server to drop every folder');
    await t.waitToast('All your server data moved to the server bin');
    await t.wait("!document.querySelector('.modal-overlay--confirm')");

    // --- Server honesty: folders gone, folder routes 410, history empty,
    // the account and its devices untouched.
    const tree = await t.api('GET', 'folders/' + docsId + '/tree');
    if (tree.status !== 410 || !tree.body || tree.body.error !== 'folder_in_bin') {
      t.fail('GET folders/' + docsId + '/tree answered ' + tree.status + ' '
        + JSON.stringify(tree.body && tree.body.error) + ', expected 410 folder_in_bin');
    }
    const hist = await t.api('GET', 'history');
    if (hist.status !== 200 || (hist.body.items || []).length !== 0) {
      t.fail('history after the delete answered ' + hist.status + ' with '
        + ((hist.body && hist.body.items) || []).length + ' items, expected none');
    }
    const session = await t.api('GET', 'session');
    if (session.status !== 200) {
      t.fail('GET session after the delete answered ' + session.status + ', expected 200');
    }
    const devices = await t.api('GET', 'devices');
    if (devices.status !== 200 || (devices.body.devices || []).length !== 2) {
      t.fail('GET devices after the delete answered ' + devices.status
        + ', expected 200 with 2 devices');
    }

    // --- Local honesty: the files on this PC are untouched.
    const localAfter = t.readLocal('readme.txt');
    if (String(localAfter) !== String(localBefore)) {
      t.fail('readme.txt local bytes changed after the server delete');
    }

    // --- App honesty: the links and the scheduler list are empty, so no
    // later backup can fail silently against binned folders.
    await t.waitFor(async () => {
      const links = await t.eval('window.electronAPI.getFolderLinks()');
      return links.ok && Object.keys(links.data.links || {}).length === 0 ? true : null;
    }, 'the app to drop its folder links');
    await t.waitFor(async () => {
      const sched = await t.getSchedulerState();
      return sched.ok && (sched.data.linked || []).length === 0 ? true : null;
    }, 'the scheduler to drop the folders');

    // --- Back: the dashboard states the empty server, not a stale list,
    // and offers the recovery surface.
    await t.click('#account .view-back-btn');
    await t.wait("document.querySelector('#folder-list .folder-list-empty')");
    if (!(await t.eval("document.querySelector('#folder-list').textContent.includes('No folders backed up yet')"))) {
      t.fail('the dashboard does not show the empty state after the delete');
    }
    if (!(await t.eval("document.querySelector('#folder-list').textContent.includes('Copy server page link')"))) {
      t.fail('the dashboard does not offer the copy link path after the delete');
    }
    await t.shot('delete-all-data-empty-dashboard');

    // --- A second visit: the panel reads the server, finds no live folder
    // and disables the action instead of offering a delete that cannot work.
    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-account');
    await t.wait("document.querySelector('" + DELETE_BTN + "').disabled === true");
    if (!(await t.eval("document.querySelector('#account').textContent.includes('No live server data')"))) {
      t.fail('the account panel does not state that no live server data is left');
    }
    await t.shot('delete-all-data');
  },
};

/** Types into the confirm input, firing the same three events the app
 *  listens to. */
function typeJs(value) {
  return "(() => {"
    + " const i = document.querySelector(" + JSON.stringify(MODAL_INPUT) + ");"
    + " if (!i) throw new Error('no confirm input');"
    + " i.value = " + JSON.stringify(value) + ";"
    + " i.dispatchEvent(new Event('input', { bubbles: true }));"
    + " i.dispatchEvent(new Event('change', { bubbles: true }));"
    + " i.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));"
    + " return true; })()";
}

/** Clicks the modal button whose text reads exactly `label`. */
function clickModalButtonJs(label) {
  return "(() => {"
    + " const btn = Array.from(document.querySelectorAll('.modal-overlay--confirm .modal-action-btn'))"
    + "   .find((b) => b.textContent === " + JSON.stringify(label) + ");"
    + " if (!btn) throw new Error('no modal button: " + label + "');"
    + " btn.click(); return true; })()";
}
