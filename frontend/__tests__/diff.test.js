/**
 * The pure capped line diff used by the version compare modal.
 * No DOM, no IPC: diffLines(oldLines, newLines) -> { rows, truncated }.
 */

'use strict';

const { diffLines } = require('../src/renderer/diff');

const types = (rows) => rows.map((r) => r.type);

describe('diffLines', () => {
  test('identical inputs give only ctx rows and are not truncated', () => {
    const lines = ['alpha', 'beta', 'gamma'];
    const { rows, truncated } = diffLines(lines, lines);
    expect(truncated).toBe(false);
    expect(rows).toEqual([
      { type: 'ctx', a: 1, b: 1, text: 'alpha' },
      { type: 'ctx', a: 2, b: 2, text: 'beta' },
      { type: 'ctx', a: 3, b: 3, text: 'gamma' },
    ]);
  });

  test('a pure insertion gives add rows with b numbers and a: null', () => {
    const { rows, truncated } = diffLines(['a', 'c'], ['a', 'b', 'c']);
    expect(truncated).toBe(false);
    expect(types(rows)).toEqual(['ctx', 'add', 'ctx']);
    expect(rows[1]).toEqual({ type: 'add', a: null, b: 2, text: 'b' });
    expect(rows[2]).toEqual({ type: 'ctx', a: 2, b: 3, text: 'c' });
  });

  test('a pure deletion gives del rows with a numbers and b: null', () => {
    const { rows, truncated } = diffLines(['a', 'b', 'c'], ['a', 'c']);
    expect(truncated).toBe(false);
    expect(types(rows)).toEqual(['ctx', 'del', 'ctx']);
    expect(rows[1]).toEqual({ type: 'del', a: 2, b: null, text: 'b' });
    expect(rows[2]).toEqual({ type: 'ctx', a: 3, b: 2, text: 'c' });
  });

  test('a replacement puts the del block before the matching add block', () => {
    const { rows } = diffLines(['a', 'old', 'c'], ['a', 'new', 'c']);
    expect(types(rows)).toEqual(['ctx', 'del', 'add', 'ctx']);
    expect(rows[1]).toEqual({ type: 'del', a: 2, b: null, text: 'old' });
    expect(rows[2]).toEqual({ type: 'add', a: null, b: 2, text: 'new' });
  });

  test('the common prefix and suffix stay as ctx rows with their own numbers', () => {
    const before = Array.from({ length: 50 }, (_, i) => 'line' + i);
    const after = Array.from({ length: 50 }, (_, i) => 'line' + (i + 50));
    const oldLines = before.concat(['old middle'], after);
    const newLines = before.concat(['new middle'], after);

    const { rows, truncated } = diffLines(oldLines, newLines);
    expect(truncated).toBe(false);
    expect(rows).toHaveLength(102);
    expect(types(rows).slice(0, 50)).toEqual(Array(50).fill('ctx'));
    expect(types(rows).slice(52)).toEqual(Array(50).fill('ctx'));
    expect(rows[0]).toEqual({ type: 'ctx', a: 1, b: 1, text: 'line0' });
    expect(rows[50]).toEqual({ type: 'del', a: 51, b: null, text: 'old middle' });
    expect(rows[51]).toEqual({ type: 'add', a: null, b: 51, text: 'new middle' });
    expect(rows[101]).toEqual({ type: 'ctx', a: 101, b: 101, text: 'line99' });
  });

  test('a middle over 1500 lines on either side is one del block then one add block, truncated', () => {
    const oldLines = Array.from({ length: 1600 }, (_, i) => 'old' + i);
    const newLines = Array.from({ length: 1600 }, (_, i) => 'new' + i);

    const { rows, truncated } = diffLines(oldLines, newLines);
    expect(truncated).toBe(true);
    expect(rows).toHaveLength(3200);
    expect(rows.slice(0, 1600).every((r) => r.type === 'del')).toBe(true);
    expect(rows.slice(1600).every((r) => r.type === 'add')).toBe(true);
    expect(rows[0]).toEqual({ type: 'del', a: 1, b: null, text: 'old0' });
    expect(rows[1599]).toEqual({ type: 'del', a: 1600, b: null, text: 'old1599' });
    expect(rows[1600]).toEqual({ type: 'add', a: null, b: 1, text: 'new0' });
    expect(rows[3199]).toEqual({ type: 'add', a: null, b: 1600, text: 'new1599' });
  });

  test('one middle over 1500 lines with a small other side is truncated with one del then one add block', () => {
    const prefix = Array.from({ length: 5 }, (_, i) => 'same start ' + i);
    const suffix = Array.from({ length: 5 }, (_, i) => 'same end ' + i);
    const oldMiddle = Array.from({ length: 1600 }, (_, i) => 'old ' + i);
    const newMiddle = ['new 0', 'new 1', 'new 2'];
    const oldLines = prefix.concat(oldMiddle, suffix);
    const newLines = prefix.concat(newMiddle, suffix);

    const { rows, truncated } = diffLines(oldLines, newLines);
    expect(truncated).toBe(true);
    expect(rows).toHaveLength(5 + 1600 + 3 + 5);
    expect(types(rows).slice(0, 5)).toEqual(Array(5).fill('ctx'));
    expect(types(rows).slice(5, 1605)).toEqual(Array(1600).fill('del'));
    expect(types(rows).slice(1605, 1608)).toEqual(Array(3).fill('add'));
    expect(types(rows).slice(1608)).toEqual(Array(5).fill('ctx'));
    expect(rows[5]).toEqual({ type: 'del', a: 6, b: null, text: 'old 0' });
    expect(rows[1604]).toEqual({ type: 'del', a: 1605, b: null, text: 'old 1599' });
    expect(rows[1605]).toEqual({ type: 'add', a: null, b: 6, text: 'new 0' });
    expect(rows[1607]).toEqual({ type: 'add', a: null, b: 8, text: 'new 2' });
    expect(rows[1608]).toEqual({ type: 'ctx', a: 1606, b: 9, text: 'same end 0' });
  });

  test('line numbers are 1-based and continuous on each side', () => {
    const oldLines = ['one', 'two', 'three', 'four'];
    const newLines = ['one', 'new two', 'three', 'four', 'five'];
    const { rows } = diffLines(oldLines, newLines);

    expect(rows.filter((r) => r.a !== null).map((r) => r.a)).toEqual([1, 2, 3, 4]);
    expect(rows.filter((r) => r.b !== null).map((r) => r.b)).toEqual([1, 2, 3, 4, 5]);
  });

  test('two empty sides give no rows and are not truncated', () => {
    expect(diffLines([], [])).toEqual({ rows: [], truncated: false });
  });

  test('an empty old side gives only add rows with continuous b numbers', () => {
    const { rows, truncated } = diffLines([], ['a', 'b']);
    expect(truncated).toBe(false);
    expect(rows).toEqual([
      { type: 'add', a: null, b: 1, text: 'a' },
      { type: 'add', a: null, b: 2, text: 'b' },
    ]);
  });
});
