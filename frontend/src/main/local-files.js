'use strict';

const path = require('path');
const { AppError } = require('./errors');
const { toId } = require('./engine-common');
const { confineStrict, isUploadablePath, isIgnoredName } = require('./paths');
const { EVENTS } = require('./ipc');

/**
 * Local folder access for the renderer: listing, watching, opening and previewing files.
 * The renderer never supplies a root path; every path is resolved from the saved folder link.
 */

const MAX_LOCAL_PREVIEW_BYTES = 50 * 1024 * 1024;
const MAX_LINKED_ENTRIES = 10000;
const OPENABLE_EXTENSIONS = new Set([
  'txt', 'md', 'log', 'csv', 'tsv', 'json', 'yaml', 'yml',
  'pdf', 'rtf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'pages', 'numbers', 'key', 'epub',
  'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'heic', 'heif', 'avif',
  'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus',
  'mp4', 'm4v', 'mov', 'avi', 'mkv', 'webm', 'wmv', 'mpg', 'mpeg',
  'zip', '7z', 'rar', 'tar', 'gz']);

/** Returns true if the file name has an extension on the open list. */
function isOpenableName(name) {
  if (typeof name !== 'string' || /[. ]$/.test(name)) return false;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = name.slice(dot + 1);
  // Only ASCII letters and digits, so no other letter can fold to a listed one.
  return /^[A-Za-z0-9]+$/.test(ext) && OPENABLE_EXTENSIONS.has(ext.toLowerCase());
}

// `fs` is the injected module; the default is used only at call time.
function createLocalFiles({ getConfig, shell, send, fs = require('fs'), maxLinkedEntries = MAX_LINKED_ENTRIES }) {
  // Only one folder is watched at a time.
  let current = null;

  function rootFor(folderId) {
    const id = toId(folderId);
    if (id === null) throw new AppError('invalid_argument');
    const link = getConfig().folders[String(id)];
    if (!link) throw new AppError('not_linked');
    return { id, root: link.localPath };
  }

  async function readDirectory(folderId) {
    const { root } = rootFor(folderId);
    let realRoot;
    let topNames;
    try {
      realRoot = await fs.promises.realpath(root);
      topNames = await fs.promises.readdir(realRoot);
    } catch (err) {
      throw new AppError('unavailable');
    }

    const entries = [];
    const errors = [];
    const ancestors = new Set([realRoot]);
    let complete = true;
    let linkedCount = 0;

    function inside(real) {
      const r = path.relative(realRoot, real);
      return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
    }

    async function walk(names, realDir, relDir, viaLink) {
      for (const name of names) {
        const abs = path.join(realDir, name);
        const rel = relDir ? `${relDir}/${name}` : name;
        let lst;
        try {
          lst = await fs.promises.lstat(abs);
        } catch (err) {
          errors.push({ path: rel, code: err.code || 'read_failed' });
          complete = false;
          continue;
        }
        const isLink = lst.isSymbolicLink();
        const link = viaLink || isLink;
        if (link) {
          if (linkedCount >= maxLinkedEntries) {
            complete = false;
            continue;
          }
          linkedCount++;
        }
        let real = abs;
        let st = lst;
        let outside = false;
        if (isLink) {
          // A dangling or looping link is not listed.
          try {
            real = await fs.promises.realpath(abs);
          } catch (err) {
            continue;
          }
          if (!inside(real)) {
            outside = true;
          } else {
            try {
              st = await fs.promises.stat(real);
            } catch (err) {
              continue;
            }
          }
        }
        const isDirectory = !outside && st.isDirectory();
        const neverBackedUp = link || !isUploadablePath(rel) || rel.split('/').some(isIgnoredName)
          || !(st.isFile() || st.isDirectory());
        entries.push({
          name,
          relativePath: rel,
          isDirectory,
          size: outside ? 0 : st.size,
          modified: st.mtimeMs,
          created: st.birthtimeMs,
          link,
          neverBackedUp,
        });
        if (!isDirectory) continue;

        // Checked again: a plain folder can become a link after its lstat.
        let cur;
        try {
          cur = await fs.promises.realpath(real);
        } catch (err) {
          errors.push({ path: rel, code: err.code || 'read_failed' });
          complete = false;
          continue;
        }
        if (!inside(cur)) {
          errors.push({ path: rel, code: 'outside_root' });
          complete = false;
          continue;
        }
        if (ancestors.has(cur)) continue;
        let children;
        try {
          children = await fs.promises.readdir(cur);
        } catch (err) {
          errors.push({ path: rel, code: err.code || 'read_failed' });
          complete = false;
          continue;
        }
        ancestors.add(cur);
        await walk(children, cur, rel, link);
        ancestors.delete(cur);
      }
    }

    await walk(topNames, realRoot, '', false);
    entries.sort((a, b) => {
      if (a.relativePath < b.relativePath) return -1;
      return a.relativePath > b.relativePath ? 1 : 0;
    });
    return { entries, complete, errors };
  }

  function closeWatch() {
    if (!current) return;
    const entry = current;
    current = null;
    try {
      entry.watcher.close();
    } catch (err) {
      // Ignored: the watcher is already gone.
    }
  }

  function unwatch() {
    closeWatch();
  }

  function unwatchFolder(folderId) {
    const id = toId(folderId);
    if (current && id !== null && current.id === id) closeWatch();
  }

  function watch(folderId) {
    const { id, root } = rootFor(folderId);
    // The old watcher is closed first, so a late event from it sends nothing.
    closeWatch();
    const entry = { id, watcher: null };
    try {
      entry.watcher = fs.watch(root, { persistent: false, recursive: true }, () => {
        if (current === entry) send(EVENTS.DIRECTORY_CHANGED, { folderId: id });
      });
    } catch (err) {
      throw new AppError('watch_failed');
    }
    current = entry;
    entry.watcher.on('error', () => {
      if (current !== entry) return;
      closeWatch();
      send(EVENTS.DIRECTORY_WATCH_FAILED, { folderId: id });
    });
  }

  async function localFile(folderId, relPath) {
    const { root } = rootFor(folderId);
    if (!isUploadablePath(relPath)) throw new AppError('unsupported_path');
    let c;
    try {
      c = await confineStrict(root, relPath, { fs });
    } catch (err) {
      throw new AppError('read_failed');
    }
    if (c.error) throw new AppError(c.error);

    let st;
    try {
      st = await fs.promises.lstat(c.absPath);
    } catch (err) {
      if (err.code === 'ENOENT') throw new AppError('local_missing');
      if (err.code === 'ENOTDIR') throw new AppError('local_not_file');
      throw new AppError('read_failed');
    }
    if (!st.isFile()) throw new AppError('local_not_file');
    return c.absPath;
  }

  async function openFile(folderId, relPath) {
    const abs = await localFile(folderId, relPath);
    if (!isOpenableName(path.basename(abs))) throw new AppError('blocked_type');
    let real;
    try {
      real = await fs.promises.realpath(abs);
    } catch (err) {
      throw new AppError('read_failed');
    }
    // The check runs again on the real name, which covers Windows short names.
    if (!isOpenableName(path.basename(real))) throw new AppError('blocked_type');
    let result;
    try {
      result = await shell.openPath(real);
    } catch (err) {
      throw new AppError('open_failed');
    }
    // The text from openPath can hold a path, so it is never passed on.
    if (typeof result === 'string' && result !== '') throw new AppError('open_failed');
  }

  async function readPreview(folderId, relPath) {
    const abs = await localFile(folderId, relPath);
    let fh;
    try {
      fh = await fs.promises.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    } catch (err) {
      throw new AppError('read_failed');
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new AppError('local_not_file');
      if (st.size > MAX_LOCAL_PREVIEW_BYTES) throw new AppError('too_large', { size: st.size });
      const buf = new Uint8Array(st.size);
      let total = 0;
      while (total < st.size) {
        const { bytesRead } = await fh.read(buf, total, st.size - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      return buf.buffer.slice(0, total);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('read_failed');
    } finally {
      try {
        await fh.close();
      } catch (err) {
        // Ignored: the bytes are already read.
      }
    }
  }

  return { readDirectory, watch, unwatch, unwatchFolder, openFile, readPreview };
}

module.exports = { createLocalFiles, isOpenableName, MAX_LOCAL_PREVIEW_BYTES, MAX_LINKED_ENTRIES, OPENABLE_EXTENSIONS };
