'use strict';

// A small in-memory cloud-backup server for the desktop harness.
//
// It follows docs/api.md for the routes the desktop app uses. The real server
// keeps data in SQLite and blobs; this one keeps it in Maps and Buffers, so a
// harness run starts clean every time.
//
// This is a development tool. If a route changes on the real server, change it
// here too, or the harness will show behaviour the app cannot meet.
//
// Known simplification: the real server requires Origin to match the public
// origin for non-GET cookie requests. This fake reads the cookie but does not
// enforce that rule, so the Bearer path is the one the tests pin.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DEVICE_NAME, OLD_LAPTOP_TOKEN } = require('./consts');

const SESSION_ID = 1;
const API = '/backup/api/';
// The limits of docs/api.md, Source exclusions.
const MAX_EXCLUSIONS = 200;
const MAX_PATTERN_BYTES = 1024;
// The shipping web page files, served so that a flow can drive the web page.
const WEB_DIR = path.resolve(__dirname, '..', '..', '..', 'backend', 'internal', 'web');
const WEB_FILES = {
  '/backup/': ['index.html', 'text/html; charset=utf-8'],
  '/backup/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/backup/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/backup/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/backup/fonts/inter-latin-wght-normal.woff2': ['fonts/inter-latin-wght-normal.woff2', 'font/woff2'],
  '/backup/fonts/jetbrains-mono-latin-wght-normal.woff2': ['fonts/jetbrains-mono-latin-wght-normal.woff2', 'font/woff2'],
};

const sha256 = require('./sha256');
const { compileExclusions } = require('../../src/main/exclusions');

/** Byte order, as the server orders paths. */
function comparePath(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** The server's pattern checks, with the same fixed messages as exclude.ValidatePattern. */
function validatePattern(raw) {
  let p = raw.replace(/\\/g, '/');
  if (p === '') return 'pattern is required';
  if (Buffer.byteLength(p, 'utf8') > MAX_PATTERN_BYTES) return 'pattern is too long';
  for (const ch of p) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return 'pattern contains a forbidden character';
  }
  if (p.startsWith('!')) p = p.slice(1);
  if (p === '') return 'pattern is required';
  if (p.endsWith('/')) p = p.slice(0, -1);
  if (p === '') return 'pattern is required';
  if (p.split('/').some((seg) => seg === '')) return 'pattern has an empty segment';
  return '';
}

// ---- Failure injection -----------------------------------------------------

// The scenario file names real routes, not HTTP details, so a rule reads the
// same as a flow's comment. A request that is not one of these routes cannot
// match a rule.
function scenarioInfo(req, url) {
  const p = url.pathname.slice(API.length);
  const q = url.searchParams;
  const content = /^folders\/(\d+)\/file\/content$/.exec(p);
  if (content && req.method === 'PUT') {
    return { route: 'put-file-content', path: q.get('path') || '', version_id: null };
  }
  if (content && req.method === 'GET') {
    return { route: 'get-file-content', path: q.get('path') || '', version_id: q.get('version_id') };
  }
  const file = /^folders\/(\d+)\/file$/.exec(p);
  if (file && req.method === 'GET') {
    return { route: 'get-file', path: q.get('path') || '', version_id: null };
  }
  if (p === 'account/data' && req.method === 'DELETE') {
    return { route: 'delete-account-data', path: '', version_id: null };
  }
  if (p === 'folders' && req.method === 'GET') {
    return { route: 'get-folders', path: '', version_id: null };
  }
  if (/^folders\/(\d+)\/exclusions$/.test(p) && req.method === 'GET') {
    return { route: 'get-exclusions', path: '', version_id: null };
  }
  // The paginated file list of one folder: what the card scan reads.
  if (/^folders\/(\d+)\/files$/.test(p) && req.method === 'GET') {
    return { route: 'list-files', path: '', version_id: null };
  }
  const version = /^folders\/(\d+)\/versions\/(\d+)$/.exec(p);
  if (version && req.method === 'DELETE') {
    return { route: 'delete-version', path: '', version_id: version[2] };
  }
  return null;
}

function ruleMatches(match, info) {
  if (!match || typeof match !== 'object') return false;
  if (match.route !== undefined && match.route !== info.route) return false;
  if (match.path !== undefined && match.path !== info.path) return false;
  if (match.version_id !== undefined
    && String(match.version_id) !== String(info.version_id)) return false;
  return true;
}

// Reads the rules afresh on every request. A missing or unparseable file means
// "serve normally": a broken scenario must never turn into a 500.
function readScenarioRules(scenarioFile) {
  if (!scenarioFile) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
  } catch {
    return [];
  }
  return parsed && Array.isArray(parsed.rules) ? parsed.rules : [];
}

// Returns the action of the first matching rule that still has uses left, and
// counts the use. `consumed` is per process, so a fresh harness starts clean.
// The key is the rule's content plus how many identical rules precede it: a
// changed rule restarts its count, an identical one keeps it even if it moves.
function applyScenario(rules, info, consumed) {
  const seen = new Map();
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule || !ruleMatches(rule.match, info)) continue;
    const json = JSON.stringify(rule);
    const ordinal = seen.get(json) || 0;
    seen.set(json, ordinal + 1);
    const limit = Number.isInteger(rule.count) ? rule.count : 1;
    const key = json + '#' + ordinal;
    const used = consumed.get(key) || 0;
    if (used >= limit) continue;
    consumed.set(key, used + 1);
    return rule.action && typeof rule.action === 'object' ? rule.action : null;
  }
  return null;
}

function page(items, after, limit) {
  const rest = items.filter((item) => comparePath(item, after) > 0);
  const slice = rest.slice(0, limit);
  return {
    slice,
    next: slice.length === limit ? slice[slice.length - 1] : '',
  };
}

// A download that sends its first bytes and then waits. The wait ends when the
// client closes the connection (counted in <scenario>.closed: the proof that a
// Cancel reached the network), when a flow creates <scenario>.release, or after
// `ms` (30 s at most). Only then does it send the rest. <scenario>.hit marks the
// start of the stall.
function stallHead(action) {
  return Number.isInteger(action.bytes) ? Math.max(action.bytes, 1) : 65536;
}

function stallDownload(req, res, data, action, scenarioFile) {
  const mark = (suffix, text) => {
    if (!scenarioFile) return;
    try {
      fs.writeFileSync(scenarioFile + suffix, text);
    } catch (err) {
      // A missing marker only costs the flow its wait.
    }
  };
  const head = stallHead(action);
  const ms = Number.isInteger(action.ms) ? Math.min(Math.max(action.ms, 0), 30000) : 30000;
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'no-store',
  });
  res.write(data.subarray(0, head));
  mark('.hit', String(Date.now()));
  return new Promise((resolve) => {
    const started = Date.now();
    let poll = null;
    const stop = () => {
      clearInterval(poll);
      resolve();
    };
    // A close before the end of the body is a client that gave up.
    res.on('close', () => {
      if (res.writableFinished) return;
      let n = 0;
      if (scenarioFile) {
        try {
          n = Number(fs.readFileSync(scenarioFile + '.closed', 'utf8')) || 0;
        } catch (err) {
          n = 0;
        }
      }
      mark('.closed', String(n + 1));
      stop();
    });
    poll = setInterval(() => {
      const released = scenarioFile && fs.existsSync(scenarioFile + '.release');
      if (!released && Date.now() - started < ms) return;
      clearInterval(poll);
      if (!res.destroyed) res.end(data.subarray(head));
      resolve();
    }, 25);
  });
}

function createFakeServer({ accountId, subject, token, deviceName = DEVICE_NAME, scenarioFile = null }) {
  const now = Date.now();
  const folders = new Map();
  // Each folder owns its own tree, so the same relative path can exist in two
  // folders with different bytes and different missing state.
  const trees = new Map(); // folder id -> { files: Map, dirs: Map, missing: Map }
  const content = new Map(); // version id -> Buffer
  const history = [];
  const scans = new Map(); // scan id -> { folderId, seen:Set, sawDirs, complete, clean, finished_at }
  let nextVersionId = 1;
  let nextScanId = 1;
  let nextTrashId = 1;
  let nextFolderId = 7;
  let nextDeviceId = SESSION_ID + 2;
  const scenarioConsumed = new Map(); // rule index -> times fired
  let phone = null;
  let release = null; // {version, published_at, files:[{platform, name, data}]}
  const imported = new Map(); // folder id -> Set of paths

  // Sessions and devices are one thing here: a token names one device. The real
  // server keeps a session row per device and deletes it on logout, which is the
  // same effect: the device leaves the list and a new sign-in gets a new id.
  const devices = [
    {
      id: SESSION_ID, device_name: deviceName, account: accountId,
      created_at: now, last_used_at: now,
    },
    {
      id: SESSION_ID + 1, device_name: 'old-laptop', account: accountId,
      created_at: now - 86_400_000, last_used_at: now - 86_400_000,
    },
  ];
  const tokens = new Map([
    [token, SESSION_ID],
    [OLD_LAPTOP_TOKEN, SESSION_ID + 1],
  ]);

  /** A new live device session; the token is random, never derivable. */
  function addSession(account) {
    const id = nextDeviceId++;
    const value = crypto.randomBytes(16).toString('hex');
    devices.push({
      id, device_name: deviceName, account,
      created_at: Date.now(), last_used_at: Date.now(),
    });
    tokens.set(value, id);
    return value;
  }

  function treeOf(folderId) {
    let tree = trees.get(folderId);
    if (!tree) {
      tree = { files: new Map(), dirs: new Map(), missing: new Map() };
      trees.set(folderId, tree);
    }
    return tree;
  }

  /** The first folder, for a dev factory call that gives no folder id. */
  function firstFolderId() {
    const [id] = folders.keys();
    return id;
  }

  function addFolder(name) {
    const id = nextFolderId++;
    folders.set(id, { id, name, created_at: now, exclusions: [] });
    treeOf(id);
    return folders.get(id);
  }

  function addVersion(folderId, filePath, data, extra = {}) {
    const tree = treeOf(folderId);
    const versions = tree.files.get(filePath) || [];
    const version = {
      id: nextVersionId++,
      version: versions.length + 1,
      sha256: sha256(data),
      size: data.length,
      mtime_ms: now,
      created_at: Date.now(),
      restored_from_version_id: null,
      device_name: deviceName,
      ...extra,
    };
    versions.push(version);
    tree.files.set(filePath, versions);
    content.set(version.id, Buffer.from(data));
    history.unshift({
      version_id: version.id,
      folder_id: folderId,
      folder_name: folders.get(folderId).name,
      path: filePath,
      version: version.version,
      size: version.size,
      created_at: version.created_at,
      device_name: version.device_name,
      restored_from_version_id: version.restored_from_version_id,
    });
    return version;
  }

  function current(folderId, filePath) {
    const versions = treeOf(folderId).files.get(filePath);
    return versions ? versions[versions.length - 1] : undefined;
  }

  function fileObject(folderId, filePath) {
    const cur = current(folderId, filePath);
    return cur ? { path: filePath, missing_since: missingOf(folderId, filePath), current: { ...cur } } : null;
  }

  function folderJSON(folder) {
    const tree = treeOf(folder.id);
    const list = [...tree.files.keys()];
    let lastBackupAt = null;
    for (const filePath of list) {
      for (const version of tree.files.get(filePath)) {
        if (lastBackupAt === null || version.created_at > lastBackupAt) {
          lastBackupAt = version.created_at;
        }
      }
    }
    // As on the server: only a complete scan with no file errors counts as a check, and
    // the newest file date comes from the current versions.
    // Only the newest finished scan counts. Map order is id order, which breaks a tie.
    const newest = [...scans.values()]
      .filter((s) => s.folderId === folder.id && s.finished_at !== null)
      .reduce((best, s) => (!best || s.finished_at >= best.finished_at ? s : best), null);
    const missingFiles = list.filter((p) => missingOf(folder.id, p) !== null).length;
    const dates = list.map((p) => current(folder.id, p).mtime_ms).filter(Boolean);
    return {
      id: folder.id,
      name: folder.name,
      created_at: folder.created_at,
      file_count: list.length,
      total_bytes: list.reduce((sum, p) => sum + current(folder.id, p).size, 0),
      missing_count: missingFiles + [...tree.dirs.values()].filter((since) => since !== null).length,
      missing_file_count: missingFiles,
      last_backup_at: lastBackupAt,
      last_checked_at: newest && newest.complete && newest.clean ? newest.finished_at : null,
      newest_file_at: dates.length ? Math.max(...dates) : null,
      conflict_check: true,
    };
  }

  function missingOf(folderId, filePath) {
    return treeOf(folderId).missing.get(filePath) ?? null;
  }

  /**
   * True when the folder's rules exclude `filePath` on a content route. As
   * docs/api.md says, an absent or unknown case header means insensitive.
   */
  function excludedOnContent(folder, filePath, req) {
    const patterns = folder.exclusions || [];
    if (patterns.length === 0 || !filePath) return false;
    const platform = req.headers['x-exclusion-case'] === 'sensitive' ? 'linux' : 'win32';
    return compileExclusions(patterns, { platform }).match(filePath, false);
  }

  function treeAt(folderId, dir) {
    const tree = treeOf(folderId);
    const prefix = dir === '' ? '' : dir + '/';
    const entries = new Map();
    for (const filePath of tree.files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      const slash = rest.indexOf('/');
      const name = slash === -1 ? rest : rest.slice(0, slash);
      if (!entries.has(name)) entries.set(name, slash === -1 ? 'file' : 'dir');
      else if (slash !== -1) entries.set(name, 'dir');
    }
    for (const dirPath of tree.dirs.keys()) {
      if (!dirPath.startsWith(prefix)) continue;
      const rest = dirPath.slice(prefix.length);
      if (rest === '') continue;
      const name = rest.includes('/') ? rest.slice(0, rest.indexOf('/')) : rest;
      entries.set(name, 'dir');
    }
    const out = [];
    for (const [name, type] of [...entries.entries()].sort((a, b) => comparePath(a[0], b[0]))) {
      const full = prefix + name;
      if (type === 'file') out.push({ name, type: 'file', file: fileObject(folderId, full) });
      else {
        const entry = { name, type: 'dir' };
        if (tree.dirs.get(full) != null) entry.missing_since = tree.dirs.get(full);
        out.push(entry);
      }
    }
    return out;
  }

  function decide(folderId, entry) {
    const tree = treeOf(folderId);
    if (entry.kind === 'dir') {
      const seen = tree.dirs.has(entry.path);
      if (!seen) tree.dirs.set(entry.path, null);
      return { path: entry.path, status: seen ? 'unchanged' : 'created', in_bin: false };
    }
    const cur = current(folderId, entry.path);
    let status = cur && cur.sha256 === entry.sha256 ? 'unchanged' : 'upload';
    if (status === 'upload' && Object.prototype.hasOwnProperty.call(entry, 'base_sha256') && cur) {
      const base = entry.base_sha256;
      if (base === '' || cur.sha256 !== String(base).toLowerCase()) status = 'conflict';
    }
    const result = { path: entry.path, status, in_bin: false };
    if (status === 'conflict' && cur) result.current = { ...cur };
    return result;
  }

  // ---- Phone import --------------------------------------------------------

  function idleStatus(folderId) {
    return {
      folder_id: folderId, running: false, started_at: null, finished_at: null,
      ingested: 0, bytes: 0, skipped: 0, changing: 0, ignored: 0, failed: 0,
      failures: [], error: '',
    };
  }

  function importOne(file) {
    const cur = current(phone.folderId, file.path);
    if (cur && cur.sha256 === sha256(file.data)) {
      phone.status.skipped += 1;
    } else {
      addVersion(phone.folderId, file.path, file.data, { device_name: 'phone import' });
      phone.status.ingested += 1;
      phone.status.bytes += file.data.length;
    }
    if (!imported.has(phone.folderId)) imported.set(phone.folderId, new Set());
    imported.get(phone.folderId).add(file.path);
  }

  // Each status read moves the run on, so progress needs no timer.
  function advanceImport() {
    if (!phone.status.running) return;
    phone.polls += 1;
    if (phone.polls === 1) {
      importOne(phone.files[0]);
      return;
    }
    phone.files.slice(1).forEach(importOne);
    phone.status.running = false;
    phone.status.finished_at = Date.now();
  }

  // ---- HTTP ----------------------------------------------------------------

  function json(res, status, body) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': data.length,
      'cache-control': 'no-store',
    });
    res.end(data);
  }

  /** The token a request carries: the Bearer header first, then the session cookie. */
  function requestToken(req) {
    const header = req.headers.authorization || '';
    const match = /^Bearer (.+)$/.exec(header);
    if (match) return match[1];
    const cookie = req.headers.cookie || '';
    for (const part of cookie.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith('cb_session=')) return trimmed.slice('cb_session='.length);
    }
    return null;
  }

  /** The live token and its device, or null. A revoked token is no longer a member. */
  function callerOf(req) {
    const value = requestToken(req);
    if (value === null || !tokens.has(value)) return null;
    return { token: value, deviceId: tokens.get(value) };
  }

  function noContent(res) {
    res.writeHead(204);
    res.end();
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function parseJSON(body) {
    if (!body || body.length === 0) return {};
    try {
      return JSON.parse(body.toString('utf8'));
    } catch (err) {
      return null;
    }
  }

  async function route(req, res, url, body, who, action) {
    const p = url.pathname.slice(API.length);
    const q = url.searchParams;
    const m = req.method;

    if (p === 'session' && m === 'GET') {
      const device = devices.find((d) => d.id === who.deviceId);
      return json(res, 200, {
        subject, account_id: accountId, kind: 'device',
        device_name: device.device_name, session_id: who.deviceId,
      });
    }
    if (p === 'devices' && m === 'GET') {
      return json(res, 200, {
        devices: devices.map((d) => ({
          id: d.id, device_name: d.device_name, created_at: d.created_at,
          last_used_at: d.last_used_at, current: d.id === who.deviceId,
        })),
      });
    }
    const deviceDelete = /^devices\/(\d+)$/.exec(p);
    if (deviceDelete && m === 'DELETE') {
      const id = Number(deviceDelete[1]);
      const at = devices.findIndex((d) => d.id === id);
      // Scoped to the caller's account. There is one account here, but an
      // unscoped id lookup is the shape of an IDOR if this code is ever copied.
      if (at === -1 || devices[at].account !== accountId) {
        return json(res, 404, { error: 'not found' });
      }
      devices.splice(at, 1);
      for (const [value, deviceId] of tokens) if (deviceId === id) tokens.delete(value);
      return noContent(res);
    }
    if (p === 'auth/logout' && m === 'POST') {
      // Only the caller's own token: a body cannot name another device. The
      // device row goes too, as the real server deletes the session it named.
      tokens.delete(who.token);
      const at = devices.findIndex((d) => d.id === who.deviceId);
      if (at !== -1) devices.splice(at, 1);
      return noContent(res);
    }
    if (p === 'account/data' && m === 'DELETE') {
      // The real server needs the exact confirm word, bins only live
      // folders, and a repeat with nothing live answers 404.
      if (!body || body.confirm !== 'DELETE ALL') {
        return json(res, 400, { error: 'confirm does not match' });
      }
      const live = [...folders.values()].filter((f) => !f.trashed);
      if (live.length === 0) return json(res, 404, { error: 'not found' });
      for (const f of live) f.trashed = true;
      return json(res, 200, { trash_id: nextTrashId++, kind: 'all' });
    }
    if (p === 'releases/latest' && m === 'GET') {
      return json(res, 200, {
        release: release && {
          ...release,
          files: release.files.map((file) => ({ platform: file.platform, name: file.name, size: file.data.length })),
        },
      });
    }
    if (p.startsWith('releases/files/') && m === 'GET') {
      const name = p.slice('releases/files/'.length);
      const file = release && release.files.find((candidate) => candidate.name === name);
      if (!file) return json(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="' + file.name + '"',
        'content-length': file.data.length,
        'cache-control': 'no-store',
      });
      return res.end(file.data);
    }
    if (p === 'bin' && m === 'GET') return json(res, 200, { items: [], total_size: 0 });
    if (p === 'folders' && m === 'GET') {
      const live = [...folders.values()].filter((f) => !f.trashed);
      return json(res, 200, { folders: live.map(folderJSON) });
    }
    if (p === 'folders' && m === 'POST') {
      const name = String((body && body.name) || '').trim();
      if (!name) return json(res, 400, { error: 'invalid request body' });
      const folder = addFolder(name);
      return json(res, 201, { ...folderJSON(folder) });
    }
    if (p === 'history' && m === 'GET') {
      const folderId = q.get('folder_id');
      const items = history.filter((h) => {
        if (folderId && String(h.folder_id) !== folderId) return false;
        const f = folders.get(h.folder_id);
        return !!f && !f.trashed;
      });
      return json(res, 200, { items: items.slice(0, 200) });
    }

    if (p === 'import' && phone) {
      const target = folders.get(phone.folderId);
      if (target && target.trashed) return json(res, 410, { error: 'folder_in_bin' });
      if (m === 'GET') {
        advanceImport();
        return json(res, 200, phone.status);
      }
      if (m === 'POST') {
        if (phone.status.running) return json(res, 409, { error: 'import_running' });
        phone.polls = 0;
        phone.status = { ...idleStatus(phone.folderId), running: true, started_at: Date.now() };
        return json(res, 202, phone.status);
      }
    }

    const folderDelete = /^folders\/(\d+)$/.exec(p);
    if (folderDelete && m === 'DELETE') {
      const target = folders.get(Number(folderDelete[1]));
      if (!target || target.trashed) return json(res, 404, { error: 'not found' });
      if (!body || body.confirm_name !== target.name) {
        return json(res, 400, { error: 'confirm does not match' });
      }
      target.trashed = true;
      return json(res, 200, { trash_id: nextTrashId++, kind: 'folder' });
    }

    const match = /^folders\/(\d+)\/(.*)$/.exec(p);
    if (!match) return json(res, 404, { error: 'not found' });
    const folder = folders.get(Number(match[1]));
    if (!folder) return json(res, 404, { error: 'not found' });
    // A binned folder answers 410 on every folder route, as the real
    // server does (docs/api.md, Folders).
    if (folder.trashed) return json(res, 410, { error: 'folder_in_bin' });
    const rest = match[2];
    const folderId = folder.id;

    if (rest === 'exclusions') {
      const list = folder.exclusions || (folder.exclusions = []);
      if (m === 'GET') return json(res, 200, { patterns: list });
      if (m === 'PUT') {
        // A PUT body stays raw for the upload route; this one is JSON.
        const payload = Buffer.isBuffer(body) ? parseJSON(body) : body;
        const patterns = payload && payload.patterns;
        if (!Array.isArray(patterns) || patterns.some((p) => typeof p !== 'string')) {
          return json(res, 400, { error: 'patterns must be an array of strings' });
        }
        if (patterns.length > MAX_EXCLUSIONS) return json(res, 400, { error: 'too many patterns' });
        for (const pattern of patterns) {
          const message = validatePattern(pattern);
          if (message) return json(res, 400, { error: message });
        }
        // As on the server: every backslash is stored as a slash.
        folder.exclusions = patterns.map((p) => p.replace(/\\/g, '/'));
        return json(res, 200, { patterns: folder.exclusions });
      }
      if (m === 'DELETE') {
        folder.exclusions = [];
        return noContent(res);
      }
    }

    if (rest === 'tree' && m === 'GET') {
      const dir = q.get('dir') || '';
      return json(res, 200, { dir, entries: treeAt(folderId, dir), truncated: false });
    }
    if (rest === 'files' && m === 'GET') {
      const limit = Math.min(Number(q.get('limit') || 1000), 1000);
      const all = [...treeOf(folderId).files.keys()].sort(comparePath);
      const { slice, next } = page(all, q.get('after') || '', limit);
      return json(res, 200, { files: slice.map((p) => fileObject(folderId, p)), next_after: next });
    }
    if (rest === 'dirs' && m === 'GET') {
      const tree = treeOf(folderId);
      const limit = Math.min(Number(q.get('limit') || 1000), 1000);
      const all = [...tree.dirs.keys()].sort(comparePath);
      const { slice, next } = page(all, q.get('after') || '', limit);
      return json(res, 200, {
        dirs: slice.map((path) => ({ path, missing_since: tree.dirs.get(path) })),
        next_after: next,
      });
    }
    if (rest === 'search' && m === 'GET') {
      const needle = (q.get('q') || '').toLowerCase();
      const found = [...treeOf(folderId).files.keys()]
        .filter((path) => path.toLowerCase().includes(needle))
        .sort(comparePath)
        .slice(0, 50)
        .map((p) => fileObject(folderId, p));
      return json(res, 200, { files: found });
    }
    if (rest === 'file' && m === 'GET') {
      const filePath = q.get('path') || '';
      const file = fileObject(folderId, filePath);
      if (!file) return json(res, 404, { error: 'not found' });
      let versions = [...treeOf(folderId).files.get(filePath)].reverse().map((v) => ({ ...v }));
      // Drops ids from the list only, so file.current still names one of them.
      if (action && action.type === 'hideVersions') {
        const hidden = new Set((Array.isArray(action.ids) ? action.ids : []).map(String));
        versions = versions.filter((v) => !hidden.has(String(v.id)));
      }
      return json(res, 200, { file, versions });
    }
    if (rest === 'file' && m === 'DELETE') {
      const tree = treeOf(folderId);
      tree.files.delete(q.get('path') || '');
      tree.missing.delete(q.get('path') || '');
      return json(res, 200, { trash_id: nextTrashId++, kind: 'file' });
    }
    if (rest === 'file/content' && m === 'GET') {
      const filePath = q.get('path') || '';
      if (excludedOnContent(folder, filePath, req)) return json(res, 403, { error: 'excluded' });
      const versionId = q.get('version_id');
      let version;
      if (versionId) {
        const found = (treeOf(folderId).files.get(filePath) || []).find((v) => String(v.id) === versionId);
        version = found;
      } else {
        version = current(folderId, filePath);
      }
      if (!version) return json(res, 404, { error: 'not found' });
      let data = content.get(version.id) || Buffer.alloc(0);
      if (action && action.type === 'corrupt' && data.length > 0) {
        data = Buffer.from(data);
        data[Math.floor(data.length / 2)] ^= 0xff;
      }
      if (action && action.type === 'stall' && data.length > stallHead(action)) {
        return stallDownload(req, res, data, action, scenarioFile);
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': data.length,
        'cache-control': 'no-store',
      });
      return res.end(data);
    }
    if (rest === 'file/preview' && m === 'GET') {
      const filePath = q.get('path') || '';
      if (excludedOnContent(folder, filePath, req)) return json(res, 403, { error: 'excluded' });
      const versionId = q.get('version_id');
      const version = versionId
        ? (treeOf(folderId).files.get(filePath) || []).find((v) => String(v.id) === versionId)
        : current(folderId, filePath);
      if (!version) return json(res, 404, { error: 'not found' });
      const data = content.get(version.id) || Buffer.alloc(0);
      let type = null;
      if (data.subarray(0, 3).toString('hex') === 'ffd8ff') type = 'image/jpeg';
      else if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') type = 'image/png';
      else if (data.length >= 12 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] >= 16
        && ['ftypheic', 'ftypheix'].includes(data.toString('latin1', 4, 12))
        // The compatible brands start at offset 16 and stop at the box end.
        && !(data.toString('latin1', 16, data[3]).match(/.{4}/gs) || [])
          .some((b) => b === 'avif' || b === 'avis')) type = 'image/heic';
      else if (data.length >= 12 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] >= 16
        && data.toString('latin1', 4, 8) === 'ftyp') {
        const compatible = data.toString('latin1', 16, data[3]).match(/.{4}/gs) || [];
        const brand = data.toString('latin1', 8, 12);
        if (!compatible.some((b) => ['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1'].includes(b))) {
          if (brand === 'qt  ') type = 'video/quicktime';
          else if (['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V '].includes(brand)) {
            type = 'video/mp4';
          }
        }
      }
      if (!type) return json(res, 415, { error: 'not_a_photo' });
      const headers = {
        'content-type': type,
        'content-length': data.length,
        'accept-ranges': 'bytes',
        'content-disposition': 'attachment',
        'content-security-policy': "sandbox; default-src 'none'",
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
      };
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (!range) {
        res.writeHead(200, headers);
        return res.end(data);
      }
      const start = Number(range[1]);
      const end = range[2] === '' ? data.length - 1 : Math.min(Number(range[2]), data.length - 1);
      if (start > end) {
        res.writeHead(416, { 'content-range': `bytes */${data.length}` });
        return res.end();
      }
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${data.length}`,
        'content-length': end - start + 1,
      });
      return res.end(data.subarray(start, end + 1));
    }
    if (rest === 'file/content' && m === 'PUT') {
      const filePath = q.get('path') || '';
      const sha = String(req.headers['x-checksum-sha256'] || '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha)) return json(res, 400, { error: 'invalid X-Checksum-SHA256' });
      const rawSize = req.headers['x-file-size'];
      const size = rawSize === undefined || rawSize === '' ? NaN : Number(rawSize);
      if (!Number.isInteger(size) || size < 0) return json(res, 400, { error: 'invalid X-File-Size' });
      if (body.length > size) return json(res, 413, { error: 'request body too large' });
      if (body.length < size) return json(res, 400, { error: 'checksum or size mismatch' });
      if (sha256(body) !== sha) return json(res, 400, { error: 'checksum or size mismatch' });

      let mtime = 0;
      const rawMtime = req.headers['x-mtime-ms'];
      if (rawMtime !== undefined) {
        mtime = Number(rawMtime);
        if (!Number.isInteger(mtime)) return json(res, 400, { error: 'invalid X-Mtime-Ms' });
      }
      let restoredFrom = null;
      const rawRestored = req.headers['x-restored-from-version-id'];
      if (rawRestored !== undefined) {
        const id = Number(rawRestored);
        if (!Number.isInteger(id) || id <= 0) {
          return json(res, 400, { error: 'invalid X-Restored-From-Version-Id' });
        }
        // The header is ignored when the version is not one of this file's.
        const found = (treeOf(folderId).files.get(filePath) || []).find((v) => v.id === id);
        restoredFrom = found ? found.id : null;
      }
      let base = null;
      const rawBase = req.headers['x-base-sha256'];
      if (rawBase !== undefined && rawBase !== '') {
        if (rawBase === 'absent') base = '';
        else {
          const b = String(rawBase).toLowerCase();
          if (!/^[0-9a-f]{64}$/.test(b)) return json(res, 400, { error: 'invalid X-Base-Sha256' });
          base = b;
        }
      }

      const cur = current(folderId, filePath);
      if (base !== null && cur && cur.sha256 !== sha && (base === '' || cur.sha256 !== base)) {
        return json(res, 409, { error: 'version_conflict' });
      }
      const created = !cur || cur.sha256 !== sha;
      const version = created
        ? addVersion(folderId, filePath, body, {
          mtime_ms: mtime, restored_from_version_id: restoredFrom,
        })
        : cur;
      return json(res, 200, {
        version_id: version.id, version: version.version, created, in_bin: false,
      });
    }
    if (rest === 'scans' && m === 'POST') {
      const id = nextScanId++;
      scans.set(id, {
        folderId, seen: new Set(), sawDirs: false, complete: false, clean: false, finished_at: null,
      });
      return json(res, 201, { scan_id: id });
    }

    const scan = /^scans\/(\d+)\/(entries|finish)$/.exec(rest);
    if (scan) {
      const run = scans.get(Number(scan[1]));
      if (!run) return json(res, 404, { error: 'not found' });
      // A scan changes only its own folder's tree, so the other folder stays live.
      const tree = treeOf(run.folderId);
      if (scan[2] === 'entries' && m === 'POST') {
        const entries = (body && body.entries) || [];
        // Same entry checks as the real server: one bad entry refuses the whole request.
        for (const entry of entries) {
          if (entry.kind === 'dir') {
            if (Object.keys(entry).some((key) => key !== 'path' && key !== 'kind')) {
              return json(res, 400, { error: 'invalid dir entry' });
            }
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(entry, 'base_sha256')
            && entry.base_sha256 !== null && entry.base_sha256 !== undefined) {
            if (typeof entry.base_sha256 !== 'string') {
              return json(res, 400, { error: 'invalid base_sha256' });
            }
            const base = entry.base_sha256.toLowerCase();
            if (base !== '' && !/^[0-9a-f]{64}$/.test(base)) {
              return json(res, 400, { error: 'invalid base_sha256' });
            }
            entry.base_sha256 = base;
          }
        }
        for (const entry of entries) if (entry.kind === 'dir') run.sawDirs = true;
        return json(res, 200, { results: entries.map((entry) => {
          run.seen.add(entry.path);
          return decide(run.folderId, entry);
        }) });
      }
      if (scan[2] === 'finish' && m === 'POST') {
        // The real server refuses a field that it does not know.
        if (Object.entries(body || {}).some(([key, value]) => !['complete', 'clean'].includes(key)
          || typeof value !== 'boolean')) {
          return json(res, 400, { error: 'invalid request body' });
        }
        run.complete = !!(body && body.complete);
        run.clean = !!(body && body.clean);
        run.finished_at = Date.now();
        let count = 0;
        if (run.complete) {
          for (const filePath of tree.files.keys()) {
            if (!run.seen.has(filePath) && missingOf(run.folderId, filePath) === null
              && !(imported.get(run.folderId) || new Set()).has(filePath)) {
              tree.missing.set(filePath, Date.now());
              count += 1;
            }
          }
          if (run.sawDirs) {
            for (const [dirPath, since] of tree.dirs) {
              if (!run.seen.has(dirPath) && since === null) {
                tree.dirs.set(dirPath, Date.now());
                count += 1;
              }
            }
          }
        }
        return json(res, 200, { missing: count });
      }
    }

    const versionDelete = /^versions\/(\d+)$/.exec(rest);
    if (versionDelete && m === 'DELETE') {
      const tree = treeOf(folderId);
      for (const [filePath, versions] of tree.files) {
        const idx = versions.findIndex((v) => String(v.id) === versionDelete[1]);
        if (idx === -1) continue;
        const removed = versions.splice(idx, 1)[0];
        content.delete(removed.id);
        const last = versions.length === 0;
        if (last) tree.files.delete(filePath);
        return json(res, 200, { trash_id: nextTrashId++, kind: last ? 'file' : 'version' });
      }
      return json(res, 404, { error: 'not found' });
    }

    return json(res, 404, { error: 'not found' });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && Object.hasOwn(WEB_FILES, url.pathname)) {
      const [name, type] = WEB_FILES[url.pathname];
      const webGo = fs.readFileSync(path.join(WEB_DIR, 'web.go'), 'utf8');
      res.writeHead(200, {
        'content-type': type,
        'content-security-policy': /const CSP = "([^"]+)"/.exec(webGo)[1],
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      });
      return res.end(fs.readFileSync(path.join(WEB_DIR, 'static', name)));
    }
    if (!url.pathname.startsWith(API)) return json(res, 404, { error: 'not found' });
    const who = callerOf(req);
    if (!who) return json(res, 401, { error: 'authentication required' });
    const body = await readBody(req);
    // A rule is matched from the real route, after the body is read. A respond
    // therefore fires before any state changes (a PUT never reaches addVersion).
    const info = scenarioInfo(req, url);
    const action = info
      ? applyScenario(readScenarioRules(scenarioFile), info, scenarioConsumed)
      : null;
    // A delay lets a flow change the local file while the run is in flight.
    // It is applied after the body is read and capped so a flow cannot hang.
    if (action && action.type === 'delay') {
      // A marker proves to the flow that the server holds the request body,
      // so a rewrite cannot race the engine's per-file re-stat.
      if (scenarioFile) {
        try {
          fs.writeFileSync(scenarioFile + '.hit', String(Date.now()));
        } catch (err) {
          // A missing marker only costs the flow its wait; the delay still applies.
        }
      }
      const ms = Number.isInteger(action.ms) ? Math.min(Math.max(action.ms, 0), 30000) : 0;
      if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    }
    if (action && action.type === 'respond') {
      // A trusted file, but a bad status would throw in writeHead outside the
      // route try/catch, so treat it as no rule rather than crash the harness.
      const status = action.status;
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        return json(res, status, { error: action.error });
      }
      console.error('[harness] scenario ignored: bad status ' + JSON.stringify(status));
    }
    // Destroy only after the whole body is read, so the client saw its request
    // sent and now sees a request error, not a truncated-body error.
    if (action && action.type === 'reset') {
      req.socket.destroy();
      return undefined;
    }
    const parsed = req.method === 'PUT' ? body : parseJSON(body);
    if (parsed === null) return json(res, 400, { error: 'invalid request body' });
    try {
      await route(req, res, url, parsed, who, action);
    } catch (err) {
      console.error('[fake-server]', err);
      json(res, 500, { error: 'internal_error' });
    }
  });

  return {
    server,
    addFolder,
    addVersion,
    /** Turns the import routes on. files: [{path:string, data:Buffer}], at least one. */
    setImport: (folderId, files) => {
      phone = { folderId, files, polls: 0, status: idleStatus(folderId) };
    },
    /** The mirrored release. files: [{platform, name, data:Buffer}]. */
    setRelease: ({ version, files }) => {
      release = { version, published_at: now, files };
    },
    addDir: (dirPath, folderId) => {
      treeOf(folderId ?? firstFolderId()).dirs.set(dirPath, null);
    },
    addDirMissing: (dirPath, folderId) => {
      treeOf(folderId ?? firstFolderId()).dirs.set(dirPath, now);
    },
    markFileMissing: (filePath, folderId) => treeOf(folderId ?? firstFolderId()).missing.set(filePath, now),
    /** Seeds a complete scan with no file errors that finished at `at`. */
    markChecked: (folderId, at) => {
      scans.set(nextScanId++, {
        folderId, seen: new Set(), sawDirs: false, complete: true, clean: true, finished_at: at,
      });
    },
    // A harness stand-in for POST device/token, never an HTTP route. The real
    // route creates a session row and returns its id; here a session is a device
    // row, so a fresh sign-in gets a new device id. The token is random so the
    // pattern cannot be copied as a guessable session generator.
    issueToken: () => addSession(accountId),
    // A device that belongs to another account, so a test can prove DELETE is
    // account-scoped. Dev-only, like issueToken.
    addForeignDevice: () => addSession('foreign-' + accountId),
    listen: (port = 0) => new Promise((resolve) => {
      server.listen(port, '127.0.0.1', () => resolve(server.address().port));
    }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { createFakeServer };
