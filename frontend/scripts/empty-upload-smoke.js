'use strict';

// Manual gate for the empty-file upload fix.
// A real Electron `net` request must send a completed empty chunked body for a
// 0-byte file. Run through .pipeline/backup-status/smoke-empty-upload.sh, which
// uses xvfb-run when it is installed.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, net } = require('electron');
const { createTransport } = require('../src/main/transport');

const TIMEOUT_MS = 15000;

function fail(message) {
  console.error('FAIL: ' + message);
  app.exit(1);
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-empty-smoke-'));
  const file = path.join(dir, 'empty.bin');
  fs.writeFileSync(file, Buffer.alloc(0));

  const seen = { chunks: 0, bytes: 0, ended: false, transferEncoding: null };
  const server = http.createServer((req, res) => {
    seen.transferEncoding = req.headers['transfer-encoding'] || null;
    req.on('data', (chunk) => {
      seen.chunks += 1;
      seen.bytes += chunk.length;
    });
    req.on('end', () => {
      seen.ended = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version_id: 1, created: true, in_bin: false }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  const transport = createTransport({
    getServerUrl: () => base,
    getToken: () => 'smoke-token',
    onUnauthorized: () => {},
    net,
  });

  const timer = setTimeout(() => {
    fail('the upload did not settle in ' + TIMEOUT_MS + ' ms');
  }, TIMEOUT_MS);

  let result;
  try {
    result = await transport.upload('/backup/api/folders/1/file/content?path=empty.bin', file, {
      'X-File-Size': '0',
      'X-Checksum-SHA256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
  } catch (err) {
    clearTimeout(timer);
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fail('the upload rejected: ' + (err && err.code ? err.code : err));
    return;
  }
  clearTimeout(timer);
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });

  if (result.status !== 200) fail('status was ' + result.status + ', not 200');
  if (!seen.ended) fail('the server saw no completed body');
  if (seen.chunks !== 0 || seen.bytes !== 0) {
    fail('the server saw ' + seen.bytes + ' body bytes in ' + seen.chunks + ' chunks');
  }
  if (seen.transferEncoding !== 'chunked') {
    fail('transfer-encoding was ' + String(seen.transferEncoding));
  }

  console.log('PASS: a 0-byte upload sent a completed empty chunked body and got 200');
  app.exit(0);
}

app.whenReady().then(run).catch((err) => {
  fail(err && err.stack ? err.stack : String(err));
});
