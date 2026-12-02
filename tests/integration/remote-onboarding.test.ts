import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';
import { createLocalRemote, readCalls, remoteWrites, runCli, type LocalRemote } from '../helpers/local-remote.js';

/**
 * A new server, onboarded through the real receiver over fake ssh/rsync (tests/helpers/local-remote.ts). The "remote"
 * and the local machine share the temp HOME, so `~/.claude/skills` on the remote is `<root>/home/.claude/skills`.
 * Nothing touches ~/.syncskill or a real host.
 */

async function writeConfig(remote: LocalRemote, server: Record<string, unknown> = {}, agents: Record<string, string> = {}): Promise<void> {
  const config = {
    version: 1,
    conflict_resolution: 'manual',
    agents,
    links: {},
    servers: { alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: {}, ...server } },
    sources: {}
  };
  await writeFile(join(remote.syncDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

describe('remote onboarding', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();

  async function fixture(): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    return remote;
  }

  // #561/#554: a new server declares no remote agents, and scan-agents only looked at declared ones, so `refresh
  // --remote` found nothing while the push warning sent people there "to discover them". Now it names the usual skill
  // directories that exist on the remote (and the local agent targets), as commands to copy -- never adopted.
  describe('a server with no remote agents (#561)', () => {
    async function newServer(): Promise<LocalRemote> {
      const remote = await fixture();
      // Remote: ~/.claude/skills and ~/.cursor/skills exist; ~/.codex/skills and ~/.agents/skills do not.
      await mkdir(join(remote.home, '.claude', 'skills'), { recursive: true });
      await mkdir(join(remote.home, '.cursor', 'skills'), { recursive: true });
      // Locally, cursor is a configured agent target (an absolute path under HOME); it is not a built-in candidate.
      await writeConfig(remote, {}, { cursor: join(remote.home, '.cursor', 'skills') });
      return remote;
    }

    it('refresh --remote prints a ready remote agent add command per skill dir found, and adopts none', async () => {
      const remote = await newServer();

      const run = runCli(remote, ['refresh', 'alpha', '--remote']);

      expect(run.status, run.stdout + run.stderr).toBe(0);
      const commands = run.stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('syncskill remote agent add'));
      // mutation: drop the candidates (receiver or controller) -> no commands, red; suggest every candidate -> codex/agents appear, red
      expect(commands).toEqual([
        "syncskill remote agent add alpha claude '~/.claude/skills'",
        "syncskill remote agent add alpha cursor '~/.cursor/skills'"
      ]);
      const backup = JSON.parse(await readFile(join(remote.syncDir, 'receivers', 'alpha.json'), 'utf8')) as { remote_agents: Record<string, string> };
      // mutation: merge the suggestions into the backup -> remote_agents is not empty, red
      expect(backup.remote_agents).toEqual({});
    });

    it('--json carries the suggestions as data', async () => {
      const remote = await newServer();

      const run = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

      expect(run.status, run.stdout + run.stderr).toBe(0);
      const info = run.events.find((event) => event.type === 'info' && (event.data as { server?: string } | undefined)?.server === 'alpha');
      expect((info?.data as { suggested_agents?: unknown } | undefined)?.suggested_agents).toEqual([
        { name: 'claude', path: '~/.claude/skills', command: "syncskill remote agent add alpha claude '~/.claude/skills'" },
        { name: 'cursor', path: '~/.cursor/skills', command: "syncskill remote agent add alpha cursor '~/.cursor/skills'" }
      ]);
    });

    it('a server that declares an agent gets no suggestions', async () => {
      const remote = await fixture();
      await mkdir(join(remote.home, '.claude', 'skills'), { recursive: true });
      await writeConfig(remote, { remote_agents: { claude: '~/.claude/skills' } });

      const run = runCli(remote, ['refresh', 'alpha', '--remote']);

      expect(run.status, run.stdout + run.stderr).toBe(0);
      // mutation: suggest regardless of declared agents -> a command appears, red
      expect(run.stdout).not.toContain('syncskill remote agent add');
    });

    it('the push warning gives the command that declares an agent, not refresh as a way to discover one', async () => {
      const remote = await newServer();
      await mkdir(join(remote.syncDir, 'skills', 'demo'), { recursive: true });
      await writeFile(join(remote.syncDir, 'skills', 'demo', 'SKILL.md'), '# demo\n', 'utf8');

      const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

      expect(run.status, run.stdout + run.stderr).toBe(0);
      const summary = run.events.find((event) => event.type === 'result')?.summary as { data: { warnings: Array<{ code: string; detail: string }> } };
      const warning = summary.data.warnings.find((entry) => entry.code === 'no-remote-agents');
      expect(warning?.detail).toContain('syncskill remote agent add alpha <name> <path>');
      expect(warning?.detail).not.toMatch(/refresh alpha --remote` to discover/);
      expect(remoteWrites(await readCalls(remote)).length).toBeGreaterThan(0);
    });
  });
});
