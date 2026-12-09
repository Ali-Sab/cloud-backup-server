'use strict';

/** '14:32' style local clock; used for run and retry times. */
function formatClock(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** Engine progress event -> running-run text; null when not a progress phase. */
function progressText(progress) {
  if (!progress || typeof progress !== 'object') return null;
  if (progress.phase === 'scanning') return 'Scanning…';
  if (progress.phase === 'hashing') {
    return 'Checking files · ' + (Number(progress.done) || 0) + ' / ' + (Number(progress.total) || 0);
  }
  if (progress.phase === 'uploading') {
    return 'Backing up · ' + (Number(progress.done) || 0) + ' / ' + (Number(progress.total) || 0)
      + ' uploaded';
  }
  return null;
}

/** Scheduler record -> card live line; null hides the line.
 *  'done' hides it (the stats row shows the last successful backup);
 *  'idle' clears a stale watch_failed line; a dropped folder never has a
 *  record, so not_linked/folder_deleted/folder_in_bin render nothing. */
function folderLiveLine(record, progress) {
  if (!record || typeof record.state !== 'string') return null;
  switch (record.state) {
    case 'queued': return 'Waiting to back up';
    case 'running': {
      const suffix = progressText(progress);
      if (!suffix) return 'Backing up';
      // Only uploading carries the run prefix in its own text; scanning and
      // hashing say what they are doing, so "Backing up · Checking files"
      // would read twice.
      return suffix;
    }
    case 'done': return null;
    case 'error':
      return typeof record.retryAt === 'number'
        ? 'Backup failed · retrying at ' + formatClock(record.retryAt) : 'Backup failed';
    case 'paused':
      if (record.reason === 'signed_out') return 'Paused · signed out';
      if (record.reason === 'auth_unavailable') {
        return typeof record.retryAt === 'number'
          ? 'Paused · cannot check sign-in · retrying at ' + formatClock(record.retryAt)
          : 'Paused · cannot check sign-in';
      }
      return 'Paused';
    case 'watch_failed': return 'Watching this folder failed · retrying';
    case 'idle': return null;
    default: return null;
  }
}

/** Age-only health ('green'|'amber'|'red') -> the word users read for that
 *  state. Shared by the dashboard dot title and the freshness bar label, so
 *  the two can never disagree. Null for anything else, so a caller cannot
 *  render an unknown state. */
function folderAgeWord(health) {
  if (health === 'green') return 'Backed up recently';
  if (health === 'amber') return 'Backup is more than 24 hours old';
  if (health === 'red') return 'Never backed up';
  return null;
}

/** Scheduler snapshot -> tray tooltip. Precedence: running, auto-backup off
 *  (started and disabled), queued, error (most recent), paused, watch failed,
 *  all linked folders done, else the app name. Never claims up to date while
 *  a linked folder has no done record. */
function trayTooltipText(snapshot, nameOf) {
  if (!snapshot || typeof snapshot !== 'object') return 'Cloud Backup';
  const running = Array.isArray(snapshot.running) ? snapshot.running.length : 0;
  if (running > 0) return 'Backing up ' + running + (running === 1 ? ' folder' : ' folders');
  if (snapshot.started === true && snapshot.enabled === false) return 'Auto-backup off';
  const queued = Array.isArray(snapshot.queued) ? snapshot.queued.length : 0;
  if (queued > 0) return 'Waiting to back up ' + queued + (queued === 1 ? ' folder' : ' folders');
  const states = snapshot.states || {};
  const linked = Array.isArray(snapshot.linked) ? snapshot.linked : [];
  let errorRecord = null;
  let pausedReason = null;
  let watchRecord = null;
  for (const key of Object.keys(states)) {
    const record = states[key];
    if (!record || typeof record !== 'object') continue;
    if (record.state === 'error'
      && (!errorRecord || (record.at || 0) >= (errorRecord.at || 0))) errorRecord = record;
    else if (record.state === 'paused' && !pausedReason) pausedReason = record.reason || 'paused';
    else if (record.state === 'watch_failed'
      && (!watchRecord || (record.at || 0) >= (watchRecord.at || 0))) watchRecord = record;
  }
  if (errorRecord) {
    const name = typeof nameOf === 'function' ? nameOf(errorRecord.folderId) : '';
    return 'Last error in ' + (name || 'a folder');
  }
  if (pausedReason === 'signed_out') return 'Backup paused · signed out';
  if (pausedReason === 'auth_unavailable') return 'Backup paused · cannot check sign-in';
  if (pausedReason) return 'Backup paused';
  if (watchRecord) {
    const name = typeof nameOf === 'function' ? nameOf(watchRecord.folderId) : '';
    return 'Watching ' + (name || 'a folder') + ' failed · retrying';
  }
  if (linked.length > 0
    && linked.every((id) => states[id] && states[id].state === 'done')) {
    return 'All folders up to date';
  }
  return 'Cloud Backup';
}

const api = { formatClock, progressText, folderLiveLine, trayTooltipText, folderAgeWord };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else window.FolderStateText = api;
