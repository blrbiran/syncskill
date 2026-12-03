// src/cli/exit-codes.ts

/**
 * Documented exit codes for syncskill CLI.
 * See spec §11.3 for semantics.
 */
export const ExitCode = {
  /** Command completed successfully */
  SUCCESS: 0,
  /** General runtime error (unclassified) */
  GENERAL_ERROR: 1,
  /** Usage error (unknown args, missing required params) */
  USAGE_ERROR: 2,
  /** Config error (doctor found errors, no --fix) */
  CONFIG_ERROR: 3,
  /** Needs input but can't get it (--no-interactive without -y) */
  NEEDS_INPUT: 4,
  /** Network/remote error (SSH, rsync, timeout) */
  NETWORK_ERROR: 5,
  /** Dirty/safety protection skipped operation */
  DIRTY_SKIP: 6,
  /** Conflict unresolved (sync plan has unresolved items) */
  CONFLICT_UNRESOLVED: 7,
  /** Remote inconsistent (receiver deploy failed, manifest corrupt) */
  REMOTE_INCONSISTENT: 8,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

/**
 * Spec §11.3: the exit code of every error code the CLI emits. `E_USAGE_*` is usage by prefix; a code listed in
 * GENERAL_ERROR_CODES is exit 1 on purpose. tests/unit/error-codes-core-stability.test.ts fails on any other code.
 */
export const ERROR_EXIT_CODES: Readonly<Record<string, ExitCodeValue>> = {
  E_USAGE: ExitCode.USAGE_ERROR,
  E_AGENT_NOT_CONFIGURED: ExitCode.USAGE_ERROR,
  E_SKILL_NOT_FOUND: ExitCode.USAGE_ERROR,
  E_PROFILE_NOT_FOUND: ExitCode.USAGE_ERROR,
  E_SOURCE_NOT_FOUND: ExitCode.USAGE_ERROR,
  E_SERVER_NOT_FOUND: ExitCode.USAGE_ERROR,
  E_REMOTE_NOT_FOUND: ExitCode.USAGE_ERROR,

  E_NO_VALID_AGENTS: ExitCode.CONFIG_ERROR,
  E_REGISTRY_CORRUPT: ExitCode.CONFIG_ERROR,
  E_CONFIG_NOT_FOUND: ExitCode.CONFIG_ERROR,
  E_CONFIG_NO_SERVERS: ExitCode.CONFIG_ERROR,
  E_CONFIG_CORRUPT: ExitCode.CONFIG_ERROR,
  E_CONFIG_CHANGED: ExitCode.CONFIG_ERROR,
  E_CONFIG_UNHEALTHY: ExitCode.CONFIG_ERROR,
  E_MANIFEST_HISTORY_CORRUPT: ExitCode.CONFIG_ERROR,
  E_AGENT_PATH_ESCAPE: ExitCode.CONFIG_ERROR,
  E_SKILL_PATH_ESCAPE: ExitCode.CONFIG_ERROR,
  E_SKILL_PATH_INVALID: ExitCode.CONFIG_ERROR,
  E_REMOTE_NOT_INITIALIZED: ExitCode.CONFIG_ERROR,
  E_BACKUP_NOT_FOUND: ExitCode.CONFIG_ERROR,
  E_LOCAL_MANIFEST_LEGACY: ExitCode.CONFIG_ERROR,

  E_NEEDS_INPUT: ExitCode.NEEDS_INPUT,

  E_NETWORK: ExitCode.NETWORK_ERROR,
  E_TIMEOUT: ExitCode.NETWORK_ERROR,
  E_TAKEOVER_FAILED: ExitCode.NETWORK_ERROR,
  E_REMOTE_TRANSPORT: ExitCode.NETWORK_ERROR,

  E_SOURCE_DIRTY: ExitCode.DIRTY_SKIP,

  E_CONFLICT: ExitCode.CONFLICT_UNRESOLVED,
  E_UNRESOLVED: ExitCode.CONFLICT_UNRESOLVED,
  E_TARGET_OCCUPIED: ExitCode.CONFLICT_UNRESOLVED,

  E_RECEIVER_DEPLOY: ExitCode.REMOTE_INCONSISTENT,
  E_RECEIVER_NODE_TOO_OLD: ExitCode.REMOTE_INCONSISTENT,
  E_RECEIVER_NODE_NOT_FOUND: ExitCode.REMOTE_INCONSISTENT,
  E_RECEIVER_NODE_VERSION: ExitCode.REMOTE_INCONSISTENT,
  E_RECEIVER_UNSUPPORTED: ExitCode.REMOTE_INCONSISTENT,
  E_RECEIVER_INVALID_OUTPUT: ExitCode.REMOTE_INCONSISTENT,
  E_RECEIVER_FAILED: ExitCode.REMOTE_INCONSISTENT,
  E_REMOTE_ROOT: ExitCode.REMOTE_INCONSISTENT,
  E_REMOTE_MANIFEST_LEGACY: ExitCode.REMOTE_INCONSISTENT,
  E_REMOTE_SCAN_EMPTY: ExitCode.REMOTE_INCONSISTENT,
};

/** Error codes that are exit 1 on purpose: an unclassified failure, or a local step that failed midway. */
export const GENERAL_ERROR_CODES = ['E_UNEXPECTED', 'E_RESTORE_FAILED'] as const;

/**
 * Map error codes to exit codes.
 */
export function errorCodeToExitCode(errorCode: string): ExitCodeValue {
  if (Object.hasOwn(ERROR_EXIT_CODES, errorCode)) {
    return ERROR_EXIT_CODES[errorCode];
  }
  if (errorCode.startsWith('E_USAGE')) {
    return ExitCode.USAGE_ERROR;
  }
  return ExitCode.GENERAL_ERROR;
}
