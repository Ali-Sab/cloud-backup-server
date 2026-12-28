/** @jest-environment node */

'use strict';

const { quitDialogOptions } = require('../src/main/quit-dialog');

const QUIT = ['Keep running', 'Quit anyway'];

test.each([
  ['backup', 'Quit while a backup is running?',
    'The files that are not uploaded yet wait until the next backup.', QUIT],
  ['download', 'Quit while a download is running?',
    'The files that are not downloaded yet are not saved to this computer. Start the download again later.', QUIT],
  ['both', 'Quit while a backup and a download are running?',
    'The files that are not copied yet are left unfinished. Run the backup and the download again later.', QUIT],
  ['install', 'Install the update while a backup or download is running?',
    'The files that are not copied yet are left unfinished.', ['Not now', 'Install and restart']],
])('the %s warning', (kind, message, detail, buttons) => {
  expect(quitDialogOptions(kind)).toStrictEqual({
    type: 'warning', title: 'Cloud Backup', noLink: true, defaultId: 0, cancelId: 0,
    message, detail, buttons,
  });
});
