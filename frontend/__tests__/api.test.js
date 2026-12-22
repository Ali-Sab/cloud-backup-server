/**
 * Unit tests for api.js, the API layer.
 * All tests run in Jest/jsdom. No backend or Electron is required.
 */

'use strict';

const { API } = require('../src/renderer/api');
const { isAllowedApiRequest } = require('../src/main/ipc');

let apiRequest;

beforeEach(() => {
  apiRequest = jest.fn(async () => ({ ok: true, data: { status: 200, body: { here: true } } }));
  window.electronAPI = { apiRequest };
  global.fetch = jest.fn();
});

afterEach(() => {
  delete window.electronAPI;
});

const AWKWARD = 'my dir/a #1 & b+c?/é日.txt';
const ENC = encodeURIComponent(AWKWARD);
const API_ = '/backup/api';

const get = (path) => ({ method: 'GET', path: API_ + path });
const del = (path) => ({ method: 'DELETE', path: API_ + path });

const ROWS = [
  ['fetchSession', [], get('/session')],
  ['getDevices', [], get('/devices')],
  ['revokeDevice', [4], del('/devices/4')],
  ['deleteAccountData', ['DELETE ALL'], { ...del('/account/data'), body: { confirm: 'DELETE ALL' } }],
  ['getFolders', [], get('/folders')],
  ['addFolder', [AWKWARD], { method: 'POST', path: API_ + '/folders', body: { name: AWKWARD } }],
  ['renameFolder', [7, AWKWARD], { method: 'PATCH', path: API_ + '/folders/7', body: { name: AWKWARD } }],
  ['deleteFolder', [7, AWKWARD], { ...del('/folders/7'), body: { confirm_name: AWKWARD } }],
  ['getTree', [7], get('/folders/7/tree?dir=')],
  ['getTree', [7, AWKWARD], get('/folders/7/tree?dir=' + ENC)],
  ['listFiles', [7], get('/folders/7/files?after=')],
  ['listFiles', [7, AWKWARD], get('/folders/7/files?after=' + ENC)],
  ['search', [7, AWKWARD], get('/folders/7/search?q=' + ENC)],
  ['getFile', [7, AWKWARD], get('/folders/7/file?path=' + ENC)],
  ['deleteFile', [7, AWKWARD], del('/folders/7/file?path=' + ENC)],
  ['deleteVersion', [7, 12], del('/folders/7/versions/12')],
  ['getExclusions', [7], get('/folders/7/exclusions')],
  ['putExclusions', [7, ['a', 'b']], {
    method: 'PUT', path: API_ + '/folders/7/exclusions', body: { patterns: ['a', 'b'] },
  }],
  ['deleteExclusions', [7], del('/folders/7/exclusions')],
  ['getBackupHistory', [], get('/history')],
  ['getBackupHistory', [{}], get('/history')],
  ['getBackupHistory', [{ folderId: 7 }], get('/history?folder_id=7')],
  ['getBackupHistory', [{ beforeId: 90 }], get('/history?before_id=90')],
  ['getBackupHistory', [{ limit: 20 }], get('/history?limit=20')],
  ['getImportStatus', [], get('/import')],
  ['startImport', [], { method: 'POST', path: API_ + '/import' }],
];

describe('API', () => {
  test.each(ROWS)('C3: %s %j sends the matching request', async (name, args, expected) => {
    const resp = await API[name](...args);
    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(apiRequest.mock.calls[0]).toStrictEqual([expected]);
    expect(resp.ok).toBe(true);
    await expect(resp.json()).resolves.toEqual({ here: true });
  });

  test('C3: history with all options sends all three parameters', async () => {
    await API.getBackupHistory({ folderId: 7, beforeId: 90, limit: 20 });
    const [{ method, path }] = apiRequest.mock.calls[0];
    expect(method).toBe('GET');
    const [base, query] = path.split('?');
    expect(base).toBe(API_ + '/history');
    expect(query.split('&').sort()).toEqual(['before_id=90', 'folder_id=7', 'limit=20']);
  });

  test('C3: history values are encoded', async () => {
    await API.getBackupHistory({ limit: '1&x=2' });
    expect(apiRequest.mock.calls[0][0].path).toBe(API_ + '/history?limit=1%26x%3D2');
  });

  test.each([
    ['revokeDevice', ['1/../2'], '/devices/1%2F..%2F2'],
    ['renameFolder', ['7?x', 'n'], '/folders/7%3Fx'],
    ['deleteFolder', ['7#x', 'n'], '/folders/7%23x'],
    ['getTree', ['7/x'], '/folders/7%2Fx/tree?dir='],
    ['listFiles', ['7/x'], '/folders/7%2Fx/files?after='],
    ['search', ['7/x', 'q'], '/folders/7%2Fx/search?q=q'],
    ['getFile', ['7/x', 'p'], '/folders/7%2Fx/file?path=p'],
    ['deleteFile', ['7/x', 'p'], '/folders/7%2Fx/file?path=p'],
    ['deleteVersion', ['7/x', '1/y'], '/folders/7%2Fx/versions/1%2Fy'],
    ['getExclusions', ['7/x'], '/folders/7%2Fx/exclusions'],
    ['deleteExclusions', ['7/x'], '/folders/7%2Fx/exclusions'],
    ['getBackupHistory', [{ folderId: '7&a', beforeId: undefined }], '/history?folder_id=7%26a'],
  ])('C3: %s encodes its ID segments', async (name, args, suffix) => {
    await API[name](...args);
    expect(apiRequest.mock.calls[0][0].path).toBe(API_ + suffix);
  });

  test('has exactly the listed functions', () => {
    expect(Object.keys(API).sort()).toEqual([...new Set(ROWS.map(([name]) => name))].sort());
  });

  test('C4: every request that api.js makes is on the main-process allow list', async () => {
    for (const [name, args] of ROWS) await API[name](...args);
    await API.getBackupHistory({ folderId: 7, beforeId: 90, limit: 20 });
    // Also every function on the object, so that one with no row cannot send another request.
    for (const name of Object.keys(API)) await API[name](1, 2, 3);
    expect(apiRequest.mock.calls.length).toBeGreaterThan(ROWS.length);
    for (const [{ method, path }] of apiRequest.mock.calls) {
      expect([method, path, isAllowedApiRequest(method, path)]).toEqual([method, path, true]);
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
