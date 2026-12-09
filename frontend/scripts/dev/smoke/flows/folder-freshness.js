'use strict';

// Folder freshness bar: the 4 px strip at the bottom of a folder card states
// the backup age in colour alone. Every state it derives must carry a word
// (role="img" plus an aria-label shared with the dot title), the word must
// follow the age only — the missing state owns the dot, not the bar — and
// the hover title must be that word, not a percentage. Documents seeds
// fresh, Projects never-backed-up, and HARNESS_AGED_FOLDER puts Notebook
// three days back so the amber word is driven too. Every wait is a poll.

const DAY = 24 * 60 * 60 * 1000;

/** The card's bar state in one eval: attributes, geometry, fill, dot title. */
function barJs(t, folderId) {
  return `(() => {
    const card = ${t.cardJs(folderId)};
    const bar = card && card.querySelector('.folder-freshness-bar');
    if (!bar) return null;
    const fill = bar.querySelector('.folder-freshness-fill');
    const dot = card.querySelector('.folder-health-dot');
    return {
      role: bar.getAttribute('role'),
      label: bar.getAttribute('aria-label'),
      title: bar.getAttribute('title'),
      height: getComputedStyle(bar).height,
      lastChild: card.lastElementChild === bar,
      fillClass: fill ? fill.className : null,
      fillWidth: fill ? fill.style.width : null,
      dotTitle: dot ? dot.title : null,
    };
  })()`;
}

async function barState(t, folderId) {
  const state = await t.eval(barJs(t, folderId));
  if (!state) t.fail('no freshness bar in the folder ' + folderId + ' card');
  return state;
}

module.exports = {
  name: 'folder-freshness',
  env: { HARNESS_THIRD_FOLDER: '1', HARNESS_AGED_FOLDER: '1' },
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelectorAll('.folder-card').length === 3");
    const docsId = await t.folderId();
    const projectsId = await t.secondFolderId();
    const notebookId = await t.thirdFolderId();

    // (a) Documents: seeded moments ago, so the bar words the fresh state —
    // even though the seeded missing dir makes the dot say the missing word.
    const docs = await t.folder(docsId);
    if (!(docs.missing_count >= 1)) {
      t.fail('expected the seeded missing dir, got missing_count ' + docs.missing_count);
    }
    const docsBar = await barState(t, docsId);
    if (docsBar.role !== 'img') {
      t.fail('Documents bar role is ' + JSON.stringify(docsBar.role) + ', expected "img"');
    }
    if (docsBar.label !== 'Backed up recently') {
      t.fail('Documents bar label is ' + JSON.stringify(docsBar.label)
        + ', expected "Backed up recently"');
    }
    if (docsBar.title !== docsBar.label) {
      t.fail('Documents bar title is ' + JSON.stringify(docsBar.title)
        + ', expected the same word as the label (the percent tooltip is gone)');
    }
    if (!String(docsBar.fillClass).includes('health-green')) {
      t.fail('Documents fill class is ' + JSON.stringify(docsBar.fillClass) + ', expected health-green');
    }
    const docsPct = parseFloat(docsBar.fillWidth);
    if (!(docsPct > 90)) {
      t.fail('Documents fill width is ' + docsBar.fillWidth + ', expected > 90% (seeded moments ago)');
    }
    const missingWord = docs.missing_count + ' item'
      + (docs.missing_count === 1 ? '' : 's') + ' missing on this PC';
    if (docsBar.dotTitle !== missingWord) {
      t.fail('Documents dot title is ' + JSON.stringify(docsBar.dotTitle)
        + ', expected ' + JSON.stringify(missingWord)
        + ' — the bar word must stay age-only');
    }
    // The strip keeps its place: 4 px, the card's last child.
    if (docsBar.height !== '4px') {
      t.fail('Documents bar height is ' + JSON.stringify(docsBar.height) + ', expected "4px"');
    }
    if (!docsBar.lastChild) {
      t.fail('the freshness bar is not the card\'s last child');
    }

    // (b) Projects: never backed up — the red word on an empty track.
    const projects = await t.folder(projectsId);
    if (projects.last_backup_at !== null) {
      t.fail('Projects last_backup_at is ' + projects.last_backup_at + ', expected null');
    }
    const projectsBar = await barState(t, projectsId);
    if (projectsBar.label !== 'Never backed up') {
      t.fail('Projects bar label is ' + JSON.stringify(projectsBar.label)
        + ', expected "Never backed up"');
    }
    if (projectsBar.title !== 'Never backed up') {
      t.fail('Projects bar title is ' + JSON.stringify(projectsBar.title)
        + ', expected "Never backed up"');
    }
    if (!String(projectsBar.fillClass).includes('health-red')) {
      t.fail('Projects fill class is ' + JSON.stringify(projectsBar.fillClass) + ', expected health-red');
    }
    if (projectsBar.fillWidth !== '0%') {
      t.fail('Projects fill width is ' + JSON.stringify(projectsBar.fillWidth)
        + ', expected "0%" (never backed up paints no fill)');
    }

    // (c) Notebook: the aged seed puts the last backup three days back.
    const notebook = await t.folder(notebookId);
    // The seed's premise: a server-only file with auto-backup off is not
    // scanned at boot, so the aged folder is not reported missing.
    if (notebook.missing_count !== 0) {
      t.fail('the aged Notebook file was reported missing (' + notebook.missing_count + ')');
    }
    const ageMs = Date.now() - notebook.last_backup_at;
    if (!(ageMs > 2 * DAY && ageMs < 4 * DAY)) {
      t.fail('Notebook last_backup_at is ' + ageMs + ' ms old, expected about 3 days');
    }
    const notebookBar = await barState(t, notebookId);
    if (notebookBar.label !== 'Backup is more than 24 hours old') {
      t.fail('Notebook bar label is ' + JSON.stringify(notebookBar.label)
        + ', expected "Backup is more than 24 hours old"');
    }
    if (notebookBar.title !== notebookBar.label) {
      t.fail('Notebook bar title is ' + JSON.stringify(notebookBar.title)
        + ', expected the same word as the label');
    }
    if (!String(notebookBar.fillClass).includes('health-amber')) {
      t.fail('Notebook fill class is ' + JSON.stringify(notebookBar.fillClass) + ', expected health-amber');
    }
    const notebookPct = parseFloat(notebookBar.fillWidth);
    if (!(notebookPct > 50 && notebookPct < 70)) {
      t.fail('Notebook fill width is ' + notebookBar.fillWidth
        + ', expected 50–70% for a backup about 3 days old');
    }

    await t.shot('freshness-labels');
  },
};
