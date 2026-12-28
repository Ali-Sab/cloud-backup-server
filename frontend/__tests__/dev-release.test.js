/** @jest-environment node */

// The release tag must equal the package version. A tag that does not would
// publish an update feed under the wrong version, so installed apps would
// update to nonsense.

const path = require('path');
const { spawnSync } = require('child_process');
const { checkTag } = require('../scripts/dev/release');

const SCRIPT = path.join(__dirname, '../scripts/dev/release.js');
const FRONTEND = path.join(__dirname, '..');
const VERSION = require('../package.json').version;

describe('checkTag', () => {
  test('a tag that matches the version passes', () => {
    expect(checkTag('v0.1.0', '0.1.0')).toBeNull();
  });

  test.each([
    ['0.1.0', '0.1.0'],
    ['v0.2.0', '0.1.0'],
    ['v0.1.0', '0.10.0'],
    // A tag that only starts with the version is not the version.
    ['v0.1.0-beta.1', '0.1.0'],
    ['v0.1', '0.1.0'],
  ])('tag %s against version %s is refused and names both', (tag, version) => {
    const error = checkTag(tag, version);
    expect(typeof error).toBe('string');
    expect(error).toContain(tag);
    expect(error).toContain(version);
  });

  test.each([[''], [undefined], [null]])('no tag name (%p) is refused', (tag) => {
    expect(checkTag(tag, '0.1.0')).toBe('no tag name');
  });

  // The workflow runs the script itself, so its exit status is the gate.
  test('the CLI exits 0 for the package tag and 1 with a named error otherwise', () => {
    const run = (tag) => spawnSync(process.execPath, [SCRIPT], {
      cwd: FRONTEND,
      env: { ...process.env, GITHUB_REF_NAME: tag },
      encoding: 'utf8',
    });

    const good = run('v' + VERSION);
    expect([good.status, good.stderr]).toEqual([0, '']);

    const badTag = 'v0.0.0';
    const bad = run(badTag);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain(badTag);
    expect(bad.stderr).toContain(VERSION);
  });
});

// The Pi mirror builds these names from the version, and a space in a name
// would differ between the GitHub asset and latest*.yml.
test('the installers have fixed names without spaces', () => {
  const { build } = require('../package.json');
  expect(build.mac.artifactName).toBe('CloudBackup-${version}-mac.${ext}');
  expect(build.nsis.artifactName).toBe('CloudBackup-${version}-win-setup.${ext}');
});

test('the licence labels name AGPL v3, as the LICENSE file does', () => {
  const fs = require('fs');
  const read = (file) => fs.readFileSync(path.join(FRONTEND, file), 'utf8');
  expect(read('../LICENSE')).toContain('GNU AFFERO GENERAL PUBLIC LICENSE');
  expect(require('../package.json').license).toBe('AGPL-3.0-only');
  expect(require('../package-lock.json').packages[''].license).toBe('AGPL-3.0-only');
  expect(read('../README.md')).toContain('[GNU Affero General Public License v3.0](LICENSE)');
});
