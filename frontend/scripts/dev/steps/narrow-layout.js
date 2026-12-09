'use strict';

// Checks that narrow windows keep content readable instead of squeezing it
// beside fixed-width controls. The window has no minimum width, so 320 and
// 560 px are reachable by the user.
//
// It requires:
//   - a folder card's body is not crushed and does not overlap its action
//     row (UI-DR-21: the actions do not shrink, so the body collapsed and the
//     buttons cut through the stats at 560 px);
//   - the folder name still has width (it elided to nothing when squeezed);
//   - a device row's last-used meta does not run under the Revoke button and
//     is not clipped (UI-DR-20: the meta track can shrink to zero).
//
// Run it at a narrow width, for example:
//   HARNESS_WINDOW=560x520 xvfb-run -a npm run harness
//   node scripts/dev/drive.js run scripts/dev/steps/narrow-layout.js
// and again at 320x520. It also passes at the default window.

const round = 'const round = (n) => Math.round(n * 10) / 10;';
const overlaps = `const overlaps = (a, b) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;`;

module.exports = [
  { wait: "document.querySelector('.folder-card')" },

  // ---- Dashboard: folder cards ----
  { eval: `(() => {
      ${round}
      ${overlaps}
      const cards = Array.from(document.querySelectorAll('.folder-card'));
      if (cards.length === 0) throw new Error('no folder card');

      const seen = [];
      cards.forEach((card, i) => {
        const body = card.querySelector('.folder-card-body');
        const actions = card.querySelector('.folder-card-actions');
        const name = card.querySelector('.folder-card-name');
        if (!body || !actions || !name) {
          throw new Error('card ' + i + ' is missing body, actions or name');
        }
        const b = body.getBoundingClientRect();
        const a = actions.getBoundingClientRect();
        if (b.width < 100) {
          throw new Error('card ' + i + ' body is crushed to ' + round(b.width) + ' px');
        }
        if (name.getBoundingClientRect().width < 40) {
          throw new Error('card ' + i + ' folder name is squeezed to '
            + round(name.getBoundingClientRect().width) + ' px');
        }
        if (overlaps(b, a)) {
          throw new Error('card ' + i + ' action row overlaps its body ('
            + round(b.left) + '-' + round(b.right) + ' vs '
            + round(a.left) + '-' + round(a.right) + ')');
        }
        seen.push({ body: round(b.width), name: round(name.getBoundingClientRect().width) });
      });

      return { cards: cards.length, seen };
    })()` },

  // ---- Dashboard: the four summary stats stay inside their box ----
  { eval: `(() => {
      ${round}
      const summary = document.querySelector('#dashboard-summary');
      if (!summary) throw new Error('no dashboard summary');
      if (summary.scrollWidth > summary.clientWidth + 1) {
        throw new Error('summary stats overflow: ' + summary.scrollWidth
          + ' > ' + summary.clientWidth);
      }
      const stats = Array.from(summary.querySelectorAll('.summary-stat'));
      if (stats.length !== 4) throw new Error('expected 4 summary stats, got ' + stats.length);
      stats.forEach((el, i) => {
        const w = el.getBoundingClientRect().width;
        if (w < 40) throw new Error('summary stat ' + i + ' is squeezed to ' + round(w) + ' px');
      });
      return { stats: stats.length };
    })()` },

  // The Last backup value toggles to an absolute date, which is much longer
  // than "just now". The narrow layout must wrap or fit it, never clip it.
  { click: '#summary-last-backup-val .rel-time-btn' },
  { eval: `(() => {
      ${round}
      const cell = document.querySelector('#summary-last-backup-val');
      const btn = cell && cell.querySelector('.rel-time-btn');
      if (!cell || !btn) throw new Error('no Last backup value');
      const text = btn.textContent;
      if (text.indexOf('ago') !== -1 || text === 'just now') {
        throw new Error('the Last backup value did not toggle to an absolute date: ' + text);
      }
      if (cell.scrollWidth > cell.clientWidth + 1) {
        throw new Error('the absolute Last backup date is clipped: '
          + cell.scrollWidth + ' > ' + cell.clientWidth);
      }
      return { value: text, width: round(cell.getBoundingClientRect().width) };
    })()` },
  { click: '#summary-last-backup-val .rel-time-btn' },

  // ---- Account: device rows ----
  { click: '#header-avatar' },
  { wait: "document.querySelector('#avatar-dropdown-account')" },
  { click: '#avatar-dropdown-account' },
  { wait: "document.querySelector('.device-list .device-item')" },

  { eval: `(() => {
      ${round}
      ${overlaps}
      const rows = Array.from(document.querySelectorAll('.device-list .device-item'));
      if (rows.length === 0) throw new Error('no device row');

      rows.forEach((row, i) => {
        const meta = row.querySelector('.device-meta');
        const btn = row.querySelector('.btn-secondary');
        if (!meta) throw new Error('device row ' + i + ' has no meta');
        // The current device has no Revoke button; only its meta is checked.
        if (btn) {
          const m = meta.getBoundingClientRect();
          const r = btn.getBoundingClientRect();
          if (overlaps(m, r)) {
            throw new Error('device row ' + i + ' meta runs under the Revoke button');
          }
        }
        if (meta.scrollWidth > meta.clientWidth + 1) {
          throw new Error('device row ' + i + ' meta is clipped: '
            + meta.scrollWidth + ' > ' + meta.clientWidth);
        }
      });

      return { rows: rows.length };
    })()` },

  { shot: '/tmp/opencode/harness-narrow-layout.png' },
];
