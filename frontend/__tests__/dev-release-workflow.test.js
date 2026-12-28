/** @jest-environment node */

// The draft release gets notes from the commit subjects. The script of the
// workflow step runs here in a real repository, with a stand-in for `gh`.

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTmp, cleanupTmp } = require('./helpers/tmp');

const ROOT = path.join(__dirname, '../..');
const YML = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
const DRAFT = YML.slice(YML.indexOf('\n  draft:\n'), YML.indexOf('\n  build:\n'));

afterEach(() => cleanupTmp());

/** The shell text of the job's `run: |` block. */
function draftScript() {
  const lines = DRAFT.split('\n');
  const at = lines.findIndex((l) => /^\s*run: \|\s*$/.test(l));
  expect(at).toBeGreaterThan(-1);
  const indent = lines[at].indexOf('run:');
  const block = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    block.push(line);
  }
  return block.join('\n');
}

const posix = process.platform === 'win32' ? test.skip : test;

/** A repository with the given commits and tags, and the script run for `tag`. */
function runDraft(history, tag, { releaseExists = false } = {}) {
  const repo = makeTmp();
  const temp = makeTmp();
  const bin = makeTmp();
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    TAG: tag, RUNNER_TEMP: temp, GH_LOG: path.join(temp, 'gh.log'), NOTES_COPY: path.join(temp, 'copy.md'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  git('init', '-q');
  for (const [subject, name] of history) {
    git('commit', '-q', '--allow-empty', '-m', subject);
    if (name) git('tag', name);
  }
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'echo "$@" >> "$GH_LOG"',
    `if [ "$2" = view ]; then exit ${releaseExists ? 0 : 1}; fi`,
    'while [ $# -gt 0 ]; do',
    '  if [ "$1" = --notes-file ]; then cp "$2" "$NOTES_COPY"; fi',
    '  shift',
    'done',
  ].join('\n'), { mode: 0o755 });
  execFileSync('bash', ['-e', '-c', draftScript()], { cwd: repo, env, stdio: 'pipe' });
  return {
    calls: fs.readFileSync(env.GH_LOG, 'utf8').trim().split('\n'),
    notes: fs.existsSync(env.NOTES_COPY) ? fs.readFileSync(env.NOTES_COPY, 'utf8') : null,
  };
}

test('the draft job checks out the full history with no saved token, and writes notes', () => {
  expect(DRAFT).toContain('actions/checkout@v4');
  expect(DRAFT).toContain('fetch-depth: 0');
  expect(DRAFT).toContain('persist-credentials: false');
  expect(DRAFT.indexOf('actions/checkout@v4')).toBeLessThan(DRAFT.indexOf('gh release'));
  expect(DRAFT).toContain('--notes-file');
  expect(YML).not.toContain('--notes ""');
  // The tag name reaches the shell only as an environment value.
  expect(draftScript()).not.toContain('${{');
});

posix('the notes list the commits since the previous release tag', () => {
  const run = runDraft(
    [['old work', 'v0.1.0'], ['add the About tab'], ['fix a `tick` $(x)', 'v0.1.1']],
    'v0.1.1',
  );
  expect(run.notes).toBe("## What's new\n\n- fix a `tick` $(x)\n- add the About tab\n");
  expect(run.calls).toHaveLength(2);
  expect(run.calls[1]).toMatch(/^release create v0\.1\.1 --draft --verify-tag --title 0\.1\.1 --notes-file /);
});

posix('the first release lists every commit', () => {
  const run = runDraft([['first'], ['second', 'v0.1.0']], 'v0.1.0');
  expect(run.notes).toBe("## What's new\n\n- second\n- first\n");
});

posix('an existing release is left alone, and a new one gets notes', () => {
  const history = [['first', 'v0.1.0']];
  expect(runDraft(history, 'v0.1.0', { releaseExists: true }).calls).toEqual(['release view v0.1.0']);
  expect(runDraft(history, 'v0.1.0').notes).toBe("## What's new\n\n- first\n");
});
