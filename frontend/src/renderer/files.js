/**
 * File browser UI — the open folder, its backup statuses and its versions.
 *
 * Depends on:
 *   window.electronAPI  (readDirectory, getAppState, onDirectoryChange, onBackupProgress,
 *                        onSchedulerState, openFile, readFilePreview, readServerPreview,
 *                        restoreVersion, moveToCloudOnly, backupFolder, localStatus, setSkipFile,
 *                        openMedia, closeMedia, downloadAll, cancelDownload, getDownload,
 *                        onDownloadProgress)
 *   window.API          (getFile, deleteFile, deleteVersion, getBackupHistory)
 *   window.Dashboard    (show)
 *   window.UI           (toast)
 *
 * Exposes: window.Files = { show, hide, previewCloudFile, previewType,
 *   engineSummaryToast, getCurrent }
 *
 * Navigation model
 * ────────────────
 * Two independent interactions on directory rows:
 *   • Click the chevron toggle    → expand/collapse the folder inline (tree stays)
 *   • Click the folder name        → drill into the folder (view resets to that subtree)
 */

'use strict';

// ---- Pure / testable functions ------------------------------------------

/**
 * Map a filename to an emoji icon based on its extension.
 * Pure function — no DOM or IPC dependencies.
 * @param {string} filename
 * @returns {string}
 */
const PREVIEW_IMAGE_EXTS = new Set(['jpg','jpeg','png','gif','bmp','webp','svg','ico']);
const PREVIEW_VIDEO_EXTS = new Set(['mp4','m4v','mov']);
const PREVIEW_PDF_EXTS   = new Set(['pdf']);
const PREVIEW_TEXT_EXTS  = new Set([
  'txt','md','json','yaml','yml','toml','xml','html','css','js','ts','jsx','tsx',
  'go','py','rs','java','c','cpp','h','hpp','cs','sh','bash','zsh','rb','php',
  'swift','kt','vue','svelte','sql','graphql','prisma','proto','csv','log','env',
  'gitignore','dockerfile','makefile','ini','conf','cfg',
]);

/**
 * Returns 'image', 'video', 'pdf', 'text', or null for the given filename.
 * Pure function — no DOM or IPC dependencies.
 * @param {string} filename
 * @returns {'image'|'video'|'pdf'|'text'|null}
 */
function previewType(filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  if (PREVIEW_IMAGE_EXTS.has(ext)) return 'image';
  if (PREVIEW_VIDEO_EXTS.has(ext)) return 'video';
  if (PREVIEW_PDF_EXTS.has(ext))   return 'pdf';
  if (PREVIEW_TEXT_EXTS.has(ext))  return 'text';
  return null;
}

/** @param {string} filename @returns {boolean} */
function isHeicName(filename) {
  return /\.heic$/i.test(filename);
}

/**
 * The motion clip of a Live Photo still, in the Live folder beside it, or null.
 * The same rule as the web page (clipNames in its app.js).
 * @param {string} relPath  the still
 * @param {Object[]} entries  flat file list
 * @returns {Object|null}
 */
function findLiveClip(relPath, entries) {
  const slash = relPath.lastIndexOf('/');
  const name = relPath.slice(slash + 1);
  if (!/\.(jpe?g|heic)$/i.test(name)) return null;
  const liveDir = relPath.slice(0, slash + 1) + 'Live/';
  const lower = name.toLowerCase();
  for (const wanted of [lower + '.mov', lower.replace(/\.[^.]*$/, '') + '.mov']) {
    const clip = entries.find(function (e) {
      return !e.isDirectory && e.link !== true && e.relativePath.startsWith(liveDir)
        && e.relativePath.slice(liveDir.length).toLowerCase() === wanted;
    });
    if (clip) return clip;
  }
  return null;
}

function fileTypeIcon(filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  const images  = ['jpg','jpeg','png','gif','bmp','webp','svg','ico','tiff','heic','avif','raw'];
  const video   = ['mp4','mov','avi','mkv','webm','flv','wmv','m4v','3gp'];
  const audio   = ['mp3','wav','ogg','flac','aac','m4a','wma','opus'];
  const code    = ['js','ts','jsx','tsx','py','go','rs','java','c','cpp','h','hpp','cs','css',
                   'html','json','yaml','yml','toml','xml','sh','bash','zsh','rb','php','swift',
                   'kt','vue','svelte','md','sql','graphql','prisma','proto'];
  const archive = ['zip','tar','gz','bz2','xz','7z','rar','dmg','iso','pkg','deb','rpm'];
  const pdf     = ['pdf'];
  const doc     = ['doc','docx','xls','xlsx','ppt','pptx','odt','ods','odp','rtf','csv','numbers','pages','key'];
  const font    = ['ttf','otf','woff','woff2','eot'];
  const data    = ['db','sqlite','sqlite3','parquet','npy','pkl'];
  if (images.includes(ext))  return '🖼️';
  if (video.includes(ext))   return '🎬';
  if (audio.includes(ext))   return '🎵';
  if (pdf.includes(ext))     return '📕';
  if (archive.includes(ext)) return '📦';
  if (code.includes(ext))    return '💻';
  if (doc.includes(ext))     return '📃';
  if (font.includes(ext))    return '🔤';
  if (data.includes(ext))    return '🗄️';
  return '📄';
}

/**
 * Format a millisecond timestamp with the app's one absolute format.
 * Delegates to window.DateFormat.formatDateTime (date-format.js); the Jest
 * harnesses set window.DateFormat before this module loads. Returns '—'
 * for falsy or zero values.
 * @param {number} ms
 * @returns {string}
 */
function formatDate(ms) {
  return window.DateFormat.formatDateTime(ms);
}

/**
 * Human-readable label for a backup status string.
 * Pure function — no DOM or IPC dependencies.
 * @param {string|undefined} status
 * @returns {string}
 */
function formatBackupStatusLabel(status) {
  if (status === 'done')         return 'Backed up ✓';
  if (status === 'outdated')     return 'Changed since last backup';
  if (status === 'server_newer') return 'Newer version on the server';
  if (status === 'conflict')     return 'Changed on this PC and on the server';
  return 'Not backed up';
}

/** One toast for a BackupSummary (the JSDoc typedef in src/main/engine.js).
 *  @param {{state:string, complete:boolean, uploaded:number, linked:number,
 *           unchanged:number, dirsCreated:number, missing:number, inBinReadded:number,
 *           excluded:number,
 *           errors:{path:string,code:string}[], skipped:{path:string,reason:string}[],
 *           warning?:string, retryAfterMs?:number}} summary
 *  @returns {{message:string, type:'success'|'error'|'info'}|null} */
function engineSummaryToast(summary) {
  const s = summary || {};
  switch (s.state) {
    case 'folder_deleted':
      return { message: 'This folder was deleted forever on the server.', type: 'error' };
    case 'folder_in_bin':
      return {
        message: 'This folder is in the server bin. Restore it on the web page, or stop backing it up here.',
        type: 'info',
      };
    case 'unavailable':
      return { message: 'Folder is not available. Nothing was changed on the server.', type: 'error' };
    case 'auth_unavailable':
      return { message: 'The server cannot check your sign-in right now. Backups will retry.', type: 'info' };
    case 'server_unavailable':
      return { message: 'Could not reach the server. Try again later.', type: 'error' };
    case 'not_linked':
      return { message: 'This folder is not linked on this PC.', type: 'info' };
    case 'signed_out':
      return null;
    case 'done':
      break;
    default:
      return null;
  }

  if (s.warning === 'folder_empty') {
    return { message: 'Folder looks empty. Nothing was marked missing.', type: 'info' };
  }

  const errors = Array.isArray(s.errors) ? s.errors : [];
  const skipped = Array.isArray(s.skipped) ? s.skipped : [];
  const added = Number(s.added) || 0;
  const updated = Number(s.updated) || 0;
  const conflicts = Number(s.conflicts) || 0;
  const serverNewer = Number(s.serverNewer) || 0;
  const parts = [];
  if (added > 0) parts.push(added + ' added');
  if (updated > 0) parts.push(updated + ' updated');
  // Old callers and fixtures without added/updated keep the single uploaded count.
  if (added === 0 && updated === 0 && s.uploaded > 0) parts.push(s.uploaded + ' uploaded');
  if (s.dirsCreated > 0) {
    parts.push(s.dirsCreated + (s.dirsCreated === 1 ? ' folder added' : ' folders added'));
  }
  if (s.linked > 0) parts.push(s.linked + ' already on the server');
  if (s.unchanged > 0) parts.push(s.unchanged + ' unchanged');
  if (errors.length > 0) parts.push(errors.length + ' failed');
  if (skipped.length > 0) parts.push(skipped.length + ' skipped');
  if (s.excluded > 0) parts.push(s.excluded + ' excluded');
  if (conflicts > 0) {
    parts.push(conflicts + (conflicts === 1 ? ' file changed here and on the server' : ' files changed here and on the server'));
  }
  if (serverNewer > 0) {
    parts.push(serverNewer + (serverNewer === 1 ? ' newer version on the server' : ' newer versions on the server'));
  }

  if (s.inBinReadded > 0) {
    const sentence = s.inBinReadded
      + ' files or versions that are in the server bin were backed up again because '
      + "they are still on this PC. Delete them on this PC too if you don't want them.";
    return {
      message: (parts.length ? 'Backup: ' + parts.join(', ') + ' ' : '') + sentence,
      type: errors.length ? 'error' : 'info',
    };
  }

  if (parts.length === 0) return null;
  return {
    message: 'Backup: ' + parts.join(', '),
    type: errors.length ? 'error' : (conflicts > 0 || serverNewer > 0) ? 'info' : 'success',
  };
}

const PENDING_RESTORE_TEXT = 'It is not backed up yet — the next backup will retry.';

/** The toast for a successful restoreVersion result.
 *  @param {{status:'restored'|'already', preserved:boolean, uploaded?:boolean}} result
 *  @param {number} version  the version number (v<n>) the user clicked
 *  @returns {string} */
function restoreResultText(result, version) {
  const r = result || {};
  let text;
  if (r.status === 'already') {
    text = 'Local file already matches v' + version;
  } else if (r.preserved) {
    text = 'Restored v' + version + '. The previous local file was saved to the server first.';
  } else {
    text = 'Restored v' + version;
  }
  if (r.uploaded !== false) return text;
  // The preserved sentence already ends with a period; the others need one added.
  return text + (text.endsWith('.') ? ' ' : '. ') + PENDING_RESTORE_TEXT;
}

/** The toast for a successful download of a newer server version.
 *  @param {string} name
 *  @returns {string} */
function newerDownloadText(name) {
  return 'Downloaded the newer version: ' + name;
}

/** The toast for a conflict resolution chosen in the conflict modal.
 *  @param {'keep-local'|'use-server'} kind
 *  @param {{status?:string, version?:number, preserved?:boolean, uploaded?:boolean}} result
 *  @returns {string} */
function conflictResultText(kind, result) {
  const r = result || {};
  let text;
  if (kind === 'keep-local') {
    text = r.status === 'unchanged'
      ? 'The server already has this version'
      : "Uploaded this PC's version as v" + r.version;
  } else {
    text = r.preserved
      ? 'The server version is now in this folder. The previous local file was saved on the server as a version.'
      : 'The server version is now in this folder.';
  }
  if (r.uploaded !== false) return text;
  return text + (text.endsWith('.') ? ' ' : '. ') + PENDING_RESTORE_TEXT;
}

/** Fixed toast text for an engine error code from a single-file action
 *  (restore, move-to-cloud-only, download, server preview, localStatus).
 *  @param {string} code
 *  @returns {string|null}  null for 'signed_out' (the caller checks the session) */
function actionErrorText(code) {
  switch (code) {
    case 'file_in_use':
      return 'Close the file in other programs and try again.';
    case 'preserve_failed':
      return 'Could not save the current local file first. Restore cancelled.';
    case 'local_changed':
      return 'The local file changed during the restore. Restore cancelled.';
    case 'symlink_target':
    case 'outside_root':
    case 'invalid_local_name':
    case 'local_not_file':
      return 'This path cannot be restored safely.';
    case 'root_unavailable':
    case 'unavailable':
      return 'Folder is not available.';
    case 'not_linked':
      return 'This folder is not linked on this PC.';
    case 'local_missing':
      return 'This file is no longer on this PC.';
    case 'version_not_found':
    case 'file_not_found':
      return 'Could not find this version on the server.';
    case 'download_failed':
      return 'Could not download this version.';
    case 'cancelled':
      return 'Download cancelled.';
    case 'folder_deleted':
      return 'This folder was deleted forever on the server.';
    case 'folder_in_bin':
      return 'This folder is in the server bin. Restore it on the web page, or stop backing it up here.';
    case 'auth_unavailable':
      return 'The server cannot check your sign-in right now. Backups will retry.';
    case 'server_unavailable':
      return 'Could not reach the server. Try again later.';
    case 'unsupported_path':
      return 'This file is not backed up by this app.';
    case 'excluded':
      return "This file is excluded by the folder's rules.";
    case 'skip_limit_reached':
      return 'Too many skipped files in this folder. Include some first.';
    case 'download_running':
      return 'A download is already running.';
    case 'name_clash':
      return 'A file with the same name, but different capital letters, is already there.';
    case 'version_conflict':
      return 'The file changed on the server. Open the folder to check it again.';
    case 'signed_out':
      return null;
    default:
      return 'Something went wrong. Try again.';
  }
}

/** Text for one file in the list of a download that failed.
 *  @param {string} code
 *  @returns {string} */
function downloadFailureText(code) {
  switch (code) {
    case 'name_clash':
      return actionErrorText(code);
    case 'excluded':
      return actionErrorText('excluded');
    case 'file_not_found':
    case 'version_not_found':
      return 'This file is no longer on the server.';
    case 'symlink_target':
    case 'outside_root':
    case 'invalid_local_name':
    case 'unsupported_path':
    case 'local_not_file':
      return 'This file cannot be saved here safely.';
    case 'local_changed':
      return 'The file changed on this PC during the download. It was not changed.';
    case 'file_in_use':
      return 'Close the file in other programs and try again.';
    default:
      return 'Could not download this file.';
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

/** The download modal summary sentence.
 *  @param {number} bytes
 *  @param {string} place
 *  @param {number} newerCount
 *  @returns {string} */
function downloadModalSummary(bytes, place, newerCount) {
  const head = formatSize(bytes) + ' into ' + place + '. ';
  if (!newerCount) return head + 'Files already on this PC are not changed.';
  return head + newerCount + (newerCount === 1
    ? ' newer file replaces the local copy only if it did not change here.'
    : ' newer files replace the local copies only if they did not change here.');
}

/**
 * #21 — Filter a tree's children to those whose name matches query (case-insensitive).
 * Folders that contain a matching descendant are included.
 * Pure function — no DOM or IPC dependencies.
 *
 * @param {Object} children  - map of name → { entry, children }
 * @param {string} query     - search string (empty = return all)
 * @returns {Object}         - filtered children map (same shape)
 */
function filterTree(children, query) {
  if (!query) return children;
  const q = query.toLowerCase();
  const result = {};
  for (const name of Object.keys(children)) {
    const node = children[name];
    const nameMatch = name.toLowerCase().includes(q);
    const kept = nameMatch ? node.children : filterTree(node.children, query);
    if (nameMatch || Object.keys(kept).length > 0) {
      result[name] = { entry: node.entry, children: kept };
    }
  }
  return result;
}

/**
 * #22 — Sort a children map's keys according to field and direction.
 * Directories always sort before files regardless of field.
 * Pure function — no DOM or IPC dependencies.
 *
 * @param {string[]}  keys      - array of names (keys of children)
 * @param {Object}    children  - map of name → { entry, children }
 * @param {'name'|'size'|'modified'} field
 * @param {'asc'|'desc'} dir
 * @returns {string[]}          - sorted array of keys
 */
function sortEntries(keys, children, field, dir) {
  const memo = new Map();
  return keys.slice().sort(function (a, b) {
    const aIsDir = children[a].entry ? children[a].entry.isDirectory : true;
    const bIsDir = children[b].entry ? children[b].entry.isDirectory : true;
    // Dirs always before files
    if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;

    let cmp = 0;
    if (field === 'size' || field === 'modified') {
      cmp = nodeTotals(children[a], memo)[field] - nodeTotals(children[b], memo)[field];
      if (cmp === 0) return a.localeCompare(b);
    } else {
      cmp = a.localeCompare(b);
    }
    return dir === 'desc' ? -cmp : cmp;
  });
}

/**
 * Size and date of a tree node. A file is its own; a folder is the sum of the
 * sizes and the newest date of the files below it. The folder's own entry is
 * a placeholder and is ignored.
 * Pure function — no DOM or IPC dependencies.
 *
 * @param {{entry:Object, children:Object}} node
 * @param {Map<Object,{size:number,modified:number}>} [memo]  keyed by node
 * @returns {{size:number, modified:number}}
 */
function nodeTotals(node, memo = new Map()) {
  if (memo.has(node)) return memo.get(node);
  let totals;
  if (node.entry && !node.entry.isDirectory) {
    totals = { size: node.entry.size || 0, modified: node.entry.modified || 0 };
  } else {
    totals = { size: 0, modified: 0 };
    for (const name of Object.keys(node.children || {})) {
      const t = nodeTotals(node.children[name], memo);
      totals.size += t.size;
      if (t.modified > totals.modified) totals.modified = t.modified;
    }
  }
  memo.set(node, totals);
  return totals;
}

/**
 * Folder entries for the parents of server-only files that have no local entry.
 * @param {Iterable<string>} cloudPaths  relative paths of server-only files
 * @param {Set<string>} localPaths       relative paths of local entries
 * @returns {{name:string, relativePath:string, isDirectory:true, isCloudOnly:true, size:0, modified:0}[]}
 */
function cloudOnlyDirEntries(cloudPaths, localPaths) {
  const files = new Set(cloudPaths);
  const dirs = new Map();
  for (const cloudPath of files) {
    const parts = cloudPath.split('/');
    let prefix = '';
    for (const part of parts.slice(0, -1)) {
      prefix = prefix ? prefix + '/' + part : part;
      if (localPaths.has(prefix) || files.has(prefix) || dirs.has(prefix)) continue;
      dirs.set(prefix, {
        name: part, relativePath: prefix, isDirectory: true, isCloudOnly: true, size: 0, modified: 0,
      });
    }
  }
  return Array.from(dirs.values());
}

if (typeof module !== 'undefined') {
  module.exports = { engineSummaryToast, restoreResultText, newerDownloadText, conflictResultText,
    actionErrorText, downloadFailureText, downloadModalSummary,
    formatDate, formatBackupStatusLabel, fileTypeIcon, previewType, isHeicName,
    findLiveClip, filterTree, sortEntries, nodeTotals, cloudOnlyDirEntries };
}

// ---- Browser / Electron UI ----------------------------------------------

(function () {

  if (typeof document === 'undefined' || typeof window === 'undefined' || window._testMode) return;

  const electronAPI = window.electronAPI;

  const WATCH_FAILED_TEXT = 'Watching one folder failed and will be retried — other folders keep backing up';
  const INCOMPLETE_TEXT = 'Some items could not be read. The list may be incomplete.';
  const HEIC_TEXT = 'This app cannot show HEIC photos.';
  const FOLDER_IN_BIN_TEXT =
    'This folder is in the server bin. Restore it on the web page, or stop backing it up here.';

  // Compare modal caps: each side, each del/add block, and the context fold.
  const COMPARE_MAX_LINES = 2000;
  const COMPARE_MAX_CHARS = 512 * 1024;
  const DIFF_BLOCK_ROWS = 300;
  const DIFF_CONTEXT_RUN = 3;

  // Stop reasons that have a sentence of their own below "Could not continue".
  const DOWNLOAD_STOP_REASONS = new Set(
    ['folder_in_bin', 'folder_deleted', 'not_linked', 'root_unavailable', 'auth_unavailable']);
  const DOWNLOAD_REFRESH_EVERY = 100;

  let currentFolderId = null;
  let currentFolderName = null;
  let currentPath = null;
  let _keyHandler = null;
  let currentCompare = null;

  // #21/#22 — Search and sort state
  let _searchQuery = '';
  let _sortField = 'name';   // 'name' | 'size' | 'modified'
  let _sortDir   = 'asc';    // 'asc'  | 'desc'

  // Full flat entry list from the most recent disk read.
  let allEntries = [];

  // Drill-down navigation stack: [{ name: string, relativePath: string }, …]
  let viewStack = [];

  // Which relative-paths are currently expanded inline (persisted across refreshes).
  const expandedPaths = new Set();

  // Per-file backup status. Keys are relativePath strings.
  const uploadStatus = new Map();

  // Server files that exist in the cloud but not locally, keyed by relativePath.
  const cloudOnlyFiles = new Map();

  // Newer server files that can replace the local copy safely, keyed by relativePath.
  const replaceableFiles = new Map();

  // True when the open folder should start the Download modal after its statuses load.
  let _openDownloadOnLoad = false;

  // Relative paths the user chose to keep out of folder backups.
  const skippedFiles = new Set();

  // Listing completeness for the incomplete banner.
  let _listingComplete = true;
  let _statusComplete = true;

  // A backup run is in flight for the open folder.
  let _backupInFlight = false;

  // Whether the statuses and the folder are readable. The download count needs both.
  let _statusesLoaded = false;
  let _folderUnavailable = false;

  // The one download job of the app, which can belong to another folder.
  let _job = null;
  let _jobUpdates = 0;
  let _jobStarting = false;
  // The folder of the start in progress, and the progress count when it began.
  let _startFolderId = null;
  let _startUpdates = 0;
  // A refused start, shown in the bar of its folder: { folderId, text }.
  let _notice = null;
  let _jobStopping = false;
  let _jobDismissed = false;
  let _jobRefreshStep = 0;

  // One save can raise a burst of fs.watch events; coalesce their status reload.
  let _statusReloadTimer = null;
  const STATUS_RELOAD_DEBOUNCE_MS = 150;

  function cancelStatusReload() {
    if (_statusReloadTimer) {
      clearTimeout(_statusReloadTimer);
      _statusReloadTimer = null;
    }
  }

  function scheduleStatusReload() {
    cancelStatusReload();
    _statusReloadTimer = setTimeout(function () {
      _statusReloadTimer = null;
      loadBackupStatuses();
    }, STATUS_RELOAD_DEBOUNCE_MS);
  }

  // The main-process scheduler watches every linked folder. Its terminal
  // states refresh the open folder's statuses; a watch failure is surfaced once.
  if (typeof electronAPI.onSchedulerState === 'function') {
    electronAPI.onSchedulerState(function (record) {
      if (!record) return;
      if (record.state === 'watch_failed') {
        window.UI.toast(WATCH_FAILED_TEXT, 'error');
        return;
      }
      if (record.folderId !== currentFolderId) return;
      if (record.state === 'done' || record.state === 'error' || record.state === 'paused') {
        scheduleStatusReload();
      }
    });
  }

  // Register the live-watch listener once at module startup.
  electronAPI.onDirectoryChange(function (data) {
    if (!currentFolderId || !data || data.folderId !== currentFolderId) return;
    // A list read for each downloaded file is too slow. The job refreshes the list itself.
    if (jobRunning() && _job.folderId === currentFolderId) return;
    refreshDirectory();
    // A local edit changes the file status too. One save can send many watch
    // events, so coalesce the status reload instead of calling the engine each time.
    scheduleStatusReload();
  });

  if (typeof electronAPI.onBackupProgress === 'function') {
    electronAPI.onBackupProgress(function (event) {
      if (!event || event.folderId !== currentFolderId || !_backupInFlight) return;
      const textEl = document.getElementById('backup-progress');
      const fillEl = document.getElementById('backup-progress-fill');
      if (event.phase === 'scanning') {
        if (textEl) textEl.textContent = 'Scanning…';
      } else if (event.phase === 'hashing' || event.phase === 'uploading') {
        if (textEl) textEl.textContent = event.done + ' / ' + event.total;
        if (fillEl && event.total > 0) fillEl.style.width = Math.round((event.done / event.total) * 100) + '%';
      }
    });
  }

  if (typeof electronAPI.onDownloadProgress === 'function') {
    electronAPI.onDownloadProgress(function (state) {
      if (!state) return;
      _jobUpdates += 1;
      setJob(state);
      if (state.folderId !== currentFolderId) return;
      const step = Math.floor((state.done + state.failed) / DOWNLOAD_REFRESH_EVERY);
      if (state.state !== 'running' || step > _jobRefreshStep) {
        _jobRefreshStep = step;
        // While the job runs, the status reload reads the list itself.
        if (state.state !== 'running') refreshDirectory();
        scheduleStatusReload();
      }
    });
  }

  // ---- Small DOM helpers ---------------------------------------------------

  // icons.js may be missing (older install); fall back to the glyph so the
  // browser still works.
  function setIconButton(btn, name, size, glyph) {
    if (window.Icons) return window.Icons.setButtonIcon(btn, name, size);
    btn.textContent = glyph;
    return btn;
  }

  function make(tag, text, attrs) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    for (const name of Object.keys(attrs || {})) node.setAttribute(name, attrs[name]);
    return node;
  }

  // Shared modal scaffold: overlay click and Escape close unless canClose says
  // no, Tab stays inside the card, and the caller adds the title/body/actions.
  function makeModal(opts) {
    const overlay = make('div', undefined, {
      id: opts.id,
      class: 'modal-overlay' + (opts.overlayClass ? ' ' + opts.overlayClass : ''),
    });
    const card = make('div', undefined, {
      class: 'modal-card' + (opts.cardClass ? ' ' + opts.cardClass : ''),
      role: 'dialog',
    });
    card.setAttribute('aria-modal', 'true');
    if (opts.labelledBy) card.setAttribute('aria-labelledby', opts.labelledBy);
    if (opts.label) card.setAttribute('aria-label', opts.label);

    function canClose() {
      return !opts.canClose || opts.canClose();
    }
    function close() {
      if (overlay._keyHandler) document.removeEventListener('keydown', overlay._keyHandler);
      overlay.remove();
    }
    overlay._close = close;
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay && canClose()) close();
    });
    overlay._keyHandler = function (e) {
      if (e.key === 'Escape') {
        if (canClose()) close();
        return;
      }
      if (e.key === 'Tab') {
        const focusable = Array.from(card.querySelectorAll(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        )).filter(function (el) { return !el.disabled; });
        if (focusable.length === 0) { e.preventDefault(); return; }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault(); first.focus();
        }
      }
    };
    document.addEventListener('keydown', overlay._keyHandler);
    return { overlay: overlay, card: card, close: close };
  }

  // ---- Public interface ---------------------------------------------------

  async function show(folderId, folderPath, folderName, options = {}) {
    // A pending status reload for the previous folder must not paint over this one.
    cancelStatusReload();
    currentFolderId = folderId;
    currentPath = folderPath;
    currentFolderName = folderName || null;
    _openDownloadOnLoad = Boolean(options.download === true);
    viewStack = [];
    expandedPaths.clear();
    uploadStatus.clear();
    cloudOnlyFiles.clear();
    replaceableFiles.clear();
    skippedFiles.clear();
    _searchQuery = '';
    _sortField = 'name';
    _sortDir = 'asc';
    _listingComplete = true;
    _statusComplete = true;
    _backupInFlight = false;
    _statusesLoaded = false;
    _folderUnavailable = false;
    _job = null;
    closeDownloadModal();

    const el = document.getElementById('file-browser');
    el.classList.remove('hidden');
    renderScaffold(el);
    setBackupButtonEnabled(true);

    _keyHandler = function (e) {
      if (document.getElementById('download-modal')) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        const btn = document.getElementById('backup-now-btn');
        if (btn && !btn.disabled) btn.click();
      }
      // #21/#30 — '/' focuses search box
      if (e.key === '/') {
        e.preventDefault();
        const searchInput = document.getElementById('file-search-input');
        if (searchInput) searchInput.focus();
      }
    };
    document.addEventListener('keydown', _keyHandler);

    loadDownload();
    const listed = await refreshDirectory();
    if (listed) loadBackupStatuses();
  }

  function hide() {
    cancelStatusReload();
    if (_keyHandler) {
      document.removeEventListener('keydown', _keyHandler);
      _keyHandler = null;
    }
    const el = document.getElementById('file-browser');
    el.classList.add('hidden');
    el.innerHTML = '';
    currentFolderId = null;
    currentPath = null;
    currentFolderName = null;
    allEntries = [];
    viewStack = [];
    expandedPaths.clear();
    uploadStatus.clear();
    cloudOnlyFiles.clear();
    replaceableFiles.clear();
    _openDownloadOnLoad = false;
    skippedFiles.clear();
    _searchQuery = '';
    _sortField = 'name';
    _sortDir = 'asc';
    _listingComplete = true;
    _statusComplete = true;
    _backupInFlight = false;
    closeMetadataModal();
    closePreviewModal();
    closeCompareModal();
    closeConflictModal();
    closeDownloadModal();
  }

  // ---- Scaffold -----------------------------------------------------------

  function renderScaffold(el) {
    el.className = 'app-view file-browser';
    el.textContent = '';

    const card = make('div', undefined, { class: 'card' });

    const track = make('div', undefined, { class: 'backup-progress-track' });
    track.appendChild(make('div', undefined, { id: 'backup-progress-fill', class: 'backup-progress-fill' }));
    card.appendChild(track);

    const header = make('div', undefined, { class: 'view-header file-browser-header' });
    const allBtn = make('button', 'All Folders', { id: 'all-folders-btn', class: 'view-back-btn' });
    allBtn.addEventListener('click', function () {
      hide();
      window.Dashboard.show();
    });
    header.appendChild(allBtn);

    const breadcrumb = make('div', undefined, { id: 'breadcrumb', class: 'breadcrumb-area' });
    breadcrumb.appendChild(make('h2', 'Local Folder', { class: 'view-title' }));
    header.appendChild(breadcrumb);

    const actions = make('div', undefined, { class: 'file-browser-actions' });
    actions.appendChild(make('span', undefined, {
      id: 'backup-progress', class: 'backup-progress',
    }));
    actions.lastChild.setAttribute('aria-live', 'polite');
    const downloadBtn = make('button', undefined, {
      id: 'download-all-btn', class: 'hidden', type: 'button',
    });
    downloadBtn.addEventListener('click', function () { downloadAll(); });
    actions.appendChild(downloadBtn);
    const backupBtn = make('button', 'Backup Now', {
      id: 'backup-now-btn', title: 'Backup now (B)',
    });
    backupBtn.disabled = true;
    backupBtn.addEventListener('click', function () { backupNow(); });
    actions.appendChild(backupBtn);
    header.appendChild(actions);
    card.appendChild(header);

    const controls = make('div', undefined, { class: 'file-browser-controls' });
    const searchWrap = make('div', undefined, { class: 'file-search-wrap' });
    const searchInput = make('input', undefined, {
      id: 'file-search-input', class: 'file-search-input', type: 'search',
      placeholder: 'Search files… (/)', autocomplete: 'off',
    });
    searchInput.setAttribute('aria-label', 'Filter files');
    const clearBtn = make('button', undefined, {
      id: 'file-search-clear', class: 'file-search-clear hidden', type: 'button',
    });
    clearBtn.setAttribute('aria-label', 'Clear search');
    setIconButton(clearBtn, 'x', 'md', '×');
    searchWrap.appendChild(searchInput);
    searchWrap.appendChild(clearBtn);
    controls.appendChild(searchWrap);

    const sortSelect = make('select', undefined, { id: 'file-sort-select', class: 'file-sort-select' });
    sortSelect.setAttribute('aria-label', 'Sort by');
    for (const [value, label] of [['name', 'Name'], ['size', 'Size'], ['modified', 'Modified']]) {
      const opt = make('option', label, { value });
      sortSelect.appendChild(opt);
    }
    sortSelect.value = _sortField;
    controls.appendChild(sortSelect);

    const sortDirBtn = make('button', _sortDir === 'asc' ? 'Asc' : 'Desc', {
      id: 'file-sort-dir-btn', class: 'file-sort-dir-btn', type: 'button',
      title: 'Toggle sort direction',
    });
    controls.appendChild(sortDirBtn);
    card.appendChild(controls);

    const banner = make('div', INCOMPLETE_TEXT, {
      id: 'incomplete-banner', class: 'incomplete-banner hidden',
    });
    card.appendChild(banner);

    card.appendChild(make('div', undefined, { id: 'download-bar', class: 'download-bar hidden' }));

    const list = make('ul', undefined, { id: 'file-list', class: 'file-list' });
    list.appendChild(buildSkeletonRows(6));
    card.appendChild(list);

    el.appendChild(card);

    searchInput.addEventListener('input', function () {
      _searchQuery = searchInput.value;
      clearBtn.classList.toggle('hidden', !_searchQuery);
      renderView();
    });
    clearBtn.addEventListener('click', function () {
      searchInput.value = '';
      _searchQuery = '';
      clearBtn.classList.add('hidden');
      searchInput.focus();
      renderView();
    });
    sortSelect.addEventListener('change', function () {
      _sortField = sortSelect.value;
      renderView();
    });
    sortDirBtn.addEventListener('click', function () {
      _sortDir = _sortDir === 'asc' ? 'desc' : 'asc';
      sortDirBtn.textContent = _sortDir === 'asc' ? 'Asc' : 'Desc';
      renderView();
    });
  }

  function buildSkeletonRows(count) {
    const widths = [55, 70, 45, 80, 60, 50];
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const li = make('li', undefined, { class: 'skeleton-row list-row grid-span' });
      li.appendChild(make('span', undefined, { class: 'skeleton skeleton-icon' }));
      const line = make('span', undefined, { class: 'skeleton skeleton-line' });
      line.style.maxWidth = widths[i % widths.length] + '%';
      li.appendChild(line);
      li.appendChild(make('span', undefined, { class: 'skeleton skeleton-short skeleton-right' }));
      fragment.appendChild(li);
    }
    return fragment;
  }

  function setBackupButtonEnabled(enabled) {
    const btn = document.getElementById('backup-now-btn');
    if (btn) btn.disabled = !enabled;
  }

  // ---- Data loading -------------------------------------------------------

  /**
   * Read the folder from disk and render it.
   * @returns {Promise<boolean>}  true when the listing rendered, false on an error state.
   */
  async function refreshDirectory() {
    if (!currentFolderId) return false;
    let r;
    try {
      r = await electronAPI.readDirectory(currentFolderId);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }

    if (!r || !r.ok) {
      renderFolderUnavailable();
      return false;
    }

    _folderUnavailable = false;
    // A download in progress is not one of the user's files. Same name as TEMP_MARK in main/paths.js.
    allEntries = (Array.isArray(r.data && r.data.entries) ? r.data.entries : [])
      .filter((e) => !/\.cbtmp-[0-9a-f]{8}$/.test(e.name));
    _listingComplete = !(r.data && r.data.complete === false);
    renderView();
    return true;
  }

  function renderFolderUnavailable() {
    _folderUnavailable = true;
    updateDownloadButton();
    const listEl = document.getElementById('file-list');
    if (!listEl) return;
    listEl.textContent = '';
    const li = make('li', undefined, { class: 'file-item file-empty list-row grid-span' });
    li.appendChild(make('span', 'Folder is not available.', { class: 'file-list-error-msg' }));
    const retry = make('button', 'Retry');
    retry.addEventListener('click', async function () {
      const listed = await refreshDirectory();
      if (listed) loadBackupStatuses();
    });
    li.appendChild(retry);
    listEl.appendChild(li);
  }

  async function loadBackupStatuses() {
    const folderId = currentFolderId;
    if (!folderId) return;
    replaceableFiles.clear();
    const duringJob = jobRunning() && _job.folderId === folderId;
    let r;
    try {
      r = await electronAPI.localStatus(folderId);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }

    // The user can open another folder while the status request is in flight.
    // Drop the result so it cannot paint or toast over the folder open now.
    if (currentFolderId !== folderId) return;

    if (!r || !r.ok) {
      _openDownloadOnLoad = false;
      const code = (r && r.error && r.error.code) || 'internal_error';
      if (code === 'signed_out') {
        window.Auth.checkSession();
        return;
      }
      if (code === 'folder_deleted') {
        window.UI.toast(actionErrorText('folder_deleted'), 'error');
        hide();
        window.Dashboard.show();
        return;
      }
      if (code === 'folder_in_bin') {
        window.UI.toast(actionErrorText('folder_in_bin'), 'info');
        setBackupButtonEnabled(false);
        _statusesLoaded = false;
        updateDownloadButton();
        return;
      }
      window.UI.toast('Could not load backup status', 'error');
      return;
    }

    const data = r.data || {};
    if (data.rootOk === false) {
      _openDownloadOnLoad = false;
      _statusComplete = false;
      renderFolderUnavailable();
      return;
    }

    // During a job the list is old. New statuses over an old list drop the downloaded files,
    // and a folder can then read as backed up. Read the list again, after the statuses.
    if (duringJob || (jobRunning() && _job.folderId === folderId)) {
      const listed = await refreshDirectory();
      if (!listed || currentFolderId !== folderId) return;
    }

    uploadStatus.clear();
    for (const s of (data.statuses || [])) uploadStatus.set(s.path, s.status);
    cloudOnlyFiles.clear();
    for (const f of (data.cloudOnly || [])) cloudOnlyFiles.set(f.path, f);
    replaceableFiles.clear();
    for (const f of (data.replaceable || [])) replaceableFiles.set(f.path, f);
    skippedFiles.clear();
    for (const p of (data.skippedPaths || [])) skippedFiles.add(p);
    _statusComplete = !(data.complete === false);
    _statusesLoaded = true;
    _folderUnavailable = false;
    renderView();
    if (_openDownloadOnLoad) {
      _openDownloadOnLoad = false;
      if (downloadableBelow(viewPrefix()).length === 0) {
        window.UI.toast('No files can be downloaded safely.', 'info');
      } else {
        downloadAll();
      }
    }
  }

  // ---- Download a whole folder --------------------------------------------

  function jobRunning() {
    return Boolean(_job) && _job.state === 'running';
  }

  function viewPrefix() {
    return viewStack.length ? viewStack[viewStack.length - 1].relativePath : '';
  }

  function belowFiles(map, prefix) {
    const files = [];
    for (const [relPath, f] of map) {
      if (prefix === '' || relPath.startsWith(prefix + '/')) files.push(f);
    }
    return files;
  }

  function downloadableBelow(prefix) {
    return belowFiles(cloudOnlyFiles, prefix).concat(belowFiles(replaceableFiles, prefix));
  }

  function fileCount(n) {
    return new Intl.NumberFormat().format(n) + (n === 1 ? ' file' : ' files');
  }

  function updateDownloadButton() {
    const btn = document.getElementById('download-all-btn');
    if (!btn) return;
    const n = _statusesLoaded && !_folderUnavailable ? downloadableBelow(viewPrefix()).length : 0;
    btn.classList.toggle('hidden', n === 0);
    btn.textContent = 'Download ' + fileCount(n);
    btn.disabled = _jobStarting || jobRunning();
  }

  function setJob(state) {
    _job = state;
    if (state && state.state === 'running') _jobDismissed = false;
    else if (!_jobStarting) _jobStopping = false;
    updateDownloadButton();
    renderDownloadBar();
  }

  async function loadDownload() {
    const folderId = currentFolderId;
    const updates = _jobUpdates;
    let r;
    try {
      r = await electronAPI.getDownload();
    } catch {
      return;
    }
    // A progress event that arrived meanwhile is newer than this answer.
    if (currentFolderId !== folderId || updates !== _jobUpdates || !r || !r.ok) return;
    const state = r.data || null;
    _jobRefreshStep = state ? Math.floor((state.done + state.failed) / DOWNLOAD_REFRESH_EVERY) : 0;
    setJob(state);
  }

  // The folder as this PC writes it, with one kind of slash.
  function placeText(root, prefix) {
    const windows = /^([A-Za-z]:|\\\\)/.test(root);
    const sep = windows ? '\\' : '/';
    const base = windows ? root.replace(/\//g, sep) : root;
    if (!prefix) return base;
    return (base.endsWith(sep) ? base : base + sep) + prefix.split('/').join(sep);
  }

  function closeDownloadModal() {
    const modal = document.getElementById('download-modal');
    if (modal) modal._close();
  }

  /** @returns {{overlay:HTMLElement, close:Function, fill:(files:{path:string,size:number,replace?:true}[])=>void}} */
  function openDownloadModal(folderId, prefix) {
    closeDownloadModal();
    const modal = makeModal({
      id: 'download-modal',
      cardClass: 'download-card',
      labelledBy: 'download-modal-title',
    });
    const overlay = modal.overlay;
    const card = modal.card;
    const close = modal.close;

    const header = make('div', undefined, { class: 'modal-header' });
    const title = make('h3', 'Download files', { class: 'modal-title', id: 'download-modal-title' });
    header.appendChild(title);

    const head = make('div', undefined, { class: 'download-head' });
    const summary = make('p',
      'Reading the list of files… A running backup of this folder finishes first.',
      { class: 'download-summary' });
    head.appendChild(summary);
    const searchWrap = make('div', undefined, { class: 'file-search-wrap' });
    const input = make('input', undefined, {
      id: 'download-search', class: 'file-search-input', type: 'search',
      placeholder: 'Search files…', autocomplete: 'off',
    });
    input.setAttribute('aria-label', 'Search the files to download');
    // The first Escape clears the text, the next one closes.
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && input.value) e.stopPropagation();
    });
    const clearBtn = make('button', undefined, {
      id: 'download-search-clear', class: 'file-search-clear hidden', type: 'button',
    });
    clearBtn.setAttribute('aria-label', 'Clear search');
    setIconButton(clearBtn, 'x', 'md', '×');
    input.addEventListener('input', function () {
      clearBtn.classList.toggle('hidden', !input.value);
    });
    clearBtn.addEventListener('click', function () {
      input.value = '';
      input.focus();
      // The listeners hide this button and filter the list again.
      input.dispatchEvent(new Event('input'));
    });
    searchWrap.appendChild(input);
    searchWrap.appendChild(clearBtn);
    head.appendChild(searchWrap);
    const shown = make('p', undefined, { class: 'download-shown hidden' });
    shown.setAttribute('aria-live', 'polite');
    head.appendChild(shown);

    const body = make('div', undefined, { class: 'modal-body' });
    const empty = make('p', 'No files match your search.', { class: 'file-search-empty hidden' });
    const list = make('ul', undefined, { class: 'download-list' });
    body.appendChild(empty);
    body.appendChild(list);

    const actions = make('div', undefined, { class: 'modal-actions' });
    const confirmBtn = make('button', 'Download', {
      class: 'modal-action-btn modal-action-download download-confirm-btn',
    });
    confirmBtn.disabled = true;
    const cancelBtn = make('button', 'Cancel', { class: 'modal-action-btn modal-close' });
    cancelBtn.addEventListener('click', close);
    actions.appendChild(confirmBtn);
    actions.appendChild(cancelBtn);

    card.appendChild(header);
    // In a short window this wrapper scrolls, so the summary does not crowd out the list.
    const scroll = make('div', undefined, { class: 'download-scroll' });
    scroll.appendChild(head);
    scroll.appendChild(body);
    card.appendChild(scroll);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    requestAnimationFrame(function () {
      overlay.classList.add('modal-visible');
      input.focus();
    });

    function fill(files) {
      const cut = prefix ? prefix.length + 1 : 0;
      const total = files.length;
      const bytes = files.reduce(function (sum, f) { return sum + f.size; }, 0);
      const newerCount = files.filter(function (f) { return f.replace === true; }).length;
      title.textContent = 'Download ' + fileCount(total) + '?';
      summary.textContent = downloadModalSummary(bytes, placeText(currentPath, prefix), newerCount);

      const fragment = document.createDocumentFragment();
      const rows = files.map(function (f) {
        const name = f.path.slice(cut);
        const li = make('li');
        const nameWrap = make('span', undefined, { class: 'download-row-name' });
        nameWrap.appendChild(make('span', name, { class: 'download-name' }));
        if (f.replace === true) {
          nameWrap.appendChild(make('span', 'Newer on server', { class: 'download-tag' }));
        }
        li.appendChild(nameWrap);
        li.appendChild(make('span', formatSize(f.size), { class: 'download-size' }));
        fragment.appendChild(li);
        return { li: li, key: name.toLowerCase() };
      });
      list.appendChild(fragment);

      function apply() {
        const q = input.value.toLowerCase();
        let n = 0;
        for (const row of rows) {
          const match = row.key.includes(q);
          row.li.classList.toggle('hidden', !match);
          if (match) n += 1;
        }
        empty.classList.toggle('hidden', n !== 0);
        shown.classList.toggle('hidden', !q);
        shown.textContent = q
          ? 'Showing ' + n + ' of ' + fileCount(total) + '. Download gets all ' + fileCount(total) + '.'
          : '';
      }
      input.addEventListener('input', apply);
      // The user can type while the list loads.
      apply();

      confirmBtn.textContent = 'Download ' + fileCount(total);
      confirmBtn.disabled = false;
      confirmBtn.addEventListener('click', function () {
        close();
        startDownload(folderId, prefix);
      });
    }

    return { overlay: overlay, close: close, fill: fill };
  }

  /** Calls main for a download. `settle(ok)` runs first; false means nobody waits for the answer.
   *  A failure is reported here. Returns the answer, or null. */
  async function callDownload(call, settle) {
    let r;
    try {
      r = await call();
    } catch {
      r = null;
    }
    const ok = Boolean(r && r.ok);
    if (!settle(ok)) return null;
    if (ok) return r;
    const code = (r && r.error && r.error.code) || 'internal_error';
    if (code === 'signed_out') window.Auth.checkSession();
    else window.UI.toast(actionErrorText(code), 'error');
    return null;
  }

  async function downloadAll() {
    const folderId = currentFolderId;
    if (!folderId || _jobStarting || jobRunning()) return;
    const prefix = viewPrefix();
    if (downloadableBelow(prefix).length === 0) return;
    const dialog = openDownloadModal(folderId, prefix);
    const r = await callDownload(() => electronAPI.downloadList(folderId, prefix), function (ok) {
      // Cancel, Escape or a folder change closed this dialog.
      if (!dialog.overlay.isConnected) return false;
      if (!ok) dialog.close();
      return true;
    });
    if (!r) return;
    const files = (r.data && r.data.files) || [];
    if (files.length === 0) {
      dialog.close();
      window.UI.toast('No files to download.', 'info');
      loadBackupStatuses();
      return;
    }
    dialog.fill(files);
  }

  async function startDownload(folderId, prefix) {
    if (currentFolderId !== folderId || _jobStarting || jobRunning()) return;

    _jobStarting = true;
    _startFolderId = folderId;
    _startUpdates = _jobUpdates;
    _jobStopping = false;
    _job = null;
    _notice = null;
    updateDownloadButton();
    renderDownloadBar();
    const updates = _jobUpdates;
    const r = await callDownload(() => electronAPI.downloadAll(folderId, prefix), function () {
      _jobStarting = false;
      updateDownloadButton();
      renderDownloadBar();
      return true;
    });
    if (!r) return;
    const data = r.data || {};
    if (data.started) {
      _jobDismissed = false;
      // A fast job can report progress before this answer arrives.
      if (updates === _jobUpdates) {
        _jobRefreshStep = 0;
        setJob(data.state);
      } else {
        renderDownloadBar();
      }
      return;
    }
    if (data.reason === 'not_enough_space') {
      _notice = {
        folderId,
        text: 'Not enough space on this disk: ' + formatSize(data.need) + ' needed, '
          + formatSize(data.free) + ' free. Nothing was downloaded.',
      };
      renderDownloadBar();
      return;
    }
    if (folderId === currentFolderId) loadBackupStatuses();
  }

  function cancelDownload() {
    _jobStopping = true;
    renderDownloadBar();
    electronAPI.cancelDownload();
  }

  function downloadEndText(job) {
    const count = job.done + ' of ' + job.total + ' downloaded.';
    if (job.state === 'done') {
      if (job.failed === 0) return 'Downloaded ' + fileCount(job.done) + '.';
      return 'Downloaded ' + job.done + ' of ' + fileCount(job.total) + '. '
        + job.failed + ' could not be downloaded.';
    }
    if (job.state === 'cancelled') return 'Cancelled. ' + count;
    if (job.state === 'disk_full') return 'The disk is full. ' + count + ' Free some space, then download again.';
    let why = DOWNLOAD_STOP_REASONS.has(job.reason) ? ' ' + actionErrorText(job.reason) : '';
    if (job.reason === 'too_many_errors') {
      why = ' Several files failed in a row. Check your connection, then download again.';
    }
    return 'Could not continue. ' + count + why;
  }

  // What the bar of the open folder shows, or null for no bar.
  function downloadBarModel() {
    const starting = _jobStarting && _jobUpdates === _startUpdates;
    const running = jobRunning();
    const job = _job;
    if (starting || running) {
      const here = (starting ? _startFolderId : job.folderId) === currentFolderId;
      let text;
      if (_jobStopping) {
        text = starting ? 'Cancelling…' : 'Stopping…';
      } else if (!here) {
        text = 'A download is running in another folder.';
      } else if (starting) {
        text = 'Getting ready…';
      } else {
        text = 'Downloading ' + Math.min(job.done + job.failed + 1, job.total) + ' of ' + job.total
          + ' · ' + formatSize(job.bytesDone) + ' of ' + formatSize(job.bytesTotal);
      }
      const phase = _jobStopping ? 'stopping' : (starting ? 'starting' : 'running');
      return { view: phase + (here ? '' : '-elsewhere'), text, active: true };
    }
    if (_notice && _notice.folderId === currentFolderId) return { view: 'notice', text: _notice.text };
    if (!job || job.folderId !== currentFolderId || _jobDismissed) return null;
    return { view: 'end', text: downloadEndText(job), job };
  }

  function renderDownloadBar() {
    const bar = document.getElementById('download-bar');
    if (!bar) return;
    const model = downloadBarModel();
    if (!model) {
      bar.classList.add('hidden');
      bar.textContent = '';
      delete bar.dataset.view;
      return;
    }

    // A screen reader hears each change of state, not each file. Progress keeps the same
    // elements, so the focus stays on Cancel.
    const changed = bar.dataset.view !== model.view;
    bar.setAttribute('aria-live', changed || !model.active ? 'polite' : 'off');
    bar.classList.remove('hidden');
    if (!changed && model.active) {
      bar.querySelector('.download-bar-text').textContent = model.text;
      return;
    }

    bar.dataset.view = model.view;
    bar.textContent = '';
    bar.appendChild(make('span', model.text, { class: 'download-bar-text' }));
    const btn = make('button', model.active ? 'Cancel' : 'Dismiss', { type: 'button' });
    if (model.active) {
      btn.disabled = _jobStopping;
      btn.addEventListener('click', cancelDownload);
    } else {
      btn.addEventListener('click', function () {
        if (model.view === 'notice') _notice = null;
        else _jobDismissed = true;
        renderDownloadBar();
      });
    }
    bar.appendChild(btn);

    const job = model.job;
    if (job && job.failed > 0) {
      const details = make('details', undefined, { class: 'download-bar-failures' });
      // A finished job gives the count in its headline.
      details.appendChild(make('summary', job.state === 'done'
        ? 'Show failed files' : job.failed + ' could not be downloaded.'));
      const list = make('ul');
      for (const f of job.failures) {
        list.appendChild(make('li', f.path + ' — ' + downloadFailureText(f.code)));
      }
      if (job.failed > job.failures.length) {
        list.appendChild(make('li', 'and ' + (job.failed - job.failures.length) + ' more'));
      }
      details.appendChild(list);
      bar.appendChild(details);
    }
  }

  // ---- Backup -------------------------------------------------------------

  async function backupNow() {
    const folderId = currentFolderId;
    if (!folderId) return;

    const btn = document.getElementById('backup-now-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Backing up…'; }
    _backupInFlight = true;
    // The dashboard shows this run and keeps its failure.
    const dashboard = window.Dashboard || {};
    if (dashboard.beginBackup) dashboard.beginBackup(folderId);

    let r;
    try {
      r = await electronAPI.backupFolder(folderId);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }
    if (dashboard.endBackup) dashboard.endBackup(folderId, r);

    function finish(disabled) {
      if (folderId !== currentFolderId) return;
      _backupInFlight = false;
      if (btn) { btn.disabled = Boolean(disabled); btn.textContent = 'Backup Now'; }
    }

    if (!r || !r.ok) {
      const code = (r && r.error && r.error.code) || 'internal_error';
      if (code === 'signed_out') window.Auth.checkSession();
      else window.UI.toast(actionErrorText(code) || 'Backup failed.', 'error');
      finish(false);
      return;
    }

    const data = r.data || {};

    if (data.state === 'signed_out') {
      window.Auth.checkSession();
      finish(false);
      return;
    }
    if (data.state === 'folder_deleted') {
      window.UI.toast(actionErrorText('folder_deleted'), 'error');
      finish(false);
      if (folderId === currentFolderId) {
        hide();
        window.Dashboard.show();
      }
      return;
    }
    if (data.state === 'folder_in_bin') {
      window.UI.toast(actionErrorText('folder_in_bin'), 'info');
      finish(true);
      return;
    }

    const t = engineSummaryToast(data);

    if (data.state === 'done') {
      if (t) window.UI.toast(t.message, t.type);
      if ((data.errors || []).some(function (e) { return e.code === 'upload_507'; })) {
        window.UI.toast('Server storage is full. Empty the bin to free space.', 'error');
      }
      finish(false);
      loadBackupStatuses();
      return;
    }

    // unavailable / auth_unavailable / server_unavailable / not_linked
    if (t) window.UI.toast(t.message, t.type);
    finish(false);
  }

  // ---- View rendering -----------------------------------------------------

  function renderView() {
    renderBreadcrumb();
    updateIncompleteBanner();

    const listEl = document.getElementById('file-list');
    if (!listEl) return;

    try {
      _renderViewContent(listEl);
    } catch (err) {
      console.error('[Files] renderView error:', err);
      listEl.textContent = '';
      const li = make('li', undefined, { class: 'file-item file-empty list-row grid-span' });
      li.appendChild(make('span', 'Something went wrong rendering the file list', {
        class: 'file-list-error-msg',
      }));
      const retry = make('button', 'Retry');
      retry.addEventListener('click', function () { refreshDirectory(); });
      li.appendChild(retry);
      listEl.appendChild(li);
    }
    // After the list, which can move the view up from a folder that went away.
    updateDownloadButton();
  }

  function updateIncompleteBanner() {
    const el = document.getElementById('incomplete-banner');
    if (!el) return;
    el.textContent = INCOMPLETE_TEXT;
    el.classList.toggle('hidden', _listingComplete && _statusComplete);
  }

  // The local entries plus the cloud-only files.
  function combinedEntries() {
    const combined = allEntries.slice();
    const local = new Set(allEntries.map(function (e) { return e.relativePath; }));
    for (const [relPath, f] of cloudOnlyFiles) {
      if (!local.has(relPath)) {
        const parts = relPath.split('/');
        combined.push({
          name: parts[parts.length - 1],
          relativePath: relPath,
          isDirectory: false,
          size: f.current ? f.current.size : 0,
          modified: f.current ? f.current.mtime_ms : 0,
          isCloudOnly: true,
        });
      }
    }
    combined.push(...cloudOnlyDirEntries(cloudOnlyFiles.keys(), local));
    return combined;
  }

  // The files of the Live folders, by folder path plus lower-cased name.
  function liveIndexOf(entries) {
    const index = new Map();
    for (const e of entries) {
      const slash = e.relativePath.lastIndexOf('/') + 1;
      const dir = e.relativePath.slice(0, slash);
      if (dir !== 'Live/' && !dir.endsWith('/Live/')) continue;
      const key = dir + e.relativePath.slice(slash).toLowerCase();
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(e);
    }
    return index;
  }

  // Set only during a render: a scan of the full list for each row stalls a large folder.
  let _liveIndex = null;

  // findLiveClip gets only the entries that have one of its two clip names.
  function liveClipFor(entry) {
    if (entry.link) return null;
    const index = _liveIndex || liveIndexOf(combinedEntries());
    const relPath = entry.relativePath;
    const slash = relPath.lastIndexOf('/') + 1;
    const liveDir = relPath.slice(0, slash) + 'Live/';
    const lower = relPath.slice(slash).toLowerCase();
    const candidates = [lower, lower.replace(/\.[^.]*$/, '')]
      .flatMap(function (name) { return index.get(liveDir + name + '.mov') || []; });
    return findLiveClip(relPath, candidates);
  }

  function canPreview(entry) {
    return Boolean(entry) && !entry.link
      && (previewType(entry.name) !== null || (isHeicName(entry.name) && liveClipFor(entry) !== null));
  }

  function _renderViewContent(listEl) {
    const combined = combinedEntries();
    const tree = buildTree(combined);
    const viewNode = resolveViewNode(tree);
    const filteredChildren = filterTree(viewNode.children, _searchQuery);

    listEl.textContent = '';
    if (Object.keys(viewNode.children).length === 0) {
      listEl.appendChild(buildEmptyRow('Empty folder', 'No files here yet.'));
    } else if (_searchQuery && Object.keys(filteredChildren).length === 0) {
      const li = make('li', undefined, { class: 'file-item file-empty list-row grid-span' });
      li.appendChild(make('span', 'No files match "' + _searchQuery + '"', {
        class: 'file-search-empty',
      }));
      listEl.appendChild(li);
    } else {
      _liveIndex = liveIndexOf(combined);
      try {
        renderTree(listEl, filteredChildren, viewNode.children);
      } finally {
        _liveIndex = null;
      }
    }
  }

  function buildEmptyRow(title, body) {
    const li = make('li', undefined, { class: 'file-item file-empty file-item-empty-wrap list-row grid-span' });
    const wrap = make('div', undefined, { class: 'empty-state empty-state--compact' });
    wrap.appendChild(make('div', '📂', { class: 'empty-state-icon' }));
    wrap.appendChild(make('h3', title, { class: 'empty-state-title' }));
    wrap.appendChild(make('p', body, { class: 'empty-state-body' }));
    li.appendChild(wrap);
    return li;
  }

  function renderBreadcrumb() {
    const el = document.getElementById('breadcrumb');
    if (!el) return;
    el.textContent = '';

    if (!currentPath) {
      el.appendChild(make('h2', 'Local Folder', { class: 'view-title' }));
      return;
    }

    // The dashboard and activity name the folder "Documents"; the path's last
    // segment is only a fallback when the display name is unknown.
    const rootName = currentFolderName
      || currentPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'Root';

    const nav = make('nav', undefined, { class: 'breadcrumb' });
    nav.setAttribute('aria-label', 'Folder navigation');

    if (viewStack.length > 0) {
      const back = make('button', 'Back', {
        class: 'breadcrumb-back', 'aria-label': 'Go up one level',
      });
      back.addEventListener('click', function () { navigateTo(viewStack.length - 1); });
      nav.appendChild(back);
    }

    const rootBtn = make('button', rootName, {
      class: 'breadcrumb-seg breadcrumb-root' + (viewStack.length === 0 ? ' active' : ''),
      title: currentPath,
    });
    rootBtn.addEventListener('click', function () { navigateTo(0); });
    nav.appendChild(rootBtn);

    viewStack.forEach(function (seg, i) {
      nav.appendChild(make('span', '›', { class: 'breadcrumb-sep', 'aria-hidden': 'true' }));

      const segBtn = make('button', seg.name, {
        class: 'breadcrumb-seg' + (i === viewStack.length - 1 ? ' active' : ''),
        title: seg.name,
      });
      const depth = i + 1;
      segBtn.addEventListener('click', function () { navigateTo(depth); });
      nav.appendChild(segBtn);
    });

    el.appendChild(nav);
  }

  // ---- Navigation ---------------------------------------------------------

  function navigateInto(entry) {
    const parts = entry.relativePath.split('/');
    viewStack = [];
    let relPath = '';
    for (const part of parts) {
      relPath = relPath ? relPath + '/' + part : part;
      viewStack.push({ name: part, relativePath: relPath });
    }
    // The query belongs to the list that the user leaves.
    _searchQuery = '';
    const searchInput = document.getElementById('file-search-input');
    if (searchInput) searchInput.value = '';
    const clearBtn = document.getElementById('file-search-clear');
    if (clearBtn) clearBtn.classList.add('hidden');
    renderView();
  }

  function navigateTo(depth) {
    viewStack = viewStack.slice(0, depth);
    renderView();
  }

  function resolveViewNode(tree) {
    let node = tree;
    for (let i = 0; i < viewStack.length; i++) {
      const next = node.children[viewStack[i].name];
      // A server-only folder goes away with its last file.
      if (!next) {
        viewStack = viewStack.slice(0, i);
        renderBreadcrumb();
        break;
      }
      node = next;
    }
    return node;
  }

  // ---- Tree building and rendering ---------------------------------------

  function buildTree(entries) {
    const root = { children: {} };
    for (const e of entries) {
      const parts = e.relativePath.split('/');
      let node = root;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!node.children[part]) {
          node.children[part] = { entry: null, children: {} };
        }
        if (i === parts.length - 1) {
          node.children[part].entry = e;
        } else {
          node = node.children[part];
        }
      }
    }
    return root;
  }

  // `all` is `children` before the search filter: a folder status must count the hidden files.
  function renderTree(ul, children, all) {
    const keys = sortEntries(Object.keys(children), children, _sortField, _sortDir);

    for (const name of keys) {
      const node = children[name];
      const entry = node.entry;
      const isDir = entry ? entry.isDirectory : Object.keys(node.children).length > 0;
      const relPath = entry ? entry.relativePath : name;

      if (isDir) {
        ul.appendChild(buildDirectoryRow(name, entry, node, relPath, all[name]));
      } else {
        ul.appendChild(buildFileRow(name, entry, relPath));
      }
    }
  }

  // One status mark in its fixed-width slot. Unknown statuses show as not
  // backed up. The span is kept because its class carries the colour and its
  // aria-label carries every badge() selector.
  // `text` is the word drawn beside the mark; the mark's aria-label keeps the
  // longer sentence (folders pass their own through opts.label).
  const STATUS_VIEWS = {
    skipped: { icon: 'circle-slash', glyph: '⊘', className: 'skipped', label: 'Skipped', text: 'Skipped' },
    done: { icon: 'circle-check', glyph: '✓', className: 'done', label: 'Backed up', text: 'Backed up' },
    outdated: { icon: 'arrow-up', glyph: '↑', className: 'outdated', label: 'Local file has changed — backup outdated', text: 'Out of date' },
    server_newer: { icon: 'cloud-download', glyph: '↓', className: 'server-newer', label: 'A newer version is on the server', text: 'Newer on server' },
    conflict: { icon: 'alert-triangle', glyph: '⚠', className: 'conflict', label: 'Changed on this PC and on the server', text: 'Conflict' },
    new: { icon: 'circle', glyph: '○', className: 'local-only', label: 'Not backed up', text: 'Not backed up' },
  };

  // Cloud-only rows carry no mark; the word alone states what they are.
  const CLOUD_ONLY_STATUS_TEXT = 'Cloud only';

  function buildStatusSlot(status, opts = {}) {
    const view = STATUS_VIEWS[status] || STATUS_VIEWS.new;
    const statusEl = make('span', undefined, {
      class: 'backup-status ' + view.className,
      'aria-label': opts.label || view.label,
    });
    if (window.Icons) statusEl.appendChild(window.Icons.icon(view.icon, 'md'));
    else statusEl.textContent = view.glyph;
    // A status, not a control: nothing handles it, so it is a plain span
    // without a border and out of the tab order. It must not read as a button.
    const slot = make('span', undefined, { class: 'icon-slot' });
    slot.appendChild(statusEl);
    return slot;
  }

  /** The worded status beside the mark (grid column 1 of .file-actions). */
  function buildStatusText(status) {
    const view = STATUS_VIEWS[status] || STATUS_VIEWS.new;
    return make('span', view.text, { class: 'file-status-text ' + view.className });
  }

  // A skipped or unbackable entry is never uploaded, so it cannot make a
  // folder look unbacked. Statuses already exclude skipped paths.
  function isCounted(entry) {
    return !skippedFiles.has(entry.relativePath) && entry.link !== true && entry.neverBackedUp !== true;
  }

  function holdsFiles(node) {
    return Object.keys(node.children).some(function (name) {
      const child = node.children[name];
      const entry = child.entry;
      if (entry && (!entry.isDirectory || entry.isCloudOnly) && isCounted(entry)) return true;
      return holdsFiles(child);
    });
  }

  // A folder is only as backed up as its worst path, in the order conflict >
  // server_newer > new > outdated. A non-cloud child whose status is not in
  // the allow-list (done, outdated, server_newer, conflict) makes it new. The
  // walk is over the listed subtree, so a child the scan could not read has no
  // status and still makes it new. An empty folder falls back to its own dir
  // row, so it is done only once the server has that row.
  const FOLDER_STATUS_LABELS = {
    done: 'Folder backed up',
    outdated: 'Folder has changes not backed up',
    new: 'Folder not backed up yet',
    server_newer: 'Folder has a newer version on the server',
    conflict: 'Folder has a file changed here and on the server',
  };

  const FOLDER_CHILD_STATUSES = new Set(['done', 'outdated', 'server_newer', 'conflict']);

  function folderStatus(relPath, node) {
    let conflict = false;
    let serverNewer = false;
    let hasNew = false;
    let outdated = false;
    let hasContent = false;
    const stack = node ? [node] : [];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const name of Object.keys(cur.children)) {
        const child = cur.children[name];
        const entry = child.entry;
        if (entry) {
          const path = entry.relativePath;
          // A folder with files is judged by them: the server can hold the files and no folder
          // row. An incomplete list can hide a file, so the row still counts then.
          const byContents = entry.isDirectory && _listingComplete && _statusComplete && holdsFiles(child);
          if (isCounted(entry) && !byContents) {
            if (entry.isCloudOnly) {
              // Its bytes are on the server already.
              hasContent = true;
            } else {
              const status = uploadStatus.get(path);
              hasContent = true;
              if (!FOLDER_CHILD_STATUSES.has(status)) hasNew = true;
              else if (status === 'conflict') conflict = true;
              else if (status === 'server_newer') serverNewer = true;
              else if (status === 'outdated') outdated = true;
            }
          }
        }
        stack.push(child);
      }
    }
    if (!hasContent) {
      const own = uploadStatus.get(relPath);
      if (FOLDER_CHILD_STATUSES.has(own)) return own;
      return 'new';
    }
    if (conflict) return 'conflict';
    if (serverNewer) return 'server_newer';
    if (hasNew) return 'new';
    if (outdated) return 'outdated';
    return 'done';
  }

  function buildDirectoryRow(name, entry, node, relPath, fullNode) {
    const isOpen = expandedPaths.has(relPath);
    const li = make('li', undefined, { class: 'file-item is-dir list-row' });

    const toggle = make('button', undefined, {
      class: 'tree-toggle', 'aria-label': isOpen ? 'Collapse' : 'Expand',
    });
    setIconButton(toggle, isOpen ? 'chevron-down' : 'chevron-right', 'md', isOpen ? '▼' : '▶');
    li.appendChild(toggle);
    li.appendChild(make('span', '📁', { class: 'file-icon' }));

    const nameEl = make('span', name, { class: 'file-name folder-link', title: name + ' — click to open' });
    nameEl.addEventListener('click', function () {
      if (entry) navigateInto(entry);
    });
    if (entry) {
      // Same pattern as the file rows below: the name is a real tab stop,
      // and Enter/Space open the folder like a click does.
      nameEl.setAttribute('role', 'button');
      nameEl.setAttribute('tabindex', '0');
      nameEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigateInto(entry); }
      });
    }
    li.appendChild(nameEl);

    if (entry) {
      const actions = make('span', undefined, { class: 'file-actions' });
      if (entry.isCloudOnly) {
        actions.appendChild(make('span', CLOUD_ONLY_STATUS_TEXT, { class: 'file-status-text cloud-only' }));
      } else if (entry.link !== true && entry.neverBackedUp !== true) {
        // An ignored name (such as .git) is never backed up, so it gets no status slot.
        const status = folderStatus(relPath, fullNode);
        actions.appendChild(buildStatusText(status));
        actions.appendChild(buildStatusSlot(status, { label: FOLDER_STATUS_LABELS[status] }));
      }
      actions.appendChild(buildInfoButton(entry, fullNode));
      li.appendChild(actions);
    }

    const childUl = make('ul', undefined, {
      class: 'tree-children' + (isOpen ? '' : ' hidden'),
    });
    renderTree(childUl, node.children, fullNode.children);

    toggle.addEventListener('click', function () {
      const open = !childUl.classList.contains('hidden');
      childUl.classList.toggle('hidden', open);
      setIconButton(toggle, open ? 'chevron-right' : 'chevron-down', 'md', open ? '▶' : '▼');
      toggle.setAttribute('aria-label', open ? 'Expand' : 'Collapse');
      if (open) expandedPaths.delete(relPath);
      else expandedPaths.add(relPath);
    });

    const fragment = document.createDocumentFragment();
    fragment.appendChild(li);
    fragment.appendChild(childUl);
    return fragment;
  }

  function buildFileRow(name, entry, relPath) {
    const isCloudOnly = Boolean(entry && entry.isCloudOnly);
    const isLink = Boolean(entry && entry.link === true);
    const neverBackedUp = Boolean(entry && entry.neverBackedUp === true);
    const skipped = skippedFiles.has(relPath);
    const status = uploadStatus.get(relPath);
    const li = make('li', undefined, {
      'data-path': relPath,
      class: 'file-item list-row'
        + (isCloudOnly ? ' cloud-only' : '')
        + (status === 'outdated' ? ' outdated-file' : '')
        + (status === 'server_newer' ? ' newer-file' : '')
        + (status === 'conflict' ? ' conflict-file' : '')
        + (skipped ? ' skipped-file' : ''),
    });

    li.appendChild(make('span', undefined, { class: 'file-indent' }));
    li.appendChild(make('span', isLink ? '🔗' : fileTypeIcon(name), { class: 'file-icon' }));

    const nameEl = make('span', name, {
      class: 'file-name' + (!isCloudOnly && !isLink ? ' file-link' : ''),
    });
    const previewable = canPreview(entry);
    let hint = isCloudOnly
      ? (previewable ? name + ' — click to preview' : name + ' — cloud only')
      : isLink
        ? name + ' — link'
        : (previewable ? name + ' — click to preview' : name + ' — click to open');
    if (previewable && liveClipFor(entry)) hint = name + ' — Live Photo, click to preview';
    nameEl.setAttribute('title', hint);

    if (previewable) {
      nameEl.setAttribute('role', 'button');
      nameEl.setAttribute('tabindex', '0');
      const doOpen = function () { openPreviewModal(entry); };
      nameEl.addEventListener('click', doOpen);
      nameEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); doOpen(); }
      });
    } else if (entry && !isCloudOnly && !isLink) {
      nameEl.setAttribute('role', 'button');
      nameEl.setAttribute('tabindex', '0');
      const doOpen = function () { openLocalFile(entry); };
      nameEl.addEventListener('click', doOpen);
      nameEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); doOpen(); }
      });
    }

    li.appendChild(nameEl);
    li.appendChild(make('span', entry ? formatSize(entry.size) : '', { class: 'file-meta' }));

    const actions = make('span', undefined, { class: 'file-actions' });

    if (isCloudOnly) {
      // A skipped cloud-only row says so; the menu then offers Include.
      const statusEl = skipped
        ? buildStatusText('skipped')
        : make('span', CLOUD_ONLY_STATUS_TEXT, { class: 'file-status-text cloud-only' });
      actions.appendChild(statusEl);
      const dlBtn = make('button', undefined, {
        class: 'cloud-download-btn', title: 'Download from cloud',
      });
      setIconButton(dlBtn, 'cloud-download', 'md', '☁');
      dlBtn.addEventListener('click', function () {
        if (fileDownloads.has(downloadKey(currentFolderId, relPath))) cancelCloudDownload(relPath);
        else downloadCloudFile(relPath);
      });
      actions.appendChild(dlBtn);

      const delBtn = make('button', undefined, { class: 'cloud-delete-btn', title: 'Delete from cloud' });
      setIconButton(delBtn, 'trash', 'md', '🗑');
      delBtn.addEventListener('click', function () { deleteCloudBackup(relPath); });
      actions.appendChild(delBtn);
    } else if (!isLink) {
      actions.appendChild(buildStatusText(skipped ? 'skipped' : (status || 'new')));
      actions.appendChild(buildStatusSlot(skipped ? 'skipped' : (status || 'new')));

      if (status === 'server_newer') {
        const newerBtn = make('button', undefined, {
          class: 'newer-download-btn',
          title: 'Download newer version',
          'aria-label': 'Download newer version',
        });
        setIconButton(newerBtn, 'cloud-download', 'md', '↓');
        newerBtn.addEventListener('click', function () { downloadNewerFile(relPath); });
        actions.appendChild(newerBtn);
      } else if (status === 'conflict') {
        const resolveBtn = make('button', undefined, {
          class: 'conflict-resolve-btn',
          title: 'Resolve conflict',
          'aria-label': 'Resolve conflict',
        });
        if (window.Icons) resolveBtn.appendChild(window.Icons.icon('alert-triangle', 'sm'));
        else resolveBtn.appendChild(document.createTextNode('⚠'));
        resolveBtn.appendChild(make('span', 'Resolve…'));
        resolveBtn.addEventListener('click', function () { openConflictModal(entry); });
        actions.appendChild(resolveBtn);
      } else if (!neverBackedUp) {
        const archiveBtn = make('button', undefined, {
          class: 'cloud-archive-btn', title: 'Archive to cloud and remove local copy',
        });
        setIconButton(archiveBtn, 'cloud-upload', 'md', '☁');
        archiveBtn.addEventListener('click', function () { moveToCloudOnly(entry); });
        actions.appendChild(archiveBtn);
      }
    }

    actions.appendChild(buildInfoButton(entry));

    if (canPreview(entry)) {
      actions.appendChild(buildPreviewButton(entry));
    }
    li.appendChild(actions);
    if (isCloudOnly) paintDownloadRow(li, relPath);

    const hasMenu = entry && (isCloudOnly ? skipped : (!isLink && !neverBackedUp));
    if (hasMenu) {
      li.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        showFileContextMenu(e.clientX, e.clientY, entry);
      });
    }

    return li;
  }

  // ---- Context menu -------------------------------------------------------

  function showFileContextMenu(x, y, entry) {
    const existing = document.getElementById('file-context-menu');
    if (existing) existing.remove();

    const menu = make('div', undefined, { id: 'file-context-menu', class: 'context-menu' });
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';

    function closeMenu() {
      menu.remove();
      document.removeEventListener('mousedown', dismiss, true);
      document.removeEventListener('keydown', dismissKey, true);
    }

    const relPath = entry.relativePath;
    const skipped = skippedFiles.has(relPath);
    const status = uploadStatus.get(relPath);

    if (!entry.isCloudOnly || skipped) {
      const skipItem = make('button', skipped ? 'Include in backups' : 'Skip this file in backups',
        { class: 'context-menu-item' });
      skipItem.addEventListener('click', function () {
        closeMenu();
        toggleSkip(relPath, !skipped);
      });
      menu.appendChild(skipItem);
    }

    if (!entry.isCloudOnly && entry.link !== true) {
      if (status === 'server_newer') {
        const newerItem = make('button', 'Download newer version from server', {
          class: 'context-menu-item',
        });
        newerItem.addEventListener('click', function () {
          closeMenu();
          downloadNewerFile(relPath);
        });
        menu.appendChild(newerItem);
      } else if (status === 'conflict') {
        const resolveItem = make('button', 'Resolve conflict…', {
          class: 'context-menu-item',
        });
        resolveItem.addEventListener('click', function () {
          closeMenu();
          openConflictModal(entry);
        });
        menu.appendChild(resolveItem);
      }
    }

    if (entry.isCloudOnly || skipped || status === 'done' || status === 'outdated'
      || status === 'server_newer' || status === 'conflict') {
      const delItem = make('button', 'Delete cloud backup', {
        class: 'context-menu-item context-menu-item--danger',
      });
      delItem.addEventListener('click', function () {
        closeMenu();
        deleteCloudBackup(relPath);
      });
      menu.appendChild(delItem);
    }

    document.body.appendChild(menu);

    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) menu.style.left = (x - rect.width) + 'px';
    if (rect.bottom > window.innerHeight) menu.style.top = (y - rect.height) + 'px';

    function dismiss(e) {
      if (!menu.contains(e.target)) closeMenu();
    }
    function dismissKey(e) {
      if (e.key === 'Escape') closeMenu();
    }
    document.addEventListener('mousedown', dismiss, true);
    document.addEventListener('keydown', dismissKey, true);
  }

  // Saves the skip setting, then reloads the statuses so the rows reflect it.
  async function toggleSkip(relPath, skipped) {
    if (!currentFolderId) return;
    let r;
    try {
      r = await electronAPI.setSkipFile(currentFolderId, relPath, skipped);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }
    if (!r || !r.ok) {
      const code = (r && r.error && r.error.code) || 'internal_error';
      if (code === 'signed_out') {
        window.Auth.checkSession();
      } else {
        const text = code === 'skip_limit_reached' ? actionErrorText(code) : null;
        window.UI.toast(text || 'Could not save the skip setting.', 'error');
      }
      return;
    }
    await loadBackupStatuses();
  }

  // ---- Open a local file --------------------------------------------------

  async function openLocalFile(entry) {
    let r;
    try {
      r = await electronAPI.openFile(currentFolderId, entry.relativePath);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }
    if (r && r.ok) return;

    const code = (r && r.error && r.error.code) || 'internal_error';
    if (code === 'signed_out') { window.Auth.checkSession(); return; }

    const texts = {
      blocked_type: 'This app does not open this type of file. To open or run it, use your file manager.',
      symlink_target: 'This app does not work with links. Use your file manager.',
      local_missing: 'This file is no longer on this PC.',
      local_not_file: 'This path cannot be restored safely.',
      open_failed: 'Could not open the file.',
    };
    window.UI.toast(texts[code] || 'Something went wrong. Try again.', 'error');
  }

  // ---- Cloud archive (local → cloud only) ---------------------------------

  async function moveToCloudOnly(entry) {
    const name = (entry && entry.name) || (entry && entry.relativePath) || 'this file';
    if (!window.confirm('Remove "' + name + '" from this PC? It stays on the server '
      + 'and can be downloaded again.')) return;
    closeMetadataModal();
    let r;
    try {
      r = await electronAPI.moveToCloudOnly(currentFolderId, entry.relativePath);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }

    if (!r || !r.ok) {
      const code = (r && r.error && r.error.code) || 'internal_error';
      if (code === 'local_changed') {
        window.UI.toast('The file changed while uploading. It was kept on this PC.', 'error');
      } else if (code === 'signed_out') {
        window.Auth.checkSession();
      } else {
        window.UI.toast(actionErrorText(code), 'error');
      }
      return;
    }

    const listed = await refreshDirectory();
    if (listed) loadBackupStatuses();
    window.UI.toast('Archived to cloud: ' + entry.name, 'success');
  }

  // ---- Cloud download -----------------------------------------------------

  // Files that download now, as folderId + newline + path. A row drawn again reads this set.
  const fileDownloads = new Set();
  // When each download started, and which ones the user cancelled (until the call settles).
  const fileDownloadStart = new Map();
  const fileCancelling = new Set();
  // A double click on the icon must not cancel the download it just started.
  const CANCEL_GRACE_MS = 400;

  function downloadKey(folderId, relativePath) {
    return folderId + '\n' + relativePath;
  }

  // The row of a cloud-only file is either in its download look or in its Cancel look.
  function paintDownloadRow(li, relativePath) {
    const running = fileDownloads.has(downloadKey(currentFolderId, relativePath));
    const btn = li.querySelector('.cloud-download-btn, .cloud-cancel-btn');
    const status = li.querySelector('.file-status-text');
    const del = li.querySelector('.cloud-delete-btn');
    if (!btn || !status) return;
    if (running) {
      btn.className = 'cloud-cancel-btn';
      btn.setAttribute('title', 'Cancel download');
      btn.textContent = 'Cancel';
      const cancelling = fileCancelling.has(downloadKey(currentFolderId, relativePath));
      btn.disabled = cancelling;
      status.textContent = cancelling ? 'Cancelling…' : 'Downloading…';
    } else {
      btn.className = 'cloud-download-btn';
      btn.disabled = false;
      btn.setAttribute('title', 'Download from cloud');
      setIconButton(btn, 'cloud-download', 'md', '☁');
      status.textContent = skippedFiles.has(relativePath)
        ? STATUS_VIEWS.skipped.text : CLOUD_ONLY_STATUS_TEXT;
    }
    // The Cancel button takes the width of the delete slot as well.
    if (del) del.style.display = running ? 'none' : '';
  }

  function paintDownloadRows(relativePath) {
    const rows = document.querySelectorAll('li.file-item[data-path]');
    for (const li of rows) {
      if (li.getAttribute('data-path') === relativePath) paintDownloadRow(li, relativePath);
    }
  }

  async function cancelCloudDownload(relativePath) {
    const key = downloadKey(currentFolderId, relativePath);
    if (!fileDownloads.has(key) || fileCancelling.has(key)) return;
    if (Date.now() - (fileDownloadStart.get(key) || 0) < CANCEL_GRACE_MS) return;
    fileCancelling.add(key);
    paintDownloadRows(relativePath);
    try {
      await electronAPI.cancelRestore({ folderId: currentFolderId, path: relativePath });
    } catch {
      // The download ends by itself and shows its own result.
    }
  }

  // Guarded restore for downloads: binds the call to the folder it started in,
  // keeps one request per folder+path, and maps failures to the shared toasts.
  async function restoreWithGuard(relativePath, inFlight, hooks) {
    if (!currentFolderId) return null;
    const folderId = currentFolderId;
    const key = downloadKey(folderId, relativePath);
    if (inFlight.has(key)) return null;
    inFlight.add(key);
    if (hooks && hooks.onStart) hooks.onStart(folderId, key);
    let r;
    try {
      r = await electronAPI.restoreVersion({ folderId, path: relativePath });
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }
    if (hooks && hooks.onSettled) hooks.onSettled(folderId, key);
    else inFlight.delete(key);

    if (!r || !r.ok) {
      const code = (r && r.error && r.error.code) || 'internal_error';
      if (code === 'signed_out') window.Auth.checkSession();
      else if (code === 'cancelled') window.UI.toast('Download cancelled', 'info');
      else window.UI.toast(actionErrorText(code), 'error');
      return null;
    }
    return r;
  }

  async function downloadCloudFile(relativePath) {
    const result = await restoreWithGuard(relativePath, fileDownloads, {
      onStart: function (folderId, key) {
        fileDownloadStart.set(key, Date.now());
        paintDownloadRows(relativePath);
      },
      onSettled: function (folderId, key) {
        fileDownloads.delete(key);
        fileDownloadStart.delete(key);
        fileCancelling.delete(key);
        if (folderId === currentFolderId) paintDownloadRows(relativePath);
      },
    });
    if (!result) return;
    const listed = await refreshDirectory();
    if (listed) loadBackupStatuses();
    window.UI.toast('Downloaded: ' + relativePath.split('/').pop(), 'success');
  }

  // One download per newer server version, as folderId + newline + path.
  const newerDownloads = new Set();

  async function downloadNewerFile(relativePath) {
    const result = await restoreWithGuard(relativePath, newerDownloads);
    if (!result) return;
    const listed = await refreshDirectory();
    if (listed) loadBackupStatuses();
    window.UI.toast(newerDownloadText(relativePath.split('/').pop()), 'success');
  }

  // ---- Conflict resolution ------------------------------------------------

  function closeConflictModal() {
    const modal = document.getElementById('conflict-modal');
    if (!modal) return;
    if (modal._close) { modal._close(); return; }
    if (modal._keyHandler) document.removeEventListener('keydown', modal._keyHandler);
    modal.remove();
  }

  async function openConflictModal(entry) {
    closeConflictModal();
    const folderId = currentFolderId;
    let busy = false;
    let serverLoaded = false;

    const modal = makeModal({
      id: 'conflict-modal',
      cardClass: 'conflict-card',
      labelledBy: 'conflict-modal-title',
      canClose: function () { return !busy; },
    });
    const overlay = modal.overlay;
    const card = modal.card;
    const close = modal.close;

    const header = make('div', undefined, { class: 'modal-header' });
    header.appendChild(make('span', entry.isDirectory ? '📁' : '📄', { class: 'modal-title-icon' }));
    header.appendChild(make('h3', entry.name, {
      class: 'modal-title', id: 'conflict-modal-title',
    }));

    const body = make('div', undefined, { class: 'modal-body' });
    body.appendChild(make('p',
      'This file changed on this PC and on the server since the last sync. '
      + 'Choose which version stays current. The other one stays in the version history.',
      { class: 'conflict-intro' }));

    const list = make('dl', undefined, { class: 'meta-list conflict-list' });
    list.appendChild(make('dt', 'On this PC', { class: 'meta-label' }));
    list.appendChild(make('dd',
      formatSize(entry.size || 0) + ' · Modified ' + formatDate(entry.modified),
      { class: 'meta-value conflict-local' }));
    list.appendChild(make('dt', 'On the server', { class: 'meta-label' }));
    const serverValue = make('dd', 'Loading…', { class: 'meta-value conflict-server' });
    list.appendChild(serverValue);
    body.appendChild(list);

    const actions = make('div', undefined, { class: 'modal-actions' });
    const keepBtn = make('button', "Keep this PC's version", {
      class: 'modal-action-btn conflict-keep-local-btn',
    });
    const useBtn = make('button', 'Use the server version', {
      class: 'modal-action-btn conflict-use-server-btn',
    });
    useBtn.disabled = true;
    const cancelBtn = make('button', 'Cancel', {
      class: 'modal-action-btn modal-close',
    });
    actions.appendChild(keepBtn);
    actions.appendChild(useBtn);
    actions.appendChild(cancelBtn);

    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    requestAnimationFrame(function () { cancelBtn.focus(); });
    requestAnimationFrame(function () { overlay.classList.add('modal-visible'); });

    function setBusy(value) {
      busy = value;
      keepBtn.disabled = value;
      useBtn.disabled = value || !serverLoaded;
      cancelBtn.disabled = value;
    }

    cancelBtn.addEventListener('click', function () {
      if (document.getElementById('conflict-modal') === overlay) close();
    });

    if (folderId && window.API && typeof window.API.getFile === 'function') {
      window.API.getFile(folderId, entry.relativePath).then(function (resp) {
        return resp.json().then(function (data) { return { resp, data }; });
      }).then(function (result) {
        if (document.getElementById('conflict-modal') !== overlay) return;
        const resp = result.resp;
        if (!resp.ok) {
          serverValue.textContent = 'Could not load the server version.';
          return;
        }
        const data = result.data || {};
        const current = data.file && data.file.current;
        if (!current) {
          serverValue.textContent = 'Could not load the server version.';
          return;
        }
        const modified = current.mtime_ms || current.created_at;
        let text = 'v' + current.version + ' · ' + formatSize(current.size || 0)
          + ' · Modified ' + formatDate(modified);
        if (current.device_name) text += ' · ' + current.device_name;
        serverValue.textContent = text;
        serverLoaded = true;
        setBusy(busy);
      }).catch(function () {
        if (document.getElementById('conflict-modal') !== overlay) return;
        serverValue.textContent = 'Could not load the server version.';
      });
    } else {
      serverValue.textContent = 'Could not load the server version.';
    }

    async function resolve(kind) {
      if (busy) return;
      if (!folderId) return;
      setBusy(true);
      let r;
      try {
        r = kind === 'keep-local'
          ? await electronAPI.backupFile(folderId, entry.relativePath)
          : await electronAPI.restoreVersion({ folderId, path: entry.relativePath });
      } catch {
        r = { ok: false, error: { code: 'internal_error' } };
      }
      if (!r || !r.ok) {
        const code = (r && r.error && r.error.code) || 'internal_error';
        if (code === 'signed_out') window.Auth.checkSession();
        else window.UI.toast(actionErrorText(code), 'error');
        if (document.getElementById('conflict-modal') === overlay) setBusy(false);
        return;
      }
      if (document.getElementById('conflict-modal') === overlay) close();
      const result = r.data || {};
      const listed = await refreshDirectory();
      if (listed) loadBackupStatuses();
      const type = (kind === 'keep-local'
        ? result.status === 'unchanged'
        : result.status === 'already') || result.uploaded === false
        ? 'info' : 'success';
      window.UI.toast(conflictResultText(kind, result), type);
    }

    keepBtn.addEventListener('click', function () { resolve('keep-local'); });
    useBtn.addEventListener('click', function () { resolve('use-server'); });
  }

  // ---- Delete cloud backup ------------------------------------------------

  // A version the phone import engine adds carries this device name
  // (backend/internal/importer, DeviceName). A computer with the same host
  // name would also match.
  const PHONE_IMPORT_DEVICE = 'phone import';
  const PHONE_IMPORT_FILE_WARNING = ' Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete it there too.';
  const PHONE_IMPORT_VERSION_WARNING = " This version is the file's current version. Phone import added this file. If a computer has a copy, the next backup will copy it again unless you delete the file there too.";

  /** True when the file has at least one version and every version came from phone import. */
  function addedByPhoneImport(versions) {
    return Array.isArray(versions) && versions.length > 0
      && versions.every(function (v) { return v && v.device_name === PHONE_IMPORT_DEVICE; });
  }

  async function deleteCloudBackup(relativePath) {
    if (!currentFolderId) return;
    // Bind to the folder the user started on: navigation during the await must not
    // make the DELETE target a different folder with the same relative path.
    const folderId = currentFolderId;
    const name = relativePath.split('/').pop();

    let details;
    try {
      const resp = await window.API.getFile(folderId, relativePath);
      if (!resp.ok) {
        if (resp.status === 410) {
          let body = null;
          try { body = await resp.json(); } catch { body = null; }
          if (body && body.error === 'folder_in_bin') {
            window.UI.toast(FOLDER_IN_BIN_TEXT, 'info');
            return;
          }
        }
        window.UI.toast('Could not load the file details.', 'error');
        return;
      }
      details = await resp.json();
    } catch {
      window.UI.toast('Could not load the file details.', 'error');
      return;
    }

    if (currentFolderId !== folderId) return;

    let msg = 'Move "' + name + '" and all its versions to the server bin? It is kept for 90 days.';
    if (!cloudOnlyFiles.has(relativePath) && details.file && details.file.missing_since === null) {
      if (skippedFiles.has(relativePath)) {
        msg += ' This file is skipped in backups on this PC, so the next backup from this PC '
          + 'will not copy it again.';
      } else if (addedByPhoneImport(details.versions)) {
        msg += PHONE_IMPORT_FILE_WARNING;
      } else {
        msg += ' This file was on a computer at the last backup. The next backup will copy it '
          + 'again unless you delete it there too.';
      }
    }
    if (!window.confirm(msg)) return;

    let resp;
    try {
      resp = await window.API.deleteFile(folderId, relativePath);
    } catch {
      window.UI.toast('Could not move the file to the bin.', 'error');
      return;
    }
    if (!resp.ok) {
      window.UI.toast('Could not move the file to the bin.', 'error');
      return;
    }
    window.UI.toast('Moved "' + name + '" to the server bin.', 'success');
    loadBackupStatuses();
  }

  // ---- Helpers ------------------------------------------------------------

  function buildInfoButton(entry, node) {
    const btn = make('button', undefined, {
      class: 'file-info-btn', type: 'button', 'aria-label': 'View details',
    });
    btn.setAttribute('data-tooltip', 'Details');
    setIconButton(btn, 'info', 'md', 'ⓘ');
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      openMetadataModal(entry, node);
    });
    return btn;
  }

  function buildPreviewButton(entry) {
    const btn = make('button', undefined, {
      class: 'file-preview-btn', type: 'button', 'aria-label': 'Preview ' + entry.name,
    });
    btn.setAttribute('data-tooltip', 'Preview');
    setIconButton(btn, 'eye', 'md', '🔍');
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      openPreviewModal(entry);
    });
    return btn;
  }

  // ---- Metadata modal -----------------------------------------------------

  function openMetadataModal(entry, node) {
    closeMetadataModal();

    const sep = '/';
    const absPath = currentPath + sep + entry.relativePath;

    const rows = [];
    rows.push(['Type', entry.isDirectory ? 'Folder' : entry.link ? 'Link' : 'File']);
    rows.push(['Full path', absPath]);
    if (!entry.isDirectory) rows.push(['Size', formatSize(entry.size)]);
    if (entry.modified) rows.push(['Modified', formatDate(entry.modified)]);
    if (entry.created && entry.created > 0) rows.push(['Created', formatDate(entry.created)]);

    if (entry.isDirectory && entry.isCloudOnly) {
      rows.push(['Backup', 'Cloud only — not present locally']);
    } else if (entry.isDirectory) {
      // Same aggregate as the row, so the modal cannot say "Backed up" over changed children.
      rows.push(['Backup', formatBackupStatusLabel(folderStatus(entry.relativePath, node))]);
    } else {
      if (skippedFiles.has(entry.relativePath)) rows.push(['Backup', 'Skipped']);
      else if (entry.isCloudOnly) rows.push(['Backup', 'Cloud only — not present locally']);
      else if (entry.neverBackedUp) rows.push(['Backup', 'Not backed up']);
      else rows.push(['Backup', formatBackupStatusLabel(uploadStatus.get(entry.relativePath))]);
    }

    const copyValues = { 'Full path': absPath };

    const overlay = make('div', undefined, { id: 'metadata-modal', class: 'modal-overlay' });
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeMetadataModal();
    });

    const card = make('div', undefined, { class: 'modal-card metadata-card', role: 'dialog' });
    card.setAttribute('aria-modal', 'true');

    const header = make('div', undefined, { class: 'modal-header' });
    header.appendChild(make('span', entry.isDirectory ? '📁' : '📄', { class: 'modal-title-icon' }));
    header.appendChild(make('h3', entry.name, { class: 'modal-title' }));

    const closeBtn = make('button', undefined, { class: 'modal-close', 'aria-label': 'Close' });
    setIconButton(closeBtn, 'x', 'md', '×');
    closeBtn.addEventListener('click', closeMetadataModal);
    header.appendChild(closeBtn);

    const body = make('div', undefined, { class: 'modal-body' });
    const list = make('dl', undefined, { class: 'meta-list' });
    const copyableLabels = new Set(['Full path', 'SHA-256']);

    function appendRow(label, value) {
      list.appendChild(make('dt', label, { class: 'meta-label' }));
      const dd = make('dd', value, { class: 'meta-value' });
      if (copyableLabels.has(label) && navigator.clipboard) {
        const valueToCopy = copyValues[label] || value;
        const copyBtn = make('button', 'Copy', {
          class: 'meta-copy-btn', 'aria-label': 'Copy ' + label,
        });
        copyBtn.addEventListener('click', function () {
          navigator.clipboard.writeText(valueToCopy).then(function () {
            copyBtn.textContent = 'Copied!';
            copyBtn.classList.add('copied');
            setTimeout(function () {
              copyBtn.textContent = 'Copy';
              copyBtn.classList.remove('copied');
            }, 2000);
          }).catch(function () { window.UI.toast('Copy failed', 'error'); });
        });
        dd.appendChild(copyBtn);
      }
      list.appendChild(dd);
    }

    for (const [label, value] of rows) appendRow(label, value);
    body.appendChild(list);

    if (!entry.isDirectory && currentFolderId) {
      const section = make('div', undefined, { class: 'backup-history-section' });
      section.appendChild(make('div', 'Version history', { class: 'backup-history-heading' }));
      const statusEl = make('div', 'Loading…', { class: 'backup-history-empty' });
      section.appendChild(statusEl);
      body.appendChild(section);

      const status = uploadStatus.get(entry.relativePath);
      if (!entry.isCloudOnly && (entry.neverBackedUp || status === 'new')) {
        statusEl.textContent = 'No versions yet';
      } else {
        window.API.getFile(currentFolderId, entry.relativePath).then(function (resp) {
          return resp.json().then(function (data) { return { resp, data }; });
        }).then(function (result) {
          const resp = result.resp;
          if (!resp.ok) {
            if (resp.status === 410 && result.data && result.data.error === 'folder_in_bin') {
              window.UI.toast(FOLDER_IN_BIN_TEXT, 'info');
              statusEl.remove();
              return;
            }
            statusEl.textContent = 'Could not load versions';
            return;
          }
          const data = result.data || {};
          statusEl.remove();

          const current = data.file && data.file.current;
          if (current) {
            if (current.created_at) appendRow('Last backed up', formatDate(current.created_at));
            if (current.sha256) {
              const h = current.sha256;
              copyValues['SHA-256'] = h;
              appendRow('SHA-256', h.slice(0, 8) + '…' + h.slice(-8));
            }
          }

          const versions = data.versions || [];
          if (versions.length === 0) {
            section.appendChild(make('div', 'No versions yet', { class: 'backup-history-empty' }));
            return;
          }
          const ul = make('ul', undefined, { class: 'backup-history-list' });
          populateVersionRows(ul, data, entry);
          section.appendChild(ul);
        }).catch(function () {
          statusEl.textContent = 'Could not load versions';
        });
      }
    }

    card.appendChild(header);
    card.appendChild(body);

    if (!entry.isDirectory) {
      const actions = make('div', undefined, { class: 'modal-actions' });

      if (canPreview(entry)) {
        const previewBtn = make('button', 'Preview', {
          class: 'modal-action-btn modal-action-preview',
        });
        previewBtn.addEventListener('click', function () {
          closeMetadataModal();
          openPreviewModal(entry);
        });
        actions.appendChild(previewBtn);
      }

      if (entry.isCloudOnly) {
        const dlBtn = make('button', 'Download to Local', {
          class: 'modal-action-btn modal-action-download',
        });
        dlBtn.addEventListener('click', function () {
          closeMetadataModal();
          downloadCloudFile(entry.relativePath);
        });
        actions.appendChild(dlBtn);
      } else if (!entry.link && !entry.neverBackedUp) {
        const status = uploadStatus.get(entry.relativePath);
        if (status === 'server_newer') {
          const newerBtn = make('button', 'Download newer version', {
            class: 'modal-action-btn modal-action-download',
          });
          newerBtn.addEventListener('click', function () {
            closeMetadataModal();
            downloadNewerFile(entry.relativePath);
          });
          actions.appendChild(newerBtn);
        } else if (status === 'conflict') {
          const resolveBtn = make('button', 'Resolve conflict…', {
            class: 'modal-action-btn modal-action-archive',
          });
          resolveBtn.addEventListener('click', function () {
            closeMetadataModal();
            openConflictModal(entry);
          });
          actions.appendChild(resolveBtn);
        } else {
          const archiveBtn = make('button', 'Make cloud-only (removes local copy)', {
            class: 'modal-action-btn modal-action-archive',
            title: 'Upload if needed, then delete the local copy',
          });
          archiveBtn.addEventListener('click', function () { moveToCloudOnly(entry); });
          actions.appendChild(archiveBtn);
        }
      }

      card.appendChild(actions);
    }

    overlay.appendChild(card);
    document.body.appendChild(overlay);

    overlay._keyHandler = function (e) {
      if (e.key === 'Escape') { closeMetadataModal(); return; }
      if (e.key === 'Tab') {
        const focusable = Array.from(card.querySelectorAll(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        )).filter(function (el) { return !el.disabled; });
        if (focusable.length === 0) { e.preventDefault(); return; }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault(); first.focus();
        }
      }
    };
    document.addEventListener('keydown', overlay._keyHandler);
    requestAnimationFrame(function () { closeBtn.focus(); });
    requestAnimationFrame(function () { overlay.classList.add('modal-visible'); });
  }

  function closeMetadataModal() {
    const modal = document.getElementById('metadata-modal');
    if (!modal) return;
    if (modal._keyHandler) document.removeEventListener('keydown', modal._keyHandler);
    modal.remove();
  }

  // ---- Version history ----------------------------------------------------

  function populateVersionRows(ul, data, entry) {
    ul.textContent = '';
    const versionById = new Map((data.versions || []).map(function (v) { return [v.id, v.version]; }));
    const currentVersion = data.file && data.file.current;

    (data.versions || []).forEach(function (v) {
      const li = make('li', undefined, { class: 'backup-history-item list-row' });
      const actions = make('span', undefined, { class: 'version-actions' });
      const isCurrent = Boolean(currentVersion) && v.id === currentVersion.id;

      if (isCurrent) {
        // The badge and its Current pill share cell 1/1 through a wrapper
        // span, so the badge keeps its own exact text ('v3') for the row
        // lookups that match on it.
        const group = make('span', undefined, { class: 'version-badge-group' });
        group.appendChild(make('span', 'v' + v.version, { class: 'version-badge' }));
        group.appendChild(make('span', 'Current', {
          class: 'version-current',
          title: 'This is the file\'s current version — the newest backup',
        }));
        li.appendChild(group);
      } else {
        li.appendChild(make('span', 'v' + v.version, { class: 'version-badge' }));
      }
      li.appendChild(make('span', formatDate(v.created_at), { class: 'backup-history-item-date' }));
      li.appendChild(make('span', formatSize(v.size || 0), { class: 'backup-history-item-size' }));
      if (v.device_name) {
        li.appendChild(make('span', v.device_name, {
          class: 'version-device', title: 'Device that made this backup',
        }));
      }

      if (v.restored_from_version_id != null) {
        const sourceVersion = versionById.get(v.restored_from_version_id);
        const provenance = make('span', sourceVersion != null
          ? 'restored from v' + sourceVersion
          : 'restored from earlier version', { class: 'version-provenance' });
        provenance.setAttribute('title', 'This version was created by restoring a previous version');
        li.appendChild(provenance);
      }

      if (previewType(entry.name)) {
        const previewBtn = make('button', 'Preview', { class: 'version-preview-btn', type: 'button' });
        previewBtn.addEventListener('click', function () {
          openPreviewModal(entry, { versionId: v.id, versionSize: v.size });
        });
        actions.appendChild(previewBtn);
      }

      if (currentVersion && v.id !== currentVersion.id) {
        const compareBtn = make('button', 'Compare', {
          class: 'version-compare-btn', type: 'button',
          'aria-label': 'Compare v' + v.version + ' with current',
          title: 'Compare this version with the current one',
        });
        compareBtn.addEventListener('click', function () {
          openCompareModal(entry, data, v);
        });
        actions.appendChild(compareBtn);
      }

      // Restoring the current version is a no-op when the local file matches
      // it (the engine answers 'already'), so the current row offers no
      // Restore. Move to bin stays: the server rolls its current back to the
      // newest live version and never touches the local copy.
      if (!isCurrent) {
        const restoreBtn = make('button', 'Restore', {
          class: 'version-restore-btn', type: 'button',
          title: 'Restore this version locally and back it up immediately',
        });
        restoreBtn.addEventListener('click', function () {
          restoreVersion(v, entry, ul);
        });
        actions.appendChild(restoreBtn);
      }

      const deleteBtn = make('button', 'Move to bin', { class: 'version-delete-btn', type: 'button' });
      deleteBtn.addEventListener('click', function () {
        deleteVersion(v, data, entry, ul);
      });
      actions.appendChild(deleteBtn);

      li.appendChild(actions);
      ul.appendChild(li);
    });
  }

  async function reloadVersionList(ul, entry) {
    ul.textContent = '';
    ul.appendChild(make('li', 'Refreshing…', { class: 'backup-history-item list-row grid-span' }));
    try {
      const resp = await window.API.getFile(currentFolderId, entry.relativePath);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      populateVersionRows(ul, data, entry);
    } catch {
      ul.textContent = '';
      ul.appendChild(make('li', 'Could not load versions.', {
        class: 'backup-history-item list-row grid-span',
      }));
      window.UI.toast('Could not load versions', 'error');
    }
  }

  async function restoreVersion(v, entry, ul) {
    // Capture the folder before the await: a folder switch during a slow restore must not retry the wrong folder.
    const folderId = currentFolderId;
    let r;
    try {
      r = await electronAPI.restoreVersion({
        folderId, path: entry.relativePath, versionId: v.id,
      });
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }

    if (!r || !r.ok) {
      const code = (r && r.error && r.error.code) || 'internal_error';
      if (code === 'signed_out') window.Auth.checkSession();
      else window.UI.toast(actionErrorText(code), 'error');
      return;
    }

    const result = r.data || {};
    const type = result.status === 'already' || result.uploaded === false ? 'info' : 'success';
    window.UI.toast(restoreResultText(result, v.version), type);
    // A folder switch during the restore leaves the per-file status and the rendered rows stale.
    const visible = currentFolderId === folderId;
    if (result.uploaded !== false) {
      if (visible) uploadStatus.set(entry.relativePath, 'done');
    }
    // A local restore raises a watcher event; the main scheduler uploads the retry.
    if (visible) {
      renderView();
      reloadVersionList(ul, entry);
    }
    // loadBackupStatuses always reads the folder that is open now, never the stale one.
    loadBackupStatuses();
  }

  async function deleteVersion(v, data, entry, ul) {
    const current = data.file && data.file.current;
    const warn = Boolean(current) && v.id === current.id
      && data.file.missing_since === null && !cloudOnlyFiles.has(entry.relativePath);
    let msg = 'Move v' + v.version + ' to the server bin? It is kept for 90 days.';
    if (warn) {
      if (addedByPhoneImport(data.versions)) {
        msg += PHONE_IMPORT_VERSION_WARNING;
      } else {
        msg += " This version is the file's current version, and the file was on a computer at the "
          + 'last backup. The next backup will copy it again unless you delete the file there too.';
      }
    }
    if (!window.confirm(msg)) return;

    let resp;
    try {
      resp = await window.API.deleteVersion(currentFolderId, v.id);
    } catch {
      window.UI.toast('Could not move the version to the bin.', 'error');
      return;
    }
    if (!resp.ok) {
      window.UI.toast('Could not move the version to the bin.', 'error');
      return;
    }

    let body = {};
    try { body = await resp.json(); } catch { body = {}; }
    if (body && body.kind === 'file') {
      window.UI.toast('That was the only version, so the whole file moved to the bin.', 'info');
    } else {
      window.UI.toast('Moved v' + v.version + ' to the server bin.', 'success');
    }
    loadBackupStatuses();
    reloadVersionList(ul, entry);
  }

  // ---- Preview modal ------------------------------------------------------

  async function openPreviewModal(entry, opts) {
    const type = previewType(entry.name) || (isHeicName(entry.name) ? 'heic' : null);
    // A version or another folder has no listing here, so no clip and no local file.
    const inBrowser = !(opts && (opts.versionId != null || opts.folderId != null));
    const clip = inBrowser && (type === 'image' || type === 'heic') ? liveClipFor(entry) : null;
    if (!type || (type === 'heic' && !clip)) return;

    const overlay = make('div', undefined, { id: 'preview-modal', class: 'modal-overlay preview-overlay' });
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closePreviewModal();
    });

    const card = make('div', undefined, { class: 'modal-card preview-card', role: 'dialog' });
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Preview: ' + entry.name);

    const header = make('div', undefined, { class: 'modal-header' });
    header.appendChild(make('h3', entry.name, { class: 'modal-title' }));
    const closeBtn = make('button', undefined, { class: 'modal-close', 'aria-label': 'Close preview' });
    setIconButton(closeBtn, 'x', 'md', '×');
    closeBtn.addEventListener('click', closePreviewModal);
    header.appendChild(closeBtn);

    const body = make('div', undefined, { class: 'preview-body' });
    body.appendChild(make('div', 'Loading preview…', { class: 'preview-loading' }));

    card.appendChild(header);
    card.appendChild(body);
    overlay.appendChild(card);
    overlay._mediaUrls = [];
    document.body.appendChild(overlay);
    requestAnimationFrame(function () { overlay.classList.add('modal-visible'); });
    closeBtn.focus();

    overlay._keyHandler = function (e) {
      if (e.key === 'Escape') { closePreviewModal(); return; }
      if (e.key !== 'Tab') return;
      const focusable = Array.from(card.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
        + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), video[controls]',
      )).filter(function (el) { return el.offsetParent !== null; });
      if (!focusable.length) { e.preventDefault(); return; }
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !card.contains(document.activeElement)) {
          e.preventDefault(); last.focus();
        }
      } else if (document.activeElement === last || !card.contains(document.activeElement)) {
        e.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', overlay._keyHandler);

    const versionId = opts && opts.versionId;
    const fromServer = Boolean(entry.isCloudOnly) || versionId != null;
    const knownSize = (opts && opts.versionSize) || entry.size || 0;
    // Bind the fetch to the folder the preview was opened for. Never mutate the
    // module's currentFolderId (S8-SEC-5).
    const folderId = opts && opts.folderId != null ? opts.folderId : currentFolderId;

    if (type === 'video') {
      await showVideoPreview(overlay, body, {
        folderId, entry, versionId, knownSize, canOpen: inBrowser && !fromServer,
      });
      return;
    }
    if (type === 'heic') {
      body.textContent = '';
      body.appendChild(make('p', HEIC_TEXT, { class: 'preview-note' }));
      const { stage, frame } = buildStage('preview-stage clip-only');
      body.appendChild(stage);
      if (!entry.isCloudOnly) body.appendChild(buildOpenButton(entry));
      await addMotion(overlay, stage, frame, folderId, clip);
      return;
    }

    let r;
    try {
      if (fromServer) {
        const arg = versionId != null
          ? { folderId, path: entry.relativePath, versionId }
          : { folderId, path: entry.relativePath };
        r = await electronAPI.readServerPreview(arg);
      } else {
        r = await electronAPI.readFilePreview(folderId, entry.relativePath);
      }
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }

    if (!r || !r.ok) {
      const code = (r && r.error && r.error.code) || 'internal_error';
      if (code === 'too_large') {
        const size = fromServer ? knownSize : (r.error.size || 0);
        showPreviewError(body, 'File is too large to preview (' + formatSize(size) + ')');
        return;
      }
      if (code === 'signed_out') {
        closePreviewModal();
        window.Auth.checkSession();
        return;
      }
      showPreviewError(body, actionErrorText(code));
      return;
    }

    const buffer = (r.data && r.data.buffer) || new ArrayBuffer(0);
    body.textContent = '';

    if (type === 'image') {
      const mime = imageMime(entry.name);
      const blobUrl = createBlobUrl(new Blob([buffer], { type: mime }));
      const img = make('img', undefined, { class: 'preview-image', alt: entry.name });
      if (blobUrl) img.src = blobUrl;
      const live = clip ? buildStage('preview-stage') : null;
      img.onload = function () {
        revokeBlobUrl(blobUrl);
        if (live) addMotion(overlay, live.stage, live.frame, folderId, clip);
      };
      img.onerror = function () {
        body.textContent = '';
        showPreviewError(body, 'Could not render image');
        revokeBlobUrl(blobUrl);
      };
      if (live) {
        live.frame.appendChild(img);
        body.appendChild(live.stage);
      } else {
        body.appendChild(img);
      }
    } else if (type === 'pdf') {
      const blobUrl = pdfBlobUrl(buffer);
      const embed = make('embed', undefined, { class: 'preview-pdf', type: 'application/pdf' });
      if (blobUrl) embed.src = blobUrl;
      // Revoke after a short delay — the browser needs the URL while rendering.
      if (blobUrl) setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 10_000);
      body.appendChild(embed);
    } else {
      const text = decodeText(buffer);
      const MAX_LINES = 500;
      const lines = text.split('\n');
      const truncated = lines.length > MAX_LINES;
      const display = truncated ? lines.slice(0, MAX_LINES).join('\n') : text;

      body.appendChild(make('pre', display, { class: 'preview-text' }));
      if (truncated) {
        body.appendChild(make('div', 'Showing first ' + MAX_LINES + ' of ' + lines.length + ' lines.', {
          class: 'preview-truncation-note',
        }));
      }
    }
  }

  // ---- Video and Live Photo motion ----------------------------------------

  function buildStage(className) {
    const stage = make('div', undefined, { class: className });
    const frame = make('div', undefined, { class: 'preview-frame' });
    stage.appendChild(frame);
    return { stage, frame };
  }

  function buildOpenButton(entry) {
    const btn = make('button', 'Open on this PC', {
      type: 'button', class: 'modal-action-btn modal-action-preview preview-open-btn',
    });
    btn.addEventListener('click', function () { openLocalFile(entry); });
    return btn;
  }

  // Releases the file, so the main process can remove a temporary copy.
  function stopVideo(video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  // -> the IPC result, or null when the modal closed during the wait.
  async function openMedia(overlay, folderId, item, versionId) {
    const cloud = Boolean(item.isCloudOnly) || versionId != null;
    const arg = { folderId, path: item.relativePath, source: cloud ? 'cloud' : 'local' };
    if (versionId != null) arg.versionId = versionId;
    let r;
    try {
      r = await electronAPI.openMedia(arg);
    } catch {
      r = { ok: false, error: { code: 'internal_error' } };
    }
    const url = r && r.ok && r.data && r.data.url;
    if (!overlay.isConnected) {
      if (url) electronAPI.closeMedia(url);
      return null;
    }
    if (url) overlay._mediaUrls.push(url);
    return r;
  }

  async function addMotion(overlay, stage, frame, folderId, clip) {
    if (!overlay.isConnected) return;
    // A HEIC has no still, so the frame says that the motion is on its way.
    const clipOnly = stage.classList.contains('clip-only');
    const loading = clipOnly
      ? make('div', clip.isCloudOnly ? 'Downloading motion…' : 'Loading motion…', { class: 'preview-loading' })
      : null;
    if (loading) frame.appendChild(loading);
    const note = clipOnly ? stage.previousElementSibling : null;
    const r = await openMedia(overlay, folderId, clip);
    if (r === null) return;
    if (!r.ok) {
      const code = (r.error && r.error.code) || 'internal_error';
      if (code === 'signed_out') {
        closePreviewModal();
        window.Auth.checkSession();
        return;
      }
      if (loading) loading.remove();
      stage.appendChild(make('p', actionErrorText(code), { class: 'preview-note' }));
      return;
    }

    const video = make('video', undefined, {
      class: 'preview-live-video', preload: 'auto', 'aria-hidden': 'true',
    });
    video.muted = true;
    const button = make('button', 'Play motion', {
      type: 'button', class: 'modal-action-btn modal-action-preview preview-motion-btn',
    });
    function fail() {
      if (!video.isConnected) return;
      stopVideo(video);
      video.remove();
      button.remove();
      if (loading) loading.remove();
      if (note) note.textContent = HEIC_TEXT;
      stage.classList.remove('ready', 'playing');
      stage.appendChild(make('p', 'The motion could not be played here.', { class: 'preview-note' }));
    }
    function stopped() {
      stage.classList.remove('playing');
      button.textContent = 'Play motion';
    }
    video.addEventListener('error', fail);
    video.addEventListener('loadedmetadata', function () {
      if (video.videoWidth === 0) { fail(); return; }
      stage.classList.add('ready');
      if (loading) loading.remove();
      if (note) note.textContent = HEIC_TEXT + ' This is the Live Photo\'s motion.';
      frame.after(button);
    });
    video.addEventListener('playing', function () {
      stage.classList.add('playing');
      button.textContent = 'Stop';
    });
    video.addEventListener('pause', stopped);
    video.addEventListener('ended', stopped);
    // The button is in the stage, so this one handler serves both.
    stage.addEventListener('click', function () {
      if (!stage.classList.contains('ready')) return;
      if (video.paused) {
        video.currentTime = 0;
        video.play().catch(function () {});
      } else {
        video.pause();
      }
    });
    frame.appendChild(video);
    video.src = r.data.url;
  }

  // opts: {folderId, entry, versionId, knownSize, canOpen}
  async function showVideoPreview(overlay, body, opts) {
    const { folderId, entry, versionId, knownSize, canOpen } = opts;
    const fromServer = Boolean(entry.isCloudOnly) || versionId != null;
    body.textContent = '';
    body.appendChild(make('div', fromServer
      ? 'Downloading video' + (knownSize ? ' (' + formatSize(knownSize) + ')' : '') + '…'
      : 'Loading video…', { class: 'preview-loading' }));

    const r = await openMedia(overlay, folderId, entry, versionId);
    if (r === null) return;
    if (!r.ok) {
      const code = (r.error && r.error.code) || 'internal_error';
      if (code === 'signed_out') {
        closePreviewModal();
        window.Auth.checkSession();
        return;
      }
      showPreviewError(body, code === 'too_large'
        ? 'File is too large to preview (' + formatSize(r.error.size || knownSize) + ')'
        : actionErrorText(code));
      return;
    }

    body.textContent = '';
    const video = make('video', undefined, {
      class: 'preview-video', controls: '', preload: 'metadata', 'aria-label': entry.name,
    });
    function fail() {
      if (!video.isConnected) return;
      stopVideo(video);
      video.replaceWith(make('div', 'This video could not be played here.'
        + (fromServer ? ' Download the file to play it.' : ''), { class: 'preview-error' }));
    }
    video.addEventListener('error', fail);
    video.addEventListener('loadedmetadata', function () {
      if (video.videoWidth === 0) fail();
    });
    body.appendChild(video);
    if (canOpen) body.appendChild(buildOpenButton(entry));
    video.src = r.data.url;
  }

  function createBlobUrl(blob) {
    try {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        return URL.createObjectURL(blob);
      }
    } catch {
      // A preview without a URL shows the error state below.
    }
    return '';
  }

  function revokeBlobUrl(url) {
    if (!url) return;
    try { URL.revokeObjectURL(url); } catch { /* Already gone. */ }
  }

  function imageMime(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (ext === 'svg') return 'image/svg+xml';
    return 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
  }

  function pdfBlobUrl(buffer) {
    return createBlobUrl(new Blob([buffer], { type: 'application/pdf' }));
  }

  function decodeText(buffer) {
    try {
      if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
      }
    } catch {
      // Fall through to the small Buffer path.
    }
    try {
      if (typeof Buffer !== 'undefined') return Buffer.from(buffer).toString('utf8');
    } catch {
      // No decoder is available; show an empty preview.
    }
    return '';
  }

  function showPreviewError(body, message) {
    body.textContent = '';
    body.appendChild(make('div', message, { class: 'preview-error' }));
  }

  function closePreviewModal() {
    const modal = document.getElementById('preview-modal');
    if (!modal) return;
    if (modal._keyHandler) document.removeEventListener('keydown', modal._keyHandler);
    for (const video of modal.querySelectorAll('video')) stopVideo(video);
    for (const url of modal._mediaUrls || []) electronAPI.closeMedia(url);
    modal.remove();
  }

  // ---- Compare modal ------------------------------------------------------

  function isCompareActive(state) {
    return !state.closed && state === currentCompare;
  }

  function compareVersionLabel(v) {
    return 'v' + v.version + ' · ' + formatDate(v.created_at) + ' · ' + formatSize(v.size || 0);
  }

  function compareCurrentLabel(current) {
    return 'Current · ' + formatDate(current && current.created_at)
      + ' · ' + formatSize((current && current.size) || 0);
  }

  function openCompareModal(entry, data, v) {
    closeCompareModal();
    // Take the folder at open time; navigation while the fetch runs must not matter.
    const folderId = currentFolderId;
    const current = data.file && data.file.current;

    const overlay = make('div', undefined, {
      id: 'compare-modal', class: 'modal-overlay preview-overlay',
    });
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeCompareModal();
    });

    const card = make('div', undefined, { class: 'modal-card preview-card', role: 'dialog' });
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Compare v' + v.version + ' with current');

    const header = make('div', undefined, { class: 'modal-header' });
    header.appendChild(make('h3', 'Compare v' + v.version + ' with current', {
      class: 'modal-title',
    }));
    const closeBtn = make('button', undefined, {
      class: 'modal-close', 'aria-label': 'Close compare',
    });
    setIconButton(closeBtn, 'x', 'md', '×');
    header.appendChild(closeBtn);

    const body = make('div', undefined, { class: 'preview-body compare-body' });
    body.appendChild(make('div', 'Loading…', { class: 'preview-loading' }));

    card.appendChild(header);
    card.appendChild(body);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    // One state object per open, captured by the closure. A late continuation
    // checks it and is inert after close (or after a newer compare opened).
    const state = { closed: false, urls: [], body, overlay, keyHandler: null };
    currentCompare = state;

    closeBtn.addEventListener('click', closeCompareModal);

    state.keyHandler = function (e) {
      if (e.key === 'Escape') { closeCompareModal(); return; }
      if (e.key !== 'Tab') return;
      const focusable = Array.from(card.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
        + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter(function (el) { return el.offsetParent !== null; });
      if (!focusable.length) { e.preventDefault(); return; }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !card.contains(document.activeElement)) {
          e.preventDefault(); last.focus();
        }
      } else if (document.activeElement === last || !card.contains(document.activeElement)) {
        e.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', state.keyHandler);

    requestAnimationFrame(function () { overlay.classList.add('modal-visible'); });
    closeBtn.focus();

    // Decide the type before any fetch: a metadata-only compare downloads nothing.
    const type = previewType(entry.name);
    if (type === null || type === 'video') {
      renderCompareMetadata(state, current, v, null);
      return;
    }
    if (current && v.sha256 === current.sha256) {
      renderCompareMetadata(state, current, v, 'These versions have the same content.');
      return;
    }

    fetchCompareSides(state, folderId, entry, current, v, type);
  }

  async function fetchCompareSides(state, folderId, entry, current, v, type) {
    const fetchSide = function (arg) {
      return Promise.resolve()
        .then(function () { return electronAPI.readServerPreview(arg); })
        .catch(function () { return { ok: false, error: { code: 'internal_error' } }; });
    };

    const results = await Promise.all([
      fetchSide({ folderId, path: entry.relativePath, versionId: v.id }),
      fetchSide({ folderId, path: entry.relativePath }),
    ]);
    if (!isCompareActive(state)) return;

    const selected = results[0];
    const currentResult = results[1];
    const codes = [selected, currentResult]
      .filter(function (r) { return !r || !r.ok; })
      .map(function (r) { return (r && r.error && r.error.code) || 'internal_error'; });

    if (codes.indexOf('signed_out') !== -1) {
      closeCompareModal();
      window.Auth.checkSession();
      return;
    }
    if (codes.indexOf('too_large') !== -1) {
      renderCompareMetadata(state, current, v, 'One version is too large to compare.');
      return;
    }
    if (codes.length > 0) {
      showPreviewError(state.body, actionErrorText(codes[0]));
      return;
    }

    if (!isCompareActive(state)) return;
    const selectedBuffer = (selected.data && selected.data.buffer) || new ArrayBuffer(0);
    const currentBuffer = (currentResult.data && currentResult.data.buffer) || new ArrayBuffer(0);

    if (type === 'text') {
      renderCompareText(state, current, v, selectedBuffer, currentBuffer);
    } else {
      renderComparePanes(state, entry, current, v, type, selectedBuffer, currentBuffer);
    }
  }

  function cutCompareLines(buffer) {
    const all = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let bytes = all;
    let cut = false;
    // Decode at most COMPARE_MAX_CHARS * 4 bytes (the most a UTF-8 character can
    // need), so a large buffer is never turned into a string in full.
    const maxBytes = COMPARE_MAX_CHARS * 4;
    if (all.length > maxBytes) {
      bytes = trimPartialUtf8(all.subarray(0, maxBytes));
      cut = true;
    }
    let text = decodeText(bytes);
    if (text.length > COMPARE_MAX_CHARS) {
      text = text.slice(0, COMPARE_MAX_CHARS);
      cut = true;
    }
    let lines = text.split(/\r?\n/);
    if (lines.length > COMPARE_MAX_LINES) {
      lines = lines.slice(0, COMPARE_MAX_LINES);
      cut = true;
    }
    return { lines, cut };
  }

  // Drop a trailing incomplete UTF-8 sequence (at most 3 bytes) so the decode
  // does not turn a character split by the byte cap into a replacement char.
  function trimPartialUtf8(bytes) {
    let end = bytes.length;
    let lead = end - 1;
    while (lead >= end - 3 && lead >= 0 && (bytes[lead] & 0xC0) === 0x80) lead--;
    if (lead < 0) return bytes;
    const b = bytes[lead];
    const need = b >= 0xF0 ? 4 : b >= 0xE0 ? 3 : b >= 0xC0 ? 2 : 1;
    if (end - lead < need) end = lead;
    return end < bytes.length ? bytes.subarray(0, end) : bytes;
  }

  function renderCompareText(state, current, v, selectedBuffer, currentBuffer) {
    const body = state.body;
    body.textContent = '';

    const labels = make('div', undefined, { class: 'diff-labels' });
    labels.appendChild(make('span', compareVersionLabel(v), { class: 'diff-label' }));
    labels.appendChild(make('span', compareCurrentLabel(current), { class: 'diff-label' }));
    body.appendChild(labels);

    const oldSide = cutCompareLines(selectedBuffer);
    const newSide = cutCompareLines(currentBuffer);
    if (oldSide.cut) {
      body.appendChild(make('div', 'v' + v.version + ' was cut to its first '
        + COMPARE_MAX_LINES + ' lines.', { class: 'diff-note' }));
    }
    if (newSide.cut) {
      body.appendChild(make('div', 'The current version was cut to its first '
        + COMPARE_MAX_LINES + ' lines.', { class: 'diff-note' }));
    }

    const result = window.Diff.diffLines(oldSide.lines, newSide.lines);
    if (result.truncated) {
      body.appendChild(make('div',
        'The change is too large to show in full. Parts were left out.',
        { class: 'diff-note' }));
    }
    body.appendChild(buildDiffRows(result.rows));
  }

  function buildDiffRows(rows) {
    const fragment = document.createDocumentFragment();
    let i = 0;
    while (i < rows.length) {
      const row = rows[i];
      if (row.type === 'ctx') {
        let j = i;
        while (j < rows.length && rows[j].type === 'ctx') j++;
        const run = rows.slice(i, j);
        if (run.length > DIFF_CONTEXT_RUN) {
          fragment.appendChild(buildDiffRow(run[0]));
          fragment.appendChild(buildDiffGap(run.length - 2));
          fragment.appendChild(buildDiffRow(run[run.length - 1]));
        } else {
          for (const ctxRow of run) fragment.appendChild(buildDiffRow(ctxRow));
        }
        i = j;
      } else if (row.type === 'del' || row.type === 'add') {
        let j = i;
        while (j < rows.length && rows[j].type === row.type) j++;
        const run = rows.slice(i, j);
        const shown = run.slice(0, DIFF_BLOCK_ROWS);
        for (const blockRow of shown) fragment.appendChild(buildDiffRow(blockRow));
        if (run.length > DIFF_BLOCK_ROWS) {
          const prefix = row.type === 'del' ? '− ' : '+ ';
          fragment.appendChild(make('div',
            prefix + (run.length - DIFF_BLOCK_ROWS) + ' more lines not shown.',
            { class: 'diff-note' }));
        }
        i = j;
      } else {
        i++;
      }
    }
    return fragment;
  }

  function buildDiffGap(count) {
    const row = make('div', undefined, { class: 'diff-row diff-gap' });
    row.appendChild(make('span', '⋯ ' + count + ' unchanged lines', {
      class: 'diff-gap-text',
    }));
    return row;
  }

  function buildDiffRow(row) {
    const el = make('div', undefined, { class: 'diff-row diff-' + row.type });
    el.appendChild(make('span', row.a == null ? '' : String(row.a), {
      class: 'diff-num',
    }));
    el.appendChild(make('span', row.b == null ? '' : String(row.b), {
      class: 'diff-num',
    }));
    const prefix = row.type === 'del' ? '− ' : row.type === 'add' ? '+ ' : ' ';
    el.appendChild(make('span', prefix + row.text, { class: 'diff-text' }));
    return el;
  }

  function buildComparePane(label, url, type, alt) {
    const pane = make('div', undefined, { class: 'diff-pane' });
    pane.appendChild(make('div', label, { class: 'diff-pane-label' }));
    if (type === 'image') {
      const img = make('img', undefined, { class: 'diff-image', alt });
      if (url) img.src = url;
      pane.appendChild(img);
    } else {
      const embed = make('embed', undefined, { class: 'diff-pdf', type: 'application/pdf' });
      if (url) embed.src = url;
      pane.appendChild(embed);
    }
    return pane;
  }

  function renderComparePanes(state, entry, current, v, type, selectedBuffer, currentBuffer) {
    const body = state.body;
    body.textContent = '';

    const panes = make('div', undefined, { class: 'diff-panes' });

    const selectedUrl = type === 'image'
      ? createBlobUrl(new Blob([selectedBuffer], { type: imageMime(entry.name) }))
      : pdfBlobUrl(selectedBuffer);
    if (selectedUrl) state.urls.push(selectedUrl);
    panes.appendChild(buildComparePane(
      compareVersionLabel(v), selectedUrl, type, 'v' + v.version,
    ));

    const currentUrl = type === 'image'
      ? createBlobUrl(new Blob([currentBuffer], { type: imageMime(entry.name) }))
      : pdfBlobUrl(currentBuffer);
    if (currentUrl) state.urls.push(currentUrl);
    panes.appendChild(buildComparePane(
      compareCurrentLabel(current), currentUrl, type, 'Current',
    ));

    body.appendChild(panes);
  }

  function shortSha(sha) {
    if (!sha) return '—';
    return sha.slice(0, 8) + '…' + sha.slice(-8);
  }

  function renderCompareMetadata(state, current, v, note) {
    const body = state.body;
    body.textContent = '';

    if (note) body.appendChild(make('div', note, { class: 'diff-note' }));

    const table = make('table', undefined, { class: 'diff-meta' });
    const head = make('thead');
    const headRow = make('tr');
    headRow.appendChild(make('th', ''));
    headRow.appendChild(make('th', 'v' + v.version));
    headRow.appendChild(make('th', 'Current'));
    head.appendChild(headRow);
    table.appendChild(head);

    const tbody = make('tbody');
    function appendRow(label, selectedValue, currentValue) {
      const tr = make('tr');
      tr.appendChild(make('th', label, { class: 'diff-meta-label' }));
      tr.appendChild(make('td', selectedValue));
      tr.appendChild(make('td', currentValue));
      tbody.appendChild(tr);
    }
    appendRow('Version', 'v' + v.version, current ? 'v' + current.version : '—');
    appendRow('Date', formatDate(v.created_at),
      current ? formatDate(current.created_at) : '—');
    appendRow('Size', formatSize(v.size || 0),
      current ? formatSize(current.size || 0) : '—');
    appendRow('SHA-256', shortSha(v.sha256), current ? shortSha(current.sha256) : '—');
    appendRow('Device', v.device_name || '—',
      current && current.device_name ? current.device_name : '—');
    table.appendChild(tbody);

    body.appendChild(table);
  }

  function closeCompareModal() {
    const state = currentCompare;
    if (!state) return;
    currentCompare = null;
    state.closed = true;
    if (state.keyHandler) document.removeEventListener('keydown', state.keyHandler);
    if (state.overlay) state.overlay.remove();
    for (const url of state.urls) revokeBlobUrl(url);
    state.urls.length = 0;
  }

  // ---- Expose -------------------------------------------------------------

  /**
   * Preview a backed-up file through the main process.
   * Used by callers that have no local path context.
   * @param {number} folderId
   * @param {string} relativePath
   * @param {string} filename
   */
  function previewCloudFile(folderId, relativePath, filename) {
    if (!previewType(filename)) return;
    const entry = { name: filename, relativePath, isDirectory: false, isCloudOnly: true };
    return openPreviewModal(entry, { folderId });
  }

  window.Files = {
    show,
    hide,
    previewCloudFile,
    previewType,
    engineSummaryToast,
    getCurrent: function () {
      return { folderId: currentFolderId, folderPath: currentPath, folderName: currentFolderName };
    },
  };

})();
