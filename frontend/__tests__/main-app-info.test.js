/** @jest-environment node */

'use strict';

const { REPO, linkUrl, releaseNotesUrl, appInfo } = require('../src/main/app-info');

const HOME = 'https://github.com/Ali-Sab/cloud-backup-server';
const ISSUES = HOME + '/issues/new?body=';

/** The decoded issue text. The URL must hold the body and nothing else. */
function body(info) {
  const url = linkUrl('issues', info);
  expect(url.startsWith(ISSUES)).toBe(true);
  const encoded = url.slice(ISSUES.length);
  expect(encoded).not.toMatch(/[&#\s]/);
  return decodeURIComponent(encoded);
}

describe('linkUrl', () => {
  test('source and licence are fixed URLs', () => {
    expect(REPO).toBe(HOME);
    expect(linkUrl('source')).toBe(HOME);
    expect(linkUrl('licence', { version: '0.1.1' })).toBe(HOME + '/blob/main/LICENSE');
  });

  test('the issue link holds the version, system and arch only', () => {
    expect(linkUrl('issues', {
      version: '0.1.1', platform: 'win32', arch: 'x64', electron: '33.0.0', path: '/home/u',
    })).toBe(ISSUES + 'Cloud%20Backup%200.1.1%2C%20Windows%2C%20x64%0A%0A');
    expect(body({ version: '0.1.1', platform: 'win32', arch: 'x64' }))
      .toBe('Cloud Backup 0.1.1, Windows, x64\n\n');
  });

  test.each([
    ['darwin', 'macOS'], ['linux', 'Linux'], ['freebsd', 'freebsd'],
  ])('the platform %s reads as %s', (platform, system) => {
    expect(body({ version: '1.0.0', platform, arch: 'arm64' }))
      .toBe(`Cloud Backup 1.0.0, ${system}, arm64\n\n`);
  });

  test('a missing value reads as unknown', () => {
    expect(body({ platform: 'win32', arch: 'x64' })).toBe('Cloud Backup unknown, Windows, x64\n\n');
    expect(body({ version: '', platform: 'linux' })).toBe('Cloud Backup unknown, Linux, unknown\n\n');
    expect(body(undefined)).toBe('Cloud Backup unknown, unknown, unknown\n\n');
  });

  test.each([
    ['a URL', 'https://evil.example'], ['__proto__', '__proto__'], ['constructor', 'constructor'],
    ['toString', 'toString'], ['a number', 7], ['nothing', undefined], ['null', null], ['empty', ''],
    ['another case', 'Source'], ['an array of a good id', ['source']],
  ])('the id %s gives null', (_label, id) => {
    expect(linkUrl(id, { version: '0.1.1', platform: 'linux', arch: 'x64' })).toBeNull();
  });
});

describe('releaseNotesUrl', () => {
  test.each([
    ['0.1.1', HOME + '/releases/tag/v0.1.1'],
    ['2.0.0-beta.1', HOME + '/releases/tag/v2.0.0-beta.1'],
    ['1.0.0+build', HOME + '/releases/tag/v1.0.0%2Bbuild'],
    ['a'.repeat(64), HOME + '/releases/tag/v' + 'a'.repeat(64)],
  ])('the version %s has a release page', (version, url) => {
    expect(releaseNotesUrl(version)).toBe(url);
  });

  test.each([
    ['empty', ''], ['null', null], ['undefined', undefined], ['a path', '../x'], ['a slash', '1/2'],
    ['a space', '1 2'], ['a query', '1?x=1'], ['65 characters', 'a'.repeat(65)], ['a number', 5],
    ['an array', ['1.0.0']],
  ])('a version that is %s gives null', (_label, version) => {
    expect(releaseNotesUrl(version)).toBeNull();
  });
});

describe('appInfo', () => {
  test('returns exactly the six fields', () => {
    expect(appInfo({
      version: '0.1.1', versions: { electron: '33.2.0', chrome: '130.0.1', node: '20.1.0' },
      platform: 'darwin', arch: 'arm64',
    })).toStrictEqual({
      version: '0.1.1', electron: '33.2.0', chromium: '130.0.1', platform: 'darwin', arch: 'arm64',
      repo: 'github.com/Ali-Sab/cloud-backup-server',
    });
  });

  test('missing versions are empty strings, and the process gives the system', () => {
    expect(appInfo({ version: undefined, versions: {} })).toStrictEqual({
      version: '', electron: '', chromium: '', platform: process.platform, arch: process.arch,
      repo: 'github.com/Ali-Sab/cloud-backup-server',
    });
  });
});
