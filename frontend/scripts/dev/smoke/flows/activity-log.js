'use strict';

// Activity Log: every row names its event as a word (Backup or Restore — the
// two kinds the history feed can carry), the list opens with a header row that
// names the columns (a static first row, not sticky), the time toggle and the
// device column keep working, and the empty state shows no header. The rows are
// checked against the real feed over the docs/api.md route, in order, event by
// event.

const { assertContrast } = require('../contrast-check');

const RESTORE_TITLE = 'This version was created by restoring a previous version';

module.exports = {
  name: 'activity-log',

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('#history-nav-btn');
    await t.wait("document.querySelector('#history-list .history-item:not(.skeleton-row)')");

    // --- The header row leads the list and names every column.
    await t.wait(`(() => {
      const ul = document.getElementById('history-list');
      const head = ul && ul.querySelector('.history-header-row');
      if (!head || ul.firstElementChild !== head) return false;
      const cells = Array.from(head.children).map((c) => c.textContent);
      return JSON.stringify(cells)
        === JSON.stringify(['', 'File', 'Event', 'Time', 'Size', 'Version', 'Device']);
    })()`);

    await assertContrast(t,
      "document.querySelector('#history-list .history-header-row .history-head-event')",
      'header Event label', 4.5);

    // --- The seeded restore: readme.txt v3 states Restore and keeps its
    // provenance title; v2 stays a plain Backup.
    const restoreRow = t.historyRowJs('readme.txt', 'v3');
    await t.wait(`!!(${restoreRow})`);
    const restoreWord = await t.eval(
      `(${restoreRow}).querySelector('.history-item-event').textContent`);
    if (restoreWord !== 'Restore') {
      t.fail('readme.txt v3 event is ' + JSON.stringify(restoreWord) + ', expected "Restore"');
    }
    await assertContrast(t,
      `(${restoreRow}).querySelector('.history-item-event')`, 'restore event word', 4.5);
    const badgeTitle = await t.eval(
      `(${restoreRow}).querySelector('.history-item-version').getAttribute('title')`);
    if (badgeTitle !== RESTORE_TITLE) {
      t.fail('readme.txt v3 badge title is ' + JSON.stringify(badgeTitle));
    }
    const v2Word = await t.eval(
      `(${t.historyRowJs('readme.txt', 'v2')}).querySelector('.history-item-event').textContent`);
    if (v2Word !== 'Backup') {
      t.fail('readme.txt v2 event is ' + JSON.stringify(v2Word) + ', expected "Backup"');
    }

    // --- Server honesty: the DOM rows match the real feed one to one, in
    // order, event by event. The app asked for all folders at limit 50, so
    // the flow asks the same.
    const res = await t.api('GET', 'history?limit=50');
    if (res.status !== 200) t.fail('GET history answered ' + res.status);
    const items = (res.body && res.body.items) || [];
    if (items.length === 0) t.fail('history answered no items');
    if (!items.some((i) => i.restored_from_version_id != null)) {
      t.fail('history answered no restore items, expected the seeded readme.txt restore');
    }
    const dom = await t.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#history-list .history-item'));
      return {
        count: rows.length,
        events: rows.map((r) => {
          const el = r.querySelector('.history-item-event');
          return el ? el.textContent : null;
        }),
        firstName: rows[0] ? rows[0].querySelector('.history-item-name').textContent : null,
      };
    })()`);
    if (dom.count !== items.length) {
      t.fail('activity shows ' + dom.count + ' rows, the server holds ' + items.length);
    }
    const expected = items.map((i) => (i.restored_from_version_id != null ? 'Restore' : 'Backup'));
    if (JSON.stringify(dom.events) !== JSON.stringify(expected)) {
      t.fail('row events do not match the server order: ' + JSON.stringify(dom.events));
    }
    if (dom.firstName !== items[0].path.split('/').pop()) {
      t.fail('the first row is ' + JSON.stringify(dom.firstName) + ', the server says '
        + JSON.stringify(items[0].path));
    }

    // --- The device column still shows, and a version without one shows no
    // cell at all.
    await t.wait(`(() => {
      const row = (${t.historyRowJs('readme.txt', 'v1')});
      if (!row) return false;
      const dev = row.querySelector('.history-item-device');
      return !!dev && dev.textContent === 'alicomputer';
    })()`);
    const noDevice = await t.eval(`(() => {
      const row = (${t.historyRowJs('versions.txt', 'v5')});
      if (!row) return 'missing row';
      return row.querySelector('.history-item-device') ? 'cell' : 'none';
    })()`);
    if (noDevice !== 'none') t.fail('versions.txt v5 device: ' + noDevice + ', expected none');

    // --- The time toggle still swaps relative and absolute, both ways. The
    // second click only has to leave the absolute form: the relative text is
    // recomputed, so an exact match would race the minute boundary.
    // The time track reserves the absolute width, so toggling must not
    // reflow the columns to its left: the Event header's right edge stays put.
    const headEvent = "document.querySelector('#history-list .history-header-row .history-head-event')";
    const eventRightBefore = await t.eval(`(${headEvent}).getBoundingClientRect().right`);
    const timeRow = t.historyRowJs('server only.txt');
    await t.clickInRow(timeRow, 'server only.txt', 'activity row', '.history-item-time');
    await t.wait(`(() => {
      const el = (${timeRow}).querySelector('.history-item-time');
      return el.textContent === el.getAttribute('title');
    })()`);
    const eventRightAfter = await t.eval(`(${headEvent}).getBoundingClientRect().right`);
    if (Math.abs(eventRightAfter - eventRightBefore) > 0.5) {
      t.fail('the Event header moved ' + (eventRightAfter - eventRightBefore).toFixed(2)
        + 'px when the time toggled; the time track must reserve the absolute width');
    }
    const absolute = await t.eval(
      `(${timeRow}).querySelector('.history-item-time').textContent`);
    await t.clickInRow(timeRow, 'server only.txt', 'activity row', '.history-item-time');
    const backToRelative = await t.eval(
      `(${timeRow}).querySelector('.history-item-time').textContent`);
    if (backToRelative === absolute) {
      t.fail('the time cell stayed absolute after the second click');
    }

    // --- The empty state shows no header. Projects holds no versions.
    const projectsId = await t.secondFolderId();
    await t.wait(`!!document.querySelector('#history-folder-filter option[value="${projectsId}"]')`);
    await t.eval(`(() => {
      const sel = document.getElementById('history-folder-filter');
      sel.value = ${JSON.stringify(String(projectsId))};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await t.wait(`(() => {
      const ul = document.getElementById('history-list');
      return !!ul && ul.textContent.includes('No backup activity yet')
        && !ul.querySelector('.history-header-row')
        && !ul.querySelector('.history-item');
    })()`);
    const emptyRes = await t.api('GET', 'history?folder_id=' + projectsId);
    const emptyItems = (emptyRes.body && emptyRes.body.items) || [];
    if (emptyRes.status !== 200 || emptyItems.length !== 0) {
      t.fail('GET Projects history answered ' + emptyRes.status + ' with '
        + emptyItems.length + ' items, expected none');
    }

    // --- Back to All folders: the header and the rows return.
    await t.eval(`(() => {
      const sel = document.getElementById('history-folder-filter');
      sel.value = '0';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await t.wait(`!!document.querySelector('#history-list .history-header-row')
      && !!document.querySelector('#history-list .history-item')`);

    await t.shot('activity-log');
  },
};
