/** @jest-environment node */

'use strict';

const { buildMenuTemplate } = require('../src/main/app-menu');

function build(platform, isDev = false) {
  const actions = {
    settings: jest.fn(), about: jest.fn(), checkUpdates: jest.fn(), openLink: jest.fn(), quit: jest.fn(),
  };
  const template = buildMenuTemplate({ platform, isDev, appName: 'Cloud Backup', actions });
  return { actions, template };
}

/** Every item of the menu and its submenus. */
const flat = (items) => items.flatMap((item) => [item, ...flat(item.submenu || [])]);
const find = (template, label) => flat(template).filter((item) => item.label === label);
const roles = (template) => flat(template).map((item) => item.role).filter(Boolean);
/** A submenu as short words: the label, the role or '-' for a separator. */
const shape = (menu) => menu.submenu.map((i) => (i.type === 'separator' ? '-' : i.label || i.role));
const top = (template) => template.map((menu) => menu.label || menu.role);

/** Electron calls a click with the item, the window and the event. */
function press(template, label) {
  const found = find(template, label);
  expect([label, found.length]).toEqual([label, 1]);
  found[0].click({}, {}, {});
}

describe.each(['darwin', 'win32', 'linux'])('the menu on %s', (platform) => {
  test('has Settings with its key, the edit menu, About and Check for Updates', () => {
    const { template } = build(platform);
    const [settings] = find(template, 'Settings…');
    expect(settings.accelerator).toBe('CmdOrCtrl+,');
    expect(find(template, 'Settings…')).toHaveLength(1);
    expect(find(template, 'About Cloud Backup')).toHaveLength(1);
    expect(find(template, 'Check for Updates…')).toHaveLength(1);
    expect(roles(template)).toContain('editMenu');
    expect(roles(template)).toContain('close');
    // The role would quit without the warning about a running transfer.
    expect(roles(template)).not.toContain('quit');
  });

  test('each click calls its action, with no Electron argument', () => {
    const { actions, template } = build(platform);
    press(template, 'Settings…');
    expect(actions.settings.mock.calls).toEqual([[]]);
    press(template, 'About Cloud Backup');
    expect(actions.about.mock.calls).toEqual([[]]);
    press(template, 'Check for Updates…');
    expect(actions.checkUpdates.mock.calls).toEqual([[]]);
    press(template, 'Source Code');
    press(template, 'Report a Problem');
    press(template, 'Licence');
    expect(actions.openLink.mock.calls).toEqual([['source'], ['issues'], ['licence']]);
  });

  test('the quit item calls quit, with no Electron argument', () => {
    const { actions, template } = build(platform);
    press(template, { darwin: 'Quit Cloud Backup', win32: 'Exit', linux: 'Quit' }[platform]);
    expect(actions.quit.mock.calls).toEqual([[]]);
  });

  test('the developer items are there only in a development build', () => {
    const dev = roles(build(platform, true).template);
    expect(dev).toEqual(expect.arrayContaining(['reload', 'toggleDevTools']));
    const packaged = roles(build(platform, false).template);
    for (const role of ['reload', 'forceReload', 'toggleDevTools', 'viewMenu', 'fileMenu']) {
      expect(packaged).not.toContain(role);
    }
  });

  test('the View menu zooms, also with the = key', () => {
    const view = build(platform).template.find((m) => m.label === 'View');
    expect(view.submenu.map((i) => i.role || i.type))
      .toEqual(['resetZoom', 'zoomIn', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
    expect(view.submenu[2]).toMatchObject({ accelerator: 'CmdOrCtrl+=', visible: false });
  });
});

test('on darwin the app menu comes first and Help holds the links', () => {
  const { template } = build('darwin');
  expect(top(template)).toEqual(['Cloud Backup', 'File', 'editMenu', 'View', 'windowMenu', 'help']);
  expect(shape(template[0])).toEqual([
    'About Cloud Backup', 'Check for Updates…', '-', 'Settings…', '-', 'services', '-',
    'hide', 'hideOthers', 'unhide', '-', 'Quit Cloud Backup',
  ]);
  expect(template[0].submenu[template[0].submenu.length - 1].accelerator).toBe('Cmd+Q');
  expect(shape(template[1])).toEqual(['close']);
  expect(shape(template[5])).toEqual(['Source Code', 'Report a Problem', 'Licence']);
});

test.each([['win32', 'Exit'], ['linux', 'Quit']])('on %s, File ends with %s', (platform, label) => {
  const { template } = build(platform);
  expect(top(template)).toEqual(['&File', 'editMenu', 'View', '&Help']);
  expect(shape(template[0])).toEqual(['Settings…', '-', 'close', label]);
  expect(template[0].submenu[3].role).toBeUndefined();
  expect(template[0].submenu[3].accelerator).toBe(platform === 'linux' ? 'Ctrl+Q' : undefined);
  expect(shape(template[3])).toEqual([
    'Check for Updates…', '-', 'Source Code', 'Report a Problem', 'Licence', '-', 'About Cloud Backup',
  ]);
});
