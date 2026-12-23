/** @jest-environment node */

'use strict';

const zlib = require('zlib');
const { decodePng, encodePng } = require('../scripts/dev/png');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// A PNG writer for the test only. zlib.crc32 is the standard CRC, not the codec's own.
function chunk(type, body) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const name = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([name, body])));
  return Buffer.concat([length, name, body, crc]);
}

function png(width, height, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** The image rows filtered with types 0-4, one type per row, as a PNG writer may. */
function filteredRows(image) {
  const stride = image.width * 4;
  const out = Buffer.alloc(image.height * (stride + 1));
  for (let y = 0; y < image.height; y += 1) {
    const type = y;
    out[y * (stride + 1)] = type;
    for (let x = 0; x < stride; x += 1) {
      const cur = image.data[y * stride + x];
      const left = x >= 4 ? image.data[y * stride + x - 4] : 0;
      const up = y > 0 ? image.data[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? image.data[(y - 1) * stride + x - 4] : 0;
      let predictor = 0;
      if (type === 1) predictor = left;
      else if (type === 2) predictor = up;
      else if (type === 3) predictor = (left + up) >> 1;
      else if (type === 4) predictor = paeth(left, up, upLeft);
      out[y * (stride + 1) + 1 + x] = (cur - predictor) & 0xFF;
    }
  }
  return out;
}

const WIDTH = 3;
const HEIGHT = 5; // one row for each filter type
// Chosen so the Paeth row picks a, b and c at different columns.
const ROWS = [
  [10, 20, 30, 40, 11, 21, 31, 41, 12, 22, 32, 42],
  [5, 7, 9, 11, 13, 15, 17, 19, 23, 29, 31, 37],
  [1, 2, 3, 4, 200, 201, 202, 203, 100, 101, 102, 103],
  [100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210],
  [10, 20, 30, 40, 140, 110, 60, 70, 90, 100, 110, 120],
];
const PIXELS = ROWS.flat();
const image = { width: WIDTH, height: HEIGHT, data: Buffer.from(PIXELS) };

describe('png codec', () => {
  test('encodePng and decodePng round-trip an image', () => {
    const decoded = decodePng(encodePng(image));
    expect([decoded.width, decoded.height]).toEqual([WIDTH, HEIGHT]);
    expect([...decoded.data]).toEqual(PIXELS);
  });

  test('decodePng undoes each row filter 0-4', () => {
    const filtered = filteredRows(image);
    const stride = WIDTH * 4;
    // One row for each type, in order, and the stream is not the filter-0 one.
    expect([...Array(HEIGHT)].map((_, y) => filtered[y * (stride + 1)]))
      .toEqual([0, 1, 2, 3, 4]);
    const unfiltered = Buffer.alloc(HEIGHT * (stride + 1));
    for (let y = 0; y < HEIGHT; y += 1) image.data.copy(unfiltered, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    expect(filtered.equals(unfiltered)).toBe(false);

    const decoded = decodePng(png(WIDTH, HEIGHT, filtered));
    expect([decoded.width, decoded.height]).toEqual([WIDTH, HEIGHT]);
    expect([...decoded.data]).toEqual(PIXELS);
  });

  test('a stream with no IEND throws', () => {
    const encoded = encodePng(image);
    const truncated = encoded.subarray(0, encoded.length - 12);
    expect(() => decodePng(truncated)).toThrow('truncated PNG: no IEND');
  });

  test('a bad CRC throws', () => {
    const bad = Buffer.from(encodePng(image));
    const idat = 8 + 12 + 13; // the signature, then the IHDR chunk
    expect(bad.toString('latin1', idat + 4, idat + 8)).toBe('IDAT');
    bad[idat + 8] ^= 0xFF; // one body byte no longer matches its CRC
    expect(() => decodePng(bad)).toThrow(/bad CRC in PNG chunk IDAT/);
  });

  test.each([
    ['a 16-bit depth', (h) => { h[8] = 16; }],
    ['a non-RGBA colour type', (h) => { h[9] = 2; }],
    ['an interlaced image', (h) => { h[12] = 1; }],
  ])('%s is refused as not 8-bit RGBA', (_label, change) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    change(ihdr);
    const buf = Buffer.concat([
      SIGNATURE,
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(Buffer.alloc(5))),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(() => decodePng(buf)).toThrow('not an 8-bit RGBA PNG');
  });
});
