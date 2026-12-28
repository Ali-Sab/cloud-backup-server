/** @jest-environment node */

'use strict';

const fs = require('fs');
const path = require('path');
const { createLogger, MAX_BYTES } = require('../src/main/logger');
const { makeTmp, cleanupTmp } = require('./helpers/tmp');

afterEach(() => cleanupTmp());

const NOW = () => Date.UTC(2026, 11, 28, 12, 0, 0, 5);
const AT = '2026-12-28T12:00:00.005Z';

function make(extra = {}) {
  const dir = makeTmp();
  const file = path.join(dir, 'logs', 'main.log');
  return { dir, file, log: createLogger({ file, now: NOW, ...extra }) };
}
const read = (file) => fs.readFileSync(file, 'utf8');

describe('the line format', () => {
  test('one line for each call, with time, level, event and fields', () => {
    const { file, log } = make();
    expect(log.file).toBe(file);
    log.info('start', { version: '0.1.1', platform: 'linux' });
    log.error('ipc', { channel: 'updates:check', code: 'EBOOM' });
    log.info('quit');
    expect(read(file)).toBe(
      `${AT} INFO start version=0.1.1 platform=linux\n`
      + `${AT} ERROR ipc channel=updates:check code=EBOOM\n`
      + `${AT} INFO quit\n`,
    );
  });

  test('numbers, booleans and safe strings are written', () => {
    const { file, log } = make();
    log.info('backup', { folder: 7, n: -1.5, ok: false, s: 'a_B-9.:', e: '', long: 'x'.repeat(64) });
    expect(read(file))
      .toBe(`${AT} INFO backup folder=7 n=-1.5 ok=false s=a_B-9.: e= long=${'x'.repeat(64)}\n`);
  });

  test.each([
    ['a slash', '/home/u/secret.txt'], ['a backslash', 'C:\\Users\\u'], ['a space', 'two words'],
    ['a newline', 'a\nERROR forged'], ['65 characters', 'x'.repeat(65)], ['an equals sign', 'a=b'],
    ['an object', { token: 'abc' }], ['an array', ['abc']], ['null', null], ['undefined', undefined],
    ['NaN', NaN], ['Infinity', Infinity], ['an Error', new Error('boom')],
  ])('a value that is %s is written as ?', (_label, value) => {
    const { file, log } = make();
    log.error('e', { v: value });
    expect(read(file)).toBe(`${AT} ERROR e v=?\n`);
  });

  test('an unsafe event or field name is written as ?', () => {
    const { file, log } = make();
    log.info('/etc/passwd', { 'a b': 1 });
    expect(read(file)).toBe(`${AT} INFO ? ?=1\n`);
  });

  test('without options the time is now', () => {
    const file = path.join(makeTmp(), 'main.log');
    const before = Date.now();
    createLogger({ file }).info('start');
    const at = Date.parse(read(file).split(' ')[0]);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  test('only the owner can read a new file', () => {
    const { file, log } = make();
    log.info('start');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);
    else expect(fs.existsSync(file)).toBe(true);
  });
});

describe('rotation', () => {
  test('the default limit is 512 KiB', () => {
    expect(MAX_BYTES).toBe(524288);
    const { file, log } = make();
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'x'.repeat(524288));
    log.info('start');
    expect(fs.statSync(file.replace('main.log', 'main.old.log')).size).toBe(524288);
    expect(read(file)).toBe(`${AT} INFO start\n`);
  });

  test('a line that just fits stays, and the next one moves the file', () => {
    const line = (n) => `${AT} INFO e n=${n}\n`;
    const { file, log } = make({ maxBytes: 2 * Buffer.byteLength(line(1)) });
    const old = file.replace('main.log', 'main.old.log');
    log.info('e', { n: 1 });
    log.info('e', { n: 2 });
    expect(read(file)).toBe(line(1) + line(2));
    expect(fs.existsSync(old)).toBe(false);
    log.info('e', { n: 3 });
    expect(read(old)).toBe(line(1) + line(2));
    expect(read(file)).toBe(line(3));
  });

  test('many lines keep two files within the limit', () => {
    const { file, log } = make({ maxBytes: 200 });
    for (let n = 100; n < 160; n++) log.info('e', { n });
    const dir = path.dirname(file);
    expect(fs.readdirSync(dir).sort()).toEqual(['main.log', 'main.old.log']);
    for (const name of fs.readdirSync(dir)) {
      expect(fs.statSync(path.join(dir, name)).size).toBeLessThanOrEqual(200);
    }
    expect(read(file).endsWith(`${AT} INFO e n=159\n`)).toBe(true);
  });
});

describe('failures', () => {
  test('a folder that cannot be made does not throw', () => {
    const blocker = path.join(makeTmp(), 'blocker');
    fs.writeFileSync(blocker, 'a file');
    const log = createLogger({ file: path.join(blocker, 'logs', 'main.log') });
    expect(() => log.info('start')).not.toThrow();
    expect(() => log.error('start')).not.toThrow();
    expect(read(blocker)).toBe('a file');
  });

  test('a write that fails does not throw', () => {
    const appendFileSync = jest.fn(() => {
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    });
    const { log } = make({ fs: { ...fs, appendFileSync } });
    expect(() => log.info('start')).not.toThrow();
    expect(appendFileSync).toHaveBeenCalledTimes(1);
  });
});
