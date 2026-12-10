'use strict';

// The Electron setup that both harnesses (run.js, web-run.js) need before ready.

const path = require('path');

/** Sets the debug port and keeps all app data under the harness root. */
function bootstrap(app, defaultRoot) {
  const root = path.resolve(process.env.HARNESS_ROOT || defaultRoot);
  const userData = path.join(root, 'userdata');
  const debugPort = process.env.HARNESS_DEBUG_PORT === undefined
    ? 9222
    : Number(process.env.HARNESS_DEBUG_PORT);
  app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
  app.commandLine.appendSwitch('disable-gpu');
  app.setPath('userData', userData);
  return { root, userData, debugPort };
}

module.exports = { bootstrap };
