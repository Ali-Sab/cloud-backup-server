'use strict';

// WCAG contrast for the smoke suite: a flow fails when a rendered colour
// drops below its ratio. Computed styles only — no hand-measured screenshots.
// Ancestor opacity is folded in, so a re-introduced fade cannot pass.

/** 'rgb(a)/rgba(...)' -> {r,g,b,a}; null when unparseable. */
function parseColor(s) {
  const m = /^rgba?\(([^)]+)\)/.exec(String(s));
  if (!m) return null;
  const p = m[1].split(',').map((x) => parseFloat(x));
  if (p.length < 3 || p.some((n) => Number.isNaN(n))) return null;
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}

/** WCAG ratio of two opaque colours. */
function ratioBetween(fg, bg) {
  const f = (v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lum = (c) => 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  const l1 = lum(fg), l2 = lum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** el's colour blended over the first opaque ancestor background, with every
 *  opacity from el up to that ancestor folded into the foreground. */
function effectiveRatio(el, colorStr) {
  const fg = parseColor(colorStr);
  if (!fg) return 0;
  let alpha = fg.a;
  let bg = null;
  let node = el;
  while (node && node.nodeType === 1) {
    const cs = window.getComputedStyle(node);
    const op = parseFloat(cs.opacity);
    if (Number.isFinite(op)) alpha *= op;
    if (bg === null) {
      const c = parseColor(cs.backgroundColor);
      if (c && c.a >= 1) bg = c;
    }
    if (bg !== null) break; // opacities above the opaque bg do not dim the fg
    node = node.parentElement;
  }
  if (!bg) bg = { r: 255, g: 255, b: 255, a: 1 };
  const mix = (f, b) => f * alpha + b * (1 - alpha);
  return ratioBetween({ r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b) }, bg);
}

/**
 * Fails the flow when the element's computed `prop` (default 'color') is
 * dimmer than `min`:1 against the nearest opaque background.
 * @param {object} t SmokeClient
 * @param {string} elementJs page JS that returns the element
 * @param {string} label used in failure messages
 * @param {number} min minimum WCAG ratio
 * @param {string} [prop='color'] computed-style property to measure
 */
async function assertContrast(t, elementJs, label, min, prop = 'color') {
  const ratio = await t.eval(`(() => {
    const parseColor = ${parseColor.toString()};
    const ratioBetween = ${ratioBetween.toString()};
    const effectiveRatio = ${effectiveRatio.toString()};
    const el = (${elementJs});
    if (!el) return -1;
    return effectiveRatio(el, getComputedStyle(el).${prop});
  })()`);
  if (typeof ratio !== 'number' || ratio < 0) t.fail(label + ': element not found');
  if (ratio < min) {
    t.fail(label + ' contrast is ' + ratio.toFixed(2) + ':1, expected at least ' + min + ':1');
  }
}

module.exports = { assertContrast };
