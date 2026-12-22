/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { compileExclusions } = require('../src/main/exclusions');

// One table, shared with the Go matcher: backend/internal/exclude/exclude_test.go.
const cases = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../backend/testdata/exclusions-cases.json'), 'utf8'),
);

describe('compileExclusions shared fixture', () => {
  test.each(cases.map((tc, i) => [i, tc]))('case %i matches the fixture', (_i, tc) => {
    const compiled = compileExclusions(tc.patterns, {
      platform: tc.caseInsensitive ? 'win32' : 'linux',
    });
    expect(compiled.match(tc.path, tc.isDir)).toBe(tc.excluded);
  });
});

describe('compileExclusions properties', () => {
  test('an explicit caseInsensitive overrides the platform rule', () => {
    expect(compileExclusions(['A.TXT'], { caseInsensitive: true }).match('a.txt', false)).toBe(true);
    expect(compileExclusions(['A.TXT'], { platform: 'linux' }).match('a.txt', false)).toBe(false);
    expect(compileExclusions(['A.TXT'], { platform: 'win32' }).match('a.txt', false)).toBe(true);
  });

  test('hasDirOnly is true only when a rule ends with a slash', () => {
    expect(compileExclusions(['build/']).hasDirOnly).toBe(true);
    expect(compileExclusions(['build']).hasDirOnly).toBe(false);
  });

  test('the no-rules fast path compiles to count 0 and matches nothing', () => {
    const compiled = compileExclusions([]);
    expect(compiled.count).toBe(0);
    expect(compiled.match('anything', false)).toBe(false);
    expect(compiled.match('a/b/c', true)).toBe(false);
  });

  test('50 000 paths against 3 rules stay well under 10 s', () => {
    const compiled = compileExclusions(['**/node_modules/', '*.log', '!keep.log']);
    const paths = [];
    for (let i = 0; i < 50000; i += 1) paths.push(`dir${i % 100}/sub${i % 7}/file${i}.log`);
    const start = Date.now();
    let hits = 0;
    for (const p of paths) if (compiled.match(p, false)) hits += 1;
    const elapsedMs = Date.now() - start;
    expect(hits).toBe(50000); // every path ends in .log and none is keep.log
    expect(elapsedMs).toBeLessThan(10000);
  });

  // LOGIC-3: the rolling DP makes a **-heavy rule linear in the path length. The old
  // (i, j) Map memo took ~0.7 s per rule on this miss, so five rules exceed the bound.
  test('a deep path against alternating ** rules stays under 2 s', () => {
    const deepPath = Array(4000).fill('a').join('/');
    expect(compileExclusions(['**/a/'.repeat(170) + '**']).match(deepPath, false)).toBe(true);

    const miss = '**/a/'.repeat(170) + '**/b';
    const compiled = compileExclusions([miss, miss, miss, miss, miss]);
    const start = Date.now();
    const matched = compiled.match(deepPath, false);
    const elapsedMs = Date.now() - start;
    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(2000);
  });

  // SEC-1: a backtracking RegExp matcher needs ~10 s for this pattern and name.
  test('a star-heavy segment against a long name stays under 1 s', () => {
    const compiled = compileExclusions(['*a'.repeat(14) + 'z']);
    expect(compiled.match('a'.repeat(36) + 'z', false)).toBe(true);

    const start = Date.now();
    const matched = compiled.match('a'.repeat(36), false);
    const elapsedMs = Date.now() - start;
    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(1000);
  });
});
