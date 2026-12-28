'use strict';

const path = require('path');

const MAX_BYTES = 512 * 1024;
// No slash, backslash or space, so a path or a message cannot get into the log.
const SAFE = /^[A-Za-z0-9_.:-]{0,64}$/;

function safe(value) {
  if (typeof value === 'boolean' || Number.isFinite(value)) return String(value);
  return typeof value === 'string' && SAFE.test(value) ? value : '?';
}

/** @returns {{file:string, info:(event, fields?)=>void, error:(event, fields?)=>void}} */
function createLogger({ file, fs = require('fs'), now = Date.now, maxBytes = MAX_BYTES }) {
  function write(level, event, fields = {}) {
    const extra = Object.keys(fields).map((name) => ` ${safe(name)}=${safe(fields[name])}`).join('');
    const line = `${new Date(now()).toISOString()} ${level} ${safe(event)}${extra}\n`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch (err) {
        // No file yet.
      }
      if (size + Buffer.byteLength(line) > maxBytes) fs.renameSync(file, file.replace(/\.log$/, '.old.log'));
      fs.appendFileSync(file, line, { mode: 0o600 });
    } catch (err) {
      // The log is optional: a failed write must not stop the app.
    }
  }
  return {
    file,
    info: (event, fields) => write('INFO', event, fields),
    error: (event, fields) => write('ERROR', event, fields),
  };
}

module.exports = { createLogger, MAX_BYTES };
