/** @jest-environment node */

// The fake server's upload contract, as docs/api.md documents it: required
// checksum and size headers, 413 for a body longer than declared, 400 for a
// shorter or mismatched one, and an accepted zero-byte upload.

const crypto = require('crypto');
const { createFakeServer } = require('../scripts/dev/fake-server');
const { TOKEN } = require('../scripts/dev/consts');

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

let fake;
let port;
let folder;

beforeEach(async () => {
  fake = createFakeServer({ accountId: 'a'.repeat(32), subject: 'Harness User', token: TOKEN });
  folder = fake.addFolder('Documents');
  port = await fake.listen();
});

afterEach(async () => {
  await fake.close();
});

function url(pathAndQuery) {
  return 'http://127.0.0.1:' + port + '/backup/api/' + pathAndQuery;
}

function uploadInto(folderId, filePath, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return fetch(url('folders/' + folderId + '/file/content?path=' + encodeURIComponent(filePath)), {
    method: 'PUT',
    headers: {
      authorization: 'Bearer ' + TOKEN,
      'x-checksum-sha256': sha256(buf),
      'x-file-size': String(buf.length),
      ...headers,
    },
    body: buf,
  });
}

function upload(filePath, body, headers = {}) {
  return uploadInto(folder.id, filePath, body, headers);
}

async function getFolders() {
  const res = await fetch(url('folders'), { headers: { authorization: 'Bearer ' + TOKEN } });
  expect(res.status).toBe(200);
  const body = await res.json();
  return (id) => body.folders.find((f) => f.id === id);
}

async function getFile(filePath) {
  const res = await fetch(url('folders/' + folder.id + '/file?path=' + encodeURIComponent(filePath)), {
    headers: { authorization: 'Bearer ' + TOKEN },
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

describe('upload headers', () => {
  test('a matching checksum and size stores one version', async () => {
    const body = Buffer.from('hello server\n');
    const res = await upload('greeting.txt', body);
    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.created).toBe(true);

    const file = await getFile('greeting.txt');
    expect(file.status).toBe(200);
    expect(file.body.versions).toHaveLength(1);
    expect(file.body.versions[0].sha256).toBe(sha256(body));
    expect(file.body.versions[0].size).toBe(body.length);
  });

  test('a missing checksum header is rejected', async () => {
    const res = await upload('a.txt', 'x', { 'x-checksum-sha256': '' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid X-Checksum-SHA256');
    expect((await getFile('a.txt')).status).toBe(404);
  });

  test('a missing size header is rejected', async () => {
    const res = await upload('a.txt', 'x', { 'x-file-size': '' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid X-File-Size');
  });

  test('a bad checksum answers 400 and adds no version', async () => {
    const res = await upload('a.txt', 'contents', { 'x-checksum-sha256': 'f'.repeat(64) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('checksum or size mismatch');
    expect((await getFile('a.txt')).status).toBe(404);
  });

  test('a body shorter than X-File-Size answers 400', async () => {
    const res = await upload('a.txt', '', { 'x-file-size': '5' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('checksum or size mismatch');
  });

  test('a body longer than X-File-Size answers 413', async () => {
    const res = await upload('a.txt', '0123456789', { 'x-file-size': '3' });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('request body too large');
    expect((await getFile('a.txt')).status).toBe(404);
  });

  test('a zero-byte body with size 0 and the empty sha is accepted', async () => {
    const res = await upload('empty.bin', Buffer.alloc(0));
    expect(res.status).toBe(200);
    expect((await res.json()).created).toBe(true);

    const file = await getFile('empty.bin');
    expect(file.status).toBe(200);
    expect(file.body.versions).toHaveLength(1);
    expect(file.body.versions[0].size).toBe(0);
    expect(file.body.versions[0].sha256).toBe(EMPTY_SHA);
  });
});

describe('optional upload headers', () => {
  test('mtime_ms comes from X-Mtime-Ms, and defaults to 0', async () => {
    await upload('clock.txt', 'one', { 'x-mtime-ms': '1234567890' });
    let file = await getFile('clock.txt');
    expect(file.body.versions[0].mtime_ms).toBe(1234567890);

    await upload('clock.txt', 'two');
    file = await getFile('clock.txt');
    expect(file.body.versions[0].mtime_ms).toBe(0);
  });

  test('restored_from_version_id is kept for the same file', async () => {
    await upload('same.txt', 'one');
    const first = (await getFile('same.txt')).body.versions[0];

    await upload('same.txt', 'two', { 'x-restored-from-version-id': String(first.id) });
    const newest = (await getFile('same.txt')).body.versions[0];
    expect(newest.restored_from_version_id).toBe(first.id);
  });

  test('restored_from_version_id is ignored for another file', async () => {
    await upload('one.txt', 'one');
    const other = (await getFile('one.txt')).body.versions[0];

    await upload('two.txt', 'two', { 'x-restored-from-version-id': String(other.id) });
    const newest = (await getFile('two.txt')).body.versions[0];
    expect(newest.restored_from_version_id).toBeNull();
  });

  test('created_at is the upload time unless given', async () => {
    const started = Date.now();
    await upload('now.txt', 'one');
    const version = (await getFile('now.txt')).body.versions[0];
    expect(version.created_at).toBeGreaterThanOrEqual(started);
    expect(version.created_at).toBeLessThanOrEqual(Date.now());
  });
});

describe('folder last_backup_at', () => {
  test('is null for a folder with no versions', async () => {
    const res = await fetch(url('folders'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.folders[0].last_backup_at).toBeNull();
  });

  test('is the newest version created_at after an upload', async () => {
    await upload('one.txt', 'one');
    const version = (await getFile('one.txt')).body.versions[0];

    const res = await fetch(url('folders'), { headers: { authorization: 'Bearer ' + TOKEN } });
    const body = await res.json();
    expect(body.folders[0].last_backup_at).toBe(version.created_at);
  });

  test('does not leak from one folder into another', async () => {
    const other = fake.addFolder('Photos');
    await upload('one.txt', 'one');
    const version = (await getFile('one.txt')).body.versions[0];

    const get = await getFolders();
    expect(get(folder.id).last_backup_at).toBe(version.created_at);
    expect(get(other.id).last_backup_at).toBeNull();
  });
});

describe('folder creation', () => {
  test('POST /folders answers 201 with zero counts and a null last_backup_at', async () => {
    const res = await fetch(url('folders'), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Photos' }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.name).toBe('Photos');
    expect(body.file_count).toBe(0);
    expect(body.total_bytes).toBe(0);
    expect(body.missing_count).toBe(0);
    expect(body.last_backup_at).toBeNull();
  });
});

describe('folder missing_count', () => {
  test('a missing dir counts only for its own folder', async () => {
    const other = fake.addFolder('Photos');
    fake.addDirMissing('archive/old', folder.id);

    const get = await getFolders();
    expect(get(folder.id).missing_count).toBe(1);
    expect(get(other.id).missing_count).toBe(0);
  });
});
