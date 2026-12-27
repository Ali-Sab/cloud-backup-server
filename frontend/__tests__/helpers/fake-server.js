'use strict';

// A stateful fake of the transport. It answers as docs/api.md says and records every call.

const fs = require('fs');
const { sha256 } = require('./tmp');
const { TransportError } = require('../../src/main/errors');

const reply = (status, body = null, retryAfterMs = null) => ({ status, body, retryAfterMs });
const inBinFolder = () => reply(410, { error: 'folder_in_bin' });
const notFound = () => reply(404, { error: 'not found' });
const unauthorized = () => reply(401, { error: 'authentication required' });
const authDown = () => reply(503, { error: 'auth_check_unavailable' });
const busy = (retryAfterMs = null) => reply(503, { error: 'server is busy' }, retryAfterMs);
const bodyTimeout = () => reply(408, { error: 'request body timeout' });

const ENTRY_REQUIRED = ['path', 'sha256', 'size', 'mtime_ms'];
const ENTRY_ALLOWED = [...ENTRY_REQUIRED, 'restored_from_version_id', 'base_sha256'];

class FakeServer {
  constructor({ folderIds = [7], scanId = 500, versionId = 100, conflictCheck = true } = {}) {
    this.folderIds = folderIds;
    this.conflictCheck = conflictCheck;
    this.nextScanId = scanId;
    this.nextVersionId = versionId;
    this.calls = [];
    this.hooks = {};
    this.files = new Map(); // path -> versions, oldest first
    this.dirs = []; // { path, missing_since }, in path order when read
    this.content = new Map(); // version id -> Buffer
    this.statusFor = new Map(); // path -> { status?, in_bin? }
    this.defaultStatus = null;
    this.folderStats = {};
    this.pageSize = 1000;
    this.missing = 0;
    this.exclusions = new Map(); // folder id -> pattern list
    this.transport = {
      json: (method, url, body) => this._handle({ method, url, body: clone(body) }),
      upload: (url, absPath, headers) => this._handle({ method: 'PUT', url, absPath, headers: { ...headers } }),
      download: (url, destPath, options = {}) => this._handle({ method: 'GET', url, destPath, options, isDownload: true }),
    };
  }

  /** fn(call, next) returns the response. next() gives the default response. */
  on(route, fn) {
    this.hooks[route] = fn;
    return this;
  }

  of(route) {
    return this.calls.filter((c) => c.route === route);
  }

  routes() {
    return this.calls.map((c) => c.route);
  }

  sentEntries() {
    return this.of('entries').flatMap((c) => c.body.entries);
  }

  addVersion(filePath, content, extra = {}) {
    const data = Buffer.from(content);
    const versions = this.files.get(filePath) || [];
    const version = {
      id: this.nextVersionId++,
      version: versions.length + 1,
      sha256: sha256(data),
      size: data.length,
      mtime_ms: 1600000000000,
      created_at: 1600000000000,
      restored_from_version_id: null,
      device_name: 'pc',
      ...extra,
    };
    versions.push(version);
    this.files.set(filePath, versions);
    this.content.set(version.id, data);
    return version;
  }

  current(filePath) {
    const versions = this.files.get(filePath);
    return versions ? versions[versions.length - 1] : undefined;
  }

  addDir(dirPath) {
    this.dirs.push({ path: dirPath, missing_since: null });
    return dirPath;
  }

  /** The exclusion patterns the folder answers with. */
  setExclusions(folderId, patterns) {
    this.exclusions.set(Number(folderId), patterns);
    return this;
  }

  fileObject(filePath) {
    return { path: filePath, missing_since: null, current: { ...this.current(filePath) } };
  }

  async _handle(call) {
    const url = new URL(call.url, 'http://fake.invalid');
    call.query = url.searchParams;
    const { route, folderId, scanId } = classify(call, url);
    Object.assign(call, { route, folderId, scanId });
    this.calls.push(call);
    call.n = this.of(route).length;
    if (call.route === 'upload') {
      try { call.bytes = fs.readFileSync(call.absPath); } catch { call.bytes = null; }
    }
    await null;
    const next = () => this._default(call);
    const hook = this.hooks[route];
    const result = await (hook ? hook(call, next) : next());
    if (call.isDownload) return { sha256: null, bytes: 0, ...result };
    return result;
  }

  _default(call) {
    const filePath = call.query.get('path');
    switch (call.route) {
      case 'folders':
        return reply(200, {
          folders: this.folderIds.map((id) => ({
            id, name: 'folder-' + id, created_at: 1, total_bytes: 0, last_backup_at: null,
            file_count: this.files.size, missing_count: 0,
            ...(this.conflictCheck ? { conflict_check: true } : {}),
            ...this.folderStats,
          })),
        });
      case 'probe':
        return reply(200, { files: [], next_after: '' });
      case 'exclusions':
        return reply(200, { patterns: this.exclusions.get(Number(call.folderId)) || [] });
      case 'scans':
        return reply(201, { scan_id: this.nextScanId++ });
      case 'entries':
        return reply(200, { results: call.body.entries.map((e) => this._decide(e)) });
      case 'finish':
        return reply(200, { missing: this.missing });
      case 'upload': {
        const data = call.bytes === null ? fs.readFileSync(call.absPath) : call.bytes;
        const sha = sha256(data);
        let base = null;
        const rawBase = header(call.headers, 'X-Base-Sha256');
        if (rawBase !== undefined && rawBase !== '') {
          if (rawBase === 'absent') base = '';
          else {
            const b = rawBase.toLowerCase();
            if (!/^[0-9a-f]{64}$/.test(b)) return reply(400, { error: 'invalid X-Base-Sha256' });
            base = b;
          }
        }
        const cur = this.current(filePath);
        if (base !== null && cur && cur.sha256 !== sha && (base === '' || cur.sha256 !== base)) {
          return reply(409, { error: 'version_conflict' });
        }
        const created = !cur || cur.sha256 !== sha;
        const v = created ? this.addVersion(filePath, data) : cur;
        return reply(200, { version_id: v.id, version: v.version, created, in_bin: false });
      }
      case 'details':
        if (!this.files.has(filePath)) return notFound();
        return reply(200, {
          file: this.fileObject(filePath),
          versions: this.files.get(filePath).map((v) => ({ ...v })).reverse(),
        });
      case 'files': {
        const after = Buffer.from(call.query.get('after') || '');
        const all = [...this.files.keys()]
          .filter((p) => Buffer.compare(Buffer.from(p), after) > 0)
          .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        const page = all.slice(0, this.pageSize);
        return reply(200, {
          files: page.map((p) => this.fileObject(p)),
          next_after: page.length === this.pageSize ? page[page.length - 1] : '',
        });
      }
      case 'dirs': {
        const after = Buffer.from(call.query.get('after') || '');
        const all = this._dirObjects()
          .filter((d) => Buffer.compare(Buffer.from(d.path), after) > 0)
          .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
        const page = all.slice(0, this.pageSize);
        return reply(200, {
          dirs: page,
          // The real route pages only by the page length, like /files.
          next_after: page.length === this.pageSize ? page[page.length - 1].path : '',
        });
      }
      case 'content': {
        const data = this.content.get(Number(call.query.get('version_id')));
        if (!data) return notFound();
        fs.writeFileSync(call.destPath, data, { flag: 'wx' });
        return { status: 200, body: null, retryAfterMs: null, sha256: sha256(data), bytes: data.length };
      }
      default:
        throw new Error('unexpected request: ' + call.method + ' ' + call.url);
    }
  }

  _decide(entry) {
    const forced = this.statusFor.get(entry.path) || {};
    if (entry.kind === 'dir') {
      const seen = this._dirObjects().some((d) => d.path === entry.path);
      if (!seen) this.addDir(entry.path);
      return {
        path: entry.path,
        status: forced.status || (seen ? 'unchanged' : 'created'),
        in_bin: false,
      };
    }
    const cur = this.current(entry.path);
    let status = forced.status || this.defaultStatus;
    if (!status) {
      if (cur && cur.sha256 === entry.sha256) status = 'unchanged';
      else if (Object.prototype.hasOwnProperty.call(entry, 'base_sha256') && cur
        && (entry.base_sha256 === '' || cur.sha256 !== String(entry.base_sha256).toLowerCase())) {
        status = 'conflict';
      } else status = 'upload';
    }
    const result = { path: entry.path, status, in_bin: forced.in_bin || false };
    if (status === 'conflict' && cur) result.current = { ...cur };
    return result;
  }

  /** The dirs list, as server objects. */
  _dirObjects() {
    return this.dirs.map((d) => ({ ...d }));
  }

  /** The rules that hold for every engine run. */
  assertSafe() {
    for (const call of this.calls) {
      expect(['GET', 'POST', 'PUT']).toContain(call.method);
      expect(call.url).not.toMatch(/\/api\/(bin|account)/);
      expect(call.route).not.toBe('unknown');
      if (call.route === 'scans') expect(call.body).toBeUndefined();
      if (call.route === 'finish') {
        // A server whose folder list has no last_checked_at refuses `clean`.
        const keys = 'last_checked_at' in this.folderStats ? ['clean', 'complete'] : ['complete'];
        expect(Object.keys(call.body).sort()).toEqual(keys);
        for (const key of keys) expect(typeof call.body[key]).toBe('boolean');
      }
      if (call.route === 'entries') {
        expect(Object.keys(call.body)).toEqual(['entries']);
        expect(call.body.entries.length).toBeGreaterThan(0);
        for (const entry of call.body.entries) {
          if (entry.kind === 'dir') {
            // A dir entry carries only path and kind.
            expect(Object.keys(entry).sort()).toEqual(['kind', 'path']);
          } else {
            expect(Object.keys(entry)).toEqual(expect.arrayContaining(ENTRY_REQUIRED));
            expect(Object.keys(entry).filter((k) => !ENTRY_ALLOWED.includes(k))).toEqual([]);
            if ('base_sha256' in entry) expect(entry.base_sha256).toMatch(/^(?:[0-9a-fA-F]{64})?$/);
          }
        }
      }
    }
  }
}

function clone(body) {
  return body === undefined ? undefined : JSON.parse(JSON.stringify(body));
}

function classify(call, url) {
  const { pathname } = url;
  const m = call.method;
  if (m === 'GET' && pathname === '/backup/api/folders') return { route: 'folders' };
  const match = /^\/backup\/api\/folders\/(\d+)\/(.+)$/.exec(pathname);
  if (!match) return { route: 'unknown' };
  const folderId = match[1];
  const rest = match[2];
  const scan = /^scans\/(\d+)\/(entries|finish)$/.exec(rest);
  let route = 'unknown';
  if (rest === 'exclusions' && m === 'GET') route = 'exclusions';
  else if (rest === 'scans' && m === 'POST') route = 'scans';
  else if (scan && m === 'POST') return { route: scan[2], folderId, scanId: scan[1] };
  else if (rest === 'file/content' && m === 'PUT' && !call.isDownload) route = 'upload';
  else if (rest === 'file/content' && m === 'GET' && call.isDownload) route = 'content';
  else if (rest === 'file' && m === 'GET') route = 'details';
  else if (rest === 'dirs' && m === 'GET') route = 'dirs';
  else if (rest === 'files' && m === 'GET') route = url.searchParams.get('limit') === '1' ? 'probe' : 'files';
  return { route, folderId };
}

/** Reads a header without regard to its letter case. */
function header(headers, name) {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : String(headers[key]);
}

/**
 * A content hook that acts as the real transport does with a signal: it writes part of the body,
 * waits for the abort, removes the part and rejects with `cancelled`. `call.started` is set when
 * the part is on disk. Without a signal it fails at once, so a missing signal is a clear error.
 */
async function stallUntilAbort(call, part = 'part of the body') {
  const { signal } = call.options || {};
  if (!signal) throw new Error('transport.download got no signal');
  fs.writeFileSync(call.destPath, part, { flag: 'wx' });
  call.started = true;
  await new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  });
  fs.rmSync(call.destPath, { force: true });
  throw new TransportError('cancelled');
}

module.exports = {
  stallUntilAbort,
  FakeServer, header, reply, inBinFolder, notFound, unauthorized, authDown, busy, bodyTimeout,
};
