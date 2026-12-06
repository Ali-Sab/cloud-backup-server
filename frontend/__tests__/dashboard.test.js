/**
 * Unit tests for dashboard.js pure functions.
 * `last_backup_at` is Unix milliseconds (the server field), not an ISO string.
 */

'use strict';

global.window = global.window || {};
window._testMode = true;

const {
  folderHealthStatus,
  folderFreshnessPercent,
  mergeFolderLinks,
} = require('../src/renderer/dashboard');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('folderHealthStatus', () => {
  test('returns red for null (never backed up)', () => {
    expect(folderHealthStatus(null)).toBe('red');
  });

  test('returns red for undefined', () => {
    expect(folderHealthStatus(undefined)).toBe('red');
  });

  test('returns green for a backup within the last hour', () => {
    expect(folderHealthStatus(Date.now() - 30 * MINUTE)).toBe('green');
  });

  test('returns green for a backup exactly 23 hours ago', () => {
    expect(folderHealthStatus(Date.now() - 23 * HOUR)).toBe('green');
  });

  test('returns amber for a backup 25 hours ago', () => {
    expect(folderHealthStatus(Date.now() - 25 * HOUR)).toBe('amber');
  });

  test('returns amber for a backup 7 days ago', () => {
    expect(folderHealthStatus(Date.now() - 7 * DAY)).toBe('amber');
  });
});

describe('folderFreshnessPercent', () => {
  test('returns 0 for null', () => {
    expect(folderFreshnessPercent(null)).toBe(0);
  });

  test('returns 0 for undefined', () => {
    expect(folderFreshnessPercent(undefined)).toBe(0);
  });

  test('returns 5 for a backup older than 7 days', () => {
    expect(folderFreshnessPercent(Date.now() - 8 * DAY)).toBe(5);
  });

  test('returns a high value (>90) for a very recent backup', () => {
    expect(folderFreshnessPercent(Date.now() - MINUTE)).toBeGreaterThan(90);
  });

  test('returns a value between 5 and 95 for a mid-range backup', () => {
    const pct = folderFreshnessPercent(Date.now() - 3 * DAY);
    expect(pct).toBeGreaterThan(5);
    expect(pct).toBeLessThan(95);
  });
});

describe('mergeFolderLinks', () => {
  const folders = [
    { id: 1, name: 'Docs', file_count: 1, total_bytes: 10 },
    { id: 2, name: 'Photos', file_count: 0, total_bytes: 0 },
  ];

  test('a linked folder gets its local path, an unlinked one gets null', () => {
    const out = mergeFolderLinks(folders, { links: { 1: '/home/u/Docs' } });
    expect(out).toHaveLength(2);
    expect(out[0].path).toBe('/home/u/Docs');
    expect(out[1].path).toBeNull();
  });

  test('accepts the links map itself as well as the getFolderLinks data', () => {
    expect(mergeFolderLinks(folders, { 1: '/home/u/Docs' })[0].path).toBe('/home/u/Docs');
  });

  test.each([
    ['an empty object', {}],
    ['a null links value', null],
    ['an undefined links value', undefined],
    ['an empty links map', { links: {} }],
  ])('%s gives every folder a null path', (_label, links) => {
    const out = mergeFolderLinks(folders, links);
    expect(out.map((f) => f.path)).toEqual([null, null]);
  });

  test('link keys without a matching folder are dropped', () => {
    const out = mergeFolderLinks(folders, { links: { 1: '/home/u/Docs', 99: '/other' } });
    expect(out.map((f) => f.id)).toEqual([1, 2]);
    expect(out.map((f) => f.path)).toEqual(['/home/u/Docs', null]);
  });

  test('does not mutate the inputs and returns item copies', () => {
    const before = JSON.stringify(folders);
    const out = mergeFolderLinks(folders, { links: { 1: '/home/u/Docs' } });
    expect(JSON.stringify(folders)).toBe(before);
    expect(out[0]).not.toBe(folders[0]);
    out[0].path = '/changed';
    expect(folders[0].path).toBeUndefined();
  });
});
