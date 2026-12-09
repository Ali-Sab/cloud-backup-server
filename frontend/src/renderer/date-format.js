'use strict';

/**
 * The one date/time vocabulary for every user-visible timestamp.
 *
 * formatDateTime(ms) is the single absolute format: locale-aware, short
 * month, two-digit hour and minute, no seconds. relativeTime(ms) is the
 * single relative vocabulary for the two toggle surfaces (the dashboard
 * "Last backup" stat and the Activity Log time cell); past 30 days it
 * returns the absolute form, because a day count past 30 says less than
 * the date itself.
 *
 * The retry clock in folder-state-text.js (formatClock) is a time-of-day
 * clock, not a date, and is deliberately not part of this vocabulary.
 *
 * Exposes: window.DateFormat = { formatDateTime, relativeTime }
 */

/** The one absolute format. Falsy or zero → '—'.
 *  @param {number} ms  Unix milliseconds
 *  @returns {string} */
function formatDateTime(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

/** Relative words for the two toggle surfaces. 'just now' under a minute;
 *  past 30 days the absolute format takes over (see the header comment).
 *  @param {number} ms  Unix milliseconds
 *  @returns {string} */
function relativeTime(ms) {
  const secs = Math.floor((Date.now() - ms) / 1000);
  if (secs < 60) return 'just now';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return mins + 'm ago';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours + 'h ago';
  const days = Math.floor(hours / 24);
  if (days < 30) return days + 'd ago';
  return formatDateTime(ms);
}

const dateFormatApi = { formatDateTime, relativeTime };
if (typeof module !== 'undefined' && module.exports) module.exports = dateFormatApi;
else window.DateFormat = dateFormatApi;
