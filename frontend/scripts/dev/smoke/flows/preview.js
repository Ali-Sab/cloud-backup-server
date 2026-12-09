'use strict';

// Preview: the oldest version of readme.txt is deliberately unlike the current
// file. The modal must show that version's bytes, fetched from the server.

const { SEED_V1_TEXT } = require('../../consts');

module.exports = {
  name: 'preview',
  timeoutMs: 90000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await t.openFolderCard(folderId);
    // The first paint can be the "Empty folder" placeholder, which is also a
    // list item, so wait for the named row instead of any li.
    await t.waitRow('readme.txt');

    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait("document.querySelector('#metadata-modal .backup-history-list .backup-history-item')");

    await t.clickVersionButton('v1', '.version-preview-btn');

    // The error path clears the body and adds .preview-error, so there is never
    // a preview-text alongside an error. Poll for either, then branch.
    await t.wait(`(() => {
      const modal = document.getElementById('preview-modal');
      return !!modal
        && !!(modal.querySelector('.preview-text') || modal.querySelector('.preview-error'));
    })()`, 20000);
    const errors = await t.eval("document.querySelectorAll('#preview-modal .preview-error').length");
    if (errors !== 0) {
      const message = await t.eval("document.getElementById('preview-modal').textContent");
      t.fail('preview showed an error: ' + JSON.stringify(message));
    }

    const text = await t.eval("document.querySelector('#preview-modal .preview-text').textContent");
    if (text !== SEED_V1_TEXT) {
      t.fail('preview text is ' + JSON.stringify(text) + ', expected ' + JSON.stringify(SEED_V1_TEXT));
    }

    await t.shot('preview-v1');
  },
};
