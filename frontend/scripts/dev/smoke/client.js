'use strict';

// One flow's view of the running app: the renderer over CDP, the fake server
// over real docs/api.md routes, and the flow's private harness root on disk.

const fs = require('fs');
const path = require('path');
const { evaluate, wait, shot, connect } = require('../cdp');
const { TOKEN } = require('../consts');

class SmokeClient {
  constructor({ root, cdp, apiBaseUrl, debugBaseUrl }) {
    this.root = root;
    this.cdp = cdp;
    this.apiBaseUrl = apiBaseUrl;
    this.debugBaseUrl = debugBaseUrl;
    this.cancelled = false;
  }

  /** Stops a flow that outlived its watchdog, before it touches CDP or HTTP again. */
  cancel() {
    this.cancelled = true;
  }

  checkCancelled() {
    if (this.cancelled) throw new Error('flow cancelled');
  }

  /** Page JS result. Throws with the page exception text. */
  async eval(js) {
    this.checkCancelled();
    return evaluate(this.cdp, js);
  }

  async click(selector) {
    await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('no element: ' + ${JSON.stringify(selector)});
      el.click();
      return true;
    })()`);
  }

  async wait(js, timeoutMs = 10000) {
    this.checkCancelled();
    return wait(this.cdp, js, timeoutMs);
  }

  async shot(name) {
    this.checkCancelled();
    await shot(this.cdp, path.join(this.root, 'shots', name + '.png'));
  }

  /** A server API call. 4xx and 5xx are returned, not thrown. */
  async api(method, apiPath) {
    return this.apiAs(TOKEN, method, apiPath);
  }

  async apiAs(token, method, apiPath) {
    this.checkCancelled();
    const res = await fetch(this.apiBaseUrl + '/backup/api/' + apiPath, {
      method,
      headers: { authorization: 'Bearer ' + token },
    });
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body };
  }

  /**
   * Reloads the page from the top, so that there is no scroll position to restore. The page can
   * have no script context for a moment during a reload, so this polls until the new one answers.
   */
  async reload() {
    await this.eval("window.scrollTo({ top: 0, behavior: 'instant' }); window.__beforeReload = true; true");
    await this.cdp.send('Page.reload');
    const deadline = Date.now() + 10000;
    for (;;) {
      this.checkCancelled();
      try {
        await this.wait('window.__beforeReload === undefined');
        return;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 100)); // poll interval
      }
    }
  }

  async autoConfirm() {
    await this.eval('window.confirm = () => true; true');
  }

  /** The download list is ready when the Download button of its dialog is enabled. */
  async waitDownloadList(timeoutMs = 10000) {
    await this.wait(`(() => {
      const b = document.querySelector('#download-modal .download-confirm-btn');
      return !!b && !b.disabled;
    })()`, timeoutMs);
  }

  /** Clicks the header Download button, then Download in the list dialog. */
  async downloadFromView() {
    await this.click('#download-all-btn');
    await this.waitDownloadList();
    await this.click('#download-modal .download-confirm-btn');
  }

  /** The list of debug targets, one per page and worker. */
  async pageTargets() {
    if (!this.debugBaseUrl) this.fail('no debug base url for page targets');
    try {
      const res = await fetch(this.debugBaseUrl + '/json/list');
      if (!res.ok) return [];
      return await res.json();
    } catch {
      // The debug endpoint is gone with the app; report no targets.
      return [];
    }
  }

  /** Reattaches to a newly opened page after the window was closed or replaced. */
  async reconnect() {
    if (!this.debugBaseUrl) this.fail('no debug base url to reconnect to');
    try {
      if (this.cdp) this.cdp.close();
    } catch {
      // The old socket is already gone.
    }
    this.cdp = await connect(this.debugBaseUrl);
    return this.cdp;
  }

  /** Closes the app window. A missing socket is not a failure. */
  async closeWindow() {
    try {
      // The target can close before it answers, so never wait on it forever.
      await Promise.race([
        this.cdp.send('Page.close').catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    } catch {
      // The target or socket may already be gone; that is the desired end state.
    }
  }

  // ---- DOM helpers -------------------------------------------------------

  /** Page JS for the dashboard card whose data-folder-id is `folderId`. */
  cardJs(folderId) {
    return `Array.from(document.querySelectorAll('.folder-card')).find((card) =>
      card.dataset.folderId === ${JSON.stringify(String(folderId))})`;
  }

  /** Opens the folder view for `folderId` from its own dashboard card. */
  async openFolderCard(folderId) {
    await this.eval(`(() => {
      const card = ${this.cardJs(folderId)};
      if (!card) throw new Error('no folder card: ' + ${JSON.stringify(String(folderId))});
      const btn = card.querySelector('.open-folder-btn');
      if (!btn) throw new Error('no open button in folder card ' + ${JSON.stringify(String(folderId))});
      btn.click();
      return true;
    })()`);
  }

  /** Resolves <root>/files/<relPath>, refusing `..` or an absolute path. */
  filesPath(relPath) {
    return this.localPath('files', relPath);
  }

  /** Resolves a path under one of the flow's local roots, refusing an escape. */
  localPath(rootName, relPath) {
    if (path.isAbsolute(relPath)) throw new Error('path is absolute: ' + relPath);
    const base = path.resolve(this.root, rootName);
    const abs = path.resolve(base, relPath);
    if (abs !== base && !abs.startsWith(base + path.sep)) {
      throw new Error('path escapes the flow ' + rootName + ' dir: ' + relPath);
    }
    return abs;
  }

  /** Resolves <root>/files2/<relPath>, the second linked folder. */
  secondFilesPath(relPath) {
    return this.localPath('files2', relPath);
  }

  readLocal(relPath) {
    return this.readLocalAt('files', relPath);
  }

  readLocalAt(rootName, relPath) {
    try {
      return fs.readFileSync(this.localPath(rootName, relPath));
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR' || err.code === 'ENOTDIR') return null;
      throw err;
    }
  }

  readSecondLocal(relPath) {
    return this.readLocalAt('files2', relPath);
  }

  localExists(relPath) {
    return fs.existsSync(this.filesPath(relPath));
  }

  writeLocal(relPath, data) {
    this.writeLocalAt('files', relPath, data);
  }

  writeLocalAt(rootName, relPath, data) {
    const abs = this.localPath(rootName, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }

  /** Writes a file in the second linked folder's local dir. */
  writeSecondLocal(relPath, data) {
    this.writeLocalAt('files2', relPath, data);
  }

  /** Deletes <root>/files/<relPath>; fails clearly when it was not there. */
  removeLocal(relPath) {
    const abs = this.filesPath(relPath);
    try {
      fs.unlinkSync(abs);
    } catch (err) {
      throw new Error('could not remove local file ' + relPath + ': '
        + (err && err.code ? err.code : err && err.message ? err.message : err));
    }
  }

  /** Parsed <root>/userdata/index/<id>.json, or null when missing. */
  index(folderId) {
    try {
      return JSON.parse(fs.readFileSync(
        path.join(this.root, 'userdata', 'index', folderId + '.json'), 'utf8',
      ));
    } catch {
      return null;
    }
  }

  fail(message) {
    throw new Error(message);
  }

  // ---- Folders -----------------------------------------------------------

  /** The id of the one folder with this name; fails on missing or duplicate. */
  async folderIdByName(name) {
    if (!this.foldersCache) {
      const res = await this.api('GET', 'folders');
      this.foldersCache = (res.body && res.body.folders) || [];
    }
    const found = this.foldersCache.filter((folder) => folder.name === name);
    if (found.length === 0) {
      this.fail('no folder named ' + JSON.stringify(name) + ' on the fake server');
    }
    if (found.length > 1) {
      this.fail('expected one folder named ' + JSON.stringify(name) + ', found ' + found.length);
    }
    return found[0].id;
  }

  /** Id of the seeded Documents folder; the second folder no longer confuses it. */
  async folderId() {
    return this.folderIdByName('Documents');
  }

  /** Id of the seeded second folder, Projects. */
  async secondFolderId() {
    return this.folderIdByName('Projects');
  }

  /** Id of the third seeded folder, Notebook (only with HARNESS_THIRD_FOLDER=1). */
  async thirdFolderId() {
    return this.folderIdByName('Notebook');
  }

  /** GET one file's metadata; the path is encoded, the response is not judged. */
  async fileResponse(folderId, name) {
    return this.api('GET', 'folders/' + folderId + '/file?path=' + encodeURIComponent(name));
  }

  /** The folder's row from GET folders; fails when the server does not list it. */
  async folder(folderId) {
    const res = await this.api('GET', 'folders');
    if (res.status !== 200) this.fail('GET folders answered ' + res.status);
    const found = (res.body && res.body.folders || []).find((f) => f.id === folderId);
    if (!found) this.fail('folder ' + folderId + ' is not on the server');
    return found;
  }

  /** The version whose public number is `number`; fails when the file lacks it. */
  async versionByNumber(folderId, name, number) {
    const res = await this.fileResponse(folderId, name);
    if (res.status !== 200) this.fail('GET ' + name + ' answered ' + res.status);
    const found = ((res.body && res.body.versions) || []).find((v) => v.version === number);
    if (!found) this.fail(name + ' has no v' + number + ' on the server');
    return found;
  }

  /** Page JS for the row whose .file-name text is exactly `name`. */
  rowJs(name) {
    return `Array.from(document.querySelectorAll('#file-list li.file-item')).find((li) => {
      const el = li.querySelector('.file-name');
      return el && el.textContent === ${JSON.stringify(name)};
    })`;
  }

  async waitRow(name, timeoutMs = 10000) {
    await this.wait(`!!(${this.rowJs(name)})`, timeoutMs);
  }

  async waitRowClass(name, cls, timeoutMs = 10000) {
    await this.wait(`(${this.rowJs(name)}) && (${this.rowJs(name)}).classList.contains(${JSON.stringify(cls)})`, timeoutMs);
  }

  async waitRowStatus(name, statusCls, timeoutMs = 10000) {
    await this.wait(`(${this.rowJs(name)}) && (${this.rowJs(name)}).querySelector('.backup-status.${statusCls}')`, timeoutMs);
  }

  /** Waits for the row's status word (.file-status-text) to read exactly
   *  `text`, visible and unclipped. Nested rows live in a sibling
   *  ul.tree-children, not inside the row li, so querySelector finds the
   *  row's own word. A hidden row (getClientRects empty) or a word cut off by
   *  its fixed track (scrollWidth > clientWidth + 1) fails the poll. */
  async waitRowStatusText(name, text, timeoutMs = 10000) {
    await this.wait(`(() => {
      const row = ${this.rowJs(name)};
      if (!row) return false;
      const el = row.querySelector('.file-status-text');
      if (!el || el.textContent !== ${JSON.stringify(text)}) return false;
      if (el.getClientRects().length === 0) return false;
      return el.scrollWidth <= el.clientWidth + 1;
    })()`, timeoutMs);
  }

  async clickRowButton(fileName, buttonSelector) {
    await this.clickInRow(this.rowJs(fileName), fileName, 'row', buttonSelector);
  }

  /** Page JS for the version-history row whose badge text is exactly `label`. */
  versionRowJs(label) {
    return `Array.from(document.querySelectorAll('#metadata-modal .backup-history-item'))
      .find((li) => {
        const badge = li.querySelector('.version-badge');
        return badge && badge.textContent === ${JSON.stringify(label)};
      })`;
  }

  /** Page JS for the activity row whose file name reads exactly `name` and,
   *  with `versionLabel` (e.g. 'v3'), whose version badge reads exactly that.
   *  Omit `versionLabel` to match the first (newest) row of that name. */
  historyRowJs(name, versionLabel) {
    const versionCheck = versionLabel
      ? `const v = li.querySelector('.history-item-version');
         if (!v || v.textContent !== ${JSON.stringify(versionLabel)}) return false;`
      : '';
    return `Array.from(document.querySelectorAll('#history-list .history-item')).find((li) => {
      const n = li.querySelector('.history-item-name');
      if (!n || n.textContent !== ${JSON.stringify(name)}) return false;
      ${versionCheck}
      return true;
    })`;
  }

  /** Clicks `buttonSelector` inside the version-history row whose badge reads `label`. */
  async clickVersionButton(label, buttonSelector) {
    await this.clickInRow(this.versionRowJs(label), label, 'version row', buttonSelector);
  }

  /** Clicks `buttonSelector` inside the element `rowJs` resolves to. */
  async clickInRow(rowJs, label, what, buttonSelector) {
    await this.eval(`(() => {
      const row = ${rowJs};
      if (!row) throw new Error('no ' + ${JSON.stringify(what)} + ': ' + ${JSON.stringify(label)});
      const btn = row.querySelector(${JSON.stringify(buttonSelector)});
      if (!btn) throw new Error('no button ' + ${JSON.stringify(buttonSelector)} + ' in ' + ${JSON.stringify(what)} + ' ' + ${JSON.stringify(label)});
      btn.click();
      return true;
    })()`);
  }

  async openRowMenu(fileName) {
    await this.eval(`(() => {
      const row = ${this.rowJs(fileName)};
      if (!row) throw new Error('no row: ' + ${JSON.stringify(fileName)});
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: r.left + 4, clientY: r.top + 4,
      }));
      return true;
    })()`);
  }

  async menuClick(itemText) {
    await this.eval(`(() => {
      const menu = document.getElementById('file-context-menu');
      if (!menu) throw new Error('no context menu');
      const item = Array.from(menu.querySelectorAll('button'))
        .find((b) => b.textContent.trim() === ${JSON.stringify(itemText)});
      if (!item) throw new Error('no menu item: ' + ${JSON.stringify(itemText)});
      item.click();
      return true;
    })()`);
  }

  async waitToast(text, timeoutMs = 5000) {
    await this.wait(
      `Array.from(document.querySelectorAll('#toast-container .toast'))
        .some((el) => el.textContent.includes(${JSON.stringify(text)}))`,
      timeoutMs,
    );
  }

  /** A real key event to the focused element through CDP's Input domain —
   *  the renderer's keydown listeners and the browser's default activation
   *  both see it (verified on this harness, 2026-12-09). `key` is 'Enter',
   *  'Escape' or ' '. */
  async pressKey(key) {
    this.checkCancelled();
    const KEYS = {
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
      Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' },
    };
    const k = KEYS[key];
    if (!k) throw new Error('pressKey: unsupported key ' + JSON.stringify(key));
    await this.cdp.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', modifiers: 0, ...k });
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: 0,
      key: k.key, code: k.code,
      windowsVirtualKeyCode: k.windowsVirtualKeyCode, nativeVirtualKeyCode: k.nativeVirtualKeyCode,
    });
    return true;
  }

  /** Focuses the element `js` resolves to and asserts keyboard focus took:
   *  activeElement, :focus-visible, and the DR-16 ring (2px solid outline).
   *  A detached or unrendered element fails on its own message, before the
   *  tabindex hint, so a stale query is not mistaken for a lost focus.
   *  Runs inside a user-gesture eval, where script focus matches
   *  :focus-visible (verified on this harness). */
  async focusKeyboardControl(js, what) {
    this.checkCancelled();
    const state = await this.eval(`(() => {
      const el = ${js};
      if (!el) throw new Error('no ' + ${JSON.stringify(what)});
      el.focus();
      const cs = getComputedStyle(el);
      return {
        active: document.activeElement === el,
        focusVisible: el.matches(':focus-visible'),
        outline: cs.outlineStyle + ' ' + cs.outlineWidth,
        connected: el.isConnected,
        rects: el.getClientRects().length,
      };
    })()`);
    if (!state.connected) this.fail(what + ' is detached from the document');
    if (state.rects === 0) this.fail(what + ' is not rendered (no client rects)');
    if (!state.active) this.fail(what + ' did not take focus (tabindex missing?)');
    if (!state.focusVisible) this.fail(what + ' is focused but :focus-visible does not match');
    if (state.outline !== 'solid 2px') {
      this.fail(what + ' keyboard ring is ' + JSON.stringify(state.outline) + ', expected "solid 2px"');
    }
    return true;
  }

  /** The raw ipc envelope from window.electronAPI.getAppState(). */
  async getAppState() {
    return this.eval('window.electronAPI.getAppState()');
  }

  /** The raw ipc envelope from window.electronAPI.getSchedulerState(). */
  async getSchedulerState() {
    return this.eval('window.electronAPI.getSchedulerState()');
  }

  /**
   * Node-side poll: calls `check` every 200 ms until it returns a truthy value.
   * Use it when the state is not in the page (server or disk).
   */
  async waitFor(check, what, timeoutMs = 20000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('timed out waiting for ' + what);
  }

  /**
   * The index for the folder must exist and hold the file's entry, then its
   * pendingRestore key must be absent. A missing index would pass vacuously.
   */
  async waitIndexNoPending(folderId, relPath, timeoutMs = 10000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const index = this.index(folderId);
      if (index && index.entries && index.entries[relPath] && index.pendingRestore
        && !Object.prototype.hasOwnProperty.call(index.pendingRestore, relPath)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('timed out waiting for index pendingRestore[' + relPath + '] to clear');
  }

  /** Like waitIndexNoPending, but waits for the marker to be present and returns it. */
  async waitIndexPending(folderId, relPath, timeoutMs = 10000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const index = this.index(folderId);
      if (index && index.entries && index.entries[relPath] && index.pendingRestore
        && Object.prototype.hasOwnProperty.call(index.pendingRestore, relPath)) {
        return index.pendingRestore[relPath];
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('timed out waiting for index pendingRestore[' + relPath + ']');
  }

  /** Writes the fake server's per-flow failure rules. Re-read on every request. */
  writeScenario(rules) {
    const file = path.join(this.root, 'scenario.json');
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ rules }));
    fs.renameSync(tmp, file);
    // A new scenario starts without the old markers.
    for (const suffix of ['.hit', '.closed', '.release']) fs.rmSync(file + suffix, { force: true });
  }

  /** True once the fake server applied a rule (for a delay, the body was read). */
  scenarioHit() {
    return fs.existsSync(path.join(this.root, 'scenario.json.hit'));
  }

  /** Drops the scenario file, so the fake server serves normally again. */
  clearScenario() {
    for (const suffix of ['', '.hit', '.closed', '.release']) {
      fs.rmSync(path.join(this.root, 'scenario.json' + suffix), { force: true });
    }
  }

  /** How many stalled downloads the client closed before their end (a `stall` rule). */
  scenarioClosed() {
    try {
      return Number(fs.readFileSync(path.join(this.root, 'scenario.json.closed'), 'utf8')) || 0;
    } catch {
      return 0;
    }
  }

  /** Lets every stalled download send the rest of its body. */
  releaseScenario() {
    fs.writeFileSync(path.join(this.root, 'scenario.json.release'), String(Date.now()));
  }

  /** Puts a file on the fake server through the real PUT route, with no local copy. */
  async putServerFile(folderId, relPath, data, { mtimeMs } = {}) {
    this.checkCancelled();
    const body = Buffer.from(data);
    const headers = {
      authorization: 'Bearer ' + TOKEN,
      'x-checksum-sha256': require('../sha256')(body),
      'x-file-size': String(body.length),
    };
    if (mtimeMs !== undefined) headers['x-mtime-ms'] = String(mtimeMs);
    const res = await fetch(
      this.apiBaseUrl + '/backup/api/folders/' + folderId + '/file/content?path=' + encodeURIComponent(relPath),
      {
        method: 'PUT',
        headers,
        body,
      },
    );
    if (res.status !== 200) this.fail('PUT ' + relPath + ' answered ' + res.status);
  }

  /** Creates <root>/files/<relPath> as a directory (and any parents). */
  mkdirLocal(relPath) {
    fs.mkdirSync(this.filesPath(relPath), { recursive: true });
  }

  /** Names in <root>/files/<relPath>, sorted, or null when the dir is absent. */
  listLocalDir(relPath) {
    try {
      return fs.readdirSync(this.filesPath(relPath)).sort();
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    }
  }

  /**
   * Opens `fileName`'s version history (if it is not already open) and clicks
   * Restore on version `versionNo`. Keeps an open modal intact so a flow can
   * change the server between opening the list and clicking restore.
   */
  async clickVersionRestore(fileName, versionNo) {
    const open = await this.eval(
      `!!document.querySelector('#metadata-modal .backup-history-item')`,
    );
    if (!open) {
      await this.clickRowButton(fileName, '.file-info-btn');
      await this.wait("document.querySelector('#metadata-modal .backup-history-item')");
    }
    await this.clickVersionButton('v' + versionNo, '.version-restore-btn');
  }
}

module.exports = { SmokeClient };
