/**
 * API layer — one function per backend endpoint.
 *
 * This is the only file that knows URL strings.
 * All functions return a raw fetch Response so callers can check .ok and call .json().
 * UI modules never call APIClient directly — they go through this layer.
 */

'use strict';

(function () {

  const _mod = (typeof require !== 'undefined' && typeof module !== 'undefined')
    ? require('./api-client')
    : null;
  const APIClient = _mod ? _mod.APIClient : window.APIClient;

  const API = {

    // ---- Session ----

    fetchSession() {
      return APIClient.request('/api/session');
    },

    // ---- Auth ----

    login(email, password) {
      return APIClient.post('/api/auth/login', { email, password });
    },

    register(email, password) {
      return APIClient.post('/api/auth/register', { email, password });
    },

    logout() {
      return APIClient.post('/api/auth/logout', {});
    },

    // ---- Folders ----

    /** Returns { folders: [...FolderStats] } */
    getFolders() {
      return APIClient.request('/api/folders');
    },

    /** Creates a new watched folder. Body: { path, name? }. Returns FolderResponse. */
    addFolder(path, name) {
      const body = { path };
      if (name !== undefined && name !== '') body.name = name;
      return APIClient.request('/api/folders', { method: 'POST', body: JSON.stringify(body) });
    },

    /** Deletes a folder and all its backups. */
    removeFolder(id) {
      return APIClient.request('/api/folders/' + id, { method: 'DELETE' });
    },

    /** Renames a folder. Body: { name }. Returns updated FolderResponse. */
    renameFolder(id, name) {
      return APIClient.request('/api/folders/' + id, {
        method: 'PUT',
        body: JSON.stringify({ name }),
      });
    },

    // ---- Account management ----

    /** Change the authenticated user's email. Requires current password. */
    changeEmail(newEmail, currentPassword) {
      return APIClient.request('/api/account/email', {
        method: 'PUT',
        body: JSON.stringify({ new_email: newEmail, current_password: currentPassword }),
      });
    },

    /** Change the authenticated user's password. Requires current password. Revokes all sessions. */
    changePassword(currentPassword, newPassword) {
      return APIClient.request('/api/account/password', {
        method: 'PUT',
        body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
      });
    },

    /** Permanently delete the account and all its data. Requires current password. */
    deleteAccount(currentPassword) {
      return APIClient.request('/api/account', {
        method: 'DELETE',
        body: JSON.stringify({ current_password: currentPassword }),
      });
    },

    // ---- Per-folder files ----

    /** Returns { files: [...] } for the given folder. */
    getFolderFiles(id) {
      return APIClient.request('/api/folders/' + id + '/files');
    },

    /**
     * Atomically replaces the stored file list for a folder.
     * @param {number} id
     * @param {Array<{name, relative_path, is_directory, size, modified_ms}>} files
     */
    syncFolderFiles(id, files) {
      return APIClient.put('/api/folders/' + id + '/sync', { files });
    },

    // ---- Per-folder backups ----

    /** Returns { backups: [...] } for the given folder. */
    getFolderBackups(id) {
      return APIClient.request('/api/folders/' + id + '/backups');
    },

    /**
     * Download a backed-up file from a specific folder.
     * Returns a raw Response with the binary body.
     * @param {number} id           - folder ID
     * @param {string} relativePath - e.g. "photos/2024/img.jpg"
     */
    downloadFromFolder(id, relativePath) {
      const encoded = relativePath.split('/').map(encodeURIComponent).join('/');
      return APIClient.request('/api/folders/' + id + '/backup/' + encoded);
    },

    /**
     * List all preserved versions for a specific file.
     * @param {number} folderId
     * @param {string} relativePath
     */
    getFileVersions(folderId, relativePath) {
      const encoded = encodeURIComponent(relativePath);
      return APIClient.request('/api/folders/' + folderId + '/versions?path=' + encoded);
    },

    /**
     * Download a specific version by its version-row ID.
     * Returns a raw Response with the binary body.
     * @param {number} folderId
     * @param {number} versionId
     */
    downloadFileVersion(folderId, versionId) {
      return APIClient.request('/api/folders/' + folderId + '/versions/' + versionId);
    },

    /**
     * Delete the cloud backup (all versions) for a single file.
     * @param {number} folderId
     * @param {string} relativePath
     */
    deleteFileBackup(folderId, relativePath) {
      const encoded = relativePath.split('/').map(encodeURIComponent).join('/');
      return APIClient.request('/api/folders/' + folderId + '/backup/' + encoded, { method: 'DELETE' });
    },

    /**
     * Fetch paginated backup history across all folders, or scoped to one folder.
     * @param {{ folderId?: number, limit?: number, offset?: number }} opts
     */
    getBackupHistory(opts) {
      const params = new URLSearchParams();
      if (opts && opts.folderId) params.set('folder_id', opts.folderId);
      if (opts && opts.limit)    params.set('limit',     opts.limit);
      if (opts && opts.offset)   params.set('offset',    opts.offset);
      const qs = params.toString();
      return APIClient.request('/api/history' + (qs ? '?' + qs : ''));
    },
  };

  if (typeof module !== 'undefined') {
    module.exports = { API };
  } else if (typeof window !== 'undefined') {
    window.API = API;
  }

})();
