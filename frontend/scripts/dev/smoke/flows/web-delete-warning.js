'use strict';

// The delete dialogs of a file say whether a computer copies it back. A file
// that only phone import added gets a conditional warning, because the server
// cannot tell if a computer has it. This flow drives the shipping page files
// against the fake server (web-run.js, folder `Warnings`) on a phone viewport,
// and cancels each dialog.

const js = (value) => JSON.stringify(value);

const PHONE = 'Phone import added this file. If a computer has a copy, it copies the file back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';
const COMPUTER = 'This file was on a computer at the last backup. A computer that still has it copies it back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';
const ONLY = 'This is the only remaining version. The whole file goes to the bin.';
const FILE = 'Move this file to the bin?';
const version = (n) => 'Move version ' + n + ' of this file to the bin?';

const NAMES = ['phone.txt', 'mixed.txt', 'computer.txt', 'gone.txt'];
const HEADING = "(document.querySelector('#view h2') || {}).textContent";
const OPEN = "document.getElementById('confirm').open";
const FILE_BUTTON = "Array.from(document.querySelectorAll('#view button'))"
  + ".find((b) => b.textContent === 'Delete file from server')";

function linkJs(name) {
  return `Array.from(document.querySelectorAll('#view a')).find((a) => a.textContent === ${js(name)})`;
}

function versionButtonJs(n) {
  return `Array.from(document.querySelectorAll('#view .row'))
    .filter((row) => (row.querySelector('.name') || {}).textContent === ${js('v ' + n)})
    .flatMap((row) => Array.from(row.querySelectorAll('button')))
    .find((b) => b.textContent === 'Delete version')`;
}

async function follow(t, name) {
  await t.wait(linkJs(name));
  await t.eval(`(${linkJs(name)}).click(); true`);
  await t.wait(`${HEADING} === ${js(name)}`);
}

async function openFile(t, name) {
  await t.eval("location.hash = '#/'; true");
  await t.wait(`${HEADING} === 'Folders'`);
  await follow(t, 'Warnings');
  await follow(t, name);
}

async function dialogIs(t, what, buttonJs, wanted) {
  await t.wait(buttonJs);
  await t.eval(`(${buttonJs}).click(); true`);
  await t.wait(OPEN);
  const state = await t.eval("Array.from(document.querySelectorAll('#confirm-msg p')).map((p) => p.textContent)");
  if (js(state) !== js(wanted)) t.fail(what + ' dialog is ' + js(state) + ', expected ' + js(wanted));
  await t.click('#confirm-cancel');
  await t.wait('!' + OPEN);
}

async function getFile(t, folderId, name) {
  const res = await t.api('GET', 'folders/' + folderId + '/file?path=' + encodeURIComponent(name));
  if (res.status !== 200) t.fail('GET ' + name + ' answered ' + res.status);
  return res.body;
}

module.exports = {
  name: 'web-delete-warning',
  web: true,
  env: { HARNESS_DELETE_WARNINGS: '1' },
  timeoutMs: 120000,

  async run(t) {
    await t.cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    const folderId = await t.folderIdByName('Warnings');

    // --- The server holds the files that the cases need. Versions are newest first.
    const files = {};
    for (const name of NAMES) files[name] = await getFile(t, folderId, name);
    const devices = (name) => files[name].versions.map((v) => v.device_name);
    if (js(devices('phone.txt')) !== js(['phone import', 'phone import'])) {
      t.fail('phone.txt devices are ' + js(devices('phone.txt')));
    }
    const mixed = devices('mixed.txt');
    if (mixed.length !== 2 || mixed[0] !== 'phone import' || mixed[1] === 'phone import') {
      t.fail('mixed.txt devices are ' + js(mixed));
    }
    const computer = devices('computer.txt');
    if (computer.length !== 1 || computer[0] === 'phone import') t.fail('computer.txt devices are ' + js(computer));
    for (const name of NAMES) {
      const since = files[name].file.missing_since;
      if ((since !== null) !== (name === 'gone.txt')) t.fail(name + ' missing_since is ' + js(since));
    }

    // --- Only phone import added phone.txt. An older version gets no warning.
    await openFile(t, 'phone.txt');
    await dialogIs(t, 'the phone.txt file delete', FILE_BUTTON, [FILE, PHONE]);
    await dialogIs(t, 'the phone.txt version 2 delete', versionButtonJs(2), [version(2), PHONE]);
    await dialogIs(t, 'the phone.txt version 1 delete', versionButtonJs(1), [version(1)]);
    await t.eval(`(${FILE_BUTTON}).click(); true`);
    await t.wait(OPEN);
    await t.shot('web-delete-warning-phone');
    await t.click('#confirm-cancel');
    await t.wait('!' + OPEN);

    // --- A computer sent one version of mixed.txt, so the computer warning applies.
    await openFile(t, 'mixed.txt');
    await dialogIs(t, 'the mixed.txt file delete', FILE_BUTTON, [FILE, COMPUTER]);
    await dialogIs(t, 'the mixed.txt version 2 delete', versionButtonJs(2), [version(2), COMPUTER]);

    await openFile(t, 'computer.txt');
    await dialogIs(t, 'the computer.txt file delete', FILE_BUTTON, [FILE, COMPUTER]);
    await dialogIs(t, 'the computer.txt version 1 delete', versionButtonJs(1), [version(1), ONLY, COMPUTER]);

    // --- A missing file is on no computer.
    await openFile(t, 'gone.txt');
    await dialogIs(t, 'the gone.txt file delete', FILE_BUTTON, [FILE]);
    await dialogIs(t, 'the gone.txt version 1 delete', versionButtonJs(1), [version(1), ONLY]);

    // --- Cancel deleted nothing.
    for (const name of NAMES) {
      const after = await getFile(t, folderId, name);
      if (after.versions.length !== files[name].versions.length) {
        t.fail('after Cancel, ' + name + ' has ' + after.versions.length + ' versions');
      }
    }
  },
};
