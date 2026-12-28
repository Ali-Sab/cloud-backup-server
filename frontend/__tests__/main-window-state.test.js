/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  createWindowState, DEFAULT_SIZE, MIN_SIZE, BACKGROUNDS,
} = require('../src/main/window-state');
const { makeTmp, cleanupTmp, fsError } = require('./helpers/tmp');

afterEach(() => {
  jest.restoreAllMocks();
  cleanupTmp();
});

const DEFAULTS = { width: 1024, height: 768 };
const AREA = { x: 0, y: 0, width: 1920, height: 1040 };

/** Electron's screen: the first work area is the primary one. */
const screenOf = (...areas) => ({
  getAllDisplays: () => areas.map((workArea) => ({ workArea })),
  getPrimaryDisplay: () => ({ workArea: areas[0] }),
});

/** A state over a file with `content` (an object, raw text, or nothing). */
function make(content, { screen = screenOf(AREA), fsImpl } = {}) {
  const filePath = path.join(makeTmp(), 'window-state.json');
  if (content !== undefined) {
    fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const deps = { filePath, getScreen: () => screen };
  if (fsImpl) deps.fs = fsImpl;
  const reload = () => createWindowState({ filePath, getScreen: () => screen });
  return { filePath, state: createWindowState(deps), reload };
}

const saved = (extra) => ({ x: 100, y: 50, width: 800, height: 600, ...extra });
const fakeWindow = (bounds, maximized = false) => ({
  getNormalBounds: () => ({ ...bounds }),
  getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1040 }),
  isMaximized: () => maximized,
});

test('the constants', () => {
  expect(DEFAULT_SIZE).toEqual(DEFAULTS);
  expect(MIN_SIZE).toEqual({ width: 320, height: 400 });
  expect(BACKGROUNDS).toEqual(['#0a0e19', '#f7f5f0', '#f5faf5']);
});

describe('loading', () => {
  test.each([
    ['missing', undefined],
    ['corrupt', '{"x":1,'],
    ['an array', '[1,2]'],
    ['null', 'null'],
    ['a number', '5'],
  ])('a file that is %s gives the defaults', (_label, content) => {
    const { state } = make(content);
    expect(state.options()).toStrictEqual(DEFAULTS);
    expect(state.isMaximized()).toBe(false);
    expect(state.noticeShown()).toBe(false);
    expect(state.background()).toBeNull();
  });

  test.each([
    ['a fractional x', { x: 1.5 }],
    ['a fractional y', { y: 1.5 }],
    ['a fractional width', { width: 800.5 }],
    ['a text height', { height: '600' }],
    ['no x', { x: undefined }],
    ['width 319', { width: 319 }],
    ['height 399', { height: 399 }],
    ['width 100001', { width: 100001 }],
    ['height 100001', { height: 100001 }],
  ])('bounds with %s give the default size', (_label, extra) => {
    expect(make(saved(extra)).state.options()).toStrictEqual(DEFAULTS);
  });

  test('width 320 and height 400 are accepted', () => {
    expect(make(saved({ width: 320, height: 400 })).state.options())
      .toStrictEqual({ x: 100, y: 50, width: 320, height: 400 });
  });

  test('flags need true itself, and the colour must be in the list', () => {
    const bad = make({ maximized: 1, trayNoticeShown: 'yes', background: '#000000' }).state;
    expect([bad.isMaximized(), bad.noticeShown(), bad.background()]).toEqual([false, false, null]);
    const good = make({ maximized: true, trayNoticeShown: true, background: '#f5faf5' }).state;
    expect([good.isMaximized(), good.noticeShown(), good.background()]).toEqual([true, true, '#f5faf5']);
  });

  test('the file is read once', () => {
    const { state, filePath } = make(saved());
    fs.writeFileSync(filePath, JSON.stringify(saved({ width: 500 })));
    expect(state.options().width).toBe(800);
  });
});

describe('options and the screens', () => {
  const at = (extra, screen) => make(saved(extra), { screen }).state.options();
  const whole = (extra) => ({ ...saved(extra) });
  const sizeOnly = { width: 800, height: 600 };

  test('bounds on a screen keep x and y', () => {
    expect(at({})).toStrictEqual(whole());
  });

  test('bounds on a second screen keep x and y', () => {
    const screen = screenOf(AREA, { x: -1280, y: 0, width: 1280, height: 1000 });
    expect(at({ x: -1200 }, screen)).toStrictEqual(whole({ x: -1200 }));
  });

  test('a removed monitor keeps the size only', () => {
    expect(at({ x: 2500 })).toStrictEqual(sizeOnly);
  });

  test.each([
    ['100 px inside at the right', { x: 1820 }, true],
    ['99 px inside at the right', { x: 1821 }, false],
    ['100 px inside at the left', { x: -700 }, true],
    ['99 px inside at the left', { x: -701 }, false],
    ['10 px above the top', { y: -10 }, true],
    ['11 px above the top', { y: -11 }, false],
    ['a title bar 50 px above the bottom', { y: 990 }, true],
    ['a title bar 49 px above the bottom', { y: 991 }, false],
  ])('%s', (_label, extra, onScreen) => {
    expect(at(extra)).toStrictEqual(onScreen ? whole(extra) : sizeOnly);
  });

  test('a window larger than its screen is cut to the work area', () => {
    expect(at({ x: 0, y: 0, width: 3000, height: 2000 }))
      .toStrictEqual({ x: 0, y: 0, width: 1920, height: 1040 });
  });

  test('off screen, the size is cut to the primary work area', () => {
    expect(at({ x: 9000, width: 3000, height: 2000 })).toStrictEqual({ width: 1920, height: 1040 });
  });

  test('with no screen the size alone is used', () => {
    expect(at({}, null)).toStrictEqual(sizeOnly);
    const bare = createWindowState({ filePath: make(saved()).filePath });
    expect(bare.options()).toStrictEqual(sizeOnly);
  });
});

describe('saving', () => {
  test('save keeps the normal bounds and the maximized flag, now and after a restart', () => {
    const t = make();
    t.state.save(fakeWindow({ x: 10, y: 20, width: 640, height: 480 }, true));
    for (const state of [t.state, t.reload()]) {
      expect(state.options()).toStrictEqual({ x: 10, y: 20, width: 640, height: 480 });
      expect(state.isMaximized()).toBe(true);
    }
    t.state.save(fakeWindow({ x: 10, y: 20, width: 640, height: 480 }, false));
    expect(t.reload().isMaximized()).toBe(false);
  });

  test('a listed colour is saved; another one is ignored', () => {
    const t = make();
    t.state.setBackground('#f7f5f0');
    expect(t.reload().background()).toBe('#f7f5f0');
    for (const bad of ['#000000', 'red', 5, null, undefined]) t.state.setBackground(bad);
    expect(t.state.background()).toBe('#f7f5f0');
    expect(t.reload().background()).toBe('#f7f5f0');
  });

  test('the same colour again writes nothing', () => {
    const t = make({ background: '#f7f5f0' });
    const before = fs.readFileSync(t.filePath, 'utf8');
    t.state.setBackground('#f7f5f0');
    expect(fs.readFileSync(t.filePath, 'utf8')).toBe(before);
  });

  test('the notice flag is saved', () => {
    const t = make();
    t.state.markNoticeShown();
    expect(t.state.noticeShown()).toBe(true);
    expect(t.reload().noticeShown()).toBe(true);
  });

  test('one save keeps what the others wrote', () => {
    const t = make();
    t.state.setBackground('#f5faf5');
    t.state.markNoticeShown();
    t.state.save(fakeWindow({ x: 1, y: 2, width: 700, height: 500 }));
    const next = t.reload();
    expect([next.background(), next.noticeShown(), next.options().width]).toEqual(['#f5faf5', true, 700]);
  });

  test('a write failure is reported with a fixed line and does not throw', () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const writeFileSync = jest.fn(() => { throw fsError('ENOSPC'); });
    const t = make(undefined, { fsImpl: { ...fs, writeFileSync } });
    expect(() => t.state.save(fakeWindow({ x: 1, y: 2, width: 700, height: 500 }))).not.toThrow();
    expect(() => t.state.markNoticeShown()).not.toThrow();
    expect(() => t.state.setBackground('#f7f5f0')).not.toThrow();
    expect(writeFileSync).toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[window-state] could not save');
    expect(JSON.stringify(log.mock.calls)).not.toContain(t.filePath);
    expect(fs.existsSync(t.filePath)).toBe(false);
  });
});
