'use strict';

// Newer server file and conflict: a newer server version is offer-only (the
// card and the row name it, one click downloads it, and nothing is uploaded
// over it), and a two-sided edit stops the backup and is resolved through the
// conflict modal either way. Every check reads the fake server over the real
// routes, the local bytes and mtime on disk, and the engine index. Every wait
// is a poll; no sleeps.

const fs = require('fs');
const sha256 = require('../../sha256');

const NEWER_TEXT = 'Newer from the other PC.\n';
const LOCAL_CONFLICT_TEXT = 'Local conflict edit from this PC.\n';
const SERVER_CONFLICT_TEXT = 'Server conflict version from another PC.\n';
const LOCAL_EDIT_TEXT = 'Local edit that is not in the history.\n';
const SERVER_WIN_TEXT = 'Server version wins.\n';

const js = (value) => JSON.stringify(value);

// Filesystem mtimeMs can carry a fractional part or round by 1 ms across the
// server's integer mtime_ms, so preserved mtimes compare with +-1 ms tolerance.
function mtimeClose(actual, expected) {
  return Number.isFinite(actual) && Number.isFinite(expected)
    && Math.abs(actual - expected) <= 1;
}

function checkMtime(t, label, actual, expected) {
  if (!mtimeClose(actual, expected)) {
    t.fail(label + ' is ' + actual + ' ms, expected ' + expected
      + ' ms (within 1 ms)');
  }
}

/** Polls one file on the server through the real GET file route. */
async function waitFile(t, folderId, path, what) {
  return t.waitFor(async () => {
    const res = await t.fileResponse(folderId, path);
    return res.status === 200 && res.body && res.body.file && res.body.file.current
      ? res.body : null;
  }, what);
}

async function waitCard(t, folderId, words, tone) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return !!span && span.textContent === ${js(words)} && span.dataset.tone === ${js(tone)};
  })()`, 30000);
}

async function waitCardStatusNotMatching(t, folderId, text) {
  await t.wait(`(() => {
    const card = ${t.cardJs(folderId)};
    const span = card && card.querySelector('.folder-card-name-row .folder-status');
    return !!span && !span.textContent.includes(${js(text)});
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

async function backUpNow(t) {
  await t.wait(`(() => {
    const btn = document.getElementById('backup-now-btn');
    return !!btn && !btn.disabled;
  })()`, 30000);
  await t.click('#backup-now-btn');
}

/** Waits for the conflict modal and for the server row to replace Loading…. */
async function waitConflictModal(t, versionText) {
  await t.wait("document.getElementById('conflict-modal')", 20000);
  await t.wait(`(() => {
    const modal = document.getElementById('conflict-modal');
    if (!modal) return false;
    const server = modal.querySelector('.conflict-server');
    const use = modal.querySelector('.conflict-use-server-btn');
    return !!server && !!use && !use.disabled
      && !/Loading/.test(server.textContent)
      && server.textContent.includes(${js(versionText)});
  })()`, 20000);
  const modal = await t.eval(`(() => {
    const modal = document.getElementById('conflict-modal');
    const local = modal && modal.querySelector('.conflict-local');
    const server = modal && modal.querySelector('.conflict-server');
    const keep = modal && modal.querySelector('.conflict-keep-local-btn');
    const use = modal && modal.querySelector('.conflict-use-server-btn');
    return {
      text: modal ? modal.textContent : '',
      local: local ? local.textContent : '',
      server: server ? server.textContent : '',
      keep: !!keep,
      use: !!use,
    };
  })()`);
  if (!modal.keep || !modal.use) {
    t.fail('conflict modal buttons are ' + js(modal) + ', expected both keep-local and use-server');
  }
  return modal;
}

module.exports = {
  name: 'newer-server-conflict',
  timeoutMs: 240000,

  async run(t) {
    await t.wait("document.querySelectorAll('.folder-card').length >= 2", 30000);
    const docsId = await t.folderId();

    // --- Baseline: one backup gives the index a server base for every file.
    await backUpCard(t, docsId);
    await t.waitFor(async () => {
      const folder = await t.folder(docsId);
      return folder.last_checked_at > 0 ? folder : null;
    }, 'Documents last_checked_at > 0', 60000);

    const todoLocal = t.readLocal('notes/todo.md');
    if (!todoLocal) t.fail('notes/todo.md is missing on the PC before the baseline backup');
    const todoBaseSha = sha256(todoLocal);
    const baseline = await t.waitFor(() => {
      const idx = t.index(docsId);
      return idx && idx.entries && idx.entries['notes/todo.md']
        && idx.entries['readme.txt'] && idx.entries['versions.txt'] ? idx : null;
    }, 'the engine index to hold the baseline entries');
    if (baseline.entries['notes/todo.md'].serverSha256 !== todoBaseSha) {
      t.fail('baseline index notes/todo.md serverSha256 is '
        + baseline.entries['notes/todo.md'].serverSha256 + ', expected ' + todoBaseSha);
    }
    const readmeLocal = t.readLocal('readme.txt');
    if (!readmeLocal) t.fail('readme.txt is missing on the PC before the baseline backup');
    const baselineReadmeSha = baseline.entries['readme.txt'].serverSha256;
    if (baselineReadmeSha !== sha256(readmeLocal)) {
      t.fail('baseline index readme.txt serverSha256 is ' + baselineReadmeSha
        + ', expected ' + sha256(readmeLocal));
    }

    // --- Server newer: offer-only, nothing is uploaded over it.
    await t.putServerFile(docsId, 'notes/todo.md', NEWER_TEXT, { mtimeMs: Date.now() });
    const s1Body = await waitFile(t, docsId, 'notes/todo.md', 'the newer notes/todo.md on the server');
    const S1 = s1Body.file.current.sha256;
    const C1 = s1Body.versions.length;
    const serverVersion = s1Body.file.current;
    if (S1 !== sha256(NEWER_TEXT)) {
      t.fail('server notes/todo.md sha is ' + S1 + ', expected ' + sha256(NEWER_TEXT));
    }

    await t.eval(`window.electronAPI.refreshChanges(${docsId})`);
    await waitCard(t, docsId, 'Newer on server · 1 file', 'warn');
    await t.shot('newer-server-conflict-card');

    const s1AfterScan = await waitFile(t, docsId, 'notes/todo.md', 'notes/todo.md after the change scan');
    if (s1AfterScan.file.current.sha256 !== S1 || s1AfterScan.versions.length !== C1) {
      t.fail('the change scan changed notes/todo.md on the server: '
        + js({ sha: s1AfterScan.file.current.sha256, count: s1AfterScan.versions.length })
        + ', expected ' + js({ sha: S1, count: C1 }));
    }
    const localAfterScan = t.readLocal('notes/todo.md');
    if (!localAfterScan || localAfterScan.toString() !== todoLocal.toString()) {
      t.fail('notes/todo.md local bytes changed before the download: '
        + js(localAfterScan && localAfterScan.toString()));
    }
    const indexAfterScan = t.index(docsId);
    if (!indexAfterScan || !indexAfterScan.entries['notes/todo.md']
      || indexAfterScan.entries['notes/todo.md'].serverSha256 !== todoBaseSha) {
      t.fail('the change scan changed the index base for notes/todo.md');
    }

    // --- Download the newer server version: offer-only proven before the click.
    await t.openFolderCard(docsId);
    await t.wait("document.querySelector('#backup-now-btn')", 20000);
    await t.clickInRow(t.rowJs('notes'), 'notes', 'row', '.tree-toggle');
    await t.waitRowStatusText('todo.md', 'Newer on server', 20000);
    await t.waitRowClass('todo.md', 'newer-file', 20000);
    await t.wait(`(${t.rowJs('todo.md')}).querySelector('.newer-download-btn')`, 20000);
    await t.shot('newer-server-conflict-row');

    const localBeforeDownload = t.readLocal('notes/todo.md');
    if (!localBeforeDownload || localBeforeDownload.toString() !== todoLocal.toString()) {
      t.fail('notes/todo.md local bytes are not the old copy before the download click: '
        + js(localBeforeDownload && localBeforeDownload.toString()));
    }

    await t.clickRowButton('todo.md', '.newer-download-btn');
    await t.waitRowStatusText('todo.md', 'Backed up', 30000);

    const downloaded = t.readLocal('notes/todo.md');
    if (!downloaded || downloaded.toString() !== NEWER_TEXT) {
      t.fail('notes/todo.md local bytes after the download are '
        + js(downloaded && downloaded.toString()) + ', expected ' + js(NEWER_TEXT));
    }
    const downloadedMtime = fs.statSync(t.filesPath('notes/todo.md')).mtimeMs;
    checkMtime(t, 'notes/todo.md mtime after the download', downloadedMtime,
      serverVersion.mtime_ms);
    const s1AfterDownload = await waitFile(t, docsId, 'notes/todo.md', 'notes/todo.md after the download');
    if (s1AfterDownload.file.current.sha256 !== S1
      || s1AfterDownload.versions.length !== C1) {
      t.fail('the download changed notes/todo.md on the server: '
        + js({ sha: s1AfterDownload.file.current.sha256, count: s1AfterDownload.versions.length })
        + ', expected ' + js({ sha: S1, count: C1 }));
    }
    const indexAfterDownload = await t.waitFor(() => {
      const idx = t.index(docsId);
      const entry = idx && idx.entries && idx.entries['notes/todo.md'];
      return entry && entry.serverSha256 === sha256(NEWER_TEXT) ? idx : null;
    }, 'the index notes/todo.md base to match the downloaded version');

    await t.click('#logo-btn');
    await waitCardStatusNotMatching(t, docsId, 'Newer on server');

    // --- Conflict: the backup stops on a two-sided edit and changes nothing.
    t.writeLocal('readme.txt', LOCAL_CONFLICT_TEXT);
    await t.putServerFile(docsId, 'readme.txt', SERVER_CONFLICT_TEXT, { mtimeMs: Date.now() });
    const s2Body = await waitFile(t, docsId, 'readme.txt', 'the server conflict readme.txt');
    const S2 = s2Body.file.current.sha256;
    const C2 = s2Body.versions.length;
    if (S2 !== sha256(SERVER_CONFLICT_TEXT)) {
      t.fail('server readme.txt sha is ' + S2 + ', expected ' + sha256(SERVER_CONFLICT_TEXT));
    }

    await backUpCard(t, docsId);
    await t.waitToast('1 file changed here and on the server', 30000);

    const s2AfterBackup = await waitFile(t, docsId, 'readme.txt', 'readme.txt after the stopped backup');
    if (s2AfterBackup.file.current.sha256 !== S2 || s2AfterBackup.versions.length !== C2) {
      t.fail('the stopped backup changed readme.txt on the server: '
        + js({ sha: s2AfterBackup.file.current.sha256, count: s2AfterBackup.versions.length })
        + ', expected ' + js({ sha: S2, count: C2 }));
    }
    const localAfterBackup = t.readLocal('readme.txt');
    if (!localAfterBackup || localAfterBackup.toString() !== LOCAL_CONFLICT_TEXT) {
      t.fail('the stopped backup changed local readme.txt: '
        + js(localAfterBackup && localAfterBackup.toString()));
    }
    await waitCard(t, docsId, 'Conflict · 1 file changed here and on the server', 'warn');

    const indexAfterConflict = t.index(docsId);
    const readmeEntry = indexAfterConflict && indexAfterConflict.entries
      && indexAfterConflict.entries['readme.txt'];
    if (!readmeEntry || readmeEntry.serverSha256 !== baselineReadmeSha) {
      t.fail('index readme.txt serverSha256 after the conflict is '
        + js(readmeEntry && readmeEntry.serverSha256) + ', expected the baseline ' + baselineReadmeSha);
    }
    if (readmeEntry.sha256 === sha256(LOCAL_CONFLICT_TEXT)) {
      t.fail('index readme.txt sha256 recorded the conflict edit instead of keeping the base');
    }

    // --- Resolve keep-local: the server gets this PC's version as the new current.
    await t.openFolderCard(docsId);
    await t.waitRow('readme.txt');
    await t.waitRowStatusText('readme.txt', 'Conflict', 20000);
    await t.waitRowClass('readme.txt', 'conflict-file', 20000);
    await t.wait(`(${t.rowJs('readme.txt')}).querySelector('.conflict-resolve-btn')`, 20000);
    await t.clickRowButton('readme.txt', '.conflict-resolve-btn');

    const readmeModal = await waitConflictModal(t, 'v' + C2);
    const readmeLocalMtime = fs.statSync(t.filesPath('readme.txt')).mtimeMs;
    const localSize = Buffer.byteLength(LOCAL_CONFLICT_TEXT) + ' B';
    const localDate = await t.eval(`window.DateFormat.formatDateTime(${readmeLocalMtime})`);
    const expectedLocal = localSize + ' · Modified ' + localDate;
    if (readmeModal.local !== expectedLocal) {
      t.fail('conflict modal local line is ' + js(readmeModal.local)
        + ', expected ' + js(expectedLocal));
    }
    const serverSize = Buffer.byteLength(SERVER_CONFLICT_TEXT) + ' B';
    const serverDate = await t.eval(`window.DateFormat.formatDateTime(${s2Body.file.current.mtime_ms})`);
    const expectedServerPrefix = 'v' + C2 + ' · ' + serverSize + ' · Modified ' + serverDate;
    if (!readmeModal.server.startsWith(expectedServerPrefix)) {
      t.fail('conflict modal server line is ' + js(readmeModal.server)
        + ', expected it to start with ' + js(expectedServerPrefix));
    }
    if (!readmeModal.text.includes('On this PC')
      || !readmeModal.text.includes('On the server')) {
      t.fail('conflict modal does not label both sides: ' + js(readmeModal.text));
    }
    if (!readmeModal.text.includes("Keep this PC's version")
      || !readmeModal.text.includes('Use the server version')) {
      t.fail('conflict modal does not include both action labels: ' + js(readmeModal.text));
    }
    await t.shot('newer-server-conflict-modal');

    await t.click('.conflict-keep-local-btn');
    await t.wait("!document.getElementById('conflict-modal')", 30000);

    const kept = await waitFile(t, docsId, 'readme.txt', 'readme.txt after keep-local');
    if (kept.file.current.sha256 !== sha256(LOCAL_CONFLICT_TEXT)) {
      t.fail('server readme.txt current sha after keep-local is '
        + kept.file.current.sha256 + ', expected ' + sha256(LOCAL_CONFLICT_TEXT));
    }
    if (kept.versions.length !== C2 + 1) {
      t.fail('readme.txt has ' + kept.versions.length
        + ' versions after keep-local, expected ' + (C2 + 1));
    }
    if (!kept.versions.some((v) => v.sha256 === S2)) {
      t.fail('the old server version ' + S2 + ' is not in readme.txt history after keep-local');
    }
    const keptMtime = fs.statSync(t.filesPath('readme.txt')).mtimeMs;
    checkMtime(t, 'server readme.txt mtime after keep-local',
      kept.file.current.mtime_ms, keptMtime);
    await t.waitRowStatusText('readme.txt', 'Backed up', 30000);

    const indexAfterKeep = t.index(docsId);
    const keptEntry = indexAfterKeep && indexAfterKeep.entries
      && indexAfterKeep.entries['readme.txt'];
    if (!keptEntry || keptEntry.serverSha256 !== sha256(LOCAL_CONFLICT_TEXT)) {
      t.fail('index readme.txt serverSha256 after keep-local is '
        + js(keptEntry && keptEntry.serverSha256) + ', expected ' + sha256(LOCAL_CONFLICT_TEXT));
    }
    if (indexAfterKeep.pendingRestore
      && Object.prototype.hasOwnProperty.call(indexAfterKeep.pendingRestore, 'readme.txt')) {
      t.fail('index readme.txt still has a pendingRestore marker after keep-local');
    }

    // --- Resolve use-server: local edit is preserved as a version, server wins.
    t.writeLocal('versions.txt', LOCAL_EDIT_TEXT);
    await t.putServerFile(docsId, 'versions.txt', SERVER_WIN_TEXT, { mtimeMs: Date.now() });
    const s3Body = await waitFile(t, docsId, 'versions.txt', 'the server versions.txt');
    const S3 = s3Body.file.current.sha256;
    const C3 = s3Body.versions.length;
    if (S3 !== sha256(SERVER_WIN_TEXT)) {
      t.fail('server versions.txt sha is ' + S3 + ', expected ' + sha256(SERVER_WIN_TEXT));
    }
    if (s3Body.versions.some((v) => v.sha256 === sha256(LOCAL_EDIT_TEXT))) {
      t.fail('the local edit is already in versions.txt history before the resolution');
    }

    await backUpNow(t);
    await t.waitToast('1 file changed here and on the server', 30000);

    const s3AfterBackup = await waitFile(t, docsId, 'versions.txt', 'versions.txt after the stopped backup');
    if (s3AfterBackup.file.current.sha256 !== S3 || s3AfterBackup.versions.length !== C3) {
      t.fail('the stopped backup changed versions.txt on the server: '
        + js({ sha: s3AfterBackup.file.current.sha256, count: s3AfterBackup.versions.length })
        + ', expected ' + js({ sha: S3, count: C3 }));
    }
    const localVersionsAfter = t.readLocal('versions.txt');
    if (!localVersionsAfter || localVersionsAfter.toString() !== LOCAL_EDIT_TEXT) {
      t.fail('the stopped backup changed local versions.txt: '
        + js(localVersionsAfter && localVersionsAfter.toString()));
    }
    await t.waitRowStatusText('versions.txt', 'Conflict', 20000);
    await t.waitRowClass('versions.txt', 'conflict-file', 20000);
    await t.clickRowButton('versions.txt', '.conflict-resolve-btn');

    await waitConflictModal(t, 'v' + C3);
    await t.click('.conflict-use-server-btn');
    await t.wait("!document.getElementById('conflict-modal')", 30000);
    await t.waitRowStatus('versions.txt', 'done', 30000);
    await t.waitRowStatusText('versions.txt', 'Backed up', 30000);

    const used = await waitFile(t, docsId, 'versions.txt', 'versions.txt after use-server');
    if (used.file.current.sha256 !== S3) {
      t.fail('server versions.txt current sha after use-server is '
        + used.file.current.sha256 + ', expected ' + S3);
    }
    if (used.versions.length !== C3 + 2) {
      t.fail('versions.txt has ' + used.versions.length
        + ' versions after use-server, expected ' + (C3 + 2));
    }
    if (!used.versions.some((v) => v.sha256 === sha256(LOCAL_EDIT_TEXT))) {
      t.fail('the preserved local edit ' + sha256(LOCAL_EDIT_TEXT)
        + ' is not in versions.txt history after use-server');
    }
    const usedLocal = t.readLocal('versions.txt');
    if (!usedLocal || usedLocal.toString() !== SERVER_WIN_TEXT) {
      t.fail('local versions.txt bytes after use-server are '
        + js(usedLocal && usedLocal.toString()) + ', expected ' + js(SERVER_WIN_TEXT));
    }
    const usedMtime = fs.statSync(t.filesPath('versions.txt')).mtimeMs;
    checkMtime(t, 'local versions.txt mtime after use-server', usedMtime,
      used.file.current.mtime_ms);
    const indexAfterUse = t.index(docsId);
    const usedEntry = indexAfterUse && indexAfterUse.entries
      && indexAfterUse.entries['versions.txt'];
    if (!usedEntry || usedEntry.serverSha256 !== S3) {
      t.fail('index versions.txt serverSha256 after use-server is '
        + js(usedEntry && usedEntry.serverSha256) + ', expected ' + S3);
    }
    await t.waitIndexNoPending(docsId, 'versions.txt');

    await t.shot('newer-server-conflict-resolved');
  },
};
