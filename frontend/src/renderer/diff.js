/**
 * The pure capped line diff used by the version compare modal.
 * No DOM, no IPC: diffLines(oldLines, newLines) -> { rows, truncated }.
 */

'use strict';

const TRUNCATE_AFTER = 1500;

/** @param {string[]} oldLines  lines of the older version
 *  @param {string[]} newLines  lines of the newer version
 *  @returns {{rows:Array<{type:'ctx'|'del'|'add', a:number|null, b:number|null, text:string}>,
 *            truncated:boolean}} */
function diffLines(oldLines, newLines) {
  const rows = [];

  // Trim the common prefix and suffix before any table is built.
  let start = 0;
  const shortest = Math.min(oldLines.length, newLines.length);
  while (start < shortest && oldLines[start] === newLines[start]) start++;

  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start
    && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld--;
    endNew--;
  }

  for (let i = 0; i < start; i++) {
    rows.push({ type: 'ctx', a: i + 1, b: i + 1, text: oldLines[i] });
  }

  const oldMiddle = oldLines.slice(start, endOld);
  const newMiddle = newLines.slice(start, endNew);

  let truncated = false;
  if (oldMiddle.length > TRUNCATE_AFTER || newMiddle.length > TRUNCATE_AFTER) {
    // Too large for a table: show the whole middle as one del block then one add block.
    truncated = true;
    for (let i = 0; i < oldMiddle.length; i++) {
      rows.push({ type: 'del', a: start + i + 1, b: null, text: oldMiddle[i] });
    }
    for (let j = 0; j < newMiddle.length; j++) {
      rows.push({ type: 'add', a: null, b: start + j + 1, text: newMiddle[j] });
    }
  } else {
    appendLcsRows(rows, oldMiddle, newMiddle, start);
  }

  const suffixLength = oldLines.length - endOld;
  for (let k = 0; k < suffixLength; k++) {
    rows.push({
      type: 'ctx', a: endOld + k + 1, b: endNew + k + 1, text: oldLines[endOld + k],
    });
  }

  return { rows, truncated };
}

function appendLcsRows(rows, oldMiddle, newMiddle, offset) {
  const n = oldMiddle.length;
  const m = newMiddle.length;
  if (n === 0 && m === 0) return;

  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = oldMiddle[i] === newMiddle[j]
        ? table[(i + 1) * width + (j + 1)] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldMiddle[i] === newMiddle[j]) {
      rows.push({
        type: 'ctx', a: offset + i + 1, b: offset + j + 1, text: oldMiddle[i],
      });
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      rows.push({ type: 'del', a: offset + i + 1, b: null, text: oldMiddle[i] });
      i++;
    } else {
      rows.push({ type: 'add', a: null, b: offset + j + 1, text: newMiddle[j] });
      j++;
    }
  }
  while (i < n) {
    rows.push({ type: 'del', a: offset + i + 1, b: null, text: oldMiddle[i] });
    i++;
  }
  while (j < m) {
    rows.push({ type: 'add', a: null, b: offset + j + 1, text: newMiddle[j] });
    j++;
  }
}

if (typeof module !== 'undefined') module.exports = { diffLines };
else if (typeof window !== 'undefined') window.Diff = { diffLines };
