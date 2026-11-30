'use strict';

const crypto = require('crypto');
const path = require('path');

/** true for a non-null, non-array object */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Sync. Atomic: parent mkdir, tmp `${filePath}.<8 hex>.tmp` (mode 0o600, flag 'wx'), rename.
 * On failure removes the tmp file and throws the first error.
 */
function writeFileAtomic(filePath, data, { fs = require('fs') } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (rmErr) {
      // The first error is the one the caller needs.
    }
    throw err;
  }
}

module.exports = { isPlainObject, writeFileAtomic };
