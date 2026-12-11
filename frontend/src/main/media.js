'use strict';

/**
 * Video playback for the renderer. A custom scheme serves local files and temporary copies of
 * cloud-only files. The renderer gets an opaque address and never a file path.
 */

const path = require('path');
const { AppError } = require('./errors');

const SCHEME = 'cbmedia';
const MAX_CLOUD_MEDIA_BYTES = 500 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const MEDIA_TYPES = Object.freeze({ mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime' });

const PREFIX = `${SCHEME}://media/`;
const ADDRESS = new RegExp(`^${PREFIX}([0-9a-f-]{36})$`);

/** Must run before Electron is ready. */
function registerMediaScheme(protocol) {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, stream: true } },
  ]);
}

/**
 * Gives the renderer short-lived addresses for video files. It holds no file open between reads.
 * @returns {{
 *   open(arg: {folderId, path: string, versionId?, source: 'local'|'cloud'}): Promise<{url: string}>,
 *   close(url: string): Promise<void>,
 *   releaseAll(): Promise<void>,
 *   handle(request: Request): Promise<Response>
 * }}
 */
function createMediaStore({ localFiles, engine, dir, fs = require('fs'), randomId = require('crypto').randomUUID }) {
  const tokens = new Map();
  let epoch = 0;
  // Removes copies that a crash left behind.
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    // Ignored: each open uses a new folder.
  }

  function remove(sub) {
    return fs.promises.rm(sub, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }

  async function download(folderId, relPath, versionId, type) {
    const started = epoch;
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const sub = await fs.promises.mkdtemp(path.join(dir, 'm-'));
    const file = path.join(sub, 'clip');
    const r = await engine.saveServerPreview({
      folderId, path: relPath, versionId, maxBytes: MAX_CLOUD_MEDIA_BYTES, dest: file,
    });
    if (r.error) {
      await remove(sub);
      throw new AppError(r.error, r.size === undefined ? {} : { size: r.size });
    }
    // A sign-out or a closed window during the download: the copy must not stay.
    if (epoch !== started) {
      await remove(sub);
      throw new AppError('cancelled');
    }
    return { type, file, sub };
  }

  async function open({ folderId, path: relPath, versionId, source }) {
    const hasVersion = versionId !== null && versionId !== undefined;
    if ((source !== 'local' && source !== 'cloud') || typeof relPath !== 'string'
      || (source === 'local' && hasVersion)) {
      throw new AppError('invalid_argument');
    }
    const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
    if (!relPath.includes('.') || !Object.prototype.hasOwnProperty.call(MEDIA_TYPES, ext)) {
      throw new AppError('blocked_type');
    }
    const type = MEDIA_TYPES[ext];

    let entry;
    if (source === 'local') {
      const h = await localFiles.openHandle(folderId, relPath);
      await h.fh.close();
      entry = { type, folderId, relPath };
    } else {
      entry = await download(folderId, relPath, versionId, type);
    }
    const token = randomId();
    tokens.set(token, entry);
    return { url: PREFIX + token };
  }

  async function closeToken(token) {
    const entry = tokens.get(token);
    if (!entry) return;
    tokens.delete(token);
    if (entry.sub) await remove(entry.sub);
  }

  async function close(url) {
    const m = typeof url === 'string' ? ADDRESS.exec(url) : null;
    if (m) await closeToken(m[1]);
  }

  async function releaseAll() {
    epoch += 1;
    await Promise.all(Array.from(tokens.keys(), closeToken));
  }

  /** Opens the file of an entry. A local path is checked again on each call. */
  async function openEntry(entry) {
    if (!entry.file) return localFiles.openHandle(entry.folderId, entry.relPath);
    const fh = await fs.promises.open(entry.file, 'r');
    try {
      return { fh, size: (await fh.stat()).size };
    } catch (err) {
      await fh.close();
      throw err;
    }
  }

  function body(token, entry, start, end) {
    let pos = start;
    return new ReadableStream({
      async pull(controller) {
        if (tokens.get(token) !== entry) throw new Error('closed');
        const { fh } = await openEntry(entry);
        const buf = new Uint8Array(Math.min(CHUNK_BYTES, end - pos + 1));
        let bytesRead;
        try {
          ({ bytesRead } = await fh.read(buf, 0, buf.length, pos));
        } finally {
          await fh.close();
        }
        if (bytesRead === 0) throw new Error('short read');
        controller.enqueue(buf.subarray(0, bytesRead));
        pos += bytesRead;
        if (pos > end) controller.close();
      },
    });
  }

  // No response holds a path or an error text.
  async function handle(request) {
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    const url = new URL(request.url);
    const token = url.pathname.slice(1);
    const entry = url.host === 'media' ? tokens.get(token) : undefined;
    if (!entry) return new Response(null, { status: 404 });

    let size;
    try {
      const h = await openEntry(entry);
      size = h.size;
      await h.fh.close();
    } catch (err) {
      return new Response(null, { status: 404 });
    }

    const m = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range') || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] !== '' ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (m && start > end) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    }
    const headers = {
      'content-type': entry.type,
      'content-length': String(end - start + 1),
      'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    };
    if (m) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    return new Response(size === 0 ? null : body(token, entry, start, end), { status: m ? 206 : 200, headers });
  }

  return { open, close, releaseAll, handle };
}

module.exports = { SCHEME, MAX_CLOUD_MEDIA_BYTES, MEDIA_TYPES, registerMediaScheme, createMediaStore };
