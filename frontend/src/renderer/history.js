'use strict';

(function () {

  if (typeof document === 'undefined' || typeof window === 'undefined' || window._testMode) return;

  const PAGE_SIZE = 50;

  let _folderId = 0;   // 0 = all folders
  let _beforeId = null;
  let _loading  = false;
  let _hasMore  = true;
  let _folders  = [];  // [{ id, name }] cached for the filter dropdown
  let _returnTo = null; // 'dashboard' | 'files'

  function make(tag, text, attrs) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    for (const name of Object.keys(attrs || {})) node.setAttribute(name, attrs[name]);
    return node;
  }

  // ---- Public -----------------------------------------------------------------

  function show() {
    _returnTo = document.getElementById('file-browser').classList.contains('hidden')
      ? 'dashboard' : 'files';

    ['dashboard', 'file-browser', 'account', 'settings'].forEach(function (id) {
      document.getElementById(id).classList.add('hidden');
    });

    const el = document.getElementById('history');
    el.classList.remove('hidden');
    _folderId = 0;
    _beforeId = null;
    _hasMore  = true;
    _render(el);
    _loadFolders().then(function () { _loadPage(true); });
  }

  function hide() {
    document.getElementById('history').classList.add('hidden');
    document.getElementById('history').textContent = '';
    if (_returnTo === 'files') {
      const cur = window.Files.getCurrent();
      window.Files.show(cur.folderId, cur.folderPath, cur.folderName);
    } else {
      window.Dashboard.show();
    }
  }

  window.History = { show, hide };

  // ---- Render scaffold --------------------------------------------------------

  function _render(el) {
    el.className = 'app-view history-view';
    el.textContent = '';

    const card = make('div', undefined, { class: 'card history-card' });

    const header = make('div', undefined, { class: 'view-header history-header' });
    const backBtn = make('button', 'Back', {
      id: 'history-back-btn', class: 'view-back-btn',
    });
    backBtn.addEventListener('click', hide);
    header.appendChild(backBtn);
    header.appendChild(make('h2', 'Activity Log', { class: 'view-title history-title' }));

    const filter = make('select', undefined, {
      id: 'history-folder-filter', class: 'history-folder-filter',
    });
    filter.setAttribute('aria-label', 'Filter by folder');
    filter.appendChild(make('option', 'All folders', { value: '0' }));
    filter.addEventListener('change', function (e) {
      _folderId = Number(e.target.value);
      _beforeId = null;
      _hasMore  = true;
      document.getElementById('history-list').textContent = '';
      _loadPage(true);
    });
    header.appendChild(filter);

    const list = make('ul', undefined, { id: 'history-list', class: 'history-list' });

    const moreWrap = make('div', undefined, {
      id: 'history-load-more-wrap', class: 'history-load-more-wrap hidden',
    });
    const moreBtn = make('button', 'Load more', {
      id: 'history-load-more-btn', class: 'history-load-more-btn',
    });
    moreBtn.addEventListener('click', function () { _loadPage(false); });
    moreWrap.appendChild(moreBtn);

    card.appendChild(header);
    card.appendChild(list);
    card.appendChild(moreWrap);
    el.appendChild(card);

    _renderSkeletons();
  }

  function _renderSkeletons() {
    const ul = document.getElementById('history-list');
    if (!ul) return;
    ul.textContent = '';
    const widths = [55, 70, 60, 80, 50, 65, 72, 45];
    for (let i = 0; i < 8; i++) {
      const li = make('li', undefined, { class: 'history-item skeleton-row list-row grid-span' });
      li.appendChild(make('span', undefined, { class: 'skeleton skeleton-icon' }));
      const line = make('span', undefined, { class: 'skeleton skeleton-line' });
      line.style.maxWidth = widths[i] + '%';
      li.appendChild(line);
      li.appendChild(make('span', undefined, { class: 'skeleton skeleton-short skeleton-right' }));
      ul.appendChild(li);
    }
  }

  // ---- Data loading -----------------------------------------------------------

  async function _loadFolders() {
    try {
      const resp = await window.API.getFolders();
      if (!resp.ok) return;
      const data = await resp.json();
      _folders = (data.folders || []).map(function (f) { return { id: f.id, name: f.name }; });
      const sel = document.getElementById('history-folder-filter');
      if (!sel) return;
      _folders.forEach(function (f) {
        sel.appendChild(make('option', f.name, { value: f.id }));
      });
    } catch (_) {}
  }

  async function _loadPage(reset) {
    if (_loading || (!_hasMore && !reset)) return;
    _loading = true;

    const ul = document.getElementById('history-list');
    const moreWrap = document.getElementById('history-load-more-wrap');
    if (!ul) { _loading = false; return; }

    if (reset) {
      _renderSkeletons();
    }

    try {
      const resp = await window.API.getBackupHistory({
        folderId: _folderId || undefined,
        beforeId: _beforeId || undefined,
        limit:    PAGE_SIZE,
      });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      const items = data.items || [];

      if (reset) ul.textContent = '';

      if (items.length === 0 && _beforeId === null) {
        ul.textContent = '';
        ul.appendChild(_buildEmptyState());
        _hasMore = false;
      } else {
        // The header leads the list only when rows exist.
        if (reset) ul.appendChild(_buildHeaderRow());
        items.forEach(function (item) { ul.appendChild(_buildRow(item)); });
        _hasMore = items.length === PAGE_SIZE;
        if (_hasMore && items.length > 0) {
          _beforeId = items[items.length - 1].version_id;
        }
      }

      if (moreWrap) moreWrap.classList.toggle('hidden', !_hasMore);
    } catch (e) {
      if (reset) ul.textContent = '';
      const err = make('li', 'Could not load activity: ' + e.message,
        { class: 'history-empty list-row grid-span' });
      ul.appendChild(err);
    } finally {
      _loading = false;
    }
  }

  function _buildEmptyState() {
    const empty = make('li', undefined, { class: 'history-empty list-row grid-span' });
    const wrap = make('div', undefined, { class: 'empty-state empty-state--compact' });
    wrap.appendChild(make('div', '📋', { class: 'empty-state-icon' }));
    wrap.appendChild(make('h3', 'No backup activity yet', { class: 'empty-state-title' }));
    wrap.appendChild(make('p', 'Files you back up will appear here.', { class: 'empty-state-body' }));
    empty.appendChild(wrap);
    return empty;
  }

  // ---- Row builder ------------------------------------------------------------

  // The feed carries only version creations; a version that a restore created
  // is marked by restored_from_version_id (docs/api.md, History item). That
  // field is the whole event vocabulary the API offers today.
  function _eventWord(item) {
    return item.restored_from_version_id != null ? 'Restore' : 'Backup';
  }

  // The header row rides the list's shared subgrid tracks, so its labels line
  // up with the row cells. It is appended only when rows exist (see
  // _loadPage): the skeleton, empty and error states show none.
  function _buildHeaderRow() {
    const li = make('li', undefined, { class: 'history-header-row list-row' });
    li.appendChild(make('span', undefined, { class: 'history-head-icon', 'aria-hidden': 'true' }));
    li.appendChild(make('span', 'File', { class: 'history-head-file' }));
    li.appendChild(make('span', 'Event', { class: 'history-head-event' }));
    li.appendChild(make('span', 'Time', { class: 'history-head-time' }));
    li.appendChild(make('span', 'Size', { class: 'history-head-size' }));
    li.appendChild(make('span', 'Version', { class: 'history-head-version' }));
    li.appendChild(make('span', 'Device', { class: 'history-head-device' }));
    return li;
  }

  function _buildRow(item) {
    const li = make('li', undefined, { class: 'history-item list-row' });
    const parts = item.path.split('/');

    const icon = make('span', _fileIcon(parts[parts.length - 1]), { class: 'history-item-icon' });

    const body = make('div', undefined, { class: 'history-item-body' });

    const name = make('span', parts[parts.length - 1], { class: 'history-item-name' });
    name.setAttribute('title', item.path);

    const path = make('span', item.folder_name + (parts.length > 1
      ? ' › ' + parts.slice(0, -1).join(' › ') : ''), { class: 'history-item-path' });

    body.appendChild(name);
    body.appendChild(path);

    const time = make('span', undefined, { class: 'history-item-time' });
    const ts = new Date(item.created_at);
    time.textContent = _relativeTime(ts);
    time.setAttribute('title', ts.toLocaleString());
    // The title stays the absolute date — the toggle reveals it. role +
    // tabindex make the cell a tab stop; the keys share the click's toggle.
    time.setAttribute('role', 'button');
    time.setAttribute('tabindex', '0');
    let showRelative = true;
    const toggleTime = function () {
      showRelative = !showRelative;
      time.textContent = showRelative ? _relativeTime(ts) : ts.toLocaleString();
    };
    time.addEventListener('click', toggleTime);
    time.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleTime(); }
    });

    const size = make('span', _formatSize(item.size), { class: 'history-item-size' });

    const ver = make('span', 'v' + item.version, { class: 'history-item-version' });
    ver.setAttribute('title', item.restored_from_version_id != null
      ? 'This version was created by restoring a previous version'
      : 'Backup version ' + item.version);

    li.appendChild(icon);
    li.appendChild(body);
    li.appendChild(make('span', _eventWord(item), { class: 'history-item-event' }));
    li.appendChild(time);
    li.appendChild(size);
    li.appendChild(ver);
    if (item.device_name) {
      li.appendChild(make('span', item.device_name, {
        class: 'history-item-device', title: 'Device that made this backup',
      }));
    }
    return li;
  }

  // ---- Helpers ----------------------------------------------------------------

  function _relativeTime(date) {
    const diff = Date.now() - date.getTime();
    const s = Math.floor(diff / 1000);
    if (s < 60)  return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60)  return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24)  return h + 'h ago';
    const d = Math.floor(h / 24);
    if (d < 30)  return d + 'd ago';
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function _formatSize(bytes) {
    if (bytes == null) return '—';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }

  function _fileIcon(filename) {
    const ext = (filename.split('.').pop() || '').toLowerCase();
    const map = {
      jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', webp: '🖼️', svg: '🖼️',
      mp4: '🎬', mov: '🎬', avi: '🎬', mkv: '🎬',
      mp3: '🎵', wav: '🎵', flac: '🎵', aac: '🎵',
      pdf: '📕',
      zip: '📦', tar: '📦', gz: '📦', rar: '📦',
      js: '💻', ts: '💻', py: '💻', go: '💻', rs: '💻', java: '💻',
      html: '💻', css: '💻', json: '💻', yaml: '💻', yml: '💻',
      doc: '📃', docx: '📃', xls: '📃', xlsx: '📃', ppt: '📃',
      db: '🗄️', sqlite: '🗄️',
    };
    return map[ext] || '📄';
  }

})();
