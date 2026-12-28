'use strict';

/**
 * The app scheme serves the packaged renderer files to the desktop window.
 */

const path = require('path');
const { SCHEME } = require('./media');

const APP_SCHEME = 'cbapp';
const APP_PAGE = 'cbapp://app/index.html';
const UI_PARTITION = 'persist:app-ui';
// The window uses no network. This address has no listener.
const CLOSED_PROXY = Object.freeze({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:9', proxyBypassRules: '<-loopback>' });

/** Must run once, before Electron is ready. Registers the media scheme and the app scheme. */
function registerSchemes(protocol) {
  // Electron accepts this call only once, so both schemes are in it.
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, stream: true } },
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true } },
  ]);
}

const FILE_PATH = /^\/([a-z0-9-]+)\.(html|js|css)$/;
const CONTENT_TYPES = Object.freeze({
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
});

/** The parsed URL if it is on the app scheme and host, else null. */
function appUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === APP_SCHEME + ':' && u.host === 'app' ? u : null;
  } catch (err) {
    return null;
  }
}

/** Returns handle(request): Promise<Response> for the renderer files in `dir`. */
function createAppHandler({ dir, fs = require('fs') }) {
  return async function handle(request) {
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    const u = appUrl(request.url);
    const match = u && FILE_PATH.exec(u.pathname);
    if (!match) return new Response(null, { status: 404 });
    const [, name, ext] = match;
    let body;
    try {
      body = await fs.promises.readFile(path.join(dir, name + '.' + ext));
    } catch (err) {
      return new Response(null, { status: 404 });
    }
    return new Response(body, {
      status: 200,
      headers: { 'content-type': CONTENT_TYPES[ext], 'x-content-type-options': 'nosniff' },
    });
  };
}

/** True only for APP_PAGE, with any fragment. */
function isAppPage(url) {
  const u = appUrl(url);
  return u !== null && u.username === '' && u.password === ''
    && u.pathname === '/index.html' && u.search === '';
}

module.exports = { APP_SCHEME, APP_PAGE, UI_PARTITION, CLOSED_PROXY, registerSchemes, createAppHandler, isAppPage };
