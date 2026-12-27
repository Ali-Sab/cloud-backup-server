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

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

function plural(count, word) {
  return count.toLocaleString() + ' ' + word + (count === 1 ? '' : 's');
}

function timeAgo(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return plural(minutes, 'minute') + ' ago';
  if (minutes < 24 * 60) return plural(Math.floor(minutes / 60), 'hour') + ' ago';
  return plural(Math.floor(minutes / (24 * 60)), 'day') + ' ago';
}

/** The part of the live line that the status words do not say; null hides the line. */
function liveDetail(text, statusText) {
  if (!text || text === statusText) return null;
  const said = statusText === 'Backup paused' ? 'Paused' : statusText;
  if (text === said) return null;
  if (!text.startsWith(said + ' · ')) return text;
  const rest = text.slice(said.length + 3);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** The words of one folder card. The live record wins over the server data.
 *  Only a recent check says 'Up to date': an upload alone does not show that
 *  every file got through. A folder that is not linked here (path null), or that
 *  no automatic backup watches, can change unseen, so it only says when it was checked.
 *  A scan that found changed files says 'Out of date'; a missing or failed scan never says 'Up to date'.
 *  @returns {{text:string, tone:'ok'|'info'|'warn'|'bad'|'busy'}} */
function folderCardStatus(folder, record, now, autoBackup, change) {
  const state = record ? record.state : null;
  if (state === 'error' || state === 'watch_failed') return { text: 'Backup failed', tone: 'bad' };
  if (state === 'paused') return { text: 'Backup paused', tone: 'warn' };
  if (state === 'running') return { text: 'Backing up', tone: 'busy' };
  if (state === 'queued') return { text: 'Waiting to back up', tone: 'busy' };
  const scanned = Boolean(change && change.ok);
  if (scanned && change.conflicts > 0) {
    return {
      text: 'Conflict · ' + plural(change.conflicts, 'file') + ' changed here and on the server',
      tone: 'warn',
    };
  }
  if (scanned && change.serverNewer > 0) {
    return { text: 'Newer on server · ' + plural(change.serverNewer, 'file'), tone: 'warn' };
  }
  if (scanned && change.changed > 0) {
    // With automatic backup on, a run will start by itself.
    const tail = autoBackup === false ? ' to back up' : ' waiting to back up';
    return { text: 'Out of date · ' + plural(change.changed, 'file') + tail, tone: 'warn' };
  }
  const checked = folder.last_checked_at;
  if (checked && now - checked <= STALE_MS) {
    // A scan that could not run never gives 'Up to date'.
    return folder.path === null || autoBackup === false || !scanned
      ? { text: 'Checked ' + timeAgo(now - checked), tone: 'info' }
      : { text: 'Up to date', tone: 'ok' };
  }
  const uploaded = folder.last_backup_at;
  if (uploaded) {
    return {
      text: 'Last upload ' + timeAgo(now - uploaded),
      tone: now - uploaded > STALE_MS ? 'warn' : 'info',
    };
  }
  return { text: 'Nothing backed up yet', tone: 'warn' };
}

/** The card statuses -> the line above the folder list.
 *  @returns {{text:string, tone:'ok'|'info'|'warn'|'bad'|'busy'}} */
function overallStatus(statuses, autoBackup) {
  const attention = statuses.filter((s) => s.tone === 'warn' || s.tone === 'bad');
  if (attention.length > 0) {
    return {
      text: plural(attention.length, 'folder') + (attention.length === 1 ? ' needs' : ' need') + ' attention'
        + (autoBackup === false ? ' · automatic backup is off' : ''),
      tone: attention.some((s) => s.tone === 'bad') ? 'bad' : 'warn',
    };
  }
  if (autoBackup === false) return { text: 'Automatic backup is off', tone: 'warn' };
  if (statuses.some((s) => s.tone === 'busy')) return { text: 'Backing up…', tone: 'busy' };
  if (statuses.every((s) => s.tone === 'ok')) return { text: 'All folders up to date', tone: 'ok' };
  return { text: 'No folder needs attention', tone: 'info' };
}

/** Scheduler snapshot -> tray tooltip. Precedence: running, auto-backup off
 *  (started and disabled), queued, error (most recent), paused, watch failed,
 *  all linked folders done, else the app name. Never claims up to date while
 *  a linked folder has no done record or its last run was not clean. A failed
 *  manual run counts as an error. */
function trayTooltipText(snapshot, nameOf) {
  if (!snapshot || typeof snapshot !== 'object') return 'Cloud Backup';
  const running = Array.isArray(snapshot.running) ? snapshot.running.length : 0;
  if (running > 0) return 'Backing up ' + running + (running === 1 ? ' folder' : ' folders');
  const linked = Array.isArray(snapshot.linked) ? snapshot.linked : [];
  const scans = snapshot.changes && typeof snapshot.changes === 'object' ? snapshot.changes : {};
  const scanOf = (id) => scans[id];
  let outOfDate = 0;
  let decisions = 0;
  for (const id of linked) {
    const scan = scanOf(id);
    if (!scan) continue;
    if (scan.ok && scan.changed > 0) outOfDate += scan.changed;
    decisions += (Number(scan.conflicts) || 0) + (Number(scan.serverNewer) || 0);
  }
  const outText = outOfDate + (outOfDate === 1 ? ' file' : ' files') + ' to back up';
  if (snapshot.started === true && snapshot.enabled === false) {
    return outOfDate > 0 ? 'Automatic backup is off · ' + outText : 'Auto-backup off';
  }
  const queued = Array.isArray(snapshot.queued) ? snapshot.queued.length : 0;
  if (queued > 0) return 'Waiting to back up ' + queued + (queued === 1 ? ' folder' : ' folders');
  const states = snapshot.states || {};
  let errorRecord = null;
  let pausedReason = null;
  let watchRecord = null;
  const unclean = snapshot.unclean || {};
  for (const key of Object.keys(unclean)) {
    const mark = unclean[key];
    if (mark.failed && (!errorRecord || mark.at >= errorRecord.at)) {
      errorRecord = { folderId: Number(key), at: mark.at };
    }
  }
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
  if (outOfDate > 0) return outText;
  if (decisions > 0) {
    return decisions + (decisions === 1 ? ' file needs a decision' : ' files need a decision');
  }
  if (linked.length > 0
    && linked.every((id) => states[id] && states[id].state === 'done' && !unclean[id]
      && scanOf(id) && scanOf(id).ok && scanOf(id).changed === 0)) {
    return 'All folders up to date';
  }
  return 'Cloud Backup';
}

const api = {
  formatClock, progressText, folderLiveLine, trayTooltipText, folderCardStatus, overallStatus,
  liveDetail,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else window.FolderStateText = api;
