// tests/unit/exit-codes.test.ts
import { describe, it, expect } from 'vitest';
import { ExitCode, errorCodeToExitCode } from '../../src/cli/exit-codes.js';

describe('exit-codes', () => {
  it('defines all required exit codes', () => {
    expect(ExitCode.SUCCESS).toBe(0);
    expect(ExitCode.GENERAL_ERROR).toBe(1);
    expect(ExitCode.USAGE_ERROR).toBe(2);
    expect(ExitCode.CONFIG_ERROR).toBe(3);
    expect(ExitCode.NEEDS_INPUT).toBe(4);
    expect(ExitCode.NETWORK_ERROR).toBe(5);
    expect(ExitCode.DIRTY_SKIP).toBe(6);
    expect(ExitCode.CONFLICT_UNRESOLVED).toBe(7);
    expect(ExitCode.REMOTE_INCONSISTENT).toBe(8);
  });

  describe('errorCodeToExitCode', () => {
    it('maps E_NEEDS_INPUT to NEEDS_INPUT', () => {
      expect(errorCodeToExitCode('E_NEEDS_INPUT')).toBe(ExitCode.NEEDS_INPUT);
    });

    it('maps E_NETWORK to NETWORK_ERROR', () => {
      expect(errorCodeToExitCode('E_NETWORK')).toBe(ExitCode.NETWORK_ERROR);
    });

    it('maps E_TIMEOUT to NETWORK_ERROR', () => {
      expect(errorCodeToExitCode('E_TIMEOUT')).toBe(ExitCode.NETWORK_ERROR);
    });

    it('maps E_REMOTE_TRANSPORT to NETWORK_ERROR', () => {
      expect(errorCodeToExitCode('E_REMOTE_TRANSPORT')).toBe(ExitCode.NETWORK_ERROR);
    });

    it('maps E_CONFLICT to CONFLICT_UNRESOLVED', () => {
      expect(errorCodeToExitCode('E_CONFLICT')).toBe(ExitCode.CONFLICT_UNRESOLVED);
    });

    it('maps E_SOURCE_DIRTY to DIRTY_SKIP', () => {
      expect(errorCodeToExitCode('E_SOURCE_DIRTY')).toBe(ExitCode.DIRTY_SKIP);
    });

    it('maps E_USAGE_* prefix to USAGE_ERROR', () => {
      expect(errorCodeToExitCode('E_USAGE_INVALID')).toBe(ExitCode.USAGE_ERROR);
      expect(errorCodeToExitCode('E_USAGE_MISSING_ARG')).toBe(ExitCode.USAGE_ERROR);
    });

    it('maps E_SKILL_NOT_FOUND to USAGE_ERROR', () => {
      expect(errorCodeToExitCode('E_SKILL_NOT_FOUND')).toBe(ExitCode.USAGE_ERROR);
    });

    it('maps E_REGISTRY_CORRUPT to CONFIG_ERROR', () => {
      expect(errorCodeToExitCode('E_REGISTRY_CORRUPT')).toBe(ExitCode.CONFIG_ERROR);
    });

    it('maps E_REMOTE_NOT_INITIALIZED to CONFIG_ERROR', () => {
      expect(errorCodeToExitCode('E_REMOTE_NOT_INITIALIZED')).toBe(ExitCode.CONFIG_ERROR);
    });

    it('maps E_BACKUP_NOT_FOUND to CONFIG_ERROR', () => {
      expect(errorCodeToExitCode('E_BACKUP_NOT_FOUND')).toBe(ExitCode.CONFIG_ERROR);
    });

    it('maps E_RECEIVER_DEPLOY to REMOTE_INCONSISTENT', () => {
      expect(errorCodeToExitCode('E_RECEIVER_DEPLOY')).toBe(ExitCode.REMOTE_INCONSISTENT);
    });

    // Human-approved mapping (spec §11.3): scripts branch on these without parsing output.
    it.each([
      ['E_CONFIG_CORRUPT', ExitCode.CONFIG_ERROR],
      ['E_MANIFEST_HISTORY_CORRUPT', ExitCode.CONFIG_ERROR],
      ['E_AGENT_PATH_ESCAPE', ExitCode.CONFIG_ERROR],
      ['E_SKILL_PATH_ESCAPE', ExitCode.CONFIG_ERROR],
      ['E_SKILL_PATH_INVALID', ExitCode.CONFIG_ERROR],
      ['E_UNRESOLVED', ExitCode.CONFLICT_UNRESOLVED],
      ['E_RECEIVER_NODE_TOO_OLD', ExitCode.REMOTE_INCONSISTENT],
      ['E_RECEIVER_NODE_NOT_FOUND', ExitCode.REMOTE_INCONSISTENT],
      ['E_RECEIVER_NODE_VERSION', ExitCode.REMOTE_INCONSISTENT],
      ['E_RECEIVER_UNSUPPORTED', ExitCode.REMOTE_INCONSISTENT],
      ['E_RECEIVER_INVALID_OUTPUT', ExitCode.REMOTE_INCONSISTENT],
      ['E_REMOTE_ROOT', ExitCode.REMOTE_INCONSISTENT],
      ['E_SOURCE_NOT_FOUND', ExitCode.USAGE_ERROR],
      ['E_UNEXPECTED', ExitCode.GENERAL_ERROR],
      ['E_RESTORE_FAILED', ExitCode.GENERAL_ERROR],
    ])('maps %s to exit %i', (code, exit) => {
      expect(errorCodeToExitCode(code)).toBe(exit);
    });

    it('does not map names inherited from Object.prototype', () => {
      expect(errorCodeToExitCode('constructor')).toBe(ExitCode.GENERAL_ERROR);
      expect(errorCodeToExitCode('toString')).toBe(ExitCode.GENERAL_ERROR);
    });

    it('maps unknown codes to GENERAL_ERROR', () => {
      expect(errorCodeToExitCode('E_UNKNOWN')).toBe(ExitCode.GENERAL_ERROR);
      expect(errorCodeToExitCode('SOMETHING_ELSE')).toBe(ExitCode.GENERAL_ERROR);
    });
  });
});
