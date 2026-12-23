'use strict';

/**
 * A small PNG reader and writer for the icon scripts. It handles only the
 * format the app's assets use: 8-bit RGBA, non-interlaced.
 */

const zlib = require('zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BAD = 'not an 8-bit RGBA PNG';

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decodes an 8-bit RGBA non-interlaced PNG into { width, height, data }. */
function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error(BAD);
  }
  let pos = 8;
  let header = null;
  let sawEnd = false;
  const parts = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    // The length, the type, the body and the CRC must all be there.
    if (pos + 12 + len > buf.length) throw new Error('truncated PNG chunk');
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    const stored = buf.readUInt32BE(pos + 8 + len);
    if (crc32(Buffer.concat([Buffer.from(type, 'latin1'), body])) !== stored) {
      throw new Error(`bad CRC in PNG chunk ${type}`);
    }
    if (type === 'IHDR') {
      if (len !== 13) throw new Error(BAD);
      header = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        depth: body[8],
        colourType: body[9],
        compression: body[10],
        filter: body[11],
        interlace: body[12],
      };
    } else if (type === 'IDAT') {
      parts.push(body);
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
    pos += 12 + len;
  }
  if (!sawEnd) throw new Error('truncated PNG: no IEND');
  if (!header) throw new Error(BAD);
  const { width, height, depth, colourType, compression, filter, interlace } = header;
  if (depth !== 8 || colourType !== 6 || compression !== 0 || filter !== 0 || interlace !== 0
    || width === 0 || height === 0 || parts.length === 0) {
    throw new Error(BAD);
  }

  const raw = zlib.inflateSync(Buffer.concat(parts));
  const stride = width * 4;
  if (raw.length !== height * (stride + 1)) throw new Error(BAD);
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowFilter = raw[y * (stride + 1)];
    if (rowFilter > 4) throw new Error(BAD);
    for (let x = 0; x < stride; x += 1) {
      const cur = raw[y * (stride + 1) + 1 + x];
      const left = x >= 4 ? data[y * stride + x - 4] : 0;
      const up = y > 0 ? data[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? data[(y - 1) * stride + x - 4] : 0;
      let add = 0;
      if (rowFilter === 1) add = left;
      else if (rowFilter === 2) add = up;
      else if (rowFilter === 3) add = (left + up) >> 1;
      else if (rowFilter === 4) add = paeth(left, up, upLeft);
      data[y * stride + x] = (cur + add) & 0xFF;
    }
  }
  return { width, height, data };
}

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function chunk(type, body) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const name = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, body])));
  return Buffer.concat([length, name, body, crc]);
}

/** Encodes { width, height, data } as an 8-bit RGBA PNG with filter 0 rows. */
function encodePng(image) {
  const { width, height, data } = image;
  const stride = width * 4;
  if (data.length !== stride * height) throw new Error('the pixel data does not match the size');
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    // Filter 0: the row is stored as it is.
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { decodePng, encodePng };
