'use strict';

// The upload sha the fake server checks, so a flow can compare what it wrote
// with what the server recorded.

const crypto = require('crypto');

module.exports = function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
};
