/**
 * API layer — one function per backend endpoint.
 *
 * This is the only file that knows URL strings.
 * Every function returns the APIClient.request result: { ok, status, json() }.
 * UI modules go through this layer, never through APIClient directly.
 */

'use strict';

(function () {

  const _mod = (typeof require !== 'undefined' && typeof module !== 'undefined')
    ? require('./api-client')
    : null;
  const APIClient = _mod ? _mod.APIClient : window.APIClient;

  const BASE = '/backup/api';

  const API = {

    // ---- Session and devices ----

    fetchSession() {
      return APIClient.request(BASE + '/session');
    },

    getDevices() {
      return APIClient.request(BASE + '/devices');
    },

    revokeDevice(id) {
      return APIClient.request(BASE + '/devices/' + encodeURIComponent(id), { method: 'DELETE' });
    },

    // ---- Account ----

    /** Server-side delete: moves every live folder of the account to the
     *  server bin. The confirm word is part of the route contract and the
     *  server enforces it; the caller passes what the user typed. */
    deleteAccountData(confirm) {
      return APIClient.request(BASE + '/account/data', {
        method: 'DELETE',
        body: { confirm },
      });
    },

    // ---- Folders ----

    getFolders() {
      return APIClient.request(BASE + '/folders');
    },

    addFolder(name) {
      return APIClient.request(BASE + '/folders', { method: 'POST', body: { name } });
    },

    renameFolder(id, name) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: { name },
      });
    },

    deleteFolder(id, confirmName) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id), {
        method: 'DELETE',
        body: { confirm_name: confirmName },
      });
    },

    // ---- Files in a folder ----

    getTree(id, dir = '') {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id)
        + '/tree?dir=' + encodeURIComponent(dir));
    },

    listFiles(id, after = '') {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id)
        + '/files?after=' + encodeURIComponent(after));
    },

    search(id, q) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id)
        + '/search?q=' + encodeURIComponent(q));
    },

    getFile(id, path) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id)
        + '/file?path=' + encodeURIComponent(path));
    },

    deleteFile(id, path) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id)
        + '/file?path=' + encodeURIComponent(path), { method: 'DELETE' });
    },

    deleteVersion(id, versionId) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id)
        + '/versions/' + encodeURIComponent(versionId), { method: 'DELETE' });
    },

    // ---- Exclusions ----

    /** GET  /backup/api/folders/{id}/exclusions */
    getExclusions(id) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id) + '/exclusions');
    },

    /** PUT  /backup/api/folders/{id}/exclusions with body {patterns} */
    putExclusions(id, patterns) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id) + '/exclusions', {
        method: 'PUT',
        body: { patterns },
      });
    },

    /** DELETE /backup/api/folders/{id}/exclusions */
    deleteExclusions(id) {
      return APIClient.request(BASE + '/folders/' + encodeURIComponent(id) + '/exclusions', {
        method: 'DELETE',
      });
    },

    // ---- History ----

    /** Query keys are added only when the option is set. */
    getBackupHistory({ folderId, beforeId, limit } = {}) {
      const params = [];
      if (folderId !== undefined) params.push('folder_id=' + encodeURIComponent(folderId));
      if (beforeId !== undefined) params.push('before_id=' + encodeURIComponent(beforeId));
      if (limit !== undefined) params.push('limit=' + encodeURIComponent(limit));
      const qs = params.length ? '?' + params.join('&') : '';
      return APIClient.request(BASE + '/history' + qs);
    },

    // ---- Phone import ----

    getImportStatus() {
      return APIClient.request(BASE + '/import');
    },

    startImport() {
      return APIClient.request(BASE + '/import', { method: 'POST' });
    },
  };

  if (typeof module !== 'undefined') {
    module.exports = { API };
  } else if (typeof window !== 'undefined') {
    window.API = API;
  }

})();
