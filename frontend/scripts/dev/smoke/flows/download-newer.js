'use strict';

// Download newer server files and cloud-only files from one job:
// - a base-backed newer file and a legacy v1-style index entry (no server base)
// - the card status and its Download newer files button open the list
// - the list has cloud-only and newer rows, tags, exact summary, no outdated/conflict
// - an unlisted local edit of a listed newer file fails local_changed, others succeed
// - a deleted local file during a held download fails local_changed and stays absent
// - a clean confirm writes bytes and mtime, syncs the index base, uploads nothing
// - a mid-job local edit during the content download fails local_changed with the sentence
// - a held Cancel keeps the old bytes and base, then a retry succeeds
// - a legacy entry is replaced and its index base updated
// Every wait is a poll; no sleeps. Assertions read the fake server over the real
// routes, the local bytes/mtime on disk and the engine index.

const fs = require('fs');
const path = require('path');
const { TEMP_MARK } = require('../../../../src/main/paths');
const { SERVER_ONLY_TEXT } = require('../../consts');
const sha256 = require('../../sha256');

const TODO_PATH = 'notes/todo.md';
const LONG_PATH = 'notes/long name with spaces.doc.txt';
const README_PATH = 'readme.txt';
const VERSIONS_PATH = 'versions.txt';
const SERVER_ONLY_PATH = 'server only.txt';

const TODO_1 = 'Newer todo v1 from the server.\n';
const TODO_2 = 'Newer todo v2 from the server.\n';
const TODO_3 = 'Newer todo v3 from the server.\n';
const README_1 = 'Newer readme v1 from the server.\n';
const README_2 = 'Newer readme v2 from the server.\n';
const README_3 = 'Newer readme v3 from the server.\n';
const UNLISTED_README = 'Unlisted local readme edit, not in history at all.\n';
const OUTDATED_EDIT = 'Local outdated versions edit.\n';
const LONG_1 = 'Newer long name from the server.\n';
const LONG_LOCAL_CONFLICT = 'Local conflict edit of the long name file.\n';
const LONG_SERVER_CONFLICT = 'Server conflict version of the long name file.\n';
const UNLISTED_TODO_MID = 'Local todo edit typed during the download.\n';

const LOCAL_CHANGED_TEXT = 'The file changed on this PC during the download. It was not changed.';

const js = (value) => JSON.stringify(value);

// Filesystem mtimeMs can carry a fractional part or round by 1 ms across the
// server's integer mtime_ms, so preserved mtimes compare with +-1 ms tolerance.
function checkMtime(t, label, actual, expected) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)
    || Math.abs(actual - expected) > 1) {
    t.fail(label + ' is ' + actual + ' ms, expected ' + expected + ' ms (within 1 ms)');
  }
}

function setMtime(file, ms) {
  const date = new Date(ms);
  fs.utimesSync(file, date, date);
}

function tree(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const rel = prefix ? prefix + '/' + d.name : d.name;
    return d.isDirectory() ? [rel, ...tree(path.join(dir, d.name), rel)] : [rel];
  }).sort();
}

const tempNames = (t) => tree(t.filesPath('.')).filter((n) => n.includes(TEMP_MARK));

function expectNoTemp(t, when) {
  const temps = tempNames(t);
  if (temps.length) t.fail('a temp file stays ' + when + ': ' + js(temps));
}

function expectLocalText(t, relPath, text, label) {
  const local = t.readLocal(relPath);
  if (!local || local.toString() !== text) {
    t.fail((label || ('local ' + relPath)) + ' is '
      + js(local && local.toString()) + ', expected ' + js(text));
  }
}

function expectLocalMtime(t, relPath, expected) {
  const actual = fs.statSync(t.filesPath(relPath)).mtimeMs;
  checkMtime(t, relPath + ' mtime', actual, expected);
}

function writeIndex(t, folderId, index) {
  fs.writeFileSync(
    path.join(t.root, 'userdata', 'index', folderId + '.json'),
    JSON.stringify(index),
  );
}

async function serverFile(t, folderId, relPath) {
  const res = await t.fileResponse(folderId, relPath);
  if (res.status !== 200 || !res.body || !res.body.file || !res.body.file.current) {
    t.fail('GET ' + relPath + ' answered ' + res.status + ' ' + js(res.body));
  }
  const versions = res.body.versions || [];
  return {
    current: res.body.file.current,
    versions,
    count: versions.length,
    sha: res.body.file.current.sha256,
    mtime: res.body.file.current.mtime_ms,
  };
}

async function refreshChanges(t, folderId) {
  await t.eval(`window.electronAPI.refreshChanges(${folderId})`);
}

async function waitCard(t, folderId, words, tone) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return !!span && span.textContent === ${js(words)} && span.dataset.tone === ${js(tone)};
  })()`, 30000);
}

async function backUpCard(t, folderId) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const btn = card && card.querySelector('.backup-folder-btn');
    return !!btn && !btn.disabled;
  })()`, 30000);
  await t.eval(`(${t.cardJs(folderId)}).querySelector('.backup-folder-btn').click(); true`);
}

async function waitNewerButton(t, folderId) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const b = card && card.querySelector('.download-newer-btn');
    return !!b && b.getClientRects().length > 0
      && b.textContent.trim() === 'Download newer files'
      && b.getAttribute('title') === 'Download newer files and files that are only on the server';
  })()`, 30000);
}

async function clickCardNewerButton(t, folderId) {
  await t.eval(`(() => {
    const card = ${t.cardJs(folderId)};
    const b = card && card.querySelector('.download-newer-btn');
    if (!b) throw new Error('no card newer button');
    b.click();
    return true;
  })()`);
}

async function reopenFolder(t, folderId) {
  if (await t.eval("!!document.getElementById('all-folders-btn')")) {
    await t.eval("document.getElementById('all-folders-btn').click(); true");
  }
  await t.wait(`!!(${t.cardJs(folderId)}) && !!(${t.cardJs(folderId)}).querySelector('.open-folder-btn')`, 20000);
  await t.openFolderCard(folderId);
  await t.wait("document.getElementById('download-all-btn')", 20000);
}

async function waitDownloadButton(t, label) {
  await t.wait(`(() => {
    const b = document.getElementById('download-all-btn');
    return !!b && b.getClientRects().length > 0 && !b.disabled
      && b.textContent.trim() === ${js(label)};
  })()`, 20000);
}

async function readModal(t) {
  return t.eval(`(() => {
    const m = document.getElementById('download-modal');
    if (!m) return null;
    return {
      title: m.querySelector('#download-modal-title').textContent,
      summary: m.querySelector('.download-summary').textContent,
      confirm: m.querySelector('.download-confirm-btn').textContent.trim(),
      rows: Array.from(m.querySelectorAll('.download-list li')).map((li) => ({
        name: li.querySelector('.download-name') ? li.querySelector('.download-name').textContent : '',
        tag: li.querySelector('.download-tag') ? li.querySelector('.download-tag').textContent : null,
        size: li.querySelector('.download-size') ? li.querySelector('.download-size').textContent : null,
      })),
    };
  })()`);
}

const BAR = "document.getElementById('download-bar')";
const shown = (el) => `(() => { const el = ${el}; return !!el && el.getClientRects().length > 0; })()`;
const barHas = (words) => `(() => {
  const bar = ${BAR};
  return !!bar && bar.getClientRects().length > 0
    && bar.innerText.replace(/\\s+/g, ' ').includes(${js(words)});
})()`;

async function waitBarEnd(t, timeoutMs = 30000) {
  await t.wait(`(() => {
    const bar = ${BAR};
    return !!bar && bar.getClientRects().length > 0 && bar.dataset.view === 'end';
  })()`, timeoutMs);
  return t.eval(`(() => {
    const bar = ${BAR};
    const text = bar.querySelector('.download-bar-text');
    return {
      text: text ? text.textContent : bar.innerText.replace(/\\s+/g, ' ').trim(),
      summary: bar.querySelector('.download-bar-failures summary')
        ? bar.querySelector('.download-bar-failures summary').textContent : null,
      failures: Array.from(bar.querySelectorAll('.download-bar-failures li'))
        .map((li) => li.textContent),
      button: bar.querySelector('button') ? bar.querySelector('button').textContent.trim() : null,
    };
  })()`);
}

function expectBar(t, bar, text, failures) {
  if (bar.text !== text) {
    t.fail('the download bar reads ' + js(bar.text) + ', expected ' + js(text));
  }
  if (js(bar.failures) !== js(failures)) {
    t.fail('the download failure list is ' + js(bar.failures) + ', expected ' + js(failures));
  }
}

async function dismissBar(t) {
  await t.wait(`(() => {
    const bar = ${BAR};
    const b = bar && Array.from(bar.querySelectorAll('button'))
      .find((x) => x.textContent.trim() === 'Dismiss');
    return !!b && b.getClientRects().length > 0;
  })()`, 10000);
  await t.eval(`Array.from(${BAR}.querySelectorAll('button'))
    .find((b) => b.textContent.trim() === 'Dismiss').click(); true`);
  await t.wait(`!(${shown(BAR)})`, 10000);
}

async function waitIndexBase(t, folderId, relPath, baseSha, timeoutMs = 10000) {
  return t.waitFor(() => {
    const idx = t.index(folderId);
    const entry = idx && idx.entries && idx.entries[relPath];
    return entry && entry.serverSha256 === baseSha ? idx : null;
  }, 'index ' + relPath + ' base ' + baseSha, timeoutMs);
}

module.exports = {
  name: 'download-newer',
  timeoutMs: 300000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')", 30000);
    const docsId = await t.folderId();
    const place = t.filesPath('.');
    const index = () => t.index(docsId);

    const readmeLocal = t.readLocal(README_PATH);
    if (!readmeLocal) t.fail('readme.txt is missing locally before the baseline backup');
    const readmeBaseText = readmeLocal.toString();

    // --- Baseline: one backup gives every local file a server base in the index.
    await backUpCard(t, docsId);
    await t.waitFor(async () => {
      const folder = await t.folder(docsId);
      return folder.last_checked_at > 0 ? folder : null;
    }, 'Documents last_checked_at > 0', 60000);
    const baseFiles = [
      [README_PATH, readmeBaseText],
      [VERSIONS_PATH, t.readLocal(VERSIONS_PATH).toString()],
      [TODO_PATH, t.readLocal(TODO_PATH).toString()],
      [LONG_PATH, t.readLocal(LONG_PATH).toString()],
    ];
    const baseline = await t.waitFor(() => {
      const idx = index();
      return idx && idx.entries
        && baseFiles.every(([p]) => {
          const e = idx.entries[p];
          return e && typeof e.sha256 === 'string' && typeof e.serverSha256 === 'string'
            && e.serverSha256;
        })
        ? idx : null;
    }, 'the baseline index entries with server bases', 30000);
    for (const [p, text] of baseFiles) {
      const e = baseline.entries[p];
      if (e.sha256 !== sha256(text) || e.serverSha256 !== sha256(text)) {
        t.fail('baseline index ' + p + ' is ' + js(e) + ', expected sha and base ' + sha256(text));
      }
    }

    // --- One base-backed newer (todo.md), one legacy entry without a server base
    // (readme.txt) newer on the server, and one outdated local edit (versions.txt).
    const legacyIndex = index();
    if (!legacyIndex || !legacyIndex.entries || !legacyIndex.entries[README_PATH]) {
      t.fail('index has no readme entry before the legacy setup');
    }
    delete legacyIndex.entries[README_PATH].serverSha256;
    writeIndex(t, docsId, legacyIndex);

    const readmeServerMtime = Date.now();
    setMtime(t.filesPath(README_PATH), readmeServerMtime - 3600000);
    await t.putServerFile(docsId, README_PATH, README_1, { mtimeMs: readmeServerMtime });
    const todoServerMtime = Date.now();
    await t.putServerFile(docsId, TODO_PATH, TODO_1, { mtimeMs: todoServerMtime });
    const readme1 = await serverFile(t, docsId, README_PATH);
    if (readme1.sha !== sha256(README_1)) {
      t.fail('server readme.txt sha is ' + readme1.sha + ', expected ' + sha256(README_1));
    }
    const todo1 = await serverFile(t, docsId, TODO_PATH);
    if (todo1.sha !== sha256(TODO_1)) {
      t.fail('server notes/todo.md sha is ' + todo1.sha + ', expected ' + sha256(TODO_1));
    }
    const serverOnly0 = await serverFile(t, docsId, SERVER_ONLY_PATH);
    if (serverOnly0.sha !== sha256(SERVER_ONLY_TEXT)) {
      t.fail('seeded server only.txt sha is ' + serverOnly0.sha + ', expected ' + sha256(SERVER_ONLY_TEXT));
    }
    t.writeLocal(VERSIONS_PATH, OUTDATED_EDIT);

    await refreshChanges(t, docsId);
    await waitCard(t, docsId, 'Newer on server · 2 files', 'warn');
    await waitNewerButton(t, docsId);
    await t.shot('download-newer-card');

    // --- The card's Download newer files button opens the Folder view and list modal.
    await clickCardNewerButton(t, docsId);
    await t.wait("document.getElementById('download-modal')", 20000);
    await t.waitDownloadList(20000);
    const modal3 = await readModal(t);
    const bytes3 = Buffer.byteLength(SERVER_ONLY_TEXT)
      + Buffer.byteLength(TODO_1) + Buffer.byteLength(README_1);
    if (bytes3 >= 1024) t.fail('expected the test summary size in bytes, got ' + bytes3);
    const summary3 = bytes3 + ' B into ' + place
      + '. 2 newer files replace the local copies only if they did not change here.';
    const rows3 = [
      { name: SERVER_ONLY_PATH, tag: null },
      { name: TODO_PATH, tag: 'Newer on server' },
      { name: README_PATH, tag: 'Newer on server' },
    ];
    const missingOutdated = modal3.rows.some((r) =>
      r.name === VERSIONS_PATH || r.name === LONG_PATH);
    if (missingOutdated) {
      t.fail('the download dialog includes an outdated/unchanged file: ' + js(modal3.rows));
    }
    if (modal3.title !== 'Download 3 files?' || modal3.summary !== summary3
      || modal3.confirm !== 'Download 3 files') {
      t.fail('the download dialog reads ' + js({ title: modal3.title, summary: modal3.summary, confirm: modal3.confirm })
        + ', expected title Download 3 files?, summary ' + js(summary3));
    }
    const gotRows3 = modal3.rows.map((r) => ({ name: r.name, tag: r.tag }));
    if (js(gotRows3) !== js(rows3)) {
      t.fail('the download dialog row tags are ' + js(gotRows3) + ', expected ' + js(rows3));
    }
    await t.shot('download-newer-modal');

    const localBeforeCancel = {
      readme: t.readLocal(README_PATH),
      todo: t.readLocal(TODO_PATH),
      versions: t.readLocal(VERSIONS_PATH),
      serverOnly: t.readLocal(SERVER_ONLY_PATH),
    };
    const indexBeforeCancel = JSON.stringify(index());
    await t.click('#download-modal .modal-close');
    await t.wait("!document.getElementById('download-modal')", 10000);
    if (!t.readLocal(README_PATH) || t.readLocal(README_PATH).toString() !== readmeBaseText
      || !t.readLocal(TODO_PATH) || t.readLocal(TODO_PATH).toString() !== baseFiles[2][1]
      || !t.readLocal(VERSIONS_PATH) || t.readLocal(VERSIONS_PATH).toString() !== OUTDATED_EDIT
      || t.readLocal(SERVER_ONLY_PATH) !== null
      || localBeforeCancel.serverOnly !== null) {
      t.fail('Cancel changed the local files');
    }
    if (JSON.stringify(index()) !== indexBeforeCancel) {
      t.fail('Cancel changed the engine index');
    }
    const readmeAfterCancel = await serverFile(t, docsId, README_PATH);
    const todoAfterCancel = await serverFile(t, docsId, TODO_PATH);
    const serverOnlyAfterCancel = await serverFile(t, docsId, SERVER_ONLY_PATH);
    if (readmeAfterCancel.sha !== sha256(README_1) || readmeAfterCancel.count !== readme1.count
      || todoAfterCancel.sha !== sha256(TODO_1) || todoAfterCancel.count !== todo1.count
      || serverOnlyAfterCancel.sha !== sha256(SERVER_ONLY_TEXT)
      || serverOnlyAfterCancel.count !== serverOnly0.count) {
      t.fail('Cancel changed the server records');
    }

    // --- Unlisted local edit of a listed newer file (the legacy readme): confirm fails
    // local_changed for it, the other files succeed, nothing is uploaded.
    t.writeLocal(README_PATH, UNLISTED_README);
    setMtime(t.filesPath(README_PATH), readmeServerMtime - 3600000);
    await reopenFolder(t, docsId);
    await waitDownloadButton(t, 'Download 3 files');
    await t.downloadFromView();
    const bar4 = await waitBarEnd(t);
    expectBar(t, bar4, 'Downloaded 2 of 3 files. 1 could not be downloaded.',
      [README_PATH + ' — ' + LOCAL_CHANGED_TEXT]);

    expectLocalText(t, README_PATH, UNLISTED_README,
      'local readme.txt after the unlisted edit was refused');
    const readmeAfter4 = await serverFile(t, docsId, README_PATH);
    if (readmeAfter4.sha !== sha256(README_1) || readmeAfter4.count !== readme1.count) {
      t.fail('the refused readme.txt replace changed the server: '
        + js({ sha: readmeAfter4.sha, count: readmeAfter4.count })
        + ', expected ' + js({ sha: sha256(README_1), count: readme1.count }));
    }
    if (readmeAfter4.versions.some((v) => v.sha256 === sha256(UNLISTED_README))) {
      t.fail('the unlisted local readme edit was uploaded as a server version');
    }
    const idx4 = index();
    const readmeEntry4 = idx4 && idx4.entries && idx4.entries[README_PATH];
    if (!readmeEntry4 || (readmeEntry4.serverSha256 !== null
      && readmeEntry4.serverSha256 !== undefined)
      || readmeEntry4.sha256 !== sha256(UNLISTED_README)) {
      t.fail('index readme.txt after the refused replace is ' + js(readmeEntry4)
        + ', expected the unlisted sha with no base');
    }
    // Other files in the same job succeeded and no version appeared for them.
    expectLocalText(t, TODO_PATH, TODO_1, 'local notes/todo.md after the mixed job');
    expectLocalMtime(t, TODO_PATH, todoServerMtime);
    await waitIndexBase(t, docsId, TODO_PATH, sha256(TODO_1));
    await t.waitIndexNoPending(docsId, TODO_PATH);
    const todoAfter4 = await serverFile(t, docsId, TODO_PATH);
    if (todoAfter4.sha !== sha256(TODO_1) || todoAfter4.count !== todo1.count) {
      t.fail('the mixed job changed notes/todo.md on the server: '
        + js({ sha: todoAfter4.sha, count: todoAfter4.count })
        + ', expected ' + js({ sha: sha256(TODO_1), count: todo1.count }));
    }
    expectLocalText(t, SERVER_ONLY_PATH, SERVER_ONLY_TEXT, 'local server only.txt after the mixed job');
    await t.waitIndexNoPending(docsId, SERVER_ONLY_PATH);
    const serverOnlyAfter4 = await serverFile(t, docsId, SERVER_ONLY_PATH);
    if (serverOnlyAfter4.sha !== sha256(SERVER_ONLY_TEXT)
      || serverOnlyAfter4.count !== serverOnly0.count) {
      t.fail('the mixed job changed server only.txt on the server');
    }
    expectLocalText(t, VERSIONS_PATH, OUTDATED_EDIT, 'local versions.txt after the mixed job');
    expectNoTemp(t, 'after the refused readme.txt replace');
    await dismissBar(t);

    // --- Legacy index entry replaced cleanly; its base is updated from null.
    t.writeLocal(README_PATH, readmeBaseText);
    setMtime(t.filesPath(README_PATH), readmeServerMtime - 60000);
    await reopenFolder(t, docsId);
    await waitDownloadButton(t, 'Download 1 file');
    await t.downloadFromView();
    const bar5 = await waitBarEnd(t);
    expectBar(t, bar5, 'Downloaded 1 file.', []);
    expectLocalText(t, README_PATH, README_1, 'local readme.txt after the legacy replace');
    expectLocalMtime(t, README_PATH, readmeServerMtime);
    await waitIndexBase(t, docsId, README_PATH, sha256(README_1));
    await t.waitIndexNoPending(docsId, README_PATH);
    const readmeAfter5 = await serverFile(t, docsId, README_PATH);
    if (readmeAfter5.sha !== sha256(README_1) || readmeAfter5.count !== readme1.count) {
      t.fail('the legacy replace changed readme.txt on the server: '
        + js({ sha: readmeAfter5.sha, count: readmeAfter5.count })
        + ', expected ' + js({ sha: sha256(README_1), count: readme1.count }));
    }
    expectNoTemp(t, 'after the legacy replace');
    await dismissBar(t);

    // --- Deleted local file during a held download: local_changed, path stays absent.
    const longServerMtime = Date.now();
    await t.putServerFile(docsId, LONG_PATH, LONG_1, { mtimeMs: longServerMtime });
    const long1 = await serverFile(t, docsId, LONG_PATH);
    if (long1.sha !== sha256(LONG_1)) {
      t.fail('server ' + LONG_PATH + ' sha is ' + long1.sha + ', expected ' + sha256(LONG_1));
    }
    await reopenFolder(t, docsId);
    await waitDownloadButton(t, 'Download 1 file');
    t.writeScenario([{
      match: { route: 'get-file-content', path: LONG_PATH },
      count: 1,
      action: { type: 'stall', bytes: 1, ms: 30000 },
    }]);
    await t.downloadFromView();
    await t.waitFor(() => t.scenarioHit(), 'the held download of ' + LONG_PATH, 20000);
    t.removeLocal(LONG_PATH);
    t.releaseScenario();
    const bar6 = await waitBarEnd(t, 30000);
    expectBar(t, bar6, 'Downloaded 0 of 1 file. 1 could not be downloaded.',
      [LONG_PATH + ' — ' + LOCAL_CHANGED_TEXT]);
    if (t.localExists(LONG_PATH)) {
      t.fail(LONG_PATH + ' was recreated after it was deleted during the download');
    }
    const longAfter6 = await serverFile(t, docsId, LONG_PATH);
    if (longAfter6.sha !== sha256(LONG_1) || longAfter6.count !== long1.count) {
      t.fail('the deleted-file failure changed ' + LONG_PATH + ' on the server: '
        + js({ sha: longAfter6.sha, count: longAfter6.count })
        + ', expected ' + js({ sha: sha256(LONG_1), count: long1.count }));
    }
    const idx6 = index();
    const longEntry6 = idx6 && idx6.entries && idx6.entries[LONG_PATH];
    if (!longEntry6 || longEntry6.serverSha256 !== sha256(baseFiles[3][1])) {
      t.fail('index ' + LONG_PATH + ' base changed after the deleted-file failure: '
        + js(longEntry6));
    }
    expectNoTemp(t, 'after the deleted-file failure');
    await dismissBar(t);
    t.clearScenario();
    // Put the local file back as the server's current content so later phases only see
    // the candidates they set up (the absence check above already ran).
    t.writeLocal(LONG_PATH, LONG_1);
    setMtime(t.filesPath(LONG_PATH), longServerMtime);

    // --- Clean confirm: bytes, mtime, index base, no upload/version/pending/temp.
    const todo2Mtime = Date.now();
    const readme2Mtime = Date.now();
    await t.putServerFile(docsId, TODO_PATH, TODO_2, { mtimeMs: todo2Mtime });
    await t.putServerFile(docsId, README_PATH, README_2, { mtimeMs: readme2Mtime });
    const todo2 = await serverFile(t, docsId, TODO_PATH);
    const readme2 = await serverFile(t, docsId, README_PATH);
    if (todo2.sha !== sha256(TODO_2) || readme2.sha !== sha256(README_2)) {
      t.fail('the clean-confirm server versions are wrong');
    }
    await reopenFolder(t, docsId);
    await waitDownloadButton(t, 'Download 2 files');
    await t.downloadFromView();
    const bar7 = await waitBarEnd(t);
    expectBar(t, bar7, 'Downloaded 2 files.', []);

    expectLocalText(t, TODO_PATH, TODO_2, 'local notes/todo.md after the clean confirm');
    expectLocalMtime(t, TODO_PATH, todo2Mtime);
    expectLocalText(t, README_PATH, README_2, 'local readme.txt after the clean confirm');
    expectLocalMtime(t, README_PATH, readme2Mtime);
    await waitIndexBase(t, docsId, TODO_PATH, sha256(TODO_2));
    await waitIndexBase(t, docsId, README_PATH, sha256(README_2));
    await t.waitIndexNoPending(docsId, TODO_PATH);
    await t.waitIndexNoPending(docsId, README_PATH);
    const idx7 = index();
    if (idx7.serverUrl === null || idx7.root === null) t.fail('index link fields are not set');
    if (idx7.pendingRestore && Object.prototype.hasOwnProperty.call(idx7.pendingRestore, TODO_PATH)) {
      t.fail('index notes/todo.md still has pendingRestore after the clean confirm');
    }
    if (idx7.pendingRestore && Object.prototype.hasOwnProperty.call(idx7.pendingRestore, README_PATH)) {
      t.fail('index readme.txt still has pendingRestore after the clean confirm');
    }
    const todoAfter7 = await serverFile(t, docsId, TODO_PATH);
    const readmeAfter7 = await serverFile(t, docsId, README_PATH);
    if (todoAfter7.sha !== sha256(TODO_2) || todoAfter7.count !== todo2.count
      || readmeAfter7.sha !== sha256(README_2) || readmeAfter7.count !== readme2.count) {
      t.fail('the clean confirm uploaded a version: '
        + js({ todo: { sha: todoAfter7.sha, count: todoAfter7.count },
          readme: { sha: readmeAfter7.sha, count: readmeAfter7.count } }));
    }
    expectNoTemp(t, 'after the clean confirm');
    await dismissBar(t);
    await t.shot('download-newer-clean');

    // --- Conflict exclusion: only the newer file is listed, not conflict or outdated.
    t.writeLocal(LONG_PATH, LONG_LOCAL_CONFLICT);
    const longConflictMtime = Date.now();
    await t.putServerFile(docsId, LONG_PATH, LONG_SERVER_CONFLICT, { mtimeMs: longConflictMtime });
    const todo3Mtime = Date.now();
    await t.putServerFile(docsId, TODO_PATH, TODO_3, { mtimeMs: todo3Mtime });
    const longConflict = await serverFile(t, docsId, LONG_PATH);
    const todo3 = await serverFile(t, docsId, TODO_PATH);
    if (longConflict.sha !== sha256(LONG_SERVER_CONFLICT) || todo3.sha !== sha256(TODO_3)) {
      t.fail('the conflict-exclusion server versions are wrong');
    }
    await t.eval("document.getElementById('all-folders-btn').click(); true");
    await t.wait(`!!(${t.cardJs(docsId)}) && !!(${t.cardJs(docsId)}).querySelector('.backup-folder-btn')`, 20000);
    await refreshChanges(t, docsId);
    await waitCard(t, docsId, 'Conflict · 1 file changed here and on the server', 'warn');
    await waitNewerButton(t, docsId);
    await clickCardNewerButton(t, docsId);
    await t.wait("document.getElementById('download-modal')", 20000);
    await t.waitDownloadList(20000);
    const modal8 = await readModal(t);
    const summary8 = Buffer.byteLength(TODO_3) + ' B into ' + place
      + '. 1 newer file replaces the local copy only if it did not change here.';
    if (modal8.title !== 'Download 1 file?' || modal8.summary !== summary8
      || modal8.confirm !== 'Download 1 file') {
      t.fail('the conflict-exclusion dialog reads '
        + js({ title: modal8.title, summary: modal8.summary, confirm: modal8.confirm })
        + ', expected title Download 1 file?, summary ' + js(summary8));
    }
    const gotRows8 = modal8.rows.map((r) => ({ name: r.name, tag: r.tag }));
    const wantRows8 = [{ name: TODO_PATH, tag: 'Newer on server' }];
    if (js(gotRows8) !== js(wantRows8)) {
      t.fail('the conflict-exclusion dialog lists ' + js(gotRows8) + ', expected ' + js(wantRows8));
    }
    await t.click('#download-modal .modal-close');
    await t.wait("!document.getElementById('download-modal')", 10000);
    expectLocalText(t, LONG_PATH, LONG_LOCAL_CONFLICT, 'local conflict file after Cancel');
    expectLocalText(t, VERSIONS_PATH, OUTDATED_EDIT, 'local versions.txt after Cancel');
    const longAfter8 = await serverFile(t, docsId, LONG_PATH);
    if (longAfter8.sha !== sha256(LONG_SERVER_CONFLICT)
      || longAfter8.count !== longConflict.count) {
      t.fail('Cancel changed the conflict file on the server');
    }
    const versionsAfter8 = await serverFile(t, docsId, VERSIONS_PATH);
    if (versionsAfter8.sha !== sha256(baseFiles[1][1])) {
      t.fail('the server versions.txt changed before the later phases');
    }

    // --- Mid-job local edit during the held content download: local_changed, failure list.
    await waitDownloadButton(t, 'Download 1 file');
    t.writeScenario([{
      match: { route: 'get-file-content', path: TODO_PATH },
      count: 1,
      action: { type: 'stall', bytes: 1, ms: 30000 },
    }]);
    await t.downloadFromView();
    await t.waitFor(() => t.scenarioHit(), 'the held content download of ' + TODO_PATH, 20000);
    t.writeLocal(TODO_PATH, UNLISTED_TODO_MID);
    t.releaseScenario();
    const bar9 = await waitBarEnd(t);
    expectBar(t, bar9, 'Downloaded 0 of 1 file. 1 could not be downloaded.',
      [TODO_PATH + ' — ' + LOCAL_CHANGED_TEXT]);
    expectLocalText(t, TODO_PATH, UNLISTED_TODO_MID,
      'local notes/todo.md after the mid-job edit was refused');
    const todoAfter9 = await serverFile(t, docsId, TODO_PATH);
    if (todoAfter9.sha !== sha256(TODO_3) || todoAfter9.count !== todo3.count) {
      t.fail('the mid-job edit refusal changed notes/todo.md on the server: '
        + js({ sha: todoAfter9.sha, count: todoAfter9.count })
        + ', expected ' + js({ sha: sha256(TODO_3), count: todo3.count }));
    }
    if (todoAfter9.versions.some((v) => v.sha256 === sha256(UNLISTED_TODO_MID))) {
      t.fail('the mid-job local todo edit was uploaded as a version');
    }
    const idx9 = index();
    const todoEntry9 = idx9 && idx9.entries && idx9.entries[TODO_PATH];
    if (!todoEntry9 || todoEntry9.serverSha256 !== sha256(TODO_2)) {
      t.fail('index notes/todo.md base after the mid-job refusal is ' + js(todoEntry9)
        + ', expected ' + sha256(TODO_2));
    }
    expectNoTemp(t, 'after the mid-job edit refusal');
    await dismissBar(t);
    t.clearScenario();

    // --- Held Cancel: old bytes, no temp, old base, then the retry succeeds.
    const readme3Mtime = Date.now();
    await t.putServerFile(docsId, README_PATH, README_3, { mtimeMs: readme3Mtime });
    const readme3 = await serverFile(t, docsId, README_PATH);
    if (readme3.sha !== sha256(README_3)) {
      t.fail('server readme.txt sha is ' + readme3.sha + ', expected ' + sha256(README_3));
    }
    await reopenFolder(t, docsId);
    await waitDownloadButton(t, 'Download 1 file');
    t.writeScenario([{
      match: { route: 'get-file-content', path: README_PATH },
      count: 1,
      action: { type: 'stall', bytes: 1, ms: 30000 },
    }]);
    await t.downloadFromView();
    await t.waitFor(() => t.scenarioHit(), 'the held replacement of ' + README_PATH, 20000);
    await t.wait(barHas('Downloading'), 10000);
    expectLocalText(t, README_PATH, README_2,
      'local readme.txt while the replacement is held');
    const idxBefore10 = index();
    const readmeBase10 = idxBefore10 && idxBefore10.entries && idxBefore10.entries[README_PATH]
      && idxBefore10.entries[README_PATH].serverSha256;
    if (readmeBase10 !== sha256(README_2)) {
      t.fail('index readme.txt base before Cancel is ' + js(readmeBase10)
        + ', expected ' + sha256(README_2));
    }
    await t.eval(`(() => {
      const bar = ${BAR};
      const b = Array.from(bar.querySelectorAll('button'))
        .find((x) => x.textContent.trim() === 'Cancel');
      if (!b) throw new Error('no Cancel button in the download bar');
      b.click();
      return true;
    })()`);
    const bar10 = await waitBarEnd(t);
    expectBar(t, bar10, 'Cancelled. 0 of 1 downloaded.', []);
    await t.waitFor(() => t.scenarioClosed() === 1, 'the closed download connection', 5000);
    expectLocalText(t, README_PATH, README_2, 'local readme.txt after Cancel');
    expectNoTemp(t, 'after the held Cancel');
    const idxAfter10 = index();
    const readmeBaseAfter10 = idxAfter10 && idxAfter10.entries && idxAfter10.entries[README_PATH]
      && idxAfter10.entries[README_PATH].serverSha256;
    if (readmeBaseAfter10 !== sha256(README_2)) {
      t.fail('Cancel changed the index readme.txt base to ' + js(readmeBaseAfter10));
    }
    const readmeAfter10 = await serverFile(t, docsId, README_PATH);
    if (readmeAfter10.sha !== sha256(README_3) || readmeAfter10.count !== readme3.count) {
      t.fail('Cancel changed readme.txt on the server');
    }
    await dismissBar(t);
    t.clearScenario();

    await waitDownloadButton(t, 'Download 1 file');
    await t.downloadFromView();
    const bar11 = await waitBarEnd(t);
    expectBar(t, bar11, 'Downloaded 1 file.', []);
    expectLocalText(t, README_PATH, README_3, 'local readme.txt after the retry');
    expectLocalMtime(t, README_PATH, readme3Mtime);
    await waitIndexBase(t, docsId, README_PATH, sha256(README_3));
    await t.waitIndexNoPending(docsId, README_PATH);
    const readmeAfter11 = await serverFile(t, docsId, README_PATH);
    if (readmeAfter11.sha !== sha256(README_3) || readmeAfter11.count !== readme3.count) {
      t.fail('the retried replacement uploaded a version: '
        + js({ sha: readmeAfter11.sha, count: readmeAfter11.count }));
    }
    expectNoTemp(t, 'after the retried replacement');
    await dismissBar(t);

    await t.shot('download-newer-done');
  },
};
