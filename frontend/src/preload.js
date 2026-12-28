'use strict';

// The sandboxed preload cannot load local files, so the channel names are
// written here. __tests__/preload.test.js checks them against src/main/ipc.js.
const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, count) {
  return (...args) => ipcRenderer.invoke(channel, ...args.slice(0, count));
}

function on(channel) {
  return (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

// Only the fixed surface below is exposed. No ipcRenderer, no event object.
contextBridge.exposeInMainWorld('electronAPI', {
  getAppState: invoke('app:get-state', 0),
  setServerUrl: invoke('server:set-url', 1),
  signIn: invoke('auth:sign-in', 0),
  cancelSignIn: invoke('auth:cancel-sign-in', 0),
  signOut: invoke('auth:sign-out', 0),
  apiRequest: invoke('api:request', 1),
  setSettings: invoke('settings:set', 1),
  selectDirectory: invoke('folders:select-directory', 0),
  linkFolder: invoke('folders:link', 2),
  unlinkFolder: invoke('folders:unlink', 1),
  getFolderLinks: invoke('folders:links', 0),
  previewExclusions: invoke('exclusions:preview', 1),
  setSkipFile: invoke('folders:skip', 3),
  readDirectory: invoke('local:read-directory', 1),
  openFile: invoke('local:open', 2),
  readFilePreview: invoke('local:preview', 2),
  backupFolder: invoke('engine:backup-folder', 1),
  backupFile: invoke('engine:backup-file', 2),
  moveToCloudOnly: invoke('engine:move-to-cloud-only', 2),
  restoreVersion: invoke('engine:restore', 1),
  cancelRestore: invoke('engine:cancel-restore', 1),
  localStatus: invoke('engine:local-status', 1),
  readServerPreview: invoke('engine:server-preview', 1),
  openMedia: invoke('media:open', 1),
  closeMedia: invoke('media:close', 1),
  getSchedulerState: invoke('scheduler:state', 0),
  downloadAll: invoke('download:start', 2),
  downloadList: invoke('download:list', 2),
  cancelDownload: invoke('download:cancel', 0),
  getDownload: invoke('download:state', 0),
  getChanges: invoke('changes:get', 0),
  refreshChanges: invoke('changes:refresh', 1),
  getUpdateState: invoke('updates:get-state', 0),
  checkForUpdates: invoke('updates:check', 0),
  downloadUpdate: invoke('updates:download', 0),
  installUpdate: invoke('updates:install', 0),
  openReleasePage: invoke('updates:release-page', 0),
  getUpdatePrompt: invoke('updates:prompt', 0),
  answerUpdatePrompt: invoke('updates:answer', 1),
  getAppInfo: invoke('app:info', 0),
  openLink: invoke('app:open-link', 1),
  takeNavigation: invoke('app:take-navigation', 0),
  showLog: invoke('app:show-log', 0),
  openReleaseNotes: invoke('app:open-release-notes', 0),
  setWindowBackground: invoke('window:set-background', 1),

  onAuthExpired: on('auth-expired'),
  onBackupProgress: on('backup-progress'),
  onDirectoryChange: on('directory-changed'),
  onSchedulerState: on('backup-scheduler-state'),
  onDownloadProgress: on('download-progress'),
  onFolderChanges: on('folder-changes'),
  onUpdateState: on('update-state'),
  onUpdatePrompt: on('update-prompt'),
  onNavigate: on('navigate'),
});
