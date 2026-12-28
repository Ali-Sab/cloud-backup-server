/**
 * Auth UI — session check, sign-in, sign-out and the header user.
 *
 * The page never sees a token. The main process holds the sign-in state, and
 * the page reads it with getAppState and checks the session through the API.
 *
 * Exposes: window.Auth = { checkSession, showHome, signOut, isSignedIn, hasSession }
 */

'use strict';

(function () {

  const SIGN_IN_ERRORS = {
    timeout:              'Sign-in timed out.',
    access_denied:        'Sign-in was refused.',
    rate_limited:         'Too many sign-in attempts. Try again in a minute.',
    open_failed:          'Could not open the browser.',
    listen_failed:        'Could not start sign-in on this computer.',
    sign_in_in_progress:  'Sign-in is already in progress.',
    token_store_failed:   'Could not save the sign-in on this computer.',
  };
  const SIGN_IN_DEFAULT = 'Sign-in failed. Try again.';

  const PANELS = ['dashboard', 'file-browser', 'history', 'account', 'settings'];

  /**
   * Pure function: derive a render descriptor from a session API response.
   * Only a non-empty string subject counts as signed in.
   */
  function renderSessionState(data) {
    if (data && typeof data.subject === 'string' && data.subject !== '') {
      return { type: 'logged-in', subject: data.subject, deviceName: data.device_name };
    }
    return { type: 'logged-out' };
  }

  /** Maps a sign-in error code to its text. Returns null when no text is shown. */
  function signInErrorText(code) {
    if (code === 'cancelled' || code === 'already_signed_in') return null;
    // Own-property check, so keys such as "constructor" use the default text.
    if (Object.prototype.hasOwnProperty.call(SIGN_IN_ERRORS, code)) return SIGN_IN_ERRORS[code];
    return SIGN_IN_DEFAULT;
  }

  // ---- DOM interaction ----------------------------------------------------

  if (typeof document !== 'undefined' && typeof window !== 'undefined' && !window._testMode) {

    // Each checkSession call takes a number. A result for an older number is dropped.
    let seq = 0;
    // True on the home view, false under a status card, null before the first check ends.
    let signedIn = null;
    // True only when a card asks for a server or a sign-in. An error card does not know.
    let signedOut = false;
    let lastSubject = '';

    const FAILED = { ok: false, error: { code: 'internal_error' } };

    /** Resolves to the envelope. A rejected call becomes a failed envelope. */
    async function call(fn) {
      try { return await fn(); } catch { return FAILED; }
    }

    function make(tag, text, attrs) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      for (const name of Object.keys(attrs || {})) node.setAttribute(name, attrs[name]);
      return node;
    }

    function action(label, onClick, id, className) {
      const attrs = {};
      if (id) attrs.id = id;
      if (className) attrs.class = className;
      const btn = make('button', label, Object.keys(attrs).length ? attrs : null);
      btn.addEventListener('click', onClick);
      return btn;
    }

    function renderCard(className, nodes) {
      const el = document.getElementById('session-status');
      el.className = className;
      while (el.firstChild) el.removeChild(el.firstChild);
      for (const node of nodes) el.appendChild(node);
    }

    function hidePanels() {
      for (const id of PANELS) document.getElementById(id).classList.add('hidden');
    }

    /** Signed-out layout: no header user, no panels, the status card only. */
    function showSignedOut(className, nodes) {
      signedIn = false;
      document.getElementById('header-user').classList.add('hidden');
      hidePanels();
      // Also closes the dialogs of the folder view, which are outside the panels.
      if (window.Files) window.Files.hide();
      renderCard(className, nodes);
    }

    function setHeaderUser(subject) {
      const initials = subject
        .split('@')[0]
        .replace(/[^a-zA-Z0-9]/g, ' ')
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map(function (w) { return w[0] || ''; })
        .join('')
        .toUpperCase() || '?';

      const avatar = document.getElementById('header-avatar');
      avatar.textContent = initials;
      avatar.setAttribute('data-subject', subject);
      document.getElementById('header-user').classList.remove('hidden');
    }

    // ---- Cards ---------------------------------------------------------------

    function showConnectionError() {
      showErrorCard('Connection Error', 'Could not reach the server.');
    }

    function showAuthCheck() {
      showErrorCard(null, window.AUTH_CHECK_MESSAGE);
    }

    function showErrorCard(title, message) {
      const nodes = [];
      if (title) nodes.push(make('h2', title));
      nodes.push(make('p', message));
      nodes.push(action('Retry', function () { checkSession(); }, null, 'btn-primary'));
      nodes.push(action('Change server', function () { showServerForm(); }, null, 'btn-secondary'));
      nodes.push(action('Sign out', signOut, null, 'btn-secondary'));
      showSignedOut('card error', nodes);
    }

    // Settings are unreadable, so no button can help. The app must restart.
    function showSettingsError() {
      showSignedOut('card error', [
        make('h2', 'Settings Error'),
        make('p', 'The app cannot read its settings file (config.json). The app did not change '
          + 'the file. Repair or move the file, then start the app again.'),
      ]);
    }

    function showServerForm(errorText, value) {
      signedOut = true;
      const label = make('label', 'Server address');
      const input = make('input', undefined, { id: 'server-url', type: 'url', placeholder: 'https://…' });
      label.setAttribute('for', 'server-url');
      input.value = value || '';

      const nodes = [make('h2', 'Server'), label, input];
      if (errorText) nodes.push(make('p', errorText, { role: 'alert' }));
      nodes.push(action('Save', function () { saveServer(input.value.trim()); }, null, 'btn-primary'));
      showSignedOut('card logged-out', nodes);
    }

    async function saveServer(value) {
      const r = await call(function () { return window.electronAPI.setServerUrl(value); });
      // A declined change goes back to the current card.
      if (r.ok || r.error.code === 'cancelled') {
        checkSession();
        return;
      }
      if (r.error.code === 'server_change_pending') return;
      showServerForm(
        r.error.code === 'invalid_server_url' ? 'Enter a server address that starts with https://.'
          : 'Could not save the server address.',
        value);
    }

    function showWaiting() {
      signedOut = true;
      showSignedOut('card', [
        make('p', 'Continue in your browser…'),
        action('Cancel', cancelSignIn, 'cancel-sign-in-btn', 'btn-secondary'),
      ]);
    }

    function showSignIn(app, errorText) {
      signedOut = true;
      // Every sign-out and server change ends here. Folder ids repeat between accounts.
      if (window.Dashboard && window.Dashboard.reset) window.Dashboard.reset();
      const nodes = [
        make('h2', 'Sign In'),
        make('p', 'Server: ' + app.serverUrl),
      ];
      if (app.account) {
        nodes.push(make('p', 'If you sign in with an account other than ' + app.account
          + ', folders on this PC are unlinked.'));
      }
      if (!app.persistent) {
        nodes.push(make('p', 'This computer has no secure key storage. '
          + 'You must sign in again after each restart.'));
      }
      if (errorText) nodes.push(make('p', errorText, { role: 'alert' }));
      nodes.push(action('Sign in with account manager', startSignIn, 'sign-in-btn', 'btn-primary'));
      nodes.push(action('Change server', function () { showServerForm(); }, 'change-server-btn', 'btn-secondary'));
      showSignedOut('card logged-out', nodes);
    }

    /** Home: the dashboard for the signed-in subject. */
    function showHome() {
      signedIn = true;
      setHeaderUser(lastSubject);
      // The signed-in card stays available as the account entry point, hidden
      // behind the dashboard.
      renderCard('card', [
        make('h2', 'Signed in as ' + lastSubject),
        action('Account', function () { window.Account.show(lastSubject); }, null, 'btn-secondary'),
      ]);
      document.getElementById('session-status').classList.add('hidden');
      window.Dashboard.show();
    }

    // ---- Session -------------------------------------------------------------

    async function checkSession(signInError) {
      const mine = ++seq;
      renderCard('card loading', [make('p', 'Connecting to server…')]);

      const state = await call(function () { return window.electronAPI.getAppState(); });
      if (mine !== seq) return;
      if (!state.ok) {
        showConnectionError();
        return;
      }
      const app = state.data;
      if (app.configError) {
        showSettingsError();
        return;
      }
      if (!app.serverUrl) {
        showServerForm();
        return;
      }
      if (app.signingIn) {
        showWaiting();
        return;
      }
      if (!app.signedIn) {
        showSignIn(app, signInError);
        return;
      }
      // Confirmed by main, also when the server check below fails.
      signedOut = false;

      try {
        const resp = await window.API.fetchSession();
        if (mine !== seq) return;
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const session = renderSessionState(await resp.json());
        if (mine !== seq) return;
        if (session.type !== 'logged-in') throw new Error('no subject');
        lastSubject = session.subject;
        showHome();
      } catch (err) {
        if (mine !== seq) return;
        if (err.name === 'AuthExpiredError') showSignIn(app);
        else if (err.message === 'auth_check_unavailable') showAuthCheck();
        else showConnectionError();
      }
    }

    // ---- Sign-in and sign-out ----------------------------------------------

    async function startSignIn() {
      showWaiting();
      const r = await call(function () { return window.electronAPI.signIn(); });
      if (r.ok) {
        if (r.data.linksCleared) {
          window.UI.toast('You signed in with a different account. Folders on this PC were unlinked.', 'info');
        }
        checkSession();
        return;
      }
      // A null text (cancelled, already_signed_in) shows no message.
      checkSession(signInErrorText(r.error.code));
    }

    async function cancelSignIn() {
      await call(function () { return window.electronAPI.cancelSignIn(); });
      checkSession();
    }

    async function signOut() {
      const r = await call(function () { return window.electronAPI.signOut(); });
      if (!r.ok) window.UI.toast('Could not sign out.', 'error');
      checkSession();
    }

    window.electronAPI.onAuthExpired(function () { checkSession(); });

    // ---- Header --------------------------------------------------------------

    document.getElementById('logo-btn').addEventListener('click', function () {
      if (signedIn) showHome();
    });

    document.getElementById('history-nav-btn').addEventListener('click', function () {
      window.History.show();
    });

    // Avatar dropdown toggle with aria-expanded state
    const avatarBtn = document.getElementById('header-avatar');
    const avatarDropdown = document.getElementById('avatar-dropdown');
    if (avatarBtn && avatarDropdown) {
      function setAvatarDropdownOpen(isOpen) {
        avatarDropdown.classList.toggle('hidden', !isOpen);
        avatarBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      }

      avatarBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        setAvatarDropdownOpen(avatarDropdown.classList.contains('hidden'));
      });
      document.getElementById('avatar-dropdown-account').addEventListener('click', function () {
        const subject = avatarBtn.getAttribute('data-subject');
        window.Account.show(subject);
        setAvatarDropdownOpen(false);
      });
      document.getElementById('avatar-dropdown-settings').addEventListener('click', function () {
        window.Settings.show();
        setAvatarDropdownOpen(false);
      });
      document.getElementById('avatar-dropdown-signout').addEventListener('click', signOut);
      document.addEventListener('click', function () {
        setAvatarDropdownOpen(false);
      });
    }

    // -- Theme store ---------------------------------------------------------
    // The homelab convention: localStorage "theme" holds "<family>-<scheme>",
    // and "theme-<family>" keeps the last scheme of each family. The old app
    // stored only "light" or "dark"; those ids are migrated on the next boot.

    const THEME = (function initTheme() {
      const FAMILIES = ['aurora', 'paper'];
      const SCHEMES = {
        aurora: ['nebula', 'ember', 'tide', 'flora', 'dusk', 'ice'],
        paper: ['violet', 'terracotta', 'forest', 'harbor', 'plum', 'ochre'],
      };
      const FALLBACK = { aurora: 'nebula', paper: 'violet' };
      const LABELS = { aurora: 'Aurora', paper: 'Paper' };
      const KEY = 'theme';
      const root = document.documentElement;
      const last = { aurora: FALLBACK.aurora, paper: FALLBACK.paper };
      const listeners = [];
      let current = { family: 'aurora', scheme: FALLBACK.aurora };

      function read(key) {
        try { return localStorage.getItem(key); } catch { return null; }
      }
      function store(key, value) {
        try { localStorage.setItem(key, value); } catch { /* private mode */ }
      }
      function idOf(family, scheme) { return family + '-' + scheme; }
      function split(id) {
        if (typeof id !== 'string') return null;
        const i = id.indexOf('-');
        if (i < 0) return null;
        const family = id.slice(0, i);
        const scheme = id.slice(i + 1);
        if (FAMILIES.indexOf(family) < 0 || SCHEMES[family].indexOf(scheme) < 0) return null;
        return { family, scheme };
      }
      function prefersLight() {
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
      }
      function legacy(id) {
        if (id === 'light') return split('paper-violet');
        if (id === 'dark') return split('aurora-nebula');
        return null;
      }
      function initial() {
        const saved = read(KEY);
        return legacy(saved) || split(saved)
          || split(prefersLight() ? 'paper-violet' : 'aurora-nebula');
      }
      function name(next) {
        const scheme = next.scheme.charAt(0).toUpperCase() + next.scheme.slice(1);
        return LABELS[next.family] + ' · ' + scheme;
      }
      function apply(next) {
        current = next;
        last[next.family] = next.scheme;
        root.setAttribute('data-theme', next.family);
        root.setAttribute('data-scheme', next.scheme);
        for (const fn of listeners) fn(current);
      }
      function persist() {
        store(KEY, idOf(current.family, current.scheme));
        store('theme-' + current.family, current.scheme);
      }
      function set(id) {
        const next = split(id);
        if (!next) return false;
        apply(next);
        persist();
        return true;
      }
      function lastSchemeFor(family) {
        const saved = read('theme-' + family);
        if (saved && FAMILIES.indexOf(family) >= 0 && SCHEMES[family].indexOf(saved) >= 0) return saved;
        return last[family] || FALLBACK[family];
      }

      FAMILIES.forEach(function (family) {
        const saved = read('theme-' + family);
        if (saved && SCHEMES[family].indexOf(saved) >= 0) last[family] = saved;
      });
      apply(initial());
      // The theme shown at boot is kept, so the next boot does not flip it.
      persist();

      return {
        get: function () { return current; },
        set,
        name,
        families: FAMILIES,
        schemes: SCHEMES,
        lastSchemeFor,
        onChange: function (fn) { listeners.push(fn); },
      };
    }());

    window.Theme = THEME;
    // The main process paints the next window in this colour before the page loads.
    function reportBackground() {
      const colour = getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim();
      const bridge = window.electronAPI;
      if (!/^#[0-9a-f]{6}$/i.test(colour) || !bridge || !bridge.setWindowBackground) return;
      Promise.resolve(bridge.setWindowBackground(colour.toLowerCase())).catch(() => {});
    }
    THEME.onChange(reportBackground);
    reportBackground();

    // The panel only reads and writes the store.
    (function initThemePicker() {
      const btn = document.getElementById('theme-btn');
      const panel = document.getElementById('theme-panel');
      if (!btn || !panel) return;
      // A narrow window shows the moon in place of the word (styles.css).
      if (window.Icons) {
        btn.classList.add('has-icon');
        btn.appendChild(window.Icons.icon('moon', 'lg'));
      }
      const cards = panel.querySelectorAll('.theme-card');
      const swatches = panel.querySelectorAll('.swatch');

      function sync() {
        const cur = THEME.get();
        cards.forEach(function (card) {
          const family = card.getAttribute('data-theme');
          // The preview shows the family's last scheme.
          card.setAttribute('data-scheme',
            family === cur.family ? cur.scheme : THEME.lastSchemeFor(family));
          card.setAttribute('aria-pressed', String(family === cur.family));
        });
        swatches.forEach(function (swatch) {
          swatch.setAttribute('aria-pressed', String(
            swatch.getAttribute('data-family') === cur.family
            && swatch.getAttribute('data-scheme') === cur.scheme));
        });
        const hint = document.getElementById('theme-current');
        if (hint) hint.textContent = THEME.name(cur);
      }

      function setOpen(open) {
        panel.classList.toggle('hidden', !open);
        // The header button and the Settings row both control the panel.
        document.querySelectorAll('[aria-controls="theme-panel"]').forEach(function (control) {
          control.setAttribute('aria-expanded', String(open));
        });
        if (open) {
          const first = panel.querySelector('button');
          if (first) first.focus();
        }
      }

      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        setOpen(panel.classList.contains('hidden'));
      });
      cards.forEach(function (card) {
        card.addEventListener('click', function () {
          const family = card.getAttribute('data-theme');
          THEME.set(family + '-' + THEME.lastSchemeFor(family));
        });
      });
      swatches.forEach(function (swatch) {
        swatch.addEventListener('click', function () {
          THEME.set(swatch.getAttribute('data-family') + '-' + swatch.getAttribute('data-scheme'));
        });
      });
      panel.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') { setOpen(false); btn.focus(); }
      });
      document.addEventListener('click', function (e) {
        // Any control that opens the panel (header button, Settings "Change")
        // must not have its click counted as an outside click.
        const opener = e.target.closest && e.target.closest('[aria-controls="theme-panel"]');
        if (!panel.contains(e.target) && !opener) setOpen(false);
      });

      THEME.onChange(sync);
      sync();
      window.ThemePicker = { open: function () { setOpen(true); }, close: function () { setOpen(false); } };
    }());

    window.Auth = {
      checkSession,
      showHome,
      signOut,
      isSignedIn: function () { return !signedOut; },
      hasSession: function () { return signedIn !== false; },
    };
  }

  // ---- Exports (for Jest) -------------------------------------------------

  if (typeof module !== 'undefined') {
    module.exports = { renderSessionState, signInErrorText };
  }

})();
