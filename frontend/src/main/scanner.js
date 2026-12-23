'use strict';

const crypto = require('crypto');
const path = require('path');
const { isIgnoredName, isUploadablePath, isWellFormed, replaceLoneSurrogates } = require('./paths');
const { codeOf } = require('./error-code');

function failWith(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}


/**
 * lstat with { bigint: true }. Does not follow links. Rejects with the fs error.
 * @returns {Promise<{kind:'file'|'dir'|'symlink'|'other', size:number, mtimeMs:number, ino:string|null, mode:number}>}
 */
async function statEntry(absPath, { fs = require('fs') } = {}) {
  const st = await fs.promises.lstat(absPath, { bigint: true });
  let kind = 'other';
  if (st.isSymbolicLink()) kind = 'symlink';
  else if (st.isDirectory()) kind = 'dir';
  else if (st.isFile()) kind = 'file';
  return {
    kind,
    size: Number(st.size),
    mtimeMs: Number(st.mtimeMs),
    // A zero inode is not useful for matching, so it is stored as null.
    ino: st.ino > 0n ? st.ino.toString() : null,
    mode: Number(st.mode),
  };
}

// The is*() methods that identify a non-directory dirent.
const DIRENT_KINDS = ['isFile', 'isSymbolicLink', 'isBlockDevice', 'isCharacterDevice', 'isFIFO', 'isSocket'];

/**
 * On a filesystem that reports DT_UNKNOWN, every is*() is false, so "not a directory"
 * may only mean "unknown". A minimal dirent that has no is*() beyond isDirectory()
 * cannot report an unknown type, so it counts as known.
 * @param {object} dirent @param {boolean} isDir @returns {boolean}
 */
function direntTypeKnown(dirent, isDir) {
  if (isDir) return true;
  let hasKindCheck = false;
  for (const check of DIRENT_KINDS) {
    if (typeof dirent[check] !== 'function') continue;
    hasKindCheck = true;
    if (dirent[check]()) return true;
  }
  return !hasKindCheck;
}

async function listEntries(fs, absDir) {
  const items = [];
  const dir = await fs.promises.opendir(absDir);
  for await (const dirent of dir) {
    const isDir = dirent.isDirectory();
    items.push({ name: dirent.name, isDir, typeKnown: direntTypeKnown(dirent, isDir) });
  }
  return items;
}

// The number of excluded paths kept for the result preview.
const MAX_EXCLUDED_PREVIEW = 500;
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * Every entry carries a kind: a file has its stat fields, a directory has only its path.
 * A directory is still queued for descent, so its children are listed too.
 * excludedCount and excludedPaths are skipped items, not files: an excluded subtree counts
 * once, so a pruned or descended excluded directory counts one and nothing under it counts
 * again. excludedPaths is capped by collectExcluded: true keeps MAX_EXCLUDED_PREVIEW, a
 * number is that cap (Infinity for a status list).
 * @returns {Promise<{rootOk:boolean, complete:boolean,
 *   entries:({path:string,kind:'file',size:number,mtimeMs:number,ino:string|null}
 *     |{path:string,kind:'dir'})[],
 *   errors:{path:string,code:string}[],
 *   skipped:{path:string,reason:'symlink'|'unsupported_name'|'special'}[],
 *   excludedCount:number, excludedPaths:string[]}>}
 */
async function scanFolder(rootPath, { fs = require('fs'), exclusions = null, collectExcluded = false } = {}) {
  const badRoot = (code) => ({
    rootOk: false, complete: false, entries: [], errors: [{ path: '', code }], skipped: [],
    excludedCount: 0, excludedPaths: [],
  });

  try {
    const st = await fs.promises.stat(rootPath);
    if (!st.isDirectory()) return badRoot('ENOTDIR');
  } catch (err) {
    return badRoot(codeOf(err));
  }

  const entries = [];
  const errors = [];
  const skipped = [];
  const excludedPaths = [];
  // true keeps the preview cap; a number is an explicit cap (Infinity for a status list).
  const excludedCap = collectExcluded === true ? MAX_EXCLUDED_PREVIEW
    : (typeof collectExcluded === 'number' ? collectExcluded : 0);
  let excludedCount = 0;
  const queue = [{ abs: rootPath, rel: '', underExcluded: false }];

  while (queue.length > 0) {
    const dir = queue.shift();
    let items;
    try {
      items = await listEntries(fs, dir.abs);
    } catch (err) {
      // A failure on the root means no list at all. Below the root, only that folder is missing.
      if (dir.rel === '') return badRoot(codeOf(err));
      errors.push({ path: dir.rel, code: codeOf(err) });
      continue;
    }

    for (const { name, isDir, typeKnown } of items) {
      const rel = dir.rel === '' ? name : `${dir.rel}/${name}`;

      // Checked before lstat: a name with an unpaired surrogate may not reach the file system.
      if (!isWellFormed(name)) {
        errors.push({ path: replaceLoneSurrogates(rel), code: 'unsupported_name' });
        continue;
      }
      if (isIgnoredName(name)) continue;

      const absChild = path.join(dir.abs, name);
      // DT_UNKNOWN: a real directory looks like a file, and a dir-only rule matches the two
      // differently, also after a negation (['*', '!*/'] re-includes a dir, not a file).
      let st = null;
      let stErr = null;
      if (exclusions && !typeKnown && exclusions.hasDirOnly) {
        try { st = await statEntry(absChild, { fs }); } catch (err) { stErr = err; }
      }
      const isDirNow = st ? st.kind === 'dir' : isDir;
      if (exclusions && exclusions.match(rel, isDirNow)) {
        // An excluded subtree counts once: a descendant of a counted one does not count again.
        if (!dir.underExcluded) {
          excludedCount++;
          if (excludedCap > 0 && excludedPaths.length < excludedCap) excludedPaths.push(rel);
        }
        // Nothing can re-include a child when no "!" rule exists, so an excluded dir is pruned.
        if (exclusions.hasNegation) {
          let descend = isDirNow;
          if (!typeKnown && !st && !stErr) {
            // DT_UNKNOWN: a real directory looks like a file, and it must still be descended
            // or a re-included file under it would silently be lost from the backup.
            try {
              descend = (await statEntry(absChild, { fs })).kind === 'dir';
            } catch (err) {
              errors.push({ path: rel, code: codeOf(err) });
              descend = false;
            }
          }
          if (descend) queue.push({ abs: absChild, rel, underExcluded: true });
        }
        continue;
      }
      // An unreadable entry that no rule excludes is an error, as before. One that a rule
      // excluded stays silently excluded.
      if (stErr) { errors.push({ path: rel, code: codeOf(stErr) }); continue; }
      if (!st) {
        try {
          st = await statEntry(absChild, { fs });
        } catch (err) {
          errors.push({ path: rel, code: codeOf(err) });
          continue;
        }
      }

      // Links are never followed, and special files are never opened.
      if (st.kind === 'symlink') {
        skipped.push({ path: rel, reason: 'symlink' });
        continue;
      }
      if (st.kind === 'other') {
        skipped.push({ path: rel, reason: 'special' });
        continue;
      }
      // Not descended either: the server would refuse every path below it.
      if (!isUploadablePath(rel)) {
        skipped.push({ path: rel, reason: 'unsupported_name' });
        continue;
      }
      if (st.kind === 'dir') {
        entries.push({ path: rel, kind: 'dir' });
        // Not excluded: a re-inclusion happened, so a later excluded child is a new subtree and counts again.
        queue.push({ abs: absChild, rel, underExcluded: false });
      } else {
        entries.push({ path: rel, kind: 'file', size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
      }
    }
  }

  // The root can vanish or change during the walk. The result is then not trusted.
  try {
    const st = await fs.promises.stat(rootPath);
    if (!st.isDirectory()) return badRoot('ENOTDIR');
  } catch (err) {
    return badRoot(codeOf(err));
  }

  // Two files with one path: the server cannot tell them apart, so keep neither.
  const counts = new Map();
  for (const e of entries) counts.set(e.path, (counts.get(e.path) || 0) + 1);
  const dupes = new Set([...counts].filter(([, n]) => n > 1).map(([p]) => p));
  for (const p of dupes) errors.push({ path: p, code: 'duplicate_path' });
  const kept = entries.filter((e) => !dupes.has(e.path));

  kept.sort(byPath);
  errors.sort(byPath);
  skipped.sort(byPath);
  return {
    rootOk: true, complete: errors.length === 0, entries: kept, errors, skipped,
    excludedCount, excludedPaths,
  };
}

/**
 * @returns {Promise<{sha256:string,size:number,mtimeMs:number,ino:string|null}>}
 * rejects with err.code 'changed_during_read', 'not_a_file', or the fs error code
 */
async function hashFile(absPath, { fs = require('fs') } = {}) {
  const before = await statEntry(absPath, { fs });
  if (before.kind !== 'file') throw failWith('not_a_file');

  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(absPath)) {
    hash.update(chunk);
    bytes += chunk.length;
  }

  // A second lstat catches a write that happened while the file was read.
  const after = await statEntry(absPath, { fs });
  if (
    after.size !== before.size
    || after.mtimeMs !== before.mtimeMs
    || after.ino !== before.ino
    || bytes !== before.size
  ) {
    throw failWith('changed_during_read');
  }
  return { sha256: hash.digest('hex'), size: before.size, mtimeMs: before.mtimeMs, ino: before.ino };
}

module.exports = { scanFolder, hashFile, statEntry };
