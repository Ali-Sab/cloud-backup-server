/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const manifest = require('../package.json');
const {
  APP_ID, PRODUCT_NAME, USER_DATA_NAME, pinUserDataPath,
} = require('../src/main/app-identity');

const ICON = path.join(__dirname, '..', 'assets', 'icon.png');

function fakeApp(appData) {
  return {
    getPath: jest.fn((name) => {
      if (name !== 'appData') throw new Error('unexpected path ' + name);
      return appData;
    }),
    setPath: jest.fn(),
  };
}

describe('app identity', () => {
  test.each([
    ['APP_ID', APP_ID, manifest.build.appId],
    ['PRODUCT_NAME', PRODUCT_NAME, manifest.productName],
  ])('%s is the value electron-builder reads from package.json', (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });

  // A stable folder name: it must not follow the product name, so it is pinned.
  test('USER_DATA_NAME is the stable folder name cloud-backup-client', () => {
    expect(USER_DATA_NAME).toBe('cloud-backup-client');
  });

  test('the pinned folder is <appData>/cloud-backup-client and userData is set to it', () => {
    const app = fakeApp('/home/jo/.config');
    expect(pinUserDataPath(app)).toBe('/home/jo/.config/cloud-backup-client');
    // setPath gets the folder that was returned, and appData is the only path read.
    expect(app.setPath.mock.calls).toStrictEqual([
      ['userData', '/home/jo/.config/cloud-backup-client'],
    ]);
    expect(app.getPath.mock.calls).toStrictEqual([['appData']]);
  });

  test.each([
    ['/home/jo/.config', path.posix, '/home/jo/.config/cloud-backup-client'],
    ['C:\\Users\\Jo\\AppData\\Roaming', path.win32, 'C:\\Users\\Jo\\AppData\\Roaming\\cloud-backup-client'],
  ])('with appData %s the folder name is the same', (appData, pathModule, expected) => {
    const app = fakeApp(appData);
    const dir = pinUserDataPath(app, pathModule);
    expect(dir).toBe(expected);
    expect(dir.replace(/\\/g, '/').endsWith('/cloud-backup-client')).toBe(true);
    expect(app.setPath).toHaveBeenCalledWith('userData', expected);
  });
});

describe('assets/icon.png', () => {
  test('is the tray blue mark at 1024x1024, with smooth edges and clear corners', () => {
    const { decodePng } = require('../scripts/dev/png');
    const icon = decodePng(fs.readFileSync(ICON));
    expect([icon.width, icon.height]).toEqual([1024, 1024]);
    const alpha = (x, y) => icon.data[(y * 1024 + x) * 4 + 3];
    expect([alpha(0, 0), alpha(1023, 0), alpha(0, 1023), alpha(1023, 1023)]).toEqual([0, 0, 0, 0]);

    let wrong = 0;
    let solid = 0;
    let partial = 0;
    let left = 1024;
    let right = -1;
    for (let y = 0; y < 1024; y += 1) {
      for (let x = 0; x < 1024; x += 1) {
        const i = (y * 1024 + x) * 4;
        const a = icon.data[i + 3];
        if (a === 0) continue;
        if (icon.data[i] !== 0x2A || icon.data[i + 1] !== 0x85 || icon.data[i + 2] !== 0xFF) wrong += 1;
        if (a === 255) solid += 1; else partial += 1;
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }
    expect(wrong).toBe(0);
    expect(solid).toBeGreaterThan(0);
    expect(partial).toBeGreaterThan(0);
    // The mark is 832 px wide and centred; anti-aliasing can move an edge by a pixel.
    expect(Math.abs(left - 96)).toBeLessThanOrEqual(1);
    expect(Math.abs(right - 927)).toBeLessThanOrEqual(1);
  });
});
