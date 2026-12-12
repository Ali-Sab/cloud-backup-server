'use strict';

// Cancel stops a download at once, in the middle of a big file. The fake server
// sends 64 KiB of a 300 KiB file and then waits, so only a Cancel that reaches the
// network can end the request: the fake counts the connections the client closed.
// Part one is the small cloud icon of one file, part two is the folder Download.
// No half file stays, nothing is uploaded, and the same files download afterwards.

const fs = require('fs');
const path = require('path');
const { TEMP_MARK } = require('../../../../src/main/paths');
const sha256 = require('../../sha256');

const js = (value) => JSON.stringify(value);
const SIZE = 300 * 1024;

function payload(seed) {
  const buf = Buffer.allocUnsafe(SIZE);
  for (let i = 0; i < SIZE; i += 1) buf[i] = (i * 31 + seed) & 0xff;
  return buf;
}

const SINGLE = { path: 'smoke-stall.bin', data: payload(7) };
const SET = [
  { path: 'stall-set/1-first.bin', data: payload(11) },
  { path: 'stall-set/2-second.bin', data: payload(13) },
  { path: 'stall-set/3-third.bin', data: payload(17) },
];

/** Every path below `dir`, relative to it, sorted. */
function tree(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const rel = prefix ? prefix + '/' + d.name : d.name;
    return d.isDirectory() ? [rel, ...tree(path.join(dir, d.name), rel)] : [rel];
  }).sort();
}

const tempNames = (t) => tree(t.filesPath('.')).filter((n) => n.includes(TEMP_MARK));

const BUTTON = "document.getElementById('download-all-btn')";
const BAR = "document.getElementById('download-bar')";
const buttonReads = (label) => `(() => {
  const b = ${BUTTON};
  return !!b && b.getClientRects().length > 0 && !b.disabled && b.textContent.trim() === ${js(label)};
})()`;
const barHas = (words) => `(() => {
  const bar = ${BAR};
  return !!bar && bar.getClientRects().length > 0 && bar.innerText.replace(/\\s+/g, ' ').includes(${js(words)});
})()`;
const barButton = (label) => `Array.from((${BAR}).querySelectorAll('button'))
  .find((b) => b.textContent.trim() === ${js(label)})`;

const rowButton = (t, name, selector) => `(() => {
  const row = ${t.rowJs(name)};
  return row ? row.querySelector(${js(selector)}) : null;
})()`;
const rowWord = (t, name) => `(() => {
  const row = ${t.rowJs(name)};
  const el = row && row.querySelector('.file-status-text');
  return el ? el.textContent : null;
})()`;

async function expectOneVersion(t, folderId, f) {
  const res = await t.fileResponse(folderId, f.path);
  const versions = (res.body && res.body.versions) || [];
  if (res.status !== 200 || versions.length !== 1 || versions[0].sha256 !== sha256(f.data)) {
    t.fail('the server record of ' + f.path + ' changed: ' + res.status + ' ' + js(versions));
  }
}

function expectLocal(t, f) {
  const local = t.readLocal(f.path);
  if (!local || sha256(local) !== sha256(f.data)) {
    t.fail('local ' + f.path + ' is ' + (local ? local.length + ' bytes with sha ' + sha256(local) : 'missing')
      + ', expected sha ' + sha256(f.data));
  }
}

function expectNoTemp(t, when) {
  const temps = tempNames(t);
  if (temps.length) t.fail('a temp file stays ' + when + ': ' + js(temps));
}

module.exports = {
  name: 'cancel-download',
  timeoutMs: 150000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await t.putServerFile(folderId, SINGLE.path, SINGLE.data);
    for (const f of SET) await t.putServerFile(folderId, f.path, f.data);
    await t.openFolderCard(folderId);
    await t.waitRow(SINGLE.path);
    await t.waitRowClass(SINGLE.path, 'cloud-only');

    // ---- One file, from the cloud icon of its row ---------------------------
    t.writeScenario([{
      match: { route: 'get-file-content', path: SINGLE.path },
      count: 1,
      action: { type: 'stall', bytes: 65536, ms: 25000 },
    }]);
    await t.clickRowButton(SINGLE.path, '.cloud-download-btn');
    await t.waitFor(() => t.scenarioHit(), 'the stalled download');
    await t.wait(`(() => {
      const b = ${rowButton(t, SINGLE.path, '.cloud-cancel-btn')};
      return !!b && b.textContent.trim() === 'Cancel' && b.getAttribute('title') === 'Cancel download';
    })()`);
    await t.wait(`${rowWord(t, SINGLE.path)} === 'Downloading…'`);
    await t.wait(`!${rowButton(t, SINGLE.path, '.cloud-download-btn')}`);
    // The partial body is on the disk now, as a temp file and not under its name.
    await t.waitFor(() => tempNames(t).length === 1, 'the temp file of the download');
    if (t.localExists(SINGLE.path)) t.fail(SINGLE.path + ' is on the PC while it downloads');
    await t.shot('cancel-download-running');

    // The row ignores a Cancel in the first 400 ms (a double click on the icon), so
    // the click repeats until the row has taken it: Cancelling… or the download icon.
    await t.waitFor(async () => {
      const taken = await t.eval(`(() => {
        const row = ${t.rowJs(SINGLE.path)};
        const word = ${rowWord(t, SINGLE.path)};
        return word === 'Cancelling…' || (!!row && !!row.querySelector('.cloud-download-btn'));
      })()`);
      if (taken) return true;
      await t.clickRowButton(SINGLE.path, '.cloud-cancel-btn');
      return false;
    }, 'the row to take the Cancel click', 10000);
    await t.wait(`!!${rowButton(t, SINGLE.path, '.cloud-download-btn')}`, 5000);
    await t.waitToast('Download cancelled', 5000);
    // The stall lasts 25 s: only a closed connection explains a count of 1 now.
    await t.waitFor(() => t.scenarioClosed() === 1, 'the closed download connection', 5000);
    if (!(await t.eval(`${rowWord(t, SINGLE.path)} === 'Cloud only'`))) {
      t.fail('the row word after Cancel is ' + js(await t.eval(rowWord(t, SINGLE.path))));
    }
    if (await t.eval(`!!${rowButton(t, SINGLE.path, '.cloud-cancel-btn')}`)) {
      t.fail('the Cancel button stays after the cancel');
    }
    if (await t.eval("document.querySelectorAll('#toast-container .toast-error').length > 0")) {
      t.fail('a red toast shows after Cancel');
    }
    if (t.localExists(SINGLE.path)) t.fail(SINGLE.path + ' is on the PC after Cancel');
    expectNoTemp(t, 'after Cancel');
    await expectOneVersion(t, folderId, SINGLE);
    await t.shot('cancel-download-cancelled');

    // The same file, now without a stall.
    t.clearScenario();
    await t.clickRowButton(SINGLE.path, '.cloud-download-btn');
    await t.waitToast('Downloaded: ' + SINGLE.path, 20000);
    expectLocal(t, SINGLE);
    await t.wait(`(() => {
      const row = ${t.rowJs(SINGLE.path)};
      return !!row && !row.classList.contains('cloud-only')
        && !row.querySelector('.cloud-download-btn') && !row.querySelector('.cloud-cancel-btn');
    })()`, 20000);
    await t.waitIndexNoPending(folderId, SINGLE.path);
    await expectOneVersion(t, folderId, SINGLE);
    expectNoTemp(t, 'after the download');

    // ---- A whole folder, stalled on its second file --------------------------
    const first = SET[0];
    const second = SET[1];
    const third = SET[2];
    await t.waitRowClass('stall-set', 'is-dir');
    await t.clickRowButton('stall-set', '.file-name');
    await t.wait(buttonReads('Download 3 files'), 20000);
    await t.autoConfirm();
    t.writeScenario([{
      match: { route: 'get-file-content', path: second.path },
      count: 1,
      action: { type: 'stall', bytes: 65536, ms: 25000 },
    }]);
    await t.click('#download-all-btn');
    await t.waitFor(() => t.scenarioHit(), 'the stalled second file');
    await t.wait(barHas('Downloading 2 of 3'));
    expectLocal(t, first);
    await t.waitFor(() => tempNames(t).length === 1, 'the temp file of the second file');
    await t.shot('cancel-download-folder-running');

    await t.eval(`(${barButton('Cancel')}).click(); true`);
    // The stall lasts 25 s, so this wait cannot end by the file finishing.
    await t.wait(barHas('Cancelled. 1 of 3 downloaded.'), 5000);
    await t.waitFor(() => t.scenarioClosed() === 1, 'the closed folder download connection', 5000);
    // The file that was cut is neither done nor failed. Only the `cancelled` catch in
    // download-all.js keeps it so: without it the cut file counts as one failure.
    const job = await t.eval('window.electronAPI.getDownload()');
    const state = job && job.ok && job.data;
    if (!state || state.state !== 'cancelled' || state.done !== 1 || state.total !== 3
      || state.failed !== 0 || (state.failures || []).length !== 0) {
      t.fail('the folder job after Cancel is ' + js(job));
    }
    expectLocal(t, first);
    for (const f of [second, third]) {
      if (t.localExists(f.path)) t.fail(f.path + ' is on the PC after Cancel');
    }
    expectNoTemp(t, 'after the folder Cancel');
    const files = tree(t.filesPath('stall-set'));
    if (js(files) !== js(['1-first.bin'])) t.fail('stall-set holds ' + js(files) + ' after Cancel');
    for (const f of SET) await expectOneVersion(t, folderId, f);
    await t.shot('cancel-download-folder-cancelled');

    // A new run gets the rest.
    t.clearScenario();
    await t.wait(buttonReads('Download 2 files'), 20000);
    await t.click('#download-all-btn');
    await t.wait(barHas('Downloaded 2 files.'), 30000);
    for (const f of SET) {
      expectLocal(t, f);
      await t.waitIndexNoPending(folderId, f.path);
      await expectOneVersion(t, folderId, f);
    }
    expectNoTemp(t, 'after the second run');
    const all = tree(t.filesPath('stall-set'));
    if (js(all) !== js(SET.map((f) => f.path.split('/')[1]).sort())) t.fail('stall-set holds ' + js(all));
    await t.shot('cancel-download-folder-done');
  },
};
