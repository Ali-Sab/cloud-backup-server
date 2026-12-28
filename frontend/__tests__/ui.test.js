'use strict';

// Guards the UI.toast surface and its rules.

/** A fresh module and an empty DOM, so the dedupe window starts clean. */
function loadUI() {
  jest.resetModules();
  document.body.innerHTML = '';
  return require('../src/renderer/ui').UI;
}

const toastNodes = () => [...document.querySelectorAll('#toast-container .toast')];
const toastTexts = () => toastNodes().map((t) => t.querySelector('.toast-text').textContent);
const toastFor = (message) => toastNodes().find(
  (t) => t.querySelector('.toast-text').textContent === message,
);

describe('UI module surface', () => {
  test('exposes toast, call and nothing else', () => {
    const UI = loadUI();
    expect(typeof UI.toast).toBe('function');
    expect(typeof UI.call).toBe('function');
    expect(Object.keys(UI)).toEqual(['toast', 'call']);
  });
});

describe('UI.toast', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test('shows the message in a toast node', () => {
    const UI = loadUI();
    UI.toast('Path saved');
    expect(toastTexts()).toEqual(['Path saved']);
  });

  test('an error toast carries its type class', () => {
    const UI = loadUI();
    UI.toast('Something failed', 'error');
    expect(toastNodes()[0].classList.contains('toast-error')).toBe(true);
  });

  test('the toast node has role="status" and aria-live="polite"', () => {
    const UI = loadUI();
    UI.toast('Path saved');
    const el = toastNodes()[0];
    expect(el.getAttribute('role')).toBe('status');
    expect(el.getAttribute('aria-live')).toBe('polite');
  });

  test('identical (message, type) calls within 1.5 s make one toast', () => {
    const UI = loadUI();
    UI.toast('Path saved');
    UI.toast('Path saved');
    expect(toastNodes()).toHaveLength(1);

    jest.advanceTimersByTime(1500);
    UI.toast('Path saved');
    expect(toastNodes()).toHaveLength(2);
  });

  test('the same message with a different type is not a duplicate', () => {
    const UI = loadUI();
    UI.toast('Path saved', 'success');
    UI.toast('Path saved', 'error');
    expect(toastNodes()).toHaveLength(2);
  });

  test('different messages both render', () => {
    const UI = loadUI();
    UI.toast('First');
    UI.toast('Second');
    expect(toastTexts()).toEqual(['First', 'Second']);
  });

  test('clicking the dismiss button removes the toast', () => {
    const UI = loadUI();
    UI.toast('Path saved');
    const el = toastNodes()[0];

    el.querySelector('.toast-close').click();
    // Dismiss removes the node when the exit transition finishes.
    el.dispatchEvent(new Event('transitionend'));

    expect(toastNodes()).toHaveLength(0);
  });

  test('dismissing one toast leaves the others', () => {
    const UI = loadUI();
    UI.toast('First');
    UI.toast('Second');

    const first = toastFor('First');
    first.querySelector('.toast-close').click();
    first.dispatchEvent(new Event('transitionend'));

    expect(toastTexts()).toEqual(['Second']);
  });

  test('uses window.Icons for the close button when it is present', () => {
    const UI = loadUI();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
    window.Icons = {
      setButtonIcon: jest.fn((btn) => {
        btn.textContent = '';
        btn.appendChild(svg);
      }),
    };

    try {
      UI.toast('Path saved');
      const el = toastNodes()[0];
      const closeBtn = el.querySelector('.toast-close');

      expect(closeBtn.querySelectorAll('svg.icon')).toHaveLength(1);
      expect(closeBtn.textContent).toBe('');
      expect(closeBtn.getAttribute('aria-label')).toBe('Dismiss');
      expect(window.Icons.setButtonIcon).toHaveBeenCalledWith(closeBtn, 'x', 'sm');

      closeBtn.click();
      el.dispatchEvent(new Event('transitionend'));
      expect(toastNodes()).toHaveLength(0);
    } finally {
      delete window.Icons;
    }
  });
});
