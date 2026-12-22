'use strict';

// Exclusions: the desktop editor saves rules, the preview lists what the next
// backup would skip, the backup summary counts them, and both the server and
// the desktop refuse to hand back or restore an excluded file. A negation
// re-includes one path and leaves the other excluded.

const SESSION_ONE = 'saves/world-one/session.lock';
const SESSION_TWO = 'saves/world-two/session.lock';
const WAL = 'saves/world-two/DistantHorizons.sqlite-wal';
const LEVEL = 'saves/world-one/level.dat';
// On the server only, so a scan that does not hold it would mark it missing.
const HELD = 'old/session.lock';

const MODAL = '#exclusions-modal';

// The editor may be removed or only hidden when it closes.
const CLOSED = `(() => {
  const modal = document.getElementById('exclusions-modal');
  return !modal || modal.hidden || modal.classList.contains('hidden');
})()`;

/** Opens the exclusions editor from the folder card and waits for it. */
async function openEditor(t, folderId) {
  await t.eval(`(() => {
    const card = ${t.cardJs(folderId)};
    if (!card) throw new Error('no folder card: ' + ${JSON.stringify(String(folderId))});
    const btn = card.querySelector('.exclusions-folder-btn');
    if (!btn) throw new Error('no exclusions button in the folder card');
    btn.click();
    return true;
  })()`);
  await t.wait(`document.querySelector(${JSON.stringify(MODAL)})`);
}

/** Waits until the editor shows `count` saved rules. */
async function waitRules(t, count) {
  await t.wait(`document.querySelectorAll(${JSON.stringify(MODAL + ' .exclusion-rule')}).length === ${count}`);
}

/** The pattern text of each rule row, in order. */
async function readPatterns(t) {
  return t.eval(`Array.from(document.querySelectorAll(${JSON.stringify(MODAL + ' .exclusion-pattern')}))
    .map((el) => el.textContent)`);
}

/** Types `pattern` into the editor input and clicks Add. */
async function addPattern(t, pattern) {
  await t.eval(`(() => {
    const modal = document.querySelector(${JSON.stringify(MODAL)});
    const input = modal && modal.querySelector('.exclusion-input');
    if (!input) throw new Error('no exclusion input');
    input.value = ${JSON.stringify(pattern)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const add = modal.querySelector('.exclusion-add-btn');
    if (!add) throw new Error('no add button');
    add.click();
    return true;
  })()`);
}

/** Saves, waits for the editor to close and for the server to hold the rules. */
async function save(t, folderId, count) {
  await t.click(MODAL + ' .exclusion-save-btn');
  await t.wait(CLOSED);
  await t.waitFor(async () => {
    const res = await t.api('GET', 'folders/' + folderId + '/exclusions');
    const patterns = (res.body && res.body.patterns) || [];
    return res.status === 200 && patterns.length === count;
  }, 'the server to hold ' + count + ' exclusion patterns');
}

/** Clicks the folder card's Backup button. */
async function backup(t, folderId) {
  await t.eval(`(() => {
    const card = ${t.cardJs(folderId)};
    if (!card) throw new Error('no folder card: ' + ${JSON.stringify(String(folderId))});
    const btn = card.querySelector('.backup-folder-btn');
    if (!btn) throw new Error('no backup button in the folder card');
    btn.click();
    return true;
  })()`);
}

module.exports = {
  name: 'exclusions',
  timeoutMs: 180000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();

    t.writeLocal(SESSION_ONE, 'locked\n');
    t.writeLocal(SESSION_TWO, 'locked\n');
    t.writeLocal(WAL, 'wal\n');
    t.writeLocal(LEVEL, 'level\n');
    await t.putServerFile(folderId, HELD, 'held');

    // --- Add two rules through the editor.
    await openEditor(t, folderId);
    await addPattern(t, 'session.lock');
    await addPattern(t, '**/DistantHorizons.sqlite-wal');
    await save(t, folderId, 2);

    // --- A failed load disables the editor until Retry succeeds.
    t.writeScenario([{
      match: { route: 'get-exclusions' },
      count: 1,
      action: { type: 'respond', status: 500, error: 'server error' },
    }]);
    await openEditor(t, folderId);
    await t.wait(`(() => {
      const el = document.querySelector(${JSON.stringify(MODAL + ' .exclusion-error')});
      return !!el && el.textContent === 'Could not load the rules.';
    })()`);
    const failed = await t.eval(`(() => {
      const modal = document.querySelector(${JSON.stringify(MODAL)});
      const el = (c) => modal.querySelector(c);
      const retry = el('.exclusion-retry-btn');
      return {
        add: el('.exclusion-add-btn').disabled,
        save: el('.exclusion-save-btn').disabled,
        preview: el('.exclusion-preview-btn').disabled,
        retryShown: !!retry && !retry.hidden,
      };
    })()`);
    if (!failed.add || !failed.save || !failed.preview) {
      t.fail('a failed load leaves the controls usable: ' + JSON.stringify(failed));
    }
    if (!failed.retryShown) t.fail('a failed load shows no Retry control: ' + JSON.stringify(failed));

    t.clearScenario();
    await t.click(MODAL + ' .exclusion-retry-btn');
    await waitRules(t, 2);
    const loaded = await t.eval(`(() => {
      const modal = document.querySelector(${JSON.stringify(MODAL)});
      const el = (c) => modal.querySelector(c);
      const retry = el('.exclusion-retry-btn');
      return {
        add: el('.exclusion-add-btn').disabled,
        save: el('.exclusion-save-btn').disabled,
        preview: el('.exclusion-preview-btn').disabled,
        retryHidden: !retry || retry.hidden,
        error: el('.exclusion-error').textContent,
      };
    })()`);
    if (loaded.add || loaded.preview) {
      t.fail('after Retry the controls stay disabled: ' + JSON.stringify(loaded));
    }
    if (!loaded.save) t.fail('after Retry Save is enabled with no change: ' + JSON.stringify(loaded));
    if (!loaded.retryHidden || loaded.error !== '') {
      t.fail('after Retry the load error remains: ' + JSON.stringify(loaded));
    }
    await t.click(MODAL + ' .exclusion-cancel-btn');
    await t.wait(CLOSED);

    // --- Editor states: reorder, remove, a dirty preview and a refused save.
    await openEditor(t, folderId);
    await waitRules(t, 2);

    // Down on the first rule, then Up on the second, gives the first order back.
    await t.click(MODAL + ' .exclusion-rule:nth-child(1) .exclusion-down');
    const swapped = await readPatterns(t);
    if (JSON.stringify(swapped) !== JSON.stringify(['**/DistantHorizons.sqlite-wal', 'session.lock'])) {
      t.fail('after Down the rules are ' + JSON.stringify(swapped));
    }
    await t.click(MODAL + ' .exclusion-rule:nth-child(2) .exclusion-up');
    const reordered = await readPatterns(t);
    if (JSON.stringify(reordered) !== JSON.stringify(['session.lock', '**/DistantHorizons.sqlite-wal'])) {
      t.fail('after Up the rules are ' + JSON.stringify(reordered));
    }

    // A new rule makes the list dirty: Preview is off and says why.
    await addPattern(t, 'a//b');
    await waitRules(t, 3);
    const dirty = await t.eval(`(() => {
      const btn = document.querySelector(${JSON.stringify(MODAL + ' .exclusion-preview-btn')});
      return { disabled: !!btn && btn.disabled, title: btn ? btn.title : null };
    })()`);
    if (!dirty.disabled) t.fail('Preview is enabled while the list is dirty');
    if (dirty.title !== 'Save or discard your changes first.') {
      t.fail('Preview title is ' + JSON.stringify(dirty.title) + ' while dirty');
    }

    // The server refuses the pattern, and its own text shows in the editor.
    await t.click(MODAL + ' .exclusion-save-btn');
    await t.wait(`(() => {
      const el = document.querySelector(${JSON.stringify(MODAL + ' .exclusion-error')});
      return !!el && el.textContent === 'pattern has an empty segment';
    })()`);
    const kept = await t.api('GET', 'folders/' + folderId + '/exclusions');
    if (((kept.body && kept.body.patterns) || []).length !== 2) {
      t.fail('a refused save changed the server rules: ' + JSON.stringify(kept.body));
    }

    // Remove the refused rule: the list matches the server again, so Preview returns.
    await t.click(MODAL + ' .exclusion-rule:nth-child(3) .exclusion-remove');
    await waitRules(t, 2);
    await t.wait(`(() => {
      const btn = document.querySelector(${JSON.stringify(MODAL + ' .exclusion-preview-btn')});
      return !!btn && !btn.disabled;
    })()`);
    await t.click(MODAL + ' .exclusion-cancel-btn');
    await t.wait(CLOSED);

    // --- Preview: the three local matches, not the file that stays.
    await openEditor(t, folderId);
    await waitRules(t, 2);
    await t.wait(`(() => {
      const btn = document.querySelector(${JSON.stringify(MODAL + ' .exclusion-preview-btn')});
      return !!btn && !btn.disabled;
    })()`);
    await t.click(MODAL + ' .exclusion-preview-btn');
    // The summary first: with no match it says "0 paths would be skipped" and
    // no item is ever made, so waiting for one would hide the real message.
    await t.wait(`(() => {
      const el = document.querySelector(${JSON.stringify(MODAL + ' .exclusion-preview-summary')});
      return !!el && el.textContent.includes('3 paths would be skipped');
    })()`);
    await t.wait(`document.querySelector(${JSON.stringify(MODAL + ' .exclusion-preview-item')})`);
    const preview = await t.eval(`(() => ({
      summary: (document.querySelector(${JSON.stringify(MODAL + ' .exclusion-preview-summary')}) || {}).textContent || '',
      items: Array.from(document.querySelectorAll(${JSON.stringify(MODAL + ' .exclusion-preview-item')}))
        .map((el) => el.textContent.trim()),
    }))()`);
    for (const expected of [SESSION_ONE, SESSION_TWO, WAL]) {
      if (!preview.items.includes(expected)) {
        t.fail('preview is missing the excluded path ' + JSON.stringify(expected)
          + ', got ' + JSON.stringify(preview.items));
      }
    }
    if (preview.items.some((item) => item.includes('level.dat'))) {
      t.fail('preview lists level.dat, which no rule matches: ' + JSON.stringify(preview.items));
    }
    if (!preview.summary.includes('3 paths would be skipped')) {
      t.fail('preview summary is ' + JSON.stringify(preview.summary)
        + ', expected "3 paths would be skipped"');
    }

    // A rule added while the preview is shown clears it: the listed paths are stale.
    // Mutate clearPreview() out of the add handler and this wait times out.
    await addPattern(t, '*.bak');
    await waitRules(t, 3);
    await t.wait(`(() => {
      const summary = document.querySelector(${JSON.stringify(MODAL + ' .exclusion-preview-summary')});
      return !!summary && summary.textContent === ''
        && document.querySelectorAll(${JSON.stringify(MODAL + ' .exclusion-preview-item')}).length === 0;
    })()`);
    // Remove it again, so the editor holds the saved rules.
    await t.click(MODAL + ' .exclusion-rule:nth-child(3) .exclusion-remove');
    await waitRules(t, 2);

    await t.click(MODAL + ' .exclusion-cancel-btn');
    await t.wait(CLOSED);

    // --- Backup: the summary counts the three, and none reaches the server.
    await backup(t, folderId);
    await t.waitToast('3 excluded', 60000);

    for (const excluded of [SESSION_ONE, SESSION_TWO, WAL]) {
      const res = await t.fileResponse(folderId, excluded);
      if (res.status !== 404) {
        t.fail('GET ' + excluded + ' answered ' + res.status + ' after the backup, expected 404');
      }
    }
    const level = await t.fileResponse(folderId, LEVEL);
    if (level.status !== 200) t.fail('GET ' + LEVEL + ' answered ' + level.status + ', expected 200');

    // A complete scan marks unseen server paths missing (the harness seeds
    // `archive/` and `server only.txt`), so the absolute count is not a
    // contract. What matters is that the held file is not marked missing, and
    // that no file which exists on this PC is.
    const held = await t.fileResponse(folderId, HELD);
    if (held.status !== 200 || !held.body.file || held.body.file.missing_since !== null) {
      t.fail('the held file ' + HELD + ' is ' + JSON.stringify(held.body && held.body.file)
        + ', expected missing_since null');
    }
    const list = await t.api('GET', 'folders/' + folderId + '/files');
    if (list.status !== 200) t.fail('GET files answered ' + list.status);
    const localMissing = ((list.body && list.body.files) || [])
      .filter((file) => file.missing_since !== null && t.localExists(file.path))
      .map((file) => file.path);
    if (localMissing.length) {
      t.fail('files on this PC were marked missing: ' + JSON.stringify(localMissing));
    }

    // --- The server refuses the held file's bytes, and the desktop refuses
    //     to restore it.
    const details = await t.api('GET', 'folders/' + folderId + '/file?path=' + encodeURIComponent(HELD));
    if (details.status !== 200 || !details.body.file || !details.body.file.current) {
      t.fail('GET ' + HELD + ' metadata answered ' + details.status);
    }
    const content = await t.api('GET', 'folders/' + folderId + '/file/content?path=' + encodeURIComponent(HELD));
    if (content.status !== 403) {
      t.fail('GET ' + HELD + ' content answered ' + content.status + ', expected 403 excluded');
    }
    const versionId = details.body.file.current.id;
    const refused = await t.eval('window.electronAPI.restoreVersion('
      + JSON.stringify({ folderId, path: HELD, versionId }) + ')');
    if (!refused || refused.ok !== false || !refused.error || refused.error.code !== 'excluded') {
      t.fail('restoreVersion of ' + HELD + ' returned ' + JSON.stringify(refused)
        + ', expected error code excluded');
    }

    // --- A negation re-includes one path; the other stays excluded.
    await openEditor(t, folderId);
    await waitRules(t, 2);
    await addPattern(t, '!' + SESSION_ONE);
    await save(t, folderId, 3);
    await backup(t, folderId);
    await t.waitFor(
      async () => (await t.fileResponse(folderId, SESSION_ONE)).status === 200,
      'the re-included file on the server',
      60000,
    );
    const still = await t.fileResponse(folderId, SESSION_TWO);
    if (still.status !== 404) {
      t.fail('GET ' + SESSION_TWO + ' answered ' + still.status
        + ' after re-including the other, expected 404');
    }

    await t.shot('exclusions-done');
  },
};
