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

bootstrap(app, path.join(__dirname, '.harness', 'web'));

/** A flat colour image. */
function bitmap(width, height, bgr) {
  return nativeImage.createFromBitmap(
    Buffer.alloc(width * height * 4, Buffer.from([...bgr, 255])),
    { width, height },
  );
}

function seed(fake) {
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
}

async function main() {
  await app.whenReady();
  const fake = createFakeServer({ accountId: ACCOUNT_ID, subject: SUBJECT, token: TOKEN });
  seed(fake);
  const port = await fake.listen();
  const base = 'http://127.0.0.1:' + port;
  await session.defaultSession.cookies.set({
    url: base + '/backup/', name: 'cb_session', value: TOKEN, path: '/backup/',
    httpOnly: true, sameSite: 'lax',
  });
  const win = new BrowserWindow({ width: 1280, height: 900 });
  await win.loadURL(base + '/backup/');
  console.log('[harness] fake server on ' + base);
  console.log('[harness] ready (web)');
}

app.on('window-all-closed', () => app.quit());

main().catch((err) => {
  console.error('[harness] failed:', err);
  app.quit();
});
