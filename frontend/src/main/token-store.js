'use strict';

const path = require('path');
const crypto = require('crypto');

/** @returns {{get():string|null, set(token:string):void, clear():void, persistent:boolean}} */
function createTokenStore({ safeStorage, filePath, fs = require('fs') }) {
  const persistent = !!safeStorage.isEncryptionAvailable();
  // Holds the token after a successful set or read, so a read does not decrypt again.
  let memToken = null;

  function writeAtomic(data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch (rmErr) {
        // Keep the original error.
      }
      throw err;
    }
  }

  return {
    persistent,

    get() {
      if (memToken !== null) return memToken;
      if (!persistent) return null;
      try {
        const data = fs.readFileSync(filePath, 'utf8');
        const token = safeStorage.decryptString(Buffer.from(data, 'base64'));
        if (typeof token !== 'string' || token === '') return null;
        memToken = token;
        return token;
      } catch (err) {
        return null;
      }
    },

    set(token) {
      if (typeof token !== 'string' || token === '') {
        throw new TypeError('token must be a non-empty string');
      }
      if (persistent) {
        const encrypted = safeStorage.encryptString(token).toString('base64');
        writeAtomic(encrypted);
      }
      memToken = token;
    },

    clear() {
      memToken = null;
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    },
  };
}

module.exports = { createTokenStore };
