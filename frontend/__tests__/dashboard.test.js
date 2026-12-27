/**
 * Tests for dashboard.js: the pure helpers and the exclusions editor.
 */

'use strict';

global.window = global.window || {};
window._testMode = true;

const dashboard = require('../src/renderer/dashboard');
const { deferred } = require('./helpers/tmp');

const { mergeFolderLinks } = dashboard;

describe('exports', () => {
  test('the age-only dot and bar helpers are gone', () => {
    expect(Object.keys(dashboard)).toEqual(['mergeFolderLinks']);
  });
});

describe('mergeFolderLinks', () => {
  const folders = [
    { id: 1, name: 'Docs', file_count: 1, total_bytes: 10 },
    { id: 2, name: 'Photos', file_count: 0, total_bytes: 0 },
  ];

  test('a linked folder gets its local path, an unlinked one gets null', () => {
    const out = mergeFolderLinks(folders, { links: { 1: '/home/u/Docs' } });
    expect(out).toHaveLength(2);
    expect(out[0].path).toBe('/home/u/Docs');
    expect(out[1].path).toBeNull();
  });

  test('accepts the links map itself as well as the getFolderLinks data', () => {
    expect(mergeFolderLinks(folders, { 1: '/home/u/Docs' })[0].path).toBe('/home/u/Docs');
  });

  test.each([
    ['an empty object', {}],
    ['a null links value', null],
    ['an undefined links value', undefined],
    ['an empty links map', { links: {} }],
  ])('%s gives every folder a null path', (_label, links) => {
    const out = mergeFolderLinks(folders, links);
    expect(out.map((f) => f.path)).toEqual([null, null]);
  });

  test('link keys without a matching folder are dropped', () => {
    const out = mergeFolderLinks(folders, { links: { 1: '/home/u/Docs', 99: '/other' } });
    expect(out.map((f) => f.id)).toEqual([1, 2]);
    expect(out.map((f) => f.path)).toEqual(['/home/u/Docs', null]);
  });

  test('does not mutate the inputs and returns item copies', () => {
    const before = JSON.stringify(folders);
    const out = mergeFolderLinks(folders, { links: { 1: '/home/u/Docs' } });
    expect(JSON.stringify(folders)).toBe(before);
    expect(out[0]).not.toBe(folders[0]);
    out[0].path = '/changed';
    expect(folders[0].path).toBeUndefined();
  });
});

describe('exclusions editor', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  test('a rule added during a preview keeps the stale paths out', async () => {
    document.body.innerHTML = `
      <div id="file-browser" class="hidden"></div>
      <div id="history" class="hidden"></div>
      <div id="account" class="hidden"></div>
      <div id="settings" class="hidden"></div>
      <div id="dashboard" class="hidden"></div>`;

    const savedPatterns = ['*.log', '*.tmp'];
    const previews = [];
    window.Files = { show: jest.fn(), hide: jest.fn(), engineSummaryToast: jest.fn() };
    window.UI = { toast: jest.fn() };
    window.DateFormat = require('../src/renderer/date-format');
    window.API = {
      getFolders: jest.fn(async () => ({
        ok: true, json: async () => ({ folders: [{ id: 7, name: 'Docs' }] }),
      })),
      getExclusions: jest.fn(async () => ({ ok: true, json: async () => ({ patterns: savedPatterns }) })),
      putExclusions: jest.fn(),
    };
    window.electronAPI = {
      getFolderLinks: jest.fn(async () => ({ ok: true, data: { links: { 7: '/data/docs' } } })),
      getAppState: jest.fn(async () => ({
        ok: true, data: { autoBackup: true, serverUrl: 'https://server.example' },
      })),
      getSchedulerState: jest.fn(async () => ({ ok: true, data: { states: {}, unclean: {} } })),
      getChanges: jest.fn(async () => ({ ok: true, data: {} })),
      refreshChanges: jest.fn(),
      onBackupProgress: jest.fn(),
      onSchedulerState: jest.fn(),
      onFolderChanges: jest.fn(),
      previewExclusions: jest.fn(() => {
        const d = deferred();
        previews.push(d);
        return d.promise;
      }),
    };

    // A fresh load with the browser half enabled: the first load returned early in test mode.
    jest.resetModules();
    window._testMode = false;
    require('../src/renderer/dashboard');
    await window.Dashboard.show();

    document.querySelector('.folder-card .exclusions-folder-btn').click();
    const modal = document.getElementById('exclusions-modal');
    const previewBtn = modal.querySelector('.exclusion-preview-btn');
    await flush();
    expect(previewBtn.disabled).toBe(false);

    // Preview 1, then add and remove a rule before the answer arrives: the list is
    // not dirty again, so the button is usable while preview 1 is still pending.
    previewBtn.click();
    const input = modal.querySelector('.exclusion-input');
    input.value = '*.bak';
    modal.querySelector('.exclusion-add-btn').click();
    modal.querySelectorAll('.exclusion-rule')[2].querySelector('.exclusion-remove').click();
    expect(previewBtn.disabled).toBe(false);

    // Preview 2 starts. Preview 1's late answer must neither render nor re-enable the button.
    previewBtn.click();
    previews[0].resolve({ ok: true, data: { paths: ['a/x.log', 'b/y.log'], count: 2, truncated: false } });
    await flush();
    expect(previewBtn.disabled).toBe(true);
    expect(modal.querySelector('.exclusion-preview-summary').textContent).toBe('');
    expect(modal.querySelectorAll('.exclusion-preview-item')).toHaveLength(0);

    // Preview 2 renders.
    previews[1].resolve({ ok: true, data: { paths: ['a/x.log', 'b/y.log'], count: 2, truncated: false } });
    await flush();
    expect(modal.querySelector('.exclusion-preview-summary').textContent).toBe('2 paths would be skipped');
    expect(modal.querySelectorAll('.exclusion-preview-item')).toHaveLength(2);
    expect(previewBtn.disabled).toBe(false);

    // A move clears the shown preview; Up restores the saved order, so Preview returns.
    modal.querySelectorAll('.exclusion-rule')[0].querySelector('.exclusion-down').click();
    expect(modal.querySelector('.exclusion-preview-summary').textContent).toBe('');
    expect(modal.querySelectorAll('.exclusion-preview-item')).toHaveLength(0);
    modal.querySelectorAll('.exclusion-rule')[1].querySelector('.exclusion-up').click();
    expect(previewBtn.disabled).toBe(false);

    // A fresh preview, then Remove clears it too.
    previewBtn.click();
    previews[2].resolve({ ok: true, data: { paths: ['a/x.log', 'b/y.log'], count: 2, truncated: false } });
    await flush();
    expect(modal.querySelectorAll('.exclusion-preview-item')).toHaveLength(2);
    modal.querySelectorAll('.exclusion-rule')[0].querySelector('.exclusion-remove').click();
    expect(modal.querySelector('.exclusion-preview-summary').textContent).toBe('');
    expect(modal.querySelectorAll('.exclusion-preview-item')).toHaveLength(0);
  });
});

describe('change scan fields on folder cards', () => {
  const HOUR = 60 * 60 * 1000;
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const folder = {
    id: 7, name: 'Docs', file_count: 0, total_bytes: 0, missing_count: 0,
    last_checked_at: Date.now() - HOUR, last_backup_at: Date.now() - HOUR,
    path: '/data/docs',
  };

  function boot(changes, links = { 7: '/data/docs' }) {
    if (window.Dashboard && typeof window.Dashboard.hide === 'function') window.Dashboard.hide();
    document.body.innerHTML = `
      <div id="file-browser" class="hidden"></div>
      <div id="history" class="hidden"></div>
      <div id="account" class="hidden"></div>
      <div id="settings" class="hidden"></div>
      <div id="dashboard" class="hidden"></div>`;
    window.Files = { show: jest.fn(), hide: jest.fn(), engineSummaryToast: jest.fn() };
    window.UI = { toast: jest.fn() };
    window.DateFormat = require('../src/renderer/date-format');
    window.FolderStateText = require('../src/renderer/folder-state-text');
    const changeListeners = [];
    window.API = {
      getFolders: jest.fn(async () => ({
        ok: true, json: async () => ({ folders: [folder] }),
      })),
    };
    window.electronAPI = {
      getFolderLinks: jest.fn(async () => ({ ok: true, data: { links } })),
      getAppState: jest.fn(async () => ({ ok: true, data: { autoBackup: true } })),
      getSchedulerState: jest.fn(async () => ({ ok: true, data: { states: {}, unclean: {} } })),
      getChanges: jest.fn(async () => ({ ok: true, data: changes })),
      refreshChanges: jest.fn(async () => ({ ok: true, data: {} })),
      onBackupProgress: jest.fn(),
      onSchedulerState: jest.fn(),
      onFolderChanges: jest.fn((cb) => { changeListeners.push(cb); return () => {}; }),
    };
    jest.resetModules();
    window._testMode = false;
    require('../src/renderer/dashboard');
    return changeListeners;
  }

  const cardStatus = () => {
    const span = document.querySelector('.folder-card .folder-status');
    return { text: span.textContent, tone: span.dataset.tone };
  };

  afterEach(() => {
    if (window.Dashboard && typeof window.Dashboard.hide === 'function') window.Dashboard.hide();
    window._testMode = true;
  });

  test('getChanges counts with conflicts paint the card', async () => {
    boot({ 7: { ok: true, changed: 0, conflicts: 2, serverNewer: 1 } });
    await window.Dashboard.show();
    expect(cardStatus()).toEqual({
      text: 'Conflict · 2 files changed here and on the server',
      tone: 'warn',
    });
  });

  test('getChanges counts with only newer server versions paint the card', async () => {
    boot({ 7: { ok: true, changed: 5, conflicts: 0, serverNewer: 3 } });
    await window.Dashboard.show();
    expect(cardStatus()).toEqual({ text: 'Newer on server · 3 files', tone: 'warn' });
  });

  test('an onFolderChanges event stores both counts and repaints the card', async () => {
    const listeners = boot({});
    await window.Dashboard.show();
    // No change scan yet for this folder.
    expect(cardStatus()).toEqual({ text: 'Checked 1 hour ago', tone: 'info' });

    listeners[0]({ folderId: 7, ok: true, changed: 0, conflicts: 1, serverNewer: 0 });
    await flush();
    expect(cardStatus()).toEqual({
      text: 'Conflict · 1 file changed here and on the server',
      tone: 'warn',
    });

    listeners[0]({ folderId: 7, ok: true, changed: 0, conflicts: 0, serverNewer: 2 });
    await flush();
    expect(cardStatus()).toEqual({ text: 'Newer on server · 2 files', tone: 'warn' });
  });

  test('an event without conflicts or serverNewer stores zeroes and keeps Out of date', async () => {
    const listeners = boot({});
    await window.Dashboard.show();
    listeners[0]({ folderId: 7, ok: true, changed: 2 });
    await flush();
    expect(cardStatus()).toEqual({
      text: 'Out of date · 2 files waiting to back up',
      tone: 'warn',
    });
  });

  const newerBtn = () => document.querySelector('.folder-card .download-newer-btn');

  test('the Download newer files button shows with its label and title when newer files exist', async () => {
    boot({ 7: { ok: true, changed: 0, conflicts: 0, serverNewer: 2 } });
    await window.Dashboard.show();
    const btn = newerBtn();
    expect(btn).toBeTruthy();
    expect(btn.classList.contains('hidden')).toBe(false);
    expect(btn.textContent).toBe('Download newer files');
    expect(btn.getAttribute('title')).toBe('Download newer files and files that are only on the server');
  });

  test.each([
    ['no newer files', { 7: { ok: true, changed: 3, conflicts: 0, serverNewer: 0 } }, { 7: '/data/docs' }],
    ['a failed change scan', { 7: { ok: false, changed: 0, conflicts: 0, serverNewer: 3 } }, { 7: '/data/docs' }],
    ['an unlinked folder', { 7: { ok: true, changed: 0, conflicts: 0, serverNewer: 3 } }, {}],
    ['no change scan yet', {}, { 7: '/data/docs' }],
  ])('the Download newer files button is hidden with %s', async (_label, changes, links) => {
    boot(changes, links);
    await window.Dashboard.show();
    const btn = newerBtn();
    expect(!btn || btn.classList.contains('hidden')).toBe(true);
  });

  test('clicking Download newer files opens the Files view with the download option', async () => {
    boot({ 7: { ok: true, changed: 0, conflicts: 0, serverNewer: 1 } });
    await window.Dashboard.show();
    newerBtn().click();
    expect(window.Files.show.mock.calls).toEqual([[7, '/data/docs', 'Docs', { download: true }]]);
  });

  test('an onFolderChanges event updates the Download newer files button', async () => {
    const listeners = boot({});
    await window.Dashboard.show();
    expect(newerBtn().classList.contains('hidden')).toBe(true);

    listeners[0]({ folderId: 7, ok: true, changed: 0, conflicts: 0, serverNewer: 3 });
    await flush();
    expect(newerBtn().classList.contains('hidden')).toBe(false);

    listeners[0]({ folderId: 7, ok: true, changed: 0, conflicts: 0, serverNewer: 0 });
    await flush();
    expect(newerBtn().classList.contains('hidden')).toBe(true);

    listeners[0]({ folderId: 7, ok: false, changed: 0, conflicts: 0, serverNewer: 4 });
    await flush();
    expect(newerBtn().classList.contains('hidden')).toBe(true);
  });
});
