'use strict';

// UI-DR-18: the two mouse-only controls become keyboard operable — the
// file browser's folder name opens its folder from Enter, and the Activity
// time cell toggles from Space and Enter. The keys are real CDP input
// events, and each control is focused first and must show the DR-16 ring.
// The click behaviour is pinned by the existing activity-log flow and
// Jest A5b, and the folder name's click by Jest S5.

module.exports = {
  name: 'keyboard-controls',

  async run(t) {
    // --- File browser: the folder name is a real tab stop with a visible
    // ring, and Enter opens the folder.
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();
    await t.openFolderCard(folderId);
    await t.waitRow('notes');
    // The directory render comes first; loadBackupStatuses then re-renders the
    // list once. Wait for that settled render, or the focused span is replaced
    // between the focus assert and the key press and the key goes to the body.
    await t.waitRowStatus('notes', 'done');

    const notesName = `(${t.rowJs('notes')}).querySelector('.file-name.folder-link')`;
    const active = (js) => `(() => {
      const el = ${js};
      return !!el && el.isConnected && document.activeElement === el;
    })()`;
    await t.focusKeyboardControl(notesName, 'the notes folder name');
    await t.wait(active(notesName));
    await t.shot('keyboard-folder-name-focus');

    await t.pressKey('Enter');
    // The view moved into notes: the breadcrumb names it and todo.md is a
    // VISIBLE row. rowJs matches rows inside a collapsed .tree-children too
    // (they are in the DOM from the first render), so the visibility check
    // — the same one file-status-words uses — is what makes the second
    // clause honest.
    await t.wait(`(() => {
      const segs = Array.from(document.querySelectorAll('#breadcrumb .breadcrumb-seg'));
      const row = ${t.rowJs('todo.md')};
      return segs.some((s) => s.textContent === 'notes') && !!row && !row.closest('.tree-children.hidden');
    })()`);

    // --- Activity: the time cell is a real tab stop with a visible ring,
    // and Space then Enter round-trip the toggle. The relative form is
    // recomputed, so only the departure from the absolute form is pinned.
    await t.click('#history-nav-btn');
    await t.wait("document.querySelector('#history-list .history-item:not(.skeleton-row)')");
    const timeEl = `(${t.historyRowJs('server only.txt')}).querySelector('.history-item-time')`;
    await t.focusKeyboardControl(timeEl, 'the server only.txt time cell');
    await t.wait(active(timeEl));
    await t.shot('keyboard-activity-time-focus');

    await t.pressKey(' ');
    await t.wait(`(() => {
      const el = ${timeEl};
      return el.textContent === el.getAttribute('title');
    })()`);
    const absolute = await t.eval(`(${timeEl}).textContent`);

    await t.wait(active(timeEl));
    await t.pressKey('Enter');
    await t.wait(`(() => {
      const el = ${timeEl};
      return el.textContent !== ${JSON.stringify(absolute)};
    })()`);
  },
};
