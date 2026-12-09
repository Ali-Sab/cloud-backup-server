/**
 * Unit tests for the one date/time vocabulary (date-format.js).
 * Plain Jest — no DOM, Electron or backend required.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { formatDateTime, relativeTime } = require('../src/renderer/date-format');

const OPTIONS = {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
};

describe('formatDateTime', () => {
  test('DF1: returns an em-dash for falsy and zero', () => {
    expect(formatDateTime(0)).toBe('—');
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime(undefined)).toBe('—');
  });

  test('DF2: is exactly the one options-based format', () => {
    expect(formatDateTime(1_700_000_000_000))
      .toBe(new Date(1_700_000_000_000).toLocaleString(undefined, OPTIONS));
  });
});

describe('relativeTime', () => {
  test('DF3: speaks the relative vocabulary', () => {
    expect(relativeTime(Date.now())).toBe('just now');
    expect(relativeTime(Date.now() - 5 * 60 * 1000)).toBe('5m ago');
    expect(relativeTime(Date.now() - 3 * 60 * 60 * 1000)).toBe('3h ago');
    expect(relativeTime(Date.now() - 2 * 24 * 60 * 60 * 1000)).toBe('2d ago');
    expect(relativeTime(Date.now() - 29 * 24 * 60 * 60 * 1000)).toBe('29d ago');
  });

  // Freeze Date.now so a millisecond between the call and the assertion cannot
  // move a value across a unit boundary.
  test('DF3b: each unit boundary rounds down exactly, and a future time is "just now"', () => {
    const now = 1_800_000_000_000;
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect(relativeTime(now - 59_999)).toBe('just now');
      expect(relativeTime(now - 60_000)).toBe('1m ago');
      expect(relativeTime(now - (59 * 60 + 59) * 1000)).toBe('59m ago');
      expect(relativeTime(now - 60 * 60 * 1000)).toBe('1h ago');
      expect(relativeTime(now - (23 * 60 * 60 + 59 * 60) * 1000)).toBe('23h ago');
      expect(relativeTime(now - 24 * 60 * 60 * 1000)).toBe('1d ago');
      // A future timestamp has a negative age; the helper reads it as "just now".
      expect(relativeTime(now + 60_000)).toBe('just now');
    } finally {
      spy.mockRestore();
    }
  });

  test('DF4: at 30 days the absolute form takes over', () => {
    const now = 1_800_000_000_000;
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const edge = now - (29 * 24 * 60 * 60 + 23 * 60 * 60 + 59 * 60) * 1000;
      expect(relativeTime(edge)).toBe('29d ago');
      const at = now - 30 * 24 * 60 * 60 * 1000;
      const at2 = now - 45 * 24 * 60 * 60 * 1000;
      expect(relativeTime(at)).toBe(formatDateTime(at));
      expect(relativeTime(at2)).toBe(formatDateTime(at2));
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the single-rule source sweep', () => {
  test('DF5: no renderer source but the owner and the retry clock formats a date itself', () => {
    const dir = path.join(__dirname, '../src/renderer');
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
    for (const name of ['account.js', 'date-format.js']) expect(files).toContain(name);

    const exempt = new Set(['date-format.js', 'folder-state-text.js']);
    for (const name of files) {
      if (exempt.has(name)) continue;
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      expect([name, /toLocale(Date|Time)?String/.test(source)]).toEqual([name, false]);
    }
  });
});
