/**
 * Unit tests for dashboard.js pure functions.
 */

'use strict';

global.window = global.window || {};
window._testMode = true;

const dashboard = require('../src/renderer/dashboard');

const { mergeFolderLinks } = dashboard;

describe('exports', () => {
  test('the age-only dot and bar helpers are gone', () => {
    expect(Object.keys(dashboard)).toEqual(['mergeFolderLinks']);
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
