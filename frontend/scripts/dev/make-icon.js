'use strict';

/**
 * Builds the app icon from the tray mark: the 32 px mark scaled up with no
 * smoothing onto a transparent 1024 px canvas, with 96 px of padding.
 * Run `node scripts/dev/make-icon.js` after a change to assets/tray.png.
 */

const fs = require('fs');
const path = require('path');
const { decodePng, encodePng } = require('./png');

const SIZE = 1024;
const MARK = 832;
const OFFSET = (SIZE - MARK) / 2;

/** Scales a decoded 32 px tray mark to the icon image. */
function buildIcon(tray) {
  if (!tray || tray.width !== 32 || tray.height !== 32) {
    throw new Error('the tray mark must be 32x32');
  }
  const block = MARK / tray.width;
  const data = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < tray.height; y += 1) {
    for (let x = 0; x < tray.width; x += 1) {
      const from = (y * tray.width + x) * 4;
      if (tray.data[from + 3] === 0) continue;
      for (let dy = 0; dy < block; dy += 1) {
        for (let dx = 0; dx < block; dx += 1) {
          const to = ((OFFSET + y * block + dy) * SIZE + OFFSET + x * block + dx) * 4;
          data[to] = tray.data[from];
          data[to + 1] = tray.data[from + 1];
          data[to + 2] = tray.data[from + 2];
          data[to + 3] = tray.data[from + 3];
        }
      }
    }
  }
  return { width: SIZE, height: SIZE, data };
}

if (require.main === module) {
  const root = path.join(__dirname, '..', '..');
  const tray = decodePng(fs.readFileSync(path.join(root, 'assets', 'tray.png')));
  fs.writeFileSync(path.join(root, 'assets', 'icon.png'), encodePng(buildIcon(tray)));
}

module.exports = { buildIcon, SIZE, OFFSET, MARK };
