/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { decodePng } = require('../scripts/dev/png');

const ASSETS = path.join(__dirname, '..', 'assets');
const BLUE = [0x2A, 0x85, 0xFF];
const BLACK = [0, 0, 0];

const luminance = ([r, g, b]) => {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

function load(name) {
  const png = decodePng(fs.readFileSync(path.join(ASSETS, name)));
  const at = (x, y) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
  const pixels = [];
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) pixels.push(at(x, y));
  }
  return { png, at, pixels };
}

describe.each([
  ['tray.png', 16, BLUE],
  ['tray@1.25x.png', 20, BLUE],
  ['tray@1.5x.png', 24, BLUE],
  ['tray@2x.png', 32, BLUE],
  ['trayTemplate.png', 16, BLACK],
  ['trayTemplate@2x.png', 32, BLACK],
])('assets/%s', (name, size, colour) => {
  test(`is ${size}x${size}`, () => {
    const { png } = load(name);
    expect([png.width, png.height]).toEqual([size, size]);
  });

  test(`every visible pixel is rgb(${colour.join(', ')})`, () => {
    const visible = load(name).pixels.filter((p) => p[3] > 0);
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.filter((p) => p.slice(0, 3).join() !== colour.join())).toEqual([]);
  });

  test('has clear corners, and both solid and anti-aliased pixels', () => {
    const { at, pixels } = load(name);
    const last = size - 1;
    expect([at(0, 0), at(last, 0), at(0, last), at(last, last)].map((p) => p[3])).toEqual([0, 0, 0, 0]);
    expect(pixels.some((p) => p[3] === 255)).toBe(true);
    expect(pixels.some((p) => p[3] > 0 && p[3] < 255)).toBe(true);
  });
});

test.each([['#202020', [0x20, 0x20, 0x20]], ['#F3F3F3', [0xF3, 0xF3, 0xF3]]])(
  'the tray blue reads against %s with contrast of at least 3',
  (_name, background) => {
    expect(contrast(BLUE, background)).toBeGreaterThanOrEqual(3);
  },
);
