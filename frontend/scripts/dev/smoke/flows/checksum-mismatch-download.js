'use strict';

// Checksum mismatch: the download of v1 is corrupted by one byte. The engine
// must reject it, leave the local file as it was and remove its own temp file.
// After the injection stops, the same restore must write v1 and upload it.

const fs = require('fs');
const path = require('path');
const { SEED_V1_TEXT } = require('../../consts');
const sha256 = require('../../sha256');

/** Every path under `dir` whose name carries the restore temp marker. */
function tempFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.name.includes('.cbtmp-')) out.push(abs);
    if (entry.isDirectory()) tempFiles(abs, out);
  }
  return out;
}

module.exports = {
  name: 'checksum-mismatch-download',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('.folder-card .open-folder-btn');
    await t.waitRow('readme.txt');

    const folderId = await t.folderId();
    const localBefore = t.readLocal('readme.txt');
    if (!localBefore) t.fail('readme.txt is missing on the PC before the restore');

    const v1 = await t.versionByNumber(folderId, 'readme.txt', 1);

    await t.clickRowButton('readme.txt', '.file-info-btn');
    await t.wait("document.querySelector('#metadata-modal .backup-history-item')");

    t.writeScenario([{
      match: { route: 'get-file-content', path: 'readme.txt', version_id: v1.id },
      count: 1,
      action: { type: 'corrupt' },
    }]);

    await t.clickVersionRestore('readme.txt', 1);

    // Wait for the attempt to settle. Normally the error toast appears while
    // the local bytes stay; if the engine writes the bad bytes, stop on that so
    // the local-bytes assert reports it instead of a toast timeout.
    await t.waitFor(async () => {
      const errored = await t.eval(`Array.from(document.querySelectorAll('#toast-container .toast'))
        .some((el) => el.textContent.includes('Could not download this version.'))`);
      if (errored) return 'error';
      const now = t.readLocal('readme.txt');
      if (now && !now.equals(localBefore)) return 'changed';
      return null;
    }, 'the corrupt download to settle', 20000);

    // The local bytes must be exactly what they were before the attempt.
    const localAfter = t.readLocal('readme.txt');
    if (!localAfter || !localAfter.equals(localBefore)) {
      t.fail('readme.txt local bytes changed after a corrupt download');
    }
    await t.waitToast('Could not download this version.', 20000);

    const leftover = tempFiles(t.filesPath('.'));
    if (leftover.length > 0) {
      t.fail('restore temp file left behind: ' + leftover.join(', '));
    }

    await t.waitIndexNoPending(folderId, 'readme.txt');

    // Recovery: a clean download of v1 restores and uploads it as v4.
    t.clearScenario();
    await t.clickVersionRestore('readme.txt', 1);
    await t.waitToast('Restored v1', 20000);

    const after = await t.fileResponse(folderId, 'readme.txt');
    if (after.status !== 200) t.fail('GET readme.txt answered ' + after.status);
    const versions = (after.body && after.body.versions) || [];
    if (versions.length !== 4) {
      t.fail('readme.txt has ' + versions.length + ' versions on the server, expected 4');
    }
    const newest = versions[0];
    if (newest.sha256 !== sha256(SEED_V1_TEXT)) {
      t.fail('newest version sha is ' + newest.sha256 + ', expected ' + sha256(SEED_V1_TEXT));
    }
    if (newest.restored_from_version_id !== v1.id) {
      t.fail('newest restored_from_version_id is ' + newest.restored_from_version_id
        + ', expected ' + v1.id);
    }

    await t.wait(`(() => {
      const items = document.querySelectorAll('#metadata-modal .backup-history-item');
      if (items.length !== 4) return false;
      const prov = items[0].querySelector('.version-provenance');
      return prov && prov.textContent === 'restored from v1';
    })()`, 20000);
  },
};
