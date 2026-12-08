'use strict';

// Checks the version-history layout, and fails when it regresses.
//
// It opens the metadata of `versions.txt`, which the harness seeds with twelve
// versions (v1..v12, one with no device name). It then measures every row and
// requires:
//   - every date starts at the same x (the reported defect);
//   - the actions row starts below that row's facts (own line, not beside them);
//   - the actions stay inside the list on the right;
//   - the seed can discriminate: one- and two-digit badges must be different
//     widths, or the date check could pass on a broken layout by accident.
//
// `node scripts/dev/drive.js run scripts/dev/steps/ui-alignment.js`

module.exports = [
  { wait: "document.querySelector('.folder-card')" },
  { click: '.folder-card .open-folder-btn' },
  { wait: "document.querySelector('#file-list li')" },
  { sleep: 400 },
  { eval: `(() => {
      const row = Array.from(document.querySelectorAll('#file-list li'))
        .find((li) => li.textContent.includes('versions.txt'));
      if (!row) throw new Error('no versions.txt row');
      const info = row.querySelector('.file-info-btn');
      if (!info) throw new Error('no details button on versions.txt');
      info.click();
      return true;
    })()` },
  { wait: "document.querySelector('#metadata-modal')" },
  { wait: "document.querySelector('.backup-history-list .version-badge')" },
  { sleep: 300 },
  { eval: `(() => {
      const list = document.querySelector('.backup-history-list');
      if (!list) throw new Error('no version history list');
      const listRight = list.getBoundingClientRect().right;

      const items = Array.from(list.querySelectorAll('.backup-history-item'))
        .filter((li) => li.querySelector('.version-badge'));
      if (!items.length) throw new Error('no version rows with a badge');

      // Descendant lookups keep this a measurement of the layout, not of the
      // current DOM shape, so a regression fails the assertions below instead
      // of a selector.
      const measured = items.map((li) => {
        const badgeEl = li.querySelector('.version-badge');
        const dateEl = li.querySelector('.backup-history-item-date');
        const actionsEl = li.querySelector('.version-actions');
        if (!dateEl || !actionsEl) throw new Error('a version row has no date or actions');
        const facts = Array.from(li.querySelectorAll(
          '.version-badge, .backup-history-item-date, .backup-history-item-size,'
          + ' .version-device, .version-provenance'));
        const badgeText = badgeEl.textContent.trim();
        return {
          badgeText,
          badge: Math.round(badgeEl.getBoundingClientRect().width * 10) / 10,
          dateLeft: Math.round(dateEl.getBoundingClientRect().left * 10) / 10,
          factsBottom: Math.round(Math.max(...facts.map(
            (el) => el.getBoundingClientRect().bottom)) * 10) / 10,
          actionsTop: Math.round(actionsEl.getBoundingClientRect().top * 10) / 10,
          actionsRight: Math.round(actionsEl.getBoundingClientRect().right * 10) / 10,
        };
      });

      // Guard first: if the seed cannot tell one-digit from two-digit badges,
      // the date check below has no power and must fail loudly.
      const single = measured.filter((r) => /^v\\d$/.test(r.badgeText));
      const double = measured.filter((r) => /^v\\d{2,}$/.test(r.badgeText));
      if (!single.length || !double.length) {
        throw new Error('seed cannot discriminate: need one- and two-digit badges, got '
          + measured.map((r) => r.badgeText).join(', '));
      }
      const widestSingle = Math.max(...single.map((r) => r.badge));
      const narrowestDouble = Math.min(...double.map((r) => r.badge));
      if (!(widestSingle < narrowestDouble)) {
        throw new Error('seed cannot discriminate: two-digit badge is not wider ('
          + widestSingle + ' >= ' + narrowestDouble + ')');
      }

      const dateLefts = measured.map((r) => r.dateLeft);
      const minDate = Math.min(...dateLefts);
      const maxDate = Math.max(...dateLefts);
      if (maxDate - minDate > 0.5) {
        throw new Error('date column drifts: lefts ' + dateLefts.join(', '));
      }

      measured.forEach((r) => {
        if (!(r.actionsTop > r.factsBottom)) {
          throw new Error(r.badgeText + ': actions top ' + r.actionsTop
            + ' is not below facts bottom ' + r.factsBottom);
        }
      });

      measured.forEach((r) => {
        if (r.actionsRight > listRight + 0.5) {
          throw new Error(r.badgeText + ': actions right ' + r.actionsRight
            + ' exceeds list right ' + listRight);
        }
      });

      return {
        rows: measured.map((r) => ({
          badge: r.badge,
          dateLeft: r.dateLeft,
          factsBottom: r.factsBottom,
          actionsTop: r.actionsTop,
          actionsRight: r.actionsRight,
        })),
        listRight: Math.round(listRight * 10) / 10,
      };
    })()` },
  { shot: '/tmp/opencode/harness-ui-alignment.png' },
];
