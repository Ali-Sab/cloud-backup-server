/**
 * Vendored inline-SVG icon module: the 24x24 stroke set and its two helpers.
 */

'use strict';

const { Icons } = require('../src/renderer/icons');

const { ICONS, SIZES, icon, setButtonIcon } = Icons;

const NAMES = [
  'moon', 'sun', 'x', 'chevron-right', 'chevron-down', 'info', 'eye',
  'cloud-download', 'cloud-upload', 'trash', 'circle-check', 'arrow-up',
  'circle-slash', 'circle', 'alert-triangle', 'external-link', 'folder-open',
];

const svgOf = (el) => el.querySelector('svg.icon');
const pathOf = (el) => el.querySelector('svg.icon path');

describe('Icons surface', () => {
  test('exposes the icon set, the sizes and the two helpers', () => {
    expect(typeof ICONS).toBe('object');
    expect(SIZES).toEqual({ sm: 14, md: 16, lg: 20 });
    expect(typeof icon).toBe('function');
    expect(typeof setButtonIcon).toBe('function');
  });

  test('has exactly the 17 expected names', () => {
    expect(Object.keys(ICONS).sort()).toEqual([...NAMES].sort());
    expect(Object.keys(ICONS)).toHaveLength(17);
  });

  test('alert-triangle carries the Lucide path from the contract', () => {
    expect(ICONS['alert-triangle']).toBe(
      'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z '
      + 'M12 9v4 M12 17h.01',
    );
  });
});

describe('the link and folder icons', () => {
  test('carry the Lucide paths from the design spec', () => {
    expect(ICONS['external-link'])
      .toBe('M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6');
    expect(ICONS['folder-open']).toBe(
      'm6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5'
      + 'a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2',
    );
  });
});

describe('Icons.icon', () => {
  test('returns one SVG with the fixed viewBox and accessibility attributes', () => {
    const svg = icon('x');
    expect(svg instanceof window.SVGSVGElement).toBe(true);
    expect(svg.classList.contains('icon')).toBe(true);
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('focusable')).toBe('false');
  });

  test('defaults to the 16px md size', () => {
    const svg = icon('x');
    expect(svg.getAttribute('width')).toBe('16');
    expect(svg.getAttribute('height')).toBe('16');
    expect(svg.getAttribute('width')).toBe(String(SIZES.md));
  });

  test('honours the sm and lg sizes with equal width and height', () => {
    const sm = icon('x', 'sm');
    expect(sm.getAttribute('width')).toBe('14');
    expect(sm.getAttribute('height')).toBe('14');

    const lg = icon('x', 'lg');
    expect(lg.getAttribute('width')).toBe('20');
    expect(lg.getAttribute('height')).toBe('20');
  });

  test('draws exactly one path from the named d-string as a currentColor stroke', () => {
    const paths = icon('trash').querySelectorAll('path');
    expect(paths).toHaveLength(1);
    const path = paths[0];
    expect(path.getAttribute('d')).toBe(ICONS.trash);
    expect(path.getAttribute('fill')).toBe('none');
    expect(path.getAttribute('stroke')).toBe('currentColor');
    expect(path.getAttribute('stroke-width')).toBe('2');
    expect(path.getAttribute('stroke-linecap')).toBe('round');
    expect(path.getAttribute('stroke-linejoin')).toBe('round');
  });

  test('renders every known name from its own path', () => {
    for (const name of Object.keys(ICONS)) {
      const svg = icon(name);
      expect([name, svg instanceof window.SVGSVGElement]).toEqual([name, true]);
      expect([name, pathOf(svg).getAttribute('d')]).toEqual([name, ICONS[name]]);
      expect([name, svg.querySelectorAll('path').length]).toEqual([name, 1]);
    }
  });

  test('throws on an unknown name', () => {
    expect(() => icon('nope')).toThrow(Error);
    expect(() => icon('nope')).toThrow('unknown icon: nope');
  });
});

describe('Icons.setButtonIcon', () => {
  const makeButton = () => {
    const btn = document.createElement('button');
    btn.className = 'file-info-btn';
    btn.textContent = 'Old label';
    btn.setAttribute('aria-label', 'View details');
    btn.setAttribute('title', 'Details');
    btn.setAttribute('data-tooltip', 'Details');
    return btn;
  };

  test('replaces the text with one icon and adds the icon-btn class', () => {
    const btn = makeButton();
    setButtonIcon(btn, 'eye');

    expect(btn.textContent).toBe('');
    expect(btn.classList.contains('icon-btn')).toBe(true);
    expect(btn.classList.contains('file-info-btn')).toBe(true);
    const svgs = btn.querySelectorAll('svg');
    expect(svgs).toHaveLength(1);
    expect(btn.firstChild).toBe(svgs[0]);
    expect(svgs[0].getAttribute('width')).toBe('16');
  });

  test('leaves aria-label, title and data-tooltip untouched', () => {
    const btn = makeButton();
    setButtonIcon(btn, 'eye', 'sm');

    expect(btn.getAttribute('aria-label')).toBe('View details');
    expect(btn.getAttribute('title')).toBe('Details');
    expect(btn.getAttribute('data-tooltip')).toBe('Details');
    expect(btn.querySelector('svg').getAttribute('width')).toBe('14');
    expect(btn.querySelector('svg path').getAttribute('d')).toBe(ICONS.eye);
  });

  test('a second call replaces the icon instead of adding another', () => {
    const btn = makeButton();
    setButtonIcon(btn, 'eye');
    setButtonIcon(btn, 'trash', 'lg');

    expect(btn.querySelectorAll('svg')).toHaveLength(1);
    expect(btn.textContent).toBe('');
    expect(svgOf(btn).getAttribute('width')).toBe('20');
    expect(pathOf(btn).getAttribute('d')).toBe(ICONS.trash);
  });
});
