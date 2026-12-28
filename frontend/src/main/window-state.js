'use strict';

const { isPlainObject, writeFileAtomic } = require('./file-util');

// Exported for the tests only.
const DEFAULT_SIZE = Object.freeze({ width: 1024, height: 768 });
const MIN_SIZE = Object.freeze({ width: 320, height: 400 });
const BACKGROUNDS = Object.freeze(['#0a0e19', '#f7f5f0', '#f5faf5']);
// Used before a colour is saved. They mirror --color-bg of the default themes in renderer/styles.css.
const DEFAULT_BACKGROUNDS = Object.freeze({ dark: BACKGROUNDS[0], light: BACKGROUNDS[1] });
const MAX_SIDE = 100000;

/** The stored values that are valid; all others are dropped. */
function load(filePath, fs) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    raw = {};
  }
  if (!isPlainObject(raw)) raw = {};
  const out = {
    bounds: null,
    maximized: raw.maximized === true,
    trayNoticeShown: raw.trayNoticeShown === true,
    background: BACKGROUNDS.includes(raw.background) ? raw.background : null,
  };
  const { x, y, width, height } = raw;
  if ([x, y, width, height].every(Number.isInteger)
    && width >= MIN_SIZE.width && width <= MAX_SIDE
    && height >= MIN_SIZE.height && height <= MAX_SIDE) {
    out.bounds = { x, y, width, height };
  }
  return out;
}

const cut = (s, area) => ({ width: Math.min(s.width, area.width), height: Math.min(s.height, area.height) });

/**
 * The saved window bounds, background colour and tray notice flag.
 * @returns {{options, isMaximized, save(win), background():string|null, setBackground(c),
 *   noticeShown():boolean, markNoticeShown()}}
 */
function createWindowState({ filePath, getScreen = () => null, fs = require('fs'), log = () => {} }) {
  const state = load(filePath, fs);

  function write() {
    const data = {
      ...state.bounds, maximized: state.maximized, trayNoticeShown: state.trayNoticeShown,
      background: state.background,
    };
    try {
      writeFileAtomic(filePath, JSON.stringify(data), { fs });
    } catch (err) {
      console.error('[window-state] could not save');
      log();
    }
  }

  function options() {
    const s = state.bounds;
    if (!s) return { ...DEFAULT_SIZE };
    const screen = getScreen();
    if (!screen) return { width: s.width, height: s.height };
    // Enough of the title bar must be on a screen to drag the window.
    const display = screen.getAllDisplays().find(({ workArea: a }) => (
      Math.min(s.x + s.width, a.x + a.width) - Math.max(s.x, a.x) >= 100
      && s.y >= a.y - 10 && s.y <= a.y + a.height - 50));
    if (display) return { x: s.x, y: s.y, ...cut(s, display.workArea) };
    return cut(s, screen.getPrimaryDisplay().workArea);
  }

  return {
    options,
    isMaximized: () => state.maximized,
    save(win) {
      const { x, y, width, height } = win.getNormalBounds();
      state.bounds = { x, y, width, height };
      state.maximized = win.isMaximized() === true;
      write();
    },
    background: () => state.background,
    setBackground(c) {
      if (!BACKGROUNDS.includes(c) || c === state.background) return;
      state.background = c;
      write();
    },
    noticeShown: () => state.trayNoticeShown,
    markNoticeShown() {
      state.trayNoticeShown = true;
      write();
    },
  };
}

module.exports = {
  createWindowState, DEFAULT_SIZE, MIN_SIZE, BACKGROUNDS, DEFAULT_BACKGROUNDS,
};
