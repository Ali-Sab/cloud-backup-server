'use strict';

// Identity shared by the harness and the smoke suite: the same account, token
// and device name, so a harness run and a smoke run see the same server state.

module.exports = Object.freeze({
  TOKEN: 'harness-token',
  OLD_LAPTOP_TOKEN: 'old-laptop-token',
  SUBJECT: 'Harness User',
  ACCOUNT_ID: 'a'.repeat(32),
  DEVICE_NAME: 'harness-pc',
});
