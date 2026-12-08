'use strict';

// The icon geometry rules, shared by steps/icon-geometry.js and the smoke
// suite's icon check. A fixed-size button that inherits button padding can
// squeeze its SVG to zero width: the icon is still in the DOM, so DOM tests
// pass and nothing is drawn. These rules measure the rendered box instead.
//
// `iconProblems` is embedded into page code with `toString()`, so it must stay
// self-contained: no references outside its own body.

const ICON_SIZES = [14, 16, 20];

/** One icon's geometry problems, empty when it is well formed. */
function iconProblems(label, s, b, allowed) {
  const bad = [];
  if (!(s.width > 0) || !(s.height > 0)) {
    bad.push(label + ': icon is ' + s.width + 'x' + s.height);
    return bad;
  }
  if (Math.abs(s.width - s.height) > 0.5) {
    bad.push(label + ': icon is not square (' + s.width + 'x' + s.height + ')');
  }
  if (!allowed.some((n) => Math.abs(s.width - n) < 0.5)) {
    bad.push(label + ': icon width ' + s.width + ' is not one of ' + allowed.join('/'));
  }
  const dy = Math.abs((s.top + s.height / 2) - (b.top + b.height / 2));
  const dx = Math.abs((s.left + s.width / 2) - (b.left + b.width / 2));
  if (dy > 0.5 || dx > 0.5) {
    bad.push(label + ': off centre by dx=' + dx.toFixed(2) + ' dy=' + dy.toFixed(2));
  }
  return bad;
}

module.exports = { ICON_SIZES, iconProblems };
