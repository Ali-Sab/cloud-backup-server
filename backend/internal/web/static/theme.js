'use strict';
/* Homelab theme store, shared by the apps on this host.
   Runs in <head> so the theme is on <html> before the first paint.
   localStorage "theme" holds a combined id such as "aurora-nebula".
   Persists the scheme per family as "theme-<family>" too. */
(function () {
  var FAMILIES = ['aurora', 'paper'];
  var SCHEMES = {
    aurora: ['nebula', 'ember', 'tide', 'flora', 'dusk', 'ice'],
    paper: ['violet', 'terracotta', 'forest', 'harbor', 'plum', 'ochre']
  };
  var FALLBACK = { aurora: 'nebula', paper: 'violet' };
  var KEY = 'theme';
  var root = document.documentElement;
  var current = { family: 'paper', scheme: 'violet' };
  var last = { aurora: FALLBACK.aurora, paper: FALLBACK.paper };

  function read(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function store(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode */ }
  }
  function idOf(family, scheme) { return family + '-' + scheme; }
  function split(id) {
    if (typeof id !== 'string') return null;
    var i = id.indexOf('-');
    if (i < 0) return null;
    var family = id.slice(0, i), scheme = id.slice(i + 1);
    if (FAMILIES.indexOf(family) < 0 || SCHEMES[family].indexOf(scheme) < 0) return null;
    return { family: family, scheme: scheme };
  }
  function prefersLight() {
    return window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)').matches : true;
  }
  /* The old app had no manual control; a "light"/"dark" id may still be stored. */
  function legacy(id) {
    if (id === 'light') return split('paper-violet');
    if (id === 'dark') return split('aurora-nebula');
    return null;
  }
  function initial() {
    var saved = read(KEY);
    return legacy(saved) || split(saved) ||
      split(prefersLight() ? 'paper-violet' : 'aurora-nebula') ||
      { family: 'paper', scheme: 'violet' };
  }
  function apply(next) {
    current = next;
    last[next.family] = next.scheme;
    root.dataset.theme = next.family;
    root.dataset.scheme = next.scheme;
  }
  function set(id) {
    var next = split(id);
    if (!next) return false;
    apply(next);
    store(KEY, idOf(next.family, next.scheme));
    store('theme-' + next.family, next.scheme);
    window.dispatchEvent(new CustomEvent('homelabthemechange', {
      detail: { family: next.family, scheme: next.scheme, id: idOf(next.family, next.scheme) }
    }));
    return true;
  }
  function lastSchemeFor(family) {
    var saved = read('theme-' + family);
    if (saved && SCHEMES[family] && SCHEMES[family].indexOf(saved) >= 0) return saved;
    return last[family] || FALLBACK[family];
  }

  FAMILIES.forEach(function (f) {
    var s = read('theme-' + f);
    if (s && SCHEMES[f].indexOf(s) >= 0) last[f] = s;
  });
  apply(initial());

  window.homelabTheme = {
    get: function () { return { family: current.family, scheme: current.scheme, id: idOf(current.family, current.scheme) }; },
    set: set,
    families: FAMILIES.slice(),
    schemes: SCHEMES,
    lastSchemeFor: lastSchemeFor
  };
}());
