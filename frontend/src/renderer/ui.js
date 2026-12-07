/**
 * UI utilities — toast notifications.
 *
 * Usage:
 *   window.UI.toast('Path saved')           // green success toast
 *   window.UI.toast('Something failed', 'error')  // red error toast
 *
 * Toasts are appended to #toast-container, which this module creates if absent.
 * #4 — Dismissable by click on ×
 * #5 — Icon prefix (✓ / ✕)
 */

'use strict';

(function () {

  function getContainer() {
    let el = document.getElementById('toast-container');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast-container';
      document.body.appendChild(el);
    }
    return el;
  }

  /**
   * Show a brief toast notification.
   * @param {string} message
   * @param {'success'|'error'} [type='success']
   * @param {number} [durationMs=3000]
   */
  // Dedupe rapid duplicate toasts. Same (message, type) within 1.5s = no-op.
  let _lastKey = '';
  let _lastTs = 0;

  function toast(message, type, durationMs) {
    if (typeof document === 'undefined') return;
    type = type || 'success';
    durationMs = durationMs || 3000;

    const key = type + '\x00' + message;
    const now = Date.now();
    if (key === _lastKey && now - _lastTs < 1500) return;
    _lastKey = key;
    _lastTs = now;

    const container = getContainer();
    const el = document.createElement('div');
    el.className = 'toast toast-' + type;
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');

    const icon = document.createElement('span');
    icon.className = 'toast-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = type === 'error' ? '✕' : type === 'info' ? 'ℹ' : '✓';

    const text = document.createElement('span');
    text.className = 'toast-text';
    text.textContent = message;

    const closeBtn = document.createElement('button');
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    closeBtn.textContent = '×';

    el.appendChild(icon);
    el.appendChild(text);
    el.appendChild(closeBtn);

    container.appendChild(el);

    function dismiss() {
      el.classList.remove('toast-visible');
      el.addEventListener('transitionend', function () { el.remove(); }, { once: true });
    }

    closeBtn.addEventListener('click', dismiss);

    // Trigger enter animation on next frame
    requestAnimationFrame(function () {
      el.classList.add('toast-visible');
    });

    setTimeout(dismiss, durationMs);
  }

  const UI = { toast, splitIconLabel, splitIconLabels };

  // A label such as "↑ Backup" or "☁  Move to Cloud Only" starts with a symbol
  // and a space. Inline symbols sit on the text baseline, so they look low next
  // to the words. Split the symbol into its own span; CSS then centres the two
  // parts on one line. The space between them is kept as text, so the button's
  // textContent does not change.
  const ICON_LABEL = /^([^\p{L}\p{N}\s]+)\s+(.+)$/u;

  function splitIconLabel(btn) {
    if (!btn || btn.nodeName !== 'BUTTON') return btn;
    if (btn.querySelector('.btn-icon')) return btn;
    const node = btn.firstChild;
    if (!node || node.nodeType !== 3) return btn;
    const match = ICON_LABEL.exec(node.textContent);
    if (!match) return btn;

    const icon = document.createElement('span');
    icon.className = 'btn-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = match[1];

    const label = document.createElement('span');
    label.className = 'btn-label';
    label.textContent = match[2];

    btn.textContent = '';
    btn.appendChild(icon);
    btn.appendChild(document.createTextNode(' '));
    btn.appendChild(label);
    return btn;
  }

  /** Splits every icon label under root. For markup built with innerHTML. */
  function splitIconLabels(root) {
    if (!root) return;
    for (const btn of root.querySelectorAll('button')) splitIconLabel(btn);
  }

  if (typeof module !== 'undefined') {
    module.exports = { UI };
  } else if (typeof window !== 'undefined') {
    window.UI = UI;
  }

})();
