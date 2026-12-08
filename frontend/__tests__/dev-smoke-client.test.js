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
