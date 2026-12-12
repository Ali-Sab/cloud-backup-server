'use strict';

class EngineError extends Error {
  /**
   * codes: invalid_argument | not_linked | folder_in_bin | folder_deleted | signed_out |
   *   auth_unavailable | server_unavailable | outside_root | symlink_target | root_unavailable |
   *   invalid_local_name | unsupported_path | local_missing | local_not_file | read_failed |
   *   changed_during_read | local_changed | file_not_found | version_not_found | preserve_failed |
   *   upload_failed | download_failed | file_in_use | cancelled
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
  /** codes: signed_out | no_server | invalid_path | network | timeout | response_too_large | local_read | local_write | cancelled */
  constructor(code, extra = {}) {
    super(code);
    this.name = 'TransportError';
    this.code = code;
    Object.assign(this, extra); // { fsCode?: string }
  }
}

class AppError extends Error {
  /**
   * codes: invalid_argument | invalid_server_url | no_server | signed_out | sign_in_in_progress | cancelled |
   *   token_store_failed | path_not_selected | root_unavailable | not_linked | unavailable | watch_failed |
   *   unsupported_path | outside_root | invalid_local_name | symlink_target | local_missing | local_not_file |
   *   read_failed | open_failed | too_large | blocked_type | config_unreadable | already_signed_in |
   *   server_change_pending | skip_limit_reached | download_running
   *   (plus any string that readServerPreview returns)
   * extra: { size?: number }
   */
  constructor(code, extra = {}) {
    super(code);
    this.name = 'AppError';
    this.code = code;
    Object.assign(this, extra);
  }
}

module.exports = { EngineError, TransportError, AppError };
