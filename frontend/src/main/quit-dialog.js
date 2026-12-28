'use strict';

const QUIT = ['Keep running', 'Quit anyway'];
const TEXT = Object.freeze({
  backup: {
    message: 'Quit while a backup is running?',
    detail: 'The files that are not uploaded yet wait until the next backup.',
    buttons: QUIT,
  },
  download: {
    message: 'Quit while a download is running?',
    detail: 'The files that are not downloaded yet are not saved to this computer. Start the download again later.',
    buttons: QUIT,
  },
  both: {
    message: 'Quit while a backup and a download are running?',
    detail: 'The files that are not copied yet are left unfinished. Run the backup and the download again later.',
    buttons: QUIT,
  },
  install: {
    message: 'Install the update while a backup or download is running?',
    detail: 'The files that are not copied yet are left unfinished.',
    buttons: ['Not now', 'Install and restart'],
  },
});

/** showMessageBox options for 'backup' | 'download' | 'both' | 'install'. Button 1 goes on. */
function quitDialogOptions(kind) {
  const { message, detail, buttons } = TEXT[kind];
  return {
    type: 'warning', title: 'Cloud Backup', noLink: true, defaultId: 0, cancelId: 0,
    message, detail, buttons: [...buttons],
  };
}

module.exports = { quitDialogOptions };
