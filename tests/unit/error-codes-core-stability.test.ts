import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ERROR_EXIT_CODES, ExitCode, GENERAL_ERROR_CODES, errorCodeToExitCode } from '../../src/cli/exit-codes.js';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

// Emitted only through output.warning(), so they never set an exit code.
const WARNING_ONLY_CODES = ['E_SKILL_OWNED', 'E_SKILL_PATH_OCCUPIED', 'E_SKILL_NAME_INVALID'];

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(path);
    return /\.(ts|mjs|sh)$/.test(entry.name) ? [path] : [];
  }));
  return files.flat();
}

async function errorCodesInSource(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const file of await listSourceFiles(srcDir)) {
    // A code ends in a letter; `E_RECEIVER_` in a regex is a prefix, not a code.
    for (const match of (await readFile(file, 'utf8')).matchAll(/\bE_[A-Z_]*[A-Z]\b/g)) {
      if (!found.has(match[0])) found.set(match[0], relative(srcDir, file));
    }
  }
  return found;
}

describe('error code -> exit code table (spec §11.3)', () => {
  // A new E_* code that silently falls through to exit 1 is how E_CONFIG_CORRUPT, E_UNRESOLVED and the receiver
  // codes ended up contradicting §11.3. Every code in src must be classified on purpose.
  it('classifies every E_* code that src uses', async () => {
    const generalCodes: readonly string[] = GENERAL_ERROR_CODES;
    const unclassified = [...await errorCodesInSource()]
      .filter(([code]) => !Object.hasOwn(ERROR_EXIT_CODES, code) && !code.startsWith('E_USAGE_')
        && !generalCodes.includes(code) && !WARNING_ONLY_CODES.includes(code))
      .map(([code, file]) => `${code} (${file})`);

    expect(unclassified).toEqual([]);
  });

  it('lists no exit-1 or warning-only code that src no longer uses', async () => {
    const used = await errorCodesInSource();
    expect([...GENERAL_ERROR_CODES, ...WARNING_ONLY_CODES].filter((code) => !used.has(code))).toEqual([]);
  });

  it('gives an exit-1 code no other exit code', () => {
    for (const code of GENERAL_ERROR_CODES) {
      expect(Object.hasOwn(ERROR_EXIT_CODES, code), code).toBe(false);
      expect(errorCodeToExitCode(code), code).toBe(ExitCode.GENERAL_ERROR);
    }
  });
});

// Spec §11.5.1: the core error codes keep their exit code and their severity bucket.
describe('core error code stability (spec §11.5.1)', () => {
  const CORE_ERRORS = {
    E_USAGE: 2,
    E_NEEDS_INPUT: 4,
    E_UNRESOLVED: 7,
    E_NETWORK: 5,
    E_RECEIVER_NODE_TOO_OLD: 8,
  } as const;
  const CORE_NON_ERRORS = ['W_MANIFEST_MISSING', 'W_TAKEOVER_NEEDED', 'I_FORCE_PROMPT_HINT'];

  it.each(Object.entries(CORE_ERRORS))('%s keeps exit %i', (code, exit) => {
    expect(errorCodeToExitCode(code)).toBe(exit);
  });

  it('keeps the warning and info core codes out of the error table', () => {
    for (const code of CORE_NON_ERRORS) {
      expect(Object.hasOwn(ERROR_EXIT_CODES, code), code).toBe(false);
    }
  });
});
