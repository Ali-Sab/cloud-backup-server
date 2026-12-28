/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');

const PRELOAD = path.join(__dirname, '../src/preload.js');

/** Preload name, channel and number of listed arguments, as in the contract. */
const INVOKE = [
  ['getAppState', 'app:get-state', 0],
  ['setServerUrl', 'server:set-url', 1],
  ['signIn', 'auth:sign-in', 0],
  ['cancelSignIn', 'auth:cancel-sign-in', 0],
  ['signOut', 'auth:sign-out', 0],
  ['apiRequest', 'api:request', 1],
  ['setSettings', 'settings:set', 1],
  ['selectDirectory', 'folders:select-directory', 0],
  ['linkFolder', 'folders:link', 2],
  ['unlinkFolder', 'folders:unlink', 1],
  ['getFolderLinks', 'folders:links', 0],
  // The preload name differs from the CHANNELS key here (the fourth field).
  ['previewExclusions', 'exclusions:preview', 1, 'exclusionsPreview'],
  ['setSkipFile', 'folders:skip', 3],
  ['readDirectory', 'local:read-directory', 1],
  ['openFile', 'local:open', 2],
  ['readFilePreview', 'local:preview', 2],
  ['backupFolder', 'engine:backup-folder', 1],
  ['backupFile', 'engine:backup-file', 2],
  ['moveToCloudOnly', 'engine:move-to-cloud-only', 2],
  ['restoreVersion', 'engine:restore', 1],
  ['cancelRestore', 'engine:cancel-restore', 1],
  ['localStatus', 'engine:local-status', 1],
  ['readServerPreview', 'engine:server-preview', 1],
  ['openMedia', 'media:open', 1],
  ['closeMedia', 'media:close', 1],
  ['getSchedulerState', 'scheduler:state', 0],
  ['downloadAll', 'download:start', 2],
  ['downloadList', 'download:list', 2],
  ['cancelDownload', 'download:cancel', 0],
  ['getDownload', 'download:state', 0],
  // The preload name differs from the CHANNELS key here (the fourth field).
  ['getChanges', 'changes:get', 0, 'changesGet'],
  ['refreshChanges', 'changes:refresh', 1, 'changesRefresh'],
  ['getUpdateState', 'updates:get-state', 0],
  ['checkForUpdates', 'updates:check', 0],
  ['downloadUpdate', 'updates:download', 0],
  ['installUpdate', 'updates:install', 0],
  ['openReleasePage', 'updates:release-page', 0],
  ['getUpdatePrompt', 'updates:prompt', 0],
  ['answerUpdatePrompt', 'updates:answer', 1],
  ['getAppInfo', 'app:info', 0],
  ['openLink', 'app:open-link', 1],
  ['takeNavigation', 'app:take-navigation', 0],
  ['showLog', 'app:show-log', 0],
  ['openReleaseNotes', 'app:open-release-notes', 0],
  ['setWindowBackground', 'window:set-background', 1],
];

const ON = [
  ['onAuthExpired', 'auth-expired', 'AUTH_EXPIRED'],
  ['onBackupProgress', 'backup-progress', 'BACKUP_PROGRESS'],
  ['onDirectoryChange', 'directory-changed', 'DIRECTORY_CHANGED'],
  ['onSchedulerState', 'backup-scheduler-state', 'BACKUP_SCHEDULER_STATE'],
  ['onDownloadProgress', 'download-progress', 'DOWNLOAD_PROGRESS'],
  ['onFolderChanges', 'folder-changes', 'FOLDER_CHANGES'],
  ['onUpdateState', 'update-state', 'UPDATE_STATE'],
  ['onUpdatePrompt', 'update-prompt', 'UPDATE_PROMPT'],
  ['onNavigate', 'navigate', 'NAVIGATE'],
];

/** Loads the preload on a fresh Electron mock. */
function load() {
  jest.resetModules();
  const electron = require('electron');
  electron.contextBridge.exposeInMainWorld = jest.fn();
  electron.ipcRenderer.invoke = jest.fn(() => Promise.resolve({ ok: true, data: {} }));
  electron.ipcRenderer.on = jest.fn();
  electron.ipcRenderer.removeListener = jest.fn();
  require('../src/preload');
  const exposed = electron.contextBridge.exposeInMainWorld;
  const api = exposed.mock.calls.length ? exposed.mock.calls[0][1] : undefined;
  const { CHANNELS, EVENTS } = require('../src/main/ipc');
  return { electron, exposed, api, ipc: electron.ipcRenderer, CHANNELS, EVENTS };
}

describe('preload surface', () => {
  test('P1: exposes only electronAPI, with exactly the 54 methods', () => {
    const t = load();
    expect(t.exposed).toHaveBeenCalledTimes(1);
    expect(t.exposed.mock.calls[0][0]).toBe('electronAPI');
    const names = [...INVOKE, ...ON].map(([name]) => name).sort();
    expect(names).toHaveLength(54);
    expect(Object.keys(t.api).sort()).toEqual(names);
    for (const name of names) expect(typeof t.api[name]).toBe('function');
    expect(Object.keys(t.CHANNELS).sort()).toEqual(INVOKE.map(([name, , , key]) => key || name).sort());
    expect(t.ipc.invoke).not.toHaveBeenCalled();
  });

  test.each(INVOKE)('P2: %s invokes %s with its %d listed arguments only', async (name, channel, count, key = name) => {
    const t = load();
    const result = Promise.resolve({ ok: true, data: { name } });
    t.ipc.invoke.mockReturnValue(result);
    const args = [{ a: 1 }, 'second', 'extra', { more: true }];
    await expect(t.api[name](...args)).resolves.toEqual({ ok: true, data: { name } });
    expect(t.CHANNELS[key]).toBe(channel);
    expect(t.ipc.invoke).toHaveBeenCalledTimes(1);
    expect(t.ipc.invoke.mock.calls[0]).toStrictEqual([channel, ...args.slice(0, count)]);
  });

  test.each(ON)('P3: %s passes only the data and returns its own unsubscribe', (name, channel, key) => {
    const t = load();
    const first = jest.fn();
    const second = jest.fn();
    const offFirst = t.api[name](first);
    const offSecond = t.api[name](second);
    expect(t.EVENTS[key]).toBe(channel);
    expect(t.ipc.on.mock.calls.map((c) => c[0])).toEqual([channel, channel]);
    const [listenerA, listenerB] = t.ipc.on.mock.calls.map((c) => c[1]);
    const data = { folderId: 7 };
    listenerA({ sender: 'the event object' }, data);
    expect(first.mock.calls).toStrictEqual([[data]]);
    expect(second).not.toHaveBeenCalled();
    expect(t.ipc.removeListener).not.toHaveBeenCalled();
    offSecond();
    expect(t.ipc.removeListener.mock.calls[0][0]).toBe(channel);
    expect(t.ipc.removeListener.mock.calls[0][1]).toBe(listenerB);
    offFirst();
    expect(t.ipc.removeListener.mock.calls[1][1]).toBe(listenerA);
    expect(t.ipc.removeListener).toHaveBeenCalledTimes(2);
  });

  test('P4: requires only electron and writes each channel string itself', () => {
    const source = fs.readFileSync(PRELOAD, 'utf8');
    expect(source.match(/require\s*\(/g)).toHaveLength(1);
    expect(source).toMatch(/require\(\s*['"]electron['"]\s*\)/);
    expect(source).not.toMatch(/\bimport\b/);
    for (const [, channel] of [...INVOKE, ...ON]) {
      expect(source.includes(`'${channel}'`) || source.includes(`"${channel}"`)).toBe(true);
    }
  });
});
