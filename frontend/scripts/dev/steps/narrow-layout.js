'use strict';

// Checks that narrow windows keep content readable instead of squeezing it
// beside fixed-width controls. The minimum window width is 320 px, so 320
// and 560 px are reachable by the user.
//
// It requires:
//   - a folder card's body is not crushed and does not overlap its action
//     row (UI-DR-21: the actions do not shrink, so the body collapsed and the
//     buttons cut through the stats at 560 px);
//   - the folder name still has width (it elided to nothing when squeezed);
//   - a folder view's title and search box stay readable and do not overlap
//     the sort control (at 320 px the title elided and the search box was
//     squeezed beside it);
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

  // ---- Dashboard: the summary stats and the overall line stay inside their box ----
  { wait: "document.querySelector('#dashboard-overall')" },
  { eval: `(() => {
      ${round}
      const summary = document.querySelector('#dashboard-summary');
      if (!summary) throw new Error('no dashboard summary');
      if (summary.scrollWidth > summary.clientWidth + 1) {
        throw new Error('summary stats overflow: ' + summary.scrollWidth
          + ' > ' + summary.clientWidth);
      }
      const stats = Array.from(summary.querySelectorAll('.summary-stat'));
      if (stats.length < 3) throw new Error('expected 3 summary stats or more, got ' + stats.length);
      stats.forEach((el, i) => {
        const w = el.getBoundingClientRect().width;
        if (w < 40) throw new Error('summary stat ' + i + ' is squeezed to ' + round(w) + ' px');
      });
      const line = document.querySelector('#dashboard-overall');
      const box = line.getBoundingClientRect();
      if (!line.textContent.trim() || box.width < 40) throw new Error('the overall line is not shown');
      if (line.scrollWidth > line.clientWidth + 1 || line.scrollHeight > line.clientHeight + 1) {
        throw new Error('the overall line is clipped: ' + line.textContent);
      }
      if (box.right > window.innerWidth + 1) throw new Error('the overall line leaves the window');
      return { stats: stats.length, overall: line.textContent };
    })()` },

  // ---- Folder view: the title and the search box stay readable ----
  { click: '.folder-card .open-folder-btn' },
  { wait: "document.querySelector('#file-list li.file-item')" },
  { eval: `(() => {
      ${round}
      ${overlaps}
      const area = document.querySelector('.file-browser-header .breadcrumb-area');
      const title = document.querySelector('.breadcrumb-root');
      const search = document.getElementById('file-search-input');
      const select = document.getElementById('file-sort-select');
      if (!area || !title || !search || !select) {
        throw new Error('folder header or controls are missing');
      }
      if (area.scrollWidth > area.clientWidth + 1) {
        throw new Error('folder title overflows its area: ' + area.scrollWidth
          + ' > ' + area.clientWidth);
      }
      const t = title.getBoundingClientRect();
      const a = area.getBoundingClientRect();
      if (t.width < 120) throw new Error('folder title is squeezed to ' + round(t.width) + ' px');
      if (t.right > a.right + 1) {
        throw new Error('folder title ends at ' + round(t.right) + ' px, past its area at '
          + round(a.right));
      }
      const s = search.getBoundingClientRect();
      const minSearch = window.innerWidth <= 400 ? 200 : 240;
      if (s.width < minSearch) {
        throw new Error('folder search box is ' + round(s.width) + ' px wide, expected at least '
          + minSearch);
      }
      if (overlaps(s, select.getBoundingClientRect())) {
        throw new Error('folder search box overlaps the sort control');
      }
      if (document.documentElement.scrollWidth > window.innerWidth + 1) {
        throw new Error('the page scrolls sideways: ' + document.documentElement.scrollWidth
          + ' > ' + window.innerWidth);
      }
      return { title: round(t.width), search: round(s.width) };
    })()` },
  { click: '#all-folders-btn' },
  { wait: "document.querySelector('.folder-card')" },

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
