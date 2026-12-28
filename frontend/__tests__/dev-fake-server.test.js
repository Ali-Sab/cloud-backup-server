/** @jest-environment node */

// The fake server's upload contract, as docs/api.md documents it: required
// checksum and size headers, 413 for a body longer than declared, 400 for a
// shorter or mismatched one, and an accepted zero-byte upload.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeServer } = require('../scripts/dev/fake-server');
const { TOKEN, OLD_LAPTOP_TOKEN, DEVICE_NAME } = require('../scripts/dev/consts');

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

function url(pathAndQuery, atPort = port) {
  return 'http://127.0.0.1:' + atPort + '/backup/api/' + pathAndQuery;
}

function uploadInto(folderId, filePath, body, headers = {}, atPort = port) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return fetch(url('folders/' + folderId + '/file/content?path=' + encodeURIComponent(filePath), atPort), {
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

async function getFileAt(folderId, filePath, atPort = port) {
  const res = await fetch(url('folders/' + folderId + '/file?path=' + encodeURIComponent(filePath), atPort), {
    headers: { authorization: 'Bearer ' + TOKEN },
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

function getFile(filePath) {
  return getFileAt(folder.id, filePath);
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

describe('folder check and file dates', () => {
  async function finishScan(body) {
    const auth = { authorization: 'Bearer ' + TOKEN };
    const started = await fetch(url('folders/' + folder.id + '/scans'), { method: 'POST', headers: auth });
    const { scan_id: id } = await started.json();
    const res = await fetch(url('folders/' + folder.id + '/scans/' + id + '/finish'), {
      method: 'POST', headers: auth, body: JSON.stringify(body),
    });
    return res.status;
  }

  test('only a complete and clean finish sets last_checked_at', async () => {
    expect((await getFolders())(folder.id)).toMatchObject({ last_checked_at: null, newest_file_at: null });
    for (const body of [{ complete: true }, { complete: true, clean: false }, { complete: false, clean: true }]) {
      expect(await finishScan(body)).toBe(200);
    }
    expect((await getFolders())(folder.id).last_checked_at).toBeNull();
    expect(await finishScan({ complete: true, clean: true })).toBe(200);
    expect((await getFolders())(folder.id).last_checked_at).toEqual(expect.any(Number));
  });

  test('only the newest finished scan counts', async () => {
    fake.markChecked(folder.id, 1234);
    for (const body of [{ complete: true, clean: false }, { complete: false }]) {
      expect(await finishScan({ complete: true, clean: true })).toBe(200);
      expect((await getFolders())(folder.id).last_checked_at).toEqual(expect.any(Number));
      expect(await finishScan(body)).toBe(200);
      expect((await getFolders())(folder.id).last_checked_at).toBeNull();
    }
  });

  test('missing_file_count leaves out the dirs', async () => {
    fake.addVersion(folder.id, 'a.txt', 'one');
    fake.markFileMissing('a.txt', folder.id);
    fake.addDirMissing('gone', folder.id);
    expect((await getFolders())(folder.id)).toMatchObject({ missing_count: 2, missing_file_count: 1 });
  });

  test('markChecked seeds a check, and an unknown finish field is refused', async () => {
    fake.markChecked(folder.id, 1234);
    expect((await getFolders())(folder.id).last_checked_at).toBe(1234);
    expect(await finishScan({ complete: true, extra: true })).toBe(400);
  });

  test('newest_file_at is the newest date of a current version', async () => {
    fake.addVersion(folder.id, 'a.txt', 'one', { mtime_ms: 9000 });
    fake.addVersion(folder.id, 'a.txt', 'two', { mtime_ms: 100 });
    fake.addVersion(folder.id, 'b.txt', 'bee', { mtime_ms: 300 });
    fake.addVersion(folder.id, 'zero.txt', 'z', { mtime_ms: 0 });
    expect((await getFolders())(folder.id).newest_file_at).toBe(300);
  });
});

describe('source exclusions', () => {
  function putPatterns(patterns) {
    return fetch(url('folders/' + folder.id + '/exclusions'), {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ patterns }),
    });
  }

  async function setPatterns(patterns) {
    expect((await putPatterns(patterns)).status).toBe(200);
  }

  test('the server pattern checks give their fixed messages', async () => {
    // A "[" is a literal character to the matcher, so the server accepts it.
    expect((await putPatterns(['['])).status).toBe(200);
    for (const [pattern, message] of [
      ['a//b', 'pattern has an empty segment'],
      ['!', 'pattern is required'],
      ['a\nb', 'pattern contains a forbidden character'],
    ]) {
      const res = await putPatterns([pattern]);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(message);
    }
  });

  function get(route, filePath, headers = {}) {
    return fetch(url('folders/' + folder.id + '/' + route + '?path=' + encodeURIComponent(filePath)), {
      headers: { authorization: 'Bearer ' + TOKEN, ...headers },
    });
  }

  test('an excluded path is refused on content and preview', async () => {
    fake.addVersion(folder.id, 'old/session.lock', 'held');
    fake.addVersion(folder.id, 'old/level.dat', 'level');
    await setPatterns(['session.lock']);

    expect((await get('file/content', 'old/session.lock')).status).toBe(403);
    expect((await get('file/preview', 'old/session.lock')).status).toBe(403);
    expect((await get('file/content', 'old/level.dat')).status).toBe(200);
  });

  test('an absent case header is insensitive, as the server documents', async () => {
    fake.addVersion(folder.id, 'old/session.lock', 'held');
    await setPatterns(['session.lock']);

    // The stored name has another case, so only the match, not the lookup, can answer 403.
    expect((await get('file/content', 'OLD/SESSION.LOCK')).status).toBe(403);
    expect((await get('file/content', 'OLD/SESSION.LOCK', { 'x-exclusion-case': 'sensitive' })).status).toBe(404);
  });
});

describe('devices and tokens', () => {
  test('GET devices lists both devices with one current and no token leak', async () => {
    const res = await fetch(url('devices'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(OLD_LAPTOP_TOKEN);
    const list = JSON.parse(text).devices;
    expect(list.map((d) => d.device_name)).toEqual([DEVICE_NAME, 'old-laptop']);
    expect(list.filter((d) => d.current)).toHaveLength(1);
    expect(list.find((d) => d.current).device_name).toBe(DEVICE_NAME);
  });

  test('GET devices marks the caller device current', async () => {
    const res = await fetch(url('devices'), {
      headers: { authorization: 'Bearer ' + OLD_LAPTOP_TOKEN },
    });
    const list = (await res.json()).devices;
    expect(list.filter((d) => d.current)).toHaveLength(1);
    expect(list.find((d) => d.current).device_name).toBe('old-laptop');
  });

  test('GET session reports the caller device', async () => {
    const current = await fetch(url('session'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ device_name: DEVICE_NAME, session_id: 1 });

    const other = await fetch(url('session'), {
      headers: { authorization: 'Bearer ' + OLD_LAPTOP_TOKEN },
    });
    expect(other.status).toBe(200);
    expect(await other.json()).toMatchObject({ device_name: 'old-laptop', session_id: 2 });
  });

  test('DELETE a device revokes its token and keeps the other', async () => {
    const res = await fetch(url('devices/2'), {
      method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN },
    });
    expect(res.status).toBe(204);

    const old = await fetch(url('session'), {
      headers: { authorization: 'Bearer ' + OLD_LAPTOP_TOKEN },
    });
    expect(old.status).toBe(401);
    const current = await fetch(url('session'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect(current.status).toBe(200);

    const list = await (await fetch(url('devices'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    expect(list.devices).toHaveLength(1);
    expect(list.devices[0].device_name).toBe(DEVICE_NAME);
  });

  test('DELETE an unknown device answers 404', async () => {
    const res = await fetch(url('devices/99'), {
      method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN },
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('not found');
  });

  test('POST auth/logout revokes the Bearer token only', async () => {
    const res = await fetch(url('auth/logout'), {
      method: 'POST', headers: { authorization: 'Bearer ' + TOKEN },
    });
    expect(res.status).toBe(204);

    const after = await fetch(url('session'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect(after.status).toBe(401);
    const other = await fetch(url('session'), {
      headers: { authorization: 'Bearer ' + OLD_LAPTOP_TOKEN },
    });
    expect(other.status).toBe(200);

    // The caller's device row goes too, as the real server deletes the session.
    const list = await (await fetch(url('devices'), {
      headers: { authorization: 'Bearer ' + OLD_LAPTOP_TOKEN },
    })).json();
    expect(list.devices).toHaveLength(1);
    expect(list.devices[0].device_name).toBe('old-laptop');
  });

  test('DELETE devices is scoped to the caller account', async () => {
    const foreign = fake.addForeignDevice();
    const list = await (await fetch(url('devices'), {
      headers: { authorization: 'Bearer ' + foreign },
    })).json();
    const own = list.devices.find((d) => d.current);
    expect(own).toBeTruthy();

    const res = await fetch(url('devices/' + own.id), {
      method: 'DELETE', headers: { authorization: 'Bearer ' + foreign },
    });
    expect(res.status).toBe(404);
    const after = await fetch(url('session'), { headers: { authorization: 'Bearer ' + foreign } });
    expect(after.status).toBe(200);
  });

  test('issueToken mints a fresh device session', async () => {
    const first = fake.issueToken();
    const second = fake.issueToken();
    expect(first).not.toBe(TOKEN);
    expect(first).not.toBe(second);

    const session = await fetch(url('session'), { headers: { authorization: 'Bearer ' + first } });
    expect(session.status).toBe(200);
    expect((await session.json()).device_name).toBe(DEVICE_NAME);

    const list = await (await fetch(url('devices'), {
      headers: { authorization: 'Bearer ' + first },
    })).json();
    // The two minted sessions plus old-laptop; the original TOKEN device is
    // still there too, so current is the minted one only.
    expect(list.devices).toHaveLength(4);
    expect(list.devices.filter((d) => d.current)).toHaveLength(1);
    expect(list.devices.find((d) => d.current).device_name).toBe(DEVICE_NAME);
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

describe('account data deletion', () => {
  function deleteAll(confirm) {
    return fetch(url('account/data'), {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm }),
    });
  }

  test('a wrong confirm answers 400 and deletes nothing', async () => {
    const res = await deleteAll('delete all');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('confirm does not match');
    const get = await getFolders();
    expect(get(folder.id)).toBeTruthy();
  });

  test('DELETE ALL bins every live folder and empties history', async () => {
    fake.addVersion(folder.id, 'a.txt', 'x');
    const res = await deleteAll('DELETE ALL');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.trash_id).toBe('number');
    expect(body.kind).toBe('all');

    const get = await getFolders();
    expect(get(folder.id)).toBeUndefined();

    const tree = await fetch(url('folders/' + folder.id + '/tree'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    });
    expect(tree.status).toBe(410);
    expect((await tree.json()).error).toBe('folder_in_bin');

    const hist = await fetch(url('history'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect((await hist.json()).items).toEqual([]);

    const devices = await fetch(url('devices'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect(devices.status).toBe(200);
  });

  test('a second call with nothing live answers 404', async () => {
    expect((await deleteAll('DELETE ALL')).status).toBe(200);
    const again = await deleteAll('DELETE ALL');
    expect(again.status).toBe(404);
    expect((await again.json()).error).toBe('not found');
  });
});

describe('two folders', () => {
  let other;
  beforeEach(() => {
    other = fake.addFolder('Projects');
  });

  test('the same relative path holds each folder\'s own bytes and entries', async () => {
    const a = Buffer.from('documents body\n');
    const b = Buffer.from('projects body\n');
    expect((await upload('same.txt', a)).status).toBe(200);
    expect((await uploadInto(other.id, 'same.txt', b)).status).toBe(200);

    const readA = await getFile('same.txt');
    const readB = await getFileAt(other.id, 'same.txt');
    expect(readA.body.versions[0].sha256).toBe(sha256(a));
    expect(readB.body.versions[0].sha256).toBe(sha256(b));
    expect(readA.body.file.current.sha256).toBe(sha256(a));
    expect(readB.body.file.current.sha256).toBe(sha256(b));

    const treeA = await (await fetch(url('folders/' + folder.id + '/tree'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    const treeB = await (await fetch(url('folders/' + other.id + '/tree'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    expect(treeA.entries.map((e) => e.name)).toEqual(['same.txt']);
    expect(treeB.entries.map((e) => e.name)).toEqual(['same.txt']);
    expect(treeA.entries[0].file.current.sha256).toBe(sha256(a));
    expect(treeB.entries[0].file.current.sha256).toBe(sha256(b));
  });

  test('listing and counts are per folder', async () => {
    await upload('only-a.txt', 'a');
    await uploadInto(other.id, 'only-b.txt', 'bb');

    const listA = await (await fetch(url('folders/' + folder.id + '/files'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    const listB = await (await fetch(url('folders/' + other.id + '/files'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    expect(listA.files.map((f) => f.path)).toEqual(['only-a.txt']);
    expect(listB.files.map((f) => f.path)).toEqual(['only-b.txt']);

    const get = await getFolders();
    expect(get(folder.id)).toMatchObject({ file_count: 1, total_bytes: 1 });
    expect(get(other.id)).toMatchObject({ file_count: 1, total_bytes: 2 });
  });

  test('a scan of one folder leaves the other folder live', async () => {
    await upload('same.txt', 'a');
    await uploadInto(other.id, 'same.txt', 'b');
    await uploadInto(other.id, 'kept.txt', 'kept');

    const scan = await (await fetch(url('folders/' + folder.id + '/scans'), {
      method: 'POST', headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    // The scan of Documents omits the shared name, so Documents marks it missing.
    await fetch(url('folders/' + folder.id + '/scans/' + scan.scan_id + '/finish'), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ complete: true }),
    });

    const get = await getFolders();
    expect(get(folder.id).missing_count).toBe(1);
    expect(get(other.id).missing_count).toBe(0);

    const b = await getFileAt(other.id, 'same.txt');
    expect(b.status).toBe(200);
    expect(b.body.file.missing_since).toBeNull();
    const kept = await getFileAt(other.id, 'kept.txt');
    expect(kept.status).toBe(200);
  });

  test('a scan finish with dirs only marks its own folder', async () => {
    fake.addDir('archive', folder.id);
    fake.addDir('archive', other.id);

    const scan = await (await fetch(url('folders/' + folder.id + '/scans'), {
      method: 'POST', headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    await fetch(url('folders/' + folder.id + '/scans/' + scan.scan_id + '/entries'), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [{ kind: 'dir', path: 'other' }] }),
    });
    await fetch(url('folders/' + folder.id + '/scans/' + scan.scan_id + '/finish'), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ complete: true }),
    });

    const get = await getFolders();
    expect(get(folder.id).missing_count).toBe(1);
    expect(get(other.id).missing_count).toBe(0);
  });

  function getContentAt(folderId, filePath, versionId) {
    return fetch(url('folders/' + folderId + '/file/content?path=' + encodeURIComponent(filePath)
      + (versionId ? '&version_id=' + versionId : '')), {
      headers: { authorization: 'Bearer ' + TOKEN },
    });
  }

  test('file content resolves in the requested folder for the same path', async () => {
    const a = Buffer.from('documents bytes\n');
    const b = Buffer.from('projects bytes, longer\n');
    await upload('same.txt', a);
    await uploadInto(other.id, 'same.txt', b);

    const readA = await getContentAt(folder.id, 'same.txt');
    const readB = await getContentAt(other.id, 'same.txt');
    expect(Buffer.from(await readA.arrayBuffer()).toString()).toBe(a.toString());
    expect(Buffer.from(await readB.arrayBuffer()).toString()).toBe(b.toString());
  });

  test('an old version id is served only in its own folder', async () => {
    await upload('same.txt', 'one');
    await upload('same.txt', 'two');
    const oldA = (await getFile('same.txt')).body.versions.find((v) => v.version === 1);
    await uploadInto(other.id, 'same.txt', 'projects');

    // The version belongs to Documents; Projects does not know that id.
    const inA = await getContentAt(folder.id, 'same.txt', oldA.id);
    expect(inA.status).toBe(200);
    expect(Buffer.from(await inA.arrayBuffer()).toString()).toBe('one');
    const inB = await getContentAt(other.id, 'same.txt', oldA.id);
    expect(inB.status).toBe(404);
  });

  test('search resolves against the requested folder', async () => {
    await upload('find-me-docs.txt', 'a');
    await uploadInto(other.id, 'find-me-projects.txt', 'b');

    const searchA = await (await fetch(url('folders/' + folder.id + '/search?q=find-me'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    const searchB = await (await fetch(url('folders/' + other.id + '/search?q=find-me'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    expect(searchA.files.map((f) => f.path)).toEqual(['find-me-docs.txt']);
    expect(searchB.files.map((f) => f.path)).toEqual(['find-me-projects.txt']);
  });

  test('dirs resolves against the requested folder', async () => {
    fake.addDir('docs-only', folder.id);
    fake.addDir('projects-only', other.id);

    const dirsA = await (await fetch(url('folders/' + folder.id + '/dirs'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    const dirsB = await (await fetch(url('folders/' + other.id + '/dirs'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    })).json();
    expect(dirsA.dirs.map((d) => d.path)).toEqual(['docs-only']);
    expect(dirsB.dirs.map((d) => d.path)).toEqual(['projects-only']);
  });

  test('deleting a version resolves in the requested folder', async () => {
    await upload('same.txt', 'one');
    await upload('same.txt', 'two');
    await uploadInto(other.id, 'same.txt', 'projects');
    const oldA = (await getFile('same.txt')).body.versions.find((v) => v.version === 1);

    // The id belongs to Documents, so DELETE in Projects finds nothing.
    const miss = await fetch(url('folders/' + other.id + '/versions/' + oldA.id), {
      method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN },
    });
    expect(miss.status).toBe(404);

    const hit = await fetch(url('folders/' + folder.id + '/versions/' + oldA.id), {
      method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN },
    });
    expect(hit.status).toBe(200);
    const left = (await getFile('same.txt')).body.versions;
    expect(left.map((v) => v.version)).toEqual([2]);
    // The other folder's file is untouched.
    expect((await getFileAt(other.id, 'same.txt')).body.versions).toHaveLength(1);
  });
});

describe('scenario injection', () => {
  let scenarioDir;
  let scenarioFile;
  let scenarioFake;
  let scenarioPort;
  let scenarioFolder;

  beforeEach(async () => {
    scenarioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbs-scenario-'));
    scenarioFile = path.join(scenarioDir, 'scenario.json');
    scenarioFake = createFakeServer({
      accountId: 'a'.repeat(32), subject: 'Harness User', token: TOKEN, scenarioFile,
    });
    scenarioFolder = scenarioFake.addFolder('Documents');
    scenarioPort = await scenarioFake.listen();
  });

  afterEach(async () => {
    await scenarioFake.close();
    fs.rmSync(scenarioDir, { recursive: true, force: true });
  });

  function scenarioUrl(pathAndQuery) {
    return url(pathAndQuery, scenarioPort);
  }

  function writeScenario(rules) {
    fs.writeFileSync(scenarioFile, JSON.stringify({ rules }));
  }

  function scenarioUpload(filePath, body) {
    return uploadInto(scenarioFolder.id, filePath, body, {}, scenarioPort);
  }

  function scenarioGetFile(filePath) {
    return getFileAt(scenarioFolder.id, filePath, scenarioPort);
  }

  async function scenarioGetContent(filePath, versionId) {
    const res = await fetch(scenarioUrl('folders/' + scenarioFolder.id + '/file/content?path='
      + encodeURIComponent(filePath) + '&version_id=' + versionId), {
      headers: { authorization: 'Bearer ' + TOKEN },
    });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  }

  test('no scenario file serves normally', async () => {
    const res = await scenarioUpload('normal.txt', 'body');
    expect(res.status).toBe(200);
    expect((await scenarioGetFile('normal.txt')).body.versions).toHaveLength(1);
  });

  test('a respond rule answers the exact 507 body and adds no version', async () => {
    writeScenario([{
      match: { route: 'put-file-content', path: 'full.txt' },
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    }]);
    const res = await scenarioUpload('full.txt', 'body');
    expect(res.status).toBe(507);
    expect(await res.json()).toEqual({ error: 'insufficient storage' });
    expect((await scenarioGetFile('full.txt')).status).toBe(404);
  });

  test('an invalid respond status is ignored, not fatal', async () => {
    writeScenario([{
      match: { route: 'put-file-content', path: 'odd.txt' },
      action: { type: 'respond', status: 'bad', error: 'nonsense' },
    }]);
    const res = await scenarioUpload('odd.txt', 'body');
    expect(res.status).toBe(200);
    expect((await scenarioGetFile('odd.txt')).body.versions).toHaveLength(1);
  });

  test('a rule does not fire on a different path', async () => {
    writeScenario([{
      match: { route: 'put-file-content', path: 'hit.txt' },
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    }]);
    expect((await scenarioUpload('miss.txt', 'body')).status).toBe(200);
    expect((await scenarioGetFile('miss.txt')).body.versions).toHaveLength(1);
    // The rule is still armed for its own path.
    expect((await scenarioUpload('hit.txt', 'body')).status).toBe(507);
  });

  test('a version_id rule does not fire on another version', async () => {
    await scenarioUpload('versions.txt', 'one');
    await scenarioUpload('versions.txt', 'two');
    const file = (await scenarioGetFile('versions.txt')).body;
    const v1 = file.versions.find((v) => v.version === 1);
    writeScenario([{
      match: { route: 'get-file-content', path: 'versions.txt', version_id: v1.id },
      action: { type: 'corrupt' },
    }]);
    const v2 = file.versions.find((v) => v.version === 2);
    const untouched = await scenarioGetContent('versions.txt', v2.id);
    expect(untouched.body.toString()).toBe('two');
    const flipped = await scenarioGetContent('versions.txt', v1.id);
    expect(flipped.body.toString()).not.toBe('one');
  });

  test('a list-files rule fails the paginated file list and no other route', async () => {
    await scenarioUpload('listed.txt', 'body');
    writeScenario([{
      match: { route: 'list-files' },
      count: 2,
      action: { type: 'respond', status: 500, error: 'list down' },
    }]);
    const list = () => fetch(scenarioUrl('folders/' + scenarioFolder.id + '/files'), {
      headers: { authorization: 'Bearer ' + TOKEN },
    });
    const first = await list();
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({ error: 'list down' });
    // Other reads still work while the rule is armed.
    expect((await scenarioGetFile('listed.txt')).status).toBe(200);
    expect((await list()).status).toBe(500);
    const after = await list();
    expect(after.status).toBe(200);
    expect((await after.json()).files.map((f) => f.path)).toEqual(['listed.txt']);
  });

  test('a rule is consumed after its count', async () => {
    writeScenario([{
      match: { route: 'put-file-content', path: 'once.txt' },
      count: 1,
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    }]);
    expect((await scenarioUpload('once.txt', 'body')).status).toBe(507);
    expect((await scenarioUpload('once.txt', 'body')).status).toBe(200);
  });

  test('rewriting a spent rule with new content re-arms it', async () => {
    const rule = (error) => ({
      match: { route: 'put-file-content', path: 'rearm.txt' },
      action: { type: 'respond', status: 507, error },
    });
    writeScenario([rule('first')]);
    expect((await scenarioUpload('rearm.txt', 'body')).status).toBe(507);

    // Same index, different content: the count belongs to the old rule.
    writeScenario([rule('second')]);
    const res = await scenarioUpload('rearm.txt', 'body');
    expect(res.status).toBe(507);
    expect((await res.json()).error).toBe('second');
  });

  test('rewriting an identical rule keeps it spent, even at another index', async () => {
    const spent = {
      match: { route: 'put-file-content', path: 'spent.txt' },
      count: 1,
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    };
    writeScenario([spent]);
    expect((await scenarioUpload('spent.txt', 'body')).status).toBe(507);

    // Identical content, now second: the rule must still be spent.
    writeScenario([{
      match: { route: 'put-file-content', path: 'other.txt' },
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    }, spent]);
    expect((await scenarioUpload('spent.txt', 'body')).status).toBe(200);
  });

  test('reset rejects the fetch and adds no version', async () => {
    writeScenario([{
      match: { route: 'put-file-content', path: 'cut.txt' },
      action: { type: 'reset' },
    }]);
    await expect(scenarioUpload('cut.txt', 'body')).rejects.toThrow();
    expect((await scenarioGetFile('cut.txt')).status).toBe(404);
  });

  test('corrupt flips exactly one byte of the downloaded body', async () => {
    const body = Buffer.from('abcdefghij');
    expect((await scenarioUpload('flip.txt', body)).status).toBe(200);
    const version = (await scenarioGetFile('flip.txt')).body.versions[0];

    writeScenario([{
      match: { route: 'get-file-content', path: 'flip.txt', version_id: version.id },
      action: { type: 'corrupt' },
    }]);
    const res = await scenarioGetContent('flip.txt', version.id);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(body.length);
    const diffs = [];
    for (let i = 0; i < body.length; i += 1) if (res.body[i] !== body[i]) diffs.push(i);
    expect(diffs).toEqual([Math.floor(body.length / 2)]);
  });

  test('hideVersions drops the id from the list but leaves file.current', async () => {
    await scenarioUpload('hide.txt', 'one');
    await scenarioUpload('hide.txt', 'two');
    const versions = (await scenarioGetFile('hide.txt')).body.versions;
    const newest = versions.find((v) => v.version === 2);
    const oldest = versions.find((v) => v.version === 1);

    writeScenario([{
      match: { route: 'get-file', path: 'hide.txt' },
      action: { type: 'hideVersions', ids: [oldest.id] },
    }]);
    const hidden = await scenarioGetFile('hide.txt');
    expect(hidden.body.versions.map((v) => v.id)).toEqual([newest.id]);
    expect(hidden.body.file.current.id).toBe(newest.id);
  });

  test('an unparseable scenario file serves normally', async () => {
    fs.writeFileSync(scenarioFile, '{ this is not json');
    expect((await scenarioUpload('broken.txt', 'body')).status).toBe(200);
  });

  test('deleting the scenario file mid-run serves normally', async () => {
    writeScenario([{
      match: { route: 'put-file-content', path: 'gone.txt' },
      action: { type: 'respond', status: 507, error: 'insufficient storage' },
    }]);
    fs.rmSync(scenarioFile, { force: true });
    expect((await scenarioUpload('gone.txt', 'body')).status).toBe(200);
  });

  describe('stall', () => {
    const http = require('http');
    const BIG = Buffer.alloc(300 * 1024, 7);
    const marker = (suffix) => scenarioFile + suffix;
    const readMarker = (suffix) => (fs.existsSync(marker(suffix)) ? fs.readFileSync(marker(suffix), 'utf8') : null);

    async function seedBig() {
      const up = await scenarioUpload('big.bin', BIG);
      expect(up.status).toBe(200);
      const versionId = (await scenarioGetFile('big.bin')).body.versions[0].id;
      writeScenario([{
        match: { route: 'get-file-content', path: 'big.bin' },
        count: 5,
        action: { type: 'stall', bytes: 65536, ms: 20000 },
      }]);
      return versionId;
    }

    /** A raw request, so the test can read the first bytes and then close the socket. */
    function openDownload(versionId) {
      return new Promise((resolve, reject) => {
        const req = http.get(scenarioUrl('folders/' + scenarioFolder.id + '/file/content?path=big.bin&version_id='
          + versionId), { headers: { authorization: 'Bearer ' + TOKEN } }, (res) => {
          const chunks = [];
          let got = 0;
          const done = new Promise((end) => res.on('end', () => end(Buffer.concat(chunks))));
          res.on('data', (c) => {
            chunks.push(c);
            got += c.length;
            if (got >= 65536) resolve({ req, res, got: () => got, done });
          });
          res.on('error', () => {});
        });
        req.on('error', reject);
      });
    }

    test('sends the declared length and the first 64 KiB, then waits', async () => {
      const id = await seedBig();
      const d = await openDownload(id);
      expect(d.res.statusCode).toBe(200);
      expect(Number(d.res.headers['content-length'])).toBe(BIG.length);
      await new Promise((r) => setTimeout(r, 150));
      expect(d.got()).toBe(65536);
      expect(readMarker('.hit')).not.toBeNull();
      expect(readMarker('.closed')).toBeNull();
      d.req.destroy();
    });

    test('a client that closes is counted, and the server stops', async () => {
      const id = await seedBig();
      const d = await openDownload(id);
      d.req.destroy();
      const deadline = Date.now() + 3000;
      while (readMarker('.closed') === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      expect(readMarker('.closed')).toBe('1');
      // A second closed download makes two.
      const d2 = await openDownload(id);
      d2.req.destroy();
      const again = Date.now() + 3000;
      while (readMarker('.closed') !== '2' && Date.now() < again) await new Promise((r) => setTimeout(r, 20));
      expect(readMarker('.closed')).toBe('2');
    });

    test('a release file sends the rest of the same body, and nothing counts as closed', async () => {
      const id = await seedBig();
      const d = await openDownload(id);
      fs.writeFileSync(marker('.release'), '1');
      const body = await Promise.race([
        d.done,
        new Promise((_, no) => setTimeout(() => no(new Error('not released')), 3000)),
      ]);
      expect(body.length).toBe(BIG.length);
      expect(sha256(body)).toBe(sha256(BIG));
      await new Promise((r) => setTimeout(r, 100));
      expect(readMarker('.closed')).toBeNull();
    });

    test('only the matched path stalls, and the other route is served at once', async () => {
      const id = await seedBig();
      await scenarioUpload('other.bin', BIG);
      const other = (await scenarioGetFile('other.bin')).body.versions[0].id;
      const res = await scenarioGetContent('other.bin', other);
      expect(res.body.length).toBe(BIG.length);
      expect((await scenarioGetFile('big.bin')).status).toBe(200);
      expect(id).toBeTruthy();
    });

    test('a body that is not longer than the head is served whole', async () => {
      await scenarioUpload('tiny.txt', 'tiny');
      const id = (await scenarioGetFile('tiny.txt')).body.versions[0].id;
      writeScenario([{
        match: { route: 'get-file-content', path: 'tiny.txt' },
        action: { type: 'stall', bytes: 65536, ms: 20000 },
      }]);
      const res = await scenarioGetContent('tiny.txt', id);
      expect(res.body.toString()).toBe('tiny');
    });
  });
});


describe('phone import', () => {
  const FILES = [
    { path: 'IMG_0001.jpg', data: Buffer.from('first phone photo') },
    { path: 'IMG_0002.jpg', data: Buffer.from('second phone photo') },
    { path: 'IMG_0003.jpg', data: Buffer.from('third') },
  ];

  async function call(method, apiPath, body) {
    const res = await fetch(url(apiPath), {
      method,
      headers: { authorization: 'Bearer ' + TOKEN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  async function runImport() {
    expect((await call('POST', 'import')).status).toBe(202);
    await call('GET', 'import');
    return (await call('GET', 'import')).body;
  }

  test('the routes are off without setImport', async () => {
    // setImport is the switch: another server that has it on must not turn this one on.
    const other = createFakeServer({ accountId: 'b'.repeat(32), subject: 'Other', token: TOKEN });
    other.setImport(other.addFolder('Phone').id, FILES);
    expect((await call('GET', 'import')).status).toBe(404);
    expect((await call('POST', 'import')).status).toBe(404);
  });

  test('before a run the status is idle for the import folder', async () => {
    fake.setImport(folder.id, FILES);
    expect(await call('GET', 'import')).toEqual({
      status: 200,
      body: {
        folder_id: folder.id, running: false, started_at: null, finished_at: null, ingested: 0, bytes: 0,
        skipped: 0, changing: 0, ignored: 0, failed: 0, failures: [], error: '',
      },
    });
  });

  test('a run moves one step on each status read, and a second start is refused', async () => {
    fake.setImport(folder.id, FILES);
    const started = await call('POST', 'import');
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({ folder_id: folder.id, running: true, ingested: 0, finished_at: null });
    expect(typeof started.body.started_at).toBe('number');

    const again = await call('POST', 'import');
    expect(again).toEqual({ status: 409, body: { error: 'import_running' } });

    const first = (await call('GET', 'import')).body;
    expect(first).toMatchObject({ running: true, ingested: 1, bytes: FILES[0].data.length });
    expect((await getFile(FILES[1].path)).status).toBe(404);

    const second = (await call('GET', 'import')).body;
    expect(second).toMatchObject({
      running: false, ingested: FILES.length, skipped: 0, failed: 0, error: '',
      bytes: FILES.reduce((n, f) => n + f.data.length, 0),
    });
    expect(typeof second.finished_at).toBe('number');
    for (const file of FILES) {
      const got = await getFile(file.path);
      expect(got.body.versions.map((v) => v.sha256)).toEqual([sha256(file.data)]);
    }
  });

  test('a second run skips what the folder already has', async () => {
    fake.setImport(folder.id, FILES);
    await runImport();
    expect(await runImport()).toMatchObject({ running: false, ingested: 0, bytes: 0, skipped: FILES.length });
    expect((await getFile(FILES[0].path)).body.versions).toHaveLength(1);
  });

  test('a complete empty scan after the import marks only the other file missing', async () => {
    await upload('mine.txt', 'from this PC');
    fake.setImport(folder.id, FILES);
    await runImport();
    const scan = (await call('POST', 'folders/' + folder.id + '/scans')).body.scan_id;
    const done = await call('POST', 'folders/' + folder.id + '/scans/' + scan + '/finish', { complete: true });
    expect(done.body).toEqual({ missing: 1 });
    expect((await getFile(FILES[0].path)).body.file.missing_since).toBeNull();
    expect((await getFile('mine.txt')).body.file.missing_since).not.toBeNull();
  });

  test('a binned import folder answers 410', async () => {
    fake.setImport(folder.id, FILES);
    expect((await call('DELETE', 'account/data', { confirm: 'DELETE ALL' })).status).toBe(200);
    const expected = { status: 410, body: { error: 'folder_in_bin' } };
    expect(await call('GET', 'import')).toEqual(expected);
    expect(await call('POST', 'import')).toEqual(expected);
  });
});

describe('web page and photo preview', () => {
  const WEB_DIR = path.resolve(__dirname, '..', '..', 'backend', 'internal', 'web');
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x64, 0x61, 0x74, 0x61]);
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

  function preview(filePath, { versionId, headers = { authorization: 'Bearer ' + TOKEN } } = {}) {
    const version = versionId === undefined ? '' : '&version_id=' + versionId;
    return fetch(url('folders/' + folder.id + '/file/preview?path=' + encodeURIComponent(filePath) + version),
      { headers });
  }

  test('serves the shipping page files with the CSP of web.go, without a token', async () => {
    const csp = /const CSP = "([^"]+)"/.exec(fs.readFileSync(path.join(WEB_DIR, 'web.go'), 'utf8'))[1];
    for (const [route, name, type] of [
      ['/backup/', 'index.html', 'text/html'],
      ['/backup/app.js', 'app.js', 'text/javascript'],
      ['/backup/style.css', 'style.css', 'text/css'],
    ]) {
      const res = await fetch('http://127.0.0.1:' + port + route);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain(type);
      expect(res.headers.get('content-security-policy')).toBe(csp);
      expect(res.headers.get('content-security-policy')).toContain("img-src 'self'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await res.text()).toBe(fs.readFileSync(path.join(WEB_DIR, 'static', name), 'utf8'));
    }
    expect((await fetch('http://127.0.0.1:' + port + '/backup/web.go')).status).toBe(404);
  });

  test('serves the theme script and the two fonts that the page asks for', async () => {
    for (const [route, name, type] of [
      ['/backup/theme.js', 'theme.js', 'text/javascript'],
      ['/backup/fonts/inter-latin-wght-normal.woff2', 'fonts/inter-latin-wght-normal.woff2', 'font/woff2'],
      ['/backup/fonts/jetbrains-mono-latin-wght-normal.woff2', 'fonts/jetbrains-mono-latin-wght-normal.woff2', 'font/woff2'],
    ]) {
      const res = await fetch('http://127.0.0.1:' + port + route);
      expect([route, res.status]).toEqual([route, 200]);
      expect(res.headers.get('content-type')).toContain(type);
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(fs.readFileSync(path.join(WEB_DIR, 'static', name)))).toBe(true);
    }
  });

  test('GET bin answers an empty bin', async () => {
    const res = await fetch(url('bin'), { headers: { authorization: 'Bearer ' + TOKEN } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], total_size: 0 });
  });

  test('a JPEG answers as an image that cannot be a document', async () => {
    fake.addVersion(folder.id, 'a.jpg', JPEG);
    const res = await preview('a.jpg');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(res.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(JPEG);
  });

  test('the type comes from the bytes, and version_id picks the version', async () => {
    const first = fake.addVersion(folder.id, 'a.jpg', JPEG);
    fake.addVersion(folder.id, 'a.jpg', PNG);
    const current = await preview('a.jpg');
    expect(current.status).toBe(200);
    expect(current.headers.get('content-type')).toBe('image/png');
    const old = await preview('a.jpg', { versionId: first.id });
    expect(old.headers.get('content-type')).toBe('image/jpeg');
    expect(Buffer.from(await old.arrayBuffer())).toEqual(JPEG);
    const gone = await preview('a.jpg', { versionId: 999 });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: 'not found' });
  });

  test.each(['heic', 'heix'])('a %s header answers as image/heic with the same bytes', async (brand) => {
    const data = Buffer.from('\x00\x00\x00\x18ftyp' + brand + '\x00\x00\x00\x00mif1heicdata', 'latin1');
    fake.addVersion(folder.id, 'a.heic', data);
    const res = await preview('a.heic');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/heic');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(data);
  });

  // An ftyp box of the given size. The bytes follow the size byte even when it does not match.
  function ftyp(size, major, ...compatible) {
    return Buffer.concat([Buffer.from([0, 0, 0, size]),
      Buffer.from('ftyp' + major + '\x00\x00\x00\x00' + compatible.join(''), 'latin1')]);
  }

  test.each([
    ['avif first', ftyp(24, 'heic', 'avif', 'mif1')],
    ['avif second', ftyp(24, 'heic', 'mif1', 'avif')],
    ['avis', ftyp(24, 'heic', 'mif1', 'avis')],
    ['heix with avif', ftyp(24, 'heix', 'mif1', 'avif')],
    ['avif late in a long box', ftyp(252, 'heic', 'mif1'.repeat(58), 'avif')],
    ['avif late in the largest box', ftyp(255, 'heic', 'mif1'.repeat(58), 'avif', 'mif')],
    ['a box cut short after avif', ftyp(40, 'heic', 'mif1', 'avif')],
    ['a box cut short inside a brand after avif', ftyp(40, 'heic', 'avif', 'mi')],
  ])('a HEIC header with an AVIF compatible brand answers 415: %s', async (_name, data) => {
    fake.addVersion(folder.id, 'a.heic', data);
    const res = await preview('a.heic');
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: 'not_a_photo' });
  });

  // These hold before and after the AVIF rule. They stop a rule that refuses too much.
  test.each([
    ['ordinary compatible brands', ftyp(40, 'heic', 'mif1', 'MiHE', 'MiPr', 'miaf', 'MiHB', 'heic')],
    ['avif as the minor version', Buffer.from('\x00\x00\x00\x18ftypheicavifmif1heic', 'latin1')],
    ['avif after the box end', ftyp(24, 'heic', 'mif1', 'heic', 'avif')],
    ['avif after a box with no compatible brands', ftyp(16, 'heic', 'avif')],
    ['avif cut by the box end', ftyp(22, 'heic', 'mif1', 'avif')],
    ['avif across two brands', ftyp(24, 'heic', 'mqav', 'ifzz')],
    ['a box cut short inside avif', ftyp(40, 'heic', 'mif1', 'avi')],
  ])('a HEIC header with no AVIF compatible brand answers image/heic: %s', async (_name, data) => {
    fake.addVersion(folder.id, 'a.heic', data);
    const res = await preview('a.heic');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/heic');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(data);
  });

  test('content that is not a photo or a video answers 415', async () => {
    const cases = {
      'x.jpg': Buffer.from('<!doctype html><script>alert(1)</script>'),
      'x2.jpg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
      'empty.jpg': Buffer.alloc(0),
      'short.png': PNG.subarray(0, 7),
      'avif.heic': Buffer.from('\x00\x00\x00\x1cftypavif\x00\x00\x00\x00mif1', 'latin1'),
      'x.mov': Buffer.from('<!doctype html><script>alert(1)</script>'),
      'm4a.mp4': ftyp(20, 'M4A ', 'M4A '),
      'still.mp4': ftyp(24, 'isom', 'mif1', 'avif'),
      'small-box.mov': ftyp(15, 'qt  '),
      'large-box.mov': Buffer.from('\x00\x00\x01\x18ftypqt  ', 'latin1'),
      'other-box.mov': Buffer.from('\x00\x00\x00\x18moovqt  ', 'latin1'),
      'bmp.heic': Buffer.from('BM\x00\x18ftypheic', 'latin1'),
      'short.heic': Buffer.from('\x00\x00\x00\x18ftyphei', 'latin1'),
      'small-box.heic': Buffer.from('\x00\x00\x00\x0fftypheic', 'latin1'),
      'large-box.heic': Buffer.from('\x00\x00\x01\x18ftypheic', 'latin1'),
      'first-size-byte.heic': Buffer.from('\x01\x00\x00\x18ftypheic', 'latin1'),
    };
    for (const [name, data] of Object.entries(cases)) {
      fake.addVersion(folder.id, name, data);
      const res = await preview(name);
      expect([name, res.status]).toEqual([name, 415]);
      expect(await res.json()).toEqual({ error: 'not_a_photo' });
    }
  });

  test.each([
    ['qt  ', 'video/quicktime'],
    ['isom', 'video/mp4'],
    ['iso2', 'video/mp4'],
    ['iso3', 'video/mp4'],
    ['iso4', 'video/mp4'],
    ['iso5', 'video/mp4'],
    ['iso6', 'video/mp4'],
    ['mp41', 'video/mp4'],
    ['mp42', 'video/mp4'],
    ['avc1', 'video/mp4'],
    ['M4V ', 'video/mp4'],
  ])('a "%s" header answers as %s with the same bytes', async (brand, type) => {
    const data = Buffer.concat([ftyp(20, brand, brand), Buffer.from('video data')]);
    fake.addVersion(folder.id, 'a.jpg', data);
    const res = await preview('a.jpg');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(type);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(data);
  });

  test.each(['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1'])(
    'a video header with the still-image brand %s answers 415', async (still) => {
      fake.addVersion(folder.id, 'a.mp4', ftyp(24, 'isom', 'mp42', still));
      expect((await preview('a.mp4')).status).toBe(415);
    },
  );

  const VIDEO = Buffer.concat([ftyp(20, 'qt  ', 'qt  '), Buffer.from('0123456789abcdefghij')]);
  const SIZE = VIDEO.length;

  test.each([
    ['bytes=0-1', 0, 2],
    ['bytes=4-', 4, SIZE],
    ['bytes=20-29', 20, 30],
    ['bytes=30-9999', 30, SIZE],
  ])('the range %s answers 206 with that part', async (range, from, to) => {
    fake.addVersion(folder.id, 'a.mov', VIDEO);
    const res = await preview('a.mov', { headers: { authorization: 'Bearer ' + TOKEN, range } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes ${from}-${to - 1}/${SIZE}`);
    expect(res.headers.get('content-length')).toBe(String(to - from));
    expect(res.headers.get('content-type')).toBe('video/quicktime');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(VIDEO.subarray(from, to));
  });

  test('a range that starts past the end answers 416', async () => {
    fake.addVersion(folder.id, 'a.mov', VIDEO);
    const res = await preview('a.mov',
      { headers: { authorization: 'Bearer ' + TOKEN, range: `bytes=${SIZE}-` } });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe(`bytes */${SIZE}`);
  });

  test('the session cookie works, and no token answers 401', async () => {
    fake.addVersion(folder.id, 'a.jpg', JPEG);
    expect((await preview('a.jpg', { headers: { cookie: 'cb_session=' + TOKEN } })).status).toBe(200);
    expect((await preview('a.jpg', { headers: {} })).status).toBe(401);
  });
});

describe('folder deletion', () => {
  function deleteFolder(id, body) {
    return fetch(url('folders/' + id), {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  test.each([
    ['another case', { confirm_name: 'documents' }],
    ['another name', { confirm_name: 'Photos' }],
    ['no name', {}],
  ])('%s answers 400 and keeps the folder', async (_label, body) => {
    const res = await deleteFolder(folder.id, body);
    expect(res.status).toBe(400);
    expect((await getFolders())(folder.id)).toBeTruthy();
  });

  test('the exact name bins only that folder', async () => {
    const other = fake.addFolder('Photos');
    const res = await deleteFolder(folder.id, { confirm_name: 'Documents' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.trash_id).toBe('number');
    expect(body.kind).toBe('folder');
    const get = await getFolders();
    expect(get(folder.id)).toBeUndefined();
    expect(get(other.id)).toBeTruthy();
    expect((await getFile('a.txt')).status).toBe(410);
  });

  test('an unknown or binned folder answers 404', async () => {
    expect((await deleteFolder(999, { confirm_name: 'Documents' })).status).toBe(404);
    expect((await deleteFolder(folder.id, { confirm_name: 'Documents' })).status).toBe(200);
    expect((await deleteFolder(folder.id, { confirm_name: 'Documents' })).status).toBe(404);
  });
});

describe('releases', () => {
  const EXE = 'CloudBackup-9.9.9-win-setup.exe';
  const DMG = 'CloudBackup-9.9.9-mac.dmg';
  const auth = { authorization: 'Bearer ' + TOKEN };

  function setRelease() {
    fake.setRelease({
      version: '9.9.9',
      files: [
        { platform: 'windows', name: EXE, data: Buffer.from('windows bytes') },
        { platform: 'mac', name: DMG, data: Buffer.from('mac') },
      ],
    });
  }

  async function latest() {
    const res = await fetch(url('releases/latest'), { headers: auth });
    expect(res.status).toBe(200);
    return res.json();
  }

  test('answers a null release until one is set', async () => {
    expect(await latest()).toEqual({ release: null });
  });

  test('describes the set release and serves its files', async () => {
    setRelease();
    expect(await latest()).toEqual({
      release: {
        version: '9.9.9',
        published_at: expect.any(Number),
        files: [
          { platform: 'windows', name: EXE, size: 13 },
          { platform: 'mac', name: DMG, size: 3 },
        ],
      },
    });
    for (const [name, text] of [[EXE, 'windows bytes'], [DMG, 'mac']]) {
      const res = await fetch(url('releases/files/' + name), { headers: auth });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/octet-stream');
      expect(res.headers.get('content-disposition')).toBe('attachment; filename="' + name + '"');
      expect(await res.text()).toBe(text);
    }
  });

  test('an unknown name answers 404, and no token answers 401', async () => {
    setRelease();
    expect((await fetch(url('releases/files/' + EXE), { headers: auth })).status).toBe(200);
    const res = await fetch(url('releases/files/other.exe'), { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
    expect((await fetch(url('releases/files/' + EXE))).status).toBe(401);
    expect((await fetch(url('releases/latest'))).status).toBe(401);
  });
});
