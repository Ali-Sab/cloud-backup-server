'use strict';

// Temp directories, files and small async helpers for the main-process tests.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const created = [];

function makeTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-'));
  created.push(dir);
  return dir;
}

// Gives back the permissions that a test removed. It never follows a link.
function openUp(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (!st.isDirectory()) return;
  try { fs.chmodSync(p, 0o700); } catch { /* not ours */ }
  let names = [];
  try { names = fs.readdirSync(p); } catch { return; }
  for (const name of names) openUp(path.join(p, name));
}

function cleanupTmp() {
  for (const dir of created.splice(0)) {
    openUp(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function write(root, rel, content = '') {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function read(root, rel) {
  return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
}

/** Every path below dir, sorted. Links are listed and not followed. */
function listTree(dir, prefix = '') {
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + d.name;
    out.push(rel);
    if (d.isDirectory()) out.push(...listTree(path.join(dir, d.name), rel + '/'));
  }
  return out.sort();
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate, ms = 2000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('waitFor: condition not met');
    await delay(2);
  }
}

/** A copy of the real fs in which some fs.promises functions are replaced. */
function fsWith(promiseOverrides) {
  return { ...fs, promises: { ...fs.promises, ...promiseOverrides } };
}

const fsError = (code) => Object.assign(new Error(code), { code });

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const onWindows = process.platform === 'win32';

module.exports = {
  makeTmp, cleanupTmp, write, read, listTree, sha256, delay, deferred, waitFor, fsWith, fsError,
  isRoot, onWindows,
};
