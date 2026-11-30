'use strict';

class EngineError extends Error {
  /**
   * codes: invalid_argument | not_linked | folder_in_bin | folder_deleted | signed_out |
   *   auth_unavailable | server_unavailable | outside_root | symlink_target | root_unavailable |
   *   invalid_local_name | unsupported_path | local_missing | local_not_file | read_failed |
   *   changed_during_read | local_changed | file_not_found | version_not_found | preserve_failed |
   *   upload_failed | download_failed | file_in_use
   * extra: { status?: number, retryAfterMs?: number, cause?: Error }
   */
  constructor(code, extra = {}) {
    super(code);
    this.name = 'EngineError';
    this.code = code;
    Object.assign(this, extra);
  }
}

class TransportError extends Error {
  /** codes: signed_out | no_server | invalid_path | network | timeout | response_too_large | local_read | local_write */
  constructor(code, extra = {}) {
    super(code);
    this.name = 'TransportError';
    this.code = code;
    Object.assign(this, extra); // { fsCode?: string }
  }
}

module.exports = { EngineError, TransportError };
