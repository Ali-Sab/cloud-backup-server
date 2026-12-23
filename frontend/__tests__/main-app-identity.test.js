/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const manifest = require('../package.json');
const {
  APP_ID, PRODUCT_NAME, USER_DATA_NAME, pinUserDataPath,
} = require('../src/main/app-identity');

const ICON = path.join(__dirname, '..', 'assets', 'icon.png');
const TRAY = path.join(__dirname, '..', 'assets', 'tray.png');
const BLUE = [0x2A, 0x85, 0xFF, 0xFF];
const CLEAR = [0, 0, 0, 0];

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
  test('is the 32 px tray mark scaled to 1024 px at 26 px a block', () => {
    // These modules are created with the icon; until then the reason is a missing module.
    const { decodePng } = require('../scripts/dev/png');
    const { SIZE, OFFSET, MARK } = require('../scripts/dev/make-icon');

    // The planned layout: a 1024 canvas, an 832 mark and 96 px of padding.
    expect([SIZE, MARK, OFFSET]).toEqual([1024, 832, 96]);

    const icon = decodePng(fs.readFileSync(ICON));
    expect([icon.width, icon.height]).toEqual([1024, 1024]);

    const tray = decodePng(fs.readFileSync(TRAY));
    expect([tray.width, tray.height]).toEqual([32, 32]);

    const at = (png, x, y) => {
      const i = (y * png.width + x) * 4;
      return [png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]];
    };

    // The two-way branch below is only valid because the tray alpha is hard-edged.
    const alphas = new Set();
    let visible = 0;
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const alpha = at(tray, x, y)[3];
        alphas.add(alpha);
        if (alpha === 255) visible += 1;
      }
    }
    expect([...alphas].sort((a, b) => a - b)).toEqual([0, 255]);
    expect(visible).toBe(346);

    const BLOCK = 26;
    const wrong = [];
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const want = at(tray, x, y)[3] === 255 ? BLUE : CLEAR;
        for (let dy = 0; dy < BLOCK; dy += 1) {
          for (let dx = 0; dx < BLOCK && wrong.length < 5; dx += 1) {
            const got = at(icon, OFFSET + x * BLOCK + dx, OFFSET + y * BLOCK + dy);
            if (got.some((v, i) => v !== want[i])) wrong.push({ x, y, dx, dy, got, want });
          }
        }
      }
    }
    expect(wrong).toEqual([]);

    const outside = [];
    for (let y = 0; y < icon.height; y += 1) {
      for (let x = 0; x < icon.width && outside.length < 5; x += 1) {
        const inMark = x >= OFFSET && x < OFFSET + MARK && y >= OFFSET && y < OFFSET + MARK;
        if (!inMark && at(icon, x, y)[3] !== 0) outside.push({ x, y });
      }
    }
    expect(outside).toEqual([]);
  });
});
