'use strict';

// Rename and Delete from server act on the whole backup folder, so only its top
// page has them. A delete needs the typed folder name, and OK stays disabled
// until it matches. This flow drives the shipping page files against the fake
// server (web-run.js, folders `Camera` and `Papers`) on a phone viewport.

const { js, ROW_NAMES, STATE_TITLE, DIALOG_OPEN, buttonJs, open, openDay } = require('../web-page');

const OK = "document.getElementById('dlgOk')";
const INPUT = "document.getElementById('dlgInput')";
const DELETE = 'Delete from server\u2026';
const PANEL_BUTTONS = "Array.from(document.querySelectorAll('#view .manage button')).map((b) => b.textContent)";

/** A closed dialog fires `close` on the next frame: let it pass before the next one opens. */
const frames = (t) => t.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');

async function press(t, label) {
  await t.wait(buttonJs(label));
  await t.eval(`(${buttonJs(label)}).click(); true`);
  await t.wait(DIALOG_OPEN);
}

async function cancel(t) {
  await t.click('#dlgCancel');
  await t.wait('!' + DIALOG_OPEN);
  await frames(t);
}

/** What the open dialog shows. `label` is the label that the browser ties to the input. */
async function dialog(t) {
  return t.eval(`(() => {
    const input = ${INPUT};
    return {
      title: document.getElementById('dlgTitle').textContent,
      desc: document.getElementById('dlgDesc').textContent,
      label: input && input.labels.length === 1 ? input.labels[0].textContent : null,
      value: input ? input.value : null,
      disabled: ${OK}.disabled,
    };
  })()`);
}

async function dialogIs(t, what, wanted) {
  const state = await dialog(t);
  if (js(state) !== js(wanted)) t.fail(what + ' dialog is ' + js(state) + ', expected ' + js(wanted));
}

async function type(t, value, disabled) {
  await t.eval(`(() => {
    const input = ${INPUT};
    input.value = ${js(value)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const state = await t.eval(`${OK}.disabled`);
  if (state !== disabled) t.fail('with ' + js(value) + ' typed, OK disabled is ' + state + ', expected ' + disabled);
}

/** The empty state and the Manage panel have a gap; on a desktop the buttons stay in the 304 px rail. */
async function emptyLayout(t, what) {
  const { state, panel, buttons } = await t.eval(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }; };
    return {
      state: box(document.querySelector('#view .state').closest('.panel')),
      panel: box(document.querySelector('#view .manage')),
      buttons: Array.from(document.querySelectorAll('#view .manage button')).map(box),
    };
  })()`);
  const gap = Math.max(panel.top - state.bottom, panel.left - state.right);
  if (gap < 8) t.fail('on a ' + what + ', the empty state and the Manage panel touch: ' + js({ state, panel }));
  if (what === 'desktop' && buttons.some((b) => b.width > 304)) {
    t.fail('on a desktop, the folder buttons are wider than the rail: ' + js(buttons.map((b) => b.width)));
  }
}

async function folderNames(t) {
  const res = await t.api('GET', 'folders');
  if (res.status !== 200) t.fail('GET folders answered ' + res.status);
  return res.body.folders.map((f) => f.name);
}

module.exports = {
  name: 'web-folder-actions',
  web: true,
  env: { HARNESS_QUOTE_FOLDERS: '1' },
  timeoutMs: 120000,

  async run(t) {
    await t.cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    const folderId = await t.folderIdByName('Camera');

    // --- A day folder has no buttons that act on the whole folder.
    await open(t, 'Camera');
    await openDay(t, '2026-03-15');
    await t.wait(`${ROW_NAMES}.includes('IMG_0004.JPG')`);
    const inDay = await t.eval(`Array.from(document.querySelectorAll('#view button'))
      .map((b) => b.textContent).filter((x) => x === 'Rename' || x === ${js(DELETE)})`);
    if (inDay.length !== 0) t.fail('a day folder has the folder buttons ' + js(inDay));
    await t.shot('web-folder-actions-day');

    // --- The top has them. OK waits for the exact folder name.
    await open(t, 'Camera');
    await t.wait(`location.hash === ${js('#/f/' + folderId + '?dir=')}`);
    const wanted = {
      title: 'Move "Camera" to the bin?',
      desc: 'The folder and its 15 files go to the bin. You can restore them from the bin.',
      label: 'Type Camera to confirm',
      value: '',
      disabled: true,
    };
    await press(t, DELETE);
    await dialogIs(t, 'the delete', wanted);
    await t.shot('web-folder-actions-delete');
    await type(t, 'camera', true);
    await type(t, 'Camer', true);
    await type(t, 'Camera', false);
    await type(t, 'Camera ', false);
    await cancel(t);
    await press(t, DELETE);
    await dialogIs(t, 'the reopened delete', wanted);
    if (!(await folderNames(t)).includes('Camera')) t.fail('Cancel removed Camera on the server');

    // --- The typed name and OK move the folder to the bin.
    await type(t, 'Camera', false);
    await t.click('#dlgOk');
    await t.waitFor(async () => !(await folderNames(t)).includes('Camera'), 'the server to drop Camera');
    await t.wait("location.hash === '#/'");
    if (!(await folderNames(t)).includes('Papers')) t.fail('the delete of Camera also removed Papers');

    // --- Rename starts with a good value, so OK is ready.
    await open(t, 'Papers');
    await press(t, 'Rename');
    await dialogIs(t, 'the rename', {
      title: 'Rename folder',
      desc: 'The new name shows on every device that uses this backup.',
      label: 'Folder name',
      value: 'Papers',
      disabled: false,
    });
    await t.shot('web-folder-actions-rename');
    await cancel(t);
    await press(t, DELETE);
    await dialogIs(t, 'the delete of one file', {
      title: 'Move "Papers" to the bin?',
      desc: 'The folder and its 1 file go to the bin. You can restore them from the bin.',
      label: 'Type Papers to confirm',
      value: '',
      disabled: true,
    });
    await cancel(t);

    // --- An empty folder has the folder buttons too: it can be renamed and deleted.
    await t.eval("location.hash = '#/'; true");
    await open(t, 'Never used');
    await t.wait(`${STATE_TITLE} === 'This folder is empty'`);
    const emptyButtons = await t.eval(PANEL_BUTTONS);
    if (js(emptyButtons) !== js(['Rename', DELETE])) {
      t.fail('the folder buttons of an empty folder are ' + js(emptyButtons));
    }
    await emptyLayout(t, 'phone');
    await t.shot('web-folder-actions-empty-phone');
    await t.cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await frames(t);
    await emptyLayout(t, 'desktop');
    await t.shot('web-folder-actions-empty-desktop');
    await t.cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    // --- A phone keyboard types curly quotes: they match straight ones, both ways.
    await t.eval("location.hash = '#/'; true");
    await open(t, 'Dad\u2019s files');
    await press(t, DELETE);
    await type(t, 'Dads files', true);
    await type(t, 'Dad\u2019s files', false);
    await type(t, "Dad's files", false);
    await cancel(t);

    const quoted = 'Mum\'s "old" files';
    await t.eval("location.hash = '#/'; true");
    await open(t, quoted);
    await press(t, DELETE);
    await type(t, 'Mums old files', true);
    await type(t, "Mum's 'old' files", true);
    await type(t, 'Mum\u2018s "old" files', false);
    await type(t, 'Mum\u2019s \u201Cold\u201D files', false);
    // The server takes only the exact name, so the request must not send the typed text.
    await t.click('#dlgOk');
    await t.waitFor(async () => !(await folderNames(t)).includes(quoted), 'the server to drop the quoted folder');
    await t.wait("location.hash === '#/'");

    // --- A fixed phrase uses the same label. A confirm with no input is not left disabled.
    await t.eval("location.hash = '#/devices'; true");
    await press(t, 'Delete all my data\u2026');
    const all = await dialog(t);
    if (all.label !== 'Type DELETE ALL to confirm' || !all.disabled) {
      t.fail('the delete-all dialog is ' + js(all));
    }
    if (all.desc.includes('to confirm')) t.fail('the delete-all message repeats the label: ' + js(all.desc));
    await t.shot('web-folder-actions-delete-all');
    await cancel(t);
    await press(t, 'Revoke');
    const revoke = await dialog(t);
    if (revoke.label !== null || revoke.disabled) t.fail('the revoke dialog is ' + js(revoke));
    await cancel(t);
  },
};
