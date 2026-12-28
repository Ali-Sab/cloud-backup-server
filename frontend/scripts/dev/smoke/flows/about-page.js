'use strict';

// The About tab and the application menu: version, links, the log, the update
// check, a menu item with no window open, and About when signed out.
//
// The menu cannot be opened under xvfb. The flow clicks the real menu item
// through HARNESS_TRAY_PROBE. A stand-in records each URL and shown file.

const fs = require('fs');
const path = require('path');
const { TOKEN } = require('../../consts');
const { version } = require('../../../../package.json');

const HOME = 'https://github.com/Ali-Sab/cloud-backup-server';
const selected = (name) => `(() => {
  const tab = document.getElementById('settings-tab-${name}');
  return !!tab && tab.getAttribute('aria-selected') === 'true'
    && !document.getElementById('settings').classList.contains('hidden');
})()`;
const VERSION_SHOWN = `(() => {
  const el = document.getElementById('about-version');
  return !!el && el.textContent === ${JSON.stringify('Version ' + version)};
})()`;

/** Asks the harness to run one probe action, and waits until it ran. */
async function probe(t, action, nonce, label) {
  fs.writeFileSync(path.join(t.root, 'tray-probe.json'), JSON.stringify({ action, nonce, label }));
  const result = await t.waitFor(() => {
    try {
      const read = JSON.parse(fs.readFileSync(path.join(t.root, 'tray-probe-result.json'), 'utf8'));
      return read.nonce === String(nonce) ? read : null;
    } catch {
      return null;
    }
  }, 'the harness to run the probe ' + (label || action), 15000);
  if (!result.done) t.fail('the harness could not run ' + (label || action));
}

function lines(t, name) {
  try {
    return fs.readFileSync(path.join(t.root, name), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Waits for one more line in the stand-in's log and returns it. */
async function nextLine(t, name, click) {
  const before = lines(t, name).length;
  await t.click(click);
  await t.waitFor(() => lines(t, name).length > before, 'a new line in ' + name, 10000);
  return lines(t, name)[before];
}

module.exports = {
  name: 'about-page',
  env: { HARNESS_TRAY_PROBE: '1', HARNESS_FAKE_UPDATER: '1' },
  keepAlive: true,
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");

    // 1. The menu opens About with the version.
    await probe(t, 'menu', 1, 'About Cloud Backup');
    await t.wait(selected('about'));
    await t.wait(VERSION_SHOWN);
    await t.wait("document.getElementById('about-source-hint').textContent === 'github.com/Ali-Sab/cloud-backup-server'");
    await t.shot('about-page');

    // 2. The links are built in main.
    const source = await nextLine(t, 'opened-links.log', '#about-link-source');
    if (source !== HOME) t.fail('the source link opened ' + JSON.stringify(source));
    const issues = await nextLine(t, 'opened-links.log', '#about-link-issues');
    const prefix = `${HOME}/issues/new?body=Cloud%20Backup%20${version}%2C%20Linux%2C%20`;
    if (!issues.startsWith(prefix)) t.fail('the report link opened ' + JSON.stringify(issues));

    // 3. Show log gives the log file, which holds no token and no path.
    const shown = await nextLine(t, 'shown-items.log', '#about-show-log');
    if (!shown.endsWith(path.join('userdata', 'logs', 'main.log'))) {
      t.fail('Show log showed ' + JSON.stringify(shown));
    }
    const log = fs.readFileSync(shown, 'utf8');
    if (!log.includes('INFO start version=')) t.fail('the log has no start line: ' + log);
    if (log.includes(TOKEN) || log.includes(t.root)) t.fail('the log holds a token or a path: ' + log);

    // 4. Check for Updates checks once.
    await probe(t, 'menu', 2, 'Check for Updates…');
    await t.wait("document.getElementById('update-status').textContent === 'Version 9.9.9 is ready to download.'");
    const checks = JSON.parse(fs.readFileSync(path.join(t.root, 'update-checks.json'), 'utf8')).count;
    if (checks !== 1) t.fail('expected 1 check, saw ' + checks);
    const notes = await nextLine(t, 'opened-links.log', '#update-notes-btn');
    if (notes !== HOME + '/releases/tag/v9.9.9') t.fail("What's new opened " + JSON.stringify(notes));

    // 5. Settings in the menu selects General.
    await probe(t, 'menu', 3, 'Settings…');
    await t.wait(selected('general'));

    // 6. With no window, the menu item makes one that opens on About.
    await probe(t, 'close', 4);
    await t.waitFor(async () => {
      const targets = await t.pageTargets();
      return !targets.some((target) => target.type === 'page');
    }, 'the page target to close', 20000);
    await probe(t, 'menu', 5, 'About Cloud Backup');
    await t.waitFor(async () => {
      try {
        await t.reconnect();
        return await t.wait(selected('about'), 1000) ? true : null;
      } catch {
        return null;
      }
    }, 'the new window to open on About', 15000);

    // 7. Signed out, About offers no update, and Back gives the sign-in card.
    const visible = (id) => `(() => {
      const el = document.getElementById('${id}');
      return !!el && el.getClientRects().length > 0;
    })()`;
    await t.click('#settings-close-btn');
    await t.wait("document.querySelector('.folder-card')");
    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-signout');
    await t.wait(visible('sign-in-btn'));
    await probe(t, 'menu', 6, 'About Cloud Backup');
    await t.wait(selected('about'));
    await t.wait("document.getElementById('update-status').textContent === 'Sign in to check for updates.'");
    if (await t.eval(visible('update-action-btn'))) t.fail('an update button shows when signed out');
    await t.shot('about-page-signed-out');
    await t.click('#settings-close-btn');
    await t.wait(visible('sign-in-btn'));
  },
};
