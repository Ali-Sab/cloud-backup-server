'use strict';

// Checks that every icon button actually shows a square, centred icon, and
// fails when one shrinks or drifts.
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
  { shot: '/tmp/opencode/harness-icon-geometry.png' },
];
