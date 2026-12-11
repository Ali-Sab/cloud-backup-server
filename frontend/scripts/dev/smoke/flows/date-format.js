'use strict';

// One date rule, every surface. The Account "Last used" line, the file
// details "Last backed up" row and its version history, the folder card's
// "Last upload" toggle and the Activity time toggle all render through
// window.DateFormat. Each surface is checked against the real server value
// it should show, formatted in the page by the same helper.

module.exports = {
  name: 'date-format',
  timeoutMs: 90000,

  async run(t) {
    // --- Dashboard: the card's Last upload time toggles to the one absolute form.
    // Auto-backup is off, so Documents has no check yet. The card shows the time
    // only when its status words say something else, so fail one backup first: a
    // refused folder list read stops the run before it uploads anything.
    await t.wait("document.querySelector('.folder-card')");
    const docsId = await t.folderId();
    const foldersRes = await t.api('GET', 'folders');
    if (foldersRes.status !== 200) t.fail('GET folders answered ' + foldersRes.status);
    const docs = ((foldersRes.body && foldersRes.body.folders) || [])
      .find((f) => f.id === docsId);
    if (!docs || !docs.last_backup_at) t.fail('Documents has no last_backup_at');
    if (docs.last_checked_at !== null) t.fail('Documents already has a check: ' + docs.last_checked_at);
    t.writeScenario([{
      match: { route: 'get-folders' },
      count: 1,
      action: { type: 'respond', status: 500, error: 'internal error' },
    }]);
    await t.eval(`(${t.cardJs(docsId)}).querySelector('.backup-folder-btn').click(); true`);
    await t.wait(`(${t.cardJs(docsId)}).querySelector('.folder-status').textContent === 'Backup failed'`, 30000);
    t.clearScenario();
    const stats = await t.eval(`document.querySelector('#folder-stats-${docsId}').textContent`);
    if (!stats.includes('Last upload ')) t.fail('the card stats read ' + JSON.stringify(stats));
    const cardSel = `.folder-card[data-folder-id="${docsId}"] .rel-time-btn`;
    const docsAbs = await t.eval(`window.DateFormat.formatDateTime(${docs.last_backup_at})`);
    const relBefore = await t.eval(`document.querySelector(${JSON.stringify(cardSel)}).textContent`);
    if (relBefore === docsAbs) {
      t.fail('the card time shows the absolute form before the click');
    }
    await t.click(cardSel);
    const docsShown = await t.eval(`document.querySelector(${JSON.stringify(cardSel)}).textContent`);
    if (docsShown !== docsAbs) {
      t.fail('the card time toggle shows ' + JSON.stringify(docsShown)
        + ', expected ' + JSON.stringify(docsAbs));
    }

    // --- Activity: the time toggle lands on the same absolute form, for the
    // server-read created_at of that row.
    await t.click('#history-nav-btn');
    const feed = await t.api('GET', 'history?limit=50');
    if (feed.status !== 200) t.fail('GET history answered ' + feed.status);
    const item = ((feed.body && feed.body.items) || [])
      .find((i) => i.path === 'server only.txt');
    if (!item) t.fail('history lists no server only.txt');
    const actAbs = await t.eval(`window.DateFormat.formatDateTime(${item.created_at})`);
    const row = t.historyRowJs('server only.txt');
    await t.wait(`!!(${row})`);
    const timeSel = `(${row}).querySelector('.history-item-time')`;
    const actBefore = await t.eval(`${timeSel}.textContent`);
    if (actBefore === actAbs) {
      t.fail('the activity time shows the absolute form before the click');
    }
    await t.clickInRow(row, 'server only.txt', 'activity row', '.history-item-time');
    await t.wait(`${timeSel}.textContent === ${JSON.stringify(actAbs)}`);

    // --- Account: old-laptop's "Last used" line is the helper's output for
    // its server-read last_used_at (the surface UI-DR-19 named).
    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-account');
    await t.wait("document.querySelectorAll('.device-item').length === 2");
    const devRes = await t.api('GET', 'devices');
    if (devRes.status !== 200) t.fail('GET devices answered ' + devRes.status);
    const old = ((devRes.body && devRes.body.devices) || [])
      .find((d) => d.device_name === 'old-laptop');
    if (!old) t.fail('GET devices lists no old-laptop');
    const metaExpected = 'Last used '
      + (await t.eval(`window.DateFormat.formatDateTime(${old.last_used_at})`));
    const meta = await t.eval(`(() => {
      const row = Array.from(document.querySelectorAll('.device-item')).find((li) => {
        const n = li.querySelector('.device-name');
        return n && n.textContent === 'old-laptop';
      });
      const m = row && row.querySelector('.device-meta');
      return m ? m.textContent : null;
    })()`);
    if (meta !== metaExpected) {
      t.fail('old-laptop "Last used" reads ' + JSON.stringify(meta)
        + ', expected ' + JSON.stringify(metaExpected));
    }

    // Back to the dashboard, then into Documents.
    await t.click('#account .view-back-btn');
    await t.wait("document.querySelector('.folder-card')");
    await t.click(`.folder-card[data-folder-id="${docsId}"] .open-folder-btn`);
    await t.wait(`!!(${t.rowJs('readme.txt')})`);

    // --- File details: "Last backed up" and the current version's history
    // row show the same created_at through the same format, byte for byte.
    await t.clickInRow(t.rowJs('readme.txt'), 'readme.txt', 'row', '.file-info-btn');
    const fileRes = await t.api('GET', `folders/${docsId}/file?path=readme.txt`);
    if (fileRes.status !== 200) t.fail('GET readme.txt answered ' + fileRes.status);
    const current = fileRes.body && fileRes.body.file && fileRes.body.file.current;
    if (!current || !current.created_at) t.fail('readme.txt has no current.created_at');
    const detAbs = await t.eval(`window.DateFormat.formatDateTime(${current.created_at})`);
    const ddSel = `(() => {
      const modal = document.getElementById('metadata-modal');
      if (!modal) return null;
      const dt = Array.from(modal.querySelectorAll('.meta-label'))
        .find((el) => el.textContent === 'Last backed up');
      return dt ? dt.nextElementSibling.textContent : null;
    })()`;
    await t.wait(`${ddSel} !== null`);
    const lastBackedUp = await t.eval(ddSel);
    if (lastBackedUp !== detAbs) {
      t.fail('"Last backed up" reads ' + JSON.stringify(lastBackedUp)
        + ', expected ' + JSON.stringify(detAbs));
    }
    const v3Sel = `(() => {
      const modal = document.getElementById('metadata-modal');
      if (!modal) return null;
      const b = Array.from(modal.querySelectorAll('.version-badge'))
        .find((el) => el.textContent === 'v3');
      return b ? b.closest('li').querySelector('.backup-history-item-date').textContent : null;
    })()`;
    await t.wait(`${v3Sel} !== null`);
    const v3Date = await t.eval(v3Sel);
    if (v3Date !== detAbs) {
      t.fail('the v3 history date reads ' + JSON.stringify(v3Date)
        + ', expected the same ' + JSON.stringify(detAbs) + ' as "Last backed up"');
    }

    await t.click('#metadata-modal .modal-close');
    await t.shot('date-format');
  },
};
