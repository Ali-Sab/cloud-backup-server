/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { createAppState } = require('../src/main/app-state');
const { loadConfig, MAX_SKIPPED_PER_FOLDER } = require('../src/main/config');
const { createTokenStore } = require('../src/main/token-store');
const { SignInError } = require('../src/main/signin');
const { makeTmp, cleanupTmp, write, delay, deferred } = require('./helpers/tmp');

afterEach(() => {
  jest.useRealTimers();
  cleanupTmp();
});

const SERVER = 'https://backup.example';
const ID_A = 'a'.repeat(32);
const ID_B = 'b'.repeat(32);
const ACCOUNT = { id: ID_A, name: 'user-1' };

const result = (extra = {}) => ({
  token: 'tok-new', subject: 'user-1', deviceName: 'test-host', accountId: ID_A, ...extra,
});

const fakeSafeStorage = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from('enc:' + s),
  decryptString: (b) => b.toString().slice(4),
});

const config = (extra = {}) => ({
  serverUrl: SERVER, account: ACCOUNT, folders: {}, autoBackup: true,
  autoBackupMigrated: false, startAtLogin: false, notifications: true,
  updatePrompt: { skip: null, later: null }, closeAction: 'tray', ...extra,
});

/**
 * options: config (object, raw string, or undefined for no file), token, persistent,
 * wrapStore(store, env), configIsDirectory.
 */
function setup(options = {}) {
  const base = makeTmp();
  const configPath = path.join(base, 'config.json');
  const indexDir = path.join(base, 'index');
  const tokenPath = path.join(base, 'token.bin');
  fs.mkdirSync(indexDir);
  const env = { base, configPath, indexDir, tokenPath };
  env.readConfig = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (options.configIsDirectory) {
    fs.mkdirSync(configPath);
    fs.writeFileSync(path.join(configPath, 'keep'), 'x');
  } else if (options.config !== undefined) {
    fs.writeFileSync(configPath,
      typeof options.config === 'string' ? options.config : JSON.stringify(options.config));
  }
  const real = createTokenStore({
    safeStorage: fakeSafeStorage(options.persistent !== false), filePath: tokenPath,
  });
  if (options.token) real.set(options.token);
  const store = {
    persistent: real.persistent,
    get: jest.fn(() => real.get()),
    set: jest.fn((t) => real.set(t)),
    clear: jest.fn(() => real.clear()),
  };
  env.real = real;
  env.store = store;
  if (options.wrapStore) options.wrapStore(store, env);

  env.flows = [];
  env.startSignIn = jest.fn(() => {
    const gate = deferred();
    gate.promise.catch(() => {});
    const flow = { ...gate, cancel: jest.fn() };
    env.flows.push(flow);
    return { promise: gate.promise, cancel: flow.cancel };
  });
  env.transport = { json: jest.fn(async () => ({ status: 204, body: null })) };
  env.postJson = jest.fn();
  env.openExternal = jest.fn();
  env.onAuthExpired = jest.fn();
  env.confirm = jest.fn(async () => true);
  env.deps = {
    configPath,
    indexDir,
    tokenStore: store,
    getTransport: () => env.transport,
    startSignIn: env.startSignIn,
    postJson: env.postJson,
    openExternal: env.openExternal,
    hostname: () => 'test-host',
    onAuthExpired: env.onAuthExpired,
    confirmServerChange: env.confirm,
  };
  env.create = (extra = {}) => createAppState({ ...env.deps, ...extra });
  env.state = env.create(options.deps);
  return env;
}

/** A signed-out state with one linked folder and its index file. */
function linked(options = {}) {
  const docs = makeTmp();
  const env = setup({ config: config({ folders: { 7: { localPath: docs } } }), ...options });
  env.docs = docs;
  env.index = write(env.indexDir, '7.json', '{}');
  return env;
}

/** Runs a whole sign-in with the given flow result. */
async function signInAs(env, value) {
  const pending = env.state.signIn();
  env.flows[env.flows.length - 1].resolve(value);
  return pending;
}

function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('did not throw');
}

const appError = (code) => ({ name: 'AppError', code });

describe('creation and state', () => {
  test.each([
    ['no account', config({ account: null })],
    ['no server', config({ serverUrl: null })],
    ['an account with a bad ID', config({ account: { id: 'A'.repeat(32), name: 'user-1' } })],
    ['no config file', undefined],
  ])('S1: startup with %s clears a stored token', (_label, cfg) => {
    const env = setup({ config: cfg, token: 'tok-old' });
    expect(env.real.get()).toBeNull();
    expect(fs.existsSync(env.tokenPath)).toBe(false);
    expect(env.state.getState().signedIn).toBe(false);
    expect(env.state.getState().configError).toBe(false);
  });

  test('S1: a failing clear at startup does not stop the app', () => {
    const env = setup({
      wrapStore: (store) => store.clear.mockImplementation(() => { throw new Error('locked'); }),
    });
    expect(env.state.getState().serverUrl).toBeNull();
  });

  test('S1: with a server and an account, the stored token is kept', () => {
    const env = setup({ config: config(), token: 'tok-old' });
    expect(env.store.clear).not.toHaveBeenCalled();
    expect(env.state.getState()).toStrictEqual({
      serverUrl: SERVER, account: 'user-1', signedIn: true, signingIn: false, persistent: true,
      configError: false, autoBackup: true, autoBackupMigrated: false, notifications: true,
      closeAction: 'tray',
    });
    expect(env.state.getConfig()).toMatchObject({ serverUrl: SERVER, account: ACCOUNT });
  });

  test('a missing file is a normal first start', async () => {
    const env = setup();
    expect(env.state.getState()).toStrictEqual({
      serverUrl: null, account: null, signedIn: false, signingIn: false, persistent: true,
      configError: false, autoBackup: true, autoBackupMigrated: false, notifications: true,
      closeAction: 'tray',
    });
    await expect(env.state.setServerUrl(SERVER)).resolves.toStrictEqual({ serverUrl: SERVER, changed: true });
    expect(env.readConfig().serverUrl).toBe(SERVER);
  });

  test('without key storage, persistent is false', () => {
    const env = setup({ persistent: false });
    expect(env.state.getState().persistent).toBe(false);
  });
});

describe('setServerUrl', () => {
  test('S2: a changed URL clears the token, account, links and index', async () => {
    const env = linked({ token: 'tok-old' });
    await expect(env.state.setServerUrl('https://new.example/'))
      .resolves.toStrictEqual({ serverUrl: 'https://new.example', changed: true });
    expect(env.real.get()).toBeNull();
    expect(env.readConfig()).toMatchObject({ serverUrl: 'https://new.example', account: null, folders: {} });
    expect(env.state.getState()).toMatchObject({
      serverUrl: 'https://new.example', account: null, signedIn: false,
    });
    expect(env.state.getFolderLinks()).toEqual({});
    expect(fs.existsSync(env.indexDir)).toBe(false);
    expect(fs.existsSync(env.docs)).toBe(true);
  });

  test.each([SERVER, SERVER + '/', '  HTTPS://BACKUP.EXAMPLE/ ', SERVER + ':443'])(
    'S2: the same server written as %j changes nothing', async (url) => {
      const env = linked({ token: 'tok-old' });
      await expect(env.state.setServerUrl(url)).resolves.toStrictEqual({ serverUrl: SERVER, changed: false });
      expect(env.confirm).not.toHaveBeenCalled();
      expect(env.real.get()).toBe('tok-old');
      expect(env.store.clear).not.toHaveBeenCalled();
      expect(env.state.getFolderLinks()).toEqual({ 7: env.docs });
      expect(fs.existsSync(env.index)).toBe(true);
    });

  test.each(['http://remote.example', 'not a url', '', null])('S2: the URL %j is invalid_server_url', async (url) => {
    const env = linked({ token: 'tok-old' });
    await expect(env.state.setServerUrl(url)).rejects.toMatchObject(appError('invalid_server_url'));
    expect(env.confirm).not.toHaveBeenCalled();
    expect(env.real.get()).toBe('tok-old');
    expect(env.readConfig().serverUrl).toBe(SERVER);
  });

  test('S2: when clear throws, nothing changes', async () => {
    const env = linked({ token: 'tok-old' });
    env.store.clear.mockImplementation(() => { throw new Error('locked'); });
    await expect(env.state.setServerUrl('https://new.example'))
      .rejects.toMatchObject(appError('token_store_failed'));
    expect(env.readConfig()).toMatchObject({ serverUrl: SERVER, account: ACCOUNT });
    expect(env.state.getConfig().serverUrl).toBe(SERVER);
    expect(env.state.getFolderLinks()).toEqual({ 7: env.docs });
    expect(fs.existsSync(env.index)).toBe(true);
  });

  test('S3: the token is cleared while the old URL is still the saved one', async () => {
    const env = linked({ token: 'tok-old' });
    const seen = [];
    env.store.clear.mockImplementation(() => {
      seen.push([env.readConfig().serverUrl, env.state.getConfig().serverUrl]);
      env.real.clear();
    });
    await env.state.setServerUrl('https://new.example');
    expect(seen).toEqual([[SERVER, SERVER]]);
    expect(env.readConfig().serverUrl).toBe('https://new.example');
  });

  test('a failed save leaves the config in memory unchanged', () => {
    const env = linked();
    fs.rmSync(env.configPath);
    fs.mkdirSync(env.configPath);
    fs.writeFileSync(path.join(env.configPath, 'keep'), 'x');
    expect(() => env.state.unlinkFolder(7)).toThrow(/EISDIR|ENOTEMPTY|EEXIST|ENOTDIR|EPERM/);
    expect(env.state.getFolderLinks()).toEqual({ 7: env.docs });
  });
});

describe('server change confirmation', () => {
  const NEXT = 'https://new.example';

  /** Everything that a server change would remove or replace. */
  const snapshot = (env) => ({
    clears: env.store.clear.mock.calls.length,
    saved: fs.readFileSync(env.configPath, 'utf8'),
    serverUrl: env.state.getConfig().serverUrl,
    links: env.state.getFolderLinks(),
    index: fs.existsSync(env.index),
  });

  test('a server change asks first, with the new and current origin', async () => {
    const env = linked({ token: 'tok-old' });
    const before = snapshot(env);
    // Assertions run outside the fake, because a throw inside it counts as declined.
    let atAsk;
    env.confirm.mockImplementation(async () => {
      await delay(5);
      atAsk = snapshot(env);
      return true;
    });
    await expect(env.state.setServerUrl('  HTTPS://NEW.EXAMPLE/ '))
      .resolves.toStrictEqual({ serverUrl: NEXT, changed: true });
    expect(env.confirm.mock.calls).toStrictEqual([[NEXT, SERVER]]);
    expect(atAsk).toStrictEqual(before);
    expect(before).toMatchObject({ clears: 0, links: { 7: env.docs }, index: true });
    expect(env.readConfig().serverUrl).toBe(NEXT);
  });

  test('a declined change throws cancelled and changes nothing', async () => {
    const env = linked();
    env.confirm.mockResolvedValue(false);
    const signingIn = env.state.signIn();
    signingIn.catch(() => {});
    const picked = makeTmp();
    const epoch = env.state.getSelectionEpoch();
    expect(env.state.approvePath(picked, epoch)).toBe(true);
    const before = snapshot(env);

    await expect(env.state.setServerUrl(NEXT)).rejects.toMatchObject(appError('cancelled'));

    expect(env.confirm).toHaveBeenCalledTimes(1);
    expect(snapshot(env)).toStrictEqual(before);
    expect(env.store.clear).not.toHaveBeenCalled();
    expect(env.flows[0].cancel).not.toHaveBeenCalled();
    expect(env.state.getState().signingIn).toBe(true);
    expect(env.state.getSelectionEpoch()).toBe(epoch);
    // The sign-in and the picked folder are both still good.
    env.flows[0].resolve(result());
    await expect(signingIn).resolves.toMatchObject({ subject: 'user-1' });
    env.state.linkFolder(8, picked);
    expect(env.state.getFolderLinks()).toEqual({ 7: env.docs, 8: picked });
  });

  test.each([
    ['rejects', (env) => env.confirm.mockRejectedValue(new Error('no dialog')), {}],
    ["resolves 'yes'", (env) => env.confirm.mockResolvedValue('yes'), {}],
    ['is not provided', () => {}, { deps: { confirmServerChange: undefined } }],
  ])('a confirm that %s counts as declined', async (_label, arrange, options) => {
    const env = linked({ token: 'tok-old', ...options });
    arrange(env);
    const before = snapshot(env);
    // The second try shows that a failed question does not stay pending.
    for (let i = 0; i < 2; i++) {
      await expect(env.state.setServerUrl(NEXT)).rejects.toMatchObject(appError('cancelled'));
    }
    expect(snapshot(env)).toStrictEqual(before);
    expect(env.real.get()).toBe('tok-old');
  });

  test('the first server needs no confirm', async () => {
    const env = setup();
    await expect(env.state.setServerUrl(SERVER)).resolves.toStrictEqual({ serverUrl: SERVER, changed: true });
    expect(env.confirm).not.toHaveBeenCalled();
    expect(env.readConfig().serverUrl).toBe(SERVER);
    // The next change has a server to leave, so it asks.
    await env.state.setServerUrl(NEXT);
    expect(env.confirm.mock.calls).toStrictEqual([[NEXT, SERVER]]);
  });

  test('links without a server still need the confirm, also after unlink', async () => {
    const env = setup({ config: config({ serverUrl: null, folders: { 7: { localPath: '/data' } } }) });
    env.state.unlinkFolder(7);
    expect(env.state.getFolderLinks()).toEqual({});
    await expect(env.state.setServerUrl(NEXT)).resolves.toStrictEqual({ serverUrl: NEXT, changed: true });
    expect(env.confirm.mock.calls).toStrictEqual([[NEXT, null]]);
  });

  test('a second change during the dialog gives server_change_pending, and a later one asks again', async () => {
    const env = linked({ token: 'tok-old' });
    const answer = deferred();
    env.confirm.mockImplementationOnce(() => answer.promise);
    const first = env.state.setServerUrl(NEXT);

    await expect(env.state.setServerUrl('https://third.example'))
      .rejects.toMatchObject(appError('server_change_pending'));
    // The current server is no change, so it is not refused.
    await expect(env.state.setServerUrl(SERVER)).resolves.toStrictEqual({ serverUrl: SERVER, changed: false });
    expect(env.confirm).toHaveBeenCalledTimes(1);

    answer.resolve(false);
    await expect(first).rejects.toMatchObject(appError('cancelled'));
    await expect(env.state.setServerUrl('https://third.example'))
      .resolves.toStrictEqual({ serverUrl: 'https://third.example', changed: true });
    expect(env.confirm.mock.calls).toStrictEqual([[NEXT, SERVER], ['https://third.example', SERVER]]);
  });

  /** Starts a change, then lets a sign-in end while the question is still open. */
  async function signInDuringDialog() {
    const env = setup({ config: config({ account: null }) });
    const answer = deferred();
    env.confirm.mockImplementation(() => answer.promise);
    const signingIn = env.state.signIn();
    signingIn.catch(() => {});
    const change = Promise.resolve(env.state.setServerUrl(NEXT));
    change.catch(() => {});
    env.flows[0].resolve(result());
    await expect(signingIn).resolves.toMatchObject({ subject: 'user-1' });
    expect(env.real.get()).toBe('tok-new');
    return { env, answer, change };
  }

  test('a sign-in that ends while the dialog is open is cleared by the confirmed change', async () => {
    const { env, answer, change } = await signInDuringDialog();
    answer.resolve(true);
    await expect(change).resolves.toStrictEqual({ serverUrl: NEXT, changed: true });
    expect(env.real.get()).toBeNull();
    expect(fs.existsSync(env.tokenPath)).toBe(false);
    expect(env.readConfig()).toMatchObject({ serverUrl: NEXT, account: null });
    expect(env.state.getState()).toMatchObject({ account: null, signedIn: false });
  });

  test('a sign-in that ends while the dialog is open is kept when the change is declined', async () => {
    const { env, answer, change } = await signInDuringDialog();
    answer.resolve(false);
    await expect(change).rejects.toMatchObject(appError('cancelled'));
    expect(env.real.get()).toBe('tok-new');
    expect(env.readConfig()).toMatchObject({ serverUrl: SERVER, account: ACCOUNT });
    expect(env.state.getState()).toMatchObject({ account: 'user-1', signedIn: true });
  });
});

describe('picked folders do not survive a change', () => {
  test.each([
    ['a confirmed server change', (env) => env.state.setServerUrl('https://new.example')],
    ['sign out', (env) => env.state.signOut()],
    ['handleUnauthorized', (env) => env.state.handleUnauthorized()],
    ['a sign-in with another account', (env) => signInAs(env, result({ accountId: ID_B }))],
  ])('%s drops picked folders', async (_label, change) => {
    const env = setup({ config: config() });
    const dir = makeTmp();
    expect(env.state.approvePath(dir, env.state.getSelectionEpoch())).toBe(true);
    await change(env);
    env.real.set('tok');
    expect(thrown(() => env.state.linkFolder(7, dir))).toMatchObject(appError('path_not_selected'));
    expect(env.state.getFolderLinks()).toEqual({});
  });

  test('a pick from before a change is refused', async () => {
    const env = setup({ config: config() });
    const dir = makeTmp();
    const oldEpoch = env.state.getSelectionEpoch();
    await env.state.setServerUrl('https://new.example');
    expect(env.state.approvePath(dir, oldEpoch)).toBe(false);
    env.real.set('tok');
    expect(thrown(() => env.state.linkFolder(7, dir))).toMatchObject(appError('path_not_selected'));
    // A pick made after the change works.
    expect(env.state.approvePath(dir, env.state.getSelectionEpoch())).toBe(true);
    env.state.linkFolder(7, dir);
    expect(env.state.getFolderLinks()).toEqual({ 7: dir });
  });
});

describe('signIn', () => {
  const fresh = () => setup({ config: config({ account: null }) });

  test('S4: the first sign-in stores the account and the token', async () => {
    const env = fresh();
    const pending = env.state.signIn();
    // The flow is in place before any wait.
    expect(env.startSignIn).toHaveBeenCalledTimes(1);
    expect(env.state.getState().signingIn).toBe(true);
    const [deps] = env.startSignIn.mock.calls[0];
    expect(deps.serverUrl).toBe(SERVER);
    expect(deps.deviceName).toBe('test-host');
    expect(deps.openExternal).toBe(env.openExternal);
    expect(deps.postJson).toBe(env.postJson);
    env.flows[0].resolve(result());
    await expect(pending).resolves.toStrictEqual({ subject: 'user-1', linksCleared: false });
    expect(env.readConfig().account).toStrictEqual(ACCOUNT);
    expect(env.real.get()).toBe('tok-new');
    expect(env.state.getState()).toMatchObject({ account: 'user-1', signedIn: true, signingIn: false });
  });

  test('links with no stored account are cleared at sign-in', async () => {
    const env = linked({ config: config({ account: null, folders: { 7: { localPath: '/data' } } }) });
    await expect(signInAs(env, result())).resolves.toMatchObject({ linksCleared: true });
    expect(env.state.getFolderLinks()).toEqual({});
  });

  test('no server gives no_server and starts nothing', async () => {
    const env = setup();
    await expect(env.state.signIn()).rejects.toMatchObject(appError('no_server'));
    expect(env.startSignIn).not.toHaveBeenCalled();
    // no_server comes before already_signed_in.
    env.real.set('tok');
    await expect(env.state.signIn()).rejects.toMatchObject(appError('no_server'));
  });

  test('a failed flow rejects with its error, stores nothing and allows a new sign-in', async () => {
    const env = fresh();
    const pending = env.state.signIn();
    env.flows[0].reject(new SignInError('access_denied'));
    await expect(pending).rejects.toMatchObject({ name: 'SignInError', code: 'access_denied' });
    expect(env.state.getState().signingIn).toBe(false);
    expect(env.real.get()).toBeNull();
    expect(env.readConfig().account).toBeNull();
    await expect(signInAs(env, result())).resolves.toMatchObject({ subject: 'user-1' });
  });

  test('S5: sign-ins with sign out between them keep or clear the links by account ID', async () => {
    const env = linked();
    await signInAs(env, result());
    await env.state.signOut();

    // The same ID with a new name keeps links and index.
    await expect(signInAs(env, result({ subject: 'renamed' })))
      .resolves.toStrictEqual({ subject: 'renamed', linksCleared: false });
    expect(env.readConfig().account).toStrictEqual({ id: ID_A, name: 'renamed' });
    expect(env.state.getState().account).toBe('renamed');
    expect(env.state.getFolderLinks()).toEqual({ 7: env.docs });
    expect(fs.existsSync(env.index)).toBe(true);
    await env.state.signOut();

    // The same name with a new ID clears both, before the new token is stored.
    const atSet = [];
    env.store.set.mockImplementation((token) => {
      const saved = env.readConfig();
      atSet.push({ account: saved.account, folders: saved.folders, index: fs.existsSync(env.index) });
      env.real.set(token);
    });
    await expect(signInAs(env, result({ subject: 'renamed', accountId: ID_B })))
      .resolves.toStrictEqual({ subject: 'renamed', linksCleared: true });
    expect(atSet).toEqual([{ account: { id: ID_B, name: 'renamed' }, folders: {}, index: false }]);
    expect(env.state.getFolderLinks()).toEqual({});
    expect(env.readConfig().folders).toEqual({});
    expect(fs.existsSync(env.index)).toBe(false);
    expect(env.real.get()).toBe('tok-new');
  });

  test('S5: another account with no links gives linksCleared false and removes the index', async () => {
    const env = setup({ config: config() });
    const stale = write(env.indexDir, '3.json', '{}');
    await expect(signInAs(env, result({ accountId: ID_B }))).resolves.toMatchObject({ linksCleared: false });
    expect(env.readConfig().account.id).toBe(ID_B);
    expect(fs.existsSync(stale)).toBe(false);
  });

  const discarded = async (env, pending) => {
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(env.real.get()).toBeNull();
    expect(env.store.set).not.toHaveBeenCalled();
    expect(env.state.getState().signingIn).toBe(false);
    expect(env.state.getState().account).toBeNull();
  };

  test.each([
    ['a cancel', (env) => env.state.cancelSignIn()],
    ['a server change', (env) => env.state.setServerUrl('https://new.example')],
    ['a sign out', (env) => { env.state.signOut().catch(() => {}); }],
  ])('S6: after %s during sign-in, a late result stores no token', async (_label, stop) => {
    const env = fresh();
    const pending = env.state.signIn();
    pending.catch(() => {});
    await stop(env);
    expect(env.flows[0].cancel).toHaveBeenCalledTimes(1);
    expect(env.state.getState().signingIn).toBe(false);
    env.flows[0].resolve(result());
    await discarded(env, pending);
  });

  test.each([
    ['a cancel', (env) => env.state.cancelSignIn()],
  ])('S6: %s after the flow resolved, but before sign-in continues, stores no token', async (_label, stop) => {
    const env = fresh();
    const pending = env.state.signIn();
    pending.catch(() => {});
    env.flows[0].resolve(result());
    stop(env);
    await discarded(env, pending);
  });

  test('S6: a cancelled flow that rejects gives cancelled', async () => {
    const env = fresh();
    const pending = env.state.signIn();
    pending.catch(() => {});
    env.flows[0].cancel.mockImplementation(() => env.flows[0].reject(new SignInError('cancelled')));
    env.state.cancelSignIn();
    await discarded(env, pending);
  });

  test('S6: a second sign-in is refused, and an old flow does not end a new one', async () => {
    const env = fresh();
    const first = env.state.signIn();
    first.catch(() => {});
    await expect(env.state.signIn()).rejects.toMatchObject(appError('sign_in_in_progress'));
    expect(env.startSignIn).toHaveBeenCalledTimes(1);
    env.state.cancelSignIn();
    const second = env.state.signIn();
    expect(env.startSignIn).toHaveBeenCalledTimes(2);
    env.flows[0].resolve(result({ token: 'tok-stale' }));
    await expect(first).rejects.toMatchObject({ code: 'cancelled' });
    expect(env.state.getState().signingIn).toBe(true);
    await expect(env.state.signIn()).rejects.toMatchObject(appError('sign_in_in_progress'));
    env.flows[1].resolve(result());
    await expect(second).resolves.toMatchObject({ subject: 'user-1' });
    expect(env.real.get()).toBe('tok-new');
    expect(env.store.set.mock.calls).toEqual([['tok-new']]);
  });

  test('cancelSignIn with no flow does nothing', async () => {
    const env = fresh();
    expect(() => env.state.cancelSignIn()).not.toThrow();
    await expect(signInAs(env, result())).resolves.toMatchObject({ subject: 'user-1' });
  });

  test('S7: a failing token set gives token_store_failed', async () => {
    const env = fresh();
    env.store.set.mockImplementation(() => { throw new Error('disk full'); });
    await expect(signInAs(env, result())).rejects.toMatchObject(appError('token_store_failed'));
    expect(env.state.getState()).toMatchObject({ signedIn: false, signingIn: false });
  });

  test('S13: with a stored token, sign-in is already_signed_in until the token is gone', async () => {
    const env = setup({ config: config(), token: 'tok-old' });
    await expect(env.state.signIn()).rejects.toMatchObject(appError('already_signed_in'));
    expect(env.startSignIn).not.toHaveBeenCalled();
    expect(env.real.get()).toBe('tok-old');
    env.state.handleUnauthorized();
    await expect(signInAs(env, result())).resolves.toMatchObject({ subject: 'user-1' });
    expect(env.real.get()).toBe('tok-new');
  });

  test('S13: sign_in_in_progress comes before already_signed_in', async () => {
    const env = fresh();
    env.state.signIn().catch(() => {});
    env.real.set('tok');
    await expect(env.state.signIn()).rejects.toMatchObject(appError('sign_in_in_progress'));
  });
});

describe('signOut and handleUnauthorized', () => {
  const signedIn = (extra = {}) => linked({ token: 'tok-old', ...extra });

  const expectSignedOut = (env) => {
    expect(env.real.get()).toBeNull();
    expect(fs.existsSync(env.tokenPath)).toBe(false);
    expect(env.readConfig().account).toStrictEqual(ACCOUNT);
    expect(env.state.getFolderLinks()).toEqual({ 7: env.docs });
    expect(fs.existsSync(env.index)).toBe(true);
  };

  test('S8: posts the logout with the token still stored, then clears it', async () => {
    const env = signedIn();
    const atPost = [];
    env.transport.json.mockImplementation(async () => {
      atPost.push(env.real.get());
      return { status: 204, body: null };
    });
    await env.state.signOut();
    expect(env.transport.json).toHaveBeenCalledTimes(1);
    expect(env.transport.json.mock.calls[0].slice(0, 2)).toEqual(['POST', '/backup/api/auth/logout']);
    expect(atPost).toEqual(['tok-old']);
    expectSignedOut(env);
  });

  test('S8: a rejected logout still signs out', async () => {
    const env = signedIn();
    env.transport.json.mockRejectedValue(new Error('offline'));
    await env.state.signOut();
    expectSignedOut(env);
  });

  test('S8: a logout that never settles times out and still signs out', async () => {
    const env = signedIn({ deps: { logoutTimeoutMs: 20 } });
    env.transport.json.mockReturnValue(new Promise(() => {}));
    await env.state.signOut();
    expectSignedOut(env);
  });

  test('S8: no timer stays after a fast logout', async () => {
    const env = signedIn();
    jest.useFakeTimers();
    await env.state.signOut();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('S8: without a token, no request is made', async () => {
    const env = linked();
    await env.state.signOut();
    expect(env.transport.json).not.toHaveBeenCalled();
  });

  test('S8: a token that was stored during the logout is not cleared', async () => {
    const env = signedIn();
    env.transport.json.mockImplementation(async () => {
      env.real.set('tok-other');
      return { status: 204, body: null };
    });
    await env.state.signOut();
    expect(env.real.get()).toBe('tok-other');
  });

  test('S8: a token that was already removed during the logout is cleared', async () => {
    const env = signedIn();
    env.transport.json.mockImplementation(async () => {
      env.state.handleUnauthorized();
      return { status: 401, body: null };
    });
    await env.state.signOut();
    expectSignedOut(env);
  });

  test('S8: a failing clear gives token_store_failed', async () => {
    const env = signedIn();
    env.store.clear.mockImplementation(() => { throw new Error('locked'); });
    await expect(env.state.signOut()).rejects.toMatchObject(appError('token_store_failed'));
  });

  test('S9: handleUnauthorized clears the token and notifies', () => {
    const env = signedIn();
    env.state.handleUnauthorized();
    expect(env.onAuthExpired).toHaveBeenCalledTimes(1);
    expectSignedOut(env);
  });

  test('S9: handleUnauthorized notifies also when clear throws', () => {
    const env = signedIn();
    env.store.clear.mockImplementation(() => { throw new Error('locked'); });
    expect(() => env.state.handleUnauthorized()).not.toThrow();
    expect(env.onAuthExpired).toHaveBeenCalledTimes(1);
  });
});

describe('folder links', () => {
  test('S10: linkFolder checks in order', () => {
    const env = setup({ config: config() });
    const dir = makeTmp();
    const file = write(dir, 'f', 'x');
    const link = (id, p) => thrown(() => env.state.linkFolder(id, p));
    for (const id of [0, -1, 1.5, '01', 'a', '__proto__', null, undefined]) {
      expect(link(id, '/not/picked')).toMatchObject(appError('invalid_argument'));
    }
    expect(link(7, '/not/picked')).toMatchObject(appError('signed_out'));
    env.real.set('tok');
    expect(link(0, '/not/picked')).toMatchObject(appError('invalid_argument'));
    for (const p of [dir, '/not/picked', undefined, null, 5, [dir]]) {
      expect(link(7, p)).toMatchObject(appError('path_not_selected'));
    }
    const missing = path.join(dir, 'missing');
    env.state.approvePath(missing, env.state.getSelectionEpoch());
    expect(link(7, missing)).toMatchObject(appError('root_unavailable'));
    env.state.approvePath(file, env.state.getSelectionEpoch());
    expect(link(7, file)).toMatchObject(appError('root_unavailable'));
    expect(env.state.getFolderLinks()).toEqual({});
  });

  test('S10: only the picked path can be linked, once, and the link persists', () => {
    const env = setup({ config: config(), token: 'tok' });
    const dir = makeTmp();
    const before = env.state.getConfig();
    env.state.approvePath(dir, env.state.getSelectionEpoch());
    expect(thrown(() => env.state.linkFolder(7, path.dirname(dir))))
      .toMatchObject(appError('path_not_selected'));
    env.state.linkFolder('7', dir);
    expect(env.readConfig().folders).toEqual({ 7: { localPath: dir } });
    expect(env.state.getConfig().folders['7']).toEqual({ localPath: dir });
    // An earlier config object is not changed.
    expect(before.folders['7']).toBeUndefined();
    expect(thrown(() => env.state.linkFolder(8, dir))).toMatchObject(appError('path_not_selected'));
    const links = env.state.getFolderLinks();
    expect(links).toStrictEqual({ 7: dir });
    links['9'] = '/injected';
    expect(env.state.getFolderLinks()).toStrictEqual({ 7: dir });
    expect(env.create().getFolderLinks()).toStrictEqual({ 7: dir });
  });

  test('S11: unlink removes the link and only its index file, also when signed out', () => {
    const env = linked({ config: config({ folders: { 7: { localPath: '/a' }, 8: { localPath: '/b' } } }) });
    const other = write(env.indexDir, '8.json', '{}');
    env.state.unlinkFolder('7');
    expect(env.state.getFolderLinks()).toEqual({ 8: '/b' });
    expect(env.readConfig().folders).toEqual({ 8: { localPath: '/b' } });
    expect(fs.existsSync(env.index)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    // A second call, with no link and no index file, is harmless.
    expect(() => env.state.unlinkFolder(7)).not.toThrow();
  });

  test.each([0, '../8', 'a', null])('S11: unlink of the ID %j is invalid_argument', (id) => {
    const env = linked();
    expect(thrown(() => env.state.unlinkFolder(id))).toMatchObject(appError('invalid_argument'));
    expect(env.state.getFolderLinks()).toEqual({ 7: env.docs });
  });
});

describe('S14: setSkipped', () => {
  function withSkipped(paths) {
    const docs = makeTmp();
    const env = setup({ config: config({ folders: { 7: { localPath: docs, skipped: paths } } }) });
    env.docs = docs;
    return env;
  }

  const savedFolder = (env, id = '7') => env.readConfig().folders[id];

  test('S14: bad ids and a non-boolean flag are invalid_argument with no commit', () => {
    const env = withSkipped(['a.txt']);
    const before = fs.readFileSync(env.configPath, 'utf8');
    for (const id of [0, -1, 1.5, '01', 'a', '__proto__', null, undefined]) {
      expect(thrown(() => env.state.setSkipped(id, 'a.txt', true)))
        .toMatchObject(appError('invalid_argument'));
    }
    for (const flag of [1, 'true', undefined, null, {}]) {
      expect(thrown(() => env.state.setSkipped(7, 'a.txt', flag)))
        .toMatchObject(appError('invalid_argument'));
    }
    // A rejected call neither commits nor rewrites the file.
    expect(savedFolder(env)).toEqual({ localPath: env.docs, skipped: ['a.txt'] });
    expect(fs.readFileSync(env.configPath, 'utf8')).toBe(before);
  });

  test('S14: validation order is config, id/flag, link, path, then the limit', () => {
    const broken = setup({ config: '{"serverUrl":' });
    expect(thrown(() => broken.state.setSkipped(0, '../x', 1)))
      .toMatchObject(appError('config_unreadable'));

    const env = withSkipped(Array.from({ length: MAX_SKIPPED_PER_FOLDER }, (_, i) => `f${i}.txt`));
    expect(thrown(() => env.state.setSkipped(8, '../x', 1)))
      .toMatchObject(appError('invalid_argument'));
    expect(thrown(() => env.state.setSkipped(8, '../x', true)))
      .toMatchObject(appError('not_linked'));
    expect(thrown(() => env.state.setSkipped(7, '../x', true)))
      .toMatchObject(appError('unsupported_path'));
    expect(thrown(() => env.state.setSkipped(7, 'new.txt', true)))
      .toMatchObject(appError('skip_limit_reached'));
    expect(thrown(() => env.state.setSkipped(7, 'a\\b', true)))
      .toMatchObject(appError('unsupported_path'));
  });

  test('S14: at exactly the limit an existing path is still a no-op', () => {
    const paths = Array.from({ length: MAX_SKIPPED_PER_FOLDER }, (_, i) => `f${i}.txt`);
    const env = withSkipped(paths);
    expect(env.state.setSkipped(7, paths[0], true)).toEqual({});
    expect(savedFolder(env).skipped).toEqual(paths);
    expect(thrown(() => env.state.setSkipped(7, 'one-more.txt', true)))
      .toMatchObject(appError('skip_limit_reached'));
  });

  test('S14: adding an existing path and removing a missing path commit unchanged lists', () => {
    const env = withSkipped(['a.txt']);
    expect(env.state.setSkipped(7, 'a.txt', true)).toEqual({});
    expect(savedFolder(env)).toEqual({ localPath: env.docs, skipped: ['a.txt'] });
    expect(env.state.setSkipped(7, 'missing.txt', false)).toEqual({});
    expect(savedFolder(env)).toEqual({ localPath: env.docs, skipped: ['a.txt'] });
    expect(loadConfig(env.configPath).folders['7']).toEqual({ localPath: env.docs, skipped: ['a.txt'] });
  });

  test('S14: removing the last path omits the skipped key', () => {
    const env = withSkipped(['a.txt']);
    expect(env.state.setSkipped(7, 'a.txt', false)).toEqual({});
    expect(savedFolder(env)).toEqual({ localPath: env.docs });
    expect(Object.hasOwn(savedFolder(env), 'skipped')).toBe(false);
  });

  test('S14: the saved list is loaded again by loadConfig', () => {
    const env = withSkipped([]);
    expect(env.state.setSkipped(7, 'a/b.txt', true)).toEqual({});
    expect(env.state.setSkipped(7, 'c d.txt', true)).toEqual({});
    expect(loadConfig(env.configPath).folders['7']).toEqual({
      localPath: env.docs, skipped: ['a/b.txt', 'c d.txt'],
    });
  });

  test('S14: unlink clears the list and a relink of the same id starts empty', () => {
    const env = withSkipped(['a.txt']);
    env.state.unlinkFolder(7);
    expect(env.readConfig().folders).toEqual({});

    env.real.set('tok');
    env.state.approvePath(env.docs, env.state.getSelectionEpoch());
    env.state.linkFolder(7, env.docs);
    expect(savedFolder(env)).toEqual({ localPath: env.docs });
    expect(Object.hasOwn(savedFolder(env), 'skipped')).toBe(false);
  });

  test('S14: config_unreadable refuses with no commit', () => {
    const env = setup({ config: '{"serverUrl":"https://backup.example",' });
    const before = fs.readFileSync(env.configPath, 'utf8');
    expect(thrown(() => env.state.setSkipped(7, 'a.txt', true)))
      .toMatchObject(appError('config_unreadable'));
    expect(fs.readFileSync(env.configPath, 'utf8')).toBe(before);
  });
});

describe('S15: setSettings', () => {
  const saved = (env) => env.readConfig();
  const invalid = appError('invalid_argument');

  test('S15: sets autoBackup alone and keeps every other field', () => {
    const docs = makeTmp();
    const env = setup({ config: config({
      folders: { 7: { localPath: docs, skipped: ['a.txt'] } },
      startAtLogin: true,
    }) });
    expect(env.state.setSettings({ autoBackup: false })).toEqual({});
    expect(saved(env)).toEqual({
      serverUrl: SERVER,
      account: ACCOUNT,
      folders: { 7: { localPath: docs, skipped: ['a.txt'] } },
      autoBackup: false,
      autoBackupMigrated: false,
      startAtLogin: true,
      notifications: true,
      updatePrompt: { skip: null, later: null },
      closeAction: 'tray',
    });
    expect(env.state.getState()).toMatchObject({ autoBackup: false, autoBackupMigrated: false });
  });

  test('S15: sets both keys in one commit and keeps every other field', () => {
    const docs = makeTmp();
    const env = setup({ config: config({
      autoBackup: true,
      autoBackupMigrated: false,
      folders: { 7: { localPath: docs, skipped: ['a.txt'] } },
      startAtLogin: true,
    }) });
    expect(env.state.setSettings({ autoBackup: false, autoBackupMigrated: true })).toEqual({});
    expect(saved(env)).toEqual({
      serverUrl: SERVER,
      account: ACCOUNT,
      folders: { 7: { localPath: docs, skipped: ['a.txt'] } },
      autoBackup: false,
      autoBackupMigrated: true,
      startAtLogin: true,
      notifications: true,
      updatePrompt: { skip: null, later: null },
      closeAction: 'tray',
    });
    expect(env.state.getState()).toMatchObject({ autoBackup: false, autoBackupMigrated: true });
  });

  test.each([
    ['not a plain object', null],
    ['a string', 'autoBackup'],
    ['an array', []],
    ['an empty object', {}],
    ['an unknown key', { autoBackup: true, theme: 'dark' }],
  ])('S15: %s is invalid_argument with no commit', (_label, arg) => {
    const env = setup({ config: config() });
    const before = fs.readFileSync(env.configPath, 'utf8');
    expect(thrown(() => env.state.setSettings(arg))).toMatchObject(invalid);
    expect(fs.readFileSync(env.configPath, 'utf8')).toBe(before);
  });

  test.each([
    ['a non-boolean autoBackup', { autoBackup: 'false' }],
    ['a non-boolean autoBackupMigrated', { autoBackupMigrated: 1 }],
    ['a non-boolean notifications', { notifications: 'false' }],
  ])('S15: %s is invalid_argument', (_label, arg) => {
    const env = setup({ config: config() });
    expect(thrown(() => env.state.setSettings(arg))).toMatchObject(invalid);
  });

  test('S15: notifications is saved alone, both ways, and read back', () => {
    const env = setup({ config: config() });
    expect(env.state.setSettings({ notifications: false })).toEqual({});
    expect(saved(env)).toEqual(config({ notifications: false }));
    expect(env.state.getState().notifications).toBe(false);
    expect(env.state.getConfig().notifications).toBe(false);

    expect(env.state.setSettings({ notifications: true })).toEqual({});
    expect(saved(env).notifications).toBe(true);
    expect(env.state.getState().notifications).toBe(true);
  });

  test('S15: autoBackupMigrated true -> false is rejected, but false -> true is allowed', () => {
    const env = setup({ config: config({ autoBackupMigrated: true }) });
    expect(thrown(() => env.state.setSettings({ autoBackupMigrated: false }))).toMatchObject(invalid);
    expect(env.state.getState().autoBackupMigrated).toBe(true);

    const fresh = setup({ config: config({ autoBackupMigrated: false }) });
    expect(fresh.state.setSettings({ autoBackupMigrated: true })).toEqual({});
    expect(fresh.state.getState().autoBackupMigrated).toBe(true);
  });

  test('S15: config_unreadable refuses with no commit', () => {
    const env = setup({ config: '{"serverUrl":"https://backup.example",' });
    const before = fs.readFileSync(env.configPath, 'utf8');
    expect(thrown(() => env.state.setSettings({ autoBackup: true })))
      .toMatchObject(appError('config_unreadable'));
    expect(fs.readFileSync(env.configPath, 'utf8')).toBe(before);
  });
});

describe('setSettings closeAction', () => {
  test('is saved alone, both ways, and read back', () => {
    const env = setup({ config: config() });
    expect(env.state.setSettings({ closeAction: 'quit' })).toEqual({});
    expect(env.readConfig()).toEqual(config({ closeAction: 'quit' }));
    expect(env.state.getState().closeAction).toBe('quit');
    expect(env.state.getConfig().closeAction).toBe('quit');
    expect(env.state.setSettings({ closeAction: 'tray' })).toEqual({});
    expect(env.readConfig().closeAction).toBe('tray');
    expect(env.state.getState().closeAction).toBe('tray');
  });

  test.each([
    ['another word', { closeAction: 'hide' }],
    ['a boolean', { closeAction: true }],
    ['null', { closeAction: null }],
    ['a text for a switch beside it', { closeAction: 'quit', autoBackup: 'quit' }],
    ['quit for a switch', { notifications: 'quit' }],
  ])('%s is invalid_argument with no commit', (_label, arg) => {
    const env = setup({ config: config() });
    const before = fs.readFileSync(env.configPath, 'utf8');
    expect(thrown(() => env.state.setSettings(arg))).toMatchObject(appError('invalid_argument'));
    expect(fs.readFileSync(env.configPath, 'utf8')).toBe(before);
  });
});

describe('setUpdatePrompt', () => {
  const PREFS = { skip: '2.0.0', later: { version: '2.0.1', at: 1700000000000 } };

  test('writes the prefs to the config file and keeps every other field', () => {
    const env = setup({ config: config({ autoBackup: false }) });
    env.state.setUpdatePrompt(PREFS);
    expect(env.readConfig()).toEqual(config({ autoBackup: false, updatePrompt: PREFS }));
    expect(env.state.getConfig().updatePrompt).toEqual(PREFS);
    expect(loadConfig(env.configPath).updatePrompt).toEqual(PREFS);
  });

  test('the prefs stay after setSettings, and the renderer state does not hold them', () => {
    const env = setup({ config: config() });
    env.state.setUpdatePrompt(PREFS);
    env.state.setSettings({ notifications: false });
    expect(env.readConfig().updatePrompt).toEqual(PREFS);
    expect(env.state.getState()).not.toHaveProperty('updatePrompt');
  });
});

describe('a config file that cannot be read', () => {
  test.each([
    ['corrupt', { config: '{"serverUrl":"https://backup.example",' }],
    ['an array', { config: '[1]' }],
    ['unreadable', { configIsDirectory: true }],
  ])('S12: a config that is %s is left alone, and changes stop', async (_label, options) => {
    const env = setup({ token: 'tok-old', ...options });
    const index = write(env.indexDir, '7.json', '{"keep":1}');
    const snapshot = () => (options.configIsDirectory
      ? fs.readdirSync(env.configPath).join()
      : fs.readFileSync(env.configPath, 'utf8'));
    const before = snapshot();

    expect(env.state.getState()).toMatchObject({ configError: true, serverUrl: null, account: null });
    const unreadable = appError('config_unreadable');
    await expect(env.state.setServerUrl('https://new.example')).rejects.toMatchObject(unreadable);
    await expect(env.state.signIn()).rejects.toMatchObject(unreadable);
    await expect(env.state.signOut()).rejects.toMatchObject(unreadable);
    const dir = makeTmp();
    env.state.approvePath(dir, env.state.getSelectionEpoch());
    expect(thrown(() => env.state.linkFolder(7, dir))).toMatchObject(unreadable);
    expect(thrown(() => env.state.unlinkFolder(7))).toMatchObject(unreadable);
    await delay(5);

    expect(env.startSignIn).not.toHaveBeenCalled();
    expect(env.store.clear).not.toHaveBeenCalled();
    expect(env.transport.json).not.toHaveBeenCalled();
    expect(env.real.get()).toBe('tok-old');
    expect(snapshot()).toBe(before);
    expect(fs.readFileSync(index, 'utf8')).toBe('{"keep":1}');
  });
});
