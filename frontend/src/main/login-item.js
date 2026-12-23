'use strict';

/**
 * "Start with the computer". The operating system is the only record: a login
 * item on Windows, a LaunchAgent file on macOS. Electron cannot pass the app
 * folder of an unpackaged app to a macOS login item, so macOS uses the file.
 */

const path = require('path');

const WIN_NAME = 'Cloud Backup';

// The app path argument is only for an unpackaged app; a packaged one is the executable.
function launchArgs(app) {
  return app.isPackaged ? ['--hidden'] : [`"${app.getAppPath()}"`, '--hidden'];
}

function programArguments(app, execPath) {
  return app.isPackaged ? [execPath, '--hidden'] : [execPath, app.getAppPath(), '--hidden'];
}
const MAC_LABEL = 'com.cloud-backup.desktop';

const XML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function escapeXml(value) {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) throw new Error('control character in a path');
  return value.replace(/[&<>"']/g, (c) => XML_ESCAPES[c]);
}

const xmlString = (value) => `<string>${escapeXml(value)}</string>`;

const XML_UNESCAPES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(value) {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_match, name) => XML_UNESCAPES[name]);
}

/** The ProgramArguments of a plist, or null if the file has no such array. */
function plistArgs(text) {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  if (!array) return null;
  const args = [];
  const string = /<string>([\s\S]*?)<\/string>/g;
  let match = string.exec(array[1]);
  while (match) {
    args.push(unescapeXml(match[1]));
    match = string.exec(array[1]);
  }
  return args;
}

// No KeepAlive, so that Quit stays quit.
function plist(programArguments) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${xmlString(MAC_LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${programArguments.map(xmlString).join('\n    ')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

function windowsItem(app, execPath) {
  // The registry value is a command line, so each path has quotes.
  const target = () => ({ path: `"${execPath}"`, args: launchArgs(app) });
  return {
    supported: true,
    isEnabled() {
      try {
        // openAtLogin does not follow a custom name, so the list is read. The OS
        // query holds the exact path and args; the entry is matched by name,
        // scope and enabled state.
        return app.getLoginItemSettings(target()).launchItems
          .some((i) => i.name === WIN_NAME && i.scope === 'user' && i.enabled);
      } catch {
        return false;
      }
    },
    set(open) {
      app.setLoginItemSettings({ openAtLogin: open, name: WIN_NAME, ...target() });
    },
  };
}

function macItem(app, execPath, fs) {
  const filePath = () => path.join(app.getPath('home'), 'Library', 'LaunchAgents', MAC_LABEL + '.plist');
  return {
    supported: true,
    // A file for another program or app folder is off. It is not repaired here,
    // so that a second copy of the app cannot take it over.
    isEnabled() {
      try {
        const actual = plistArgs(fs.readFileSync(filePath(), 'utf8'));
        const expected = programArguments(app, execPath);
        // The whole list, in order and with the same length: an unpackaged entry
        // [EXEC, APP, --hidden] does not match the packaged [EXEC, --hidden].
        return actual !== null && actual.length === expected.length
          && actual.every((arg, i) => arg === expected[i]);
      } catch {
        return false;
      }
    },
    // macOS reads the file at the next sign-in, so launchctl is not run.
    set(open) {
      const file = filePath();
      if (!open) {
        fs.rmSync(file, { force: true });
        return;
      }
      const content = plist(programArguments(app, execPath));
      const temp = file + '.tmp';
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        fs.writeFileSync(temp, content, { mode: 0o644 });
        fs.renameSync(temp, file);
      } catch (err) {
        fs.rmSync(temp, { force: true });
        throw err;
      }
    },
  };
}

/** @returns {{supported:boolean, isEnabled:()=>boolean, set:(open:boolean)=>void}} */
function createLoginItem({ app, platform = process.platform, execPath = process.execPath, fs = require('fs') }) {
  if (platform === 'win32') return windowsItem(app, execPath);
  if (platform === 'darwin') return macItem(app, execPath, fs);
  return { supported: false, isEnabled: () => false, set() {} };
}

module.exports = { createLoginItem, launchArgs, programArguments, WIN_NAME, MAC_LABEL };
