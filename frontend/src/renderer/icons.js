/**
 * Vendored inline-SVG icon set (24x24 stroke grid).
 *
 * Path data comes from Lucide (https://lucide.dev), ISC licence:
 * Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022
 * as part of Feather (MIT). All other copyright (c) for Lucide are held by
 * Lucide Contributors 2022.
 *
 * No innerHTML, no network, no user input.
 */

'use strict';

(function () {

  const SVG_NS = 'http://www.w3.org/2000/svg';

  const ICONS = {
    'x': 'M18 6 6 18M6 6l12 12',
    'chevron-right': 'm9 18 6-6-6-6',
    'chevron-down': 'm6 9 6 6 6-6',
    'moon': 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z',
    'sun': 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
    'info': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 16v-4M12 8h.01',
    'eye': 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
    'cloud-download': 'M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242M12 12v9M8 17l4 4 4-4',
    'cloud-upload': 'M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242M12 12v9M16 16l-4-4-4 4',
    'trash': 'M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
    'circle-check': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 12l2 2 4-4',
    'arrow-up': 'm5 12 7-7 7 7M12 19V5',
    'circle-slash': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM4.9 4.9l14.2 14.2',
    'circle': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
    'alert-triangle': 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z M12 9v4 M12 17h.01',
    'external-link': 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
    'folder-open': 'm6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2',
  };

  const SIZES = { sm: 14, md: 16, lg: 20 };

  /**
   * Build an icon SVG.
   * @param {string} name key in ICONS
   * @param {'sm'|'md'|'lg'} [size='md']
   * @returns {SVGSVGElement}
   */
  function icon(name, size) {
    if (!Object.prototype.hasOwnProperty.call(ICONS, name)) {
      throw new Error('unknown icon: ' + name);
    }
    const px = SIZES[size] || SIZES.md;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(px));
    svg.setAttribute('height', String(px));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');

    svg.appendChild(path);
    return svg;
  }

  /**
   * Replace a button's content with one icon. Leaves aria-label, title and
   * data-tooltip alone.
   * @param {Element} btn
   * @param {string} name
   * @param {'sm'|'md'|'lg'} [size]
   * @returns {Element} the button
   */
  function setButtonIcon(btn, name, size) {
    btn.textContent = '';
    btn.classList.add('icon-btn');
    btn.appendChild(icon(name, size));
    return btn;
  }

  const Icons = { ICONS, SIZES, icon, setButtonIcon };

  window.Icons = Icons;
  // Protected tests read both `{ Icons }` and `{ ICONS }` from this module.
  if (typeof module !== 'undefined') module.exports = { Icons: window.Icons, ICONS };

})();
