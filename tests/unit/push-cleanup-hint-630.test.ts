/**
 * #630: a remote skill the previous manifest never recorded cannot be deleted unattended without a baseline. The
 * refusal is right; its hint was not -- naming only --yes-destructive sends the operator into the CLI's own
 * two-flag check (index.ts: unattended cleanup requires -y and --yes-destructive). These criteria pin the hint and
 * prove the approval condition itself did not loosen.
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';
import { saveConfig } from '../../src/config/config.js';
import { pushToServers } from '../../src/core/sync_engine.js';
import type { TransportRuntime } from '../../src/core/transport.js';
import { makeConfig } from '../helpers/config.js';

function runtimeFor(remoteSkills: string[]): TransportRuntime & { deletes: string[] } {
  const deletes: string[] = [];
  return {
    deletes,
    async exec(file, args) {
      if (file === 'ssh' && (args.includes('apply-links-only') || args.at(-1) === 'finish-push')) return { stdout: '{"links_applied":true}', stderr: '' };
      if (file === 'ssh' && args.at(-1) === 'manifest') return { stdout: '', stderr: '' };
      if (file === 'ssh' && args.at(-1) === 'write-manifest') return { stdout: '', stderr: '' };
      if (file === 'ssh' && args.at(-1) === 'scan-skills') {
        // Orca #644: the cleanup's listing is this scan (no `ls` call any more), so the remote's directories are in it.
        return { stdout: JSON.stringify({ manifest_version: 1, manifest: { skills: {} }, remote_hashes: Object.fromEntries(remoteSkills.map((skill) => [skill, `remote-${skill}`])), unreadable: [] }), stderr: '' };
      }
      if (file === 'ssh' && args.includes('rm') && args.includes('-rf')) {
        deletes.push(args.join(' '));
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  };
}

async function world(remoteSkills: string[]) {
  const home = await mkdtemp(join(tmpdir(), 'syncskill-push-cleanup-hint-'));
  await mkdir(join(home, '.syncskill', 'skills', 'alpha'), { recursive: true });
  await writeFile(join(home, '.syncskill', 'skills', 'alpha', 'SKILL.md'), '# alpha\n', 'utf8');
  // No saved server manifest: the remote-only skill has no baseline, so its cleanup needs the two flags.
  await saveConfig(makeConfig({ links: { alpha: ['claude'] }, servers: { srv: { host: 'srv.example.com', remote_agents: {} } } }), home);
  return { home, runtime: runtimeFor(remoteSkills) };
}

describe('push cleanup refusal without a baseline (#630)', () => {
  const tempDirs = useTempDirs();

  it('names both -y and --yes-destructive in the refusal it raises', async () => {
    const { home, runtime } = await world(['ghost']);
    tempDirs.push(home);
    const push = pushToServers(home, ['srv'], { runtime, yes: true });
    await expect(push).rejects.toThrow(/\bwithout a baseline: ghost\b/);
    expect(runtime.deletes).toEqual([]);
    await expect(push).rejects.toThrow(/(?:^|\s)-y\b.*--yes-destructive/);
  });

  it('does not delete with only --yes-destructive in non-interactive mode', async () => {
    const { home, runtime } = await world(['ghost']);
    tempDirs.push(home);
    const [result] = await pushToServers(home, ['srv'], { runtime, yesDestructive: true, noInteractive: true });
    expect(result?.deleted_skills).toEqual([]);
    expect(runtime.deletes).toEqual([]);
  });

  it('deletes with both flags, which is the approval the hint must reach', async () => {
    const { home, runtime } = await world(['ghost']);
    tempDirs.push(home);
    const [result] = await pushToServers(home, ['srv'], { runtime, yes: true, yesDestructive: true });
    expect(result?.deleted_skills).toEqual(['ghost']);
    expect(runtime.deletes.join(' ')).toContain('ghost');
  });
});
