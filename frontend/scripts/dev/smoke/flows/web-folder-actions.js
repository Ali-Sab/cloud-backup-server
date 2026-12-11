'use strict';

// Rename and Delete from server act on the whole backup folder, so only its top
// page has them. A delete needs the typed folder name, and OK stays disabled
// until it matches. This flow drives the shipping page files against the fake
// server (web-run.js, folders `Camera` and `Papers`) on a phone viewport.

const js = (value) => JSON.stringify(value);

const ROW_NAMES = "Array.from(document.querySelectorAll('#view .row a')).map((a) => a.textContent)";
const OK = "document.getElementById('confirm-ok')";
const INPUT = "document.getElementById('confirm-input')";

function linkJs(name) {
  return `Array.from(document.querySelectorAll('#view a')).find((a) => a.textContent === ${js(name)})`;
}

async function open(t, name) {
  await t.wait(linkJs(name));
  await t.eval(`(${linkJs(name)}).click(); true`);
}

function buttonJs(label) {
  return `Array.from(document.querySelectorAll('#view button')).find((b) => b.textContent === ${js(label)})`;
}

async function press(t, label) {
  await t.wait(buttonJs(label));
  await t.eval(`(${buttonJs(label)}).click(); true`);
  await t.wait("document.getElementById('confirm').open");
}

async function cancel(t) {
  await t.click('#confirm-cancel');
  await t.wait("!document.getElementById('confirm').open");
}

/** What the open dialog shows. `label` is the label that the browser ties to the input. */
async function dialog(t) {
  return t.eval(`(() => {
    const input = ${INPUT};
    const row = document.getElementById('confirm-input-row');
    return {
      message: document.getElementById('confirm-msg').textContent,
      label: row.hidden || input.labels.length !== 1 ? null : input.labels[0].textContent,
      value: row.hidden ? null : input.value,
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
    const day = await t.eval(`new Date(2026, 2, 15)
      .toLocaleDateString(undefined, {weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'})`);
    await open(t, day);
    await t.wait(`${ROW_NAMES}.includes('IMG_0004.JPG')`);
    const inDay = await t.eval(`Array.from(document.querySelectorAll('#view button'))
      .map((b) => b.textContent).filter((x) => x === 'Rename' || x === 'Delete from server')`);
    if (inDay.length !== 0) t.fail('a day folder has the folder buttons ' + js(inDay));
    await t.shot('web-folder-actions-day');

    // --- The top has them. OK waits for the exact folder name.
    await open(t, 'Camera');
    await t.wait(`location.hash === ${js('#/f/' + folderId + '?dir=')}`);
    const wanted = {
      message: 'Move all of "Camera" (15 files) to the bin?',
      label: 'Type "Camera" to confirm',
      value: '',
      disabled: true,
    };
    await press(t, 'Delete from server');
    await dialogIs(t, 'the delete', wanted);
    await t.shot('web-folder-actions-delete');
    await type(t, 'camera', true);
    await type(t, 'Camer', true);
    await type(t, 'Camera', false);
    await type(t, 'Camera ', false);
    await cancel(t);
    await press(t, 'Delete from server');
    await dialogIs(t, 'the reopened delete', wanted);
    if (!(await folderNames(t)).includes('Camera')) t.fail('Cancel removed Camera on the server');

    // --- The typed name and OK move the folder to the bin.
    await type(t, 'Camera', false);
    await t.click('#confirm-ok');
    await t.waitFor(async () => !(await folderNames(t)).includes('Camera'), 'the server to drop Camera');
    await t.wait("location.hash === '#/'");
    if (!(await folderNames(t)).includes('Papers')) t.fail('the delete of Camera also removed Papers');

    // --- Rename starts with a good value, so OK is ready.
    await open(t, 'Papers');
    await press(t, 'Rename');
    await dialogIs(t, 'the rename', {
      message: 'Rename "Papers"', label: 'Folder name', value: 'Papers', disabled: false,
    });
    await t.shot('web-folder-actions-rename');
    await cancel(t);
    await press(t, 'Delete from server');
    await dialogIs(t, 'the delete of one file', {
      message: 'Move all of "Papers" (1 file) to the bin?',
      label: 'Type "Papers" to confirm',
      value: '',
      disabled: true,
    });
    await cancel(t);

    // --- A phone keyboard types curly quotes: they match straight ones, both ways.
    await t.eval("location.hash = '#/'; true");
    await open(t, 'Dad\u2019s files');
    await press(t, 'Delete from server');
    await type(t, 'Dads files', true);
    await type(t, 'Dad\u2019s files', false);
    await type(t, "Dad's files", false);
    await cancel(t);

    const quoted = 'Mum\'s "old" files';
    await t.eval("location.hash = '#/'; true");
    await open(t, quoted);
    await press(t, 'Delete from server');
    await type(t, 'Mums old files', true);
    await type(t, "Mum's 'old' files", true);
    await type(t, 'Mum\u2018s "old" files', false);
    await type(t, 'Mum\u2019s \u201Cold\u201D files', false);
    // The server takes only the exact name, so the request must not send the typed text.
    await t.click('#confirm-ok');
    await t.waitFor(async () => !(await folderNames(t)).includes(quoted), 'the server to drop the quoted folder');
    await t.wait("location.hash === '#/'");

    // --- A fixed phrase uses the same label. A confirm with no input is not left disabled.
    await t.eval("location.hash = '#/devices'; true");
    await press(t, 'Delete all my data');
    const all = await dialog(t);
    if (all.label !== 'Type "DELETE ALL" to confirm' || !all.disabled) {
      t.fail('the delete-all dialog is ' + js(all));
    }
    if (all.message.includes('to confirm')) t.fail('the delete-all message repeats the label: ' + js(all.message));
    await t.shot('web-folder-actions-delete-all');
    await cancel(t);
    await press(t, 'Revoke');
    const revoke = await dialog(t);
    if (revoke.label !== null || revoke.disabled) t.fail('the revoke dialog is ' + js(revoke));
    await cancel(t);
  },
};
