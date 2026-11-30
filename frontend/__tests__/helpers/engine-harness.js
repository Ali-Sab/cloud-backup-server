'use strict';

// Builds a BackupEngine on temp directories, with the real scanner behind spies.

const fs = require('fs');
const path = require('path');
const { makeTmp } = require('./tmp');
const { FakeServer } = require('./fake-server');
const scanner = require('../../src/main/scanner');
const { BackupEngine } = require('../../src/main/engine');

const SERVER_URL = 'https://backup.example';
const servers = [];

function makeHarness({ server, folderId = 7, ...engineDeps } = {}) {
  const base = makeTmp();
  const root = path.join(base, 'root');
  const indexDir = path.join(base, 'index');
  const tmpdir = path.join(base, 'tmp');
  const outside = path.join(base, 'outside');
  for (const dir of [root, indexDir, tmpdir, outside]) fs.mkdirSync(dir);

  const h = {
    base, root, indexDir, tmpdir, outside, folderId,
    server: server || new FakeServer({ folderIds: [folderId] }),
    config: {
      serverUrl: SERVER_URL,
      folders: { [String(folderId)]: { localPath: root } },
      autoBackup: true,
      startAtLogin: false,
    },
    scanFolder: jest.fn((...args) => scanner.scanFolder(...args)),
    hashFile: jest.fn((...args) => scanner.hashFile(...args)),
    emit: jest.fn(),
    sleep: jest.fn(async () => {}),
  };
  servers.push(h.server);
  h.newEngine = (extra = {}) => new BackupEngine({
    transport: h.server.transport,
    getConfig: () => h.config,
    indexDir,
    scanFolder: h.scanFolder,
    hashFile: h.hashFile,
    emit: h.emit,
    sleep: h.sleep,
    tmpdir,
    ...engineDeps,
    ...extra,
  });
  h.engine = h.newEngine();
  h.indexPath = (id = folderId) => path.join(indexDir, id + '.json');
  h.readIndex = (id) => JSON.parse(fs.readFileSync(h.indexPath(id), 'utf8'));
  h.indexKeys = (id) => Object.keys(h.readIndex(id).entries).sort();
  h.hashedPaths = () => h.hashFile.mock.calls
    .map(([abs]) => path.relative(root, abs).split(path.sep).join('/'))
    .sort();
  return h;
}

function assertAllServersSafe() {
  for (const server of servers.splice(0)) server.assertSafe();
}

module.exports = { makeHarness, assertAllServersSafe, SERVER_URL };
