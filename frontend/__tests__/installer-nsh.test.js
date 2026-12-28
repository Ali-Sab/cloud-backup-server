/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const manifest = require('../package.json');
const { WIN_NAME } = require('../src/main/login-item');

const FILE = path.join(__dirname, '..', 'installer', 'installer.nsh');
const RUN = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const APPROVED = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';

/** The script lines without comments and blank lines. */
const lines = () => fs.readFileSync(FILE, 'utf8').split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '' && !line.startsWith(';') && !line.startsWith('#'));

test('package.json gives the script to the NSIS installer', () => {
  expect(manifest.build.nsis.include).toBe('installer/installer.nsh');
});

test('an uninstall, not an update, removes the two start-at-login entries', () => {
  expect(WIN_NAME).toBe('Cloud Backup');
  // The whole script: a delete outside the block would also run during an update.
  expect(lines()).toEqual([
    '!macro customUnInstall',
    '${ifNot} ${isUpdated}',
    `DeleteRegValue HKCU "${RUN}" "${WIN_NAME}"`,
    `DeleteRegValue HKCU "${APPROVED}" "${WIN_NAME}"`,
    '${endIf}',
    '!macroend',
  ]);
});
