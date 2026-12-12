import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

describe('final build artifact (Orca #687)', () => {
  it('hashes the complete output of both a clean build and a rebuild', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'ss-artifact-'));
    try {
      for (const input of ['package.json', 'tsconfig.json', 'tsconfig.build.json', 'src', 'skills', 'scripts']) {
        cpSync(join(ROOT, input), join(fixture, input), { recursive: true });
      }
      symlinkSync(join(ROOT, 'node_modules'), join(fixture, 'node_modules'), 'junction');
      const dist = join(fixture, 'dist');
      const nestedInfo = 'skills/syncskill/build-info.json';
      const build = () => execFileSync('npm', ['run', 'build'], { cwd: fixture, timeout: 30_000 });
      const verifyArtifact = () => {
        const paths = readdirSync(dist, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name).slice(dist.length + 1))
          .filter((path) => path !== 'build-info.json').sort();
        expect(paths).toEqual(expect.arrayContaining([
          join('receiver', 'bootstrap_remote.sh'), join('receiver', 'sync_receiver.d.mts'),
          join('receiver', 'sync_receiver.mjs'), join('skills', 'syncskill', 'SKILL.md'),
        ]));
        const hash = createHash('sha256');
        for (const [index, path] of paths.entries()) {
          const bytes = readFileSync(join(dist, path));
          if (index > 0) hash.update('\n');
          hash.update(`${path}\0${bytes.byteLength}\0${createHash('sha256').update(bytes).digest('hex')}`);
        }
        expect(JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'))).toMatchObject({
          files: paths.length, treeSha256: `sha256:${hash.digest('hex')}`,
        });
      };
      const installedBin = join(fixture, 'bin', 'syncskill');
      const verifyInstalledBin = () => {
        const { version } = JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8'));
        expect(execFileSync(installedBin, ['--version'], { encoding: 'utf8' }).trim()).toBe(version);
      };
      build();
      verifyArtifact();
      if (process.platform !== 'win32') {
        mkdirSync(dirname(installedBin));
        symlinkSync(join(dist, 'index.js'), installedBin);
        verifyInstalledBin();
      }
      writeFileSync(join(dist, 'obsolete.js'), 'old compiler output');
      writeFileSync(join(dist, '.build-inputs.json'), 'old test stamp');
      writeFileSync(join(fixture, nestedInfo), 'an ordinary runtime asset');
      build();
      expect(existsSync(join(dist, 'obsolete.js'))).toBe(false);
      expect(existsSync(join(dist, '.build-inputs.json'))).toBe(false);
      expect(readFileSync(join(dist, nestedInfo), 'utf8')).toBe('an ordinary runtime asset');
      verifyArtifact();
      if (process.platform !== 'win32') verifyInstalledBin();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 70_000);
});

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
