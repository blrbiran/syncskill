import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';
import { createLocalRemote, resultData, runCli, type CliRun } from '../helpers/local-remote.js';

/**
 * Tester #490: a skill pinned `pull` in `servers.<name>.directions` is never pushed, and the push names it under the
 * `direction-pull` warning -- otherwise a person sees the skill silently left out of the push with no reason given.
 */
describe('push names pull-pinned skills', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();

  function warningsOf(run: CliRun, code: string): string[] {
    return ((resultData(run)?.warnings ?? []) as Array<{ code: string; detail: string }>).filter((w) => w.code === code).map((w) => w.detail);
  }

  it('a pull-pinned skill is skipped and named, in the dry run and the real push', async () => {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    const agentDir = join(remote.root, 'remote', 'agents', 'claude');
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(remote.syncDir, 'config.json'), JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: {},
      links: {},
      servers: {
        alpha: {
          host: 'alpha.test',
          remote_repo: remote.remoteRoot,
          remote_agents: { claude: agentDir },
          skills: { include: ['free', 'pinned'] },
          directions: { pinned: 'pull' }
        }
      },
      sources: {}
    }), 'utf8');
    for (const name of ['free', 'pinned']) {
      await mkdir(join(remote.syncDir, 'skills', name), { recursive: true });
      await writeFile(join(remote.syncDir, 'skills', name, 'SKILL.md'), `# ${name}\n`, 'utf8');
    }

    const dry = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);
    const real = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    // mutation: emit the warning before `included` has run (the original placement) -> both warning lists are []
    expect({
      dry: [dry.status, warningsOf(dry, 'direction-pull')],
      real: [real.status, warningsOf(real, 'direction-pull')],
      remoteSkills: (await readdir(join(remote.remoteRoot, 'skills'))).filter((name) => !name.startsWith('.')).sort()
    }).toEqual({ dry: [0, ['pinned']], real: [0, ['pinned']], remoteSkills: ['free'] });
  });
});
