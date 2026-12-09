import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Orca #644 R10-F (master spec §9.15.F): a deployed CLI must name the build it loaded. `npm run build` writes
 * `dist/build-info.json`; `--help --json` carries it under `build`. A source checkout with no `dist/build-info.json`
 * reports `{ present: false }`, never a stale or guessed commit.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_CLI = join(ROOT, 'dist', 'index.js');

function helpJson(): Record<string, unknown> {
  const out = execFileSync(process.execPath, [DIST_CLI, '--help', '--json'], { encoding: 'utf8', cwd: ROOT });
  return JSON.parse(out.trim());
}

describe('build identity (Orca #644 R10-F)', () => {
  it('--help --json names the build commit and tree when dist/build-info.json exists', () => {
    const build = helpJson().build as { present: boolean; commit: string | null; treeSha256: string | null };
    if (!existsSync(join(ROOT, 'dist', 'build-info.json'))) {
      expect(build).toEqual({ present: false });
      return;
    }
    const onDisk = JSON.parse(readFileSync(join(ROOT, 'dist', 'build-info.json'), 'utf8')) as { commit: string | null; treeSha256: string | null };
    expect(build.present).toBe(true);
    expect(build.commit).toBe(onDisk.commit);
    expect(build.treeSha256).toBe(onDisk.treeSha256);
  });
});
