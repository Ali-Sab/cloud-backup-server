'use strict';

// The icon label splitter used by every renderer module's make().

const { UI } = require('../src/renderer/ui');

function button(text) {
  const b = document.createElement('button');
  b.textContent = text;
  return b;
}

describe('UI.splitIconLabel', () => {
  test('moves a leading symbol into a span and keeps the words', () => {
    const b = button('↑ Backup');
    UI.splitIconLabel(b);
    expect(b.querySelector('.btn-icon').textContent).toBe('↑');
    expect(b.querySelector('.btn-label').textContent).toBe('Backup');
    // Tests and callers read the label as text, so it must not change.
    expect(b.textContent).toBe('↑ Backup');
  });

  test('keeps a variation selector with its symbol', () => {
    const b = button('☀️ Light');
    UI.splitIconLabel(b);
    expect(b.querySelector('.btn-icon').textContent).toBe('☀️');
    expect(b.querySelector('.btn-label').textContent).toBe('Light');
  });

  test('keeps a symbol that has no space and no words as it is', () => {
    const b = button('ⓘ');
    UI.splitIconLabel(b);
    expect(b.querySelector('.btn-icon')).toBeNull();
    expect(b.textContent).toBe('ⓘ');
  });

  test('leaves a plain label alone', () => {
    const b = button('Backup Now');
    UI.splitIconLabel(b);
    expect(b.querySelector('.btn-icon')).toBeNull();
    expect(b.textContent).toBe('Backup Now');
  });

  test('leaves a label that starts with a digit alone', () => {
    const b = button('2 folders added');
    UI.splitIconLabel(b);
    expect(b.querySelector('.btn-icon')).toBeNull();
  });

  test('does not split the same button twice', () => {
    const b = button('↓ Restore');
    UI.splitIconLabel(b);
    UI.splitIconLabel(b);
    expect(b.querySelectorAll('.btn-icon')).toHaveLength(1);
    expect(b.textContent).toBe('↓ Restore');
  });

  test('splits every button under a root', () => {
    const root = document.createElement('div');
    root.appendChild(button('← Back'));
    root.appendChild(button('☁  Move to Cloud Only'));
    root.appendChild(button('Save'));
    UI.splitIconLabels(root);
    expect(root.querySelectorAll('.btn-icon')).toHaveLength(2);
    expect(root.querySelector('.btn-icon').textContent).toBe('←');
  });
});
