'use strict';

const fs0 = require('fs');
const path = require('path');

const IGNORED_NAMES = new Set(['desktop.ini', 'Thumbs.db', '.DS_Store']);

// Windows reserved names, including COM and LPT with superscript digits 1-3.
const WIN_RESERVED = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³]) *(\..*)?$/i;
const WIN_INVALID_CHARS = /[<>:"|?*\\\x00-\x1f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_ALL = new RegExp(LONE_SURROGATE.source, 'g');
const CONTROL_OR_BACKSLASH = /[\x00-\x1f\x7f\\]/;
// Marks temporary files made by restore. The ignore pattern is built from it.
const TEMP_MARK = '.cbtmp-';
const TEMP_NAME = new RegExp(TEMP_MARK.replace('.', '\\.') + '[0-9a-f]{8}$');

/** Each unpaired surrogate becomes U+FFFD. */
function replaceLoneSurrogates(str) {
  return str.replace(LONE_SURROGATE_ALL, '\uFFFD');
}

/** false when str has an unpaired surrogate */
function isWellFormed(str) {
  return !LONE_SURROGATE.test(str);
}

/** @returns {boolean} */
function isIgnoredName(name) {
  return IGNORED_NAMES.has(name) || /^~\$/.test(name) || /^\._/.test(name) || TEMP_NAME.test(name);
}

/** Same rules as the server's ValidatePath, plus the surrogate check. @returns {boolean} */
function isUploadablePath(relPath) {
  if (typeof relPath !== 'string' || relPath === '') return false;
  if (!isWellFormed(relPath)) return false;
  if (Buffer.byteLength(relPath, 'utf8') > 1024) return false;
  if (CONTROL_OR_BACKSLASH.test(relPath)) return false;
  return relPath.split('/').every((seg) =>
    seg !== '' && seg !== '.' && seg !== '..' && Buffer.byteLength(seg, 'utf8') <= 255);
}

/** @returns {{absPath:string}|{error:'outside_root'|'invalid_local_name'}} */
function confine(rootPath, relPath, { platform = process.platform } = {}) {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\0')) {
    return { error: 'outside_root' };
  }
  const segments = relPath.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { error: 'outside_root' };
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  // Windows maps these names to other files or data streams. The server
  // accepts them because another computer can have them.
  if (platform === 'win32') {
    for (const seg of segments) {
      if (WIN_INVALID_CHARS.test(seg) || /[. ]$/.test(seg) || WIN_RESERVED.test(seg)) {
        return { error: 'invalid_local_name' };
      }
    }
  }
  const root = p.resolve(rootPath);
  const abs = p.resolve(root, ...segments);
  const rel = p.relative(root, abs);
  if (rel === '' || rel === '..' || rel.startsWith('..' + p.sep) || p.isAbsolute(rel)) {
    return { error: 'outside_root' };
  }
  return { absPath: abs };
}

/** @returns {Promise<{absPath:string}|{error:'outside_root'|'invalid_local_name'|'root_unavailable'|'symlink_target'}>} */
async function confineReal(rootPath, relPath, { platform = process.platform, fs = fs0 } = {}) {
  const lexical = confine(rootPath, relPath, { platform });
  if (lexical.error) return lexical;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const root = p.resolve(rootPath);
  const abs = lexical.absPath;

  let realRoot;
  try {
    realRoot = await fs.promises.realpath(root);
  } catch (err) {
    return { error: 'root_unavailable' };
  }

  // Resolve the nearest existing ancestor. A dangling link counts as outside.
  let dir = p.dirname(abs);
  let resolved;
  for (;;) {
    try {
      resolved = await fs.promises.realpath(dir);
      break;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      try {
        const st = await fs.promises.lstat(dir);
        if (st.isSymbolicLink()) return { error: 'outside_root' };
      } catch (lstatErr) {
        // Missing or not a directory: go up one level.
      }
      const parent = p.dirname(dir);
      if (parent === dir) throw err;
      dir = parent;
    }
  }
  const rel = p.relative(realRoot, resolved);
  if (rel !== '' && (rel === '..' || rel.startsWith('..' + p.sep) || p.isAbsolute(rel))) {
    return { error: 'outside_root' };
  }

  try {
    const st = await fs.promises.lstat(abs);
    if (st.isSymbolicLink()) return { error: 'symlink_target' };
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
  return { absPath: abs };
}

/** confineReal, and also {error:'symlink_target'} when a folder between the root and the target is a link. */
async function confineStrict(rootPath, relPath, { platform = process.platform, fs = fs0 } = {}) {
  const c = await confineReal(rootPath, relPath, { platform, fs });
  if (c.error) return c;
  const p = platform === 'win32' ? path.win32 : path.posix;
  let current = p.resolve(rootPath);
  for (const seg of relPath.split('/').slice(0, -1)) {
    current = p.join(current, seg);
    let st;
    try {
      st = await fs.promises.lstat(current);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return c;
      throw err;
    }
    if (st.isSymbolicLink()) return { error: 'symlink_target' };
  }
  return c;
}

module.exports = {
  confine, confineReal, confineStrict, isUploadablePath, isIgnoredName, isWellFormed, IGNORED_NAMES,
  TEMP_MARK, replaceLoneSurrogates,
};
