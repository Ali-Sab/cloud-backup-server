'use strict';

// Identity shared by the harness and the smoke suite: the same account, token
// and device name, so a harness run and a smoke run see the same server state.
// These are dev fixtures for a loopback fake; never reuse them as real secrets.

module.exports = Object.freeze({
  TOKEN: 'harness-token',
  OLD_LAPTOP_TOKEN: 'old-laptop-token',
  SUBJECT: 'Harness User',
  ACCOUNT_ID: 'a'.repeat(32),
  DEVICE_NAME: 'harness-pc',
  // Seeded readme.txt v1. It must stay unlike the current version so a preview
  // that serves the wrong version cannot pass.
  SEED_V1_TEXT: '12 bytes txt',
  // Seeded cloud-only file, so a download has a known payload to compare.
  SERVER_ONLY_TEXT: 'This file is on the server, not on this PC.\n',
  // Server-only day folders in Projects for HARNESS_PHONE_FOLDERS=1.
  SERVER_DAY_FILES: Object.freeze([
    Object.freeze({ path: '2026-03-15/IMG_0001.jpg', text: 'photo of the fifteenth' }),
    Object.freeze({ path: '2026-03-15/Live/IMG_0001.jpg.mov', text: 'motion of the fifteenth' }),
    Object.freeze({ path: '2026-03-16/IMG_0002.jpg', text: 'photo of the sixteenth' }),
    Object.freeze({ path: '2026-03-16/Live/IMG_0002.jpg.mov', text: 'motion of the sixteenth' }),
  ]),
  // Staged phone files for HARNESS_PHONE_IMPORT=1.
  PHONE_FILES: Object.freeze([
    Object.freeze({ path: 'IMG_0001.jpg', text: 'first phone photo' }),
    Object.freeze({ path: 'IMG_0002.jpg', text: 'second phone photo' }),
  ]),
  // Documents files for HARNESS_DELETE_WARNINGS=1 (desktop delete-warning flow).
  // Each file's last version is the local copy the flow writes; earlier versions
  // and device names set who added the file. device: null uses the harness default.
  DELETE_WARNING_FILES: Object.freeze([
    Object.freeze({ path: 'warn-phone.txt', versions: Object.freeze([
      Object.freeze({ text: 'phone one\n', device: 'phone import' }),
      Object.freeze({ text: 'phone two\n', device: 'phone import' }),
    ]) }),
    Object.freeze({ path: 'warn-mixed.txt', versions: Object.freeze([
      Object.freeze({ text: 'mixed one\n', device: null }),
      Object.freeze({ text: 'mixed two\n', device: 'phone import' }),
    ]) }),
    Object.freeze({ path: 'warn-computer.txt', versions: Object.freeze([
      Object.freeze({ text: 'computer one\n', device: null }),
      Object.freeze({ text: 'computer two\n', device: null }),
    ]) }),
  ]),
});
