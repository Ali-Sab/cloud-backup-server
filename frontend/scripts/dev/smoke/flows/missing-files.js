'use strict';

// Missing files: a backed-up file that is deleted from the PC gets an attention
// control that opens the folder. A missing item is a note only: after a clean
// backup the card still says when it was checked (auto-backup is off here, so
// not "Up to date"), and no colour dot or bar remains.

const MISSING_FILE = 'versions.txt';

module.exports = {
  name: 'missing-files',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    if (!t.localExists(MISSING_FILE)) {
      t.fail(MISSING_FILE + ' is not on the PC before the delete');
    }

    // The harness seeds a missing directory, so the card already reports one
    // item. Read the baseline first; a pre-delete count must not pass.
    const before = await t.folder(folderId);
    const baseline = before.missing_count;
    if (!(baseline >= 1)) {
      t.fail('expected the seeded missing dir to report missing_count >= 1, got ' + baseline);
    }

    t.removeLocal(MISSING_FILE);

    await t.eval(`(() => {
      const card = ${t.cardJs(folderId)};
      if (!card) throw new Error('no Documents folder card');
      const btn = card.querySelector('.backup-folder-btn');
      if (!btn) throw new Error('no backup button in the Documents card');
      btn.click();
      return true;
    })()`);
    // The dashboard reloads the folder list when the run reports done; poll the
    // server instead, so a stale card cannot pass.
    const folder = await t.waitFor(async () => {
      const current = await t.folder(folderId);
      return current.missing_count > baseline ? current : null;
    }, 'the server to report missing_count above ' + baseline, 60000);

    const expected = folder.missing_count + ' item'
      + (folder.missing_count === 1 ? '' : 's') + ' not on this computer';

    // Wait for the card to rebuild with the new count, not the pre-delete one.
    await t.wait(`(() => {
      const card = ${t.cardJs(folderId)};
      const control = card && card.querySelector('.folder-attention');
      return !!control && control.textContent === ${JSON.stringify(expected)};
    })()`, 60000);

    if (!folder.last_checked_at) t.fail('the server records no check after a clean backup');
    await t.wait(`(() => {
      const card = ${t.cardJs(folderId)};
      const span = card && card.querySelector('.folder-card-name-row .folder-status');
      return !!span && /^Checked (just now|1 minute ago)$/.test(span.textContent) && span.dataset.tone === 'info';
    })()`, 60000);
    const state = await t.eval(`(() => {
      const card = ${t.cardJs(folderId)};
      const control = card.querySelector('.folder-attention');
      return {
        old: card.querySelectorAll('.folder-health-dot, .folder-freshness-bar').length,
        text: control ? control.textContent : null,
      };
    })()`);
    if (state.old !== 0) t.fail('the card still has a health dot or a freshness bar');
    if (state.text !== expected) {
      t.fail('attention text is ' + JSON.stringify(state.text)
        + ', expected ' + JSON.stringify(expected));
    }

    await t.shot('missing-files-dashboard');

    // The generic button style must not win over the warning text style.
    const look = await t.eval(`(() => {
      const card = ${t.cardJs(folderId)};
      const control = card.querySelector('.folder-attention');
      const probe = document.createElement('span');
      probe.style.color = 'var(--color-warning)';
      card.appendChild(probe);
      const warning = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(control);
      return { border: style.borderTopStyle, color: style.color, warning, line: style.textDecorationLine };
    })()`);
    if (look.border !== 'none') {
      t.fail('attention control border-top-style is ' + JSON.stringify(look.border) + ', expected "none"');
    }
    if (look.line !== 'underline') {
      t.fail('attention control text-decoration is ' + JSON.stringify(look.line) + ', expected "underline"');
    }
    if (look.color !== look.warning) {
      t.fail('attention control color is ' + look.color + ', expected the warning color ' + look.warning);
    }

    await t.eval(`(() => {
      const card = ${t.cardJs(folderId)};
      const control = card && card.querySelector('.folder-attention');
      if (!control) throw new Error('no attention control in the Documents card');
      control.click();
      return true;
    })()`);
    await t.wait("!document.getElementById('file-browser').classList.contains('hidden')", 10000);
    await t.wait("document.querySelector('.breadcrumb-root')", 10000);
    const root = await t.eval("(() => { const el = document.querySelector('.breadcrumb-root'); return el ? el.textContent : null; })()");
    if (root !== 'Documents') {
      t.fail('the attention control opened ' + JSON.stringify(root) + ', expected "Documents"');
    }
  },
};
