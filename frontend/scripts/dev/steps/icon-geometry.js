'use strict';

// Checks that every icon button actually shows a square, centred icon, and
// fails when one shrinks or drifts.
//
// A fixed-size button that inherits button padding can squeeze its SVG to zero
// width: the icon element is still in the DOM, so DOM tests pass and nothing is
// drawn. This measures the rendered box instead.
//
// `node scripts/dev/drive.js run scripts/dev/steps/icon-geometry.js`

module.exports = [
  { wait: "document.querySelector('.folder-card')" },
  { click: '.folder-card .open-folder-btn' },
  { wait: "document.querySelector('#file-list li')" },
  { sleep: 400 },
  { eval: `(() => {
      const buttons = Array.from(document.querySelectorAll('.file-actions button'))
        .filter((b) => b.getBoundingClientRect().width > 0);
      if (!buttons.length) throw new Error('no visible file-row buttons');

      const allowed = [14, 16, 20];
      const bad = [];

      buttons.forEach((btn) => {
        const label = btn.className.split(' ')[0] || btn.id || 'button';
        const svg = btn.querySelector('svg.icon');
        if (!svg) {
          bad.push(label + ': no icon');
          return;
        }
        const s = svg.getBoundingClientRect();
        const b = btn.getBoundingClientRect();
        if (!(s.width > 0) || !(s.height > 0)) {
          bad.push(label + ': icon is ' + s.width + 'x' + s.height);
          return;
        }
        if (Math.abs(s.width - s.height) > 0.5) {
          bad.push(label + ': icon is not square (' + s.width + 'x' + s.height + ')');
        }
        if (!allowed.some((n) => Math.abs(s.width - n) < 0.5)) {
          bad.push(label + ': icon width ' + s.width + ' is not one of ' + allowed.join('/'));
        }
        const dy = Math.abs((s.top + s.height / 2) - (b.top + b.height / 2));
        const dx = Math.abs((s.left + s.width / 2) - (b.left + b.width / 2));
        if (dy > 0.5 || dx > 0.5) {
          bad.push(label + ': off centre by dx=' + dx.toFixed(2) + ' dy=' + dy.toFixed(2));
        }
      });

      if (bad.length) {
        throw new Error('icon geometry: ' + bad.join('; '));
      }

      return { checked: buttons.length, sizes: buttons.map((b) => Math.round(b.querySelector('svg.icon').getBoundingClientRect().width)) };
    })()` },
  { shot: '/tmp/opencode/harness-icon-geometry.png' },
];
