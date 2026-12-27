'use strict';

// Selectors and words of the web page, shared by the web flows.

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];
const js = (value) => JSON.stringify(value);
const pad = (n) => String(n).padStart(2, '0');

function parts(key) {
  const [y, m, d] = key.slice(0, 10).split('-').map(Number);
  return { y, m, d, w: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
}
const weekday = (key) => WEEKDAYS[parts(key).w];
const dayLong = (key) => { const p = parts(key); return `${WEEKDAYS[p.w]} ${p.d} ${MONTHS[p.m - 1]} ${p.y}`; };
const dayShort = (key) => { const p = parts(key); return `${WEEKDAYS[p.w].slice(0, 3)} ${p.d} ${MONTHS[p.m - 1].slice(0, 3)} ${p.y}`; };
const dayTitle = (name) => { const rest = name.slice(10).trim(); return dayLong(name) + (rest ? ' \u00b7 ' + rest : ''); };
const monthLong = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const monthShort = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1].slice(0, 3)} ${key.slice(0, 4)}`;
const localKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dateTime = (ms) => {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const H1 = "(document.querySelector('#view h1') || {}).textContent";
const STATE_TITLE = "(document.querySelector('#view .state-title') || {}).textContent";
const BANNER = "(document.querySelector('#view .banner p') || {}).textContent";
const TOAST = "(document.querySelector('#toast .tmsg') || {}).textContent";
const DIALOG_OPEN = "document.getElementById('dialog').open";
const ROW_NAMES = "Array.from(document.querySelectorAll('#view .drow a.rowlink')).map((a) => a.textContent)";
/** A day row by its folder name, any other row by its link text. */
const ENTRIES = "Array.from(document.querySelectorAll('#view .drow')).map((r) => r.getAttribute('data-day') || r.querySelector('a.rowlink').textContent)";
const SORT = "Array.from(document.querySelectorAll('#view select[data-sort]')).find((s) => s.getClientRects().length > 0)";

/** The first visible link with this text. */
const linkJs = (name) => `Array.from(document.querySelectorAll('#view a'))
  .find((a) => a.textContent === ${js(name)} && a.getClientRects().length > 0)`;
const dayLinkJs = (name) => `document.querySelector('#view .drow[data-day=${js(name)}] a.rowlink')`;
const buttonJs = (text) => `Array.from(document.querySelectorAll('#view button')).find((b) => b.textContent === ${js(text)})`;

async function click(t, expression) {
  await t.wait(expression);
  await t.eval(`(${expression}).click(); true`);
}
const open = (t, name) => click(t, linkJs(name));
const openDay = (t, name) => click(t, dayLinkJs(name));
/** The parent in the breadcrumb: the back link on a phone, the last path link on a desktop. */
const CRUMB = "Array.from(document.querySelectorAll('#view .crumbs a')).filter((a) => a.getClientRects().length > 0).pop()";
const up = (t) => click(t, CRUMB);

async function setSort(t, value) {
  await t.wait(SORT);
  await t.eval(`(() => { const s = ${SORT}; s.value = ${js(value)}; s.dispatchEvent(new Event('change')); return true; })()`);
}

module.exports = {
  js, weekday, dayLong, dayShort, dayTitle, monthLong, monthShort, localKey, dateTime,
  H1, STATE_TITLE, BANNER, TOAST, DIALOG_OPEN, ROW_NAMES, ENTRIES, SORT, CRUMB,
  linkJs, dayLinkJs, buttonJs, click, open, openDay, up, setSort,
};
