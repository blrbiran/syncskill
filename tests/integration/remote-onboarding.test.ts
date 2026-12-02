import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';
import { clearCalls, createLocalRemote, errorCode, readCalls, remoteWrites, resultData, runCli, type LocalRemote } from '../helpers/local-remote.js';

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

  // #626: node_bin pinned to an nvm version path breaks when nvm upgrades, and was found only at push time. `remote check`
  // finds it without changing the remote, and a missing node names the nodes that do exist with the command to pick one.
  describe('node_bin and remote check (#626)', () => {
    const OLD_NODE = '~/.nvm/versions/node/v20.0.0/bin/node';
    const NEW_NODE = '~/.nvm/versions/node/v22.1.0/bin/node';
    const SELECT_NEW = `syncskill remote add alpha --node-bin '${NEW_NODE}'`;

    /** A working node at NEW_NODE (a wrapper around this test's node); OLD_NODE does not exist. */
    async function nvmRemote(nodeBin: string): Promise<LocalRemote> {
      const remote = await fixture();
      const bin = join(remote.home, '.nvm', 'versions', 'node', 'v22.1.0', 'bin');
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, 'utf8');
      await chmod(join(bin, 'node'), 0o755);
      // A Linux remote has md5sum; without it (macOS) the receiver always looks stale and bootstrap reruns every time,
      // which would hide both the `receiver: ok` check and the "receiver current, node gone" path.
      await writeFile(join(remote.bin, 'md5sum'), '#!/bin/sh\nif [ -x /usr/bin/md5sum ]; then exec /usr/bin/md5sum "$@"; fi\nexec /sbin/md5 -r "$@"\n', 'utf8');
      await chmod(join(remote.bin, 'md5sum'), 0o755);
      await writeConfig(remote, { node_bin: nodeBin, remote_agents: { claude: '~/.claude/skills' } });
      await mkdir(join(remote.home, '.claude', 'skills'), { recursive: true });
      return remote;
    }

    /** Anything that writes to the remote, including a receiver redeploy (bootstrap, `cat >`, mkdir). */
    function anyRemoteWrite(calls: string[]): string[] {
      return [...remoteWrites(calls), ...calls.filter((call) => / sh -s /.test(call) || /cat > /.test(call) || /mkdir -p /.test(call))];
    }

    it('remote check on a healthy server is all ok, exit 0, and writes nothing', async () => {
      const remote = await nvmRemote(NEW_NODE);
      expect(runCli(remote, ['push', 'alpha', '-y']).status).toBe(0);
      await clearCalls(remote);

      const run = runCli(remote, ['--json', 'remote', 'check', 'alpha']);

      const checks = resultData(run)?.checks as Array<{ check: string; status: string }>;
      expect({ status: run.status, checks: checks?.map(({ check, status }) => `${check}:${status}`) }).toEqual({
        status: 0,
        checks: ['transport:ok', 'node:ok', 'receiver:ok', 'manifest:ok']
      });
      // mutation: build remote check on probeServerAccess (deploys the receiver) -> a write appears, red
      expect(anyRemoteWrite(await readCalls(remote))).toEqual([]);
    });

    it('remote check with a node_bin nvm removed fails node, exit 8, and names the node that exists', async () => {
      const remote = await nvmRemote(OLD_NODE);

      const run = runCli(remote, ['--json', 'remote', 'check', 'alpha']);

      const node = (resultData(run)?.checks as Array<{ check: string; status: string; commands?: string[] }>)?.find((check) => check.check === 'node');
      expect({ status: run.status, code: errorCode(run), nodeStatus: node?.status }).toEqual({ status: 8, code: 'E_RECEIVER_NODE_NOT_FOUND', nodeStatus: 'fail' });
      // mutation: drop the candidate listing -> no command, red
      expect(node?.commands).toContain(SELECT_NEW);
      expect(anyRemoteWrite(await readCalls(remote))).toEqual([]);
    });

    it('remote check on an unreachable server is exit 5 and checks nothing else', async () => {
      const remote = await nvmRemote(NEW_NODE);
      const badBin = join(remote.root, 'badbin');
      await mkdir(badBin, { recursive: true });
      await writeFile(join(badBin, 'ssh'), '#!/bin/sh\necho "ssh: connect to host alpha.test port 22: Connection refused" >&2\nexit 255\n', 'utf8');
      await chmod(join(badBin, 'ssh'), 0o755);

      const run = runCli(remote, ['--json', 'remote', 'check', 'alpha'], { PATH: `${badBin}:${remote.env.PATH}` });

      const checks = resultData(run)?.checks as Array<{ check: string; status: string }>;
      expect({ status: run.status, code: errorCode(run), checks: checks?.map(({ check, status }) => `${check}:${status}`) }).toEqual({
        status: 5,
        code: 'E_REMOTE_TRANSPORT',
        checks: ['transport:fail', 'node:skipped', 'receiver:skipped', 'manifest:skipped']
      });
    });

    it('remote check names a legacy remote manifest, exit 8', async () => {
      const remote = await nvmRemote(NEW_NODE);
      await writeFile(join(remote.remoteRoot, 'manifest.json'), `${JSON.stringify({ version: 2, skills: {} })}\n`, 'utf8');

      const run = runCli(remote, ['--json', 'remote', 'check', 'alpha']);

      expect({ status: run.status, code: errorCode(run) }).toEqual({ status: 8, code: 'E_REMOTE_MANIFEST_LEGACY' });
    });

    it('a first push with a missing node_bin names the node that exists and the command to select it', async () => {
      const remote = await nvmRemote(OLD_NODE);

      const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

      const error = run.events.find((event) => event.type === 'error') as { code?: string; message?: string } | undefined;
      expect({ status: run.status, code: error?.code }).toEqual({ status: 8, code: 'E_RECEIVER_NODE_NOT_FOUND' });
      // mutation: drop the candidate listing in deployReceiver -> no command, red
      expect(error?.message).toContain(SELECT_NEW);
    });

    it('after nvm removes the node a deployed receiver used, push says E_RECEIVER_NODE_NOT_FOUND with the command, not E_RECEIVER_FAILED', async () => {
      const remote = await nvmRemote(NEW_NODE);
      expect(runCli(remote, ['push', 'alpha', '-y']).status).toBe(0);
      // The receiver is current (md5 matches), so bootstrap does not run again; node_bin now names a removed version.
      await writeConfig(remote, { node_bin: OLD_NODE, remote_agents: { claude: '~/.claude/skills' } });

      const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

      const error = run.events.find((event) => event.type === 'error') as { code?: string; message?: string } | undefined;
      // mutation: drop the exit-127 branch in askReceiver -> E_RECEIVER_FAILED, red
      expect({ status: run.status, code: error?.code }).toEqual({ status: 8, code: 'E_RECEIVER_NODE_NOT_FOUND' });
      expect(error?.message).toContain(SELECT_NEW);
    });
  });
});
