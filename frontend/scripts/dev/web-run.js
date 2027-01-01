'use strict';

// Web page harness: a plain browser window on the shipping web page files, served
// by the fake server. A session cookie stands in for sign-in. No live server.
//
// Run it with `xvfb-run -a npx electron scripts/dev/web-run.js` from frontend/.

const path = require('path');
const { app, BrowserWindow, nativeImage, session } = require('electron');
const { bootstrap } = require('./bootstrap');
const { createFakeServer } = require('./fake-server');
const { TOKEN, SUBJECT, ACCOUNT_ID } = require('./consts');

const { root } = bootstrap(app, path.join(__dirname, '.harness', 'web'));

/** A flat colour image. */
function bitmap(width, height, bgr) {
  return nativeImage.createFromBitmap(
    Buffer.alloc(width * height * 4, Buffer.from([...bgr, 255])),
    { width, height },
  );
}

/** A short H.264 MP4 that this Chromium records, so that the repo holds no binary fixture. */
async function recordClip(win) {
  const code = `(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const context = canvas.getContext('2d');
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/mp4;codecs=avc1.42E01E' });
    const parts = [];
    recorder.ondataavailable = (e) => parts.push(e.data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start();
    for (let i = 0; i < 90; i += 1) {
      context.fillStyle = 'rgb(' + (i * 2) + ', 90, 90)';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await new Promise((resolve) => setTimeout(resolve, 33));
    }
    recorder.stop();
    await stopped;
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text);
  })()`;
  return Buffer.from(await win.webContents.executeJavaScript(code, true), 'base64');
}

function seed(fake, mp4) {
  if (process.env.HARNESS_RELEASE === '1') {
    fake.setRelease({
      version: '9.9.9',
      files: [
        { platform: 'windows', name: 'CloudBackup-9.9.9-win-setup.exe', data: Buffer.from('fake windows installer') },
        { platform: 'mac', name: 'CloudBackup-9.9.9-mac.dmg', data: Buffer.from('fake mac installer') },
      ],
    });
  }
  const folder = fake.addFolder('Phone photos');
  const add = (name, data) => fake.addVersion(folder.id, '2026-11/' + name, data);
  add('IMG_0001.JPG', bitmap(1200, 900, [180, 120, 60]).toJPEG(85));
  add('IMG_0002.JPG', bitmap(600, 800, [60, 160, 90]).toJPEG(85));
  add('IMG_0002.JPG', bitmap(900, 1200, [70, 90, 190]).toJPEG(85));
  add('IMG_0003.PNG', bitmap(800, 600, [150, 80, 150]).toPNG());
  add('IMG_0004.jpg', Buffer.from('<!doctype html><script>window.__pwned=1;document.title="pwned"</script>'));
  add('IMG_0005.jpg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="window.__pwned=1"/>'));
  add('IMG_0006.HEIC', Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heicnot a real picture', 'latin1'));
  const small = bitmap(64, 48, [90, 90, 90]).toJPEG(85);
  for (let i = 100; i <= 139; i += 1) add('IMG_0' + i + '.JPG', small);
  add('notes.txt', Buffer.from('Notes from the phone.\n'));
  // A folder with one photo.
  fake.addVersion(folder.id, '2026-10/IMG_0900.JPG', small);

  // Videos and Live Photos.
  const mov = Buffer.from(mp4);
  mov.write('qt  ', 8, 'latin1');
  const broken = Buffer.from('\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  not a real video', 'latin1');
  const still = bitmap(640, 480, [60, 120, 180]).toJPEG(85);
  const media = (name, data) => fake.addVersion(folder.id, '2026-12/' + name, data);
  media('IMG_0201.JPG', still);
  media('Live/IMG_0201.JPG.MOV', mov);
  media('IMG_0202.JPG', still);
  media('Live/IMG_0202.MOV', mov);
  media('IMG_0203.JPG', still);
  media('IMG_0204.JPG', still);
  media('Live/IMG_0204.JPG.MOV', broken);
  // Chromium cannot show HEIC: a photo that fails to show and has a good clip.
  const heic = Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heicnot a real picture', 'latin1');
  media('IMG_0205.HEIC', heic);
  media('Live/IMG_0205.HEIC.MOV', mov);
  // The same, with a clip that cannot play.
  media('IMG_0206.HEIC', heic);
  media('Live/IMG_0206.HEIC.MOV', broken);
  media('VID_0001.MOV', mov);
  media('VID_0002.MP4', mp4);
  media('VID_0003.MOV', broken);
  media('VID_0004.mp4', Buffer.from('<!doctype html><script>window.__pwned=1;document.title="pwned"</script>'));

  // Day folders, for the sort order and the type lists. Times are local.
  const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
  const camera = fake.addFolder('Camera');
  const addAt = (name, data, mtime) => fake.addVersion(camera.id, name, data, { mtime_ms: mtime });
  addAt('2026-01-05/IMG_0001.JPG', still, at(2026, 1, 5, 11));
  // The date of the folder wins over this file time.
  addAt('2026-01-05/IMG_0002.JPG', still, at(2026, 4, 20));
  addAt('2026-01-05/Live/IMG_0001.JPG.MOV', mov, at(2026, 1, 5, 11));
  addAt('2026-01-05/Live/IMG_0099.MOV', mov, at(2026, 1, 5, 9));
  addAt('2026-02-10/IMG_0003.JPG', still, at(2026, 2, 10));
  // Equal times: the number in the name gives the order.
  addAt('2026-02-10/BURST_2.JPG', still, at(2026, 2, 10, 8));
  addAt('2026-02-10/BURST_10.JPG', still, at(2026, 2, 10, 8));
  fake.markFileMissing('2026-02-10/BURST_2.JPG', camera.id);
  addAt('2026-02-10/Live/IMG_0003.MOV', mov, at(2026, 2, 10));
  addAt('2026-02-10/Video/VID_0001.MOV', mov, at(2026, 2, 10));
  addAt('2026-03-15/IMG_0004.JPG', still, at(2026, 3, 15, 12));
  addAt('2026-03-15/IMG_0005.JPG', still, at(2026, 3, 15, 11));
  addAt('2026-03-15/Live/IMG_0004.JPG.MOV', mov, at(2026, 3, 15, 12));
  addAt('2026-03-15/VID_0002.MP4', mp4, at(2026, 3, 15, 10));
  addAt('Extras/notes.txt', Buffer.from('x\n'), at(2026, 1, 1));
  addAt('old.png', bitmap(64, 48, [90, 90, 90]).toPNG(), at(2025, 6, 1));
  // For web-day-browse: a second day in January with a name after the date, a text file
  // and a subfolder inside a day, a folder with one month, and an undated folder whose
  // time order is not its name order.
  if (process.env.HARNESS_DAY_EXTRAS === '1') {
    addAt('2026-01-20 Snow walk/IMG_0300.JPG', still, at(2026, 1, 20, 10));
    addAt('2026-01-20 Snow walk/IMG_0301.JPG', still, at(2026, 1, 20, 11));
    addAt('2026-03-15/notes.txt', Buffer.from('x\n'), at(2026, 3, 15, 13));
    addAt('2026-03-15/Edits/crop.jpg', still, at(2026, 3, 15, 14));
    const trip = fake.addFolder('Trip');
    const addTrip = (name, mtime) => fake.addVersion(trip.id, name, still, { mtime_ms: mtime });
    addTrip('2026-05-01/a.jpg', at(2026, 5, 1));
    addTrip('Scans/a.jpg', at(2024, 1, 1));
    addTrip('Scans/b.jpg', at(2024, 1, 2));
  }
  const papers = fake.addFolder('Papers');
  fake.addVersion(papers.id, 'a.txt', Buffer.from('x\n'));
  // The three states of the folders page: a check three days ago (Phone photos), never
  // used, and a last upload ten days ago. The other folders have a recent upload only.
  const tenDaysAgo = Date.now() - 10 * 86_400_000;
  fake.markChecked(folder.id, Date.now() - 3 * 86_400_000);
  fake.addFolder('Never used');
  const old = fake.addFolder('Old');
  fake.addVersion(old.id, 'old.txt', Buffer.from('x\n'), { created_at: tenDaysAgo, mtime_ms: tenDaysAgo });
  // A missing file that is not a photo, for the list of files not on the computer.
  if (process.env.HARNESS_STATUS_EXTRAS === '1') {
    fake.markFileMissing('Extras/notes.txt', camera.id);
    // Missing dirs, which the badge and the list leave out.
    fake.addDirMissing('Gone', camera.id);
    fake.addDirMissing('Gone', papers.id);
    fake.markFileMissing('old.txt', old.id);
  }
  // Names with quotes, for the typed confirm: one straight, one curly.
  if (process.env.HARNESS_QUOTE_FOLDERS === '1') {
    fake.addFolder('Mum\'s "old" files');
    fake.addFolder('Dad\u2019s files');
  }
  // For web-delete-warning: who sent each version decides the warning.
  if (process.env.HARNESS_DELETE_WARNINGS === '1') {
    const warnings = fake.addFolder('Warnings');
    const addVersion = (name, text, extra) => fake.addVersion(warnings.id, name, Buffer.from(text), extra);
    const phone = { device_name: 'phone import' };
    addVersion('phone.txt', 'one\n', phone);
    addVersion('phone.txt', 'two\n', phone);
    addVersion('mixed.txt', 'one\n');
    addVersion('mixed.txt', 'two\n', phone);
    addVersion('computer.txt', 'one\n');
    addVersion('gone.txt', 'one\n');
    fake.markFileMissing('gone.txt', warnings.id);
  }
  // For web-version-checklist: many versions, a one-version file, a file where every version is selected,
  // a failed second delete, and a missing file
  if (process.env.HARNESS_VERSIONS_CHECKLIST === '1') {
    const checklist = fake.addFolder('Versions');
    const addVersions = (name, texts) => texts.forEach((t) => fake.addVersion(checklist.id, name, Buffer.from(t)));
    addVersions('many.txt', ['m1\n', 'm2\n', 'm3\n', 'm4\n', 'm5\n']);
    addVersions('single.txt', ['only\n']);
    addVersions('allsel.txt', ['a1\n', 'a2\n']);
    addVersions('partial.txt', ['p1\n', 'p2\n', 'p3\n']);
    addVersions('missing.txt', ['x1\n', 'x2\n']);
    fake.markFileMissing('missing.txt', checklist.id);
  }
}

async function main() {
  await app.whenReady();
  const fake = createFakeServer({
    accountId: ACCOUNT_ID, subject: SUBJECT, token: TOKEN,
    scenarioFile: path.join(root, 'scenario.json'),
  });
  const win = new BrowserWindow({ width: 1280, height: 900 });
  await win.loadURL('about:blank');
  seed(fake, await recordClip(win));
  const port = await fake.listen();
  const base = 'http://127.0.0.1:' + port;
  await session.defaultSession.cookies.set({
    url: base + '/backup/', name: 'cb_session', value: TOKEN, path: '/backup/',
    httpOnly: true, sameSite: 'lax',
  });
  await win.loadURL(base + '/backup/');
  console.log('[harness] fake server on ' + base);
  console.log('[harness] ready (web)');
}

app.on('window-all-closed', () => app.quit());

main().catch((err) => {
  console.error('[harness] failed:', err);
  app.quit();
});
