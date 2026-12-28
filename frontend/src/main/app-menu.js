'use strict';

/** The application menu template. actions: { settings(), about(), checkUpdates(), openLink(id), quit() }. */
function buildMenuTemplate({ platform, isDev, appName, actions }) {
  const item = (label, click, extra = {}) => ({ label, click: () => click(), ...extra });
  const settings = item('Settings…', actions.settings, { accelerator: 'CmdOrCtrl+,' });
  const about = item(`About ${appName}`, actions.about);
  const updates = item('Check for Updates…', actions.checkUpdates);
  const links = [
    item('Source Code', () => actions.openLink('source')),
    item('Report a Problem', () => actions.openLink('issues')),
    item('Licence', () => actions.openLink('licence')),
  ];
  const sep = { type: 'separator' };
  // Not role 'quit': the app asks first while a transfer runs.
  const quit = item(platform === 'darwin' ? `Quit ${appName}` : platform === 'win32' ? 'Exit' : 'Quit',
    actions.quit,
    platform === 'darwin' ? { accelerator: 'Cmd+Q' } : platform === 'win32' ? {} : { accelerator: 'Ctrl+Q' });
  const view = { label: 'View', submenu: [
    { role: 'resetZoom' }, { role: 'zoomIn' },
    { role: 'zoomIn', accelerator: 'CmdOrCtrl+=', visible: false },
    { role: 'zoomOut' }, sep, { role: 'togglefullscreen' },
    ...(isDev ? [sep, { role: 'reload' }, { role: 'toggleDevTools' }] : []),
  ] };
  if (platform === 'darwin') return [
    { label: appName, submenu: [about, updates, sep, settings, sep, { role: 'services' }, sep,
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, sep, quit] },
    { label: 'File', submenu: [{ role: 'close' }] },
    { role: 'editMenu' }, view, { role: 'windowMenu' },
    { role: 'help', submenu: links },
  ];
  return [
    { label: '&File', submenu: [settings, sep, { role: 'close' }, quit] },
    { role: 'editMenu' }, view,
    { label: '&Help', submenu: [updates, sep, ...links, sep, about] },
  ];
}

module.exports = { buildMenuTemplate };
