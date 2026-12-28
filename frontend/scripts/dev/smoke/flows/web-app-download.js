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
  + 'choose Open Anyway. On Windows, if you see "Windows protected your PC", choose More info, then Run anyway.';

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

const LINK = "document.getElementById('appLink')";

/** The header link is on screen, and the header does not overflow. */
async function linkShown(t, where) {
  await t.wait(`!${LINK}.hidden`);
  const got = await t.eval(`(() => {
    const r = ${LINK}.getBoundingClientRect();
    const out = document.getElementById('signoutBtn').getBoundingClientRect();
    const bar = document.getElementById('topbar').getBoundingClientRect();
    return { text: ${LINK}.textContent, width: r.width, inside: out.right <= bar.right,
      oneRow: Math.abs(r.top - out.top) < 2 };
  })()`);
  if (got.text !== 'Get the app' || !got.width || !got.inside || !got.oneRow) {
    t.fail(where + ': the header link is ' + js(got));
  }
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
    await linkShown(t, 'on Folders');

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

    // --- From a folder, the header link lands on the panel.
    await t.eval("document.querySelector('#view a.fname').click(); true");
    await t.wait("location.hash.startsWith('#/f/') && !document.querySelector('#view .apppanel')");
    // A load that starts on a folder shows the link without a visit to Folders.
    await t.reload();
    await t.wait(`location.hash.startsWith('#/f/') && !!document.querySelector('#view h1')`);
    await linkShown(t, 'on a folder');
    await t.eval(`${LINK}.click(); true`);
    await t.wait(`location.hash === '#/' && document.activeElement.id === 'appTitle'`);
    const box = await t.eval(`(() => {
      const r = document.activeElement.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: innerHeight };
    })()`);
    if (box.top < 0 || box.bottom > box.height) t.fail('the panel heading is out of view: ' + js(box));

    // --- No release: no header link and no panel.
    const stub = await t.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const real = window.fetch;
        window.fetch = (url, opts) => (String(url).endsWith('/releases/latest')
          ? Promise.resolve(new Response('{"release":null}', { status: 200 }))
          : real(url, opts));
        window.__noRelease = true;
      })()`,
    });
    await t.reload();
    await t.wait("window.__noRelease && !!document.querySelector('#view .ledger')");
    const none = await t.eval(`({
      link: ${LINK}.getClientRects().length,
      panel: !!${PANEL},
    })`);
    if (none.link || none.panel) t.fail('with no release: ' + js(none));
    await t.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: stub.identifier });
    await t.reload();
    await t.wait(`!window.__noRelease && !!(${PANEL})`);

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
