'use strict';

// Kept apart so scanner.js and engine-common.js can both use it without a require cycle.
function codeOf(err) {
  return (err && err.code) || 'read_failed';
}

module.exports = { codeOf };
