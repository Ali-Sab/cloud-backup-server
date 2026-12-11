/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const FILE = path.join(__dirname, '..', 'assets', 'tray.png');
const COLOUR = [0x2A, 0x85, 0xFF];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decodes an 8-bit RGBA PNG into { width, height, colourType, data }. */
function decode(buf) {
  expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  let pos = 8;
  let header = null;
  const parts = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      header = {
        width: body.readUInt32BE(0), height: body.readUInt32BE(4),
        depth: body[8], colourType: body[9], interlace: body[12],
      };
    } else if (type === 'IDAT') {
      parts.push(body);
    }
    pos += 12 + len;
  }
  const { width, height } = header;
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const stride = width * 4;
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const cur = raw[y * (stride + 1) + 1 + x];
      const left = x >= 4 ? data[y * stride + x - 4] : 0;
      const up = y > 0 ? data[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? data[(y - 1) * stride + x - 4] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) add = paeth(left, up, upLeft);
      data[y * stride + x] = (cur + add) & 0xFF;
    }
  }
  return { ...header, data };
}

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
  const png = decode(fs.readFileSync(FILE));
  const pixels = [];
  for (let i = 0; i < png.data.length; i += 4) {
    pixels.push([png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]]);
  }

  test('is 32x32, 8-bit RGBA', () => {
    expect([png.width, png.height, png.depth, png.colourType]).toEqual([32, 32, 8, 6]);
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
