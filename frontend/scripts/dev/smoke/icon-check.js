'use strict';

// Icon geometry for the smoke suite. Applies the same rules as
// steps/icon-geometry.js to one element, so a squeezed icon fails a flow.

const { ICON_SIZES, iconProblems } = require('../icon-rules');

/**
 * @param {object} t SmokeClient
 * @param {string} elementJs page JS that returns the button holding the icon
 * @param {string} label name used in failure messages
 */
async function assertIconGeometry(t, elementJs, label) {
  const problems = await t.eval(`(() => {
    const iconProblems = ${iconProblems.toString()};
    const allowed = ${JSON.stringify(ICON_SIZES)};
    const el = (${elementJs});
    if (!el) return [${JSON.stringify(label)} + ': element not found'];
    const svg = el.querySelector('svg.icon');
    if (!svg) return [${JSON.stringify(label)} + ': no icon'];
    return iconProblems(${JSON.stringify(label)}, svg.getBoundingClientRect(), el.getBoundingClientRect(), allowed);
  })()`);
  if (problems.length) t.fail('icon geometry: ' + problems.join('; '));
}

module.exports = { assertIconGeometry };
