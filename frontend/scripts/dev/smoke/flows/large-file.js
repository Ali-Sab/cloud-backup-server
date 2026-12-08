'use strict';

// Large file: a 5 MiB deterministic file goes through the real streaming upload.
// The server checks the full body against X-Checksum-SHA256, so a dropped chunk
// cannot pass: the size or the checksum fails and the row never reaches done.
// The budget is 180 s, with no sleeps.

const sha256 = require('../../sha256');

const SIZE = 5 * 1024 * 1024;

function payload() {
  const buf = Buffer.allocUnsafe(SIZE);
  for (let i = 0; i < SIZE; i += 1) buf[i] = (i * 31 + 7) & 0xff;
  return buf;
}

module.exports = {
  name: 'large-file',
  timeoutMs: 180000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");

    const data = payload();
    const expectedSha = sha256(data);
    t.writeLocal('smoke-large.bin', data);

    await t.click('.folder-card .open-folder-btn');
    await t.wait("document.querySelector('#backup-now-btn')");
    await t.waitRow('smoke-large.bin');

    const folderId = await t.folderId();

    await t.click('#backup-now-btn');
    await t.waitRowStatus('smoke-large.bin', 'done', 170000);

    const res = await t.fileResponse(folderId, 'smoke-large.bin');
    if (res.status !== 200) t.fail('GET smoke-large.bin answered ' + res.status);
    const versions = (res.body && res.body.versions) || [];
    if (versions.length !== 1) {
      t.fail('smoke-large.bin has ' + versions.length + ' versions on the server, expected 1');
    }
    if (versions[0].size !== SIZE) {
      t.fail('smoke-large.bin size is ' + versions[0].size + ', expected ' + SIZE);
    }
    if (versions[0].sha256 !== expectedSha) {
      t.fail('smoke-large.bin sha is ' + versions[0].sha256 + ', expected ' + expectedSha);
    }
  },
};
