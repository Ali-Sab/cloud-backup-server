'use strict';

(function () {
  var view = document.getElementById('view');
  var nav = document.getElementById('main-nav');
  var notice = null;
  var dialogOpen = false;
  var routeToken = 0;
  var searchTimer = null;
  var siblings = null;   // {id, dir, paths}: photo paths of one listed folder
  var lastFile = null;   // {id, path}: the list scrolls back to this row
  var lastDay = null;    // {id, dir}: the folder top scrolls back to this day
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
  var staleMs = 7 * 24 * 60 * 60 * 1000;

  function el(tag) {
    return document.createElement(tag);
  }

  function link(href, text) {
    var a = el('a');
    a.href = href;
    a.textContent = text;
    return a;
  }

  function addText(parent, text, tag, className) {
    var node = el(tag || 'span');
    if (className) {
      node.className = className;
    }
    node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  // One labelled line of a folder card. The space keeps the readable text
  // ("Files 63") in textContent as well as on screen.
  function addFact(parent, label, value, className) {
    var item = el('span');
    item.className = 'fact';
    addText(item, label, 'span', 'fact-label');
    item.appendChild(document.createTextNode(' '));
    addText(item, value, 'span', className ? 'fact-value ' + className : 'fact-value');
    parent.appendChild(item);
  }

  // A detached video still downloads until its source is removed.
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
    if (notice !== null) {
      var p = el('p');
      p.className = 'notice';
      p.textContent = notice;
      notice = null;
      view.appendChild(p);
    }
  }

  function setNotice(text) {
    notice = text;
  }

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

  function fmtDate(ms) {
    if (ms === null || ms === undefined) {
      return 'Never';
    }
    return new Date(ms).toLocaleString();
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

  // The page cannot see a failure on the computer, so it never says that all is backed up.
  function backupStatus(folder, now) {
    var checked = folder.last_checked_at;
    if (checked && now - checked <= staleMs) {
      return {text: 'Checked ' + timeAgo(now - checked), attention: false};
    }
    var uploaded = folder.last_backup_at;
    if (uploaded) {
      return {text: 'Last upload ' + timeAgo(now - uploaded), attention: now - uploaded > staleMs};
    }
    return {text: 'Nothing backed up yet', attention: true};
  }

  function parentDir(path) {
    var i = path.lastIndexOf('/');
    return i < 0 ? '' : path.slice(0, i);
  }

  // The name only decides whether the page asks. The server checks the bytes.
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

  // The browser can refuse storage. The choice then lasts until a reload.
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
    siblings = null;  // it holds the old order
    try {
      localStorage.setItem(sortKey, value);
    } catch (e) {
      // The choice still applies to this page.
    }
  }

  function sortControl(onChange) {
    var label = el('label');
    label.className = 'sort';
    addText(label, 'Sort');
    var select = el('select');
    select.id = 'sort';
    [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['name', 'Name (A to Z)']].forEach(function (o) {
      var option = el('option');
      option.value = o[0];
      option.textContent = o[1];
      select.appendChild(option);
    });
    select.value = sortChoice;
    select.addEventListener('change', function () {
      saveSort(select.value);
      onChange();
    });
    label.appendChild(select);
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
    return String(d.getFullYear()).padStart(4, '0') + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function dayLabel(day) {
    if (day === '') {
      return '';
    }
    var parts = day.split('-');
    return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
      .toLocaleDateString(undefined, {weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'});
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
    var parts = month.split('-');
    return new Date(Number(parts[0]), Number(parts[1]) - 1, 1)
      .toLocaleDateString(undefined, {month: 'long', year: 'numeric'});
  }

  function dayTitle(name) {
    return dayLabel(name.slice(0, 10)) + name.slice(10);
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

  function typeHash(id, kind) {
    return '#/f/' + id + '/type?kind=' + kind;
  }

  function kindBar(id, current) {
    var bar = el('div');
    bar.className = 'types';
    ['', 'photos', 'live', 'videos'].forEach(function (k) {
      var a = k === '' ? link('#/f/' + id + '?dir=', 'By day') : link(typeHash(id, k), kinds[k].title);
      a.className = 'button';
      if (k === current) {
        a.setAttribute('aria-current', 'page');
      }
      bar.appendChild(a);
    });
    return bar;
  }

  function fileHash(id, path, kind) {
    return '#/f/' + id + '/file?path=' + encodeURIComponent(path) + (kind ? '&type=' + kind : '');
  }

  function previewURL(id, path, versionID) {
    return '/backup/api/folders/' + id + '/file/preview?path=' + encodeURIComponent(path) + '&version_id=' + versionID;
  }

  // A browser that cannot show HEIC skips the source element and loads this empty image,
  // which fails. So the browser does not download the photo.
  var noHEIC = 'data:,';
  var heicUnsupported = 'This browser cannot show HEIC photos. Use Download to get the file.';

  // onDone(unsupported): called after the photo shows (false), or when this browser cannot show HEIC (true).
  function showPhoto(box, src, alt, heic, onDone) {
    box.textContent = '';
    var status = addText(box, 'Loading photo…', 'p', 'meta');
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

  // MediaError code 2: the network failed, so the file can be good.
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
      // Read the error first: load() clears it.
      var message = isNetworkError(video) ? connectionLost : 'This video could not be played here. Use Download to get the file.';
      video.removeAttribute('src');
      video.load();
      box.textContent = '';
      box.classList.add('failed');
      addText(box, message, 'p', 'meta video-error');
    }
    video.addEventListener('error', fail);
    // A browser that decodes only the sound of an HEVC file reports no picture size.
    video.addEventListener('loadedmetadata', function () {
      if (video.videoWidth === 0) {
        fail();
      }
    });
    box.appendChild(video);
    // The time fragment makes iOS show the first frame.
    video.src = src + '#t=0.001';
  }

  // Lists only the Live folder next to the photo, not the whole backup folder.
  // Resolves to {path, versionID} or null.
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

  // clipOnly: there is no still, so the clip is also the picture, and the button waits until
  // the browser proves that it can decode the picture.
  // label and onPicture apply only to clipOnly.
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
    button.className = 'live-button';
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
      // Read the error first: load() clears it.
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
      button.textContent = 'Loading…';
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
    // The button has no listener of its own: its click reaches the box, so it toggles once.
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
      // The time fragment makes iOS show the first frame.
      video.src = src + '#t=0.001';
      return;
    }
    box.classList.add('live');
    box.appendChild(video);
    // Above the picture, so it never covers it. It is outside the box, so it needs its own listener.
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
    var button = el('button');
    button.type = 'button';
    button.id = buttonID;
    button.textContent = text;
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
      return;
    }
    row.appendChild(stepButton('photo-prev', 'Previous', id, paths[i - 1], kind));
    var count;
    if (kind === 'day') {
      // The count is for one day. The buttons cross days.
      var day = dayDirOf(filePath);
      var inDay = paths.filter(function (p) {
        return dayDirOf(p) === day;
      });
      count = (inDay.indexOf(filePath) + 1).toLocaleString() + ' of ' + inDay.length.toLocaleString();
    } else {
      count = (kind ? kinds[kind].one : 'Photo') + ' ' + (i + 1).toLocaleString() + ' of ' + paths.length.toLocaleString();
    }
    var counter = addText(row, kind === 'day' ? '' : count, 'span', 'meta');
    if (kind === 'day') {
      counter.classList.add('step-day');
      addText(counter, dayTitle(day));
      addText(counter, count);
    }
    row.appendChild(stepButton('photo-next', 'Next', id, paths[i + 1], kind));
    if (focusID !== null) {
      var target = row.querySelector('#' + focusID);
      if (target.disabled) {
        // A disabled button cannot take focus. Use the other step button.
        target = row.querySelector(focusID === 'photo-prev' ? '#photo-next' : '#photo-prev');
      }
      target.focus({preventScroll: true});
    }
  }

  // The date line is hidden while the step row has the day.
  function showDayLine() {
    var line = view.querySelector('p.day');
    if (line !== null) {
      line.hidden = false;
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
          // A backup can add the file after the list was read.
          if (cached && paths.indexOf(filePath) < 0) {
            media = null;
            read();
            return;
          }
          renderPhotoNav(row, id, filePath, paths, focusID, kind);
          if (row.firstChild === null) {
            showDayLine();
          }
        }).catch(function () {
          // The file still shows without the step buttons.
          if (token === routeToken) {
            showDayLine();
          }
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

  // The step buttons stay as the path for a keyboard and a screen reader.
  function addSwipe(box, row) {
    var start = null;
    box.addEventListener('touchstart', function (event) {
      start = null;
      if (event.touches.length !== 1) {
        return;
      }
      var touch = event.touches[0];
      // Safari uses a swipe from a screen edge for Back.
      if (touch.clientX < 24 || touch.clientX > window.innerWidth - 24) {
        return;
      }
      // A move on a zoomed page pans it.
      if (window.visualViewport && window.visualViewport.scale > 1) {
        return;
      }
      // The lowest part of a video holds the player controls.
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

  var stillOnComputerWarning = 'This file was on a computer at the last backup. A computer that still has it copies it back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';
  var phoneImportWarning = 'Phone import added this file. If a computer has a copy, it copies the file back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';

  // The warning for a file that is not marked missing. versions: every live version of the file.
  function computerWarning(versions) {
    // The server cannot tell if a computer has an imported file, so that text is conditional.
    var imported = versions.length > 0 && versions.every(function (v) {
      return v.device_name === 'phone import';
    });
    return imported ? phoneImportWarning : stillOnComputerWarning;
  }

  function showError(container, err) {
    if (err && err.signedOut) {
      return;
    }
    if (container === view) {
      stopMedia();
    }
    container.textContent = '';
    var p = el('p');
    p.className = 'error';
    var status = err && typeof err.status === 'number' ? err.status : 0;
    var code = err ? err.code : null;
    if (status === 0) {
      p.textContent = 'The server cannot be reached. Try again.';
    } else if (code === 'folder_in_bin') {
      p.textContent = 'This folder is in the bin. ';
      p.appendChild(link('#/bin', 'Open the bin'));
    } else if (code === 'restore_file_first') {
      p.textContent = 'Restore the file first.';
    } else if (code === 'restore_folder_first') {
      p.textContent = 'Restore the folder first.';
    } else if (status === 507 && code) {
      p.textContent = code;
    } else {
      p.textContent = 'The request failed (HTTP ' + status + ').';
    }
    container.appendChild(p);
  }

  // The nav links and Sign out need a session. Hide them while signed out so
  // the page cannot offer both "Sign out" and "You are signed out".
  var hadSession = false;

  function setSignedIn(on) {
    nav.hidden = !on;
  }

  function api(method, path, body) {
    // A change on the server makes the file list stale. Drop them before the request,
    // after a lost reply and after the answer: a read can start in between.
    function dropMedia() {
      if (method !== 'GET') {
        media = null;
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
          var p = el('p');
          p.textContent = 'The server cannot check your sign-in right now. Try again later.';
          view.appendChild(p);
          var checkErr = new Error('auth check unavailable');
          checkErr.status = 503;
          checkErr.signedOut = true;
          throw checkErr;
        }
        var code = data && typeof data.error === 'string' ? data.error : null;
        var err = new Error('http ' + res.status);
        err.status = res.status;
        err.code = code;
        throw err;
      });
    });
  }

  function viewSignIn() {
    setSignedIn(false);
    siblings = null;
    lastFile = null;
    lastDay = null;
    media = null;
    stopMedia();
    view.textContent = '';
    var p = el('p');
    p.textContent = 'You are signed out.';
    view.appendChild(p);
    var again = link('/backup/oauth/start', 'Sign in');
    again.addEventListener('click', function () {
      remember(localStorage, 'cb-signed-out', null);
    });
    view.appendChild(again);
    // Account manager signs in a known session by itself, so start that when the
    // page opens. A session that ends during use keeps the user's place. One try
    // for each tab stops a loop, and Sign out must stay signed out.
    if (!hadSession && !recall(localStorage, 'cb-signed-out') && !recall(sessionStorage, 'cb-auto-sign-in')) {
      if (remember(sessionStorage, 'cb-auto-sign-in', '1')) {
        location.replace('/backup/oauth/start');
      }
    }
  }

  // Storage can be blocked. Then nothing is remembered and nothing starts by itself.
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

  function askDialog(opts) {
    return new Promise(function (resolve) {
      if (dialogOpen) {
        resolve({ok: false, value: ''});
        return;
      }
      dialogOpen = true;
      var dlg = document.getElementById('confirm');
      var msg = document.getElementById('confirm-msg');
      var row = document.getElementById('confirm-input-row');
      var input = document.getElementById('confirm-input');
      var okButton = document.getElementById('confirm-ok');
      var cancelButton = document.getElementById('confirm-cancel');

      msg.textContent = '';
      var p = el('p');
      p.textContent = opts.message;
      msg.appendChild(p);
      var warns = opts.warn || [];
      warns.forEach(function (w) {
        if (!w) {
          return;
        }
        var wp = el('p');
        wp.className = 'warn';
        wp.textContent = w;
        msg.appendChild(wp);
      });

      document.getElementById('confirm-label').textContent = opts.label || '';
      if (opts.input) {
        row.hidden = false;
        input.value = opts.value || '';
      } else {
        row.hidden = true;
        input.value = '';
      }
      okButton.textContent = opts.okLabel || 'Confirm';

      function update() {
        okButton.disabled = Boolean(opts.input && opts.confirm && !opts.confirm(input.value));
      }
      input.addEventListener('input', update);
      update();

      function finish(result) {
        dialogOpen = false;
        okButton.removeEventListener('click', onOk);
        cancelButton.removeEventListener('click', onCancel);
        dlg.removeEventListener('cancel', onCancel);
        input.removeEventListener('input', update);
        okButton.disabled = false;
        if (dlg.open) {
          dlg.close();
        }
        resolve(result);
      }

      function onOk() {
        var value = opts.input ? input.value : '';
        if (opts.confirm && !opts.confirm(value)) {
          return;
        }
        finish({ok: true, value: value});
      }

      function onCancel() {
        finish({ok: false, value: ''});
      }

      okButton.addEventListener('click', onOk);
      cancelButton.addEventListener('click', onCancel);
      dlg.addEventListener('cancel', onCancel);
      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
    });
  }

  // Phone keyboards type curly quotes, which a folder name does not usually have.
  function straightQuotes(text) {
    return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  }

  function ask(opts) {
    var expected = opts.expected;
    return askDialog({
      message: opts.message,
      warn: opts.warn,
      input: typeof expected === 'string',
      value: '',
      label: typeof expected === 'string' ? 'Type "' + expected + '" to confirm' : '',
      okLabel: opts.okLabel,
      confirm: function (value) {
        if (typeof expected === 'string') {
          return straightQuotes(value.trim()) === straightQuotes(expected);
        }
        return true;
      }
    }).then(function (result) {
      return result.ok;
    });
  }

  function askRename(currentName) {
    return askDialog({
      message: 'Rename "' + currentName + '"',
      label: 'Folder name',
      input: true,
      value: currentName,
      okLabel: 'Rename'
    }).then(function (result) {
      if (!result.ok) {
        return null;
      }
      return result.value;
    });
  }

  // Marks the nav link of the page on screen. The folder pages belong to Folders.
  function markNav(path) {
    var here = path.indexOf('#/f/') === 0 ? '#/' : path;
    Array.prototype.forEach.call(nav.querySelectorAll('a'), function (a) {
      if (a.getAttribute('href') === here) {
        a.setAttribute('aria-current', 'page');
      } else {
        a.removeAttribute('aria-current');
      }
    });
  }

  function route() {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    routeToken = routeToken + 1;
    var token = routeToken;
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

    // Only the type lists, the day pages and their files share the file list. Any other page drops it.
    if (!/^#\/f\/\d+\/type$/.test(path) && !(/^#\/f\/\d+\/file$/.test(path) && query.has('type')) &&
        !(/^#\/f\/\d+$/.test(path) && isDayDir(query.get('dir') || ''))) {
      media = null;
    }

    if (path === '#/' || path === '') {
      viewFolders(token);
      return;
    }
    if (path === '#/bin') {
      viewBin(token);
      return;
    }
    if (path === '#/search') {
      viewSearch(token, query);
      return;
    }
    if (path === '#/history') {
      viewHistory(token);
      return;
    }
    if (path === '#/devices') {
      viewDevices(token);
      return;
    }
    var m = /^#\/f\/(\d+)\/type$/.exec(path);
    if (m) {
      var kind = query.get('kind');
      if (Object.prototype.hasOwnProperty.call(kinds, kind)) {
        viewType(token, m[1], kind);
      } else {
        location.hash = '#/f/' + m[1] + '?dir=';
      }
      return;
    }
    m = /^#\/f\/(\d+)$/.exec(path);
    if (m) {
      viewTree(token, m[1], query.get('dir') || '');
      return;
    }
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
      return;
    }
    location.hash = '#/';
  }

  function navigate(hash) {
    if (location.hash === hash) {
      route();
      return;
    }
    location.hash = hash;
  }

  function viewFolders(token) {
    clearView();
    var heading = el('h2');
    heading.textContent = 'Folders';
    view.appendChild(heading);
    api('GET', '/folders').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      var folders = data.folders || [];
      if (folders.length === 0) {
        addText(view, 'No folders yet.', 'p', 'meta');
        return;
      }
      var now = Date.now();
      var attention = folders.filter(function (f) {
        return backupStatus(f, now).attention;
      }).length;
      addText(view, attention === 0 ? 'All folders checked or updated in the last 7 days' :
        attention + (attention === 1 ? ' folder needs attention' : ' folders need attention'),
        'p', attention === 0 ? 'meta' : 'warn');
      var cards = [];
      folders.forEach(function (f) {
        var row = el('div');
        row.className = 'row tap folder-card';
        var name = link('#/f/' + f.id + '?dir=', f.name);
        name.className = 'name';
        row.appendChild(name);
        if (f.missing_file_count > 0) {
          var badge = link(typeHash(f.id, 'missing'), f.missing_file_count.toLocaleString() + ' not on computer');
          badge.className = 'badge';
          row.appendChild(badge);
        }
        var status = backupStatus(f, now);
        var facts = el('div');
        facts.className = 'facts';
        addFact(facts, 'Files', Number(f.file_count || 0).toLocaleString());
        addFact(facts, 'Size', fmtBytes(f.total_bytes));
        addFact(facts, 'Last backup', status.text, status.attention ? 'warn' : '');
        if (f.newest_file_at) {
          addFact(facts, 'Newest file', 'dated ' + dayLabel(dayOf('', f.newest_file_at)));
        }
        row.appendChild(facts);
        cards.push({row: row, matches: {
          all: true,
          attention: status.attention,
          missing: f.missing_file_count > 0
        }});
      });
      addFolderCards(cards);
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(view, err);
    });
  }

  var folderFilter = 'all';
  var folderFilters = [
    {key: 'all', label: 'All'},
    {key: 'attention', label: 'Needs attention'},
    {key: 'missing', label: 'Missing files'}
  ];

  // The chips show only when they can narrow the list.
  function addFolderCards(cards) {
    function count(key) {
      return cards.filter(function (c) {
        return c.matches[key];
      }).length;
    }
    var useful = cards.length > 1 && (count('attention') > 0 || count('missing') > 0);
    if (!useful || count(folderFilter) === 0) {
      folderFilter = 'all';
    }
    var chips = el('div');
    chips.className = 'types filters';
    var list = el('div');
    function render() {
      list.textContent = '';
      cards.forEach(function (c) {
        if (c.matches[folderFilter]) {
          list.appendChild(c.row);
        }
      });
    }
    folderFilters.forEach(function (filter) {
      var chip = el('button');
      chip.type = 'button';
      chip.textContent = filter.label + ' (' + count(filter.key).toLocaleString() + ')';
      chip.disabled = count(filter.key) === 0;
      chip.setAttribute('aria-pressed', String(filter.key === folderFilter));
      chip.addEventListener('click', function () {
        folderFilter = filter.key;
        Array.prototype.forEach.call(chips.children, function (other) {
          other.setAttribute('aria-pressed', String(other === chip));
        });
        render();
      });
      chips.appendChild(chip);
    });
    if (useful) {
      view.appendChild(chips);
    }
    view.appendChild(list);
    render();
  }

  function breadcrumb(id, dir, name) {
    var nav = el('div');
    nav.className = 'breadcrumb';
    nav.appendChild(link('#/f/' + id + '?dir=', name));
    if (dir !== '') {
      var segments = dir.split('/');
      var prefix = '';
      segments.forEach(function (segment) {
        if (segment === '') {
          return;
        }
        prefix = prefix === '' ? segment : prefix + '/' + segment;
        nav.appendChild(link('#/f/' + id + '?dir=' + encodeURIComponent(prefix), segment));
      });
    }
    return nav;
  }

  function folderTop(id, dir, folder) {
    // The top has no breadcrumb: it would only link to itself.
    if (dir !== '') {
      view.appendChild(breadcrumb(id, dir, folder.name));
    }
    addText(view, folder.name, 'h2');
  }

  function renderTree(token, id, dir, folder, tree) {
    folderTop(id, dir, folder);
    if (dir === '') {
      view.appendChild(kindBar(id, ''));
    }

    var entries = tree.entries || [];
    if (entries.length === 0) {
      addText(view, 'This folder is empty.', 'p', 'meta');
    } else {
      view.appendChild(sortControl(renderRows));
    }

    function isDayEntry(entry) {
      return dir === '' && entry.type === 'dir' && isDayDir(entry.name);
    }

    var jump = null;
    var months = new Set(entries.filter(isDayEntry).map(function (entry) {
      return entry.name.slice(0, 7);
    }));
    if (months.size >= 2) {
      var jumpLabel = el('label');
      jumpLabel.className = 'sort';
      addText(jumpLabel, 'Jump to month');
      jump = el('select');
      jump.id = 'month-jump';
      jump.addEventListener('change', function () {
        var heading = list.querySelector('h3.month[data-month="' + jump.value + '"]');
        if (heading !== null) {
          heading.scrollIntoView({block: 'start'});
        }
        jump.value = '';
      });
      jumpLabel.appendChild(jump);
      view.appendChild(jumpLabel);
    }
    var list = el('div');
    list.className = 'file-list';
    view.appendChild(list);

    function addOption(value, text) {
      var option = el('option');
      option.value = value;
      option.textContent = text;
      jump.appendChild(option);
    }

    function renderRows() {
      list.textContent = '';
      if (jump !== null) {
        jump.textContent = '';
        addOption('', 'Choose');
      }
      var lastRow = null;
      var dayRow = null;
      var month = null;
      var sorted = sortEntries(dir, entries);
      sorted.forEach(function (entry) {
        var full = dir === '' ? entry.name : dir + '/' + entry.name;
        var row = el('div');
        row.className = 'row tap';
        if (entry.type === 'dir') {
          var text = entry.name;
          if (isDayEntry(entry)) {
            text = dayTitle(entry.name);
            if (entry.name.slice(0, 7) !== month) {
              month = entry.name.slice(0, 7);
              addText(list, monthLabel(month), 'h3', 'month').dataset.month = month;
              if (jump !== null) {
                addOption(month, monthLabel(month));
              }
            }
            if (lastDay !== null && lastDay.id === id && lastDay.dir === entry.name) {
              dayRow = row;
            }
          }
          row.appendChild(link('#/f/' + id + '?dir=' + encodeURIComponent(full), text));
          if (entry.missing_since !== null && entry.missing_since !== undefined) {
            addText(row, 'Not on computer', 'span', 'badge');
          }
        } else {
          row.appendChild(link(fileHash(id, full), entry.name));
          if (lastFile !== null && lastFile.id === id && lastFile.path === full) {
            lastRow = row;
          }
          if (entry.file) {
            addText(row, fmtBytes(entry.file.current.size), 'span', 'meta');
            if (entry.file.missing_since !== null && entry.file.missing_since !== undefined) {
              addText(row, 'Not on computer', 'span', 'badge');
            }
          }
        }
        list.appendChild(row);
      });
      siblings = {id: id, dir: dir, paths: photoPaths(dir, sorted)};
      lastFile = null;
      if (dir === '') {
        lastDay = null;
      }
      var target = lastRow || dayRow;
      if (target !== null) {
        target.scrollIntoView({block: 'center'});
      }
    }

    if (tree.truncated) {
      addText(view, 'The list is truncated.', 'p', 'meta');
    }

    if (dir === '') {
      addFolderActions(token, id, folder);
    }
    renderRows();
  }

  function renderDay(token, id, dir, folder, files, subdirs) {
    view.appendChild(breadcrumb(id, '', folder.name));
    addText(view, dayTitle(dir), 'h2');
    lastDay = {id: id, dir: dir};
    siblings = null;  // a delete can have made it stale

    var others = subdirs.filter(function (e) {
      return e.name !== 'Live' && e.name !== 'Video';
    });
    others.forEach(function (e) {
      var row = el('div');
      row.className = 'row tap';
      row.appendChild(link('#/f/' + id + '?dir=' + encodeURIComponent(dir + '/' + e.name), e.name));
      if (e.missing_since !== null && e.missing_since !== undefined) {
        addText(row, 'Not on computer', 'span', 'badge');
      }
      view.appendChild(row);
    });

    var shown = dayFiles(files);
    if (shown.length === 0) {
      if (others.length === 0) {
        addText(view, 'This folder is empty.', 'p', 'meta');
      }
      lastFile = null;
      return;
    }
    view.appendChild(sortControl(renderRows));
    var list = el('div');
    list.className = 'file-list';
    view.appendChild(list);

    function renderRows() {
      list.textContent = '';
      var lastRow = null;
      sortDayFiles(shown).forEach(function (item) {
        var row = el('div');
        row.className = 'row tap';
        var type = isPhotoName(item.path) || isVideoName(item.path) ? 'day' : null;
        row.appendChild(link(fileHash(id, item.path, type), baseName(item.path)));
        addText(row, fmtBytes(item.size), 'span', 'meta');
        if (item.missing) {
          addText(row, 'Not on computer', 'span', 'badge');
        }
        if (lastFile !== null && lastFile.id === id && lastFile.path === item.path) {
          lastRow = row;
        }
        list.appendChild(row);
      });
      lastFile = null;
      if (lastRow !== null) {
        lastRow.scrollIntoView({block: 'center'});
      }
    }

    renderRows();
  }

  // Rename and Delete act on the whole backup folder, so only its top page has them.
  function addFolderActions(token, id, folder) {
    var actions = el('div');
    actions.className = 'actions';
    var renameButton = el('button');
    renameButton.type = 'button';
    renameButton.textContent = 'Rename';
    var deleteButton = el('button');
    deleteButton.type = 'button';
    deleteButton.textContent = 'Delete from server';
    actions.appendChild(renameButton);
    actions.appendChild(deleteButton);
    view.appendChild(actions);

    renameButton.addEventListener('click', function () {
      askRename(folder.name).then(function (value) {
        if (value === null) {
          return;
        }
        var name = value.trim();
        if (Array.from(name).length < 1 || Array.from(name).length > 100) {
          setNotice('The name must be 1 to 100 characters.');
          route();
          return;
        }
        api('PATCH', '/folders/' + id, {name: name}).then(function () {
          route();
        }).catch(function (err) {
          if (token !== routeToken) {
            return;
          }
          showError(view, err);
        });
      });
    });

    deleteButton.addEventListener('click', function () {
      var count = folder.file_count === 1 ? '1 file' : Number(folder.file_count || 0).toLocaleString() + ' files';
      ask({
        message: 'Move all of "' + folder.name + '" (' + count + ') to the bin?',
        expected: folder.name,
        okLabel: 'Delete'
      }).then(function (ok) {
        if (!ok || token !== routeToken) {
          return;
        }
        api('DELETE', '/folders/' + id, {confirm_name: folder.name}).then(function () {
          if (token !== routeToken) {
            return;
          }
          navigate('#/');
        }).catch(function (err) {
          if (token !== routeToken) {
            return;
          }
          showError(view, err);
        });
      });
    });
  }

  function getFolder(id) {
    return api('GET', '/folders').then(function (data) {
      var folder = null;
      var folders = data.folders || [];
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

  // A day also shows the files of its Video and Live folders.
  function loadDay(token, id, dir, folder, tree) {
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
      var truncated = false;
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
      renderDay(token, id, dir, folder, files, subdirs);
      if (truncated) {
        addText(view, 'The list is truncated.', 'p', 'meta');
      }
    });
  }

  function viewTree(token, id, dir) {
    clearView();
    getFolder(id).then(function (folder) {
      if (token !== routeToken) {
        return;
      }
      return readTree(id, dir).then(function (tree) {
        if (token !== routeToken) {
          return;
        }
        if (isDayDir(dir)) {
          return loadDay(token, id, dir, folder, tree);
        }
        renderTree(token, id, dir, folder, tree);
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(view, err);
    });
  }

  function viewType(token, id, kind) {
    clearView();
    getFolder(id).then(function (folder) {
      if (token !== routeToken) {
        return;
      }
      folderTop(id, '', folder);
      view.appendChild(kindBar(id, kind));
      var body = el('div');
      view.appendChild(body);
      addText(body, 'Loading…', 'p', 'meta');

      return loadMedia(id).then(function (files) {
        if (token !== routeToken) {
          return;
        }
        body.textContent = '';
        if (filterMedia(files, kind).length === 0) {
          addText(body, kinds[kind].empty, 'p', 'meta');
          lastFile = null;
          return;
        }
        body.appendChild(sortControl(render));
        var count = addText(body, '', 'p', kind === 'missing' ? 'count' : 'meta count');
        var list = el('div');
        body.appendChild(list);

        function render() {
          var rows = filterMedia(files, kind);
          var noun = rows.length === 1 ? kinds[kind].one : kinds[kind].title;
          if (kind === 'missing') {
            noun = (rows.length === 1 ? 'file' : 'files') + ' not on computer';
          }
          count.textContent = rows.length.toLocaleString() + ' ' + noun;
          var fragment = document.createDocumentFragment();
          var lastRow = null;
          rows.forEach(function (item) {
            var row = el('div');
            row.className = 'row tap';
            row.appendChild(link(fileHash(id, item.path, kind), baseName(item.path)));
            var label = dayLabel(item.day);
            if (label !== '') {
              addText(row, label, 'span', 'meta');
            }
            addText(row, fmtBytes(item.size), 'span', 'meta');
            if (kind === 'photos' && item.live) {
              addText(row, 'Live Photo', 'span', 'meta');
            }
            if (item.missing) {
              addText(row, 'Not on computer', 'span', 'badge');
            }
            if (lastFile !== null && lastFile.id === id && lastFile.path === item.path) {
              lastRow = row;
            }
            fragment.appendChild(row);
          });
          list.textContent = '';
          list.appendChild(fragment);
          lastFile = null;
          if (lastRow !== null) {
            lastRow.scrollIntoView({block: 'center'});
          }
        }

        render();
      }).catch(function (err) {
        if (token !== routeToken) {
          return;
        }
        showError(body, err);
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(view, err);
    });
  }

  function backHash(id, path, kind) {
    if (kind === 'day') {
      return '#/f/' + id + '?dir=' + encodeURIComponent(dayDirOf(path));
    }
    return kind ? typeHash(id, kind) : '#/f/' + id + '?dir=' + encodeURIComponent(parentDir(path));
  }

  function backTo(hash) {
    var a = link(hash, 'Back');
    a.className = 'back';
    return a;
  }

  function viewFile(token, id, filePath, kind) {
    var stepped = steppedBy;
    steppedBy = null;
    clearView();
    api('GET', '/folders/' + id + '/file?path=' + encodeURIComponent(filePath)).then(function (data) {
      if (token !== routeToken) {
        return;
      }
      var file = data.file;
      var versions = data.versions || [];

      var day = dayDirOf(file.path);
      var back = backHash(id, file.path, kind);
      view.appendChild(backTo(back));

      addText(view, day === '' ? file.path : baseName(file.path), 'h2');
      if (day !== '') {
        // In day browsing, the step row shows the day.
        addText(view, dayTitle(day), 'p', 'day').hidden =
          kind === 'day' && (isPhotoName(file.path) || isVideoName(file.path));
      }

      var current = file.current;
      addText(
        view,
        'Version ' + current.version + ' \u2014 backed up ' + fmtDate(current.created_at) + ' \u2014 ' + fmtBytes(current.size) + ' \u2014 ' + current.device_name,
        'p',
        'meta'
      );

      if (file.missing_since !== null && file.missing_since !== undefined) {
        addText(view, 'Not seen by a backup since ' + fmtDate(file.missing_since) + '.', 'p', 'meta');
      }

      lastFile = {id: id, path: file.path};
      var videoNav = null;
      if (isPhotoName(file.path)) {
        var photoNav = el('div');
        photoNav.className = 'photo-nav';
        view.appendChild(photoNav);
        var photoBox = el('div');
        photoBox.className = 'photo-box';
        view.appendChild(photoBox);
        addSwipe(photoBox, photoNav);
        var shown = new Promise(function (resolve) {
          showPhoto(photoBox, previewURL(id, file.path, current.id), file.path, isHEICName(file.path), function (unsupported) {
            if (!unsupported && stepped !== null) {
              photoNav.scrollIntoView({block: 'start'});
            }
            resolve(unsupported);
          });
        });
        loadPhotoNav(token, photoNav, id, file.path, stepped, kind);
        if (isLiveStillName(file.path)) {
          // Motion waits for the photo, or for the news that this browser cannot show it.
          Promise.all([shown, findClip(id, file.path)]).then(function (results) {
            if (token !== routeToken || results[1] === null || !photoBox.isConnected) {
              return;
            }
            addLiveMotion(photoBox, previewURL(id, results[1].path, results[1].versionID), results[0], file.path, function () {
              if (stepped !== null) {
                photoNav.scrollIntoView({block: 'start'});
              }
            });
          });
        }
      } else if (isVideoName(file.path)) {
        if (kind) {
          videoNav = el('div');
          videoNav.className = 'photo-nav';
          view.appendChild(videoNav);
          loadPhotoNav(token, videoNav, id, file.path, stepped, kind);
        }
        var videoBox = el('div');
        videoBox.className = 'video-box';
        view.appendChild(videoBox);
        if (videoNav !== null) {
          addSwipe(videoBox, videoNav);
        }
        showVideo(videoBox, previewURL(id, file.path, current.id), file.path);
      }

      var actions = el('div');
      actions.className = 'actions';
      var download = link('/backup/api/folders/' + id + '/file/content?path=' + encodeURIComponent(file.path), 'Download');
      download.className = 'button';
      actions.appendChild(download);
      var deleteFileButton = el('button');
      deleteFileButton.type = 'button';
      deleteFileButton.textContent = 'Delete file from server';
      actions.appendChild(deleteFileButton);
      view.appendChild(actions);

      var versionsHeading = el('h3');
      versionsHeading.textContent = 'Versions';
      view.appendChild(versionsHeading);

      var byID = new Map();
      versions.forEach(function (v) {
        byID.set(v.id, v);
      });

      versions.forEach(function (v) {
        var row = el('div');
        row.className = 'row';
        addText(row, 'v ' + v.version, 'span', 'name');
        addText(row, fmtDate(v.created_at), 'span', 'meta');
        addText(row, fmtBytes(v.size), 'span', 'meta');
        addText(row, v.device_name, 'span', 'meta');
        if (v.restored_from_version_id !== null && v.restored_from_version_id !== undefined) {
          var src = byID.get(v.restored_from_version_id);
          if (src) {
            addText(row, 'restored from v ' + src.version, 'span', 'meta');
          } else {
            addText(row, 'restored from an earlier version', 'span', 'meta');
          }
        }
        var versionDownload = link(
          '/backup/api/folders/' + id + '/file/content?path=' + encodeURIComponent(file.path) + '&version_id=' + v.id,
          'Download'
        );
        versionDownload.className = 'button';
        row.appendChild(versionDownload);
        var deleteVersionButton = el('button');
        deleteVersionButton.type = 'button';
        deleteVersionButton.textContent = 'Delete version';
        deleteVersionButton.addEventListener('click', function () {
          deleteVersion(token, id, file, versions, v, back);
        });
        row.appendChild(deleteVersionButton);
        view.appendChild(row);
      });
      // Only now is the page long enough to scroll to the step buttons.
      if (videoNav !== null && stepped !== null) {
        videoNav.scrollIntoView({block: 'start'});
      }

      deleteFileButton.addEventListener('click', function () {
        var warns = [];
        if (file.missing_since === null || file.missing_since === undefined) {
          warns.push(computerWarning(versions));
        }
        ask({
          message: 'Move this file to the bin?',
          warn: warns,
          expected: null,
          okLabel: 'Delete'
        }).then(function (ok) {
          if (!ok || token !== routeToken) {
            return;
          }
          api('DELETE', '/folders/' + id + '/file?path=' + encodeURIComponent(file.path)).then(function () {
            if (token !== routeToken) {
              return;
            }
            setNotice('The file went to the bin.');
            navigate(back);
          }).catch(function (err) {
            if (token !== routeToken) {
              return;
            }
            showError(view, err);
          });
        });
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(view, err);
      if (err && err.status === 404) {
        // The file is gone, so the lists that hold it are stale.
        media = null;
        siblings = null;
        view.appendChild(backTo(backHash(id, filePath, kind)));
      }
    });
  }

  function deleteVersion(token, id, file, versions, v, back) {
    var warns = [];
    if (versions.length === 1) {
      warns.push('This is the only remaining version. The whole file goes to the bin.');
    }
    if (file.current.id === v.id && (file.missing_since === null || file.missing_since === undefined)) {
      warns.push(computerWarning(versions));
    }
    ask({
      message: 'Move version ' + v.version + ' of this file to the bin?',
      warn: warns,
      expected: null,
      okLabel: 'Delete'
    }).then(function (ok) {
      if (!ok || token !== routeToken) {
        return;
      }
      api('DELETE', '/folders/' + id + '/versions/' + v.id).then(function (resp) {
        if (token !== routeToken) {
          return;
        }
        if (resp && resp.kind === 'file') {
          setNotice('The file went to the bin.');
          navigate(back);
        } else {
          route();
        }
      }).catch(function (err) {
        if (token !== routeToken) {
          return;
        }
        showError(view, err);
      });
    });
  }

  var searchToken = 0;

  function renderSearchResults(container, id, files) {
    container.textContent = '';
    if (files.length === 0) {
      addText(container, 'No results.', 'p', 'meta');
      return;
    }
    files.forEach(function (f) {
      var row = el('div');
      row.className = 'row tap';
      row.appendChild(link(fileHash(id, f.path), f.path));
      addText(row, fmtBytes(f.current.size), 'span', 'meta');
      container.appendChild(row);
    });
  }

  function viewSearch(token, params) {
    clearView();
    var heading = el('h2');
    heading.textContent = 'Search';
    view.appendChild(heading);

    var select = el('select');
    var first = el('option');
    first.value = '';
    first.textContent = 'Choose a folder';
    select.appendChild(first);

    var input = el('input');
    input.type = 'search';
    input.placeholder = 'Search for a file name';
    input.value = params.get('q') || '';

    var results = el('div');
    results.className = 'results';

    view.appendChild(select);
    view.appendChild(input);
    view.appendChild(results);

    function runSearch() {
      if (token !== routeToken) {
        return;
      }
      var id = select.value;
      var query = input.value.trim();
      if (id === '' || query.length === 0 || Array.from(query).length > 200) {
        results.textContent = '';
        return;
      }
      history.replaceState(null, '', '#/search?f=' + id + '&q=' + encodeURIComponent(query));
      searchToken = searchToken + 1;
      var seq = searchToken;
      api('GET', '/folders/' + id + '/search?q=' + encodeURIComponent(query) + '&limit=50').then(function (data) {
        if (token !== routeToken || seq !== searchToken) {
          return;
        }
        renderSearchResults(results, id, data.files || []);
      }).catch(function (err) {
        if (token !== routeToken || seq !== searchToken) {
          return;
        }
        showError(results, err);
      });
    }

    input.addEventListener('input', function () {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
      }
      searchTimer = setTimeout(function () {
        searchTimer = null;
        runSearch();
      }, 300);
    });

    select.addEventListener('change', function () {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      runSearch();
    });

    api('GET', '/folders').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      var folders = data.folders || [];
      folders.forEach(function (f) {
        var option = el('option');
        option.value = String(f.id);
        option.textContent = f.name;
        select.appendChild(option);
      });
      var f = params.get('f');
      if (f && /^\d+$/.test(f)) {
        select.value = f;
      }
      if (select.value !== '' && input.value.trim() !== '') {
        runSearch();
      }
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(results, err);
    });
  }

  function renderHistoryRows(list, items) {
    items.forEach(function (item) {
      var row = el('div');
      row.className = 'row';
      addText(row, fmtDate(item.created_at), 'span', 'meta');
      addText(row, item.folder_name, 'span', 'name');
      addText(row, item.path, 'span');
      addText(row, 'v ' + item.version, 'span', 'meta');
      addText(row, fmtBytes(item.size), 'span', 'meta');
      addText(row, item.device_name, 'span', 'meta');
      if (item.restored_from_version_id !== null && item.restored_from_version_id !== undefined) {
        addText(row, '(restored)', 'span', 'meta');
      }
      list.appendChild(row);
    });
  }

  function viewHistory(token) {
    clearView();
    var heading = el('h2');
    heading.textContent = 'History';
    view.appendChild(heading);
    var list = el('div');
    view.appendChild(list);
    var loadMoreButton = null;

    function load(before) {
      var path = '/history?limit=50' + (before === null ? '' : '&before_id=' + before);
      api('GET', path).then(function (data) {
        if (token !== routeToken) {
          return;
        }
        var items = data.items || [];
        renderHistoryRows(list, items);
        if (loadMoreButton !== null) {
          loadMoreButton.remove();
          loadMoreButton = null;
        }
        if (items.length === 50) {
          var last = items[items.length - 1].version_id;
          loadMoreButton = el('button');
          loadMoreButton.type = 'button';
          loadMoreButton.textContent = 'Load more';
          loadMoreButton.addEventListener('click', function () {
            load(last);
          });
          view.appendChild(loadMoreButton);
        }
      }).catch(function (err) {
        if (token !== routeToken) {
          return;
        }
        showError(view, err);
      });
    }

    load(null);
  }

  function viewDevices(token) {
    clearView();
    var heading = el('h2');
    heading.textContent = 'Devices';
    view.appendChild(heading);
    api('GET', '/devices').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      var devices = data.devices || [];
      if (devices.length === 0) {
        addText(view, 'No devices.', 'p', 'meta');
      }
      devices.forEach(function (d) {
        var row = el('div');
        row.className = 'row';
        addText(row, d.device_name, 'span', 'name');
        addText(row, 'Added ' + fmtDate(d.created_at), 'span', 'meta');
        addText(row, 'Last used ' + fmtDate(d.last_used_at), 'span', 'meta');
        var revokeButton = el('button');
        revokeButton.type = 'button';
        revokeButton.textContent = 'Revoke';
        revokeButton.addEventListener('click', function () {
          ask({
            message: 'Revoke ' + d.device_name + '? That computer must sign in again.',
            expected: null,
            okLabel: 'Revoke'
          }).then(function (ok) {
            if (!ok || token !== routeToken) {
              return;
            }
            api('DELETE', '/devices/' + d.id).then(function () {
              if (token !== routeToken) {
                return;
              }
              route();
            }).catch(function (err) {
              if (token !== routeToken) {
                return;
              }
              showError(view, err);
            });
          });
        });
        row.appendChild(revokeButton);
        view.appendChild(row);
      });

      var actions = el('div');
      actions.className = 'actions';
      var deleteAllButton = el('button');
      deleteAllButton.type = 'button';
      deleteAllButton.textContent = 'Delete all my data';
      deleteAllButton.addEventListener('click', function () {
        ask({
          message: 'This moves every folder and every file to the bin.',
          expected: 'DELETE ALL',
          okLabel: 'Delete'
        }).then(function (ok) {
          if (!ok || token !== routeToken) {
            return;
          }
          api('DELETE', '/account/data', {confirm: 'DELETE ALL'}).then(function () {
            if (token !== routeToken) {
              return;
            }
            navigate('#/bin');
          }).catch(function (err) {
            if (token !== routeToken) {
              return;
            }
            showError(view, err);
          });
        });
      });
      actions.appendChild(deleteAllButton);
      view.appendChild(actions);
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(view, err);
    });
  }

  var kindLabels = {
    file: 'File',
    version: 'Version',
    folder: 'Folder',
    all: 'All data'
  };

  function binSubject(item) {
    if (item.kind === 'file') {
      return item.path;
    }
    if (item.kind === 'version') {
      return item.path + ' v ' + item.version;
    }
    if (item.kind === 'folder') {
      return item.folder_name;
    }
    return item.label;
  }

  function viewBin(token) {
    clearView();
    api('GET', '/bin').then(function (data) {
      if (token !== routeToken) {
        return;
      }
      var items = data.items || [];
      var heading = el('h2');
      heading.textContent = 'Bin \u2014 about ' + fmtBytes(data.total_size);
      view.appendChild(heading);

      var actions = el('div');
      actions.className = 'actions';
      var emptyButton = el('button');
      emptyButton.type = 'button';
      emptyButton.textContent = 'Empty bin';
      emptyButton.addEventListener('click', function () {
        ask({
          message: 'This deletes every item for good.',
          expected: 'EMPTY BIN',
          okLabel: 'Empty'
        }).then(function (ok) {
          if (!ok || token !== routeToken) {
            return;
          }
          api('DELETE', '/bin', {confirm: 'EMPTY BIN'}).then(function () {
            if (token !== routeToken) {
              return;
            }
            route();
          }).catch(function (err) {
            if (token !== routeToken) {
              return;
            }
            showError(view, err);
          });
        });
      });
      actions.appendChild(emptyButton);
      view.appendChild(actions);

      if (items.length === 0) {
        addText(view, 'The bin is empty.', 'p', 'meta');
        return;
      }

      items.forEach(function (item) {
        var row = el('div');
        row.className = 'row';
        var subject = binSubject(item);
        addText(row, kindLabels[item.kind] || item.kind, 'span', 'meta');
        addText(row, subject, 'span', 'name');
        addText(row, 'Deleted ' + fmtDate(item.deleted_at), 'span', 'meta');
        if (item.days_left === 0) {
          addText(row, 'Due for purge', 'span', 'meta');
        } else {
          addText(row, item.days_left + ' days left', 'span', 'meta');
        }
        addText(row, 'Size: ' + fmtBytes(item.size), 'span', 'meta');
        if (item.conflict) {
          addText(row, 'A live copy exists', 'span', 'badge');
        }

        var restoreButton = el('button');
        restoreButton.type = 'button';
        restoreButton.textContent = 'Restore';
        restoreButton.addEventListener('click', function () {
          ask({
            message: 'Restore ' + subject + '?',
            expected: null,
            okLabel: 'Restore'
          }).then(function (ok) {
            if (!ok) {
              return;
            }
            api('POST', '/bin/' + item.id + '/restore').then(function (resp) {
              if (resp && resp.kind === 'file' && resp.path !== item.path) {
                setNotice('Restored as ' + resp.path);
              }
              route();
            }).catch(function (err) {
              if (token !== routeToken) {
                return;
              }
              showError(view, err);
            });
          });
        });
        row.appendChild(restoreButton);

        var purgeButton = el('button');
        purgeButton.type = 'button';
        purgeButton.textContent = 'Delete forever';
        purgeButton.addEventListener('click', function () {
          var warns = [];
          if (item.kind === 'folder') {
            warns.push('Items from this folder that are listed separately in the bin are deleted too.');
          }
          if (item.kind === 'all') {
            warns.push('Items that are listed separately in the bin are deleted too.');
          }
          ask({
            message: 'Delete ' + subject + ' for good? This cannot be undone.',
            warn: warns,
            expected: null,
            okLabel: 'Delete forever'
          }).then(function (ok) {
            if (!ok || token !== routeToken) {
              return;
            }
            api('DELETE', '/bin/' + item.id).then(function () {
              if (token !== routeToken) {
                return;
              }
              route();
            }).catch(function (err) {
              if (token !== routeToken) {
                return;
              }
              showError(view, err);
            });
          });
        });
        row.appendChild(purgeButton);
        view.appendChild(row);
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(view, err);
    });
  }

  document.getElementById('nav-signout').addEventListener('click', function () {
    api('POST', '/auth/logout').then(function () {
      remember(localStorage, 'cb-signed-out', '1');
      viewSignIn();
    }).catch(function () {
      viewSignIn();
    });
  });

  // Theme picker: theme.js owns the stored choice; this only wires the panel.
  (function initTheme() {
    var btn = document.getElementById('theme-btn');
    var panel = document.getElementById('theme-panel');
    var theme = window.homelabTheme;
    if (!btn || !panel || !theme) {
      return;
    }
    var cards = panel.querySelectorAll('.theme-card');
    var swatches = panel.querySelectorAll('.swatch');
    function sync() {
      var cur = theme.get();
      cards.forEach(function (card) {
        var family = card.getAttribute('data-theme');
        var scheme = family === cur.family ? cur.scheme : theme.lastSchemeFor(family);
        card.setAttribute('data-scheme', scheme); // the preview shows the family's last scheme
        card.setAttribute('aria-pressed', String(family === cur.family));
      });
      swatches.forEach(function (swatch) {
        swatch.setAttribute('aria-pressed', String(
          swatch.getAttribute('data-family') === cur.family &&
          swatch.getAttribute('data-scheme') === cur.scheme));
      });
    }
    function setOpen(open) {
      panel.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      if (open) {
        var first = panel.querySelector('button');
        if (first) {
          first.focus();
        }
      }
    }
    btn.addEventListener('click', function () {
      setOpen(panel.hidden);
    });
    cards.forEach(function (card) {
      card.addEventListener('click', function () {
        var family = card.getAttribute('data-theme');
        theme.set(family + '-' + theme.lastSchemeFor(family));
      });
    });
    swatches.forEach(function (swatch) {
      swatch.addEventListener('click', function () {
        theme.set(swatch.getAttribute('data-family') + '-' + swatch.getAttribute('data-scheme'));
      });
    });
    panel.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        setOpen(false);
        btn.focus();
      }
    });
    document.addEventListener('click', function (e) {
      if (!panel.contains(e.target) && e.target !== btn) {
        setOpen(false);
      }
    });
    window.addEventListener('homelabthemechange', sync);
    sync();
  }());

  window.addEventListener('hashchange', route);
  route();
})();
