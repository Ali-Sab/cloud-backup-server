/** @jest-environment node */

'use strict';

// SmokeClient's filesPath containment, without a harness: the local file
// helpers must stay under <root>/files and refuse `..` or an absolute path.

const fs = require('fs');
const path = require('path');
const { SmokeClient } = require('../scripts/dev/smoke/client');
const { makeTmp, cleanupTmp } = require('./helpers/tmp');

const FILES = 'files';

let root;
let client;

beforeEach(() => {
  root = makeTmp();
  client = new SmokeClient({ root, cdp: {}, apiBaseUrl: 'http://127.0.0.1:1' });
});

afterEach(() => {
  cleanupTmp();
});

describe('filesPath containment', () => {
  const escapes = ['../escape', 'notes/../../escape', path.resolve('/escape-target')];

  test.each(escapes)('readLocal rejects %s', (relPath) => {
    expect(() => client.readLocal(relPath)).toThrow();
  });

  test.each(escapes)('writeLocal rejects %s', (relPath) => {
    expect(() => client.writeLocal(relPath, 'nope')).toThrow();
  });

  test.each(escapes)('localExists rejects %s', (relPath) => {
    expect(() => client.localExists(relPath)).toThrow();
  });

  test('an absolute path is refused as absolute', () => {
    expect(() => client.readLocal(path.join(root, FILES))).toThrow(/absolute/);
  });

  test('a relative path is accepted and lands under <root>/files', () => {
    client.writeLocal('notes/todo.md', 'one\ntwo\n');

    const expected = path.join(root, FILES, 'notes', 'todo.md');
    expect(client.localExists('notes/todo.md')).toBe(true);
    expect(fs.readFileSync(expected, 'utf8')).toBe('one\ntwo\n');
    expect(client.readLocal('notes/todo.md').toString()).toBe('one\ntwo\n');
  });
});

describe('second folder local helpers', () => {
  const escapes = ['../escape', 'notes/../../escape', path.resolve('/escape-target')];

  test.each(escapes)('readSecondLocal rejects %s', (relPath) => {
    expect(() => client.readSecondLocal(relPath)).toThrow();
  });

  test.each(escapes)('writeSecondLocal rejects %s', (relPath) => {
    expect(() => client.writeSecondLocal(relPath, 'nope')).toThrow();
  });

  test('a write lands under <root>/files2, not <root>/files', () => {
    client.writeSecondLocal('notes/todo.md', 'second\n');

    expect(fs.readFileSync(path.join(root, 'files2', 'notes', 'todo.md'), 'utf8')).toBe('second\n');
    expect(client.localExists('notes/todo.md')).toBe(false);
    expect(client.readSecondLocal('notes/todo.md').toString()).toBe('second\n');
    expect(client.readLocal('notes/todo.md')).toBeNull();
  });
});

describe('cardJs', () => {
  test('targets one card by its data-folder-id', () => {
    const js = client.cardJs(8);
    expect(js).toContain('document.querySelectorAll(\'.folder-card\')');
    expect(js).toContain('card.dataset.folderId === "8"');
  });
});

describe('folderIdByName', () => {
  function foldersClient(folders) {
    const c = new SmokeClient({ root, cdp: {}, apiBaseUrl: 'http://127.0.0.1:1' });
    c.api = jest.fn(async () => ({ status: 200, body: { folders } }));
    return c;
  }

  test('returns the id of the one matching folder and caches it', async () => {
    const c = foldersClient([
      { id: 7, name: 'Documents' }, { id: 8, name: 'Projects' },
    ]);
    await expect(c.folderIdByName('Documents')).resolves.toBe(7);
    await expect(c.secondFolderId()).resolves.toBe(8);
    expect(c.api).toHaveBeenCalledTimes(1);
  });

  test('fails when the name is missing', async () => {
    const c = foldersClient([{ id: 7, name: 'Documents' }]);
    await expect(c.folderIdByName('Nope')).rejects.toThrow(/no folder named "Nope"/);
  });

  test('fails when the name is not unique', async () => {
    const c = foldersClient([{ id: 7, name: 'Documents' }, { id: 8, name: 'Documents' }]);
    await expect(c.folderIdByName('Documents')).rejects.toThrow(/one folder named "Documents", found 2/);
  });
});

describe('stall markers', () => {
  const marker = (suffix) => path.join(root, 'scenario.json' + suffix);

  test('scenarioClosed reads the counter, and is 0 with no file or a bad one', () => {
    expect(client.scenarioClosed()).toBe(0);
    fs.writeFileSync(marker('.closed'), '3');
    expect(client.scenarioClosed()).toBe(3);
    fs.writeFileSync(marker('.closed'), 'junk');
    expect(client.scenarioClosed()).toBe(0);
  });

  test('releaseScenario creates the release marker', () => {
    expect(fs.existsSync(marker('.release'))).toBe(false);
    client.releaseScenario();
    expect(fs.existsSync(marker('.release'))).toBe(true);
  });

  test.each(['.hit', '.closed', '.release'])('writeScenario starts without the old %s marker', (suffix) => {
    fs.writeFileSync(marker(suffix), '1');
    client.writeScenario([]);
    expect(fs.existsSync(marker(suffix))).toBe(false);
    expect(fs.existsSync(marker(''))).toBe(true);
  });

  test('clearScenario removes the rules and every marker', () => {
    client.writeScenario([]);
    for (const suffix of ['.hit', '.closed', '.release']) fs.writeFileSync(marker(suffix), '1');
    client.clearScenario();
    for (const suffix of ['', '.hit', '.closed', '.release']) expect(fs.existsSync(marker(suffix))).toBe(false);
    expect(client.scenarioClosed()).toBe(0);
  });
});
