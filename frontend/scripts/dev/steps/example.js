'use strict';

// Example drive steps: `node scripts/dev/drive.js run scripts/dev/steps/example.js`

module.exports = [
  { wait: "document.querySelector('.folder-card')" },
  { shot: '/tmp/opencode/harness-home.png' },
  // The card's Open button enters the folder; a click on the card body does not.
  { click: '.folder-card .open-folder-btn' },
  { wait: "document.querySelector('#file-list li')" },
  { sleep: 400 },
  { shot: '/tmp/opencode/harness-files.png' },
  { eval: "Array.from(document.querySelectorAll('#file-list .file-name')).map((e) => e.textContent)" },
  { click: '#file-list li .file-info-btn' },
  { wait: "document.querySelector('.modal-card')" },
  { sleep: 300 },
  { shot: '/tmp/opencode/harness-modal.png' },
];
