'use strict';

(function () {
  var view = document.getElementById('view');
  var nav = document.getElementById('mainNav');
  var tabbar = document.getElementById('tabbar');
  var appLink = document.getElementById('appLink');
  var appWanted = false;  // "Get the app" waits for the Folders screen to show the panel
  var dialogOpen = false;
  var routeToken = 0;
  var currentRouteOpts = null;
  var searchTimer = null;
  var searchToken = 0;
  var siblings = null;   // {id, dir, paths}: photo paths of one listed folder
  var lastFile = null;
  var lastDay = null;
  var steppedBy = null;  // id of the step button that opens the next photo
  var media = null;      // {id, files: Promise}: every file of one folder, for the type lists and day pages
  var filtered = new WeakMap();  // a file list of media -> its type lists, dropped with it
  var sortKey = 'cb-sort';
  var sortChoice = readSort();   // 'newest' | 'oldest' | 'name'
  var collator = new Intl.Collator(undefined, {numeric: true});
  var kinds = {
    photos: {title: 'Photos', one: 'Photo', empty: 'No photos in this folder.'},
    live: {title: 'Live Photos', one: 'Live Photo', empty: 'No Live Photos in this folder.'},
    videos: {title: 'Videos', one: 'Video', empty: 'No videos in this folder.'},
    missing: {title: 'Not on computer', one: 'File', empty: 'No files are missing from the computer. Empty folders may be.'}
  };
  var kindLabels = {
    file: 'File',
    version: 'Version',
    folder: 'Folder',
    all: 'All data'
  };
  var staleMs = 7 * 24 * 60 * 60 * 1000;
  var BIN_RETENTION = 90; // matches api.BinRetention in the server
  var state = {folders: null};
  var folderFilter = 'all';
  var signedIn = false;
  var currentNav = '';
  var hadSession = false;

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ICONS = {
    chev: [['path', {d: 'M9 5.5l6.5 6.5L9 18.5'}]],
    back: [['path', {d: 'M15 5.5L8.5 12 15 18.5'}]],
    folder: [['path', {d: 'M3.5 7.4A1.6 1.6 0 0 1 5.1 5.8h3.8l2 2.3h8A1.6 1.6 0 0 1 20.5 9.7v7.6a1.6 1.6 0 0 1-1.6 1.6H5.1a1.6 1.6 0 0 1-1.6-1.6z'}]],
    bin: [['path', {d: 'M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7M6.5 7l.8 11.3a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4L17.5 7M10 11v4.5M14 11v4.5'}]],
    search: [['circle', {cx: '11', cy: '11', r: '6.2'}], ['path', {d: 'M20 20l-4.3-4.3'}]],
    clock: [['circle', {cx: '12', cy: '12', r: '8'}], ['path', {d: 'M12 7.6V12l3 1.8'}]],
    monitor: [['rect', {x: '3', y: '4.6', width: '18', height: '11.8', rx: '2'}], ['path', {d: 'M8 20h8M12 16.4V20'}]],
    phone: [['rect', {x: '7.4', y: '3', width: '9.2', height: '18', rx: '2.3'}], ['path', {d: 'M10.7 18h2.6'}]],
    tablet: [['rect', {x: '5', y: '3', width: '14', height: '18', rx: '2.2'}], ['path', {d: 'M10.8 18h2.4'}]],
    photo: [['rect', {x: '3.5', y: '5', width: '17', height: '14', rx: '2.3'}], ['circle', {cx: '8.7', cy: '10', r: '1.6'}], ['path', {d: 'M4.2 16.8l4.4-4.4 3.2 3.2 2.6-2.6 5 4.8'}]],
    video: [['rect', {x: '3', y: '6', width: '12.4', height: '12', rx: '2.3'}], ['path', {d: 'M15.4 10.6l5.1-2.9v8.6l-5.1-2.9z'}]],
    file: [['path', {d: 'M7 3.5h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z'}], ['path', {d: 'M14 3.5V8h4'}]],
    download: [['path', {d: 'M12 4v11M7.6 11l4.4 4.5 4.4-4.5M5 20h14'}]],
    warn: [['path', {d: 'M12 4.4l8.9 15.2H3.1z'}], ['path', {d: 'M12 10.2v4'}]],
    info: [['circle', {cx: '12', cy: '12', r: '8.5'}], ['path', {d: 'M12 11v5.4M12 7.8v.2'}]],
    check: [['path', {d: 'M5 12.8l4.4 4.4L19 6.6'}]],
    x: [['path', {d: 'M6 6l12 12M18 6L6 18'}]],
    refresh: [['path', {d: 'M19.6 9.4A8 8 0 1 0 20 12'}], ['path', {d: 'M20 4.8v4.8h-4.8'}]],
    inbox: [['path', {d: 'M4 13l2.6-7.6h10.8L20 13v5.2H4z'}], ['path', {d: 'M4 13h5l1 2.5h4l1-2.5h5'}]],
    alertc: [['circle', {cx: '12', cy: '12', r: '8.5'}], ['path', {d: 'M12 7.6v5.2M12 16.2v.2'}]],
    key: [['circle', {cx: '8.6', cy: '12', r: '3.6'}], ['path', {d: 'M12.2 12h8M17.4 12v3M20 12v2.4'}]],
    pencil: [['path', {d: 'M4.5 19.5l1-4.2L16.2 4.6a1.6 1.6 0 0 1 2.2 0l1 1a1.6 1.6 0 0 1 0 2.2L8.7 18.5z'}], ['path', {d: 'M14.5 6.5l3 3'}]],
    restore: [['path', {d: 'M4.5 12a7.5 7.5 0 1 1 2.2 5.3'}], ['path', {d: 'M4.4 19.4v-4.7h4.7'}]],
    trash: [['path', {d: 'M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7M6.5 7l.8 11.3a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4L17.5 7M10 11v4.5M14 11v4.5'}]],
    layers: [['rect', {x: '4', y: '4.5', width: '16', height: '4.2', rx: '1.7'}], ['rect', {x: '4', y: '10', width: '16', height: '4.2', rx: '1.7'}], ['rect', {x: '4', y: '15.5', width: '16', height: '4.2', rx: '1.7'}], ['path', {d: 'M0 0', fill: 'none', stroke: 'none'}]]
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined && text !== null) {
      node.textContent = text;
    }
    return node;
  }

  function link(href, text, className) {
    var a = el('a', className || '', text);
    a.href = href;
    return a;
  }

  function icon(name, size) {
    size = size || 20;
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    (ICONS[name] || []).forEach(function (part) {
      var node = document.createElementNS(SVG_NS, part[0]);
      var attrs = part[1] || {};
      Object.keys(attrs).forEach(function (key) {
        node.setAttribute(key, attrs[key]);
      });
      svg.appendChild(node);
    });
    return svg;
  }

  function addText(parent, text, tag, className) {
    var node = el(tag || 'span', className, text);
    parent.appendChild(node);
    return node;
  }

  function fill(node, parts) {
    node.textContent = '';
    if (parts === null || parts === undefined) {
      return;
    }
    var list = Array.isArray(parts) ? parts : [parts];
    list.forEach(function (part) {
      if (part === null || part === undefined || part === '') {
        return;
      }
      if (typeof part === 'string' || typeof part === 'number') {
        node.appendChild(document.createTextNode(String(part)));
      } else {
        node.appendChild(part);
      }
    });
  }

  function addFact(parent, label, value, className) {
    var item = el('span', 'fact');
    addText(item, label, 'span', 'fact-label');
    item.appendChild(document.createTextNode(' '));
    addText(item, value, 'span', className ? 'fact-value ' + className : 'fact-value');
    parent.appendChild(item);
  }

  function stopMedia() {
    view.querySelectorAll('video').forEach(function (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    });
  }

  function clearView() {
    stopMedia();
    // A detached image still downloads. Stop it, so quick steps do not queue downloads.
    var source = view.querySelector('.photo-box source');
    if (source !== null) {
      source.remove();
    }
    var img = view.querySelector('img.photo');
    if (img !== null) {
      img.removeAttribute('src');
    }
    view.textContent = '';
  }

  /* ---------- format helpers ---------- */
  function fmtBytes(n) {
    if (typeof n !== 'number' || !isFinite(n) || n < 0) {
      n = 0;
    }
    if (n < 1024) {
      return n + ' B';
    }
    var units = ['KiB', 'MiB', 'GiB', 'TiB'];
    var value = n;
    var i = -1;
    do {
      value = value / 1024;
      i = i + 1;
    } while (value >= 1024 && i < units.length - 1);
    return value.toFixed(1) + ' ' + units[i];
  }

  var MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DOWL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var DOW3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function pad2(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  function keyOf(y, m, d) {
    return y + '-' + pad2(m) + '-' + pad2(d);
  }

  function fmtDate(ms) {
    if (ms === null || ms === undefined) {
      return 'Never';
    }
    var d = new Date(ms);
    return d.getDate() + ' ' + MON3[d.getMonth()] + ' ' + d.getFullYear();
  }

  function hhmm(ms) {
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtDateTime(ms) {
    if (ms === null || ms === undefined) {
      return 'Never';
    }
    return fmtDate(ms) + ', ' + hhmm(ms);
  }

  function timeAgo(ms) {
    var minutes = Math.floor(ms / 60000);
    if (minutes < 1) {
      return 'just now';
    }
    var n = minutes;
    var unit = 'minute';
    if (minutes >= 1440) {
      n = Math.floor(minutes / 1440);
      unit = 'day';
    } else if (minutes >= 60) {
      n = Math.floor(minutes / 60);
      unit = 'hour';
    }
    return n + ' ' + unit + (n === 1 ? '' : 's') + ' ago';
  }

  function todayKey() {
    var d = new Date();
    return keyOf(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  function localDayKey(ms) {
    var d = new Date(ms);
    return keyOf(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  function dayParts(key) {
    var p = key.slice(0, 10).split('-');
    return {y: Number(p[0]), m: Number(p[1]), d: Number(p[2])};
  }

  function dayDate(key) {
    var p = dayParts(key);
    return new Date(Date.UTC(p.y, p.m - 1, p.d));
  }

  function dayLong(key) {
    var p = dayParts(key);
    var d = dayDate(key);
    return DOWL[d.getUTCDay()] + ' ' + p.d + ' ' + MON[p.m - 1] + ' ' + p.y;
  }

  function dayShort(key) {
    var p = dayParts(key);
    var d = dayDate(key);
    return DOW3[d.getUTCDay()] + ' ' + p.d + ' ' + MON3[p.m - 1] + ' ' + p.y;
  }

  function monthLong(mk) {
    var p = mk.split('-');
    return MON[Number(p[1]) - 1] + ' ' + p[0];
  }

  function monthShort(mk) {
    var p = mk.split('-');
    return MON3[Number(p[1]) - 1] + ' ' + p[0];
  }

  function dayTitle(name) {
    var key = name.slice(0, 10);
    var suffix = name.slice(10).trim();
    return dayLong(key) + (suffix ? ' \u00b7 ' + suffix : '');
  }

  function dayLabel(day) {
    return day === '' ? '' : dayLong(day);
  }

  // The page cannot see a failure on the computer, so it never says that all is backed up.
  function backupStatus(folder, now) {
    if (now === undefined) {
      now = Date.now();
    }
    var checked = folder.last_checked_at;
    if (checked && now - checked <= staleMs) {
      return {text: 'Checked ' + timeAgo(now - checked), attention: false, kind: 'checked'};
    }
    var uploaded = folder.last_backup_at;
    if (uploaded) {
      return {text: 'Last upload ' + timeAgo(now - uploaded), attention: now - uploaded > staleMs, kind: 'upload'};
    }
    return {text: 'Nothing backed up yet', attention: true, kind: 'none'};
  }

  function statusFull(folder, now) {
    if (now === undefined) {
      now = Date.now();
    }
    var st = backupStatus(folder, now);
    if (st.kind === 'none') {
      return folder.name + ' has nothing backed up yet.';
    }
    if (st.kind === 'upload') {
      return folder.name + ' last uploaded ' + timeAgo(now - folder.last_backup_at) + '.';
    }
    return folder.name + ' was checked ' + timeAgo(now - folder.last_checked_at) + '.';
  }

  function historyGroupLabel(ms) {
    var key = localDayKey(ms);
    var today = todayKey();
    if (key === today) {
      return 'Today \u00b7 ' + dayLong(key);
    }
    var y = new Date();
    y.setDate(y.getDate() - 1);
    var yKey = keyOf(y.getFullYear(), y.getMonth() + 1, y.getDate());
    if (key === yKey) {
      return 'Yesterday \u00b7 ' + dayLong(key);
    }
    return dayLong(key);
  }

  function parentDir(path) {
    var i = path.lastIndexOf('/');
    return i < 0 ? '' : path.slice(0, i);
  }

  function isPhotoName(path) {
    return /\.(jpe?g|png|heic)$/i.test(path);
  }

  function isHEICName(path) {
    return /\.heic$/i.test(path);
  }

  function isVideoName(path) {
    return /\.(mov|mp4)$/i.test(path);
  }

  function isLiveStillName(path) {
    return /\.(jpe?g|heic)$/i.test(path);
  }

  function photoPaths(dir, entries) {
    return entries.filter(function (e) {
      return e.type === 'file' && isPhotoName(e.name);
    }).map(function (e) {
      return dir === '' ? e.name : dir + '/' + e.name;
    });
  }

  function readSort() {
    var v = null;
    try {
      v = localStorage.getItem(sortKey);
    } catch (e) {
      // Use the default.
    }
    return v === 'oldest' || v === 'name' ? v : 'newest';
  }

  function saveSort(value) {
    sortChoice = value;
    siblings = null;
    try {
      localStorage.setItem(sortKey, value);
    } catch (e) {
      // The choice still applies to this page.
    }
  }

  function sortControl(onChange, opts) {
    opts = opts || {};
    var label = el('label', 'sortbox');
    var text = el('span', opts.hideLabel ? 'sr' : '', 'Sort');
    label.appendChild(text);
    var wrap = el('span', 'selwrap');
    var select = el('select');
    select.setAttribute('data-sort', '');
    select.setAttribute('aria-label', 'Sort');
    [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['name', 'Name (A to Z)']].forEach(function (o) {
      var option = el('option', '', o[1]);
      option.value = o[0];
      select.appendChild(option);
    });
    select.value = sortChoice;
    select.addEventListener('change', function () {
      saveSort(select.value);
      if (onChange) {
        onChange();
      } else {
        route({keepScroll: true, focusSelector: 'select[data-sort]'});
      }
    });
    wrap.appendChild(select);
    label.appendChild(wrap);
    return label;
  }

  // A date at the start of a folder name wins over the file time.
  function dayOf(path, mtime) {
    var segments = path.split('/').slice(0, -1);
    for (var i = 0; i < segments.length; i += 1) {
      var match = /^\d{4}-\d{2}-\d{2}(?!\d)/.exec(segments[i]);
      if (match) {
        return match[0];
      }
    }
    var d = new Date(mtime);
    if (!(mtime > 0) || isNaN(d.getTime())) {
      return '';
    }
    return keyOf(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  function isDayDir(dir) {
    return /^\d{4}-\d{2}-\d{2}(?!\d)[^\/]*$/.test(dir);
  }

  // The day folder that holds the path, or ''.
  function dayDirOf(path) {
    var first = path.slice(0, Math.max(path.indexOf('/'), 0));
    return isDayDir(first) ? first : '';
  }

  function monthLabel(month) {
    return monthLong(month);
  }

  // a and b also carry day, from dayOf.
  function compareFiles(a, b) {
    if (a.day !== b.day) {
      return a.day < b.day ? -1 : 1;
    }
    return a.mtime - b.mtime || collator.compare(a.path, b.path);
  }

  // The server order is the name order.
  function sortEntries(dir, entries) {
    if (sortChoice === 'name') {
      return entries.slice();
    }
    var sign = sortChoice === 'newest' ? -1 : 1;
    var dirs = entries.filter(function (e) {
      return e.type === 'dir';
    });
    var files = entries.filter(function (e) {
      return e.type !== 'dir';
    });
    dirs.sort(function (a, b) {
      var aDated = /^\d{4}-\d{2}/.test(a.name);
      var bDated = /^\d{4}-\d{2}/.test(b.name);
      if (aDated !== bDated) {
        return aDated ? 1 : -1;
      }
      return aDated ? sign * collator.compare(a.name, b.name) : 0;
    });
    var keys = new Map();
    files.forEach(function (e) {
      var path = dir === '' ? e.name : dir + '/' + e.name;
      var mtime = e.file ? e.file.current.mtime_ms : 0;
      keys.set(e, {path: path, mtime: mtime, day: dayOf(path, mtime)});
    });
    files.sort(function (a, b) {
      return sign * compareFiles(keys.get(a), keys.get(b));
    });
    return dirs.concat(files);
  }

  // The phone app keeps the photo extension in the clip name, or replaces it.
  function clipNames(name) {
    var lower = name.toLowerCase();
    return [lower + '.mov', lower.replace(/\.[^.]*$/, '') + '.mov'];
  }

  function inLiveDir(path) {
    var d = parentDir(path);
    return d === 'Live' || d.slice(-5) === '/Live';
  }

  function baseName(path) {
    return path.slice(path.lastIndexOf('/') + 1);
  }

  function liveDirOf(dir) {
    return dir === '' ? 'Live' : dir + '/Live';
  }

  function splitExt(name) {
    var i = name.lastIndexOf('.');
    if (i <= 0) {
      return [name, ''];
    }
    return [name.slice(0, i), name.slice(i)];
  }

  function listFiles(id, after, out) {
    return api('GET', '/folders/' + id + '/files?limit=1000&after=' + encodeURIComponent(after)).then(function (data) {
      (data.files || []).forEach(function (f) {
        out.push({
          path: f.path,
          size: f.current.size,
          mtime: f.current.mtime_ms,
          missing: f.missing_since !== null && f.missing_since !== undefined,
          day: dayOf(f.path, f.current.mtime_ms)
        });
      });
      return data.next_after ? listFiles(id, data.next_after, out) : out;
    });
  }

  function loadMedia(id) {
    if (media !== null && media.id === id) {
      return media.files;
    }
    var entry = {id: id, files: null};
    media = entry;
    entry.files = listFiles(id, '', []).catch(function (err) {
      if (media === entry) {
        media = null;
      }
      throw err;
    });
    return entry.files;
  }

  // The files of day folders that a day shows. A clip shows only when it has no photo.
  function dayFiles(files) {
    var clips = new Set();
    files.forEach(function (f) {
      var day = dayDirOf(f.path);
      if (parentDir(f.path) === day && isLiveStillName(f.path)) {
        clipNames(baseName(f.path)).forEach(function (name) {
          clips.add(day + '/' + name);
        });
      }
    });
    return files.filter(function (f) {
      var day = dayDirOf(f.path);
      if (day === '') {
        return false;
      }
      var parent = parentDir(f.path);
      if (parent === day || parent === day + '/Video') {
        return true;
      }
      return parent === day + '/Live' && !clips.has(day + '/' + baseName(f.path).toLowerCase());
    });
  }

  function sortDayFiles(files) {
    var sign = sortChoice === 'newest' ? -1 : 1;
    return files.slice().sort(function (a, b) {
      if (sortChoice === 'name') {
        return collator.compare(dayDirOf(a.path), dayDirOf(b.path)) ||
          collator.compare(baseName(a.path), baseName(b.path)) || collator.compare(a.path, b.path);
      }
      return sign * compareFiles(a, b);
    });
  }

  // Keeps each result, so that a step does not sort the whole list again.
  function filterMedia(files, kind) {
    var lists = filtered.get(files);
    if (lists === undefined) {
      lists = {};
      filtered.set(files, lists);
    }
    var key = kind + ' ' + sortChoice;
    if (lists[key] !== undefined) {
      return lists[key];
    }
    if (kind === 'day') {
      lists[key] = sortDayFiles(dayFiles(files).filter(function (f) {
        return isPhotoName(f.path) || isVideoName(f.path);
      }));
      return lists[key];
    }
    var clips = new Set();
    files.forEach(function (f) {
      if (inLiveDir(f.path) && /\.mov$/i.test(f.path)) {
        clips.add(parentDir(f.path) + '/' + baseName(f.path).toLowerCase());
      }
    });
    var out = [];
    files.forEach(function (f) {
      var liveDir = liveDirOf(parentDir(f.path));
      var live = isLiveStillName(f.path) && clipNames(baseName(f.path)).some(function (name) {
        return clips.has(liveDir + '/' + name);
      });
      var keep = kind === 'missing' ? f.missing :
        kind === 'photos' ? isPhotoName(f.path) :
        kind === 'live' ? live : isVideoName(f.path) && !inLiveDir(f.path);
      if (keep) {
        out.push({path: f.path, size: f.size, mtime: f.mtime, missing: f.missing, live: live, day: f.day});
      }
    });
    var sign = sortChoice === 'newest' ? -1 : 1;
    out.sort(function (a, b) {
      if (sortChoice === 'name') {
        return collator.compare(baseName(a.path), baseName(b.path)) || collator.compare(a.path, b.path);
      }
      return sign * compareFiles(a, b);
    });
    lists[key] = out;
    return out;
  }

  function dayHasLive(files, path) {
    var day = dayDirOf(path);
    if (day === '' || parentDir(path) !== day || !isLiveStillName(path)) {
      return false;
    }
    var wanted = clipNames(baseName(path));
    var liveDir = day + '/Live';
    return files.some(function (f) {
      return parentDir(f.path) === liveDir && /\.mov$/i.test(f.path) &&
        wanted.indexOf(baseName(f.path).toLowerCase()) >= 0;
    });
  }

  function typeHash(id, kind) {
    return '#/f/' + id + '/type?kind=' + kind;
  }

  function fileHash(id, path, kind) {
    return '#/f/' + id + '/file?path=' + encodeURIComponent(path) + (kind ? '&type=' + kind : '');
  }

  function previewURL(id, path, versionID) {
    return '/backup/api/folders/' + id + '/file/preview?path=' + encodeURIComponent(path) + '&version_id=' + versionID;
  }

  /* ---------- media primitives (kept from the original page) ---------- */
  var noHEIC = 'data:,';
  var heicUnsupported = 'This browser cannot show HEIC photos. Use Download to get the file.';

  function showPhoto(box, src, alt, heic, onDone) {
    box.textContent = '';
    var status = addText(box, 'Loading photo\u2026', 'p', 'meta');
    var img = el('img');
    img.className = 'photo';
    img.alt = alt;
    img.addEventListener('load', function () {
      status.remove();
      onDone(false);
    });
    img.addEventListener('error', function () {
      var unsupported = img.currentSrc === noHEIC;
      box.textContent = '';
      box.classList.add('failed');
      if (unsupported) {
        addText(box, heicUnsupported, 'p', 'meta photo-unsupported');
        onDone(true);
        return;
      }
      addText(box, 'This photo could not be shown. Reload the page to try again, or use Download to get the file.', 'p', 'meta photo-error');
    });
    if (!heic) {
      img.src = src;
      box.appendChild(img);
      return;
    }
    var picture = el('picture');
    var source = el('source');
    source.type = 'image/heic';
    source.srcset = src;
    picture.appendChild(source);
    picture.appendChild(img);
    box.appendChild(picture);
    img.src = noHEIC;
  }

  var connectionLost = 'The connection was lost. Reload the page to try again.';

  function isNetworkError(video) {
    return video.error !== null && video.error.code === 2;
  }

  function showVideo(box, src, label) {
    var video = el('video');
    video.className = 'video';
    video.controls = true;
    video.preload = 'metadata';
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', label);
    function fail() {
      if (!video.isConnected) {
        return;
      }
      var message = isNetworkError(video) ? connectionLost : 'This video could not be played here. Use Download to get the file.';
      video.removeAttribute('src');
      video.load();
      box.textContent = '';
      box.classList.add('failed');
      addText(box, message, 'p', 'meta video-error');
    }
    video.addEventListener('error', fail);
    video.addEventListener('loadedmetadata', function () {
      if (video.videoWidth === 0) {
        fail();
      }
    });
    box.appendChild(video);
    video.src = src + '#t=0.001';
  }

  function findClip(id, filePath) {
    var liveDir = liveDirOf(parentDir(filePath));
    var wanted = clipNames(baseName(filePath));
    return api('GET', '/folders/' + id + '/tree?dir=' + encodeURIComponent(liveDir)).then(function (tree) {
      var entries = tree.entries || [];
      for (var w = 0; w < wanted.length; w += 1) {
        for (var i = 0; i < entries.length; i += 1) {
          var e = entries[i];
          if (e.type === 'file' && e.file && e.name.toLowerCase() === wanted[w]) {
            return {path: liveDir + '/' + e.name, versionID: e.file.current.id};
          }
        }
      }
      return null;
    }).catch(function () {
      return null;
    });
  }

  function addLiveMotion(box, src, clipOnly, label, onPicture) {
    var video = el('video');
    video.className = 'live-video';
    video.muted = true;
    video.preload = 'auto';
    if (clipOnly) {
      video.preload = 'metadata';
    }
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-hidden', 'true');
    var button = el('button');
    button.type = 'button';
    button.className = 'btn secondary sm live-button';
    button.textContent = 'Play motion';
    var note = box.querySelector('.photo-unsupported');
    var wanted = false;
    var failed = false;

    function stop() {
      wanted = false;
      video.pause();
      box.classList.remove('playing');
      button.textContent = 'Play motion';
    }
    function fail() {
      if (failed || !video.isConnected) {
        return;
      }
      failed = true;
      var lost = isNetworkError(video);
      stop();
      video.removeAttribute('src');
      video.load();
      video.remove();
      button.remove();
      box.classList.remove('live', 'clip-only');
      if (clipOnly) {
        note.textContent = heicUnsupported;
        addText(box, lost ? connectionLost : 'This browser cannot play its motion either.', 'p', 'meta clip-note');
        return;
      }
      addText(box, lost ? connectionLost : 'The motion could not be played here.', 'p', 'meta live-note');
    }
    function start() {
      if (wanted || failed || !video.isConnected) {
        return;
      }
      wanted = true;
      button.textContent = 'Loading\u2026';
      video.currentTime = 0;
      var playing = video.play();
      if (playing) {
        playing.catch(function (err) {
          if (!wanted || err.name === 'AbortError') {
            return;
          }
          stop();
          if (err.name === 'NotSupportedError') {
            fail();
          }
        });
      }
    }

    video.addEventListener('playing', function () {
      if (wanted) {
        box.classList.add('playing');
        button.textContent = 'Stop';
      }
    });
    video.addEventListener('ended', stop);
    video.addEventListener('pause', function () {
      if (wanted && video.paused) {
        stop();
      }
    });
    video.addEventListener('error', fail);
    video.addEventListener('loadedmetadata', function () {
      if (video.videoWidth === 0) {
        fail();
        return;
      }
      if (clipOnly && !failed) {
        note.textContent = 'This browser cannot show HEIC photos. The picture below is from the motion clip. Use Download to get the photo.';
        box.classList.add('live', 'clip-only');
        box.insertBefore(button, video);
        video.removeAttribute('aria-hidden');
        video.setAttribute('aria-label', label);
        onPicture();
      }
    });
    box.addEventListener('click', function () {
      if (clipOnly && !box.classList.contains('clip-only')) {
        return;
      }
      if (wanted) {
        stop();
      } else {
        start();
      }
    });

    if (clipOnly) {
      box.appendChild(video);
      video.src = src + '#t=0.001';
      return;
    }
    box.classList.add('live');
    box.appendChild(video);
    box.parentNode.insertBefore(button, box);
    button.addEventListener('click', function () {
      if (wanted) {
        stop();
      } else {
        start();
      }
    });
    video.src = src;
  }

  function stepButton(buttonID, text, id, path, kind) {
    var button = el('button', 'btn secondary sm');
    button.type = 'button';
    button.id = buttonID;
    button.setAttribute('aria-label', text);
    if (buttonID === 'photo-prev') {
      button.appendChild(icon('back', 16));
    }
    addText(button, text, 'span');
    if (buttonID === 'photo-next') {
      button.appendChild(icon('chev', 16));
    }
    button.disabled = path === undefined;
    button.addEventListener('click', function () {
      steppedBy = buttonID;
      // replace, so that Back returns to the list and not through every photo.
      location.replace(fileHash(id, path, kind));
    });
    return button;
  }

  function renderPhotoNav(row, id, filePath, paths, focusID, kind) {
    var i = paths.indexOf(filePath);
    if (i < 0 || paths.length < 2) {
      row.hidden = true;
      return;
    }
    row.hidden = false;
    row.appendChild(stepButton('photo-prev', 'Previous', id, paths[i - 1], kind));
    var count;
    var big = '';
    if (kind === 'day') {
      var day = dayDirOf(filePath);
      var dayItems = paths.filter(function (p) {
        return dayDirOf(p) === day;
      });
      count = (dayItems.indexOf(filePath) + 1).toLocaleString() + ' of ' + dayItems.length.toLocaleString();
      big = dayTitle(day);
    } else {
      count = (kind ? kinds[kind].one : 'Photo') + ' ' + (i + 1).toLocaleString() + ' of ' + paths.length.toLocaleString();
      if (kind) {
        big = kinds[kind].title;
      }
    }
    var counter = el('span', 'pcount');
    if (big) {
      counter.appendChild(el('strong', '', big));
    }
    counter.appendChild(document.createTextNode(count));
    row.appendChild(counter);
    row.appendChild(stepButton('photo-next', 'Next', id, paths[i + 1], kind));
    if (focusID !== null) {
      var target = row.querySelector('#' + focusID);
      if (target) {
        if (target.disabled) {
          target = row.querySelector(focusID === 'photo-prev' ? '#photo-next' : '#photo-prev');
        }
        if (target) {
          target.focus({preventScroll: true});
        }
      }
    }
  }

  function loadPhotoNav(token, row, id, filePath, focusID, kind) {
    if (kind) {
      var read = function () {
        var cached = media !== null && media.id === id;
        loadMedia(id).then(function (files) {
          if (token !== routeToken) {
            return;
          }
          var paths = filterMedia(files, kind).map(function (f) {
            return f.path;
          });
          if (cached && paths.indexOf(filePath) < 0) {
            media = null;
            read();
            return;
          }
          renderPhotoNav(row, id, filePath, paths, focusID, kind);
        }).catch(function () {
          // The file still shows without the step buttons.
        });
      };
      read();
      return;
    }
    var dir = parentDir(filePath);
    if (siblings !== null && siblings.id === id && siblings.dir === dir && siblings.paths.indexOf(filePath) >= 0) {
      renderPhotoNav(row, id, filePath, siblings.paths, focusID, null);
      return;
    }
    api('GET', '/folders/' + id + '/tree?dir=' + encodeURIComponent(dir)).then(function (tree) {
      if (token !== routeToken) {
        return;
      }
      siblings = {id: id, dir: dir, paths: photoPaths(dir, sortEntries(dir, tree.entries || []))};
      renderPhotoNav(row, id, filePath, siblings.paths, focusID, null);
    }).catch(function () {
      // The photo still shows without the step buttons.
    });
  }

  function addSwipe(box, row) {
    var start = null;
    box.addEventListener('touchstart', function (event) {
      start = null;
      if (event.touches.length !== 1) {
        return;
      }
      var touch = event.touches[0];
      if (touch.clientX < 24 || touch.clientX > window.innerWidth - 24) {
        return;
      }
      if (window.visualViewport && window.visualViewport.scale > 1) {
        return;
      }
      if (box.classList.contains('video-box') && box.querySelector('video') !== null &&
          touch.clientY > box.getBoundingClientRect().bottom - 80) {
        return;
      }
      start = {x: touch.clientX, y: touch.clientY, time: event.timeStamp};
    }, {passive: true});
    box.addEventListener('touchend', function (event) {
      if (start === null) {
        return;
      }
      var dx = event.changedTouches[0].clientX - start.x;
      var dy = event.changedTouches[0].clientY - start.y;
      var time = event.timeStamp - start.time;
      start = null;
      if (Math.abs(dx) < 60 || Math.abs(dx) <= 2 * Math.abs(dy) || time >= 800) {
        return;
      }
      var button = row.querySelector(dx < 0 ? '#photo-next' : '#photo-prev');
      if (button !== null && !button.disabled) {
        button.click();
      }
    }, {passive: true});
  }

  /* ---------- warnings, errors, api, session ---------- */
  var stillOnComputerWarning = 'This file was on a computer at the last backup. A computer that still has it copies it back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';
  var phoneImportWarning = 'Phone import added this file. If a computer has a copy, it copies the file back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';

  // The warning for a file that is not marked missing. versions: every live version of the file.
  function computerWarning(versions) {
    var imported = versions.length > 0 && versions.every(function (v) {
      return v.device_name === 'phone import';
    });
    return imported ? phoneImportWarning : stillOnComputerWarning;
  }

  // Phone keyboards type curly quotes, which a folder name does not usually have.
  function straightQuotes(text) {
    return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  }

  function api(method, path, body) {
    function dropMedia() {
      if (method !== 'GET') {
        media = null;
        state.folders = null;
      }
    }
    dropMedia();
    return fetch('/backup/api' + path, {
      method: method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : {'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body)
    }).catch(function () {
      dropMedia();
      var err = new Error('network');
      err.status = 0;
      throw err;
    }).then(function (res) {
      dropMedia();
      if (res.status === 200 || res.status === 201 || res.status === 204) {
        hadSession = true;
        remember(sessionStorage, 'cb-auto-sign-in', null);
      }
      if (res.status === 204) {
        setSignedIn(true);
        return null;
      }
      if (res.status === 200 || res.status === 201) {
        setSignedIn(true);
        return res.json().catch(function () {
          var err = new Error('bad response');
          err.status = 0;
          throw err;
        });
      }
      if (res.status === 401) {
        viewSignIn();
        var signedOutErr = new Error('signed out');
        signedOutErr.status = 401;
        signedOutErr.signedOut = true;
        throw signedOutErr;
      }
      return res.json().catch(function () {
        return null;
      }).then(function (data) {
        if (res.status === 503 && data && data.error === 'auth_check_unavailable') {
          setSignedIn(false);
          stopMedia();
          view.textContent = '';
          view.appendChild(stateBlock({
            kind: 'error', compact: true, icon: 'alertc',
            title: 'The server cannot check your sign-in right now.',
            text: 'Try again later.'
          }));
          var checkErr = new Error('auth check unavailable');
          checkErr.status = 503;
          checkErr.signedOut = true;
          throw checkErr;
        }
        var code = data && typeof data.error === 'string' ? data.error : null;
        // A 401 or the 503 sign-in check already signed the page out. Any other
        // answer means the session exists, so keep the shell navigation available.
        setSignedIn(true);
        var err = new Error('http ' + res.status);
        err.status = res.status;
        err.code = code;
        throw err;
      });
    });
  }

  function recall(store, key) {
    try {
      return store.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function remember(store, key, value) {
    try {
      if (value === null) {
        store.removeItem(key);
      } else {
        store.setItem(key, value);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function viewSignIn() {
    setSignedIn(false);
    siblings = null;
    lastFile = null;
    lastDay = null;
    media = null;
    state.folders = null;
    stopMedia();
    view.textContent = '';
    var wrap = el('div', 'signwrap');
    var panel = el('section', 'panel');
    panel.setAttribute('aria-labelledby', 'soTitle');
    var st = el('div', 'state');
    var sic = el('span', 'sic');
    sic.setAttribute('aria-hidden', 'true');
    sic.appendChild(icon('key', 25));
    st.appendChild(sic);
    var h1 = el('h1', 'state-title', 'You are signed out.');
    h1.id = 'soTitle';
    h1.tabIndex = -1;
    st.appendChild(h1);
    st.appendChild(el('p', '', 'Sign in again to see your folders, files and the bin.'));
    var again = link('/backup/oauth/start', 'Sign in', 'btn primary');
    again.addEventListener('click', function () {
      remember(localStorage, 'cb-signed-out', null);
    });
    st.appendChild(again);
    panel.appendChild(st);
    wrap.appendChild(panel);
    view.appendChild(wrap);
    document.title = 'Signed out \u00b7 Cloud Backup';
    h1.focus({preventScroll: true});
    if (!hadSession && !recall(localStorage, 'cb-signed-out') && !recall(sessionStorage, 'cb-auto-sign-in')) {
      if (remember(sessionStorage, 'cb-auto-sign-in', '1')) {
        location.replace('/backup/oauth/start');
      }
    }
  }

  /* ---------- navigation shell ---------- */
  var NAV_ITEMS = [['folders', 'Folders', '#/'], ['bin', 'Bin', '#/bin'], ['search', 'Search', '#/search'], ['history', 'History', '#/history'], ['devices', 'Devices', '#/devices']];
  var TAB_ICONS = {folders: 'folder', bin: 'bin', search: 'search', history: 'clock', devices: 'monitor'};

  function ensureNav() {
    if (!signedIn) {
      return;
    }
    if (nav.querySelector('a') === null) {
      NAV_ITEMS.forEach(function (item) {
        var a = link(item[2], item[1]);
        a.setAttribute('data-nav', item[0]);
        nav.appendChild(a);
      });
    }
    if (tabbar.querySelector('a') === null) {
      NAV_ITEMS.forEach(function (item) {
        var a = link(item[2], '');
        a.setAttribute('data-nav', item[0]);
        a.appendChild(icon(TAB_ICONS[item[0]], 21));
        a.appendChild(el('span', '', item[1]));
        tabbar.appendChild(a);
      });
    }
    markNavLinks();
  }

  function markNavLinks() {
    [nav, tabbar].forEach(function (bar) {
      Array.prototype.forEach.call(bar.querySelectorAll('a'), function (a) {
        if (a.getAttribute('data-nav') === currentNav) {
          a.setAttribute('aria-current', 'page');
        } else {
          a.removeAttribute('aria-current');
        }
      });
    });
  }

  function markNav(path) {
    var active = path.indexOf('#/f/') === 0 || path === '#/' || path === '' ? 'folders' : path.replace('#/', '').split('?')[0];
    currentNav = active;
    if (signedIn) {
      ensureNav();
    }
  }

  function setSignedIn(on) {
    signedIn = on;
    document.body.dataset.signedout = on ? '0' : '1';
    if (!on) {
      nav.textContent = '';
      tabbar.textContent = '';
    } else {
      ensureNav();
    }
  }

  /* ---------- theme panel ---------- */
  var SCHEMES = {
    aurora: [['nebula', 'Nebula'], ['ember', 'Ember'], ['tide', 'Tide'], ['flora', 'Flora'], ['dusk', 'Dusk'], ['ice', 'Ice']],
    paper: [['violet', 'Violet'], ['terracotta', 'Terracotta'], ['forest', 'Forest'], ['harbor', 'Harbor'], ['plum', 'Plum'], ['ochre', 'Ochre']]
  };
  var FAMILY_LABEL = {aurora: ['Aurora', 'Dark'], paper: ['Paper', 'Light']};
  var FALLBACK_SCHEME = {aurora: 'nebula', paper: 'violet'};

  function schemeName(family, scheme) {
    var list = SCHEMES[family] || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i][0] === scheme) {
        return list[i][1];
      }
    }
    return scheme;
  }

  function renderThemePanel() {
    var panel = document.getElementById('themePanel');
    var apiTheme = window.homelabTheme;
    if (!panel || !apiTheme) {
      return;
    }
    var cur = apiTheme.get();
    panel.textContent = '';
    var inner = el('div', 'theme-inner');
    var fams = el('div', 'theme-families');
    fams.setAttribute('role', 'group');
    fams.setAttribute('aria-label', 'Theme family');
    ['aurora', 'paper'].forEach(function (fam) {
      var sch = fam === cur.family ? cur.scheme : apiTheme.lastSchemeFor(fam);
      var card = el('button', 'famcard');
      card.type = 'button';
      card.setAttribute('data-family', fam);
      card.setAttribute('aria-pressed', String(fam === cur.family));
      var prev = el('span', 'famprev');
      prev.setAttribute('data-theme', fam);
      prev.setAttribute('data-scheme', sch);
      prev.setAttribute('aria-hidden', 'true');
      ['a', 'b', 'c', 'd'].forEach(function (cls) {
        prev.appendChild(el('i', cls));
      });
      card.appendChild(prev);
      var name = el('span', 'famcard-name');
      name.appendChild(document.createTextNode(FAMILY_LABEL[fam][0]));
      name.appendChild(el('small', '', FAMILY_LABEL[fam][1] + ' \u00b7 ' + schemeName(fam, sch)));
      card.appendChild(name);
      card.addEventListener('click', function () {
        chooseTheme(fam, apiTheme.lastSchemeFor(fam), '.famcard[data-family="' + fam + '"]');
      });
      fams.appendChild(card);
    });
    inner.appendChild(fams);

    var schemes = el('div', 'theme-schemes');
    schemes.setAttribute('role', 'group');
    schemes.setAttribute('aria-label', 'Colour scheme');
    (SCHEMES[cur.family] || []).forEach(function (pair) {
      var code = pair[0];
      var tile = el('button', 'scheme');
      tile.type = 'button';
      tile.setAttribute('data-scheme', code);
      tile.setAttribute('aria-pressed', String(code === cur.scheme));
      var dots = el('span', 'dots');
      dots.setAttribute('data-theme', cur.family);
      dots.setAttribute('data-scheme', code);
      dots.setAttribute('aria-hidden', 'true');
      for (var i = 0; i < 3; i += 1) {
        dots.appendChild(el('i'));
      }
      tile.appendChild(dots);
      tile.appendChild(el('span', '', pair[1]));
      var tick = icon('check', 16);
      tick.setAttribute('class', 'tick');
      tile.appendChild(tick);
      tile.addEventListener('click', function () {
        chooseTheme(cur.family, code, '.scheme[data-scheme="' + code + '"]');
      });
      schemes.appendChild(tile);
    });
    inner.appendChild(schemes);
    panel.appendChild(inner);
  }

  function chooseTheme(family, scheme, selector) {
    var apiTheme = window.homelabTheme;
    if (!apiTheme) {
      return;
    }
    apiTheme.set(family + '-' + scheme);
    var panel = document.getElementById('themePanel');
    if (panel && !panel.hidden && selector) {
      var target = panel.querySelector(selector);
      if (target) {
        target.focus();
      }
    }
  }

  function setThemeOpen(open, noFocus) {
    var panel = document.getElementById('themePanel');
    var btn = document.getElementById('themeBtn');
    if (!panel || !btn) {
      return;
    }
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      renderThemePanel();
      if (!noFocus) {
        var first = panel.querySelector('button');
        if (first) {
          first.focus();
        }
      }
    }
  }

  /* ---------- shared UI builders ---------- */
  function liveAnnounce(node, text) {
    if (!node) {
      return;
    }
    node.textContent = '';
    window.setTimeout(function () {
      node.textContent = text;
    }, 30);
  }

  function announce(text) {
    liveAnnounce(document.getElementById('announcer'), text);
  }

  var toastTimer = null;

  function closeToast() {
    var node = document.getElementById('toast');
    if (node) {
      node.hidden = true;
      node.textContent = '';
    }
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function toast(msg) {
    var node = document.getElementById('toast');
    if (!node) {
      return;
    }
    node.textContent = '';
    var tick = icon('check', 17);
    tick.setAttribute('class', 'tick');
    node.appendChild(tick);
    node.appendChild(el('span', 'tmsg', msg));
    var close = el('button', 'tdismiss');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.appendChild(icon('x', 14));
    close.addEventListener('click', closeToast);
    node.appendChild(close);
    node.hidden = false;
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
    }
    toastTimer = window.setTimeout(function () {
      node.hidden = true;
      toastTimer = null;
    }, 7000);
  }

  function errorCopy(err) {
    var status = err && typeof err.status === 'number' ? err.status : 0;
    var code = err ? err.code : null;
    if (code === 'folder_in_bin') {
      return {title: 'This folder is in the bin.', text: '', openBin: true};
    }
    if (code === 'restore_file_first') {
      return {title: 'Restore the file first.', text: ''};
    }
    if (code === 'restore_folder_first') {
      return {title: 'Restore the folder first.', text: ''};
    }
    if (status === 0) {
      return {title: 'Cannot reach the server.', text: 'Check that this device is online, then try again.'};
    }
    if (status === 507 && code) {
      return {title: code, text: 'Try again in a moment.'};
    }
    return {title: 'The server could not answer (HTTP ' + status + ').', text: 'Try again in a moment.'};
  }

  function actionErrorMessage(err) {
    var status = err && typeof err.status === 'number' ? err.status : 0;
    var code = err ? err.code : null;
    if (code === 'folder_in_bin') {
      return 'This folder is in the bin.';
    }
    if (code === 'restore_file_first') {
      return 'Restore the file first.';
    }
    if (code === 'restore_folder_first') {
      return 'Restore the folder first.';
    }
    if (status === 507 && code) {
      return code;
    }
    if (status === 0) {
      return 'Cannot reach the server.';
    }
    return 'The server answered HTTP ' + status + '. Nothing was changed.';
  }

  function showBanner(message) {
    var old = view.querySelector('.banner');
    if (old) {
      old.remove();
    }
    var banner = el('div', 'banner');
    banner.setAttribute('role', 'alert');
    banner.appendChild(icon('warn', 18));
    var main = el('div', 'bmain');
    main.appendChild(el('strong', '', 'That did not work'));
    main.appendChild(el('p', '', message));
    banner.appendChild(main);
    var dismiss = el('button', 'dismiss', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', function () {
      banner.remove();
    });
    banner.appendChild(dismiss);
    view.insertBefore(banner, view.firstChild);
  }

  function actionError(err) {
    if (err && err.signedOut) {
      return;
    }
    showBanner(actionErrorMessage(err));
  }

  function stateBlock(o) {
    var panel = el('section', 'panel');
    var st = el('div', 'state ' + (o.kind || '') + (o.compact ? ' compact' : ''));
    if (o.icon) {
      var sic = el('span', 'sic');
      sic.setAttribute('aria-hidden', 'true');
      sic.appendChild(icon(o.icon, 25));
      st.appendChild(sic);
    }
    var title = el(o.h1 ? 'h1' : 'h2', 'state-title', o.title || '');
    if (o.h1) {
      title.tabIndex = -1;
    }
    st.appendChild(title);
    if (o.text) {
      var p = el('p');
      fill(p, o.text);
      st.appendChild(p);
    }
    if (o.actions) {
      var wrap = el('div', 'row-actions');
      (Array.isArray(o.actions) ? o.actions : [o.actions]).forEach(function (a) {
        wrap.appendChild(a);
      });
      st.appendChild(wrap);
    }
    panel.appendChild(st);
    return panel;
  }

  function errorBlock(err, onRetry) {
    var info = errorCopy(err);
    var actions = [];
    if (info.openBin) {
      actions.push(link('#/bin', 'Open the bin', 'btn secondary'));
    }
    if (onRetry) {
      var retry = el('button', 'btn primary');
      retry.type = 'button';
      retry.appendChild(icon('refresh', 17));
      retry.appendChild(document.createTextNode('Try again'));
      retry.addEventListener('click', onRetry);
      actions.push(retry);
    }
    return stateBlock({
      kind: 'error', icon: 'alertc', title: info.title, text: info.text,
      actions: actions.length ? actions : null
    });
  }

  function showError(container, err, onRetry) {
    if (err && err.signedOut) {
      return;
    }
    if (container === view) {
      stopMedia();
    }
    container.textContent = '';
    container.appendChild(errorBlock(err, onRetry));
  }

  function skelLine(width, cls) {
    var s = el('span', 'sk ' + (cls || 'l1'));
    if (width) {
      s.style.width = width;
    }
    return s;
  }

  function skeletonRows(count, variant) {
    var panel = el('section', 'panel pad0');
    panel.setAttribute('aria-hidden', 'true');
    for (var i = 0; i < count; i += 1) {
      var row = el('div', 'skrow');
      var sq = el('span', 'sk sq');
      if (variant === 'day') {
        sq.style.width = '46px';
        sq.style.height = '46px';
        sq.style.borderRadius = '11px';
      }
      row.appendChild(sq);
      var grow = el('span', 'grow');
      if (variant === 'bin') {
        var l3b = el('span', 'sk l3 w60');
        grow.appendChild(l3b);
        grow.appendChild(el('span', 'sk l2 w40'));
        grow.appendChild(el('span', 'sk l1 w24'));
      } else if (variant === 'history') {
        var line = el('span', 'sk l2');
        line.style.width = '36px';
        row.appendChild(line);
        grow.appendChild(el('span', 'sk l3 w40'));
        grow.appendChild(el('span', 'sk l2 w60'));
      } else {
        grow.appendChild(el('span', 'sk l3 w40'));
        grow.appendChild(el('span', 'sk l2 ' + (variant === 'rows' ? 'w24' : 'w60')));
      }
      row.appendChild(grow);
      row.appendChild(el('span', 'sk l2 w18'));
      panel.appendChild(row);
    }
    return panel;
  }

  function pageHead(title, subParts) {
    var node = el('div', 'pagehead');
    var main = el('div', 'ph-main');
    var h1 = el('h1', 'h1', title || '');
    h1.tabIndex = -1;
    main.appendChild(h1);
    var sub = el('p', 'sub');
    fill(sub, subParts || []);
    sub.hidden = !(subParts && subParts.length);
    main.appendChild(sub);
    node.appendChild(main);
    return {node: node, h1: h1, sub: sub, main: main};
  }

  function setHead(head, title, parts) {
    head.h1.textContent = title || '';
    fill(head.sub, parts || []);
    head.sub.hidden = !(parts && parts.length);
  }

  function crumbs(items) {
    var navEl = el('nav', 'crumbs');
    navEl.setAttribute('aria-label', 'Breadcrumb');
    if (items.length > 1) {
      var backItem = items[items.length - 2];
      var back = link(backItem.href, '', 'crumb-back');
      back.appendChild(icon('back', 17));
      back.appendChild(document.createTextNode(backItem.label));
      navEl.appendChild(back);
    }
    var full = el('span', 'crumb-full');
    items.forEach(function (it, i) {
      if (i > 0) {
        var sep = el('span', 'sep', '\u203a');
        sep.setAttribute('aria-hidden', 'true');
        full.appendChild(sep);
      }
      if (i === items.length - 1) {
        var cur = el('span', '', it.label);
        cur.setAttribute('aria-current', 'page');
        full.appendChild(cur);
      } else {
        full.appendChild(link(it.href, it.label));
      }
    });
    navEl.appendChild(full);
    return navEl;
  }

  function setCrumbs(slot, items) {
    slot.textContent = '';
    slot.appendChild(crumbs(items));
  }

  function kindBar(id, current, folder) {
    var bar = el('nav', 'kinds');
    bar.setAttribute('aria-label', 'View');
    var items = [['', 'By day', ''], ['photos', 'Photos', ''], ['live', 'Live Photos', ''], ['videos', 'Videos', '']];
    if (folder && folder.missing_file_count > 0) {
      items.push(['missing', 'Not on computer', folder.missing_file_count.toLocaleString()]);
    }
    items.forEach(function (it) {
      var href = it[0] === '' ? '#/f/' + id + '?dir=' : typeHash(id, it[0]);
      var a = link(href, '', 'kp');
      a.appendChild(document.createTextNode(it[1]));
      if (it[2]) {
        a.appendChild(document.createTextNode(' '));
        a.appendChild(el('span', 'n', it[2]));
      }
      if (it[0] === current) {
        a.setAttribute('aria-current', 'page');
      }
      bar.appendChild(a);
    });
    return bar;
  }

  function subbarNode() {
    return el('div', 'subbar');
  }

  /* ---------- backup calendar / month strip ---------- */
  function buildCalendar(id, dayEntries) {
    if (dayEntries.length === 0) {
      return null;
    }
    var byMonth = {};
    dayEntries.forEach(function (d) {
      if (!byMonth[d.month]) {
        byMonth[d.month] = [];
      }
      byMonth[d.month].push(d);
    });
    var months = Object.keys(byMonth).sort().reverse();
    var total = dayEntries.length;
    var range = months.length === 1 ? monthLong(months[0]) : monthShort(months[months.length - 1]) + ' \u2013 ' + monthShort(months[0]);
    var panel = el('section', 'panel cal-panel');
    panel.setAttribute('aria-labelledby', 'calTitle');
    var calHead = el('div', 'cal-head');
    var h2 = el('h2', 'h2', 'Backup calendar');
    h2.id = 'calTitle';
    calHead.appendChild(h2);
    panel.appendChild(calHead);
    panel.appendChild(el('p', 'cal-sub', total + ' days \u00b7 ' + range));
    var monthsWrap = el('div', 'cal-months');
    var today = todayKey();
    var todayMonth = today.slice(0, 7);
    var todayDay = dayParts(today).d;
    months.forEach(function (mk) {
      var entries = byMonth[mk].slice().sort(function (a, b) {
        return dayParts(a.key).d - dayParts(b.key).d;
      });
      var p = dayParts(mk + '-01');
      var startDow = (new Date(Date.UTC(p.y, p.m - 1, 1)).getUTCDay() + 6) % 7;
      var inMonth = new Date(Date.UTC(p.y, p.m, 0)).getUTCDate();
      var map = {};
      entries.forEach(function (d) {
        map[dayParts(d.key).d] = d;
      });
      var rovingD = dayParts(entries[0].key).d;
      if (mk === todayMonth && map[todayDay]) {
        rovingD = todayDay;
      }
      var monthBox = el('div', 'cal-month');
      monthBox.setAttribute('data-month', mk);
      var grid = el('div', 'cal-grid');
      grid.setAttribute('role', 'grid');
      grid.setAttribute('data-month', mk);
      grid.setAttribute('aria-label', monthLong(mk) + ', ' + entries.length + ' days backed up');
      var mhead = el('div', 'cal-mhead');
      var mname = el('span', 'cal-mname', monthLong(mk));
      var mcount = el('span', 'cal-mcount', entries.length + ' days');
      mhead.appendChild(mname);
      mhead.appendChild(mcount);
      monthBox.appendChild(mhead);
      var dow = el('div', 'cal-row');
      dow.setAttribute('role', 'row');
      var dows = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
      var dowsFull = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
      for (var w = 0; w < 7; w += 1) {
        var dh = el('span', 'cal-dow', dows[w]);
        dh.setAttribute('role', 'columnheader');
        dh.setAttribute('aria-label', dowsFull[w]);
        dow.appendChild(dh);
      }
      grid.appendChild(dow);
      var cells = [];
      for (var i = 0; i < startDow; i += 1) {
        var blank = el('span', 'cal-cell');
        blank.setAttribute('aria-hidden', 'true');
        cells.push(blank);
      }
      for (var d = 1; d <= inMonth; d += 1) {
        var dd = map[d];
        if (dd) {
          var isToday = dd.key === today;
          var cell = link('#/f/' + id + '?dir=' + encodeURIComponent(dd.name), '', 'cal-cell on');
          cell.setAttribute('role', 'gridcell');
          cell.setAttribute('tabindex', String(d === rovingD ? 0 : -1));
          cell.setAttribute('aria-label', dayLong(dd.key) + ' \u2014 open this day');
          if (isToday) {
            cell.setAttribute('aria-current', 'date');
          }
          cell.textContent = String(d);
          cells.push(cell);
        } else {
          var off = el('span', 'cal-cell', String(d));
          off.setAttribute('role', 'gridcell');
          off.setAttribute('aria-label', d + ' ' + MON[p.m - 1] + ', no backup');
          cells.push(off);
        }
      }
      for (var r = 0; r < cells.length; r += 7) {
        var row = el('div', 'cal-row');
        row.setAttribute('role', 'row');
        cells.slice(r, r + 7).forEach(function (c) {
          row.appendChild(c);
        });
        grid.appendChild(row);
      }
      monthBox.appendChild(grid);
      monthsWrap.appendChild(monthBox);
    });
    panel.appendChild(monthsWrap);
    var legend = el('p', 'cal-legend');
    var l1 = el('span');
    l1.appendChild(el('i', 'sw-on'));
    l1.appendChild(document.createTextNode('Day in backup'));
    var l2 = el('span');
    l2.appendChild(el('i', 'sw-today'));
    l2.appendChild(document.createTextNode('Today'));
    legend.appendChild(l1);
    legend.appendChild(l2);
    panel.appendChild(legend);
    return panel;
  }

  function buildMonthStrip(months, countText) {
    var strip = el('div', 'monthstrip');
    if (!months || months.length === 0) {
      strip.appendChild(el('span', 'strip-count', countText || ''));
      strip.appendChild(sortControl(null, {hideLabel: true}));
      return strip;
    }
    var chips = el('div', 'mchips');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Jump to month');
    months.forEach(function (m, i) {
      var chip = el('button', 'mchip', monthShort(m.key));
      chip.type = 'button';
      chip.setAttribute('data-month', m.key);
      if (i === 0) {
        chip.setAttribute('aria-current', 'true');
      }
      chip.addEventListener('click', function () {
        var head = document.getElementById('m-' + m.key);
        if (head) {
          head.scrollIntoView({block: 'start'});
          head.querySelector('.mtitle').focus({preventScroll: true});
        }
        Array.prototype.forEach.call(chips.querySelectorAll('.mchip'), function (c) {
          if (c.getAttribute('data-month') === m.key) {
            c.setAttribute('aria-current', 'true');
          } else {
            c.removeAttribute('aria-current');
          }
        });
      });
      chips.appendChild(chip);
    });
    strip.appendChild(chips);
    strip.appendChild(sortControl(null, {hideLabel: true}));
    return strip;
  }

  /* ---------- row builders ---------- */
  function fileIconNode(path) {
    var tile = el('span', 'ficon');
    tile.setAttribute('aria-hidden', 'true');
    if (isPhotoName(path)) {
      tile.classList.add('photo');
      tile.appendChild(icon('photo', 19));
    } else if (isVideoName(path)) {
      tile.appendChild(icon('video', 19));
    } else {
      tile.appendChild(icon('file', 19));
    }
    return tile;
  }

  function nameExtNode(name) {
    var parts = splitExt(name);
    var frag = document.createDocumentFragment();
    frag.appendChild(document.createTextNode(parts[0]));
    if (parts[1]) {
      frag.appendChild(el('span', 'ext', parts[1]));
    }
    return frag;
  }

  // Back on a list, the page shows the row that the user left.
  function returnToRow(attr, value) {
    // A sort change or a reload keeps its own scroll.
    if (currentRouteOpts && currentRouteOpts.keepScroll) {
      return false;
    }
    var rows = view.querySelectorAll('.drow[' + attr + ']');
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i].getAttribute(attr) === value) {
        rows[i].scrollIntoView({block: 'center', behavior: 'instant'});
        return true;
      }
    }
    return false;
  }

  function returnToList(id) {
    var target = lastFile;
    lastFile = null;
    return target !== null && target.id === id && returnToRow('data-path', target.path);
  }

  function dayRowNode(id, entry) {
    var name = entry.name;
    var key = name.slice(0, 10);
    var suffix = name.slice(10).trim();
    var p = dayParts(key);
    var today = key === todayKey();
    var row = el('div', 'drow');
    row.setAttribute('data-day', name);
    var tile = el('span', 'dtile' + (today ? ' today' : ''));
    tile.setAttribute('aria-hidden', 'true');
    tile.appendChild(el('span', 'dnum', String(p.d)));
    tile.appendChild(el('span', 'ddow', DOW3[dayDate(key).getUTCDay()]));
    row.appendChild(tile);
    var text = el('span', 'dtext');
    var linkEl = link('#/f/' + id + '?dir=' + encodeURIComponent(name), '', 'rowlink');
    linkEl.appendChild(document.createTextNode(DOWL[dayDate(key).getUTCDay()] + (suffix ? ' \u00b7 ' + suffix : '')));
    text.appendChild(linkEl);
    row.appendChild(text);
    if (today) {
      row.appendChild(el('span', 'chip accent', 'Today'));
    }
    if (entry.missing_since !== null && entry.missing_since !== undefined) {
      row.appendChild(el('span', 'chip warn', 'Not on computer'));
    }
    var chev = el('span', 'chevr');
    chev.setAttribute('aria-hidden', 'true');
    chev.appendChild(icon('chev', 16));
    row.appendChild(chev);
    return row;
  }

  function dirRowNode(id, entry, dir) {
    var path = dir === '' ? entry.name : dir + '/' + entry.name;
    var row = el('div', 'drow');
    var tile = el('span', 'ficon');
    tile.setAttribute('aria-hidden', 'true');
    tile.appendChild(icon('folder', 19));
    row.appendChild(tile);
    var text = el('span', 'dtext');
    text.appendChild(link('#/f/' + id + '?dir=' + encodeURIComponent(path), entry.name, 'rowlink'));
    row.appendChild(text);
    if (entry.missing_since !== null && entry.missing_since !== undefined) {
      row.appendChild(el('span', 'chip warn', 'Not on computer'));
    }
    var chev = el('span', 'chevr');
    chev.setAttribute('aria-hidden', 'true');
    chev.appendChild(icon('chev', 16));
    row.appendChild(chev);
    return row;
  }

  function fileRowNode(id, path, size, kind, subParts, chips) {
    var row = el('div', 'drow');
    row.setAttribute('data-path', path);
    row.appendChild(fileIconNode(path));
    var text = el('span', 'dtext');
    var linkEl = link(fileHash(id, path, kind || null), '', 'rowlink');
    linkEl.appendChild(nameExtNode(baseName(path)));
    text.appendChild(linkEl);
    if (subParts && subParts.length) {
      var sub = el('span', 'dsub');
      fill(sub, subParts);
      text.appendChild(sub);
    }
    row.appendChild(text);
    (chips || []).forEach(function (chip) {
      row.appendChild(chip);
    });
    var meta = el('span', 'dmeta', fmtBytes(size));
    row.appendChild(meta);
    var chev = el('span', 'chevr');
    chev.setAttribute('aria-hidden', 'true');
    chev.appendChild(icon('chev', 16));
    row.appendChild(chev);
    return row;
  }

  function warningChip(text) {
    return el('span', 'chip warn', text);
  }

  function quietChip(text) {
    return el('span', 'chip quiet', text);
  }

  /* ---------- dialog component ---------- */
  function codeEl(text) {
    return el('code', '', text);
  }

  function askDialog(opts) {
    return new Promise(function (resolve) {
      if (dialogOpen) {
        resolve({ok: false, value: ''});
        return;
      }
      dialogOpen = true;
      var dlg = document.getElementById('dialog');
      var opener = document.activeElement;
      dlg.className = 'dlg ' + (opts.tone || 'danger');
      dlg.textContent = '';

      var top = el('div', 'dlg-top');
      var ic = el('span', 'dlg-ic');
      ic.setAttribute('aria-hidden', 'true');
      ic.appendChild(icon(opts.icon || 'trash', 20));
      top.appendChild(ic);
      var txt = el('div');
      txt.style.minWidth = '0';
      var title = el('h2', 'dlg-title', opts.title || '');
      title.id = 'dlgTitle';
      txt.appendChild(title);
      var desc = el('p', 'dlg-desc');
      desc.id = 'dlgDesc';
      fill(desc, opts.desc || '');
      txt.appendChild(desc);
      top.appendChild(txt);
      dlg.appendChild(top);

      if (opts.warn) {
        var warn = el('div', 'warnbox');
        warn.appendChild(icon('info', 15));
        warn.appendChild(el('span', '', opts.warn));
        dlg.appendChild(warn);
      }

      var input = null;
      var err = null;
      if (opts.field) {
        var fieldWrap = el('div', 'dlg-field');
        var label = el('label', '', '');
        label.setAttribute('for', 'dlgInput');
        if (opts.field.label) {
          fill(label, opts.field.label);
        } else if (typeof opts.field.confirm === 'string') {
          fill(label, ['Type ', codeEl(opts.field.confirm), ' to confirm']);
        }
        fieldWrap.appendChild(label);
        input = el('input', 'field');
        input.id = 'dlgInput';
        input.type = 'text';
        input.autocomplete = 'off';
        input.setAttribute('autocapitalize', 'none');
        input.setAttribute('autocorrect', 'off');
        input.spellcheck = false;
        input.value = opts.field.value || '';
        fieldWrap.appendChild(input);
        input.setAttribute('aria-describedby', 'dlgErr');
        err = el('p', 'ferr');
        err.id = 'dlgErr';
        err.hidden = true;
        fieldWrap.appendChild(err);
        dlg.appendChild(fieldWrap);
      }

      var actions = el('div', 'dlg-actions');
      var cancel = el('button', 'btn secondary', 'Cancel');
      cancel.type = 'button';
      cancel.id = 'dlgCancel';
      var ok = el('button', 'btn ' + (opts.okTone || 'danger'), opts.ok || 'Confirm');
      ok.type = 'button';
      ok.id = 'dlgOk';
      actions.appendChild(cancel);
      actions.appendChild(ok);
      dlg.appendChild(actions);

      var done = false;

      function validate() {
        var value = input ? input.value : '';
        var result = {ok: true, msg: ''};
        if (opts.field) {
          if (typeof opts.field.confirm === 'string') {
            result.ok = straightQuotes(value.trim()) === straightQuotes(opts.field.confirm);
          } else if (typeof opts.field.validate === 'function') {
            result = opts.field.validate(value.trim()) || {ok: true, msg: ''};
          }
        }
        return result;
      }

      function update() {
        var result = validate();
        ok.disabled = !result.ok;
        if (input) {
          if (!result.ok) {
            input.setAttribute('aria-invalid', 'true');
          } else {
            input.removeAttribute('aria-invalid');
          }
        }
        if (err) {
          err.hidden = result.ok || !result.msg;
          err.textContent = result.msg || '';
        }
      }

      function finish(result) {
        if (done) {
          return;
        }
        done = true;
        dialogOpen = false;
        ok.removeEventListener('click', onOkClick);
        cancel.removeEventListener('click', onCancelClick);
        dlg.removeEventListener('cancel', onCancelEvent);
        dlg.removeEventListener('click', onDlgClick);
        dlg.removeEventListener('close', onClose);
        if (input) {
          input.removeEventListener('input', update);
        }
        ok.disabled = false;
        if (dlg.open) {
          dlg.close();
        } else {
          dlg.removeAttribute('open');
        }
        if (opener && opener.isConnected && opener.focus) {
          opener.focus();
        }
        resolve(result);
      }

      function onOkClick() {
        var result = validate();
        if (!result.ok) {
          return;
        }
        finish({ok: true, value: input ? input.value : ''});
      }

      function onCancelClick() {
        finish({ok: false, value: ''});
      }

      function onCancelEvent(e) {
        if (e && e.preventDefault) {
          e.preventDefault();
        }
        finish({ok: false, value: ''});
      }

      function onDlgClick(e) {
        if (e.target === dlg) {
          finish({ok: false, value: ''});
        }
      }

      function onClose() {
        if (!done) {
          finish({ok: false, value: ''});
        }
      }

      if (input) {
        input.addEventListener('input', update);
        update();
      }
      cancel.addEventListener('click', onCancelClick);
      ok.addEventListener('click', onOkClick);
      dlg.addEventListener('cancel', onCancelEvent);
      dlg.addEventListener('click', onDlgClick);
      dlg.addEventListener('close', onClose);
      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
      if (input) {
        input.focus();
        if (opts.field.select) {
          input.select();
        }
      } else {
        cancel.focus();
      }
    });
  }

  /* ---------- folder cache ---------- */
  function cachedFolder(id) {
    if (!state.folders) {
      return null;
    }
    for (var i = 0; i < state.folders.length; i += 1) {
      if (String(state.folders[i].id) === String(id)) {
        return state.folders[i];
      }
    }
    return null;
  }

  function getFolder(id) {
    var cached = cachedFolder(id);
    if (cached !== null) {
      return Promise.resolve(cached);
    }
    return api('GET', '/folders').then(function (data) {
      var folders = data.folders || [];
      state.folders = folders;
      var folder = null;
      folders.forEach(function (f) {
        if (String(f.id) === String(id)) {
          folder = f;
        }
      });
      if (folder === null) {
        var missing = new Error('folder not found');
        missing.status = 404;
        missing.code = 'folder_in_bin';
        throw missing;
      }
      return folder;
    });
  }

  function readTree(id, dir) {
    return api('GET', '/folders/' + id + '/tree?dir=' + encodeURIComponent(dir));
  }

  /* ---------- route lifecycle ---------- */
  function visibleQuery(selector) {
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getClientRects().length > 0) {
        return nodes[i];
      }
    }
    return nodes.length ? nodes[0] : null;
  }

  function settleRoute(token, initial) {
    if (token !== routeToken) {
      return;
    }
    var o = currentRouteOpts || {};
    if (o.keepScroll) {
      window.scrollTo({top: o.scrollY, behavior: 'instant'});
      if (o.focusSelector) {
        var target = visibleQuery(o.focusSelector);
        if (target) {
          target.focus({preventScroll: true});
        }
      }
      return;
    }
    if (initial) {
      // Navigation does not animate. A scroll that still moves can also carry into the next page.
      window.scrollTo({top: 0, behavior: 'instant'});
      var h1 = view.querySelector('h1');
      if (h1) {
        h1.focus({preventScroll: true});
      }
      if (o.focusSelector) {
        var target2 = visibleQuery(o.focusSelector);
        if (target2) {
          target2.focus({preventScroll: true});
        }
      }
    }
  }

  function reloadCurrent() {
    route({keepScroll: true, focusSelector: 'h1'});
  }

  function route(opts) {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    routeToken = routeToken + 1;
    var token = routeToken;
    var keep = Boolean(opts && opts.keepScroll);
    var scrollY = keep ? (window.scrollY || window.pageYOffset || 0) : 0;
    currentRouteOpts = {
      keepScroll: keep,
      scrollY: scrollY,
      focusSelector: opts && opts.focusSelector ? opts.focusSelector : null
    };
    var hash = location.hash;
    if (!hash) {
      hash = '#/';
    } else if (hash === '#') {
      hash = '#/';
    }
    var qIndex = hash.indexOf('?');
    var path = qIndex === -1 ? hash : hash.slice(0, qIndex);
    var query = new URLSearchParams(qIndex === -1 ? '' : hash.slice(qIndex + 1));
    markNav(path);
    if (path !== '#/' && path !== '') {
      appWanted = false;
    }

    if (!/^#\/f\/\d+\/type$/.test(path) && !(/^#\/f\/\d+\/file$/.test(path) && query.has('type')) &&
        !(/^#\/f\/\d+$/.test(path) && isDayDir(query.get('dir') || ''))) {
      media = null;
    }

    if (path === '#/' || path === '') {
      document.title = 'Folders \u00b7 Cloud Backup';
      viewFolders(token);
    } else if (path === '#/bin') {
      document.title = 'Bin \u00b7 Cloud Backup';
      viewBin(token);
    } else if (path === '#/search') {
      document.title = 'Search \u00b7 Cloud Backup';
      viewSearch(token, query);
    } else if (path === '#/history') {
      document.title = 'History \u00b7 Cloud Backup';
      viewHistory(token);
    } else if (path === '#/devices') {
      document.title = 'Devices \u00b7 Cloud Backup';
      viewDevices(token);
    } else {
      var m = /^#\/f\/(\d+)\/type$/.exec(path);
      if (m) {
        var kind = query.get('kind');
        if (Object.prototype.hasOwnProperty.call(kinds, kind)) {
          viewType(token, m[1], kind);
        } else {
          location.hash = '#/f/' + m[1] + '?dir=';
          return;
        }
      } else {
        m = /^#\/f\/(\d+)$/.exec(path);
        if (m) {
          viewTree(token, m[1], query.get('dir') || '');
        } else {
          m = /^#\/f\/(\d+)\/file$/.exec(path);
          if (m) {
            var filePath = query.get('path');
            if (filePath === null || filePath === '') {
              location.hash = '#/';
              return;
            }
            var type = query.get('type');
            var known = Object.prototype.hasOwnProperty.call(kinds, type) || (type === 'day' && dayDirOf(filePath) !== '');
            viewFile(token, m[1], filePath, known ? type : null);
          } else {
            location.hash = '#/';
            return;
          }
        }
      }
    }
    settleRoute(token, true);
  }

  function navigate(hash) {
    if (location.hash === hash) {
      route();
      return;
    }
    location.hash = hash;
  }

  /* ---------- Folders screen ---------- */
  function subFoldersParts(folders) {
    var files = 0;
    var bytes = 0;
    folders.forEach(function (f) {
      files += f.file_count || 0;
      bytes += f.total_bytes || 0;
    });
    return [
      el('span', 'num', folders.length + ' folders'),
      ' \u00b7 ',
      el('span', 'num', files.toLocaleString('en-GB') + ' files'),
      ' \u00b7 ',
      el('span', 'num', fmtBytes(bytes))
    ];
  }

  function heroBlock(folders, now) {
    var att = folders.filter(function (f) {
      return backupStatus(f, now).attention;
    });
    var missing = 0;
    var files = 0;
    var bytes = 0;
    folders.forEach(function (f) {
      missing += f.missing_file_count || 0;
      files += f.file_count || 0;
      bytes += f.total_bytes || 0;
    });
    var title;
    var sub;
    var orb;
    var ic;
    if (att.length === 0) {
      orb = 'ok';
      ic = 'check';
      title = folders.length === 1 ? 'The folder was checked or updated in the last 7 days.' : 'All ' + folders.length + ' folders checked or updated in the last 7 days.';
      sub = 'Nothing has needed attention in the last 7 days.';
    } else if (att.length === 1) {
      orb = 'warn';
      ic = 'warn';
      title = '1 folder needs attention.';
      sub = statusFull(att[0], now);
    } else {
      orb = 'warn';
      ic = 'warn';
      title = att.length + ' folders need attention.';
      sub = att.slice(0, 2).map(function (f) {
        return statusFull(f, now);
      }).join(' ') + (att.length > 2 ? ' And ' + (att.length - 2) + ' more.' : '');
    }
    var section = el('section', 'panel hero');
    section.setAttribute('aria-labelledby', 'heroTitle');
    var orbEl = el('span', 'orb ' + orb);
    orbEl.setAttribute('aria-hidden', 'true');
    orbEl.appendChild(icon(ic, 18));
    section.appendChild(orbEl);
    var main = el('div', 'hero-main');
    var h2 = el('h2', 'hero-title', title);
    h2.id = 'heroTitle';
    main.appendChild(h2);
    main.appendChild(el('p', 'hero-sub', sub));
    section.appendChild(main);
    var tallies = el('dl', 'tallies');
    function tally(label, value, warn) {
      var wrap = el('div', 'tally');
      wrap.appendChild(el('dt', '', label));
      wrap.appendChild(el('dd', warn ? 'warnv' : '', value));
      tallies.appendChild(wrap);
    }
    tally('Files', files.toLocaleString('en-GB'), false);
    tally('Size', fmtBytes(bytes), false);
    tally('Not on computer', missing.toLocaleString('en-GB'), missing > 0);
    section.appendChild(tallies);
    return section;
  }

  function ledgerTable(rows, folders, now) {
    var attention = folders.filter(function (f) {
      return backupStatus(f, now).attention;
    });
    var missingF = folders.filter(function (f) {
      return f.missing_file_count > 0;
    });
    var defs = [['all', 'All', folders.length], ['attention', 'Needs attention', attention.length], ['missing', 'Missing files', missingF.length]];
    var useful = folders.length > 1 && (attention.length > 0 || missingF.length > 0);
    var current = folderFilter;
    var curDef = defs.filter(function (d) {
      return d[0] === current;
    })[0];
    if (!useful || !curDef || curDef[2] === 0) {
      current = 'all';
      folderFilter = 'all';
    }
    var section = el('section', 'panel ledger');
    section.setAttribute('aria-label', 'Folders');
    var tbody = el('tbody');
    if (useful) {
      var head = el('div', 'ledger-head');
      var chips = el('div', 'chips');
      chips.setAttribute('role', 'group');
      chips.setAttribute('aria-label', 'Filter folders');
      defs.forEach(function (d) {
        var chip = el('button', 'fchip');
        chip.type = 'button';
        chip.setAttribute('data-filter', d[0]);
        chip.setAttribute('aria-pressed', String(current === d[0]));
        if (d[2] === 0 && current !== d[0]) {
          chip.disabled = true;
        }
        chip.appendChild(document.createTextNode(d[1] + ' '));
        chip.appendChild(el('span', 'n', d[2].toLocaleString('en-GB')));
        chip.addEventListener('click', function () {
          folderFilter = d[0];
          Array.prototype.forEach.call(chips.querySelectorAll('.fchip'), function (other) {
            other.setAttribute('aria-pressed', String(other.getAttribute('data-filter') === folderFilter));
          });
          renderLedgerRows(tbody, rows, folders, now);
        });
        chips.appendChild(chip);
      });
      head.appendChild(chips);
      section.appendChild(head);
    }
    var table = el('table', 'ltable');
    var thead = el('thead');
    var headRow = el('tr');
    [['Folder', ''], ['Files', 'num'], ['Size', 'num'], ['Last backup', ''], ['Newest file', '']].forEach(function (c) {
      var th = el('th', c[1], c[0]);
      th.scope = 'col';
      headRow.appendChild(th);
    });
    var openTh = el('th');
    openTh.scope = 'col';
    openTh.appendChild(el('span', 'sr', 'Open'));
    headRow.appendChild(openTh);
    thead.appendChild(headRow);
    table.appendChild(thead);
    renderLedgerRows(tbody, rows, folders, now);
    table.appendChild(tbody);
    section.appendChild(table);
    return section;
  }

  function renderLedgerRows(tbody, rows, folders, now) {
    tbody.textContent = '';
    rows.filter(function (f) {
      if (folderFilter === 'attention') {
        return backupStatus(f, now).attention;
      }
      if (folderFilter === 'missing') {
        return f.missing_file_count > 0;
      }
      return true;
    }).forEach(function (f) {
      var st = backupStatus(f, now);
      var tr = el('tr');
      var nameTd = el('td', 'c-name');
      var wrap = el('span', 'namewrap');
      var dot = el('span', 'dot ' + (st.attention ? 'warn' : 'ok'));
      dot.setAttribute('aria-hidden', 'true');
      wrap.appendChild(dot);
      wrap.appendChild(link('#/f/' + f.id + '?dir=', f.name, 'fname'));
      if (f.missing_file_count > 0) {
        var chip = link(typeHash(f.id, 'missing'), '', 'chip warn');
        chip.appendChild(icon('warn', 12));
        chip.appendChild(document.createTextNode(f.missing_file_count.toLocaleString('en-GB') + ' not on computer'));
        wrap.appendChild(chip);
      }
      nameTd.appendChild(wrap);
      tr.appendChild(nameTd);
      var filesTd = el('td', 'num fact');
      filesTd.appendChild(el('span', 'th', 'Files'));
      filesTd.appendChild(document.createTextNode((f.file_count || 0).toLocaleString('en-GB')));
      tr.appendChild(filesTd);
      var sizeTd = el('td', 'num fact');
      sizeTd.appendChild(el('span', 'th', 'Size'));
      sizeTd.appendChild(document.createTextNode(fmtBytes(f.total_bytes)));
      tr.appendChild(sizeTd);
      var backupTd = el('td', 'fact' + (st.attention ? ' warnv' : ''));
      backupTd.appendChild(el('span', 'th', 'Last backup'));
      backupTd.appendChild(document.createTextNode(st.text));
      tr.appendChild(backupTd);
      var newestTd = el('td', 'fact');
      newestTd.appendChild(el('span', 'th', 'Newest file'));
      newestTd.appendChild(document.createTextNode(f.newest_file_at ? dayShort(localDayKey(f.newest_file_at)) : 'None yet'));
      tr.appendChild(newestTd);
      var goTd = el('td', 'c-go');
      goTd.setAttribute('aria-hidden', 'true');
      goTd.appendChild(icon('chev', 16));
      tr.appendChild(goTd);
      tbody.appendChild(tr);
    });
  }

  function foldersLoadingSkeleton() {
    var frag = document.createDocumentFragment();
    var hero = el('section', 'panel hero');
    hero.setAttribute('aria-busy', 'true');
    var orb = el('span', 'sk');
    orb.style.width = '38px';
    orb.style.height = '38px';
    orb.style.borderRadius = '50%';
    hero.appendChild(orb);
    var main = el('div', 'hero-main');
    var line = el('span', 'sk l3');
    line.style.width = '46%';
    line.style.display = 'block';
    main.appendChild(line);
    var line2 = el('span', 'sk l1');
    line2.style.width = '64%';
    line2.style.display = 'block';
    line2.style.marginTop = '10px';
    main.appendChild(line2);
    hero.appendChild(main);
    hero.appendChild(el('span', 'sr', 'Loading folders\u2026'));
    frag.appendChild(hero);
    frag.appendChild(skeletonRows(3, 'rows'));
    return frag;
  }

  function showAppLink(release) {
    appLink.hidden = !release;
    // The class makes room in a narrow header.
    document.getElementById('topbar').classList.toggle('has-app', Boolean(release));
  }

  function goToAppPanel() {
    var title = document.getElementById('appTitle');
    if (!title) {
      return false;
    }
    title.parentNode.scrollIntoView({block: 'start', behavior: 'instant'});
    title.focus({preventScroll: true});
    return true;
  }

  function appendAppPanel(token, body) {
    // No error handling on screen: the folder list must not depend on this call.
    api('GET', '/releases/latest').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      showAppLink(data.release);
      if (!data.release) {
        appWanted = false;
        return;
      }
      var panel = el('section', 'panel apppanel');
      panel.setAttribute('aria-labelledby', 'appTitle');
      var title = el('h2', 'h2', 'Desktop app');
      title.id = 'appTitle';
      title.tabIndex = -1;
      panel.appendChild(title);
      panel.appendChild(el('p', '', 'Version ' + data.release.version + '. Cloud Backup backs up folders on your computer.'));
      var actions = el('div', 'apppanel-actions');
      ['windows', 'mac'].forEach(function (platform) {
        data.release.files.forEach(function (f) {
          if (f.platform !== platform) {
            return;
          }
          var a = link('/backup/api/releases/files/' + encodeURIComponent(f.name), '', 'btn secondary');
          a.setAttribute('download', '');
          a.appendChild(icon('download', 17));
          a.appendChild(document.createTextNode(platform === 'mac' ? 'Download for Mac' : 'Download for Windows'));
          actions.appendChild(a);
        });
      });
      panel.appendChild(actions);
      panel.appendChild(el('p', 'note', 'The apps are not signed, so your computer may warn you. On a Mac, open the file and drag Cloud Backup to Applications. If macOS blocks it, open System Settings, Privacy & Security, and choose Open Anyway. On Windows, if you see "Windows protected your PC", choose More info, then Run anyway.'));
      body.appendChild(panel);
      if (appWanted) {
        appWanted = false;
        goToAppPanel();
      }
    }).catch(function () {
      if (token === routeToken) {
        appWanted = false;
      }
    });
  }

  function viewFolders(token) {
    clearView();
    view.setAttribute('aria-busy', 'true');
    folderFilter = 'all';
    var head = pageHead('Folders', [skelLine('230px')]);
    view.appendChild(head.node);
    var body = el('div');
    view.appendChild(body);
    body.appendChild(foldersLoadingSkeleton());
    api('GET', '/folders').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      var folders = data.folders || [];
      state.folders = folders;
      var now = Date.now();
      body.textContent = '';
      if (folders.length === 0) {
        setHead(head, 'Folders', []);
        var check = el('button', 'btn secondary');
        check.type = 'button';
        check.appendChild(icon('refresh', 17));
        check.appendChild(document.createTextNode('Check again'));
        check.addEventListener('click', function () {
          route();
        });
        body.appendChild(stateBlock({
          icon: 'layers', title: 'No folders yet',
          text: 'Folders appear here when the Cloud Backup app on a computer makes its first backup. This page updates as soon as one arrives.',
          actions: check
        }));
        appendAppPanel(token, body);
        settleRoute(token, false);
        return;
      }
      setHead(head, 'Folders', subFoldersParts(folders));
      body.appendChild(heroBlock(folders, now));
      body.appendChild(ledgerTable(folders, folders, now));
      appendAppPanel(token, body);
      settleRoute(token, false);
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      appWanted = false;
      view.setAttribute('aria-busy', 'false');
      setHead(head, 'Folders', []);
      body.textContent = '';
      body.appendChild(errorBlock(err, function () {
        route();
      }));
      settleRoute(token, false);
    });
  }

  /* ---------- Folder / day / type screens ---------- */
  function folderCrumbItems(folder, dir, fileTitle) {
    var items = [{href: '#/', label: 'Folders'}];
    if (folder) {
      items.push({href: '#/f/' + folder.id + '?dir=', label: folder.name});
    }
    if (dir && dir !== '') {
      if (isDayDir(dir)) {
        items.push({href: '#/f/' + folder.id + '?dir=' + encodeURIComponent(dir), label: dayTitle(dir)});
      } else {
        var segments = dir.split('/');
        var prefix = '';
        segments.forEach(function (seg) {
          if (seg === '') {
            return;
          }
          prefix = prefix === '' ? seg : prefix + '/' + seg;
          items.push({href: '#/f/' + folder.id + '?dir=' + encodeURIComponent(prefix), label: seg});
        });
      }
    }
    if (fileTitle) {
      items.push({href: '#', label: fileTitle});
    }
    return items;
  }

  function folderTitleFor(folder, dir) {
    if (dir === '') {
      return folder ? folder.name : '';
    }
    if (isDayDir(dir)) {
      return dayTitle(dir);
    }
    return baseName(dir);
  }

  function folderSubParts(folder, dir, now) {
    if (dir === '') {
      var st = backupStatus(folder, now);
      var statusNode = st.attention ? el('span', 'warn-t', st.text) : document.createTextNode(st.text);
      return [
        el('span', 'num', Number(folder.file_count || 0).toLocaleString('en-GB')),
        ' files \u00b7 ',
        el('span', 'num', fmtBytes(folder.total_bytes)),
        ' \u00b7 ',
        statusNode
      ];
    }
    return ['in ', folder.name];
  }

  function folderLoadingShell(id, dir) {
    var folder = cachedFolder(id);
    var title = folderTitleFor(folder, dir);
    var crumbSlot = el('div');
    if (folder) {
      var items = folderCrumbItems(folder, dir, null);
      if (!isDayDir(dir) && dir === '') {
        items = [{href: '#/', label: 'Folders'}, {href: '#/f/' + folder.id + '?dir=', label: folder.name}];
      }
      setCrumbs(crumbSlot, items);
    }
    view.appendChild(crumbSlot);
    var head = pageHead(title, [skelLine('220px')]);
    view.appendChild(head.node);
    var body = el('div');
    view.appendChild(body);
    document.title = (title || 'Folder') + ' \u00b7 Cloud Backup';
    return {folder: folder, crumbSlot: crumbSlot, head: head, body: body};
  }

  function viewTree(token, id, dir) {
    clearView();
    view.setAttribute('aria-busy', 'true');
    var shell = folderLoadingShell(id, dir);
    var day = isDayDir(dir);
    if (shell.folder) {
      setHead(shell.head, folderTitleFor(shell.folder, dir), folderSubParts(shell.folder, dir, Date.now()));
      if (dir === '') {
        var loadingBar = subbarNode();
        loadingBar.appendChild(kindBar(id, '', shell.folder));
        shell.body.appendChild(loadingBar);
      }
    }
    shell.body.appendChild(skeletonRows(6, day ? 'day' : 'rows'));
    if (dir === '') {
      var sortShell = subbarNode();
      sortShell.appendChild(sortControl(null, {hideLabel: true}));
    }
    getFolder(id).then(function (folder) {
      if (token !== routeToken) {
        return;
      }
      if (dir === '') {
        setCrumbs(shell.crumbSlot, [
          {href: '#/', label: 'Folders'},
          {href: '#/f/' + folder.id + '?dir=', label: folder.name}
        ]);
      } else if (!isDayDir(dir)) {
        setCrumbs(shell.crumbSlot, folderCrumbItems(folder, dir, null));
      }
      setHead(shell.head, folderTitleFor(folder, dir), day ? [skelLine('180px')] : folderSubParts(folder, dir, Date.now()));
      document.title = folderTitleFor(folder, dir) + ' \u00b7 Cloud Backup';
      return readTree(id, dir).then(function (tree) {
        if (token !== routeToken) {
          return;
        }
        if (day) {
          return loadDayInto(token, id, dir, folder, tree, shell.crumbSlot, shell.head, shell.body);
        }
        renderTreeInto(token, id, dir, folder, tree, shell.crumbSlot, shell.head, shell.body);
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      setHead(shell.head, folderTitleFor(cachedFolder(id), dir), []);
      shell.body.textContent = '';
      shell.body.appendChild(errorBlock(err, function () {
        route();
      }));
      settleRoute(token, false);
    });
  }

  function renderTreeInto(token, id, dir, folder, tree, crumbSlot, head, body) {
    var isTop = dir === '';
    setCrumbs(crumbSlot, folderCrumbItems(folder, dir, null));
    setHead(head, folderTitleFor(folder, dir), folderSubParts(folder, dir, Date.now()));
    document.title = folderTitleFor(folder, dir) + ' \u00b7 Cloud Backup';
    body.textContent = '';
    view.setAttribute('aria-busy', 'false');

    var entries = tree.entries || [];
    var sorted = sortEntries(dir, entries);
    var dayEntries = [];
    if (isTop) {
      entries.forEach(function (e) {
        if (e.type === 'dir' && isDayDir(e.name)) {
          dayEntries.push({
            name: e.name,
            key: e.name.slice(0, 10),
            month: e.name.slice(0, 7),
            missing_since: e.missing_since
          });
        }
      });
    }
    var hasDays = dayEntries.length > 0;
    var months = [];
    if (isTop && hasDays) {
      var seen = {};
      sorted.forEach(function (e) {
        if (e.type === 'dir' && isDayDir(e.name)) {
          var mk = e.name.slice(0, 7);
          if (!seen[mk]) {
            seen[mk] = true;
            months.push({key: mk});
          }
        }
      });
    }

    if (sorted.length === 0) {
      if (isTop) {
        var emptyBar = subbarNode();
        emptyBar.appendChild(kindBar(id, '', folder));
        body.appendChild(emptyBar);
      }
      var emptyState = stateBlock({
        icon: 'folder', title: 'This folder is empty',
        text: 'Files and day folders from this backup appear here.',
        compact: true
      });
      if (isTop) {
        var emptyGrid = el('div', 'foldergrid');
        emptyGrid.appendChild(emptyState);
        var emptyRail = el('aside', 'rail');
        emptyRail.setAttribute('aria-label', 'Folder');
        emptyRail.appendChild(manageFolderPanel(token, id, folder));
        emptyGrid.appendChild(emptyRail);
        body.appendChild(emptyGrid);
      } else {
        body.appendChild(emptyState);
      }
      settleRoute(token, false);
      return;
    }

    var bar = subbarNode();
    if (isTop) {
      bar.appendChild(kindBar(id, '', folder));
    }
    bar.appendChild(sortControl());
    body.appendChild(bar);
    body.appendChild(buildMonthStrip(months, hasDays ? '' : sorted.length + (sorted.length === 1 ? ' item' : ' items')));

    var grid = el('div', 'foldergrid');
    var list = el('section', 'panel listpanel');
    list.setAttribute('aria-label', folderTitleFor(folder, dir));
    var month = null;
    var counts = {};
    dayEntries.forEach(function (d) {
      counts[d.month] = (counts[d.month] || 0) + 1;
    });
    sorted.forEach(function (entry) {
      var isDayEntry = isTop && entry.type === 'dir' && isDayDir(entry.name);
      if (isDayEntry) {
        var mk = entry.name.slice(0, 7);
        if (mk !== month) {
          month = mk;
          var mhead = el('div', 'mhead');
          mhead.id = 'm-' + mk;
          var h3 = el('h3', 'mtitle', monthLong(mk));
          h3.tabIndex = -1;
          mhead.appendChild(h3);
          var cnt = counts[mk] || 0;
          mhead.appendChild(el('span', 'mcount', cnt + ' ' + (cnt === 1 ? 'day' : 'days')));
          list.appendChild(mhead);
        }
        list.appendChild(dayRowNode(id, entry));
      } else if (entry.type === 'dir') {
        list.appendChild(dirRowNode(id, entry, dir));
      } else {
        var full = dir === '' ? entry.name : dir + '/' + entry.name;
        var size = entry.file ? entry.file.current.size : 0;
        var chips = [];
        if (entry.file && entry.file.missing_since !== null && entry.file.missing_since !== undefined) {
          chips.push(warningChip('Not on computer'));
        }
        list.appendChild(fileRowNode(id, full, size, isDayDir(dir) ? 'day' : null, null, chips));
      }
    });
    grid.appendChild(list);

    if (isTop) {
      var rail = el('aside', 'rail');
      rail.setAttribute('aria-label', 'Folder');
      if (hasDays) {
        var cal = buildCalendar(id, dayEntries);
        if (cal) {
          rail.appendChild(cal);
        }
      }
      rail.appendChild(manageFolderPanel(token, id, folder));
      grid.appendChild(rail);
    }
    body.appendChild(grid);
    if (tree.truncated) {
      body.appendChild(el('p', 'note', 'The list is truncated.'));
    }
    if (!returnToList(id) && isTop && lastDay !== null && lastDay.id === id) {
      returnToRow('data-day', lastDay.dir);
    }
    if (isTop) {
      lastDay = null;
    }
    settleRoute(token, false);
  }

  function manageFolderPanel(token, id, folder) {
    var panel = el('section', 'panel manage');
    panel.setAttribute('aria-labelledby', 'manageTitle');
    var h2 = el('h2', 'h2', 'Manage folder');
    h2.id = 'manageTitle';
    panel.appendChild(h2);
    var stack = el('div', 'stack');
    var renameButton = el('button', 'btn secondary block');
    renameButton.type = 'button';
    renameButton.appendChild(icon('pencil', 17));
    renameButton.appendChild(document.createTextNode('Rename'));
    var deleteButton = el('button', 'btn danger-ghost block');
    deleteButton.type = 'button';
    deleteButton.appendChild(icon('trash', 17));
    deleteButton.appendChild(document.createTextNode('Delete from server\u2026'));
    stack.appendChild(renameButton);
    stack.appendChild(deleteButton);
    panel.appendChild(stack);
    panel.appendChild(el('p', 'hint', 'Deleting moves the folder and its files to the bin. You can restore them from the bin.'));

    renameButton.addEventListener('click', function () {
      askDialog({
        tone: 'neutral', icon: 'pencil', title: 'Rename folder',
        desc: 'The new name shows on every device that uses this backup.',
        field: {
          label: ['Folder name'], value: folder.name, select: true,
          validate: function (v) {
            var len = Array.from(v).length;
            if (len < 1 || len > 100) {
              return {ok: false, msg: 'Enter a name of 1 to 100 characters.'};
            }
            return {ok: true};
          }
        },
        ok: 'Rename', okTone: 'primary'
      }).then(function (result) {
        if (!result.ok || token !== routeToken) {
          return;
        }
        var name = result.value.trim();
        renameButton.disabled = true;
        renameButton.setAttribute('aria-busy', 'true');
        api('PATCH', '/folders/' + id, {name: name}).then(function () {
          if (token !== routeToken) {
            return;
          }
          closeToast();
          toast('Renamed to "' + straightQuotes(name) + '".');
          reloadCurrent();
        }).catch(function (err) {
          renameButton.disabled = false;
          renameButton.removeAttribute('aria-busy');
          if (token !== routeToken) {
            return;
          }
          actionError(err);
        });
      });
    });

    deleteButton.addEventListener('click', function () {
      var count = folder.file_count === 1 ? '1 file' : Number(folder.file_count || 0).toLocaleString('en-GB') + ' files';
      var desc = el('span');
      desc.appendChild(document.createTextNode('The folder and its '));
      desc.appendChild(el('strong', '', count));
      desc.appendChild(document.createTextNode(' go to the bin. You can restore them from the bin.'));
      askDialog({
        tone: 'danger', icon: 'trash',
        title: 'Move "' + folder.name + '" to the bin?',
        desc: desc,
        field: {confirm: folder.name},
        ok: 'Move to bin', okTone: 'danger'
      }).then(function (result) {
        if (!result.ok || token !== routeToken) {
          return;
        }
        deleteButton.disabled = true;
        deleteButton.setAttribute('aria-busy', 'true');
        api('DELETE', '/folders/' + id, {confirm_name: folder.name}).then(function () {
          if (token !== routeToken) {
            return;
          }
          closeToast();
          toast('Moved ' + folder.name + ' to the bin.');
          navigate('#/');
        }).catch(function (err) {
          deleteButton.disabled = false;
          deleteButton.removeAttribute('aria-busy');
          if (token !== routeToken) {
            return;
          }
          actionError(err);
        });
      });
    });
    return panel;
  }

  function loadDayInto(token, id, dir, folder, tree, crumbSlot, head, body) {
    var entries = tree.entries || [];
    var subdirs = entries.filter(function (e) {
      return e.type === 'dir';
    });
    var inner = subdirs.filter(function (e) {
      return e.name === 'Live' || e.name === 'Video';
    }).map(function (e) {
      return dir + '/' + e.name;
    });
    return Promise.all(inner.map(function (d) {
      return readTree(id, d);
    })).then(function (trees) {
      if (token !== routeToken) {
        return;
      }
      var files = [];
      var truncated = Boolean(tree.truncated);
      [tree].concat(trees).forEach(function (t, i) {
        var parent = i === 0 ? dir : inner[i - 1];
        truncated = truncated || Boolean(t.truncated);
        (t.entries || []).forEach(function (e) {
          if (e.type !== 'file') {
            return;
          }
          var path = parent + '/' + e.name;
          var mtime = e.file ? e.file.current.mtime_ms : 0;
          files.push({
            path: path,
            size: e.file ? e.file.current.size : 0,
            mtime: mtime,
            missing: Boolean(e.file) && e.file.missing_since !== null && e.file.missing_since !== undefined,
            day: dayOf(path, mtime)
          });
        });
      });
      renderDayInto(token, id, dir, folder, files, subdirs, truncated, crumbSlot, head, body);
    });
  }

  function renderDayInto(token, id, dir, folder, files, subdirs, truncated, crumbSlot, head, body) {
    var dayKey = dir.slice(0, 10);
    var suffix = dir.slice(10).trim();
    var title = dayLong(dayKey) + (suffix ? ' \u00b7 ' + suffix : '');
    setCrumbs(crumbSlot, [
      {href: '#/', label: 'Folders'},
      {href: '#/f/' + folder.id + '?dir=', label: folder.name},
      {href: '#/f/' + folder.id + '?dir=' + encodeURIComponent(dir), label: title}
    ]);
    document.title = title + ' \u00b7 Cloud Backup';
    body.textContent = '';
    view.setAttribute('aria-busy', 'false');
    lastDay = {id: id, dir: dir};
    siblings = null;

    var others = subdirs.filter(function (e) {
      return e.name !== 'Live' && e.name !== 'Video';
    });
    var shown = sortDayFiles(dayFiles(files));
    var total = 0;
    var missingN = 0;
    shown.forEach(function (it) {
      total += it.size;
      if (it.missing) {
        missingN += 1;
      }
    });
    var subParts = [];
    if (shown.length > 0 || others.length > 0) {
      subParts = [
        el('span', 'num', String(shown.length + others.length)),
        ' ' + (shown.length + others.length === 1 ? 'item' : 'items'),
        ' \u00b7 ',
        el('span', 'num', fmtBytes(total))
      ];
      if (missingN > 0) {
        subParts.push(' \u00b7 ');
        subParts.push(el('span', 'warn-t', missingN + ' not on computer'));
      }
    }
    setHead(head, title, subParts);

    if (shown.length === 0 && others.length === 0) {
      body.appendChild(stateBlock({
        icon: 'photo', title: 'This folder is empty',
        text: 'No photos, videos or files were backed up on this day.',
        compact: true
      }));
      lastFile = null;
      settleRoute(token, false);
      return;
    }

    var bar = subbarNode();
    bar.appendChild(sortControl());
    body.appendChild(bar);
    body.appendChild(buildMonthStrip(null, subParts.length ? (shown.length + others.length) + (shown.length + others.length === 1 ? ' item' : ' items') + ' \u00b7 ' + fmtBytes(total) : ''));

    var list = el('section', 'panel listpanel');
    list.setAttribute('aria-label', 'Files on ' + dayLong(dayKey));
    others.forEach(function (e) {
      list.appendChild(dirRowNode(id, e, dir));
    });
    shown.forEach(function (item) {
      var type = isPhotoName(item.path) || isVideoName(item.path) ? 'day' : null;
      var chips = [];
      if (dayHasLive(files, item.path)) {
        chips.push(quietChip('Live Photo'));
      }
      if (item.missing) {
        chips.push(warningChip('Not on computer'));
      }
      list.appendChild(fileRowNode(id, item.path, item.size, type, null, chips));
    });
    body.appendChild(list);
    if (truncated) {
      body.appendChild(el('p', 'note', 'The list is truncated.'));
    }
    returnToList(id);
    settleRoute(token, false);
  }

  function viewType(token, id, kind) {
    clearView();
    view.setAttribute('aria-busy', 'true');
    var info = kinds[kind];
    var folder = cachedFolder(id);
    var crumbSlot = el('div');
    if (folder) {
      setCrumbs(crumbSlot, folderCrumbItems(folder, '', info.title));
    }
    view.appendChild(crumbSlot);
    var head = pageHead(info.title, folder ? [folder.name] : [skelLine('180px')]);
    view.appendChild(head.node);
    var body = el('div');
    view.appendChild(body);
    document.title = info.title + ' \u00b7 Cloud Backup';
    if (folder) {
      var loadingBar = subbarNode();
      loadingBar.appendChild(kindBar(id, kind, folder));
      body.appendChild(loadingBar);
    }
    body.appendChild(skeletonRows(5, 'rows'));
    getFolder(id).then(function (folderData) {
      if (token !== routeToken) {
        return;
      }
      setCrumbs(crumbSlot, folderCrumbItems(folderData, '', info.title));
      setHead(head, info.title, [folderData.name]);
      return loadMedia(id).then(function (files) {
        if (token !== routeToken) {
          return;
        }
        renderTypeInto(token, id, kind, folderData, files, body);
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      setHead(head, info.title, []);
      body.textContent = '';
      var known = cachedFolder(id);
      if (known) {
        var errorBar = subbarNode();
        errorBar.appendChild(kindBar(id, kind, known));
        body.appendChild(errorBar);
      }
      body.appendChild(errorBlock(err, function () {
        route();
      }));
      settleRoute(token, false);
    });
  }

  function renderTypeInto(token, id, kind, folder, files, body) {
    var info = kinds[kind];
    body.textContent = '';
    view.setAttribute('aria-busy', 'false');
    var rows = filterMedia(files, kind);
    if (rows.length === 0) {
      var emptyBar = subbarNode();
      emptyBar.appendChild(kindBar(id, kind, folder));
      body.appendChild(emptyBar);
      body.appendChild(stateBlock({
        icon: kind === 'missing' ? 'check' : 'photo',
        title: info.empty,
        text: kind === 'missing' ? 'Every file that was on a computer at the last backup is still there.' : '',
        compact: true
      }));
      lastFile = null;
      settleRoute(token, false);
      return;
    }
    var bytes = 0;
    var miss = 0;
    rows.forEach(function (r) {
      bytes += r.size;
      if (r.missing) {
        miss += 1;
      }
    });
    var noun = kind === 'missing' ? ((rows.length === 1 ? 'file' : 'files') + ' not on computer') :
      (rows.length === 1 ? info.one.toLowerCase() : info.title.toLowerCase());
    var countText = rows.length.toLocaleString('en-GB') + ' ' + noun + ' \u00b7 ' + fmtBytes(bytes);
    var bar = subbarNode();
    bar.appendChild(kindBar(id, kind, folder));
    bar.appendChild(el('span', 'countline num', countText));
    bar.appendChild(sortControl());
    body.appendChild(bar);
    body.appendChild(buildMonthStrip(null, countText));

    var list = el('section', 'panel listpanel');
    list.setAttribute('aria-label', info.title);
    rows.forEach(function (it) {
      var dayKey = dayDirOf(it.path) || it.day;
      var par = parentDir(it.path);
      var subParts = [];
      if (dayKey) {
        subParts.push(dayShort(dayKey));
      }
      if (kind === 'missing' && par !== dayDirOf(it.path) && par !== '') {
        if (subParts.length) {
          subParts.push(' \u00b7 ');
        }
        subParts.push(el('span', 'mono', par));
      }
      var chips = [];
      if (it.live) {
        chips.push(quietChip('Live Photo'));
      }
      if (it.missing) {
        chips.push(warningChip('Not on computer'));
      }
      list.appendChild(fileRowNode(id, it.path, it.size, kind, subParts, chips));
    });
    body.appendChild(list);
    returnToList(id);
    settleRoute(token, false);
  }

  /* ---------- file screen ---------- */
  function backHash(id, path, kind) {
    if (kind === 'day') {
      return '#/f/' + id + '?dir=' + encodeURIComponent(dayDirOf(path));
    }
    return kind ? typeHash(id, kind) : '#/f/' + id + '?dir=' + encodeURIComponent(parentDir(path));
  }

  function viewFile(token, id, filePath, kind) {
    var stepped = steppedBy;
    steppedBy = null;
    // Set before the reads: the user can go Back while the file still loads.
    lastFile = {id: id, path: filePath};
    clearView();
    view.setAttribute('aria-busy', 'true');
    var cached = cachedFolder(id);
    var crumbSlot = el('div');
    var base = baseName(filePath);
    if (cached) {
      var items = folderCrumbItems(cached, '', null);
      var dayKeyCb = dayDirOf(filePath);
      if (dayKeyCb) {
        var dayDir = filePath.slice(0, filePath.indexOf('/'));
        items = [
          {href: '#/', label: 'Folders'},
          {href: '#/f/' + cached.id + '?dir=', label: cached.name},
          {href: '#/f/' + cached.id + '?dir=' + encodeURIComponent(dayDir), label: dayTitle(dayDir)},
          {href: '#', label: base}
        ];
      } else {
        var parent = parentDir(filePath);
        if (parent !== '') {
          items.push({href: '#/f/' + cached.id + '?dir=' + encodeURIComponent(parent), label: parent});
        }
        items.push({href: '#', label: base});
      }
      setCrumbs(crumbSlot, items);
    }
    view.appendChild(crumbSlot);
    var head = pageHead(base, [skelLine('240px')]);
    view.appendChild(head.node);
    var body = el('div');
    view.appendChild(body);
    document.title = base + ' \u00b7 Cloud Backup';
    var loading = el('div', 'filegrid');
    var stagePanel = el('div', 'panel stagepanel');
    var stageSkel = el('span', 'sk');
    stageSkel.style.display = 'block';
    stageSkel.style.width = '100%';
    stageSkel.style.aspectRatio = '4 / 3';
    stageSkel.style.borderRadius = '10px';
    stagePanel.appendChild(stageSkel);
    loading.appendChild(stagePanel);
    var railSkel = el('div', 'frail');
    var railPanel = el('section', 'panel');
    railPanel.setAttribute('aria-hidden', 'true');
    var rl1 = el('span', 'sk l3 w40');
    rl1.style.marginBottom = '12px';
    railPanel.appendChild(rl1);
    [['90%'], ['70%'], ['80%']].forEach(function (w) {
      var l = el('span', 'sk l2');
      l.style.display = 'block';
      l.style.width = w[0];
      l.style.marginBottom = '9px';
      railPanel.appendChild(l);
    });
    railSkel.appendChild(railPanel);
    loading.appendChild(railSkel);
    body.appendChild(loading);

    getFolder(id).then(function (folder) {
      if (token !== routeToken) {
        return;
      }
      var dayKey = dayDirOf(filePath);
      var crumbItems;
      if (dayKey) {
        var dayDir = filePath.slice(0, filePath.indexOf('/'));
        crumbItems = [
          {href: '#/', label: 'Folders'},
          {href: '#/f/' + folder.id + '?dir=', label: folder.name},
          {href: '#/f/' + folder.id + '?dir=' + encodeURIComponent(dayDir), label: dayTitle(dayDir)},
          {href: '#', label: base}
        ];
      } else {
        crumbItems = [{href: '#/', label: 'Folders'}, {href: '#/f/' + folder.id + '?dir=', label: folder.name}];
        var parent = parentDir(filePath);
        if (parent !== '') {
          crumbItems.push({href: '#/f/' + folder.id + '?dir=' + encodeURIComponent(parent), label: parent});
        }
        crumbItems.push({href: '#', label: base});
      }
      setCrumbs(crumbSlot, crumbItems);
      return api('GET', '/folders/' + id + '/file?path=' + encodeURIComponent(filePath)).then(function (data) {
        if (token !== routeToken) {
          return;
        }
        renderFileInto(token, id, filePath, kind, folder, data, head, body, stepped, crumbSlot);
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      if (err && err.code !== 'folder_in_bin' && err.status === 404) {
        media = null;
        siblings = null;
        view.textContent = '';
        view.appendChild(crumbSlot);
        var folderForCrumb = cachedFolder(id);
        if (folderForCrumb) {
          setCrumbs(crumbSlot, [
            {href: '#/', label: 'Folders'},
            {href: '#/f/' + folderForCrumb.id + '?dir=', label: folderForCrumb.name},
            {href: '#', label: base}
          ]);
        } else {
          setCrumbs(crumbSlot, [{href: '#/', label: 'Folders'}, {href: '#', label: base}]);
        }
        var openBin = link('#/bin', 'Open the bin', 'btn secondary');
        var backBtn = link('#/f/' + id + '?dir=', 'Back to ' + (folderForCrumb ? folderForCrumb.name : 'folder'), 'btn primary');
        var block = stateBlock({
          h1: true, icon: 'bin', title: 'This file is no longer in the backup',
          text: 'It may have been deleted or moved to the bin.',
          actions: [openBin, backBtn]
        });
        view.appendChild(block);
        document.title = 'This file is no longer in the backup \u00b7 Cloud Backup';
        var h1 = view.querySelector('h1');
        if (h1) {
          h1.focus({preventScroll: true});
        }
        return;
      }
      setHead(head, base, []);
      body.textContent = '';
      body.appendChild(errorBlock(err, function () {
        route();
      }));
      settleRoute(token, false);
    });
  }

  function renderFileInto(token, id, filePath, kind, folder, data, head, body, stepped, crumbSlot) {
    var file = data.file;
    var versions = data.versions || [];
    var day = dayDirOf(file.path);
    var back = backHash(id, file.path, kind);
    var name = baseName(file.path);
    var current = file.current;
    var dayKey = day;

    var crumbItems;
    if (day) {
      var dayDir = file.path.slice(0, file.path.indexOf('/'));
      crumbItems = [
        {href: '#/', label: 'Folders'},
        {href: '#/f/' + folder.id + '?dir=', label: folder.name},
        {href: '#/f/' + folder.id + '?dir=' + encodeURIComponent(dayDir), label: dayTitle(dayDir)},
        {href: '#', label: name}
      ];
    } else {
      crumbItems = [{href: '#/', label: 'Folders'}, {href: '#/f/' + folder.id + '?dir=', label: folder.name}];
      var parent = parentDir(file.path);
      if (parent !== '') {
        crumbItems.push({href: '#/f/' + folder.id + '?dir=' + encodeURIComponent(parent), label: parent});
      }
      crumbItems.push({href: '#', label: name});
    }
    setCrumbs(crumbSlot, crumbItems);

    var subParts = [];
    if (dayKey) {
      subParts.push(dayLong(dayKey), ' \u00b7 ');
    }
    subParts.push(el('span', 'num', fmtBytes(current.size)));
    subParts.push(' \u00b7 Version ' + current.version);
    setHead(head, name, subParts);
    document.title = name + ' \u00b7 Cloud Backup';
    body.textContent = '';
    view.setAttribute('aria-busy', 'false');

    var mediaKind = isPhotoName(file.path) ? 'photo' : isVideoName(file.path) ? 'video' : 'file';
    var isMissing = file.missing_since !== null && file.missing_since !== undefined;

    var pnav = el('div', 'pnav');
    pnav.hidden = true;
    var photoBox = null;
    var videoBox = null;

    var grid = el('div', 'filegrid');
    var stageBlk = el('div', 'fstage-blk');
    if (mediaKind === 'photo') {
      var stagePanel = el('section', 'panel stagepanel');
      stagePanel.setAttribute('aria-label', 'Photo ' + name);
      photoBox = el('div', 'stage photo-box');
      stagePanel.appendChild(photoBox);
      stageBlk.appendChild(stagePanel);
      stageBlk.appendChild(pnav);
      addSwipe(photoBox, pnav);
      var shown = new Promise(function (resolve) {
        showPhoto(photoBox, previewURL(id, file.path, current.id), file.path, isHEICName(file.path), function (unsupported) {
          if (!unsupported && stepped !== null) {
            stagePanel.scrollIntoView({block: 'start', behavior: 'instant'});
          }
          resolve(unsupported);
        });
      });
      if (isLiveStillName(file.path)) {
        Promise.all([shown, findClip(id, file.path)]).then(function (results) {
          if (token !== routeToken || results[1] === null || !photoBox.isConnected) {
            return;
          }
          addLiveMotion(photoBox, previewURL(id, results[1].path, results[1].versionID), results[0], file.path, function () {
            if (stepped !== null) {
              stagePanel.scrollIntoView({block: 'start', behavior: 'instant'});
            }
          });
        });
      }
    } else if (mediaKind === 'video') {
      var vStage = el('section', 'panel stagepanel');
      vStage.setAttribute('aria-label', 'Video ' + name);
      videoBox = el('div', 'stage video-box');
      vStage.appendChild(videoBox);
      stageBlk.appendChild(vStage);
      stageBlk.appendChild(pnav);
      addSwipe(videoBox, pnav);
      showVideo(videoBox, previewURL(id, file.path, current.id), file.path);
    }

    var details = el('section', 'panel');
    details.setAttribute('aria-labelledby', 'detTitle');
    var detH2 = el('h2', 'h2', 'Details');
    detH2.id = 'detTitle';
    details.appendChild(detH2);
    var kv = el('dl', 'kv');
    function kvRow(label, valueParts) {
      kv.appendChild(el('dt', '', label));
      var dd = el('dd');
      fill(dd, valueParts);
      kv.appendChild(dd);
    }
    kvRow('Size', [el('span', 'num', fmtBytes(current.size))]);
    var verDd = el('span');
    verDd.appendChild(el('span', 'vtag', 'v' + current.version));
    verDd.appendChild(document.createTextNode(' '));
    verDd.appendChild(el('span', 'chip accent', 'Current'));
    kvRow('Version', [verDd]);
    kvRow('Backed up', [fmtDateTime(current.created_at)]);
    kvRow('Device', [current.device_name]);
    kvRow('Location', [el('span', 'mono', parentDir(file.path) || '/')]);
    details.appendChild(kv);
    if (isMissing) {
      var warnBox = el('div', 'warnbox');
      warnBox.appendChild(icon('warn', 15));
      warnBox.appendChild(el('span', '', 'Not seen by a backup since ' + fmtDate(file.missing_since) + '.'));
      details.appendChild(warnBox);
    }

    var actions = el('section', 'panel');
    actions.setAttribute('aria-labelledby', 'actTitle');
    var actH2 = el('h2', 'h2', 'Actions');
    actH2.id = 'actTitle';
    actions.appendChild(actH2);
    var actWrap = el('div', 'actions');
    var download = link('/backup/api/folders/' + id + '/file/content?path=' + encodeURIComponent(file.path), '', 'btn primary block');
    download.appendChild(icon('download', 17));
    download.appendChild(document.createTextNode('Download'));
    actWrap.appendChild(download);
    var deleteFileButton = el('button', 'btn danger-ghost block');
    deleteFileButton.type = 'button';
    deleteFileButton.appendChild(icon('trash', 17));
    deleteFileButton.appendChild(document.createTextNode('Delete file\u2026'));
    actWrap.appendChild(deleteFileButton);
    actions.appendChild(actWrap);
    actions.appendChild(el('p', 'hint', 'Deleting moves the file to the bin. You can restore it from the bin.'));

    var byID = new Map();
    versions.forEach(function (v) {
      byID.set(v.id, v);
    });
    var versionsPanel = el('section', 'panel fversions');
    versionsPanel.setAttribute('aria-labelledby', 'verTitle');
    var verH2 = el('h2', 'h2');
    verH2.id = 'verTitle';
    verH2.appendChild(document.createTextNode('Versions '));
    verH2.appendChild(el('span', 'count', String(versions.length)));
    versionsPanel.appendChild(verH2);
    var pickable = versions.length > 1;
    var selected = new Set();
    var rowBoxes = new Map();
    var allBox = null;
    var countSpan = null;
    var bulkButton = null;
    function syncPicks() {
      var oldCount = 0;
      var oldPicked = 0;
      rowBoxes.forEach(function (box, vid) {
        if (vid === current.id) {
          return;
        }
        oldCount += 1;
        if (selected.has(vid)) {
          oldPicked += 1;
        }
      });
      if (allBox === null) {
        return;
      }
      allBox.disabled = oldCount === 0;
      allBox.checked = oldCount > 0 && oldPicked === oldCount;
      allBox.indeterminate = oldPicked > 0 && oldPicked < oldCount;
      countSpan.textContent = selected.size + ' selected';
      bulkButton.disabled = selected.size === 0;
    }
    if (pickable) {
      var selbar = el('div', 'vselbar');
      var selall = el('label', 'vselall');
      allBox = el('input');
      allBox.type = 'checkbox';
      selall.appendChild(allBox);
      selall.appendChild(el('span', '', 'Select all except current'));
      selbar.appendChild(selall);
      countSpan = el('span', 'vselcount', '0 selected');
      countSpan.setAttribute('aria-live', 'polite');
      selbar.appendChild(countSpan);
      bulkButton = el('button', 'btn danger-ghost sm vselgo');
      bulkButton.type = 'button';
      bulkButton.disabled = true;
      bulkButton.appendChild(icon('trash', 15));
      bulkButton.appendChild(document.createTextNode('Move selected to bin\u2026'));
      selbar.appendChild(bulkButton);
      allBox.addEventListener('change', function () {
        rowBoxes.forEach(function (box, vid) {
          if (vid === current.id) {
            return;
          }
          box.checked = allBox.checked;
          if (allBox.checked) {
            selected.add(vid);
          } else {
            selected.delete(vid);
          }
        });
        syncPicks();
      });
      bulkButton.addEventListener('click', function () {
        var picked = versions.filter(function (v) {
          return selected.has(v.id);
        }).sort(function (a, b) {
          return a.version - b.version;
        });
        bulkDeleteVersions(token, id, file, versions, picked, back, bulkButton);
      });
      versionsPanel.appendChild(selbar);
    }
    var vlist = el('div', 'vlist');
    versions.slice().sort(function (a, b) {
      return b.version - a.version;
    }).forEach(function (v) {
      var isCur = v.id === current.id;
      var row = el('div', 'vrow' + (isCur ? ' cur' : ''));
      if (pickable) {
        var pickLabel = el('label', 'vpick');
        var pickBox = el('input');
        pickBox.type = 'checkbox';
        pickBox.setAttribute('aria-label', 'Select version ' + v.version + (isCur ? ' (current)' : ''));
        pickBox.addEventListener('change', function () {
          if (pickBox.checked) {
            selected.add(v.id);
          } else {
            selected.delete(v.id);
          }
          syncPicks();
        });
        pickLabel.appendChild(pickBox);
        row.appendChild(pickLabel);
        rowBoxes.set(v.id, pickBox);
      }
      row.appendChild(el('span', 'vtag', 'v' + v.version));
      var meta = el('span', 'vmeta');
      meta.appendChild(el('span', 'vdate', fmtDateTime(v.created_at)));
      meta.appendChild(el('span', '', v.device_name));
      meta.appendChild(el('span', 'num', fmtBytes(v.size)));
      if (isCur) {
        meta.appendChild(el('span', 'chip accent', 'Current'));
      }
      if (v.restored_from_version_id !== null && v.restored_from_version_id !== undefined) {
        var src = byID.get(v.restored_from_version_id);
        if (src) {
          meta.appendChild(el('span', 'chip quiet', 'Restored from v' + src.version));
        } else {
          meta.appendChild(el('span', 'chip quiet', 'Restored from an earlier version'));
        }
      }
      row.appendChild(meta);
      var vacts = el('span', 'vacts');
      var versionDownload = link('/backup/api/folders/' + id + '/file/content?path=' + encodeURIComponent(file.path) + '&version_id=' + v.id, '', 'btn secondary sm');
      versionDownload.setAttribute('aria-label', 'Download version ' + v.version);
      versionDownload.appendChild(icon('download', 15));
      versionDownload.appendChild(document.createTextNode('Download'));
      vacts.appendChild(versionDownload);
      var deleteVersionButton = el('button', 'btn danger-ghost sm');
      deleteVersionButton.type = 'button';
      deleteVersionButton.setAttribute('aria-label', 'Delete version ' + v.version);
      deleteVersionButton.appendChild(icon('trash', 15));
      deleteVersionButton.appendChild(document.createTextNode('Delete'));
      deleteVersionButton.addEventListener('click', function () {
        deleteVersion(token, id, file, versions, v, back, deleteVersionButton);
      });
      vacts.appendChild(deleteVersionButton);
      row.appendChild(vacts);
      vlist.appendChild(row);
    });
    versionsPanel.appendChild(vlist);
    syncPicks();

    var frail = el('aside', 'frail');
    frail.setAttribute('aria-label', 'File details and actions');
    if (mediaKind === 'file') {
      stageBlk.appendChild(details);
      frail.appendChild(actions);
    } else {
      frail.appendChild(details);
      frail.appendChild(actions);
    }
    grid.appendChild(stageBlk);
    grid.appendChild(frail);
    grid.appendChild(versionsPanel);
    body.appendChild(grid);
    // After the grid is in the page: a cached list draws the step buttons at once, and a
    // button outside the page cannot take the focus.
    if (mediaKind === 'photo' || (mediaKind === 'video' && kind)) {
      loadPhotoNav(token, pnav, id, file.path, stepped, kind);
    }

    deleteFileButton.addEventListener('click', function () {
      var warns = [];
      if (file.missing_since === null || file.missing_since === undefined) {
        warns.push(computerWarning(versions));
      }
      var desc = el('span');
      desc.appendChild(el('strong', '', name));
      desc.appendChild(document.createTextNode(' goes to the bin. You can restore it from the bin.'));
      askDialog({
        tone: 'danger', icon: 'trash', title: 'Move this file to the bin?',
        desc: desc, warn: warns.length ? warns.join(' ') : '',
        ok: 'Move to bin', okTone: 'danger'
      }).then(function (result) {
        if (!result.ok || token !== routeToken) {
          return;
        }
        deleteFileButton.disabled = true;
        deleteFileButton.setAttribute('aria-busy', 'true');
        api('DELETE', '/folders/' + id + '/file?path=' + encodeURIComponent(file.path)).then(function () {
          if (token !== routeToken) {
            return;
          }
          closeToast();
          toast('Moved ' + name + ' to the bin.');
          navigate(back);
        }).catch(function (err) {
          if (token !== routeToken) {
            return;
          }
          deleteFileButton.disabled = false;
          deleteFileButton.removeAttribute('aria-busy');
          actionError(err);
        });
      });
    });
    if (videoBox !== null && stepped !== null) {
      body.querySelector('.stagepanel').scrollIntoView({block: 'start', behavior: 'instant'});
    }
    settleRoute(token, false);
  }

  function deleteVersion(token, id, file, versions, v, back, trigger) {
    var warns = [];
    if (versions.length === 1) {
      warns.push('This is the only remaining version. The whole file goes to the bin.');
    }
    if (file.current.id === v.id && (file.missing_since === null || file.missing_since === undefined)) {
      warns.push(computerWarning(versions));
    }
    var left = versions.length - 1;
    var name = baseName(file.path);
    var desc = el('span');
    desc.appendChild(el('strong', '', 'v' + v.version));
    desc.appendChild(document.createTextNode(' of ' + name));
    if (left === 0) {
      desc.appendChild(document.createTextNode(' is the only version. Deleting it moves the whole file to the bin.'));
    } else {
      desc.appendChild(document.createTextNode(' goes to the bin. The other ' + left + (left === 1 ? ' version stays' : ' versions stay') + ' in the backup.'));
    }
    askDialog({
      tone: 'danger', icon: 'trash', title: 'Move version ' + v.version + ' to the bin?',
      desc: desc, warn: warns.join(' '),
      ok: 'Move to bin', okTone: 'danger'
    }).then(function (result) {
      if (!result.ok || token !== routeToken) {
        return;
      }
      if (trigger) {
        trigger.disabled = true;
        trigger.setAttribute('aria-busy', 'true');
      }
      api('DELETE', '/folders/' + id + '/versions/' + v.id).then(function (resp) {
        if (token !== routeToken) {
          return;
        }
        if (resp && resp.kind === 'file') {
          closeToast();
          toast('Moved ' + name + ' to the bin.');
          navigate(back);
        } else {
          closeToast();
          toast('Moved v' + v.version + ' to the bin.');
          reloadCurrent();
        }
      }).catch(function (err) {
        if (token !== routeToken) {
          return;
        }
        if (trigger) {
          trigger.disabled = false;
          trigger.removeAttribute('aria-busy');
        }
        actionError(err);
      });
    });
  }

  function bulkDeleteVersions(token, id, file, versions, picked, back, trigger) {
    var count = picked.length;
    if (count === 0) {
      return;
    }
    var name = baseName(file.path);
    var left = versions.length - count;
    var currentPicked = picked.some(function (v) {
      return v.id === file.current.id;
    });
    var warns = [];
    if (count === versions.length) {
      warns.push('All ' + versions.length + ' versions are selected. The whole file goes to the bin.');
    }
    if (currentPicked && (file.missing_since === null || file.missing_since === undefined)) {
      warns.push(computerWarning(versions));
    }
    var desc = el('span');
    if (count === 1) {
      desc.appendChild(el('strong', '', 'v' + picked[0].version));
      desc.appendChild(document.createTextNode(' of ' + name));
      desc.appendChild(document.createTextNode(' goes to the bin. The other ' + left + (left === 1 ? ' version stays' : ' versions stay') + ' in the backup.'));
    } else {
      desc.appendChild(el('strong', '', count + ' versions'));
      desc.appendChild(document.createTextNode(' of ' + name + ' go to the bin.'));
      if (left === 0) {
        desc.appendChild(document.createTextNode(' The whole file goes to the bin.'));
      } else {
        desc.appendChild(document.createTextNode(' The other ' + left + (left === 1 ? ' version stays' : ' versions stay') + ' in the backup.'));
      }
    }
    var title = count === 1 ? 'Move version ' + picked[0].version + ' to the bin?' : 'Move ' + count + ' versions to the bin?';
    askDialog({
      tone: 'danger', icon: 'trash', title: title,
      desc: desc, warn: warns.join(' '),
      ok: 'Move to bin', okTone: 'danger'
    }).then(function (result) {
      if (!result.ok || token !== routeToken) {
        return;
      }
      trigger.disabled = true;
      trigger.setAttribute('aria-busy', 'true');
      trigger.lastChild.nodeValue = 'Moving selected\u2026';
      var done = 0;
      function next() {
        if (token !== routeToken) {
          return;
        }
        if (done === count) {
          closeToast();
          toast('Moved ' + count + (count === 1 ? ' version' : ' versions') + ' to the bin.');
          reloadCurrent();
          return;
        }
        var versionID = picked[done].id;
        api('DELETE', '/folders/' + id + '/versions/' + versionID).then(function (resp) {
          if (token !== routeToken) {
            return;
          }
          done += 1;
          if (resp && resp.kind === 'file') {
            closeToast();
            toast('Moved ' + name + ' to the bin.');
            navigate(back);
            return;
          }
          next();
        }).catch(function (err) {
          if (token !== routeToken) {
            return;
          }
          if (err && err.signedOut) {
            return;
          }
          if (done === 0) {
            trigger.disabled = false;
            trigger.removeAttribute('aria-busy');
            trigger.lastChild.nodeValue = 'Move selected to bin\u2026';
            actionError(err);
            return;
          }
          route();
          showBanner(bulkPartialMessage(err, done, count));
        });
      }
      next();
    });
  }

  // Names how many versions moved before the bulk delete stopped.
  function bulkPartialMessage(err, done, total) {
    var status = err && typeof err.status === 'number' ? err.status : 0;
    var moved = 'Moved ' + done + ' of ' + total + ' versions to the bin. ';
    if (status === 0) {
      return moved + 'Then the connection was lost.';
    }
    return moved + 'Then the server answered HTTP ' + status + '.';
  }

  /* ---------- Search screen ---------- */
  function viewSearch(token, params) {
    clearView();
    view.setAttribute('aria-busy', 'false');
    var head = pageHead('Search', ['Find a file by name, in one folder at a time.']);
    view.appendChild(head.node);
    var formPanel = el('section', 'panel');
    var form = el('div', 'searchform');
    var folderWrap = el('div');
    var folderLabel = el('label', 'field-label', 'Folder');
    folderLabel.setAttribute('for', 'sFolder');
    folderWrap.appendChild(folderLabel);
    var selWrap = el('span', 'selwrap');
    selWrap.style.display = 'flex';
    var select = el('select', 'field');
    select.id = 'sFolder';
    select.setAttribute('data-sfolder', '');
    selWrap.appendChild(select);
    folderWrap.appendChild(selWrap);
    form.appendChild(folderWrap);

    var queryWrap = el('div');
    var queryLabel = el('label', 'field-label', 'File name');
    queryLabel.setAttribute('for', 'sQuery');
    queryWrap.appendChild(queryLabel);
    var searchField = el('div', 'searchfield');
    var lens = icon('search', 17);
    lens.setAttribute('class', 'lens');
    searchField.appendChild(lens);
    var input = el('input', 'field');
    input.id = 'sQuery';
    input.type = 'search';
    input.placeholder = 'e.g. IMG_4822 or beach';
    input.value = params.get('q') || '';
    input.autocomplete = 'off';
    input.setAttribute('autocapitalize', 'none');
    input.spellcheck = false;
    input.setAttribute('enterkeyhint', 'search');
    input.setAttribute('data-squery', '');
    searchField.appendChild(input);
    var clearBtn = el('button', 'clear');
    clearBtn.type = 'button';
    clearBtn.setAttribute('aria-label', 'Clear the search');
    clearBtn.setAttribute('data-clear', '');
    clearBtn.appendChild(icon('x', 16));
    clearBtn.hidden = input.value === '';
    searchField.appendChild(clearBtn);
    queryWrap.appendChild(searchField);
    form.appendChild(queryWrap);
    formPanel.appendChild(form);
    view.appendChild(formPanel);

    var resultsHost = el('div');
    view.appendChild(resultsHost);

    var placeholder = el('option', '', 'Choose a folder');
    placeholder.value = '';
    select.appendChild(placeholder);

    function selectedFolderName() {
      var idx = select.selectedIndex;
      if (idx < 0) {
        return '';
      }
      return select.options[idx].textContent;
    }

    function renderPrompt() {
      resultsHost.className = '';
      resultsHost.removeAttribute('aria-busy');
      resultsHost.textContent = '';
      resultsHost.appendChild(stateBlock({
        compact: true, icon: 'search', title: 'Type part of a file name',
        text: 'Choose a folder, then type part of a file name. Search looks at names only, not at what is inside a file.'
      }));
    }

    function renderNoMatch(q, folderName) {
      resultsHost.className = '';
      resultsHost.removeAttribute('aria-busy');
      resultsHost.textContent = '';
      var text = document.createDocumentFragment();
      text.appendChild(document.createTextNode('No file names match '));
      text.appendChild(el('span', 'rh-q', q));
      text.appendChild(document.createTextNode(' in '));
      text.appendChild(el('strong', '', folderName));
      text.appendChild(document.createTextNode('. Check the spelling, or try another folder.'));
      resultsHost.appendChild(stateBlock({
        compact: true, icon: 'search', title: 'No matches', text: text
      }));
    }

    function renderSearchBusy() {
      var hadList = resultsHost.querySelector('.listpanel') !== null;
      resultsHost.setAttribute('aria-busy', 'true');
      if (hadList) {
        resultsHost.classList.add('searching');
        var oldHead = resultsHost.querySelector('.results-head');
        if (oldHead) {
          oldHead.textContent = '';
          var busy = el('p', 'rh-main busyline');
          busy.appendChild(el('i'));
          busy.appendChild(document.createTextNode('Searching\u2026'));
          oldHead.appendChild(busy);
        }
        return;
      }
      resultsHost.className = '';
      resultsHost.textContent = '';
      var busyHead = el('div', 'results-head');
      var line = el('p', 'rh-main busyline');
      line.appendChild(el('i'));
      line.appendChild(document.createTextNode('Searching\u2026'));
      busyHead.appendChild(line);
      resultsHost.appendChild(busyHead);
      resultsHost.appendChild(skeletonRows(3, 'rows'));
    }

    function renderSearchResults(files, q, folderId, folderName) {
      resultsHost.className = '';
      resultsHost.removeAttribute('aria-busy');
      resultsHost.textContent = '';
      if (files.length === 0) {
        renderNoMatch(q, folderName);
        return;
      }
      var bytes = 0;
      files.forEach(function (f) {
        bytes += f.size;
      });
      var countHead = el('div', 'results-head');
      countHead.setAttribute('role', 'status');
      var main = el('p', 'rh-main');
      main.appendChild(el('strong', '', files.length.toLocaleString('en-GB') + (files.length === 1 ? ' file matches ' : ' files match ')));
      main.appendChild(el('span', 'rh-q', q));
      main.appendChild(document.createTextNode(' in '));
      main.appendChild(el('strong', '', folderName));
      countHead.appendChild(main);
      countHead.appendChild(el('span', 'rh-main num', fmtBytes(bytes)));
      resultsHost.appendChild(countHead);
      if (files.length >= 50) {
        resultsHost.appendChild(el('p', 'note', 'Showing the first 50 matches. Type more of the name to narrow the list.'));
      }
      var list = el('section', 'panel listpanel');
      list.setAttribute('aria-label', 'Search results');
      files.forEach(function (it) {
        var dayKey = dayDirOf(it.path) || it.day;
        var subParts = [];
        if (dayKey) {
          subParts.push(dayShort(dayKey));
        } else if (parentDir(it.path) !== '') {
          subParts.push(el('span', 'mono', parentDir(it.path)));
        }
        var chips = [];
        if (it.missing) {
          chips.push(warningChip('Not on computer'));
        }
        list.appendChild(fileRowNode(folderId, it.path, it.size, null, subParts, chips));
      });
      resultsHost.appendChild(list);
    }

    function runSearch() {
      if (token !== routeToken) {
        return;
      }
      var id = select.value;
      var query = input.value.trim();
      if (id === '' || query.length === 0 || Array.from(query).length > 200) {
        if (query.length === 0 || id === '') {
          renderPrompt();
        } else {
          renderPrompt();
        }
        return;
      }
      history.replaceState(null, '', '#/search?f=' + id + '&q=' + encodeURIComponent(query));
      searchToken = searchToken + 1;
      var seq = searchToken;
      renderSearchBusy();
      api('GET', '/folders/' + id + '/search?q=' + encodeURIComponent(query) + '&limit=50').then(function (data) {
        if (token !== routeToken || seq !== searchToken) {
          return;
        }
        var files = (data.files || []).map(function (f) {
          return {
            path: f.path,
            size: f.current.size,
            mtime: f.current.mtime_ms,
            missing: f.missing_since !== null && f.missing_since !== undefined,
            day: dayOf(f.path, f.current.mtime_ms)
          };
        });
        renderSearchResults(files, query, id, selectedFolderName());
        announce(files.length === 0 ? 'No matches' : files.length + (files.length === 1 ? ' file matches' : ' files match'));
      }).catch(function (err) {
        if (token !== routeToken || seq !== searchToken) {
          return;
        }
        resultsHost.className = '';
        resultsHost.removeAttribute('aria-busy');
        resultsHost.textContent = '';
        resultsHost.appendChild(errorBlock(err, runSearch));
      });
    }

    input.addEventListener('input', function () {
      clearBtn.hidden = input.value === '';
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
      }
      searchTimer = setTimeout(function () {
        searchTimer = null;
        runSearch();
      }, 300);
    });

    clearBtn.addEventListener('click', function () {
      input.value = '';
      clearBtn.hidden = true;
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      var id = select.value;
      if (id !== '') {
        history.replaceState(null, '', '#/search?f=' + id + '&q=');
      } else {
        history.replaceState(null, '', '#/search');
      }
      renderPrompt();
      input.focus();
    });

    select.addEventListener('change', function () {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      runSearch();
    });

    renderPrompt();
    api('GET', '/folders').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      var folders = data.folders || [];
      state.folders = folders;
      folders.forEach(function (f) {
        var option = el('option', '', f.name);
        option.value = String(f.id);
        select.appendChild(option);
      });
      var f = params.get('f');
      if (f && /^\d+$/.test(f) && folders.some(function (x) {
        return String(x.id) === f;
      })) {
        select.value = f;
      }
      if (select.value !== '' && input.value.trim() !== '') {
        runSearch();
      }
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      resultsHost.textContent = '';
      resultsHost.appendChild(errorBlock(err, function () {
        route();
      }));
    });
  }

  /* ---------- History screen ---------- */
  function viewHistory(token) {
    clearView();
    view.setAttribute('aria-busy', 'true');
    var head = pageHead('History', []);
    view.appendChild(head.node);
    var body = el('div');
    view.appendChild(body);
    body.appendChild(skeletonRows(5, 'history'));
    var items = [];
    var listWrap = el('div');
    var moreSlot = el('div');

    function renderTimeline() {
      listWrap.textContent = '';
      var groups = [];
      var cur = null;
      items.forEach(function (it) {
        var label = historyGroupLabel(it.created_at);
        if (!cur || cur.label !== label) {
          cur = {label: label, items: []};
          groups.push(cur);
        }
        cur.items.push(it);
      });
      var panel = el('section', 'panel listpanel');
      panel.setAttribute('aria-label', 'Backup history');
      groups.forEach(function (g) {
        var group = el('div', 'hgroup');
        var mhead = el('div', 'mhead');
        var h3 = el('h3', 'mtitle', g.label);
        h3.tabIndex = -1;
        mhead.appendChild(h3);
        mhead.appendChild(el('span', 'mcount', g.items.length + ' ' + (g.items.length === 1 ? 'backup' : 'backups')));
        group.appendChild(mhead);
        g.items.forEach(function (it) {
          var row = el('div', 'hrow');
          row.appendChild(el('span', 'htime', hhmm(it.created_at)));
          var main = el('span', 'hmain');
          var nameLink = link('#/f/' + it.folder_id + '/file?path=' + encodeURIComponent(it.path), baseName(it.path), 'hname');
          main.appendChild(nameLink);
          main.appendChild(document.createTextNode(' '));
          main.appendChild(el('span', 'vtag', 'v' + it.version));
          if (it.restored_from_version_id !== null && it.restored_from_version_id !== undefined) {
            main.appendChild(document.createTextNode(' '));
            main.appendChild(el('span', 'chip quiet', 'Restored'));
          }
          var sub = el('span', 'hsub');
          sub.appendChild(el('span', '', it.folder_name));
          sub.appendChild(el('span', 'hpath', it.path));
          main.appendChild(sub);
          row.appendChild(main);
          var right = el('span', 'hright');
          right.appendChild(el('span', 'hsize', fmtBytes(it.size)));
          right.appendChild(el('span', 'hdev', it.device_name));
          row.appendChild(right);
          group.appendChild(row);
        });
        panel.appendChild(group);
      });
      listWrap.appendChild(panel);
    }

    function updateMore(hasMore, before) {
      moreSlot.textContent = '';
      if (!hasMore) {
        return;
      }
      var wrap = el('div', 'loadmore');
      var btn = el('button', 'btn secondary');
      btn.type = 'button';
      btn.appendChild(icon('refresh', 16));
      btn.appendChild(document.createTextNode('Load more'));
      btn.addEventListener('click', function () {
        btn.disabled = true;
        btn.setAttribute('aria-busy', 'true');
        loadPage(before, true);
      });
      wrap.appendChild(btn);
      moreSlot.appendChild(wrap);
    }

    function loadPage(before, append) {
      var path = '/history?limit=50' + (before === null ? '' : '&before_id=' + before);
      api('GET', path).then(function (data) {
        if (token !== routeToken) {
          return;
        }
        view.setAttribute('aria-busy', 'false');
        var page = data.items || [];
        if (append) {
          items = items.concat(page);
          renderTimeline();
          if (page.length === 50) {
            var last = page[page.length - 1].version_id;
            updateMore(true, last);
            var lm = moreSlot.querySelector('button');
            if (lm) {
              lm.focus({preventScroll: true});
            }
          } else {
            updateMore(false, null);
          }
          announce('Loaded ' + page.length + ' more backups');
          settleRoute(token, false);
          return;
        }
        items = page;
        body.textContent = '';
        if (page.length === 0) {
          setHead(head, 'History', []);
          body.appendChild(stateBlock({
            icon: 'clock', title: 'No backups yet',
            text: 'When a computer uploads a file, each version shows here with its date, size and device.'
          }));
          settleRoute(token, false);
          return;
        }
        setHead(head, 'History', ['Every version backed up, newest first. Open a file to download it or see its versions.']);
        body.appendChild(listWrap);
        body.appendChild(moreSlot);
        renderTimeline();
        if (page.length === 50) {
          updateMore(true, page[page.length - 1].version_id);
        }
        settleRoute(token, false);
      }).catch(function (err) {
        if (token !== routeToken) {
          return;
        }
        view.setAttribute('aria-busy', 'false');
        if (append) {
          actionError(err);
          var lm = moreSlot.querySelector('button');
          if (lm) {
            lm.disabled = false;
            lm.removeAttribute('aria-busy');
            lm.focus({preventScroll: true});
          }
        } else {
          setHead(head, 'History', []);
          body.textContent = '';
          body.appendChild(errorBlock(err, function () {
            route();
          }));
        }
        settleRoute(token, false);
      });
    }

    loadPage(null, false);
  }

  /* ---------- Devices screen ---------- */
  function deviceIconName(name) {
    if (/ipad|tablet/i.test(name)) {
      return 'tablet';
    }
    if (/iphone|android|phone|pixel|samsung/i.test(name)) {
      return 'phone';
    }
    return 'monitor';
  }

  function viewDevices(token) {
    clearView();
    view.setAttribute('aria-busy', 'true');
    var head = pageHead('Devices', []);
    view.appendChild(head.node);
    var body = el('div');
    view.appendChild(body);
    body.appendChild(skeletonRows(3, 'rows'));
    api('GET', '/devices').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      var devices = data.devices || [];
      var now = Date.now();
      body.textContent = '';
      if (devices.length === 0) {
        setHead(head, 'Devices', []);
        body.appendChild(stateBlock({
          icon: 'monitor', title: 'No devices are signed in',
          text: 'A device shows here after it signs in to this account.'
        }));
      } else {
        setHead(head, 'Devices', ['Computers and phones that signed in to this account. Revoke one that you no longer use.']);
        var panel = el('section', 'panel devpanel');
        panel.setAttribute('aria-label', 'Signed-in devices');
        devices.forEach(function (d) {
          var row = el('div', 'devrow' + (d.current ? ' cur' : ''));
          var tile = el('span', 'devic');
          tile.setAttribute('aria-hidden', 'true');
          tile.appendChild(icon(deviceIconName(d.device_name), 20));
          row.appendChild(tile);
          var main = el('div', 'devmain');
          var name = el('div', 'devname');
          name.appendChild(document.createTextNode(d.device_name));
          if (d.current) {
            name.appendChild(document.createTextNode(' '));
            name.appendChild(el('span', 'chip accent', 'This device'));
          }
          main.appendChild(name);
          main.appendChild(el('p', 'devfacts', 'Signed in ' + fmtDate(d.created_at) + ' \u00b7 Last used ' + timeAgo(now - d.last_used_at)));
          row.appendChild(main);
          var revokeButton = el('button', 'btn secondary sm', 'Revoke');
          revokeButton.type = 'button';
          revokeButton.addEventListener('click', function () {
            var desc = (d.current ? 'This is the device you are using now. You will be signed out. ' : '') +
              'That device must sign in again to use the backup page. Nothing in the backup is deleted.';
            askDialog({
              tone: 'danger', icon: 'monitor', title: 'Revoke ' + d.device_name + '?',
              desc: desc, ok: 'Revoke', okTone: 'danger'
            }).then(function (result) {
              if (!result.ok || token !== routeToken) {
                return;
              }
              revokeButton.disabled = true;
              revokeButton.setAttribute('aria-busy', 'true');
              api('DELETE', '/devices/' + d.id).then(function () {
                if (token !== routeToken) {
                  return;
                }
                closeToast();
                toast(d.current ? 'Device revoked. You will be signed out on this device.' : 'Device revoked.');
                reloadCurrent();
              }).catch(function (err) {
                if (token !== routeToken) {
                  return;
                }
                revokeButton.disabled = false;
                revokeButton.removeAttribute('aria-busy');
                actionError(err);
              });
            });
          });
          row.appendChild(revokeButton);
          panel.appendChild(row);
        });
        body.appendChild(panel);
      }
      body.appendChild(devicesDangerPanel(token));
      settleRoute(token, false);
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      setHead(head, 'Devices', []);
      body.textContent = '';
      body.appendChild(errorBlock(err, function () {
        route();
      }));
      settleRoute(token, false);
    });
  }

  function devicesDangerPanel(token) {
    var panel = el('section', 'panel dangerzone');
    panel.style.marginTop = '14px';
    panel.setAttribute('aria-labelledby', 'delAllTitle');
    var h2 = el('h2', 'h2', 'Delete all my data');
    h2.id = 'delAllTitle';
    panel.appendChild(h2);
    panel.appendChild(el('p', '', 'Moves every folder and every file in this account to the bin. You can restore them from the bin for 90 days. After that they are removed for good.'));
    var deleteAllButton = el('button', 'btn danger');
    deleteAllButton.type = 'button';
    deleteAllButton.appendChild(icon('trash', 17));
    deleteAllButton.appendChild(document.createTextNode('Delete all my data\u2026'));
    deleteAllButton.addEventListener('click', function () {
      askDialog({
        tone: 'danger', icon: 'trash', title: 'Delete all my data?',
        desc: 'Moves every folder and every file in this account to the bin. You can restore them for 90 days. After that they are removed for good.',
        field: {confirm: 'DELETE ALL'},
        ok: 'Delete everything', okTone: 'danger'
      }).then(function (result) {
        if (!result.ok || token !== routeToken) {
          return;
        }
        deleteAllButton.disabled = true;
        deleteAllButton.setAttribute('aria-busy', 'true');
        api('DELETE', '/account/data', {confirm: 'DELETE ALL'}).then(function () {
          if (token !== routeToken) {
            return;
          }
          closeToast();
          toast('All folders and files moved to the bin.');
          navigate('#/bin');
        }).catch(function (err) {
          if (token !== routeToken) {
            return;
          }
          deleteAllButton.disabled = false;
          deleteAllButton.removeAttribute('aria-busy');
          actionError(err);
        });
      });
    });
    panel.appendChild(deleteAllButton);
    return panel;
  }

  /* ---------- Bin screen ---------- */
  function binSubject(item) {
    if (item.kind === 'file') {
      return item.path;
    }
    if (item.kind === 'version') {
      return item.path + ' \u00b7 v' + item.version;
    }
    if (item.kind === 'folder') {
      return item.folder_name || item.label || '';
    }
    return item.label || '';
  }

  function fuseBlock(daysLeft) {
    var pct = Math.max(0, Math.min(100, (daysLeft / BIN_RETENTION) * 100));
    var cls = daysLeft === 0 ? ' due' : daysLeft <= 7 ? ' warn' : '';
    var text = daysLeft === 0 ? 'Due for purge' : daysLeft + (daysLeft === 1 ? ' day left' : ' days left');
    var fuse = el('div', 'fuse' + cls);
    var bar = el('span', 'fuse-bar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', daysLeft === 0 ? 'No days left' : daysLeft + ' of ' + BIN_RETENTION + ' days left');
    var fill = el('i');
    fill.style.width = pct.toFixed(1) + '%';
    bar.appendChild(fill);
    fuse.appendChild(bar);
    fuse.appendChild(el('span', 'fuse-text', text));
    return fuse;
  }

  function viewBin(token) {
    clearView();
    view.setAttribute('aria-busy', 'true');
    var head = pageHead('Bin', []);
    view.appendChild(head.node);
    var body = el('div');
    view.appendChild(body);
    body.appendChild(skeletonRows(3, 'bin'));
    api('GET', '/bin').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      var items = data.items || [];
      body.textContent = '';
      if (items.length === 0) {
        setHead(head, 'Bin', []);
        body.appendChild(stateBlock({
          icon: 'bin', title: 'The bin is empty',
          text: 'Files you delete from a folder stay here for 90 days. Restore one any time before its days run out.'
        }));
        settleRoute(token, false);
        return;
      }
      var total = typeof data.total_size === 'number' ? data.total_size : 0;
      setHead(head, 'Bin', [
        el('span', 'num', String(items.length)),
        ' ' + (items.length === 1 ? 'item' : 'items') + ' \u00b7 about ',
        el('span', 'num', fmtBytes(total)),
        ' \u00b7 kept for 90 days, then removed for good'
      ]);
      var panel = el('section', 'panel binpanel');
      panel.setAttribute('aria-label', 'Items in the bin');
      items.forEach(function (item) {
        var row = el('div', 'binrow');
        var main = el('div', 'bmain');
        var top = el('div', 'btop');
        top.appendChild(el('span', 'chip quiet', kindLabels[item.kind] || item.kind));
        var subject = binSubject(item);
        top.appendChild(el('span', item.kind === 'file' || item.kind === 'version' ? 'bsubj mono' : 'bsubj', subject));
        if (item.conflict) {
          var conflict = el('span', 'chip warn');
          conflict.appendChild(icon('info', 12));
          conflict.appendChild(document.createTextNode('A live copy exists'));
          top.appendChild(conflict);
        }
        main.appendChild(top);
        var facts = [];
        if (item.kind === 'file' || item.kind === 'version') {
          if (item.folder_name) {
            facts.push(item.folder_name);
          }
        }
        facts.push('Deleted ' + fmtDate(item.deleted_at));
        facts.push(fmtBytes(item.size));
        main.appendChild(el('p', 'bfacts', facts.join(' \u00b7 ')));
        main.appendChild(fuseBlock(item.days_left));
        row.appendChild(main);

        var acts = el('div', 'bacts');
        var restoreButton = el('button', 'btn secondary sm');
        restoreButton.type = 'button';
        restoreButton.appendChild(icon('restore', 15));
        restoreButton.appendChild(document.createTextNode('Restore'));
        restoreButton.addEventListener('click', function () {
          if (token !== routeToken) {
            return;
          }
          restoreButton.disabled = true;
          restoreButton.setAttribute('aria-busy', 'true');
          api('POST', '/bin/' + item.id + '/restore').then(function (resp) {
            if (token !== routeToken) {
              return;
            }
            closeToast();
            if (resp && resp.kind === 'file' && resp.path && resp.path !== item.path) {
              toast('Restored as ' + resp.path + '.');
            } else {
              toast('Restored ' + binSubject(item) + '.');
            }
            reloadCurrent();
          }).catch(function (err) {
            if (token !== routeToken) {
              return;
            }
            restoreButton.disabled = false;
            restoreButton.removeAttribute('aria-busy');
            actionError(err);
          });
        });
        acts.appendChild(restoreButton);

        var purgeButton = el('button', 'btn danger-ghost sm');
        purgeButton.type = 'button';
        purgeButton.appendChild(icon('trash', 15));
        purgeButton.appendChild(document.createTextNode('Delete forever\u2026'));
        purgeButton.addEventListener('click', function () {
          var warns = [];
          if (item.kind === 'folder') {
            warns.push('Items from this folder that are listed separately in the bin are deleted too.');
          }
          if (item.kind === 'all') {
            warns.push('Items that are listed separately in the bin are deleted too.');
          }
          var kindWord = item.kind === 'folder' ? 'folder' : item.kind === 'version' ? 'version' : 'file';
          var desc = el('span');
          desc.appendChild(el('strong', '', subject));
          desc.appendChild(document.createTextNode(' is removed for good. This cannot be undone.'));
          askDialog({
            tone: 'danger', icon: 'trash', title: 'Delete this ' + kindWord + ' for good?',
            desc: desc, warn: warns.join(' '),
            ok: 'Delete forever', okTone: 'danger'
          }).then(function (result) {
            if (!result.ok || token !== routeToken) {
              return;
            }
            purgeButton.disabled = true;
            purgeButton.setAttribute('aria-busy', 'true');
            api('DELETE', '/bin/' + item.id).then(function () {
              if (token !== routeToken) {
                return;
              }
              closeToast();
              toast('Deleted ' + subject + ' for good.');
              reloadCurrent();
            }).catch(function (err) {
              if (token !== routeToken) {
                return;
              }
              purgeButton.disabled = false;
              purgeButton.removeAttribute('aria-busy');
              actionError(err);
            });
          });
        });
        acts.appendChild(purgeButton);
        row.appendChild(acts);
        panel.appendChild(row);
      });
      body.appendChild(panel);

      var danger = el('section', 'panel dangerzone');
      danger.style.marginTop = '14px';
      danger.setAttribute('aria-labelledby', 'emptyTitle');
      var emptyH2 = el('h2', 'h2', 'Empty the bin');
      emptyH2.id = 'emptyTitle';
      danger.appendChild(emptyH2);
      danger.appendChild(el('p', '', 'Deletes all ' + items.length + (items.length === 1 ? ' item' : ' items') + ' for good. This cannot be undone.'));
      var emptyButton = el('button', 'btn danger');
      emptyButton.type = 'button';
      emptyButton.appendChild(icon('trash', 17));
      emptyButton.appendChild(document.createTextNode('Empty bin\u2026'));
      emptyButton.addEventListener('click', function () {
        var desc = el('span');
        desc.appendChild(document.createTextNode('This deletes all '));
        desc.appendChild(el('strong', '', items.length + (items.length === 1 ? ' item' : ' items')));
        desc.appendChild(document.createTextNode(' for good. This cannot be undone.'));
        askDialog({
          tone: 'danger', icon: 'trash', title: 'Empty the bin?',
          desc: desc,
          field: {confirm: 'EMPTY BIN'},
          ok: 'Empty bin', okTone: 'danger'
        }).then(function (result) {
          if (!result.ok || token !== routeToken) {
            return;
          }
          emptyButton.disabled = true;
          emptyButton.setAttribute('aria-busy', 'true');
          api('DELETE', '/bin', {confirm: 'EMPTY BIN'}).then(function () {
            if (token !== routeToken) {
              return;
            }
            closeToast();
            toast('The bin is empty.');
            reloadCurrent();
          }).catch(function (err) {
            if (token !== routeToken) {
              return;
            }
            emptyButton.disabled = false;
            emptyButton.removeAttribute('aria-busy');
            actionError(err);
          });
        });
      });
      danger.appendChild(emptyButton);
      body.appendChild(danger);
      settleRoute(token, false);
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      view.setAttribute('aria-busy', 'false');
      setHead(head, 'Bin', []);
      body.textContent = '';
      body.appendChild(errorBlock(err, function () {
        route();
      }));
      settleRoute(token, false);
    });
  }

  /* ---------- global events ---------- */
  document.getElementById('signoutBtn').addEventListener('click', function () {
    api('POST', '/auth/logout').then(function () {
      remember(localStorage, 'cb-signed-out', '1');
      viewSignIn();
    }).catch(function () {
      viewSignIn();
    });
  });

  function updateThemeColor() {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      return;
    }
    var root = document.documentElement;
    var family = root.dataset.theme;
    var scheme = root.dataset.scheme;
    meta.setAttribute('content', family === 'aurora' ? '#0a0e19' : scheme === 'forest' ? '#f5faf5' : '#f7f5f0');
  }

  (function initTheme() {
    var btn = document.getElementById('themeBtn');
    var panel = document.getElementById('themePanel');
    var apiTheme = window.homelabTheme;
    if (!btn || !panel || !apiTheme) {
      return;
    }
    updateThemeColor();
    btn.addEventListener('click', function () {
      setThemeOpen(panel.hidden);
    });
    panel.addEventListener('click', function (e) {
      // A theme change rebuilds the panel, so the clicked tile leaves the tree.
      // Keep the outside-click check from treating that click as outside.
      e.stopPropagation();
    });
    panel.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        setThemeOpen(false);
        btn.focus();
      }
    });
    document.addEventListener('click', function (e) {
      if (!panel.contains(e.target) && !btn.contains(e.target)) {
        if (!panel.hidden) {
          setThemeOpen(false);
          if (document.activeElement === document.body) {
            btn.focus();
          }
        }
      }
    });
    window.addEventListener('homelabthemechange', function () {
      updateThemeColor();
      if (panel.hidden) {
        return;
      }
      renderThemePanel();
      var cur = apiTheme.get();
      announce(FAMILY_LABEL[cur.family][0] + ', ' + schemeName(cur.family, cur.scheme));
    });
    renderThemePanel();
  }());

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      var panel = document.getElementById('themePanel');
      var btn = document.getElementById('themeBtn');
      if (panel && !panel.hidden) {
        setThemeOpen(false);
        if (btn) {
          btn.focus();
        }
      }
    }
    var cell = e.target && e.target.closest ? e.target.closest('.cal-month a.cal-cell') : null;
    if (cell) {
      var grid = cell.closest('.cal-month');
      var cells = Array.prototype.slice.call(grid.querySelectorAll('a.cal-cell'));
      var i = cells.indexOf(cell);
      var j = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        j = i + 1;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        j = i - 1;
      } else if (e.key === 'Home') {
        j = 0;
      } else if (e.key === 'End') {
        j = cells.length - 1;
      }
      if (j >= 0) {
        e.preventDefault();
        j = (j + cells.length) % cells.length;
        Array.prototype.forEach.call(cells, function (c) {
          c.setAttribute('tabindex', '-1');
        });
        cells[j].setAttribute('tabindex', '0');
        cells[j].focus();
      }
    }
  });

  window.addEventListener('hashchange', function () {
    route();
  });

  appLink.addEventListener('click', function (event) {
    event.preventDefault();
    if (!goToAppPanel()) {
      appWanted = true;
      navigate('#/');
    }
  });

  route();
  // The header link shows on every screen, so ask once without the Folders screen.
  api('GET', '/releases/latest').then(function (data) {
    showAppLink(data.release);
  }).catch(function () {});
}());
