/** @jest-environment node */

'use strict';

const {
  CHANNELS, EVENTS, isAllowedApiRequest, toIpcError, createHandlers, registerIpc,
} = require('../src/main/ipc');
const { AppError, EngineError, TransportError } = require('../src/main/errors');
const { SignInError } = require('../src/main/signin');
const { deferred, delay } = require('./helpers/tmp');

afterEach(() => jest.restoreAllMocks());

const A = '/backup/api/';

const ALLOWED = [
  ['GET', 'session'], ['GET', 'devices'], ['GET', 'folders'], ['GET', 'history'],
  ['GET', 'folders/1/tree'], ['GET', 'folders/12/files'], ['GET', 'folders/1700000000001/search'],
  ['GET', 'folders/1/file'],
  ['GET', 'folders/7/exclusions'], ['PUT', 'folders/7/exclusions'], ['DELETE', 'folders/7/exclusions'],
  ['POST', 'folders'],
  ['PATCH', 'folders/10'],
  ['DELETE', 'devices/1'], ['DELETE', 'folders/1'], ['DELETE', 'folders/1/file'],
  ['DELETE', 'folders/1/versions/20'], ['DELETE', 'account/data'],
  ['GET', 'import'], ['POST', 'import'],
];

describe('isAllowedApiRequest', () => {
  test.each(ALLOWED)('N1: allows %s %s, with and without a query', (method, rest) => {
    expect(isAllowedApiRequest(method, A + rest)).toBe(true);
    expect(isAllowedApiRequest(method, A + rest + '?path=a%20b%2F..%2F%23&q=%2e%2e&x=1')).toBe(true);
    expect(isAllowedApiRequest(method, A + rest + '?')).toBe(true);
  });

  // A numeric ID stands for every ID: ALLOWED samples each route once, with different IDs.
  const routeKey = (rest) => rest.replace(/\d+/g, '1');
  const RESTS = [...new Set(ALLOWED.map(([, rest]) => rest))];
  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
    'get', '', '__proto__', 'constructor', 'toString'];
  test.each(RESTS)('N1: exactly the allowed methods pass on %s', (rest) => {
    const key = routeKey(rest);
    const allowed = new Set(ALLOWED.filter(([, r]) => routeKey(r) === key).map(([m]) => m));
    if (rest === 'folders/7/exclusions') expect(allowed.has('PUT')).toBe(true);
    for (const method of METHODS) {
      expect(isAllowedApiRequest(method, A + rest)).toBe(allowed.has(method));
    }
  });

  test.each([
    'bin', 'bin/1', 'bin/1/restore', 'auth/logout', 'device/token', 'auth/backchannel-logout',
    'folders/1/scans', 'folders/1/scans/2/entries', 'folders/1/scans/2/finish', 'folders/1/file/content',
  ])('N1: refuses the route %s for every method', (rest) => {
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE', 'PUT']) {
      expect(isAllowedApiRequest(method, A + rest)).toBe(false);
      expect(isAllowedApiRequest(method, A + rest + '?path=a')).toBe(false);
    }
  });

  test.each([
    ['DELETE', 'folders'], ['DELETE', 'devices'], ['DELETE', 'history'], ['DELETE', 'session'],
    ['POST', 'folders/1'], ['POST', 'devices'], ['PATCH', 'folders'], ['PATCH', 'devices/1'],
    ['GET', 'folders/1'], ['GET', 'devices/1'], ['GET', 'folders/1/versions/2'],
    ['DELETE', 'folders/1/tree'], ['DELETE', 'folders/1/versions'],
    ['GET', 'folders/'], ['GET', 'folders/1/tree/'], ['GET', 'folders/1/treex'], ['GET', 'xfolders'],
    ['GET', 'folders/1/file/x'], ['GET', 'session/x'],
    ['POST', 'folders/7/exclusions'], ['PATCH', 'folders/7/exclusions'],
    ['GET', 'folders/7/exclusions/'], ['GET', 'folders/7/exclusions/x'],
    ['PUT', 'folders/7/exclusions/x'], ['DELETE', 'folders/7/exclusions/x'],
    ['PUT', 'folders/7/exclusionsx'], ['DELETE', 'folders/7/exclusions/1'],
    ['GET', 'account/data'], ['POST', 'account/data'], ['PATCH', 'account/data'], ['PUT', 'account/data'],
    ['DELETE', 'import'], ['PATCH', 'import'], ['GET', 'import/x'], ['POST', 'import/x'],
  ])('N1: refuses %s %s', (method, rest) => {
    expect(isAllowedApiRequest(method, A + rest)).toBe(false);
  });

  test.each(['0', '01', 'a', '-1', '1.5', '1a', '', '%31'])('N1: refuses the ID %j', (id) => {
    expect(isAllowedApiRequest('GET', `${A}folders/${id}/tree`)).toBe(false);
    expect(isAllowedApiRequest('PATCH', `${A}folders/${id}`)).toBe(false);
    expect(isAllowedApiRequest('DELETE', `${A}devices/${id}`)).toBe(false);
    expect(isAllowedApiRequest('DELETE', `${A}folders/1/versions/${id}`)).toBe(false);
  });

  test.each([
    ['GET', A + 'folders/../bin'],
    ['GET', A + 'folders/%2e%2e/bin'],
    ['GET', A + 'bin/../folders'],
    ['GET', A + 'bin/%2e%2e/folders'],
    ['GET', A + 'bin/%2E%2E/session'],
    ['GET', A + 'folders/7/exclusions/%2e%2e/tree'],
    ['PUT', A + 'folders/7/exclusions/%2e%2e'],
    ['DELETE', A + 'bin/.%2e/folders/1'],
    ['GET', A + './folders'],
    ['GET', A + '%2e/folders'],
    ['GET', '/backup/api\\folders'],
    ['GET', A + 'folders/1\\tree'],
    ['GET', '//host' + A + 'session'],
    ['GET', 'https://host' + A + 'session'],
    ['GET', 'http://x.invalid' + A + 'session'],
    ['GET', 'backup/api/session'],
    ['GET', '/api/session'],
    ['GET', '/backup/session'],
    ['GET', ' ' + A + 'session'],
    ['GET', A + 'session\n'],
    ['GET', A + 'ses\nsion'],
    ['GET', A + 'session#'],
    ['GET', A + 'session#x'],
    ['GET', A + 'session?x=#'],
    ['GET', ''],
  ])('N1: refuses %s %j', (method, path) => {
    expect(isAllowedApiRequest(method, path)).toBe(false);
  });

  test.each([undefined, null, 5, {}, true, [A + 'session'], { toString: () => A + 'session' }])(
    'N1: refuses the non-string %j as a path or a method', (value) => {
      expect(isAllowedApiRequest('GET', value)).toBe(false);
      expect(isAllowedApiRequest(value, A + 'session')).toBe(false);
      expect(isAllowedApiRequest(['GET'], A + 'session')).toBe(false);
    });

  test('N1: a path of 8192 characters is the longest one that is allowed', () => {
    const base = A + 'folders/1/file?path=';
    const longest = base + 'a'.repeat(8192 - base.length);
    expect(isAllowedApiRequest('GET', longest)).toBe(true);
    expect(isAllowedApiRequest('GET', longest + 'a')).toBe(false);
  });
});

/** Fakes for every dependency of the handlers. */
function makeDeps() {
  const appState = {
    getState: jest.fn(() => ({ serverUrl: 'https://h', signedIn: false })),
    getConfig: jest.fn(() => ({ serverUrl: 'https://h', folders: {} })),
    setServerUrl: jest.fn(() => ({ serverUrl: 'https://h', changed: true })),
    signIn: jest.fn(async () => ({ subject: 'user-1', linksCleared: false })),
    cancelSignIn: jest.fn(),
    signOut: jest.fn(async () => {}),
    handleUnauthorized: jest.fn(),
    getSelectionEpoch: jest.fn(() => 5),
    approvePath: jest.fn(() => true),
    linkFolder: jest.fn(),
    unlinkFolder: jest.fn(),
    getFolderLinks: jest.fn(() => ({ 7: '/data' })),
    setSkipped: jest.fn(() => ({})),
    setSettings: jest.fn(() => ({})),
  };
  const localFiles = {
    readDirectory: jest.fn(async () => ({ entries: [], complete: true, errors: [] })),
    openFile: jest.fn(async () => {}),
    readPreview: jest.fn(async () => new ArrayBuffer(3)),
  };
  const scheduler = {
    start: jest.fn(),
    stop: jest.fn(),
    refresh: jest.fn(),
    removeFolder: jest.fn(),
    onSettingsSet: jest.fn(),
    snapshot: jest.fn(() => ({ started: true, held: false, enabled: true, running: [], queued: [], states: {} })),
  };
  const engine = {
    backupFolder: jest.fn(async () => ({ state: 'done' })),
    backupFile: jest.fn(async () => ({ status: 'uploaded', version: 1, sha256: 's', inBin: false })),
    moveToCloudOnly: jest.fn(async () => ({ status: 'moved' })),
    restore: jest.fn(async () => ({ status: 'restored', preserved: false })),
    localStatus: jest.fn(async () => ({ rootOk: true, complete: true, statuses: {}, cloudOnly: [] })),
    readServerPreview: jest.fn(async () => ({ buffer: new ArrayBuffer(2) })),
    previewExclusions: jest.fn(async () => ({ count: 0, paths: [], truncated: false })),
  };
  const transport = {
    json: jest.fn(async () => ({ status: 200, body: { ok: 1 }, retryAfterMs: 5000 })),
    upload: jest.fn(),
    download: jest.fn(),
  };
  const dialog = { showOpenDialog: jest.fn(async () => ({ canceled: false, filePaths: ['/picked'] })) };
  const win = { id: 'main window' };
  const getWindow = () => win;
  const media = {
    open: jest.fn(async () => ({ url: 'cbmedia://media/00000000-0000-0000-0000-000000000001' })),
    close: jest.fn(async () => {}),
    releaseAll: jest.fn(async () => {}),
  };
  // The operating system record of "start with the computer".
  const os = { enabled: false };
  const loginItem = {
    supported: true,
    isEnabled: jest.fn(() => os.enabled),
    set: jest.fn((open) => { os.enabled = open; }),
  };
  const changeScan = {
    refresh: jest.fn(async () => {}),
    refreshAll: jest.fn(async () => {}),
    snapshot: jest.fn(() => ({ 7: { ok: true, changed: 2 } })),
    reset: jest.fn(),
    get: jest.fn(),
  };
  return {
    appState, localFiles, engine, scheduler, transport, dialog, getWindow, win, media, loginItem,
    changeScan,
  };
}

/** Handlers, and the same handlers behind registerIpc with a trusted sender. */
function setup() {
  const deps = makeDeps();
  const handlers = createHandlers(deps);
  const registered = new Map();
  const ipcMain = { handle: jest.fn((channel, fn) => registered.set(channel, fn)) };
  registerIpc({ ipcMain, handlers, isTrustedSender: () => true });
  const call = (name, ...args) => handlers[CHANNELS[name]](...args);
  const invoke = (name, ...args) => registered.get(CHANNELS[name])({}, ...args);
  return { ...deps, handlers, call, invoke };
}

const invalidArgument = { name: 'AppError', code: 'invalid_argument' };

describe('createHandlers', () => {
  test('N5: has one handler for each channel and no other', () => {
    const { handlers } = setup();
    expect(Object.keys(handlers).sort()).toEqual(Object.values(CHANNELS).sort());
    for (const handler of Object.values(handlers)) expect(typeof handler).toBe('function');
  });

  test.each([
    ['no argument', undefined],
    ['null', null],
    ['a string', 'GET'],
    ['an array', []],
    ['an extra key', { method: 'GET', path: A + 'folders', headers: {} }],
    ['an array body', { method: 'POST', path: A + 'folders', body: [] }],
    ['a string body', { method: 'POST', path: A + 'folders', body: '{"name":"x"}' }],
    ['a null body', { method: 'POST', path: A + 'folders', body: null }],
    ['a GET with a body', { method: 'GET', path: A + 'folders', body: {} }],
    ['a route that is not allowed', { method: 'GET', path: A + 'bin' }],
    ['a method that is not allowed', { method: 'PUT', path: A + 'folders/1' }],
    ['no method', { path: A + 'folders' }],
    ['no path', { method: 'GET' }],
  ])('N2: apiRequest with %s is invalid_argument with no transport call', async (_label, arg) => {
    const t = setup();
    await expect(t.call('apiRequest', arg)).rejects.toMatchObject(invalidArgument);
    expect(t.transport.json).not.toHaveBeenCalled();
    expect(t.transport.upload).not.toHaveBeenCalled();
    expect(t.transport.download).not.toHaveBeenCalled();
  });

  test('N2: a good request returns only status and body', async () => {
    const t = setup();
    await expect(t.call('apiRequest', { method: 'GET', path: A + 'folders' }))
      .resolves.toStrictEqual({ status: 200, body: { ok: 1 } });
    expect(t.transport.json).toHaveBeenCalledTimes(1);
    expect(t.transport.json.mock.calls[0].slice(0, 2)).toEqual(['GET', A + 'folders']);
    expect(t.transport.json.mock.calls[0][2]).toBeUndefined();
  });

  test.each([
    ['POST', 'folders', { name: 'x' }],
    ['PATCH', 'folders/1', { name: 'y' }],
    ['DELETE', 'folders/1', { confirm_name: 'y' }],
  ])('N2: %s passes its body to the transport', async (method, rest, body) => {
    const t = setup();
    await t.call('apiRequest', { method, path: A + rest, body });
    expect(t.transport.json).toHaveBeenCalledWith(method, A + rest, body);
  });

  test('N6: restore passes only folderId, path and versionId', async () => {
    const t = setup();
    const arg = { folderId: 7, path: 'a', versionId: 3, maxBytes: 1e12, root: '/', extra: true };
    await expect(t.call('restoreVersion', arg)).resolves.toEqual({ status: 'restored', preserved: false });
    expect(t.engine.restore.mock.calls[0]).toHaveLength(1);
    // The signal is made here, so the renderer cannot send one.
    expect(t.engine.restore.mock.calls[0][0]).toEqual({
      folderId: 7, path: 'a', versionId: 3, signal: expect.any(AbortSignal),
    });
    expect(Object.keys(t.engine.restore.mock.calls[0][0]).sort())
      .toEqual(['folderId', 'path', 'signal', 'versionId']);
  });

  test('N6: restore passes uploaded through unchanged', async () => {
    const t = setup();
    t.engine.restore.mockResolvedValue({ status: 'restored', preserved: false, uploaded: false });
    await expect(t.call('restoreVersion', { folderId: 7, path: 'a', versionId: 3 }))
      .resolves.toStrictEqual({ status: 'restored', preserved: false, uploaded: false });
  });

  test('N6: the server preview passes only three fields, so maxBytes cannot be set', async () => {
    const t = setup();
    const result = await t.call('readServerPreview', { folderId: 7, path: 'a', versionId: 3, maxBytes: 1e12, x: 1 });
    expect(result.buffer.byteLength).toBe(2);
    expect(t.engine.readServerPreview.mock.calls[0][0]).toEqual({ folderId: 7, path: 'a', versionId: 3 });
    expect(Object.keys(t.engine.readServerPreview.mock.calls[0][0]).sort())
      .toEqual(['folderId', 'path', 'versionId']);
  });

  test.each(['restoreVersion', 'readServerPreview'])(
    'N6: %s refuses an argument that is not a plain object', async (name) => {
      const t = setup();
      for (const arg of [null, undefined, 'a', 5, []]) {
        await expect(t.call(name, arg)).rejects.toMatchObject(invalidArgument);
      }
      expect(t.engine.restore).not.toHaveBeenCalled();
      expect(t.engine.readServerPreview).not.toHaveBeenCalled();
    });

  test('N6: a preview error from the engine gives ok false with that code', async () => {
    const t = setup();
    t.engine.readServerPreview.mockResolvedValue({ error: 'too_large' });
    await expect(t.call('readServerPreview', { folderId: 7, path: 'a' }))
      .rejects.toMatchObject({ name: 'AppError', code: 'too_large' });
    await expect(t.invoke('readServerPreview', { folderId: 7, path: 'a' }))
      .resolves.toStrictEqual({ ok: false, error: { code: 'too_large' } });
  });

  test('N6: local statuses become an array, also for __proto__', async () => {
    const t = setup();
    const statuses = JSON.parse('{"__proto__":"new","constructor":"outdated","a/b":"done"}');
    const cloudOnly = [{ path: 'c' }];
    t.engine.localStatus.mockResolvedValue({ rootOk: true, complete: false, statuses, cloudOnly });
    await expect(t.call('localStatus', 7)).resolves.toEqual({
      rootOk: true,
      complete: false,
      statuses: [
        { path: '__proto__', status: 'new' },
        { path: 'constructor', status: 'outdated' },
        { path: 'a/b', status: 'done' },
      ],
      cloudOnly,
    });
    expect(t.engine.localStatus).toHaveBeenCalledWith(7);
  });

  test('N6: local status carries skippedPaths through', async () => {
    const t = setup();
    t.engine.localStatus.mockResolvedValue({
      rootOk: true, complete: true, statuses: {}, cloudOnly: [], skippedPaths: ['a/b.txt', 'c.txt'],
    });
    await expect(t.call('localStatus', 7)).resolves.toEqual({
      rootOk: true, complete: true, statuses: [], cloudOnly: [], skippedPaths: ['a/b.txt', 'c.txt'],
    });
  });

  test('N6: local status carries replaceable through unchanged', async () => {
    const t = setup();
    const replaceable = [{ path: 'a/b.txt', size: 12, sha256: 'b'.repeat(64) }];
    t.engine.localStatus.mockResolvedValue({
      rootOk: true, complete: true, statuses: {}, cloudOnly: [], replaceable, skippedPaths: [],
    });
    await expect(t.call('localStatus', 7)).resolves.toEqual({
      rootOk: true,
      complete: true,
      statuses: [],
      cloudOnly: [],
      replaceable,
      skippedPaths: [],
    });
  });

  test('N9: setSkipFile passes all three arguments through unchanged', async () => {
    const t = setup();
    await expect(t.invoke('setSkipFile', 7, 'a/b.txt', true)).resolves.toStrictEqual({ ok: true, data: {} });
    expect(t.appState.setSkipped.mock.calls[0]).toEqual([7, 'a/b.txt', true]);
    for (const value of [1, 'true', undefined]) {
      await t.call('setSkipFile', 7, 'a/b.txt', value);
    }
    expect(t.appState.setSkipped.mock.calls).toEqual([
      [7, 'a/b.txt', true],
      [7, 'a/b.txt', 1],
      [7, 'a/b.txt', 'true'],
      [7, 'a/b.txt', undefined],
    ]);
  });

  test('N9: a non-boolean flag is not coerced before app-state rejects it', async () => {
    const t = setup();
    t.appState.setSkipped.mockImplementation((folderId, relPath, skipped) => {
      if (typeof skipped !== 'boolean') throw new AppError('invalid_argument');
      return {};
    });
    for (const value of [1, 'true', undefined]) {
      await expect(t.invoke('setSkipFile', 7, 'a/b.txt', value))
        .resolves.toStrictEqual({ ok: false, error: { code: 'invalid_argument' } });
    }
    expect(t.appState.setSkipped.mock.calls.map((call) => call[2])).toEqual([1, 'true', undefined]);
  });

  test('N10: setSettings passes the plain object through and returns an empty envelope', async () => {
    const t = setup();
    await expect(t.invoke('setSettings', { autoBackup: false }))
      .resolves.toStrictEqual({ ok: true, data: {} });
    expect(t.appState.setSettings.mock.calls).toEqual([[{ autoBackup: false }]]);
    expect(t.scheduler.onSettingsSet).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['no argument', undefined],
    ['null', null],
    ['a string', 'autoBackup'],
    ['an array', []],
  ])('N10: setSettings with %s is invalid_argument before app-state', async (_label, arg) => {
    const t = setup();
    await expect(t.invoke('setSettings', arg))
      .resolves.toStrictEqual({ ok: false, error: { code: 'invalid_argument' } });
    expect(t.appState.setSettings).not.toHaveBeenCalled();
  });

  test('N7: the chosen folder is approved and returned', async () => {
    const t = setup();
    t.dialog.showOpenDialog.mockImplementation(async () => {
      // The epoch is read before the dialog, so a change during the dialog is seen.
      expect(t.appState.getSelectionEpoch).toHaveBeenCalled();
      return { canceled: false, filePaths: ['/picked'] };
    });
    await expect(t.call('selectDirectory')).resolves.toStrictEqual({ path: '/picked' });
    expect(t.dialog.showOpenDialog.mock.calls[0]).toEqual([t.win, { properties: ['openDirectory'] }]);
    expect(t.appState.approvePath.mock.calls).toEqual([['/picked', 5]]);
  });

  test('a folder dialog result is dropped when approval is refused', async () => {
    const t = setup();
    t.appState.approvePath.mockReturnValue(false);
    await expect(t.call('selectDirectory')).resolves.toStrictEqual({ path: null });
    expect(t.appState.approvePath.mock.calls).toEqual([['/picked', 5]]);
  });

  test.each([
    ['a cancelled dialog', { canceled: true, filePaths: ['/picked'] }],
    ['an empty selection', { canceled: false, filePaths: [] }],
  ])('N7: %s approves nothing', async (_label, result) => {
    const t = setup();
    t.dialog.showOpenDialog.mockResolvedValue(result);
    await expect(t.call('selectDirectory')).resolves.toStrictEqual({ path: null });
    expect(t.appState.approvePath).not.toHaveBeenCalled();
  });

  test('N7: the renderer cannot supply the path to approve', async () => {
    const t = setup();
    t.dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    await t.call('selectDirectory', '/etc');
    expect(t.appState.approvePath).not.toHaveBeenCalled();
  });

  test.each([
    [true, 1],
    [false, 0],
  ])('N8: a server change with changed %s stops the scheduler %d times', async (changed, times) => {
    const t = setup();
    t.appState.setServerUrl.mockResolvedValue({ serverUrl: 'https://h', changed });
    await expect(t.call('setServerUrl', 'https://h/')).resolves.toEqual({ serverUrl: 'https://h', changed });
    expect(t.appState.setServerUrl).toHaveBeenCalledWith('https://h/');
    expect(t.scheduler.stop).toHaveBeenCalledTimes(times);
    expect(t.media.releaseAll).toHaveBeenCalledTimes(times);
  });

  test('a declined change keeps the scheduler running', async () => {
    const t = setup();
    t.appState.setServerUrl.mockRejectedValue(new AppError('cancelled'));
    await expect(t.invoke('setServerUrl', 'https://other.example'))
      .resolves.toStrictEqual({ ok: false, error: { code: 'cancelled' } });
    expect(t.scheduler.stop).not.toHaveBeenCalled();
  });

  test('N8: a successful sign-in starts the scheduler', async () => {
    const t = setup();
    t.appState.signIn.mockResolvedValue({ subject: 'user-1', linksCleared: true });
    await expect(t.call('signIn')).resolves.toEqual({ subject: 'user-1', linksCleared: true });
    expect(t.scheduler.start).toHaveBeenCalledTimes(1);
  });

  test('N8: sign out stops the scheduler before it waits for the server', async () => {
    const t = setup();
    const gate = deferred();
    t.appState.signOut.mockReturnValue(gate.promise);
    let done = false;
    const pending = t.call('signOut').then(() => { done = true; });
    await delay(5);
    expect(t.scheduler.stop).toHaveBeenCalledTimes(1);
    expect(t.appState.signOut).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    gate.resolve();
    await pending;
  });

  test('sign out releases the media after the scheduler stops and before the server call', async () => {
    const t = setup();
    const gate = deferred();
    t.media.releaseAll.mockReturnValue(gate.promise);
    const pending = t.call('signOut');
    await delay(5);
    expect(t.media.releaseAll).toHaveBeenCalledTimes(1);
    expect(t.appState.signOut).not.toHaveBeenCalled();
    expect(t.scheduler.stop.mock.invocationCallOrder[0])
      .toBeLessThan(t.media.releaseAll.mock.invocationCallOrder[0]);
    gate.resolve();
    await pending;
    expect(t.appState.signOut).toHaveBeenCalledTimes(1);
  });

  test('sign out releases the media again after the server call ends', async () => {
    const t = setup();
    const server = deferred();
    t.appState.signOut.mockReturnValue(server.promise);
    const pending = t.call('signOut');
    await delay(5);
    expect(t.media.releaseAll).toHaveBeenCalledTimes(1);
    const releasing = deferred();
    t.media.releaseAll.mockReturnValue(releasing.promise);
    let done = false;
    const settled = pending.then(() => { done = true; });
    server.resolve();
    await delay(5);
    expect(t.media.releaseAll).toHaveBeenCalledTimes(2);
    expect(done).toBe(false);
    releasing.resolve();
    await settled;
  });

  test('a sign out that fails still releases the media again', async () => {
    const t = setup();
    t.appState.signOut.mockRejectedValue(new AppError('token_store_failed'));
    await expect(t.call('signOut')).rejects.toMatchObject({ code: 'token_store_failed' });
    expect(t.media.releaseAll).toHaveBeenCalledTimes(2);
    expect(t.media.releaseAll.mock.invocationCallOrder[1])
      .toBeGreaterThan(t.appState.signOut.mock.invocationCallOrder[0]);
  });

  test('openMedia passes only the four fields and returns the address', async () => {
    const t = setup();
    const arg = {
      folderId: 7, path: 'a.mp4', versionId: 3, source: 'cloud',
      maxBytes: 1e12, dest: '/etc/passwd', x: 1,
    };
    await expect(t.invoke('openMedia', arg)).resolves.toStrictEqual({
      ok: true, data: { url: 'cbmedia://media/00000000-0000-0000-0000-000000000001' },
    });
    expect(t.media.open).toHaveBeenCalledTimes(1);
    const [[passed]] = t.media.open.mock.calls;
    expect(Object.keys(passed).sort()).toEqual(['folderId', 'path', 'source', 'versionId']);
    expect(passed).toEqual({ folderId: 7, path: 'a.mp4', versionId: 3, source: 'cloud' });
  });

  test.each([undefined, null, 'a.mp4', 5, []])('openMedia with %j is invalid_argument', async (arg) => {
    const t = setup();
    await expect(t.call('openMedia', arg)).rejects.toMatchObject(invalidArgument);
    expect(t.media.open).not.toHaveBeenCalled();
  });

  test('openMedia passes on too_large with the size', async () => {
    const t = setup();
    t.media.open.mockRejectedValue(new AppError('too_large', { size: 600 }));
    await expect(t.invoke('openMedia', { folderId: 7, path: 'a.mp4', source: 'cloud' }))
      .resolves.toStrictEqual({ ok: false, error: { code: 'too_large', size: 600 } });
  });

  test('closeMedia passes the address and returns no data', async () => {
    const t = setup();
    const url = 'cbmedia://media/00000000-0000-0000-0000-000000000001';
    await expect(t.invoke('closeMedia', url, 'extra')).resolves.toStrictEqual({ ok: true, data: {} });
    expect(t.media.close.mock.calls).toStrictEqual([[url]]);
  });

  test('N8: link refreshes the scheduler and unlink removes the folder', async () => {
    const t = setup();
    await t.call('linkFolder', 7, '/picked');
    expect(t.scheduler.refresh).toHaveBeenCalledTimes(1);
    await t.call('unlinkFolder', 7);
    expect(t.appState.unlinkFolder).toHaveBeenCalledWith(7);
    expect(t.scheduler.removeFolder).toHaveBeenCalledWith(7);
  });

  test.each([
    ['getAppState', [], 'appState', 'getState', []],
    ['cancelSignIn', [], 'appState', 'cancelSignIn', []],
    ['linkFolder', [7, '/picked'], 'appState', 'linkFolder', [7, '/picked']],
    ['exclusionsPreview', [7], 'engine', 'previewExclusions', [7]],
    ['readDirectory', [7], 'localFiles', 'readDirectory', [7]],
    ['openFile', [7, 'a.txt'], 'localFiles', 'openFile', [7, 'a.txt']],
    ['readFilePreview', [7, 'a.txt'], 'localFiles', 'readPreview', [7, 'a.txt']],
    ['backupFolder', [7], 'engine', 'backupFolder', [7]],
    ['backupFile', [7, 'a'], 'engine', 'backupFile', [7, 'a']],
    ['moveToCloudOnly', [7, 'a'], 'engine', 'moveToCloudOnly', [7, 'a']],
  ])('%s calls %s on the matching module', async (name, args, target, method, expected) => {
    const t = setup();
    await t.call(name, ...args);
    expect(t[target][method].mock.calls).toEqual([expected]);
  });

  test.each([
    ['getAppState', [], {
      serverUrl: 'https://h', signedIn: false, startAtLoginSupported: true, startAtLogin: false,
      closeActionSupported: false, platform: process.platform,
    }],
    ['getFolderLinks', [], { links: { 7: '/data' } }],
    ['readDirectory', [7], { entries: [], complete: true, errors: [] }],
    ['backupFolder', [7], { state: 'done' }],
    ['backupFile', [7, 'a'], { status: 'uploaded', version: 1, sha256: 's', inBin: false }],
    ['moveToCloudOnly', [7, 'a'], { status: 'moved' }],
    ['cancelSignIn', [], {}],
    ['signOut', [], {}],
    ['linkFolder', [7, '/picked'], {}],
    ['unlinkFolder', [7], {}],
    ['openFile', [7, 'a.txt'], {}],
  ])('the IPC result of %s %j has its data', async (name, args, data) => {
    const t = setup();
    await expect(t.invoke(name, ...args)).resolves.toStrictEqual({ ok: true, data });
  });

  test('the local preview result has the buffer', async () => {
    const t = setup();
    const result = await t.invoke('readFilePreview', 7, 'a.txt');
    expect(result.ok).toBe(true);
    expect(Object.keys(result.data)).toEqual(['buffer']);
    expect(result.data.buffer.byteLength).toBe(3);
  });
});

describe('manual folder backup reports its result', () => {
  const tracked = () => {
    const deps = makeDeps();
    const done = jest.fn();
    const trackRun = jest.fn(() => done);
    const handlers = createHandlers({ ...deps, trackRun });
    return { ...deps, trackRun, done, run: () => handlers[CHANNELS.backupFolder](7) };
  };

  test('tracking starts before the run and gets the summary', async () => {
    const t = tracked();
    const summary = { state: 'done', errors: [] };
    t.engine.backupFolder.mockImplementation(async () => {
      expect(t.trackRun.mock.calls).toEqual([[7]]);
      expect(t.done).not.toHaveBeenCalled();
      return summary;
    });
    await expect(t.run()).resolves.toBe(summary);
    expect(t.done.mock.calls).toEqual([[summary]]);
  });

  test('a run that throws reports its code and still throws', async () => {
    const t = tracked();
    const err = Object.assign(new Error('x'), { code: 'folder_in_bin' });
    t.engine.backupFolder.mockRejectedValue(err);
    await expect(t.run()).rejects.toBe(err);
    expect(t.done.mock.calls).toEqual([[{ state: 'folder_in_bin' }]]);
  });

  test('a single file backup is not reported', async () => {
    const deps = makeDeps();
    const trackRun = jest.fn(() => () => {});
    await createHandlers({ ...deps, trackRun })[CHANNELS.backupFile](7, 'a');
    expect(trackRun).not.toHaveBeenCalled();
  });
});

describe('start with the computer', () => {
  test('getAppState reads the login item, not the config', async () => {
    const t = setup();
    t.appState.getState.mockReturnValue({ signedIn: true, startAtLogin: false });
    t.loginItem.isEnabled.mockReturnValue(true);
    await expect(t.invoke('getAppState')).resolves.toStrictEqual({
      ok: true,
      data: {
        signedIn: true, startAtLoginSupported: true, startAtLogin: true,
        closeActionSupported: false, platform: process.platform,
      },
    });
  });

  test('without a login item the state says unsupported and a write does nothing', async () => {
    const { loginItem, ...deps } = makeDeps();
    const handlers = createHandlers(deps);
    await expect(handlers[CHANNELS.getAppState]()).resolves.toStrictEqual({
      serverUrl: 'https://h', signedIn: false, startAtLoginSupported: false, startAtLogin: false,
      closeActionSupported: false, platform: process.platform,
    });
    await expect(handlers[CHANNELS.setSettings]({ startAtLogin: true })).resolves.toStrictEqual({});
    expect(deps.appState.setSettings).not.toHaveBeenCalled();
  });

  test.each([true, false])('startAtLogin %s goes to the login item and nowhere else', async (value) => {
    const t = setup();
    t.loginItem.isEnabled.mockReturnValueOnce(value);
    await expect(t.invoke('setSettings', { startAtLogin: value }))
      .resolves.toStrictEqual({ ok: true, data: {} });
    expect(t.loginItem.set.mock.calls).toStrictEqual([[value]]);
    expect(t.appState.setSettings).not.toHaveBeenCalled();
    expect(t.scheduler.onSettingsSet).not.toHaveBeenCalled();
  });

  test.each([true, false])('a write of %s that does not take gives login_item_failed', async (value) => {
    const t = setup();
    t.loginItem.set.mockImplementation(() => {});
    t.loginItem.isEnabled.mockReturnValue(!value);
    await expect(t.invoke('setSettings', { startAtLogin: value }))
      .resolves.toStrictEqual({ ok: false, error: { code: 'login_item_failed' } });
    expect(t.loginItem.set.mock.calls).toStrictEqual([[value]]);
  });

  test('a throw from the login item is an error and saves nothing', async () => {
    const t = setup();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    t.loginItem.set.mockImplementation(() => { throw new Error('/home/jo/secret'); });
    await expect(t.invoke('setSettings', { startAtLogin: true }))
      .resolves.toStrictEqual({ ok: false, error: { code: 'internal_error' } });
    expect(t.appState.setSettings).not.toHaveBeenCalled();
  });

  test.each([
    ['a string', { startAtLogin: 'true' }],
    ['a number', { startAtLogin: 1 }],
    ['a null', { startAtLogin: null }],
    ['a second key', { startAtLogin: true, autoBackup: false }],
  ])('%s takes the app state path, which refuses it', async (_label, arg) => {
    const t = setup();
    t.appState.setSettings.mockImplementation(() => { throw new AppError('invalid_argument'); });
    await expect(t.invoke('setSettings', arg))
      .resolves.toStrictEqual({ ok: false, error: { code: 'invalid_argument' } });
    expect(t.loginItem.set).not.toHaveBeenCalled();
    expect(t.appState.setSettings.mock.calls).toStrictEqual([[arg]]);
  });
});

describe('registerIpc', () => {
  function register(handler, isTrustedSender = () => true) {
    const registered = new Map();
    const ipcMain = { handle: jest.fn((channel, fn) => registered.set(channel, fn)) };
    registerIpc({ ipcMain, handlers: { 'x:one': handler, 'x:two': async () => 2 }, isTrustedSender });
    return { ipcMain, registered, run: (event, ...args) => registered.get('x:one')(event, ...args) };
  }

  test('registers each handler once', () => {
    const t = register(async () => 1);
    expect([...t.registered.keys()]).toEqual(['x:one', 'x:two']);
    expect(t.ipcMain.handle).toHaveBeenCalledTimes(2);
  });

  test('passes the arguments without the event, and wraps the data', async () => {
    const handler = jest.fn(async () => ({ n: 1 }));
    const t = register(handler);
    await expect(t.run({ sender: 's' }, 'a', 2)).resolves.toStrictEqual({ ok: true, data: { n: 1 } });
    expect(handler.mock.calls[0]).toEqual(['a', 2]);
  });

  test('N3: an untrusted sender gets forbidden and the handler does not run', async () => {
    const handler = jest.fn(async () => ({}));
    const isTrustedSender = jest.fn(() => false);
    const t = register(handler, isTrustedSender);
    const event = { sender: 'other' };
    await expect(t.run(event, 'a')).resolves.toStrictEqual({ ok: false, error: { code: 'forbidden' } });
    expect(isTrustedSender).toHaveBeenCalledWith(event);
    expect(handler).not.toHaveBeenCalled();
  });

  test('N4: a thrown error resolves as an error result', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const t = register(async () => { throw new AppError('too_large', { size: 9 }); });
    await expect(t.run({})).resolves.toStrictEqual({ ok: false, error: { code: 'too_large', size: 9 } });
    expect(log).not.toHaveBeenCalled();
  });

  test.each([
    ['its code', Object.assign(new Error('ENOENT: open /home/u/secret-name.txt'), { code: 'ENOENT' }), 'ENOENT'],
    ['its name', new TypeError('bad value at /home/u/secret-name.txt'), 'TypeError'],
  ])('N4: an unknown error gives internal_error, and the log has only %s', async (_label, error, logged) => {
    const spies = ['error', 'log', 'warn', 'info', 'debug']
      .map((name) => jest.spyOn(console, name).mockImplementation(() => {}));
    const t = register(() => { throw error; });
    await expect(t.run({})).resolves.toStrictEqual({ ok: false, error: { code: 'internal_error' } });
    expect(spies[0].mock.calls).toEqual([['[ipc]', 'x:one', logged]]);
    for (const spy of spies.slice(1)) expect(spy).not.toHaveBeenCalled();
  });
});

describe('toIpcError', () => {
  const signInNamed = Object.assign(new Error('no'), { name: 'SignInError', code: 'timeout' });

  test.each([
    ['a plain EngineError', new EngineError('local_changed'), { code: 'local_changed' }],
    ['an EngineError with status and retry', new EngineError('server_unavailable', { status: 503, retryAfterMs: 5000 }),
      { code: 'server_unavailable', status: 503, retryAfterMs: 5000 }],
    ['an EngineError with values that are not numbers',
      new EngineError('server_unavailable', { status: '503 /secret', retryAfterMs: null }),
      { code: 'server_unavailable' }],
    ['preserve_failed with a cause', new EngineError('preserve_failed', { cause: new EngineError('upload_failed') }),
      { code: 'preserve_failed', cause: 'upload_failed' }],
    ['a cause with no code', new EngineError('read_failed', { cause: new Error('/home/u/secret') }),
      { code: 'read_failed' }],
    ['a TransportError', new TransportError('local_write', { fsCode: 'ENOSPC' }), { code: 'local_write' }],
    ['a SignInError', new SignInError('access_denied'), { code: 'access_denied' }],
    ['an error named SignInError', signInNamed, { code: 'timeout' }],
    ['an AppError', new AppError('not_linked'), { code: 'not_linked' }],
    ['too_large with a size', new AppError('too_large', { size: 51 }), { code: 'too_large', size: 51 }],
    ['an AppError with other fields', new AppError('too_large', { size: '51', path: '/secret' }), { code: 'too_large' }],
    ['a plain Error', new Error('/home/u/secret'), { code: 'internal_error' }],
    ['an fs error', Object.assign(new Error('/home/u/secret'), { code: 'EACCES' }), { code: 'internal_error' }],
    ['a plain object', { code: 'signed_out' }, { code: 'internal_error' }],
    ['a string', 'boom', { code: 'internal_error' }],
    ['null', null, { code: 'internal_error' }],
    ['undefined', undefined, { code: 'internal_error' }],
  ])('N4: %s maps to its error object', (_label, error, expected) => {
    expect(toIpcError(error)).toStrictEqual(expected);
  });
});

describe('the change scan channels', () => {
  test('CS1: the channel and event names are pinned', () => {
    expect(CHANNELS.changesGet).toBe('changes:get');
    expect(CHANNELS.changesRefresh).toBe('changes:refresh');
    expect(EVENTS.FOLDER_CHANGES).toBe('folder-changes');
  });

  test('CS1: changes:get returns the snapshot of the scan', async () => {
    const t = setup();
    await expect(t.call('changesGet')).resolves.toStrictEqual({ 7: { ok: true, changed: 2 } });
    await expect(t.invoke('changesGet'))
      .resolves.toStrictEqual({ ok: true, data: { 7: { ok: true, changed: 2 } } });
  });

  test('CS2: changes:refresh with a folder id refreshes that folder only', async () => {
    const t = setup();
    await expect(t.invoke('changesRefresh', 7)).resolves.toMatchObject({ ok: true });
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
    expect(t.changeScan.refreshAll).not.toHaveBeenCalled();
  });

  test('CS2: changes:refresh with null refreshes every folder', async () => {
    const t = setup();
    await expect(t.invoke('changesRefresh', null)).resolves.toMatchObject({ ok: true });
    expect(t.changeScan.refreshAll).toHaveBeenCalledTimes(1);
    expect(t.changeScan.refresh).not.toHaveBeenCalled();
  });

  test.each([
    ['a padded string', '07'], ['a spaced string', ' 7'], ['a signed string', '+7'], ['an empty string', ''],
    ['a float', 1.5], ['zero', 0], ['a negative', -1], ['NaN', NaN],
    ['an object', { id: 7 }], ['an array', [7]], ['undefined', undefined], ['a path', '../x'],
    ['a huge number', 2 ** 60], ['true', true],
  ])('CS3: changes:refresh with %s is invalid_argument and scans nothing', async (_label, arg) => {
    const t = setup();
    await expect(t.call('changesRefresh', arg)).rejects.toMatchObject(invalidArgument);
    await expect(t.invoke('changesRefresh', arg))
      .resolves.toMatchObject({ ok: false, error: { code: 'invalid_argument' } });
    expect(t.changeScan.refresh).not.toHaveBeenCalled();
    expect(t.changeScan.refreshAll).not.toHaveBeenCalled();
  });

  test('CS4: a handler without a change scan dep still answers', async () => {
    const deps = makeDeps();
    delete deps.changeScan;
    const handlers = createHandlers(deps);
    await expect(handlers[CHANNELS.changesGet]()).resolves.toBeDefined();
    await expect(handlers[CHANNELS.changesRefresh](null)).resolves.toBeDefined();
    await expect(handlers[CHANNELS.changesRefresh](7)).resolves.toBeDefined();
  });

  test('CS5: sign-out, sign-in and a server change reset the scan', async () => {
    const t = setup();
    await t.call('signOut');
    expect(t.changeScan.reset).toHaveBeenCalledTimes(1);
    await t.call('signIn');
    expect(t.changeScan.reset).toHaveBeenCalledTimes(2);
    t.appState.setServerUrl.mockReturnValue({ serverUrl: 'https://o', changed: true });
    await t.call('setServerUrl', 'https://o');
    expect(t.changeScan.reset).toHaveBeenCalledTimes(3);
  });

  test('CS5: an unchanged server address does not reset the scan', async () => {
    const t = setup();
    t.appState.setServerUrl.mockReturnValue({ serverUrl: 'https://h', changed: false });
    await t.call('setServerUrl', 'https://h');
    expect(t.changeScan.reset).not.toHaveBeenCalled();
  });

  test('CS5: sign-out resets the scan even when the server call fails', async () => {
    const t = setup();
    t.appState.signOut.mockRejectedValue(new Error('down'));
    await expect(t.call('signOut')).rejects.toThrow();
    expect(t.changeScan.reset).toHaveBeenCalled();
  });

  test('CS6: a manual backup that ends refreshes the scan of that folder', async () => {
    const t = setup();
    await t.call('backupFolder', 7);
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
  });

  test('CS6: a manual backup that throws refreshes the scan too', async () => {
    const t = setup();
    t.engine.backupFolder.mockRejectedValue(new EngineError('not_linked'));
    await expect(t.call('backupFolder', 7)).rejects.toBeDefined();
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
  });

  test('CS6: the refresh after a run does not wait for the scan and survives its rejection', async () => {
    const t = setup();
    t.changeScan.refresh.mockImplementation(() => new Promise(() => {}));
    await expect(t.call('backupFolder', 7)).resolves.toMatchObject({ state: 'done' });
    t.changeScan.refresh.mockImplementation(() => Promise.reject(new Error('scan failed')));
    await expect(t.call('backupFolder', 7)).resolves.toMatchObject({ state: 'done' });
    await delay(5);
    expect(t.changeScan.refresh).toHaveBeenCalledTimes(2);
  });

  // LOGIC-6: the same id rule as the other handlers.
  test.each([['7', 7], [7, 7], ['12', 12]])('CS3: changes:refresh with %j scans folder %j', async (arg, id) => {
    const t = setup();
    await expect(t.invoke('changesRefresh', arg)).resolves.toMatchObject({ ok: true });
    expect(t.changeScan.refresh).toHaveBeenCalledTimes(1);
    expect(t.changeScan.refresh).toHaveBeenCalledWith(id);
    expect(t.changeScan.refreshAll).not.toHaveBeenCalled();
  });

  // LOGIC-5: null may reuse a result younger than 20 s; a folder id always rescans.
  test('CS2: changes:refresh with null passes a 20 second maximum age', async () => {
    const t = setup();
    await t.call('changesRefresh', null);
    expect(t.changeScan.refreshAll).toHaveBeenCalledWith({ maxAgeMs: 20000 });
  });

  test('CS2: changes:refresh with a folder id asks for no age limit', async () => {
    const t = setup();
    await t.call('changesRefresh', 7);
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
    expect(t.changeScan.refresh.mock.calls[0]).toHaveLength(1);
  });

  // LOGIC-2: every action that changes what the server holds ends with a scan of that folder.
  const ACTIONS = [
    ['backupFile', [7, 'a'], (t) => t.engine.backupFile],
    ['setSkipFile', [7, 'a', true], (t) => t.appState.setSkipped],
    ['moveToCloudOnly', [7, 'a'], (t) => t.engine.moveToCloudOnly],
    ['restoreVersion', [{ folderId: 7, path: 'a', versionId: 3 }], (t) => t.engine.restore],
    ['backupFolder', [7], (t) => t.engine.backupFolder],
  ];

  test.each(ACTIONS)('CS7: %s refreshes the scan of that folder after it succeeds', async (name, args) => {
    const t = setup();
    await t.call(name, ...args);
    expect(t.changeScan.refresh).toHaveBeenCalledTimes(1);
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
    expect(t.changeScan.refreshAll).not.toHaveBeenCalled();
  });

  test.each(ACTIONS)('CS7: %s refreshes the scan of that folder after it fails, and still throws', async (name, args, fn) => {
    const t = setup();
    fn(t).mockImplementation(() => { throw new EngineError('not_linked'); });
    await expect(t.call(name, ...args)).rejects.toBeDefined();
    expect(t.changeScan.refresh).toHaveBeenCalledTimes(1);
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
  });

  test.each(ACTIONS)('CS7: %s starts the scan only after the action has ended', async (name, args, fn) => {
    const t = setup();
    let finish;
    fn(t).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = t.call(name, ...args);
    await delay(5);
    expect(t.changeScan.refresh).not.toHaveBeenCalled();
    finish({});
    await pending;
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
  });

  test.each(ACTIONS)('CS7: %s does not wait for the scan and survives its failure', async (name, args) => {
    const t = setup();
    t.changeScan.refresh.mockImplementation(() => new Promise(() => {}));
    await t.call(name, ...args);
    t.changeScan.refresh.mockImplementation(() => Promise.reject(new Error('scan failed')));
    await t.call(name, ...args);
    t.changeScan.refresh.mockImplementation(() => { throw new Error('scan threw'); });
    await t.call(name, ...args);
    await delay(5);
    expect(t.changeScan.refresh).toHaveBeenCalledTimes(3);
  });

  test.each(ACTIONS.slice(0, 3))('CS7: %s with a numeric string id refreshes the number', async (name, args) => {
    const t = setup();
    await t.call(name, '7', ...args.slice(1));
    expect(t.changeScan.refresh).toHaveBeenCalledWith(7);
  });

  test.each([
    ['backupFile', [{ evil: 1 }, 'a']],
    ['moveToCloudOnly', [null, 'a']],
    ['setSkipFile', [-3, 'a', true]],
  ])('CS7: %s with an invalid id refreshes nothing', async (name, args) => {
    const t = setup();
    await t.call(name, ...args).catch(() => {});
    expect(t.changeScan.refresh).not.toHaveBeenCalled();
  });

  describe('download of the missing files', () => {
    const withDownloader = (start) => {
      const deps = makeDeps();
      const downloader = {
        start: jest.fn(start), cancel: jest.fn(), forget: jest.fn(), state: jest.fn(() => null),
      };
      const handlers = createHandlers({ ...deps, downloader });
      return { deps, downloader, handlers };
    };

    test('downloadList returns what downloader.list gives, and starts no scan and no download', async () => {
      const { deps, downloader, handlers } = withDownloader(async () => ({ started: true }));
      const answer = { files: [{ path: 'd/a', size: 3 }] };
      downloader.list = jest.fn(async () => answer);
      expect(CHANNELS.downloadList).toBe('download:list');
      await expect(handlers[CHANNELS.downloadList](7, 'd')).resolves.toBe(answer);
      expect(downloader.list.mock.calls).toEqual([[7, 'd']]);
      expect(downloader.start).not.toHaveBeenCalled();
      expect(deps.changeScan.refresh).not.toHaveBeenCalled();
      expect(deps.changeScan.refreshAll).not.toHaveBeenCalled();
    });

    test('downloadList passes on the error of downloader.list and starts no scan', async () => {
      const { deps, downloader, handlers } = withDownloader(async () => ({ started: true }));
      downloader.list = jest.fn(async () => { throw new EngineError('not_linked'); });
      expect(CHANNELS.downloadList).toBe('download:list');
      await expect(handlers[CHANNELS.downloadList](7, '')).rejects.toMatchObject({ code: 'not_linked' });
      expect(deps.changeScan.refresh).not.toHaveBeenCalled();
    });

    test('CS7: downloadAll refreshes the scan of that folder after it succeeds', async () => {
      const { deps, handlers } = withDownloader(async () => ({ started: true }));
      await handlers[CHANNELS.downloadAll](7, '');
      expect(deps.changeScan.refresh).toHaveBeenCalledTimes(1);
      expect(deps.changeScan.refresh).toHaveBeenCalledWith(7);
    });

    test('CS7: downloadAll refreshes after it fails and still throws', async () => {
      const { deps, handlers } = withDownloader(async () => { throw new EngineError('not_linked'); });
      await expect(handlers[CHANNELS.downloadAll](7, '')).rejects.toBeDefined();
      expect(deps.changeScan.refresh).toHaveBeenCalledWith(7);
    });

    test('CS7: downloadAll refreshes only once the download call has ended', async () => {
      let finish;
      const { deps, handlers } = withDownloader(() => new Promise((resolve) => { finish = resolve; }));
      const pending = handlers[CHANNELS.downloadAll](7, '');
      await delay(5);
      expect(deps.changeScan.refresh).not.toHaveBeenCalled();
      finish({ started: true });
      await pending;
      expect(deps.changeScan.refresh).toHaveBeenCalledWith(7);
    });
  });
});

describe('cancel of a single-file download', () => {
  /** engine.restore waits until the test settles it, and records the signal of each call. */
  function held(t) {
    const calls = [];
    t.engine.restore.mockImplementation(({ signal }) => {
      const d = {};
      d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
      d.signal = signal;
      calls.push(d);
      return d.promise;
    });
    return calls;
  }
  const arg = (extra = {}) => ({ folderId: 7, path: 'a/b.txt', ...extra });
  const RESTORED = { status: 'restored', preserved: false, uploaded: true };

  test('the channel is engine:cancel-restore', () => {
    expect(CHANNELS.cancelRestore).toBe('engine:cancel-restore');
  });

  test('a cancel aborts the signal of the running restore and says so', async () => {
    const t = setup();
    const calls = held(t);
    const running = t.call('restoreVersion', arg());
    running.catch(() => {});
    await delay(5);
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(false);
    await expect(t.call('cancelRestore', { folderId: 7, path: 'a/b.txt' })).resolves.toStrictEqual({ cancelled: true });
    expect(calls[0].signal.aborted).toBe(true);
    calls[0].reject(new EngineError('cancelled'));
    await expect(running).rejects.toMatchObject({ code: 'cancelled' });
  });

  test('the error code cancelled reaches the renderer as it is', async () => {
    const t = setup();
    t.engine.restore.mockRejectedValue(new EngineError('cancelled'));
    await expect(t.invoke('restoreVersion', arg()))
      .resolves.toStrictEqual({ ok: false, error: { code: 'cancelled' } });
  });

  test('the result over IPC has ok and the flag', async () => {
    const t = setup();
    await expect(t.invoke('cancelRestore', { folderId: 7, path: 'a/b.txt' }))
      .resolves.toStrictEqual({ ok: true, data: { cancelled: false } });
  });

  test('with nothing running it gives cancelled false and touches no engine call', async () => {
    const t = setup();
    await expect(t.call('cancelRestore', { folderId: 7, path: 'a/b.txt' })).resolves.toStrictEqual({ cancelled: false });
    expect(t.engine.restore).not.toHaveBeenCalled();
  });

  test('a numeric string id names the same job as the number', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    await expect(t.call('cancelRestore', { folderId: '7', path: 'a/b.txt' })).resolves.toStrictEqual({ cancelled: true });
    expect(calls[0].signal.aborted).toBe(true);
  });

  test.each([
    ['another path', { folderId: 7, path: 'a/c.txt' }],
    ['another folder', { folderId: 8, path: 'a/b.txt' }],
    ['a path in another case', { folderId: 7, path: 'A/b.txt' }],
  ])('a cancel for %s changes nothing', async (_label, other) => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    await expect(t.call('cancelRestore', other)).resolves.toStrictEqual({ cancelled: false });
    expect(calls[0].signal.aborted).toBe(false);
  });

  test('a path and a folder id cannot be joined into another key', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', { folderId: 1, path: '2\nx' }).catch(() => {});
    await delay(5);
    await expect(t.call('cancelRestore', { folderId: 12, path: 'x' })).resolves.toStrictEqual({ cancelled: false });
    expect(calls[0].signal.aborted).toBe(false);
  });

  test('a cancel aborts only the named job', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg({ path: 'one' })).catch(() => {});
    t.call('restoreVersion', arg({ path: 'two' })).catch(() => {});
    await delay(5);
    expect(calls).toHaveLength(2);
    await t.call('cancelRestore', { folderId: 7, path: 'two' });
    expect(calls[0].signal.aborted).toBe(false);
    expect(calls[1].signal.aborted).toBe(true);
  });

  test.each([
    ['no argument', undefined],
    ['null', null],
    ['a string', 'a'],
    ['a number', 5],
    ['an array', []],
    ['no folder id', { path: 'a' }],
    ['a zero folder id', { folderId: 0, path: 'a' }],
    ['a negative folder id', { folderId: -1, path: 'a' }],
    ['a fraction as folder id', { folderId: 1.5, path: 'a' }],
    ['an object as folder id', { folderId: { x: 1 }, path: 'a' }],
    ['a word as folder id', { folderId: 'seven', path: 'a' }],
    ['no path', { folderId: 7 }],
    ['a number as path', { folderId: 7, path: 5 }],
    ['null as path', { folderId: 7, path: null }],
    ['an array as path', { folderId: 7, path: ['a'] }],
  ])('%s is invalid_argument and aborts nothing', async (_label, bad) => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    await expect(t.call('cancelRestore', bad)).rejects.toMatchObject(invalidArgument);
    expect(calls[0].signal.aborted).toBe(false);
  });

  test('a second restore of the same file while one runs is download_running, and the engine is not asked', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    await expect(t.call('restoreVersion', arg({ versionId: 4 })))
      .rejects.toMatchObject({ name: 'AppError', code: 'download_running' });
    expect(t.engine.restore).toHaveBeenCalledTimes(1);
    expect(calls[0].signal.aborted).toBe(false);
  });

  test('another file or another folder may run at the same time', async () => {
    const t = setup();
    held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    t.call('restoreVersion', arg({ path: 'other' })).catch(() => {});
    t.call('restoreVersion', arg({ folderId: 8 })).catch(() => {});
    await delay(5);
    expect(t.engine.restore).toHaveBeenCalledTimes(3);
  });

  test('the registry entry is removed when the restore ends, so the file can be restored again', async () => {
    const t = setup();
    t.engine.restore.mockResolvedValue(RESTORED);
    await t.call('restoreVersion', arg());
    await expect(t.call('cancelRestore', { folderId: 7, path: 'a/b.txt' })).resolves.toStrictEqual({ cancelled: false });
    await expect(t.call('restoreVersion', arg())).resolves.toEqual(RESTORED);
    expect(t.engine.restore).toHaveBeenCalledTimes(2);
  });

  test('the registry entry is removed when the restore fails', async () => {
    const t = setup();
    t.engine.restore.mockRejectedValueOnce(new EngineError('download_failed'));
    await expect(t.call('restoreVersion', arg())).rejects.toMatchObject({ code: 'download_failed' });
    await expect(t.call('cancelRestore', { folderId: 7, path: 'a/b.txt' })).resolves.toStrictEqual({ cancelled: false });
    t.engine.restore.mockResolvedValue(RESTORED);
    await expect(t.call('restoreVersion', arg())).resolves.toEqual(RESTORED);
  });

  test('the registry entry is removed when the engine throws at once', async () => {
    const t = setup();
    t.engine.restore.mockImplementationOnce(() => { throw new EngineError('invalid_argument'); });
    await expect(t.call('restoreVersion', arg())).rejects.toMatchObject({ code: 'invalid_argument' });
    t.engine.restore.mockResolvedValue(RESTORED);
    await expect(t.call('restoreVersion', arg())).resolves.toEqual(RESTORED);
  });

  test('a cancel does not remove the entry of a newer job for the same file', async () => {
    const t = setup();
    const calls = held(t);
    const first = t.call('restoreVersion', arg());
    first.catch(() => {});
    await delay(5);
    await t.call('cancelRestore', { folderId: 7, path: 'a/b.txt' });
    calls[0].reject(new EngineError('cancelled'));
    await first.catch(() => {});
    const second = t.call('restoreVersion', arg());
    second.catch(() => {});
    await delay(5);
    expect(calls).toHaveLength(2);
    await expect(t.call('cancelRestore', { folderId: 7, path: 'a/b.txt' })).resolves.toStrictEqual({ cancelled: true });
    expect(calls[1].signal.aborted).toBe(true);
  });

  test('a sign-out aborts every running restore', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg({ path: 'one' })).catch(() => {});
    t.call('restoreVersion', arg({ path: 'two' })).catch(() => {});
    await delay(5);
    await t.call('signOut');
    expect(calls.map((c) => c.signal.aborted)).toEqual([true, true]);
  });

  test('a sign-out aborts the restore before it waits for the server', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    t.appState.signOut.mockReturnValue(new Promise(() => {}));
    t.call('signOut').catch(() => {});
    await delay(5);
    expect(calls[0].signal.aborted).toBe(true);
  });

  test('a sign-out that fails still aborts the restores', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    t.appState.signOut.mockRejectedValue(new AppError('token_store_failed'));
    await expect(t.call('signOut')).rejects.toMatchObject({ code: 'token_store_failed' });
    expect(calls[0].signal.aborted).toBe(true);
  });

  test('a change of the server address aborts every running restore', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    await t.call('setServerUrl', 'https://other.example');
    expect(calls[0].signal.aborted).toBe(true);
  });

  test('a server address that did not change aborts nothing', async () => {
    const t = setup();
    const calls = held(t);
    t.appState.setServerUrl.mockReturnValue({ serverUrl: 'https://h', changed: false });
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    await t.call('setServerUrl', 'https://h');
    expect(calls[0].signal.aborted).toBe(false);
  });

  test('a new sign-in aborts every running restore', async () => {
    const t = setup();
    const calls = held(t);
    t.call('restoreVersion', arg()).catch(() => {});
    await delay(5);
    await t.call('signIn');
    expect(calls[0].signal.aborted).toBe(true);
  });
});

describe('the update channels', () => {
  const STATE = {
    phase: 'available', version: '2.0.0', percent: 12, errorCode: null,
    canInstall: true, currentVersion: '1.0.0',
  };
  const MARKERS = {
    state: STATE, check: 'checked', download: 'downloaded', install: 'installed',
    openReleasePage: 'opened',
  };

  /** Handlers over a fake updater that returns a fixed marker per method. */
  function withUpdater() {
    const updater = {
      state: jest.fn(() => MARKERS.state),
      check: jest.fn(() => MARKERS.check),
      download: jest.fn(() => MARKERS.download),
      install: jest.fn(() => MARKERS.install),
      openReleasePage: jest.fn(() => MARKERS.openReleasePage),
    };
    const handlers = createHandlers({ ...makeDeps(), updater });
    return { updater, handlers };
  }

  test('the channel and event names are pinned', () => {
    expect(CHANNELS).toMatchObject({
      getUpdateState: 'updates:get-state',
      checkForUpdates: 'updates:check',
      downloadUpdate: 'updates:download',
      installUpdate: 'updates:install',
      openReleasePage: 'updates:release-page',
      getUpdatePrompt: 'updates:prompt',
      answerUpdatePrompt: 'updates:answer',
    });
    expect(EVENTS.UPDATE_STATE).toBe('update-state');
    expect(EVENTS.UPDATE_PROMPT).toBe('update-prompt');
  });

  test.each([
    ['getUpdateState', 'state'],
    ['checkForUpdates', 'check'],
    ['downloadUpdate', 'download'],
    ['installUpdate', 'install'],
    ['openReleasePage', 'openReleasePage'],
  ])('%s returns the marker of %s, and the arguments cannot change it', async (name, method) => {
    const { updater, handlers } = withUpdater();
    const hostile = ['https://evil.example/app.exe', '/etc/passwd', { version: '9.9.9' }];
    await expect(handlers[CHANNELS[name]](...hostile)).resolves.toBe(MARKERS[method]);
    // The updater takes no argument from the renderer.
    expect(updater[method].mock.calls).toEqual([[]]);
  });

  test('without an updater the state is unsupported and each action does nothing', async () => {
    const handlers = createHandlers(makeDeps());
    await expect(handlers[CHANNELS.getUpdateState]()).resolves.toStrictEqual({
      phase: 'unsupported', version: null, percent: null, errorCode: null,
      canInstall: false, currentVersion: '', deferred: false,
    });
    // No rejection: an argument from the renderer is ignored.
    for (const name of ['checkForUpdates', 'downloadUpdate', 'installUpdate', 'openReleasePage']) {
      await handlers[CHANNELS[name]]('https://evil.example');
    }
  });
});

describe('update prompt', () => {
  const OFFER = { version: '2.0.0', currentVersion: '1.0.0', canInstall: true };

  function withPrompt() {
    const updatePrompt = { pending: jest.fn(() => OFFER), answer: jest.fn(() => 'answered') };
    const handlers = createHandlers({ ...makeDeps(), updatePrompt });
    return { updatePrompt, handlers };
  }

  test('getUpdatePrompt returns the pending offer, and the renderer cannot add to it', async () => {
    const { updatePrompt, handlers } = withPrompt();
    await expect(handlers[CHANNELS.getUpdatePrompt]({ version: '9.9.9' })).resolves.toBe(OFFER);
    expect(updatePrompt.pending.mock.calls).toEqual([[]]);
  });

  test.each(['update', 'later', 'never'])('answerUpdatePrompt passes %j on', async (choice) => {
    const { updatePrompt, handlers } = withPrompt();
    await expect(handlers[CHANNELS.answerUpdatePrompt](choice, 'extra')).resolves.toBe('answered');
    expect(updatePrompt.answer.mock.calls).toEqual([[choice]]);
  });

  test.each([
    ['an unknown word', 'x'], ['a number', 1], ['an object', {}], ['nothing', undefined],
    ['null', null], ['an array of a good word', ['later']], ['another case', 'Later'],
  ])('answerUpdatePrompt with %s is invalid_argument', async (_label, choice) => {
    const { updatePrompt, handlers } = withPrompt();
    await expect(handlers[CHANNELS.answerUpdatePrompt](choice))
      .rejects.toMatchObject(invalidArgument);
    expect(updatePrompt.answer).not.toHaveBeenCalled();
  });

  test('without a prompt nothing is pending, and an answer gives the unsupported state', async () => {
    const handlers = createHandlers(makeDeps());
    await expect(handlers[CHANNELS.getUpdatePrompt]()).resolves.toBeNull();
    await expect(handlers[CHANNELS.answerUpdatePrompt]('later'))
      .resolves.toMatchObject({ phase: 'unsupported' });
  });
});

describe('the About, link, log and navigation channels', () => {
  const HOME = 'https://github.com/Ali-Sab/cloud-backup-server';
  const INFO = {
    version: '0.1.1', electron: '33.2.0', chromium: '130.0.1', platform: 'win32', arch: 'x64',
  };

  function make(extra = {}) {
    const deps = {
      getAppInfo: jest.fn(() => INFO),
      openExternal: jest.fn(async () => {}),
      takeNavigation: jest.fn(() => ({ page: 'about', check: true })),
      showLog: jest.fn(),
      updater: { state: jest.fn(() => ({ phase: 'available', version: '9.9.9' })) },
      ...extra,
    };
    const handlers = createHandlers({ ...makeDeps(), ...deps });
    return { ...deps, handlers };
  }

  test('the channel and event names are pinned', () => {
    expect(CHANNELS).toMatchObject({
      getAppInfo: 'app:info',
      openLink: 'app:open-link',
      takeNavigation: 'app:take-navigation',
      showLog: 'app:show-log',
      openReleaseNotes: 'app:open-release-notes',
    });
    expect(EVENTS.NAVIGATE).toBe('navigate');
  });

  test('getAppInfo and takeNavigation pass the value through and take no argument', async () => {
    const t = make();
    await expect(t.handlers[CHANNELS.getAppInfo]('x')).resolves.toBe(INFO);
    await expect(t.handlers[CHANNELS.takeNavigation]('x')).resolves.toEqual({ page: 'about', check: true });
    expect(t.getAppInfo.mock.calls).toEqual([[]]);
    expect(t.takeNavigation.mock.calls).toEqual([[]]);
  });

  test('showLog opens the fixed log, whatever the renderer sends', async () => {
    const t = make();
    await expect(t.handlers[CHANNELS.showLog]('/etc/passwd')).resolves.toStrictEqual({});
    expect(t.showLog.mock.calls).toEqual([[]]);
  });

  test.each([
    ['source', HOME],
    ['issues', HOME + '/issues/new?body=Cloud%20Backup%200.1.1%2C%20Windows%2C%20x64%0A%0A'],
    ['licence', HOME + '/blob/main/LICENSE'],
  ])('openLink %s opens exactly its URL', async (id, url) => {
    const t = make();
    await expect(t.handlers[CHANNELS.openLink](id, 'https://evil.example')).resolves.toStrictEqual({});
    expect(t.openExternal.mock.calls).toEqual([[url]]);
  });

  test.each([
    ['a URL', 'https://evil.example'], ['__proto__', '__proto__'], ['a number', 7], ['nothing', undefined],
  ])('openLink with %s is invalid_argument and opens nothing', async (_label, id) => {
    const t = make();
    await expect(t.handlers[CHANNELS.openLink](id)).rejects.toMatchObject(invalidArgument);
    expect(t.openExternal).not.toHaveBeenCalled();
  });

  test('openReleaseNotes opens the page of the version that the updater has', async () => {
    const t = make();
    await expect(t.handlers[CHANNELS.openReleaseNotes]('1.0.0', 'https://evil.example'))
      .resolves.toStrictEqual({});
    expect(t.openExternal.mock.calls).toEqual([[HOME + '/releases/tag/v9.9.9']]);
  });

  test.each([[null], ['../x'], ['']])('openReleaseNotes with the updater version %j opens nothing', async (version) => {
    const t = make({ updater: { state: () => ({ phase: 'available', version }) } });
    await expect(t.handlers[CHANNELS.openReleaseNotes]('1.0.0')).rejects.toMatchObject(invalidArgument);
    expect(t.openExternal).not.toHaveBeenCalled();
  });

  test('a browser that does not open is an error', async () => {
    const t = make({ openExternal: jest.fn(async () => { throw new Error('no browser'); }) });
    await expect(t.handlers[CHANNELS.openLink]('source')).rejects.toThrow('no browser');
    await expect(t.handlers[CHANNELS.openReleaseNotes]()).rejects.toThrow('no browser');
  });

  test('without the options nothing is pending and the version is empty', async () => {
    const handlers = createHandlers(makeDeps());
    await expect(handlers[CHANNELS.takeNavigation]()).resolves.toBeNull();
    await expect(handlers[CHANNELS.showLog]()).resolves.toStrictEqual({});
    await expect(handlers[CHANNELS.getAppInfo]()).resolves.toMatchObject({ version: '' });
    await expect(handlers[CHANNELS.openReleaseNotes]()).rejects.toMatchObject(invalidArgument);
    await expect(handlers[CHANNELS.openLink]('source')).resolves.toStrictEqual({});
  });
});

describe('registerIpc onError', () => {
  function run(handler, isTrustedSender = () => true) {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const registered = new Map();
    const ipcMain = { handle: (channel, fn) => registered.set(channel, fn) };
    const onError = jest.fn();
    registerIpc({ ipcMain, handlers: { 'x:one': handler }, isTrustedSender, onError });
    return { onError, call: () => registered.get('x:one')({}) };
  }

  test.each([
    ['its code', Object.assign(new Error('/home/u/secret'), { code: 'ENOENT' }), 'ENOENT'],
    ['its name', new TypeError('/home/u/secret'), 'TypeError'],
  ])('an internal error reports the channel and %s only', async (_label, error, code) => {
    const t = run(async () => { throw error; });
    await t.call();
    expect(t.onError.mock.calls).toEqual([['x:one', code]]);
  });

  test('a known error, a forbidden sender and a success report nothing', async () => {
    const known = run(async () => { throw new AppError('not_linked'); });
    const forbidden = run(async () => { throw new Error('boom'); }, () => false);
    const good = run(async () => 1);
    const bad = run(async () => { throw new Error('boom'); });
    for (const t of [known, forbidden, good, bad]) await t.call();
    for (const t of [known, forbidden, good]) expect(t.onError).not.toHaveBeenCalled();
    // Positive control: the same wiring does report an internal error.
    expect(bad.onError).toHaveBeenCalledTimes(1);
  });
});

describe('window background and close support', () => {
  function make() {
    const setWindowBackground = jest.fn();
    const windowInfo = jest.fn(() => ({ closeActionSupported: true, platform: 'darwin' }));
    const handlers = createHandlers({ ...makeDeps(), setWindowBackground, windowInfo });
    return { handlers, setWindowBackground };
  }

  test('the channel name', () => {
    expect(CHANNELS.setWindowBackground).toBe('window:set-background');
  });

  test.each(['#0a0e19', '#f7f5f0', '#f5faf5'])('%s is passed on', async (colour) => {
    const t = make();
    await expect(t.handlers[CHANNELS.setWindowBackground](colour, 'extra')).resolves.toStrictEqual({});
    expect(t.setWindowBackground.mock.calls).toEqual([[colour]]);
  });

  test.each([
    ['#000000'], ['red'], ['#F7F5F0'], [16185840], [null], [undefined], [['#f7f5f0']], [{}],
  ])('%j is invalid_argument', async (colour) => {
    const t = make();
    await expect(t.handlers[CHANNELS.setWindowBackground](colour)).rejects.toMatchObject(invalidArgument);
    expect(t.setWindowBackground).not.toHaveBeenCalled();
  });

  test('without the option a good colour is accepted', async () => {
    const handlers = createHandlers(makeDeps());
    await expect(handlers[CHANNELS.setWindowBackground]('#f7f5f0')).resolves.toStrictEqual({});
  });

  test('getAppState adds what windowInfo says', async () => {
    await expect(make().handlers[CHANNELS.getAppState]())
      .resolves.toMatchObject({ closeActionSupported: true, platform: 'darwin' });
  });
});
