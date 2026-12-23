/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { decodePng } = require('../scripts/dev/png');

const FILE = path.join(__dirname, '..', 'assets', 'tray.png');
const COLOUR = [0x2A, 0x85, 0xFF];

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

describe('assets/tray.png', () => {
  const png = decodePng(fs.readFileSync(FILE));
  const pixels = [];
  for (let i = 0; i < png.data.length; i += 4) {
    pixels.push([png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]]);
  }

  // The codec refuses any other depth or colour type.
  test('is 32x32', () => {
    expect([png.width, png.height]).toEqual([32, 32]);
  });

  test('every visible pixel is the tray blue #2A85FF', () => {
    const visible = pixels.filter((p) => p[3] > 0);
    expect(visible.length).toBeGreaterThan(0);
    const wrong = visible.filter((p) => p[0] !== COLOUR[0] || p[1] !== COLOUR[1] || p[2] !== COLOUR[2]);
    expect(wrong.length).toBe(0);
  });

  // The shipped alpha is hard-edged (0 or 255), and the plan keeps it unchanged.
  test('keeps the shape: a transparent background and a solid mark', () => {
    const clear = pixels.filter((p) => p[3] === 0).length;
    const opaque = pixels.filter((p) => p[3] === 255).length;
    expect(clear).toBe(678);
    expect(opaque).toBe(346);
  });

  test.each([['#202020', [0x20, 0x20, 0x20]], ['#F3F3F3', [0xF3, 0xF3, 0xF3]]])(
    'reads against the tray background %s with contrast of at least 3',
    (_name, background) => {
      expect(contrast(COLOUR, background)).toBeGreaterThanOrEqual(3);
    },
  );
});
