'use strict';

// The web folders page offers the desktop app of the release that the server
// mirrors, with files and with no folder. web-run.js seeds release 9.9.9
// (HARNESS_RELEASE=1).

const { TOKEN } = require('../../consts');
const { js, STATE_TITLE } = require('../web-page');

const FILES = [
  { text: 'Download for Windows', name: 'CloudBackup-9.9.9-win-setup.exe', bytes: 'fake windows installer' },
  { text: 'Download for Mac', name: 'CloudBackup-9.9.9-mac.dmg', bytes: 'fake mac installer' },
];
const HREFS = FILES.map((f) => '/backup/api/releases/files/' + f.name);
const NOTE = 'The apps are not signed, so your computer may warn you. On a Mac, open the file and drag '
  + 'Cloud Backup to Applications. If macOS blocks it, open System Settings, Privacy & Security, and '
  + 'choose Open Anyway.';

const PANEL = "document.querySelector('#view .apppanel')";

/** What the panel shows. */
function panel(t) {
  return t.eval(`(() => {
    const p = ${PANEL};
    const title = document.getElementById(p.getAttribute('aria-labelledby'));
    return {
      count: document.querySelectorAll('#view .apppanel').length,
      title: title && title.textContent,
      paragraphs: Array.from(p.querySelectorAll('p')).map((e) => e.textContent),
      links: Array.from(p.querySelectorAll('a')).map((a) => ({
        text: a.textContent,
        href: a.getAttribute('href'),
        download: a.hasAttribute('download'),
        shown: a.getClientRects().length > 0,
      })),
    };
  })()`);
}

async function panelIs(t, where) {
  const got = await panel(t);
  if (got.count !== 1) t.fail(where + ': ' + got.count + ' app panels');
  if (got.title !== 'Desktop app') t.fail(where + ': the panel is labelled ' + js(got.title));
  const wanted = ['Version 9.9.9. Cloud Backup backs up folders on your computer.', NOTE];
  if (js(got.paragraphs) !== js(wanted)) t.fail(where + ': the panel reads ' + js(got.paragraphs));
  const hrefs = got.links.map((l) => l.href);
  if (js(hrefs) !== js(HREFS)) t.fail(where + ': the hrefs are ' + js(hrefs));
  const texts = got.links.map((l) => l.text);
  if (js(texts) !== js(FILES.map((f) => f.text))) t.fail(where + ': the links read ' + js(texts));
  if (!got.links.every((l) => l.download && l.shown)) t.fail(where + ': the links are ' + js(got.links));
}

module.exports = {
  name: 'web-app-download',
  web: true,
  env: { HARNESS_RELEASE: '1' },
  timeoutMs: 60000,

  async run(t) {
    await t.cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    // --- A folder page with folders.
    await t.wait(`!!(${PANEL}) && !!document.querySelector('#view .ledger')`);
    await panelIs(t, 'with folders');

    // --- The server agrees, and each link gives the seeded bytes.
    const latest = await t.api('GET', 'releases/latest');
    const release = latest.body && latest.body.release;
    if (latest.status !== 200 || !release || release.version !== '9.9.9') {
      t.fail('releases/latest answered ' + latest.status + ' ' + js(latest.body));
    }
    const listed = release.files.map((f) => [f.name, f.size]);
    if (js(listed) !== js(FILES.map((f) => [f.name, f.bytes.length]))) {
      t.fail('the server lists ' + js(listed));
    }
    for (let i = 0; i < FILES.length; i += 1) {
      const res = await fetch(t.apiBaseUrl + HREFS[i], { headers: { authorization: 'Bearer ' + TOKEN } });
      const text = await res.text();
      if (res.status !== 200 || text !== FILES[i].bytes) {
        t.fail(HREFS[i] + ' answered ' + res.status + ' ' + js(text));
      }
    }
    await t.eval(`${PANEL}.scrollIntoView({block: 'center', behavior: 'instant'}); true`);
    await t.shot('web-app-download');

    // --- The empty state has the panel too.
    const folders = await t.api('GET', 'folders');
    if (folders.status !== 200 || folders.body.folders.length === 0) t.fail('folders: ' + js(folders));
    for (const f of folders.body.folders) {
      const res = await fetch(t.apiBaseUrl + '/backup/api/folders/' + f.id, {
        method: 'DELETE',
        headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ confirm_name: f.name }),
      });
      if (res.status !== 200) t.fail('delete ' + f.name + ' answered ' + res.status);
    }
    await t.reload();
    await t.wait(`${STATE_TITLE} === 'No folders yet' && !!(${PANEL})`);
    await panelIs(t, 'with no folder');
    await t.eval(`${PANEL}.scrollIntoView({block: 'center', behavior: 'instant'}); true`);
    await t.shot('web-app-download-empty');
  },
};
