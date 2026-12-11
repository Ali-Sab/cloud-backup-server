'use strict';

/**
 * "Start with the computer". The operating system is the only record: a login
 * item on Windows, a LaunchAgent file on macOS. Electron cannot pass the app
 * folder of an unpackaged app to a macOS login item, so macOS uses the file.
 */

const path = require('path');

const WIN_NAME = 'Cloud Backup';
const MAC_LABEL = 'com.cloud-backup.desktop';

const XML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function escapeXml(value) {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) throw new Error('control character in a path');
  return value.replace(/[&<>"']/g, (c) => XML_ESCAPES[c]);
}

const xmlString = (value) => `<string>${escapeXml(value)}</string>`;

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
  const target = () => ({ path: `"${execPath}"`, args: [`"${app.getAppPath()}"`, '--hidden'] });
  return {
    supported: true,
    isEnabled() {
      try {
        // openAtLogin does not follow a custom name, so the list is read.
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
        const text = fs.readFileSync(filePath(), 'utf8');
        return text.includes(xmlString(execPath)) && text.includes(xmlString(app.getAppPath()));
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
      const content = plist([execPath, app.getAppPath(), '--hidden']);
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

module.exports = { createLoginItem, WIN_NAME, MAC_LABEL };
