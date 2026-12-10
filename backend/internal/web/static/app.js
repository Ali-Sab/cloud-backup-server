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
  var steppedBy = null;  // id of the step button that opens the next photo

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

  function clearView() {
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

  function photoPaths(dir, entries) {
    return entries.filter(function (e) {
      return e.type === 'file' && isPhotoName(e.name);
    }).map(function (e) {
      return dir === '' ? e.name : dir + '/' + e.name;
    });
  }

  function fileHash(id, path) {
    return '#/f/' + id + '/file?path=' + encodeURIComponent(path);
  }

  function previewURL(id, path, versionID) {
    return '/backup/api/folders/' + id + '/file/preview?path=' + encodeURIComponent(path) + '&version_id=' + versionID;
  }

  // A browser that cannot show HEIC skips the source element and loads this empty image,
  // which fails. So the browser does not download the photo.
  var noHEIC = 'data:,';

  function showPhoto(box, src, alt, heic, onLoad) {
    box.textContent = '';
    var status = addText(box, 'Loading photo…', 'p', 'meta');
    var img = el('img');
    img.className = 'photo';
    img.alt = alt;
    img.addEventListener('load', function () {
      status.remove();
      onLoad();
    });
    img.addEventListener('error', function () {
      var unsupported = img.currentSrc === noHEIC;
      box.textContent = '';
      box.classList.add('failed');
      if (unsupported) {
        addText(box, 'This browser cannot show HEIC photos. Use Download to get the file.', 'p', 'meta photo-unsupported');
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

  function stepButton(buttonID, text, id, path) {
    var button = el('button');
    button.type = 'button';
    button.id = buttonID;
    button.textContent = text;
    button.disabled = path === undefined;
    button.addEventListener('click', function () {
      steppedBy = buttonID;
      // replace, so that Back returns to the list and not through every photo.
      location.replace(fileHash(id, path));
    });
    return button;
  }

  function renderPhotoNav(row, id, filePath, paths, focusID) {
    var i = paths.indexOf(filePath);
    if (i < 0 || paths.length < 2) {
      return;
    }
    row.appendChild(stepButton('photo-prev', 'Previous', id, paths[i - 1]));
    addText(row, 'Photo ' + (i + 1) + ' of ' + paths.length, 'span', 'meta');
    row.appendChild(stepButton('photo-next', 'Next', id, paths[i + 1]));
    if (focusID !== null) {
      var target = row.querySelector('#' + focusID);
      if (target.disabled) {
        // A disabled button cannot take focus. Use the other step button.
        target = row.querySelector(focusID === 'photo-prev' ? '#photo-next' : '#photo-prev');
      }
      target.focus({preventScroll: true});
    }
  }

  function loadPhotoNav(token, row, id, filePath, focusID) {
    var dir = parentDir(filePath);
    if (siblings !== null && siblings.id === id && siblings.dir === dir && siblings.paths.indexOf(filePath) >= 0) {
      renderPhotoNav(row, id, filePath, siblings.paths, focusID);
      return;
    }
    api('GET', '/folders/' + id + '/tree?dir=' + encodeURIComponent(dir)).then(function (tree) {
      if (token !== routeToken) {
        return;
      }
      siblings = {id: id, dir: dir, paths: photoPaths(dir, tree.entries || [])};
      renderPhotoNav(row, id, filePath, siblings.paths, focusID);
    }).catch(function () {
      // The photo still shows without the step buttons.
    });
  }

  var stillOnComputerWarning = 'This file was on a computer at the last backup. A computer that still has it copies it back on its next backup, and the binned copy stays in the bin. Delete it on that computer too if you do not want it.';

  function showError(container, err) {
    if (err && err.signedOut) {
      return;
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
  function setSignedIn(on) {
    nav.hidden = !on;
  }

  function api(method, path, body) {
    return fetch('/backup/api' + path, {
      method: method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : {'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body)
    }).catch(function () {
      var err = new Error('network');
      err.status = 0;
      throw err;
    }).then(function (res) {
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
    view.textContent = '';
    var p = el('p');
    p.textContent = 'You are signed out.';
    view.appendChild(p);
    view.appendChild(link('/backup/oauth/start', 'Sign in'));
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

      if (opts.input) {
        row.hidden = false;
        input.value = opts.value || '';
      } else {
        row.hidden = true;
        input.value = '';
      }
      okButton.textContent = opts.okLabel || 'Confirm';

      function finish(result) {
        dialogOpen = false;
        okButton.removeEventListener('click', onOk);
        cancelButton.removeEventListener('click', onCancel);
        dlg.removeEventListener('cancel', onCancel);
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

  function ask(opts) {
    var expected = opts.expected;
    return askDialog({
      message: opts.message,
      warn: opts.warn,
      input: typeof expected === 'string',
      value: '',
      okLabel: opts.okLabel,
      confirm: function (value) {
        if (typeof expected === 'string') {
          return value === expected;
        }
        return true;
      }
    }).then(function (result) {
      return result.ok;
    });
  }

  function askRename(currentName) {
    return askDialog({
      message: 'Rename folder',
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
    var m = /^#\/f\/(\d+)$/.exec(path);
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
      viewFile(token, m[1], filePath);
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
      folders.forEach(function (f) {
        var row = el('div');
        row.className = 'row';
        var name = link('#/f/' + f.id + '?dir=', f.name);
        name.className = 'name';
        row.appendChild(name);
        addText(row, 'Files: ' + f.file_count, 'span', 'meta');
        addText(row, 'Size: ' + fmtBytes(f.total_bytes), 'span', 'meta');
        addText(row, 'Last backup: ' + fmtDate(f.last_backup_at), 'span', 'meta');
        if (f.missing_count > 0) {
          addText(row, 'missing: ' + f.missing_count, 'span', 'badge');
        }
        view.appendChild(row);
      });
    }).catch(function (err) {
      if (token !== routeToken) {
        return;
      }
      showError(view, err);
    });
  }

  function breadcrumb(id, dir) {
    var nav = el('div');
    nav.className = 'breadcrumb';
    nav.appendChild(link('#/f/' + id + '?dir=', 'root'));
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

  function renderTree(token, id, dir, folder, tree) {
    view.appendChild(breadcrumb(id, dir));
    var heading = el('h2');
    heading.textContent = folder.name;
    view.appendChild(heading);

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

    var entries = tree.entries || [];
    if (entries.length === 0) {
      addText(view, 'This folder is empty.', 'p', 'meta');
    }
    var lastRow = null;
    entries.forEach(function (entry) {
      var full = dir === '' ? entry.name : dir + '/' + entry.name;
      var row = el('div');
      row.className = 'row';
      if (entry.type === 'dir') {
        row.appendChild(link('#/f/' + id + '?dir=' + encodeURIComponent(full), entry.name));
        if (entry.missing_since !== null && entry.missing_since !== undefined) {
          addText(row, 'missing', 'span', 'badge');
        }
      } else {
        row.appendChild(link(fileHash(id, full), entry.name));
        if (lastFile !== null && lastFile.id === id && lastFile.path === full) {
          lastRow = row;
        }
        if (entry.file) {
          addText(row, fmtBytes(entry.file.current.size), 'span', 'meta');
          if (entry.file.missing_since !== null && entry.file.missing_since !== undefined) {
            addText(row, 'missing', 'span', 'badge');
          }
        }
      }
      view.appendChild(row);
    });

    if (tree.truncated) {
      addText(view, 'The list is truncated.', 'p', 'meta');
    }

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
      ask({
        message: 'This moves the folder and all its files to the bin.',
        warn: ['Type the folder name to confirm.'],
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

    siblings = {id: id, dir: dir, paths: photoPaths(dir, entries)};
    lastFile = null;
    if (lastRow !== null) {
      lastRow.scrollIntoView({block: 'center'});
    }
  }

  function viewTree(token, id, dir) {
    clearView();
    api('GET', '/folders').then(function (data) {
      if (token !== routeToken) {
        return;
      }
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
      return api('GET', '/folders/' + id + '/tree?dir=' + encodeURIComponent(dir)).then(function (tree) {
        if (token !== routeToken) {
          return;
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

  function viewFile(token, id, filePath) {
    var stepped = steppedBy;
    steppedBy = null;
    clearView();
    api('GET', '/folders/' + id + '/file?path=' + encodeURIComponent(filePath)).then(function (data) {
      if (token !== routeToken) {
        return;
      }
      var file = data.file;
      var versions = data.versions || [];
      var parent = parentDir(file.path);

      view.appendChild(link('#/f/' + id + '?dir=' + encodeURIComponent(parent), 'Back'));

      var heading = el('h2');
      heading.textContent = file.path;
      view.appendChild(heading);

      var current = file.current;
      addText(
        view,
        'Version ' + current.version + ' \u2014 ' + fmtDate(current.created_at) + ' \u2014 ' + fmtBytes(current.size) + ' \u2014 ' + current.device_name,
        'p',
        'meta'
      );

      if (file.missing_since !== null && file.missing_since !== undefined) {
        addText(view, 'Not seen by a backup since ' + fmtDate(file.missing_since) + '.', 'p', 'meta');
      }

      lastFile = {id: id, path: file.path};
      if (isPhotoName(file.path)) {
        var photoNav = el('div');
        photoNav.className = 'photo-nav';
        view.appendChild(photoNav);
        var photoBox = el('div');
        photoBox.className = 'photo-box';
        view.appendChild(photoBox);
        showPhoto(photoBox, previewURL(id, file.path, current.id), file.path, isHEICName(file.path), function () {
          if (stepped !== null) {
            photoNav.scrollIntoView({block: 'start'});
          }
        });
        loadPhotoNav(token, photoNav, id, file.path, stepped);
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
          deleteVersion(token, id, file, versions, v, parent);
        });
        row.appendChild(deleteVersionButton);
        view.appendChild(row);
      });

      deleteFileButton.addEventListener('click', function () {
        var warns = [];
        if (file.missing_since === null || file.missing_since === undefined) {
          warns.push(stillOnComputerWarning);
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
            navigate('#/f/' + id + '?dir=' + encodeURIComponent(parent));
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
    });
  }

  function deleteVersion(token, id, file, versions, v, parent) {
    var warns = [];
    if (versions.length === 1) {
      warns.push('This is the only remaining version. The whole file goes to the bin.');
    }
    if (file.current.id === v.id && (file.missing_since === null || file.missing_since === undefined)) {
      warns.push(stillOnComputerWarning);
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
          navigate('#/f/' + id + '?dir=' + encodeURIComponent(parent));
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
      row.className = 'row';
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
          warn: ['Type DELETE ALL to confirm.'],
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
          warn: ['Type EMPTY BIN to confirm.'],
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
      viewSignIn();
    }).catch(function () {
      viewSignIn();
    });
  });

  window.addEventListener('hashchange', route);
  route();
})();
