/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { registerSchemes, createAppHandler, isAppPage } = require('../src/main/app-scheme');
const { makeTmp, cleanupTmp, write } = require('./helpers/tmp');

afterEach(() => cleanupTmp());

const PAGE = 'cbapp://app/index.html';

describe('scheme registration', () => {
  test('one call registers the media scheme and the app scheme with these privileges', () => {
    const protocol = { registerSchemesAsPrivileged: jest.fn() };
    registerSchemes(protocol);
    expect(protocol.registerSchemesAsPrivileged.mock.calls).toStrictEqual([
      [[
        { scheme: 'cbmedia', privileges: { standard: true, secure: true, stream: true } },
        { scheme: 'cbapp', privileges: { standard: true, secure: true } },
      ]],
    ]);
  });

  test('the media module has no registration of its own', () => {
    expect(require('../src/main/media').registerMediaScheme).toBeUndefined();
  });
});

describe('the app handler', () => {
  const HTML = '<!doctype html><title>page ü</title>';
  const SCRIPT = "'use strict';\nwindow.ok = true;\n";
  const STYLE = 'body { margin: 0; }\n';

  /**
   * A renderer folder, with files beside and below it that no address may
   * reach. Each refused path names a file that exists, where a file can.
   */
  function setup(deps = {}) {
    const base = makeTmp();
    const dir = path.join(base, 'renderer');
    write(dir, 'index.html', HTML);
    write(dir, 'date-format.js', SCRIPT);
    write(dir, 'styles.css', STYLE);
    write(dir, 'x.json', '{}');
    write(dir, 'Upper.js', 'x');
    write(dir, 'two.dots.js', 'x');
    write(dir, 'sub/x.js', 'x');
    write(base, 'main/app.js', 'outside');
    write(base, 'main.js', 'outside');
    fs.mkdirSync(path.join(dir, 'folder.js'));
    const handle = createAppHandler({ dir, ...deps });
    const get = (url, init) => handle(new Request(url, init));
    return { dir, handle, get };
  }

  test.each([
    ['index.html', HTML, 'text/html; charset=utf-8'],
    ['date-format.js', SCRIPT, 'text/javascript; charset=utf-8'],
    ['styles.css', STYLE, 'text/css; charset=utf-8'],
  ])('serves %s with its bytes and type', async (name, body, type) => {
    const { get } = setup();
    const response = await get('cbapp://app/' + name);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(type);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(body));
  });

  test('a fragment does not change what is served', async () => {
    const { get } = setup();
    const response = await get(PAGE + '#a');
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(HTML);
  });

  test.each([
    ['the root', 'cbapp://app/'],
    ['a parent path', 'cbapp://app/../main/app.js'],
    ['an escaped parent path', 'cbapp://app/%2e%2e/main.js'],
    ['an escaped slash', 'cbapp://app/..%2Fmain.js'],
    ['an escaped backslash', 'cbapp://app/..%5Cmain.js'],
    ['a sub folder', 'cbapp://app/sub/x.js'],
    ['another file type', 'cbapp://app/x.json'],
    ['a name with a capital letter', 'cbapp://app/Upper.js'],
    ['a name with a second dot', 'cbapp://app/two.dots.js'],
    ['another host', 'cbapp://other/index.html'],
    ['a port', 'cbapp://app:81/index.html'],
    ['another scheme', 'https://app/index.html'],
    ['a missing file', 'cbapp://app/missing.js'],
    ['a folder', 'cbapp://app/folder.js'],
  ])('answers 404 with no body for %s', async (_label, url) => {
    const { get } = setup();
    // The same handler serves the page, so the 404 comes from this address.
    expect((await get(PAGE)).status).toBe(200);
    const response = await get(url);
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('');
  });

  test.each(['POST', 'PUT', 'DELETE', 'HEAD'])('answers 405 for %s and reads no file', async (method) => {
    const readFile = jest.fn(async () => Buffer.from(HTML));
    const { get } = setup({ fs: { promises: { readFile } } });
    const response = await get(PAGE, { method });
    expect(response.status).toBe(405);
    await expect(response.text()).resolves.toBe('');
    expect(readFile).not.toHaveBeenCalled();
  });

  test('reads through the given fs, from the given folder', async () => {
    const readFile = jest.fn(async () => Buffer.from('from the given fs'));
    const { dir, get } = setup({ fs: { promises: { readFile } } });
    await expect((await get(PAGE)).text()).resolves.toBe('from the given fs');
    expect(readFile.mock.calls.map((c) => c[0])).toEqual([path.join(dir, 'index.html')]);
  });

  test('a read that fails answers 404 and names no path', async () => {
    const readFile = jest.fn(async () => {
      throw Object.assign(new Error('EACCES: permission denied, open /secret/index.html'), { code: 'EACCES' });
    });
    const { get } = setup({ fs: { promises: { readFile } } });
    const response = await get(PAGE);
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('');
  });

  test('a request address that does not parse answers 404', async () => {
    const { handle } = setup();
    // A real Request cannot hold such an address.
    const response = await handle({ method: 'GET', url: 'not a url' });
    expect(response.status).toBe(404);
  });
});

describe('isAppPage', () => {
  test.each([PAGE, PAGE + '#', PAGE + '#a', PAGE + '#a?b=1'])('accepts %s', (url) => {
    expect(isAppPage(url)).toBe(true);
  });

  test.each([
    ['another file', 'cbapp://app/other.html'],
    ['a script', 'cbapp://app/app.js'],
    ['a longer path', PAGE + '/x'],
    ['a second slash', 'cbapp://app//index.html'],
    ['a query', PAGE + '?x=1'],
    ['another host', 'cbapp://other/index.html'],
    ['a longer host', 'cbapp://app.example/index.html'],
    ['a port', 'cbapp://app:81/index.html'],
    ['a user name', 'cbapp://user@app/index.html'],
    ['a password', 'cbapp://:secret@app/index.html'],
    ['the https scheme', 'https://app/index.html'],
    ['the media scheme', 'cbmedia://app/index.html'],
    ['a file URL', 'file:///opt/app/src/renderer/index.html'],
    ['a file URL with the same host and path', 'file://app/index.html'],
    ['an empty string', ''],
    ['text that is not a URL', 'not a url'],
    ['no value', undefined],
    ['null', null],
  ])('refuses %s', (_label, url) => {
    expect(isAppPage(url)).toBe(false);
  });
});
