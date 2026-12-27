/**
 * Unit tests for files.js pure functions.
 * All tests run in Jest — no real Electron, DOM, or backend required.
 */

'use strict';

// Prevent the browser-only IIFE from running (no real electronAPI in Jest).
global.window = global.window || {};
window._testMode = true;

// files.js's formatDate delegates to the shared rule; provide it first.
window.DateFormat = require('../src/renderer/date-format');

const {
  engineSummaryToast,
  restoreResultText,
  newerDownloadText,
  conflictResultText,
  actionErrorText,
  formatDate,
  formatBackupStatusLabel,
  fileTypeIcon,
  previewType,
  isHeicName,
  findLiveClip,
  filterTree,
  sortEntries,
  nodeTotals,
  cloudOnlyDirEntries,
  downloadFailureText,
  downloadModalSummary,
} = require('../src/renderer/files');

const summary = (extra) => ({
  state: 'done',
  complete: true,
  uploaded: 0,
  linked: 0,
  unchanged: 0,
  missing: 0,
  inBinReadded: 0,
  errors: [],
  skipped: [],
  ...extra,
});

const READDED = 'files or versions that are in the server bin were backed up again because '
  + 'they are still on this PC. Delete them on this PC too if you don\'t want them.';

describe('engineSummaryToast', () => {
  test.each([
    ['folder_deleted', 'This folder was deleted forever on the server.', 'error'],
    ['folder_in_bin',
      'This folder is in the server bin. Restore it on the web page, or stop backing it up here.',
      'info'],
    ['unavailable', 'Folder is not available. Nothing was changed on the server.', 'error'],
    ['auth_unavailable', 'The server cannot check your sign-in right now. Backups will retry.', 'info'],
    ['server_unavailable', 'Could not reach the server. Try again later.', 'error'],
    ['not_linked', 'This folder is not linked on this PC.', 'info'],
  ])('state %s gives its exact message and type', (state, message, type) => {
    expect(engineSummaryToast(summary({ state }))).toEqual({ message, type });
  });

  test('signed_out gives null (the caller checks the session)', () => {
    expect(engineSummaryToast(summary({ state: 'signed_out' }))).toBeNull();
  });

  test('done with an uploaded count says so, type success', () => {
    expect(engineSummaryToast(summary({ uploaded: 2 })))
      .toEqual({ message: 'Backup: 2 uploaded', type: 'success' });
  });

  test('done with only created folders says how many folders were added', () => {
    expect(engineSummaryToast(summary({ dirsCreated: 2 })))
      .toEqual({ message: 'Backup: 2 folders added', type: 'success' });
  });

  test('done with one created folder uses the singular', () => {
    expect(engineSummaryToast(summary({ dirsCreated: 1 })))
      .toEqual({ message: 'Backup: 1 folder added', type: 'success' });
  });

  test('done lists added folders with the other counts', () => {
    const result = engineSummaryToast(summary({ uploaded: 1, dirsCreated: 2 }));
    expect(result.message).toContain('1 uploaded');
    expect(result.message).toContain('2 folders added');
    expect(result.type).toBe('success');
  });

  test('done with an error says how many failed, type error', () => {
    const result = engineSummaryToast(summary({ errors: [{ path: 'a', code: 'read_failed' }] }));
    expect(result.message).toBe('Backup: 1 failed');
    expect(result.type).toBe('error');
  });

  test('done lists linked, unchanged and skipped counts in the contract order', () => {
    const result = engineSummaryToast(summary({
      linked: 1,
      unchanged: 1,
      skipped: [{ path: 'b', reason: 'symlink' }],
    }));
    expect(result.message).toContain('1 already on the server');
    expect(result.message).toContain('1 unchanged');
    expect(result.message).toContain('1 skipped');
    expect(result.message).toBe('Backup: 1 already on the server, 1 unchanged, 1 skipped');
    expect(result.type).toBe('success');
  });

  test('folder_empty warning uses the exact message and type info', () => {
    expect(engineSummaryToast(summary({ warning: 'folder_empty' }))).toEqual({
      message: 'Folder looks empty. Nothing was marked missing.',
      type: 'info',
    });
  });

  test('inBinReadded alone gives exactly the re-add sentence, type info', () => {
    expect(engineSummaryToast(summary({ inBinReadded: 2 }))).toEqual({
      message: '2 ' + READDED,
      type: 'info',
    });
  });

  test('inBinReadded with errors keeps both parts and type error', () => {
    const result = engineSummaryToast(summary({
      inBinReadded: 2,
      errors: [{ path: 'a', code: 'upload_507' }],
    }));
    expect(result.message.startsWith('Backup: 1 failed ')).toBe(true);
    expect(result.message.endsWith('2 ' + READDED)).toBe(true);
    expect(result.type).toBe('error');
  });

  test('done lists skipped before excluded in the contract order', () => {
    const result = engineSummaryToast(summary({ skipped: [{ path: 's', reason: 'user' }], excluded: 2 }));
    expect(result).toEqual({ message: 'Backup: 1 skipped, 2 excluded', type: 'success' });
  });

  test('done with no counts and no warning gives null', () => {
    expect(engineSummaryToast(summary({}))).toBeNull();
  });

  test('added and updated counts come first in the contract order, type success', () => {
    expect(engineSummaryToast(summary({
      added: 2, updated: 3, dirsCreated: 1, linked: 4, unchanged: 5,
    }))).toEqual({
      message: 'Backup: 2 added, 3 updated, 1 folder added, 4 already on the server, 5 unchanged',
      type: 'success',
    });
  });

  test('uploaded is used only when added and updated are zero', () => {
    expect(engineSummaryToast(summary({ added: 1, updated: 0, uploaded: 2 })))
      .toEqual({ message: 'Backup: 1 added', type: 'success' });
    expect(engineSummaryToast(summary({ added: 0, updated: 2, uploaded: 5 })))
      .toEqual({ message: 'Backup: 2 updated', type: 'success' });
  });

  test.each([
    [1, '1 file changed here and on the server'],
    [2, '2 files changed here and on the server'],
  ])('%s conflict(s) use the right plural and type info', (conflicts, part) => {
    expect(engineSummaryToast(summary({ conflicts })))
      .toEqual({ message: 'Backup: ' + part, type: 'info' });
  });

  test.each([
    [1, '1 newer version on the server'],
    [3, '3 newer versions on the server'],
  ])('%s newer version(s) use the right plural and type info', (serverNewer, part) => {
    expect(engineSummaryToast(summary({ serverNewer })))
      .toEqual({ message: 'Backup: ' + part, type: 'info' });
  });

  test('conflicts and newer versions follow the other counts and keep type info', () => {
    expect(engineSummaryToast(summary({
      added: 1,
      updated: 1,
      unchanged: 2,
      skipped: [{ path: 's', reason: 'user' }],
      excluded: 1,
      conflicts: 2,
      serverNewer: 1,
    }))).toEqual({
      message: 'Backup: 1 added, 1 updated, 2 unchanged, 1 skipped, 1 excluded, '
        + '2 files changed here and on the server, 1 newer version on the server',
      type: 'info',
    });
  });

  test('errors keep type error and come before conflicts and newer versions', () => {
    expect(engineSummaryToast(summary({
      errors: [{ path: 'a', code: 'read_failed' }],
      conflicts: 1,
      serverNewer: 2,
    }))).toEqual({
      message: 'Backup: 1 failed, 1 file changed here and on the server, '
        + '2 newer versions on the server',
      type: 'error',
    });
  });
});

describe('downloadFailureText', () => {
  test('an excluded file names the folder rules', () => {
    expect(downloadFailureText('excluded')).toBe("This file is excluded by the folder's rules.");
  });

  test('local_changed says the file changed on this PC and was kept', () => {
    expect(downloadFailureText('local_changed'))
      .toBe('The file changed on this PC during the download. It was not changed.');
  });
});

describe('downloadModalSummary', () => {
  test('with no newer files keeps the exact existing sentence', () => {
    expect(downloadModalSummary(0, '/home/u/Docs', 0))
      .toBe('0 B into /home/u/Docs. Files already on this PC are not changed.');
    expect(downloadModalSummary(1536, '/home/u/Docs', 0))
      .toBe('1.5 KB into /home/u/Docs. Files already on this PC are not changed.');
  });

  test('with one newer file uses the singular sentence', () => {
    expect(downloadModalSummary(3072, '/home/u/Docs', 1))
      .toBe('3.0 KB into /home/u/Docs. 1 newer file replaces the local copy only if it did not change here.');
  });

  test('with two or more newer files uses the plural sentence', () => {
    expect(downloadModalSummary(2 * 1024 * 1024, 'C:\\Docs', 2))
      .toBe('2.0 MB into C:\\Docs. 2 newer files replace the local copies only if they did not change here.');
    expect(downloadModalSummary(1024 ** 3, '/data', 5))
      .toBe('1.0 GB into /data. 5 newer files replace the local copies only if they did not change here.');
  });
});

describe('restoreResultText', () => {
  test('an already result says the local file matches', () => {
    expect(restoreResultText({ status: 'already' }, 3)).toBe('Local file already matches v3');
  });

  test('a current-target already result has no pending suffix', () => {
    expect(restoreResultText({ status: 'already', uploaded: true }, 3))
      .toBe('Local file already matches v3');
  });

  test('an already result whose upload failed says it is not backed up yet', () => {
    expect(restoreResultText({ status: 'already', uploaded: false }, 3))
      .toBe('Local file already matches v3. It is not backed up yet — the next backup will retry.');
  });

  test('a restored result that preserved the old file says where it went', () => {
    expect(restoreResultText({ status: 'restored', preserved: true }, 3))
      .toBe('Restored v3. The previous local file was saved to the server first.');
  });

  test('a plain restored result names the version', () => {
    expect(restoreResultText({ status: 'restored', preserved: false }, 3)).toBe('Restored v3');
  });

  test('a restored result whose upload failed says it is not backed up yet', () => {
    expect(restoreResultText({ status: 'restored', preserved: false, uploaded: false }, 3))
      .toBe('Restored v3. It is not backed up yet — the next backup will retry.');
  });

  test('a preserved result whose upload failed keeps both sentences in order', () => {
    expect(restoreResultText({ status: 'restored', preserved: true, uploaded: false }, 3))
      .toBe('Restored v3. The previous local file was saved to the server first.'
        + ' It is not backed up yet — the next backup will retry.');
  });
});

describe('newerDownloadText', () => {
  test('names the downloaded file', () => {
    expect(newerDownloadText('photo.jpg')).toBe('Downloaded the newer version: photo.jpg');
  });
});

describe('conflictResultText', () => {
  test('keep-local says which version the upload made', () => {
    expect(conflictResultText('keep-local', { status: 'uploaded', version: 4 }))
      .toBe("Uploaded this PC's version as v4");
  });

  test('keep-local when the server already matches says so', () => {
    expect(conflictResultText('keep-local', { status: 'unchanged' }))
      .toBe('The server already has this version');
  });

  test('keep-local whose upload did not run adds the pending restore text', () => {
    expect(conflictResultText('keep-local', { status: 'uploaded', version: 4, uploaded: false }))
      .toBe("Uploaded this PC's version as v4. It is not backed up yet — the next backup will retry.");
  });

  test('use-server says where the previous local file went when it was preserved', () => {
    expect(conflictResultText('use-server', { status: 'restored', preserved: true }))
      .toBe('The server version is now in this folder. '
        + 'The previous local file was saved on the server as a version.');
  });

  test('use-server without a preserved file is one sentence', () => {
    expect(conflictResultText('use-server', { status: 'restored', preserved: false }))
      .toBe('The server version is now in this folder.');
  });

  test('use-server whose follow-up upload failed appends the pending restore text', () => {
    expect(conflictResultText('use-server', {
      status: 'restored', preserved: false, uploaded: false,
    })).toBe('The server version is now in this folder. '
      + 'It is not backed up yet — the next backup will retry.');
  });

  test('a preserved use-server with a failed upload keeps one period between sentences', () => {
    expect(conflictResultText('use-server', {
      status: 'restored', preserved: true, uploaded: false,
    })).toBe('The server version is now in this folder. '
      + 'The previous local file was saved on the server as a version. '
      + 'It is not backed up yet — the next backup will retry.');
  });
});

describe('actionErrorText', () => {
  test.each([
    ['file_in_use', 'Close the file in other programs and try again.'],
    ['preserve_failed', 'Could not save the current local file first. Restore cancelled.'],
    ['local_changed', 'The local file changed during the restore. Restore cancelled.'],
    ['symlink_target', 'This path cannot be restored safely.'],
    ['outside_root', 'This path cannot be restored safely.'],
    ['invalid_local_name', 'This path cannot be restored safely.'],
    ['local_not_file', 'This path cannot be restored safely.'],
    ['root_unavailable', 'Folder is not available.'],
    ['unavailable', 'Folder is not available.'],
    ['not_linked', 'This folder is not linked on this PC.'],
    ['local_missing', 'This file is no longer on this PC.'],
    ['version_not_found', 'Could not find this version on the server.'],
    ['file_not_found', 'Could not find this version on the server.'],
    ['download_failed', 'Could not download this version.'],
    ['folder_deleted', 'This folder was deleted forever on the server.'],
    ['folder_in_bin',
      'This folder is in the server bin. Restore it on the web page, or stop backing it up here.'],
    ['auth_unavailable', 'The server cannot check your sign-in right now. Backups will retry.'],
    ['server_unavailable', 'Could not reach the server. Try again later.'],
    ['unsupported_path', 'This file is not backed up by this app.'],
    ['excluded', "This file is excluded by the folder's rules."],
    ['version_conflict', 'The file changed on the server. Open the folder to check it again.'],
  ])('%s gives its exact text', (code, message) => {
    expect(actionErrorText(code)).toBe(message);
  });

  test.each(['internal_error', 'forbidden', 'something_else'])(
    '%s gives the default text', (code) => {
      expect(actionErrorText(code)).toBe('Something went wrong. Try again.');
    });

  test('cancelled says the download was cancelled, and is no error text', () => {
    expect(actionErrorText('cancelled')).toBe('Download cancelled.');
    expect(actionErrorText('cancelled')).not.toBe(actionErrorText('internal_error'));
  });

  test('signed_out gives null (the caller checks the session)', () => {
    expect(actionErrorText('signed_out')).toBeNull();
  });
});

describe('formatDate', () => {
  test('returns em-dash for falsy input', () => {
    expect(formatDate(0)).toBe('—');
    expect(formatDate(null)).toBe('—');
    expect(formatDate(undefined)).toBe('—');
  });

  test('returns a non-empty string for a valid timestamp', () => {
    const result = formatDate(1_700_000_000_000);
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
    expect(result).not.toBe('—');
  });

  test('delegates to the shared rule (window.DateFormat.formatDateTime)', () => {
    expect(formatDate(1_700_000_000_000))
      .toBe(window.DateFormat.formatDateTime(1_700_000_000_000));
  });
});

describe('formatBackupStatusLabel', () => {
  test.each([
    ['done',         'Backed up ✓'],
    ['outdated',     'Changed since last backup'],
    ['server_newer', 'Newer version on the server'],
    ['conflict',     'Changed on this PC and on the server'],
    ['new',          'Not backed up'],
    [undefined,      'Not backed up'],
    ['',             'Not backed up'],
  ])('status %s → %s', (status, expected) => {
    expect(formatBackupStatusLabel(status)).toBe(expected);
  });
});

describe('fileTypeIcon', () => {
  test.each([
    ['photo.jpg',    '🖼️'],
    ['clip.mp4',     '🎬'],
    ['song.mp3',     '🎵'],
    ['report.pdf',   '📕'],
    ['archive.zip',  '📦'],
    ['script.py',    '💻'],
    ['notes.docx',   '📃'],
    ['font.woff2',   '🔤'],
    ['data.sqlite',  '🗄️'],
    ['unknown.xyz',  '📄'],
    ['no-extension', '📄'],
  ])('%s → %s', (filename, icon) => {
    expect(fileTypeIcon(filename)).toBe(icon);
  });

  test('case-insensitive extension matching', () => {
    expect(fileTypeIcon('PHOTO.JPG')).toBe('🖼️');
    expect(fileTypeIcon('Script.JS')).toBe('💻');
  });
});

describe('previewType', () => {
  test.each([
    ['photo.jpg',   'image'],
    ['photo.JPG',   'image'],
    ['image.png',   'image'],
    ['icon.svg',    'image'],
    ['banner.gif',  'image'],
    ['readme.md',   'text'],
    ['config.json', 'text'],
    ['script.py',   'text'],
    ['styles.css',  'text'],
    ['data.go',     'text'],
    ['notes.txt',   'text'],
  ])('%s → %s', (filename, expected) => {
    expect(previewType(filename)).toBe(expected);
  });

  test.each(['video.mp4', 'a.MOV', 'a.m4v', 'IMG_1.JPG.MOV'])('%s → video', (filename) => {
    expect(previewType(filename)).toBe('video');
  });

  test('document.pdf → pdf', () => {
    expect(previewType('document.pdf')).toBe('pdf');
    expect(previewType('REPORT.PDF')).toBe('pdf');
  });

  test.each([
    ['video.webm'],
    ['video.avi'],
    ['photo.heic'],
    ['archive.zip'],
    ['spreadsheet.xlsx'],
    ['binary.exe'],
    ['noextension'],
  ])('%s → null', (filename) => {
    expect(previewType(filename)).toBeNull();
  });
});

describe('isHeicName', () => {
  test.each([
    ['a.heic', true], ['IMG_1.HEIC', true], ['a.Heic', true],
    ['a.heif', false], ['a.heic.jpg', false], ['heic', false], ['a.jpg', false],
  ])('%s → %s', (name, expected) => {
    expect(isHeicName(name)).toBe(expected);
  });
});

describe('findLiveClip', () => {
  const entry = (relativePath, extra) => ({
    name: relativePath.split('/').pop(), relativePath, isDirectory: false, size: 1, modified: 0, ...extra,
  });
  const found = (still, entries) => {
    const clip = findLiveClip(still, entries);
    return clip === null ? null : clip.relativePath;
  };

  test.each([
    ['IMG_1.JPG', 'Live/IMG_1.JPG.MOV'],
    ['IMG_1.jpeg', 'Live/IMG_1.jpeg.mov'],
    ['IMG_1.HEIC', 'Live/IMG_1.HEIC.MOV'],
    ['IMG_1.JPG', 'Live/IMG_1.MOV'],
    ['IMG_1.HEIC', 'Live/IMG_1.mov'],
    ['IMG_1.JPG', 'Live/img_1.jpg.mov'],
    ['img_1.heic', 'Live/IMG_1.MOV'],
    ['a.b.JPG', 'Live/a.b.MOV'],
    ['2026/12/IMG_1.JPG', '2026/12/Live/IMG_1.JPG.MOV'],
  ])('%s finds %s', (still, clip) => {
    const target = entry(clip);
    expect(findLiveClip(still, [entry(still), entry('Live', { isDirectory: true }), target])).toBe(target);
  });

  test('the full-name clip wins over the stem clip, in either list order', () => {
    const entries = [entry('Live/IMG_1.MOV'), entry('Live/IMG_1.JPG.MOV')];
    expect(found('IMG_1.JPG', entries)).toBe('Live/IMG_1.JPG.MOV');
    expect(found('IMG_1.JPG', entries.slice().reverse())).toBe('Live/IMG_1.JPG.MOV');
  });

  test.each([
    ['a nested still and a clip in the root Live folder', '2026/IMG_1.JPG', 'Live/IMG_1.JPG.MOV'],
    ['a root still and a nested clip', 'IMG_1.JPG', '2026/Live/IMG_1.JPG.MOV'],
    ['a clip beside the still', 'IMG_1.JPG', 'IMG_1.MOV'],
    ['a clip one level below Live', 'IMG_1.JPG', 'Live/sub/IMG_1.MOV'],
    ['a folder that is not named exactly Live', 'IMG_1.JPG', 'live/IMG_1.MOV'],
    ['a clip with another name', 'IMG_1.JPG', 'Live/IMG_10.MOV'],
    ['a clip that is not a .mov', 'IMG_1.JPG', 'Live/IMG_1.MP4'],
    ['a .png still', 'IMG_1.png', 'Live/IMG_1.png.MOV'],
    ['a .heif still', 'IMG_1.heif', 'Live/IMG_1.MOV'],
    ['a video as the still', 'IMG_1.MOV', 'Live/IMG_1.MOV'],
  ])('%s gives null', (_label, still, clip) => {
    expect(findLiveClip(still, [entry(still), entry(clip)])).toBeNull();
  });

  test('a link or a folder is not a clip, and the next name is used', () => {
    expect(found('IMG_1.JPG', [entry('Live/IMG_1.JPG.MOV', { link: true })])).toBeNull();
    expect(found('IMG_1.JPG', [entry('Live/IMG_1.JPG.MOV', { isDirectory: true })])).toBeNull();
    expect(found('IMG_1.JPG', [
      entry('Live/IMG_1.JPG.MOV', { link: true }), entry('Live/IMG_1.MOV'),
    ])).toBe('Live/IMG_1.MOV');
  });

  test('a cloud-only clip is found', () => {
    expect(found('IMG_1.JPG', [entry('Live/IMG_1.MOV', { isCloudOnly: true })])).toBe('Live/IMG_1.MOV');
  });
});

// ---- Helper to build a minimal children node map ----
function makeChildren(specs) {
  // specs: array of { name, isDirectory, size, modified }
  const children = {};
  for (const s of specs) {
    children[s.name] = {
      entry: {
        name: s.name,
        relativePath: s.name,
        isDirectory: s.isDirectory || false,
        size: s.size || 0,
        modified: s.modified || 0,
      },
      children: {},
    };
  }
  return children;
}

describe('filterTree', () => {
  const children = makeChildren([
    { name: 'alpha.txt' },
    { name: 'beta.jpg' },
    { name: 'gamma.png' },
  ]);

  test('empty query returns all children', () => {
    const result = filterTree(children, '');
    expect(Object.keys(result)).toHaveLength(3);
  });

  test('matches by name substring (case-insensitive)', () => {
    const result = filterTree(children, 'ALPHA');
    expect(Object.keys(result)).toEqual(['alpha.txt']);
  });

  test('returns empty object when nothing matches', () => {
    const result = filterTree(children, 'zzz-no-match');
    expect(Object.keys(result)).toHaveLength(0);
  });

  test('matches multiple files', () => {
    const result = filterTree(children, '.jpg');
    expect(Object.keys(result)).toEqual(['beta.jpg']);
  });

  test('includes a folder if it has a matching descendant', () => {
    const nested = {
      photos: {
        entry: { name: 'photos', relativePath: 'photos', isDirectory: true, size: 0, modified: 0 },
        children: makeChildren([{ name: 'sunset.jpg' }, { name: 'notes.txt' }]),
      },
      docs: {
        entry: { name: 'docs', relativePath: 'docs', isDirectory: true, size: 0, modified: 0 },
        children: makeChildren([{ name: 'readme.md' }]),
      },
    };
    const result = filterTree(nested, 'sunset');
    expect(Object.keys(result)).toContain('photos');
    expect(Object.keys(result)).not.toContain('docs');
    expect(Object.keys(result.photos.children)).toContain('sunset.jpg');
  });

  test('folder whose name matches is included even if no children match', () => {
    const nested = {
      myFolder: {
        entry: { name: 'myFolder', relativePath: 'myFolder', isDirectory: true, size: 0, modified: 0 },
        children: makeChildren([{ name: 'file.dat' }]),
      },
    };
    const result = filterTree(nested, 'myFolder');
    expect(Object.keys(result)).toContain('myFolder');
  });
});

describe('filterTree: what a folder keeps', () => {
  const nested = () => ({
    '2026-03-16': {
      entry: { name: '2026-03-16', relativePath: '2026-03-16', isDirectory: true },
      children: {
        ...makeChildren([{ name: 'IMG_0002.jpg' }, { name: 'notes.txt' }]),
        Live: {
          entry: { name: 'Live', relativePath: '2026-03-16/Live', isDirectory: true },
          children: makeChildren([{ name: 'clip.mov' }]),
        },
      },
    },
  });

  test('a folder name match keeps all of its contents, at every depth', () => {
    const day = filterTree(nested(), '2026-03-16')['2026-03-16'];
    expect(Object.keys(day.children).sort()).toEqual(['IMG_0002.jpg', 'Live', 'notes.txt']);
    expect(Object.keys(day.children.Live.children)).toEqual(['clip.mov']);
  });

  test('a child match keeps only that child', () => {
    const day = filterTree(nested(), 'notes')['2026-03-16'];
    expect(Object.keys(day.children)).toEqual(['notes.txt']);
  });
});

describe('cloudOnlyDirEntries', () => {
  const dir = (relativePath, name) => ({
    name, relativePath, isDirectory: true, isCloudOnly: true, size: 0, modified: 0,
  });
  const sorted = (entries) => entries.slice().sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));

  test('nested paths give each parent prefix once', () => {
    const paths = ['a/b/one.txt', 'a/b/two.txt', 'a/three.txt', 'c/b/four.txt'];
    expect(sorted(cloudOnlyDirEntries(paths, new Set()))).toStrictEqual([
      dir('a', 'a'), dir('a/b', 'b'), dir('c', 'c'), dir('c/b', 'b'),
    ]);
  });

  test('a local prefix is left out, and a deeper server-only one is kept', () => {
    expect(cloudOnlyDirEntries(['a/b/c/one.txt'], new Set(['a', 'a/b'])))
      .toStrictEqual([dir('a/b/c', 'c')]);
  });

  test('a root file gives nothing', () => {
    expect(cloudOnlyDirEntries(['one.txt'], new Set())).toStrictEqual([]);
    expect(cloudOnlyDirEntries([], new Set())).toStrictEqual([]);
  });

  test('a path that is a server file gets no folder entry', () => {
    expect(cloudOnlyDirEntries(['a', 'a/b'], new Set())).toStrictEqual([]);
    // The order of the paths does not matter, and other parents stay.
    expect(sorted(cloudOnlyDirEntries(['c/d/e', 'c/d', 'x/y'], new Set())))
      .toStrictEqual([dir('c', 'c'), dir('x', 'x')]);
  });

  test('any iterable works, such as the keys of a Map', () => {
    const files = new Map([['d/x.txt', {}]]);
    expect(cloudOnlyDirEntries(files.keys(), new Set())).toStrictEqual([dir('d', 'd')]);
  });
});

describe('sortEntries', () => {
  const children = makeChildren([
    { name: 'charlie.txt', isDirectory: false, size: 300, modified: 3000 },
    { name: 'alpha.txt',   isDirectory: false, size: 100, modified: 1000 },
    { name: 'beta.txt',    isDirectory: false, size: 200, modified: 2000 },
  ]);

  test('name asc', () => {
    const keys = sortEntries(Object.keys(children), children, 'name', 'asc');
    expect(keys).toEqual(['alpha.txt', 'beta.txt', 'charlie.txt']);
  });

  test('name desc', () => {
    const keys = sortEntries(Object.keys(children), children, 'name', 'desc');
    expect(keys).toEqual(['charlie.txt', 'beta.txt', 'alpha.txt']);
  });

  test('size asc', () => {
    const keys = sortEntries(Object.keys(children), children, 'size', 'asc');
    expect(keys).toEqual(['alpha.txt', 'beta.txt', 'charlie.txt']);
  });

  test('size desc', () => {
    const keys = sortEntries(Object.keys(children), children, 'size', 'desc');
    expect(keys).toEqual(['charlie.txt', 'beta.txt', 'alpha.txt']);
  });

  test('modified asc', () => {
    const keys = sortEntries(Object.keys(children), children, 'modified', 'asc');
    expect(keys).toEqual(['alpha.txt', 'beta.txt', 'charlie.txt']);
  });

  test('modified desc', () => {
    const keys = sortEntries(Object.keys(children), children, 'modified', 'desc');
    expect(keys).toEqual(['charlie.txt', 'beta.txt', 'alpha.txt']);
  });

  test('directories always sort before files regardless of field', () => {
    const mixed = {
      zDir: {
        entry: { name: 'zDir', relativePath: 'zDir', isDirectory: true, size: 9999, modified: 9999 },
        children: {},
      },
      aFile: {
        entry: { name: 'aFile', relativePath: 'aFile', isDirectory: false, size: 1, modified: 1 },
        children: {},
      },
    };
    const nameAsc  = sortEntries(Object.keys(mixed), mixed, 'name', 'asc');
    const sizeDesc = sortEntries(Object.keys(mixed), mixed, 'size', 'desc');
    expect(nameAsc[0]).toBe('zDir');
    expect(sizeDesc[0]).toBe('zDir');
  });

  test('does not mutate the original keys array', () => {
    const keys = Object.keys(children);
    const original = [...keys];
    sortEntries(keys, children, 'name', 'desc');
    expect(keys).toEqual(original);
  });
});

describe('sortEntries with folder totals', () => {
  const file = (name, size, modified, extra = {}) => ({
    entry: { name, relativePath: name, isDirectory: false, size, modified, ...extra },
    children: {},
  });
  // A folder's own entry is a placeholder: only the files inside count.
  const dirOf = (name, kids, entry = {}) => ({
    entry: { name, relativePath: name, isDirectory: true, size: 0, modified: 0, ...entry },
    children: kids,
  });
  const sorted = (children, field, dir) => sortEntries(Object.keys(children), children, field, dir);
  const MB = 1024 * 1024;

  const two = () => ({
    A: dirOf('A', { 'big.bin': file('big.bin', 5 * MB, 1000) }),
    B: dirOf('B', { 'x.txt': file('x.txt', 1024, 2000), 'y.txt': file('y.txt', 1024, 500) }),
  });

  test('folders sort by the sum of the files inside, not by the file count', () => {
    const c = two();
    expect(sorted(c, 'size', 'asc')).toEqual(['B', 'A']);
    expect(sorted(c, 'size', 'desc')).toEqual(['A', 'B']);
  });

  test('folders sort by the newest file inside, both directions', () => {
    const c = two();
    expect(sorted(c, 'modified', 'asc')).toEqual(['A', 'B']);
    expect(sorted(c, 'modified', 'desc')).toEqual(['B', 'A']);
  });

  test('the folder own entry size and date are ignored', () => {
    const c = {
      A: dirOf('A', { f: file('f', 10, 10) }, { size: 99999, modified: 99999 }),
      B: dirOf('B', { f: file('f', 20, 20) }, { size: 1, modified: 1 }),
    };
    expect(sorted(c, 'size', 'asc')).toEqual(['A', 'B']);
    expect(sorted(c, 'modified', 'asc')).toEqual(['A', 'B']);
  });

  test('a cloud-only file inside counts for size and for date', () => {
    const c = {
      local: dirOf('local', { a: file('a', 100, 5000) }),
      withCloud: dirOf('withCloud', {
        a: file('a', 10, 10),
        'gone.bin': file('gone.bin', 900, 9000, { isCloudOnly: true }),
      }),
    };
    expect(sorted(c, 'size', 'desc')).toEqual(['withCloud', 'local']);
    expect(sorted(c, 'modified', 'desc')).toEqual(['withCloud', 'local']);
    expect(sorted(c, 'size', 'asc')).toEqual(['local', 'withCloud']);
  });

  test('a cloud-only folder is totalled from its files', () => {
    const c = {
      server: dirOf('server', { 'p.jpg': file('p.jpg', 500, 7, { isCloudOnly: true }) }, { isCloudOnly: true }),
      small: dirOf('small', { 'q.jpg': file('q.jpg', 5, 99) }),
    };
    expect(sorted(c, 'size', 'desc')).toEqual(['server', 'small']);
    expect(sorted(c, 'modified', 'desc')).toEqual(['small', 'server']);
  });

  test('nested folders roll up through two levels', () => {
    const c = {
      shallow: dirOf('shallow', { f: file('f', 300, 300) }),
      deep: dirOf('deep', {
        mid: dirOf('mid', {
          low: dirOf('low', { f: file('f', 200, 100), g: file('g', 200, 8000) }),
        }),
      }),
    };
    expect(sorted(c, 'size', 'desc')).toEqual(['deep', 'shallow']);
    expect(sorted(c, 'modified', 'desc')).toEqual(['deep', 'shallow']);
    expect(sorted(c, 'size', 'asc')).toEqual(['shallow', 'deep']);
  });

  test('an empty folder counts as zero', () => {
    const c = {
      empty: dirOf('empty', {}),
      full: dirOf('full', { f: file('f', 1, 1) }),
    };
    expect(sorted(c, 'size', 'asc')).toEqual(['empty', 'full']);
    expect(sorted(c, 'size', 'desc')).toEqual(['full', 'empty']);
    expect(sorted(c, 'modified', 'asc')).toEqual(['empty', 'full']);
    expect(sorted(c, 'modified', 'desc')).toEqual(['full', 'empty']);
  });

  test('folders stay before files in every field and direction', () => {
    const c = {
      'a.bin': file('a.bin', 10 * MB, 99999),
      zDir: dirOf('zDir', { f: file('f', 1, 1) }),
      emptyDir: dirOf('emptyDir', {}),
      'z.bin': file('z.bin', 1, 1),
    };
    for (const field of ['name', 'size', 'modified']) {
      for (const dir of ['asc', 'desc']) {
        const keys = sorted(c, field, dir);
        expect(keys.slice(0, 2).sort()).toEqual(['emptyDir', 'zDir']);
        expect(keys.slice(2).sort()).toEqual(['a.bin', 'z.bin']);
      }
    }
  });

  test('files sort by their own size and date as before', () => {
    const c = {
      'a.bin': file('a.bin', 30, 1), 'b.bin': file('b.bin', 10, 3), 'c.bin': file('c.bin', 20, 2),
    };
    expect(sorted(c, 'size', 'asc')).toEqual(['b.bin', 'c.bin', 'a.bin']);
    expect(sorted(c, 'modified', 'desc')).toEqual(['b.bin', 'c.bin', 'a.bin']);
  });

  test('name sort ignores totals', () => {
    const c = {
      beta: dirOf('beta', { f: file('f', 1, 1) }),
      alpha: dirOf('alpha', { f: file('f', 9, 9) }),
    };
    expect(sorted(c, 'name', 'asc')).toEqual(['alpha', 'beta']);
    expect(sorted(c, 'name', 'desc')).toEqual(['beta', 'alpha']);
  });

  test('equal totals fall back to name ascending in both directions', () => {
    const c = {
      c: dirOf('c', { f: file('f', 50, 50) }),
      a: dirOf('a', { f: file('f', 50, 50) }),
      b: dirOf('b', { g: file('g', 25, 50), h: file('h', 25, 10) }),
    };
    for (const field of ['size', 'modified']) {
      expect(sorted(c, field, 'asc')).toEqual(['a', 'b', 'c']);
      expect(sorted(c, field, 'desc')).toEqual(['a', 'b', 'c']);
    }
    const files = {
      y: file('y', 7, 7), x: file('x', 7, 7), z: file('z', 1, 1),
    };
    expect(sorted(files, 'size', 'asc')).toEqual(['z', 'x', 'y']);
    expect(sorted(files, 'size', 'desc')).toEqual(['x', 'y', 'z']);
  });

  test('does not mutate the nodes', () => {
    const c = two();
    const before = JSON.stringify(c);
    sorted(c, 'size', 'desc');
    expect(JSON.stringify(c)).toBe(before);
  });
});

describe('nodeTotals', () => {
  const file = (size, modified) => ({ entry: { isDirectory: false, size, modified }, children: {} });
  const dir = (kids) => ({ entry: { isDirectory: true, size: 0, modified: 0 }, children: kids });

  test('a file is its own size and date; missing values are 0', () => {
    expect(nodeTotals(file(12, 34))).toEqual({ size: 12, modified: 34 });
    expect(nodeTotals({ entry: { isDirectory: false }, children: {} })).toEqual({ size: 0, modified: 0 });
  });

  test('a folder is the sum of sizes and the max of dates, recursively', () => {
    const node = dir({ a: file(5, 100), sub: dir({ b: file(7, 900), c: file(1, 50) }) });
    expect(nodeTotals(node)).toEqual({ size: 13, modified: 900 });
  });

  test('an empty folder is zero', () => {
    expect(nodeTotals(dir({}))).toEqual({ size: 0, modified: 0 });
  });

  test('the memo is keyed by node and holds each folder once', () => {
    const inner = dir({ b: file(7, 900) });
    const node = dir({ a: file(5, 100), sub: inner });
    const memo = new Map();
    nodeTotals(node, memo);
    expect(memo.get(node)).toEqual({ size: 12, modified: 900 });
    expect(memo.get(inner)).toEqual({ size: 7, modified: 900 });
  });

  test('a memoised node is not walked again', () => {
    const inner = dir({ b: file(7, 900) });
    const memo = new Map([[inner, { size: 1000, modified: 2000 }]]);
    expect(nodeTotals(dir({ sub: inner }), memo)).toEqual({ size: 1000, modified: 2000 });
  });

  test('does not mutate the node', () => {
    const node = dir({ a: file(5, 100) });
    const before = JSON.stringify(node);
    nodeTotals(node);
    expect(JSON.stringify(node)).toBe(before);
  });
});

