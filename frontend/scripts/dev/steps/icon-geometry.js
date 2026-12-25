'use strict';

// Checks that every icon button actually shows a square, centred icon, and
// fails when one shrinks or drifts. It also checks row and list overflow: the
// list, a row, its actions or a row button must not spill past its own box.
//
// A fixed-size button that inherits button padding can squeeze its SVG to zero
// width: the icon element is still in the DOM, so DOM tests pass and nothing is
// drawn. This measures the rendered box instead.
//
// `node scripts/dev/drive.js run scripts/dev/steps/icon-geometry.js`

const { ICON_SIZES, iconProblems } = require('../icon-rules');

module.exports = [
  { wait: "document.querySelector('.folder-card')" },
  { click: '.folder-card .open-folder-btn' },
  { wait: "document.querySelector('#file-list li')" },
  { sleep: 400 },
  { eval: `(() => {
      const iconProblems = ${iconProblems.toString()};
      const allowed = ${JSON.stringify(ICON_SIZES)};
      const buttons = Array.from(document.querySelectorAll('.file-actions button, .file-actions .icon-slot'))
        .filter((b) => b.getBoundingClientRect().width > 0);
      if (!buttons.length) throw new Error('no visible file-row buttons');

      const bad = [];

      buttons.forEach((btn) => {
        const label = btn.className.split(' ')[0] || btn.id || 'button';
        const svg = btn.querySelector('svg.icon');
        if (!svg) {
          bad.push(label + ': no icon');
          return;
        }
        bad.push(...iconProblems(label, svg.getBoundingClientRect(), btn.getBoundingClientRect(), allowed));
      });

      if (bad.length) {
        throw new Error('icon geometry: ' + bad.join('; '));
      }

      return { checked: buttons.length, sizes: buttons.map((b) => Math.round(b.querySelector('svg.icon').getBoundingClientRect().width)) };
    })()` },
  { eval: `(() => {
      const bad = [];
      const list = document.getElementById('file-list');
      if (!list) throw new Error('no file list');
      if (list.scrollWidth > list.clientWidth + 1) {
        bad.push('file-list scrolls ' + list.scrollWidth + ' > ' + list.clientWidth);
      }
      const rows = Array.from(list.querySelectorAll('li.file-item'))
        .filter((li) => li.getBoundingClientRect().width > 0);
      if (!rows.length) throw new Error('no visible file rows');
      rows.forEach((row) => {
        const name = (row.querySelector('.file-name') || {}).textContent || '?';
        if (row.scrollWidth > row.clientWidth + 1) {
          bad.push(name + ' row scrolls ' + row.scrollWidth + ' > ' + row.clientWidth);
        }
        const actions = row.querySelector('.file-actions');
        if (!actions) return;
        const rowBox = row.getBoundingClientRect();
        const actionsBox = actions.getBoundingClientRect();
        if (actionsBox.right > rowBox.right + 1) {
          bad.push(name + ' actions end at ' + Math.round(actionsBox.right)
            + ', past the row at ' + Math.round(rowBox.right));
        }
        actions.querySelectorAll('button').forEach((btn) => {
          if (btn.scrollWidth > btn.clientWidth + 1) {
            bad.push(name + ' ' + (btn.className.split(' ')[0] || 'button') + ' scrolls '
              + btn.scrollWidth + ' > ' + btn.clientWidth);
          }
        });
      });
      if (bad.length) throw new Error('file row overflow: ' + bad.join('; '));
      return { rows: rows.length };
    })()` },
  { shot: '/tmp/opencode/harness-icon-geometry.png' },
];
