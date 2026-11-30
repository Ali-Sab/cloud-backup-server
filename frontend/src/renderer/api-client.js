/**
 * API client for Cloud Backup Server.
 *
 * Provides:
 *   - APIClient        — sends requests through the main process bridge
 *   - AuthExpiredError — the session is no longer signed in
 *   - ApiError         — a failed call, with the code from the main process
 *   - escapeHtml       — XSS-safe HTML escaping (shared utility)
 *
 * The page sends no requests itself. The main process makes every request and
 * holds the token.
 */

'use strict';

/** XSS-safe HTML escaping. Canonical definition — shared by other modules. */
function escapeHtml(str) {
  const div = document.createElement('div');
  div.appendChild(document.createTextNode(String(str)));
  return div.innerHTML;
}

class AuthExpiredError extends Error {
  constructor() {
    super('Session expired — please sign in again');
    this.name = 'AuthExpiredError';
  }
}

/** Thrown for a failed API call that has a code from the main process. */
class ApiError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ApiError';
    this.code = code;
  }
}

const AUTH_CHECK_MESSAGE = 'The server cannot check your sign-in right now. Try again later.';

// ---- APIClient -----------------------------------------------------------

const APIClient = {
  /**
   * Make a request through the main process. Resolves for any HTTP status
   * except the auth cases, which throw.
   */
  async request(path, { method = 'GET', body } = {}) {
    const msg = body === undefined ? { method, path } : { method, path, body };
    const r = await window.electronAPI.apiRequest(msg);
    if (!r.ok) {
      if (r.error.code === 'signed_out') throw new AuthExpiredError();
      throw new ApiError(r.error.code);
    }
    const { status, body: data } = r.data;
    if (status === 401) throw new AuthExpiredError();
    if (status === 503 && data && data.error === 'auth_check_unavailable') {
      throw new Error('auth_check_unavailable');
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => data,
    };
  },
};

// ---- Exports -------------------------------------------------------------

if (typeof module !== 'undefined') {
  module.exports = { APIClient, AuthExpiredError, ApiError, escapeHtml, AUTH_CHECK_MESSAGE };
} else if (typeof window !== 'undefined') {
  window.APIClient = APIClient;
  window.AuthExpiredError = AuthExpiredError;
  window.escapeHtml = escapeHtml;
  window.ApiError = ApiError;
  window.AUTH_CHECK_MESSAGE = AUTH_CHECK_MESSAGE;
}
