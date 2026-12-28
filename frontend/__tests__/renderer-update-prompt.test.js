/**
 * The "update available" dialog, with a fake preload bridge.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const CSS = fs.readFileSync(path.join(__dirname, '../src/renderer/styles.css'), 'utf8');

const XSS = '<img src=x onerror=1>';
const FAILED = 'The update did not download. Try again in Settings, About tab.';
const WINDOWS_HINT = 'Update downloads it, then restarts Cloud Backup to install. '
  + 'Let any backup or download finish first. The restart stops it.';
const DOWNLOADING_HINT = 'Cloud Backup restarts when the download ends. '
  + 'The restart stops any backup or download.';
const ok = (data) => ({ ok: true, data });
const fail = (code) => ({ ok: false, error: { code } });
const offer = (extra) => ({ version: '2.0.0', currentVersion: '1.0.0', canInstall: true, ...extra });
const update = (extra) => ({
  phase: 'checking', version: null, percent: null, errorCode: null,
  canInstall: true, currentVersion: '1.0.0', ...extra,
});

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

const $ = (selector) => document.querySelector(selector);
const text = (selector) => $(selector).textContent.replace(/\s+/g, ' ').trim();
const dialog = () => $('#update-dialog');
const shown = (el) => !!el && !el.hidden && !el.classList.contains('hidden') && el.style.display !== 'none';
const status = () => text('#update-dialog-status');
const line = () => $('#update-dialog-text');
const hint = () => $('.update-dialog-hint');
const CHOICES = ['update', 'later', 'never'];

async function click(selector) {
  expect($(selector)).toBeTruthy();
  $(selector).click();
  await settle();
}

/** Loads the script on an empty page. `pending` is what getUpdatePrompt reports. */
async function load(pending = null, extra = {}) {
  jest.resetModules();
  document.body.innerHTML = '';
  delete window.UpdatePrompt;
  const env = { listeners: [], expired: [] };
  env.bridge = {
    getUpdatePrompt: jest.fn(async () => ok(pending)),
    answerUpdatePrompt: jest.fn(async () => ok(update())),
    onUpdatePrompt: jest.fn((cb) => { env.prompt = cb; return () => {}; }),
    onUpdateState: jest.fn((cb) => {
      env.listeners.push(cb);
      return () => { env.listeners = env.listeners.filter((fn) => fn !== cb); };
    }),
    onAuthExpired: jest.fn((cb) => {
      env.expired.push(cb);
      return () => { env.expired = env.expired.filter((fn) => fn !== cb); };
    }),
    openReleaseNotes: jest.fn(async () => ok({})),
    ...extra,
  };
  env.push = (state) => { for (const cb of [...env.listeners]) cb(update(state)); };
  env.expire = async () => { for (const cb of [...env.expired]) cb(); await settle(); };
  env.toast = jest.fn();
  window.UI = { toast: env.toast, call: require('../src/renderer/ui').UI.call };
  window.Icons = require('../src/renderer/icons').Icons;
  window.electronAPI = env.bridge;
  require('../src/renderer/update-prompt');
  await window.UpdatePrompt.init();
  await settle();
  return env;
}

describe('opening', () => {
  test('a pending offer opens the dialog with its texts and buttons', async () => {
    await load(offer());
    const box = dialog();
    expect(box.tagName).toBe('DIALOG');
    expect(box.parentElement).toBe(document.body);
    expect(box.hasAttribute('open')).toBe(true);
    expect(box.classList.contains('update-dialog')).toBe(true);
    expect(box.getAttribute('aria-labelledby')).toBe('update-dialog-title');
    expect(text('#update-dialog-title')).toBe('Update available');
    expect(text('#update-dialog-text')).toBe('Cloud Backup 2.0.0 is ready. You have 1.0.0.');
    expect(text('.update-dialog-hint')).toBe(WINDOWS_HINT);
    expect($('#update-dialog-status').getAttribute('role')).toBe('status');
    expect(text('#update-dialog-update')).toBe('Update');
    expect(text('#update-dialog-later')).toBe('Remind me later');
    expect(text('#update-dialog-never')).toBe("Don't ask again");
    for (const id of ['update', 'later', 'never', 'close']) {
      const btn = $(`#update-dialog-${id}`);
      expect([id, btn.type, btn.classList.contains('modal-action-btn')]).toEqual([id, 'button', true]);
    }
    expect([...$('#update-dialog-update').classList].sort())
      .toEqual(['btn-primary', 'modal-action-btn']);
    expect(shown($('#update-dialog-close'))).toBe(false);
    expect(document.activeElement).toBe($('#update-dialog-update'));
  });

  test('a computer that cannot install is told that the download page opens', async () => {
    await load(offer({ canInstall: false, currentVersion: '' }));
    expect(text('.update-dialog-hint')).toBe('Update opens the download page in your browser.');
    expect(text('#update-dialog-text')).toBe('Cloud Backup 2.0.0 is ready.');
  });

  test('it uses showModal when the engine has it', async () => {
    const proto = window.HTMLDialogElement.prototype;
    const had = Object.getOwnPropertyDescriptor(proto, 'showModal');
    proto.showModal = jest.fn(function show() { this.setAttribute('open', ''); });
    try {
      await load(offer());
      expect(proto.showModal).toHaveBeenCalledTimes(1);
    } finally {
      if (had) Object.defineProperty(proto, 'showModal', had);
      else delete proto.showModal;
    }
  });

  test('a pushed offer opens it, and a second one replaces the first', async () => {
    const env = await load(null);
    expect(dialog()).toBeNull();
    env.prompt(offer());
    env.prompt(offer({ version: '2.0.1' }));
    expect(document.querySelectorAll('#update-dialog')).toHaveLength(1);
    expect(text('#update-dialog-text')).toContain('2.0.1');
  });

  test.each([
    ['markup', XSS], ['too long', 'a'.repeat(65)], ['empty', ''], ['a number', 5], ['a path', '/a/b'],
  ])('a version that is %s opens nothing', async (_label, version) => {
    const env = await load(offer({ version }));
    expect(dialog()).toBeNull();
    env.prompt(offer({ version }));
    expect(dialog()).toBeNull();
    // Positive control: the same page opens a good offer.
    env.prompt(offer());
    expect(dialog()).toBeTruthy();
  });

  test('a current version with markup adds no element', async () => {
    await load(offer({ currentVersion: XSS }));
    expect(document.querySelectorAll('img')).toHaveLength(0);
  });

  test('a failed request opens nothing', async () => {
    const env = await load(null, { getUpdatePrompt: jest.fn(async () => fail('internal_error')) });
    expect(env.bridge.onUpdatePrompt).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  test('a build without the bridge method does nothing', async () => {
    const env = await load(offer(), { getUpdatePrompt: undefined });
    expect(env.bridge.onUpdatePrompt).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });
});

describe('later and never', () => {
  test.each([['later', '#update-dialog-later'], ['never', '#update-dialog-never']])(
    '%s closes the dialog and sends that choice', async (choice, selector) => {
      const env = await load(offer());
      await click(selector);
      expect(env.bridge.answerUpdatePrompt.mock.calls).toEqual([[choice]]);
      expect(dialog()).toBeNull();
      expect(env.toast).not.toHaveBeenCalled();
    },
  );

  test('a choice that is not saved shows a toast', async () => {
    const env = await load(offer());
    env.bridge.answerUpdatePrompt.mockResolvedValue(fail('internal_error'));
    await click('#update-dialog-later');
    expect(env.toast.mock.calls).toEqual([['Could not save the choice.', 'error']]);
  });

  test('Escape before an answer is "later"', async () => {
    const env = await load(offer());
    const event = new Event('cancel', { cancelable: true });
    dialog().dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(env.bridge.answerUpdatePrompt.mock.calls).toEqual([['later']]);
    expect(dialog()).toBeNull();
  });

  test('a key press in the dialog does not reach the page below', async () => {
    await load(offer());
    const below = jest.fn();
    document.addEventListener('keydown', below);
    $('#update-dialog-later').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(below).not.toHaveBeenCalled();
    // Positive control: a key outside the dialog is heard.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(below).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', below);
  });
});

describe('update', () => {
  test('subscribes first, disables the buttons and follows each state', async () => {
    const env = await load(offer());
    await click('#update-dialog-update');
    expect(env.bridge.answerUpdatePrompt.mock.calls).toEqual([['update']]);
    expect(env.bridge.onUpdateState.mock.invocationCallOrder[0])
      .toBeLessThan(env.bridge.answerUpdatePrompt.mock.invocationCallOrder[0]);
    for (const id of CHOICES) {
      const btn = $(`#update-dialog-${id}`);
      expect([id, btn.disabled, btn.hidden]).toEqual([id, true, true]);
    }
    expect(document.activeElement).toBe($('#update-dialog-close'));

    const hide = () => [shown($('#update-dialog-close')), text('#update-dialog-close')];
    expect(status()).toBe('Checking for the update…');
    expect(hide()).toEqual([true, 'Hide']);
    env.push({ phase: 'available', version: '2.0.0' });
    expect(status()).toBe('Starting the download…');
    expect(hide()).toEqual([true, 'Hide']);
    env.push({ phase: 'downloading' });
    expect(status()).toBe('Downloading… 0%');
    env.push({ phase: 'downloading', percent: 42 });
    expect(status()).toBe('Downloading… 42%');
    expect(hide()).toEqual([true, 'Hide']);
    env.push({ phase: 'downloaded', percent: 100 });
    expect(status()).toBe('Restarting to install…');
  });

  test.each([
    ['not-available', 'No update is available now.'],
    ['error', FAILED],
    ['idle', FAILED],
  ])('the state %s ends with its text and Close', async (phase, words) => {
    const env = await load(offer());
    await click('#update-dialog-update');
    env.push({ phase });
    expect(status()).toBe(words);
    expect(text('#update-dialog-close')).toBe('Close');
    await click('#update-dialog-close');
    expect(dialog()).toBeNull();
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('a refused answer reads as a failed download', async () => {
    const env = await load(offer());
    env.bridge.answerUpdatePrompt.mockResolvedValue(fail('internal_error'));
    await click('#update-dialog-update');
    expect(status()).toBe(FAILED);
    expect(text('#update-dialog-close')).toBe('Close');
  });

  test('Hide closes and sends no second choice', async () => {
    const env = await load(offer());
    await click('#update-dialog-update');
    await click('#update-dialog-close');
    expect(dialog()).toBeNull();
    expect(env.bridge.answerUpdatePrompt.mock.calls).toEqual([['update']]);
  });

  test('Escape after the answer only hides', async () => {
    const env = await load(offer());
    await click('#update-dialog-update');
    const event = new Event('cancel', { cancelable: true });
    dialog().dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(dialog()).toBeNull();
    expect(env.bridge.answerUpdatePrompt.mock.calls).toEqual([['update']]);
  });

  test('Hide takes the focus when it first shows, and not again', async () => {
    const env = await load(offer(), {
      // No reply, so only the states drive the dialog.
      answerUpdatePrompt: jest.fn(() => new Promise(() => {})),
    });
    const close = $('#update-dialog-close');
    const hiddenAtFocus = [];
    const focus = close.focus.bind(close);
    close.focus = (...args) => { hiddenAtFocus.push(close.hidden); focus(...args); };
    await click('#update-dialog-update');
    env.push({ phase: 'checking' });
    expect(document.activeElement).toBe(close);
    // A hidden button cannot take the focus in a real browser.
    expect(hiddenAtFocus).toEqual([false]);
    close.blur();
    env.push({ phase: 'downloading', percent: 5 });
    expect(document.activeElement).not.toBe(close);
  });

  test('where it cannot install, the dialog closes once the page is opened', async () => {
    const env = await load(offer({ canInstall: false }));
    await click('#update-dialog-update');
    expect(env.bridge.answerUpdatePrompt.mock.calls).toEqual([['update']]);
    expect(dialog()).toBeNull();
    expect(env.listeners).toHaveLength(0);
  });
});

describe('the version line and the hint', () => {
  async function updating() {
    const env = await load(offer());
    await click('#update-dialog-update');
    return env;
  }

  test('the line names the version that the state reports', async () => {
    const env = await updating();
    env.push({ phase: 'available', version: '2.0.1' });
    expect(text('#update-dialog-text')).toBe('Cloud Backup 2.0.1 is ready. You have 1.0.0.');
    env.push({ phase: 'downloading', version: '2.0.2', percent: 3 });
    expect(text('#update-dialog-text')).toBe('Cloud Backup 2.0.2 is ready. You have 1.0.0.');
    expect([shown(line()), shown(hint())]).toEqual([true, true]);
  });

  test('while the download runs, the hint says that the restart comes by itself', async () => {
    const env = await load(offer());
    expect(text('.update-dialog-hint')).toBe(WINDOWS_HINT);
    await click('#update-dialog-update');
    env.push({ phase: 'downloading', percent: 3 });
    expect(shown(hint())).toBe(true);
    expect(text('.update-dialog-hint')).toBe(DOWNLOADING_HINT);
  });

  test('where it cannot install, a download state leaves the hint as it was', async () => {
    const env = await load(offer({ canInstall: false }), {
      // No reply, so the dialog stays open for the state.
      answerUpdatePrompt: jest.fn(() => new Promise(() => {})),
    });
    await click('#update-dialog-update');
    env.push({ phase: 'downloading', percent: 3 });
    expect(text('.update-dialog-hint')).toBe('Update opens the download page in your browser.');
  });

  test.each([
    ['markup', XSS], ['too long', 'a'.repeat(65)], ['null', null], ['a path', '/a/b'],
  ])('a state version that is %s leaves the last good line', async (_label, version) => {
    const env = await updating();
    env.push({ phase: 'available', version: '2.0.1' });
    env.push({ phase: 'downloading', version, percent: 3 });
    expect(text('#update-dialog-text')).toBe('Cloud Backup 2.0.1 is ready. You have 1.0.0.');
    expect(document.querySelectorAll('img')).toHaveLength(0);
  });

  test('not-available hides the version line and the hint', async () => {
    const env = await updating();
    expect([shown(line()), shown(hint())]).toEqual([true, true]);
    env.push({ phase: 'not-available' });
    expect([shown(line()), shown(hint())]).toEqual([false, false]);
  });

  test.each(['error', 'idle'])('the failed state %s hides the hint only', async (phase) => {
    const env = await updating();
    env.push({ phase, version: '2.0.0' });
    expect([shown(line()), shown(hint())]).toEqual([true, false]);
  });

  test('a refused answer hides the hint', async () => {
    const env = await load(offer());
    env.bridge.answerUpdatePrompt.mockResolvedValue(fail('internal_error'));
    await click('#update-dialog-update');
    expect(shown(hint())).toBe(false);
  });
});

describe('after Hide', () => {
  async function hidden(by = 'button') {
    const env = await load(offer());
    await click('#update-dialog-update');
    if (by === 'button') await click('#update-dialog-close');
    else {
      dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
      await settle();
    }
    expect(dialog()).toBeNull();
    return env;
  }

  test.each(['button', 'Escape'])('hidden by %s, a later error shows one toast', async (by) => {
    const env = await hidden(by);
    env.push({ phase: 'downloading', percent: 50 });
    expect(env.toast).not.toHaveBeenCalled();
    env.push({ phase: 'error', errorCode: 'network' });
    expect(env.toast.mock.calls).toEqual([[FAILED, 'error']]);
    // The error of a later check is not this download.
    env.push({ phase: 'error', errorCode: 'network' });
    expect(env.toast).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  test('an install that fails after the download shows the toast', async () => {
    const env = await hidden();
    env.push({ phase: 'downloaded', percent: 100 });
    expect(env.toast).not.toHaveBeenCalled();
    env.push({ phase: 'error', errorCode: 'update_failed' });
    expect(env.toast.mock.calls).toEqual([[FAILED, 'error']]);
    expect(dialog()).toBeNull();
  });
});

describe('sign-in expiry', () => {
  test.each([true, false])('it closes the open question and sends no choice (canInstall %s)', async (canInstall) => {
    const env = await load(offer({ canInstall }));
    expect(dialog()).toBeTruthy();
    await env.expire();
    expect(dialog()).toBeNull();
    expect(env.bridge.answerUpdatePrompt).not.toHaveBeenCalled();
  });

  test('it closes a dialog that follows a download', async () => {
    const env = await load(offer());
    await click('#update-dialog-update');
    await env.expire();
    expect(dialog()).toBeNull();
  });

  test('a pushed offer is closed too, and a later offer opens again', async () => {
    const env = await load(null);
    env.prompt(offer());
    await env.expire();
    expect(dialog()).toBeNull();
    env.prompt(offer({ version: '2.0.1' }));
    expect(text('#update-dialog-text')).toContain('2.0.1');
  });
});

describe("What's new", () => {
  const notes = () => $('#update-dialog-notes');

  test('the link sits under the version line, and Update keeps the first focus', async () => {
    await load(offer());
    expect(notes()).toBeTruthy();
    expect(line().nextElementSibling).toBe(notes());
    expect([notes().tagName, notes().type]).toEqual(['BUTTON', 'button']);
    expect(notes().classList.contains('about-notes')).toBe(true);
    expect(text('#update-dialog-notes')).toBe("What's new");
    expect(notes().getAttribute('aria-label')).toBe("What's new in version 2.0.0");
    const { ICONS } = require('../src/renderer/icons').Icons;
    const svg = notes().querySelector('svg.icon');
    expect(svg.getAttribute('width')).toBe('14');
    expect(svg.querySelector('path').getAttribute('d')).toBe(ICONS['external-link']);
    expect(shown(notes())).toBe(true);
    expect(document.activeElement).toBe($('#update-dialog-update'));
  });

  test('a click asks main for the page and answers nothing', async () => {
    const env = await load(offer());
    await click('#update-dialog-notes');
    expect(env.bridge.openReleaseNotes.mock.calls).toEqual([[]]);
    expect(env.bridge.answerUpdatePrompt).not.toHaveBeenCalled();
    expect(dialog()).toBeTruthy();
    expect(env.toast).not.toHaveBeenCalled();
  });

  test.each([
    ['a refused call', async () => fail('invalid_argument')],
    ['a rejected call', async () => { throw new Error('ipc down'); }],
  ])('%s shows a toast', async (_label, answer) => {
    const env = await load(offer(), { openReleaseNotes: jest.fn(answer) });
    await click('#update-dialog-notes');
    expect(env.toast.mock.calls).toEqual([['Could not open the link.', 'error']]);
  });

  test('during the download it names the new version', async () => {
    const env = await load(offer());
    await click('#update-dialog-update');
    env.push({ phase: 'downloading', version: '2.0.1', percent: 3 });
    expect(shown(notes())).toBe(true);
    expect(notes().getAttribute('aria-label')).toBe("What's new in version 2.0.1");
  });

  test.each(['error', 'idle', 'not-available'])('the state %s hides it', async (phase) => {
    const env = await load(offer());
    await click('#update-dialog-update');
    expect(shown(notes())).toBe(true);
    env.push({ phase });
    expect(shown(notes())).toBe(false);
  });
});

/** The dialog over the real main-process prompt and answer handler. */
describe('an answer after main dropped the offer', () => {
  async function connected() {
    const { createUpdatePrompt } = require('../src/main/update-prompt');
    const { createHandlers, CHANNELS } = require('../src/main/ipc');
    const env = await load(null);
    const main = { signedIn: true };
    let state = update({ phase: 'idle' });
    const updater = {
      state: () => state,
      check: () => {
        state = update({ phase: 'available', version: '2.0.0' });
        main.prompt.onState(state);
      },
      updateNow: () => {
        state = update({ phase: 'checking' });
        return state;
      },
    };
    main.prompt = createUpdatePrompt({
      updater,
      isSignedIn: () => main.signedIn,
      getPrefs: () => ({ skip: null, later: null }),
      setPrefs: () => {},
      send: (_event, payload) => env.prompt(payload),
      schedule: { firstDelayMs: 0, tickMs: 5, everyMs: 3600000 },
    });
    const answer = createHandlers({ updatePrompt: main.prompt })[CHANNELS.answerUpdatePrompt];
    env.bridge.answerUpdatePrompt.mockImplementation(async (choice) => {
      try {
        return ok(await answer(choice));
      } catch (err) {
        return fail('internal_error');
      }
    });
    const wait = () => new Promise((r) => setTimeout(r, 30));
    main.prompt.start();
    await wait();
    expect(dialog()).toBeTruthy();
    return { env, main, wait };
  }

  test('control: with the offer in place, Update waits for the download', async () => {
    const { main } = await connected();
    try {
      await click('#update-dialog-update');
      expect(status()).toBe('Checking for the update…');
    } finally {
      main.prompt.stop();
    }
  });

  test('Update does not leave the dialog waiting', async () => {
    const { main, wait } = await connected();
    try {
      main.signedIn = false;
      await wait();
      await click('#update-dialog-update');
      // Closed, or the failed text: both are accepted.
      expect(dialog() ? status() : FAILED).toBe(FAILED);
    } finally {
      main.prompt.stop();
    }
  });
});

describe('styles', () => {
  /** The declarations of the first rule with exactly this selector. */
  function rule(selector) {
    const escaped = selector.replace(/[.#]/g, '\\$&');
    const match = new RegExp(`(?:^|\\})\\s*(?:/\\*[\\s\\S]*?\\*/\\s*)*${escaped}\\s*\\{([^}]*)\\}`).exec(CSS);
    return match ? match[1] : '';
  }

  test('the dialog is centred, and its paragraphs are spaced', () => {
    expect(rule('.update-dialog')).toMatch(/margin:\s*auto\s*;/);
    expect(rule('.update-dialog p')).toMatch(/margin-top:\s*8px/);
  });

  /**
   * The declarations of the dialog's own rules for the primary button. Each selector needs
   * [type="button"]: without it the generic button rule wins.
   */
  function primaryRules(hover) {
    const found = [];
    const css = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const matches = selectors.split(',').map((s) => s.trim()).some((s) => (
        /^\.update-dialog\s/.test(s)
        && /\.modal-action-btn(?![\w-])/.test(s)
        && /\.btn-primary(?![\w-])/.test(s)
        && /\[type=(["']?)button\1\]/.test(s)
        && s.includes(':hover') === hover
      ));
      if (matches) found.push(body);
    }
    return found.join('\n');
  }

  test('the Update button is filled with the primary colour, also on hover', () => {
    expect(primaryRules(false)).toMatch(/background(-color)?:\s*var\(--color-primary-fill\)/);
    expect(primaryRules(true)).toMatch(/background(-color)?:\s*var\(--color-primary-fill(-h)?\)/);
    // The generic button hover rule colours the label primary, on the primary fill.
    expect(primaryRules(true)).toMatch(/(^|;)\s*color:\s*var\(--on-accent, #fff\)/);
    expect(CSS).not.toContain('#update-dialog-update');
  });
});

describe('a deferred install ("Not now")', () => {
  const READY = 'The update is ready. Install it in Settings, About tab.';
  const buttonsShown = () => [...dialog().querySelectorAll('.update-dialog-actions button')]
    .filter(shown).map((b) => b.textContent);

  async function restarting() {
    const env = await load(offer());
    await click('#update-dialog-update');
    env.push({ phase: 'downloaded', version: '2.0.0', deferred: false });
    expect(status()).toBe('Restarting to install…');
    return env;
  }

  test('the open dialog says where to install, with Close only', async () => {
    const env = await restarting();
    env.push({ phase: 'downloaded', version: '2.0.0', deferred: true });
    expect(status()).toBe(READY);
    expect(shown(hint())).toBe(false);
    expect(buttonsShown()).toEqual(['Close']);
    expect(shown($('#update-dialog-notes'))).toBe(true);
    await click('#update-dialog-close');
    expect(dialog()).toBeNull();
    expect(env.listeners).toHaveLength(0);
    expect(env.toast).not.toHaveBeenCalled();
  });

  test('a hidden dialog stops following', async () => {
    const env = await restarting();
    await click('#update-dialog-close');
    expect(env.listeners).toHaveLength(1);
    env.push({ phase: 'downloaded', deferred: true });
    expect(env.listeners).toHaveLength(0);
    env.push({ phase: 'error' });
    expect(env.toast).not.toHaveBeenCalled();
  });

  test.each(['later', 'never'])('a rejected "%s" answer shows the toast', async (choice) => {
    const env = await load(offer(), {
      answerUpdatePrompt: jest.fn(async () => { throw new Error('ipc down'); }),
    });
    await click('#update-dialog-' + choice);
    expect(dialog()).toBeNull();
    expect(env.toast.mock.calls).toEqual([['Could not save the choice.', 'error']]);
  });
});

describe('UI.call', () => {
  function loadCall() {
    jest.resetModules();
    const toast = jest.fn();
    const { call } = require('../src/renderer/ui').UI;
    window.UI = { toast, call };
    return { toast, call };
  }

  test('an ok reply gives true and no toast, after one run', async () => {
    const t = loadCall();
    const run = jest.fn(async () => ok({}));
    await expect(t.call(run, 'Failed.')).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(t.toast).not.toHaveBeenCalled();
  });

  test.each([
    ['a refusal', async () => fail('internal_error')],
    ['a rejection', async () => { throw new Error('ipc down'); }],
    ['a synchronous throw', () => { throw new Error('no bridge'); }],
    ['null', async () => null],
  ])('%s gives false and one error toast', async (_label, run) => {
    const t = loadCall();
    await expect(t.call(run, 'Could not do it.')).resolves.toBe(false);
    expect(t.toast.mock.calls).toEqual([['Could not do it.', 'error']]);
  });
});
