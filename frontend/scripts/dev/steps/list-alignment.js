'use strict';

// Checks the right edges of the Activity and Account list columns, and fails
// when they regress.
//
// The list owns the tracks and each row adopts them with subgrid. A cell that
// is no longer pinned to its track (or a row that stops using the shared
// tracks) makes its column drift by more than half a pixel. It opens Activity,
// then Account, and requires:
//   - every `.history-item-time` right edge is equal (within 0.5 px);
//   - every `.history-item-size` right edge is equal;
//   - every `.device-meta` right edge is equal across device rows;
//   - each Revoke button shares one right edge and sits at its row's content
//     edge, not over the metadata.
//
// `node scripts/dev/drive.js run scripts/dev/steps/list-alignment.js`

const round = 'const round = (n) => Math.round(n * 10) / 10;';
const spread = 'const spread = (a) => Math.max(...a) - Math.min(...a);';

module.exports = [
  { wait: "document.querySelector('.folder-card')" },

  // ---- Activity ------------------------------------------------------------
  { click: '#history-nav-btn' },
  { wait: "document.querySelector('#history-list .history-item:not(.skeleton-row)')" },
  { sleep: 300 },
  { eval: `(() => {
      ${round}
      ${spread}
      const list = document.querySelector('#history-list');
      if (!list) throw new Error('no activity list');
      const rows = Array.from(list.querySelectorAll('.history-item'));
      if (rows.length < 2) throw new Error('need at least two activity rows, got ' + rows.length);

      const timeRights = rows.map((row) => {
        const el = row.querySelector('.history-item-time');
        if (!el) throw new Error('an activity row has no time cell');
        return round(el.getBoundingClientRect().right);
      });
      const sizeRights = rows.map((row) => {
        const el = row.querySelector('.history-item-size');
        if (!el) throw new Error('an activity row has no size cell');
        return round(el.getBoundingClientRect().right);
      });

      if (spread(timeRights) > 0.5) {
        throw new Error('activity time column drifts: ' + timeRights.join(', '));
      }
      if (spread(sizeRights) > 0.5) {
        throw new Error('activity size column drifts: ' + sizeRights.join(', '));
      }

      return { rows: rows.length, timeRights, sizeRights };
    })()` },
  { eval: `(() => {
      ${round}
      ${spread}
      const list = document.querySelector('#history-list');
      const rows = Array.from(list.querySelectorAll('.history-item'));
      const head = list.querySelector('.history-header-row');
      if (!head) throw new Error('no header row in the activity list');

      const eventRights = rows.map((row) => {
        const el = row.querySelector('.history-item-event');
        if (!el) throw new Error('an activity row has no event cell');
        return round(el.getBoundingClientRect().right);
      });
      if (spread(eventRights) > 0.5) {
        throw new Error('activity event column drifts: ' + eventRights.join(', '));
      }

      // Each header label shares the right edge of the row cell it names.
      // The compare row is the first row that HAS the cell, not rows[0]:
      // a row without a device cell must not turn the compare into a
      // TypeError.
      [['.history-head-event', '.history-item-event'],
       ['.history-head-time', '.history-item-time'],
       ['.history-head-size', '.history-item-size'],
       ['.history-head-device', '.history-item-device']].forEach(([headCls, rowCls]) => {
        const row = rows.find((r) => r.querySelector(rowCls));
        if (!row) throw new Error('no activity row has a ' + rowCls + ' cell');
        const h = round(head.querySelector(headCls).getBoundingClientRect().right);
        const r = round(row.querySelector(rowCls).getBoundingClientRect().right);
        if (Math.abs(h - r) > 0.5) {
          throw new Error(headCls + ' right ' + h + ' does not line up with ' + rowCls + ' right ' + r);
        }
      });

      // The Version header centres over the badge column.
      const hv = head.querySelector('.history-head-version').getBoundingClientRect();
      const versionRow = rows.find((r) => r.querySelector('.history-item-version'));
      if (!versionRow) throw new Error('no activity row has a version badge');
      const rv = versionRow.querySelector('.history-item-version').getBoundingClientRect();
      if (Math.abs((hv.left + hv.right) / 2 - (rv.left + rv.right) / 2) > 0.5) {
        throw new Error('the Version header centre does not line up with the badge column');
      }

      return { rows: rows.length, eventRights };
    })()` },
  { shot: '/tmp/opencode/harness-list-activity.png' },

  // ---- Account -------------------------------------------------------------
  { click: '#header-avatar' },
  { wait: "document.querySelector('#avatar-dropdown-account')" },
  { click: '#avatar-dropdown-account' },
  { wait: "document.querySelector('.device-list .device-item')" },
  { sleep: 300 },
  { eval: `(() => {
      ${round}
      ${spread}
      const list = document.querySelector('.device-list');
      if (!list) throw new Error('no device list');
      const rows = Array.from(list.querySelectorAll('.device-item'));
      if (rows.length < 2) throw new Error('need at least two device rows, got ' + rows.length);

      const metaRights = rows.map((row) => {
        const el = row.querySelector('.device-meta');
        if (!el) throw new Error('a device row has no meta cell');
        return round(el.getBoundingClientRect().right);
      });
      if (spread(metaRights) > 0.5) {
        throw new Error('device meta column drifts: ' + metaRights.join(', '));
      }

      const revokes = rows
        .map((row) => row.querySelector('.btn-secondary'))
        .filter(Boolean);
      if (!revokes.length) throw new Error('no Revoke button in any device row');
      const revokeRights = revokes.map((el) => round(el.getBoundingClientRect().right));
      if (spread(revokeRights) > 0.5) {
        throw new Error('Revoke right edges differ: ' + revokeRights.join(', '));
      }

      // The Revoke cell is the last track, so its right edge is the row's
      // content edge. A drift here means it overlaps the metadata column.
      rows.forEach((row) => {
        const btn = row.querySelector('.btn-secondary');
        if (!btn) return;
        const cs = getComputedStyle(row);
        const contentRight = round(
          row.getBoundingClientRect().right
          - (parseFloat(cs.borderRightWidth) || 0)
          - (parseFloat(cs.paddingRight) || 0),
        );
        const right = round(btn.getBoundingClientRect().right);
        if (Math.abs(right - contentRight) > 0.5) {
          throw new Error('Revoke right ' + right + ' is not at the row content edge '
            + contentRight);
        }
      });

      return { rows: rows.length, metaRights, revokeRights };
    })()` },
  { shot: '/tmp/opencode/harness-list-account.png' },
];
