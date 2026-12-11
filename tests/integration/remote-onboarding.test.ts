import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { remoteFilePublishTarget } from '../helpers/fake-ssh.js';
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

    /** Anything that writes to the remote, including preparation, bootstrap and publication. */
    function anyRemoteWrite(calls: string[]): string[] {
      return [...remoteWrites(calls), ...calls.filter((call) => / sh -s /.test(call) || /cat > /.test(call) || /mkdir -p /.test(call) || remoteFilePublishTarget(call) !== undefined)];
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

  // #620: status and every --dry-run read the cached remote state (no ssh, #555), so a direct edit on the server was
  // invisible to the preview while the real pull pulled it. Text status now says the state is cached; `--remote` reads
  // the remote disk once, read-only, and a failed read falls back to the cache and says so (exit per §11.3).
  describe('previews against the remote disk (#620)', () => {
    async function editedRemote(): Promise<LocalRemote> {
      const remote = await fixture();
      await writeFile(join(remote.bin, 'md5sum'), '#!/bin/sh\nif [ -x /usr/bin/md5sum ]; then exec /usr/bin/md5sum "$@"; fi\nexec /sbin/md5 -r "$@"\n', 'utf8');
      await chmod(join(remote.bin, 'md5sum'), 0o755);
      await mkdir(join(remote.home, '.claude', 'skills'), { recursive: true });
      await writeConfig(remote, { remote_agents: { claude: '~/.claude/skills' }, skills: { include: ['p'] } });
      await mkdir(join(remote.syncDir, 'skills', 'p'), { recursive: true });
      await writeFile(join(remote.syncDir, 'skills', 'p', 'SKILL.md'), '# p\n', 'utf8');
      expect(runCli(remote, ['push', 'alpha', '-y']).status).toBe(0);
      // Someone edits the skill directly on the server.
      await writeFile(join(remote.remoteRoot, 'skills', 'p', 'SKILL.md'), '# p edited on the server\n', 'utf8');
      await clearCalls(remote);
      return remote;
    }

    function anyRemoteWrite(calls: string[]): string[] {
      return [...remoteWrites(calls), ...calls.filter((call) => / sh -s /.test(call) || /cat > /.test(call) || /mkdir -p /.test(call) || remoteFilePublishTarget(call) !== undefined)];
    }

    type StatusRow = { name: string; action: string };

    it('text status says its remote state is the cache, and when it was read', async () => {
      const remote = await editedRemote();

      const run = runCli(remote, ['status']);

      expect(run.status).toBe(0);
      // mutation: drop the status note -> stderr has no such line, red
      expect(run.stderr).toMatch(/^alpha: remote state from cache \(as of \d{4}-\d{2}-\d{2}T[^)]+\); add --remote/m);
      expect(await readCalls(remote)).toEqual([]);
    });

    it('status --remote sees the direct edit, writes nothing, and says the state is the remote disk', async () => {
      const remote = await editedRemote();

      const cached = runCli(remote, ['--json', 'status']);
      const live = runCli(remote, ['--json', 'status', '--remote']);

      const rowOf = (run: ReturnType<typeof runCli>) => ((resultData(run)?.servers as Array<{ skills: StatusRow[] }>)[0]!.skills).find((row) => row.name === 'p')?.action;
      // mutation: ignore --remote (preview from the cache) -> live row is skip, red
      expect({ cached: rowOf(cached), live: rowOf(live), source: (resultData(live)?.remote_state as { source?: string })?.source, status: live.status })
        .toEqual({ cached: 'skip', live: 'pull', source: 'remote', status: 0 });
      // mutation: deploy the receiver in the preview -> a write appears, red
      expect(anyRemoteWrite(await readCalls(remote))).toEqual([]);
    });

    it('pull --dry-run --remote plans what the real pull then does', async () => {
      const remote = await editedRemote();

      // The dry-run plan is the text one (pull --dry-run --json reports no per-skill plan, before and after this change).
      const cachedPlan = runCli(remote, ['pull', 'alpha', '--dry-run']);
      const livePlan = runCli(remote, ['pull', 'alpha', '--dry-run', '--remote']);
      expect(anyRemoteWrite(await readCalls(remote))).toEqual([]);
      const real = runCli(remote, ['--json', 'pull', 'alpha', '-y']);

      const planned = (run: ReturnType<typeof runCli>) => run.stdout.split('\n').map((line) => line.trim()).filter((line) => /^[+~-] /.test(line));
      // mutation: ignore --remote on pull -> the live plan is empty like the cached one, red
      expect({
        cached: planned(cachedPlan),
        live: planned(livePlan),
        liveNote: livePlan.stdout.includes("remote state read from alpha's disk just now (--remote)"),
        real: (resultData(real)?.pulled as Array<{ skill: string }>).map((entry) => entry.skill)
      }).toEqual({ cached: [], live: ['~ p (modified)'], liveNote: true, real: ['p'] });
    });

    it('a --remote read that fails falls back to the cache, says why, and exits 5', async () => {
      const remote = await editedRemote();
      const badBin = join(remote.root, 'badbin');
      await mkdir(badBin, { recursive: true });
      await writeFile(join(badBin, 'ssh'), '#!/bin/sh\necho "ssh: connect to host alpha.test port 22: Connection refused" >&2\nexit 255\n', 'utf8');
      await chmod(join(badBin, 'ssh'), 0o755);

      const run = runCli(remote, ['--json', 'status', '--remote'], { PATH: `${badBin}:${remote.env.PATH}` });

      const state = resultData(run)?.remote_state as { source?: string; fallback?: { code?: string } } | undefined;
      // mutation: report a failed read as exit 0 -> red; mutation: drop the fallback note -> red
      expect({ status: run.status, source: state?.source, code: state?.fallback?.code }).toEqual({ status: 5, source: 'cache', code: 'E_REMOTE_TRANSPORT' });
      expect((resultData(run)?.servers as Array<{ skills: StatusRow[] }>)[0]!.skills.map((row) => row.name)).toEqual(['p']);
    });

    it('--remote on a real push is a usage error: a real push already reads the remote disk', async () => {
      const remote = await editedRemote();

      const run = runCli(remote, ['--json', 'push', 'alpha', '--remote', '-y']);

      expect({ status: run.status, code: errorCode(run), writes: anyRemoteWrite(await readCalls(remote)) }).toEqual({ status: 2, code: 'E_USAGE', writes: [] });
    });
  });

  // skills.include had no first-class CLI: only `config set servers.<s>.skills.include '["a"]'`, undocumented, and a
  // typo in the path silently created a junk key that nothing reads (so the push set did not change).
  describe('skills.include CLI and config set key validation', () => {
    async function includeFixture(): Promise<LocalRemote> {
      const remote = await fixture();
      await writeConfig(remote, { remote_agents: { claude: '~/.claude/skills' } });
      for (const name of ['a', 'b']) {
        await mkdir(join(remote.syncDir, 'skills', name), { recursive: true });
        await writeFile(join(remote.syncDir, 'skills', name, 'SKILL.md'), `# ${name}\n`, 'utf8');
      }
      return remote;
    }

    const storedInclude = async (remote: LocalRemote): Promise<unknown> =>
      (JSON.parse(await readFile(join(remote.syncDir, 'config.json'), 'utf8')) as { servers: Record<string, { skills?: { include?: unknown } }> }).servers.alpha?.skills?.include;

    it('remote include add/rm/list edits servers.<s>.skills.include and warns about a name with no local content', async () => {
      const remote = await includeFixture();

      const add = runCli(remote, ['--json', 'remote', 'include', 'add', 'alpha', 'a', 'b', 'ghost', 'a']);
      expect({ status: add.status, include: await storedInclude(remote) }).toEqual({ status: 0, include: ['a', 'b', 'ghost'] });
      // mutation: drop the local-visibility check -> no warning, red
      expect(add.events.filter((event) => event.type === 'warning').map((event) => [event.code, (event.message as string).includes('ghost')]))
        .toEqual([['include-not-local', true]]);

      const rm = runCli(remote, ['--json', 'remote', 'include', 'rm', 'alpha', 'ghost']);
      expect({ status: rm.status, include: await storedInclude(remote) }).toEqual({ status: 0, include: ['a', 'b'] });

      const list = runCli(remote, ['remote', 'include', 'list', 'alpha']);
      expect({ status: list.status, lines: list.stdout.trim().split('\n') }).toEqual({ status: 0, lines: ['a', 'b'] });
    });

    it('remote include on an unknown server or with an unsafe name is refused and writes nothing', async () => {
      const remote = await includeFixture();
      const before = await readFile(join(remote.syncDir, 'config.json'), 'utf8');

      const unknown = runCli(remote, ['--json', 'remote', 'include', 'add', 'nope', 'a']);
      const unsafe = runCli(remote, ['--json', 'remote', 'include', 'add', 'alpha', '../a']);

      expect({ unknown: [unknown.status, errorCode(unknown)], unsafe: [unsafe.status, errorCode(unsafe)] })
        .toEqual({ unknown: [2, 'E_REMOTE_NOT_FOUND'], unsafe: [2, 'E_USAGE'] });
      expect(await readFile(join(remote.syncDir, 'config.json'), 'utf8')).toBe(before);
    });

    it.each([
      ['servers.alpha.skill.include', 'a field servers.<name> does not have'],
      ['servers.alpah.skills.include', 'a server that does not exist'],
      ['servers.alpha.skills.includes', 'a key under skills other than include'],
      ['conflict_resolutoin', 'a top-level key that does not exist']
    ])('config set %s (%s) is E_USAGE_CONFIG_KEY, exit 2, and writes nothing', async (key) => {
      const remote = await includeFixture();
      const before = await readFile(join(remote.syncDir, 'config.json'), 'utf8');

      const run = runCli(remote, ['--json', 'config', 'set', key, '["a"]']);

      // mutation: drop the key check -> the junk key is written, exit 0, red
      expect({ status: run.status, code: errorCode(run) }).toEqual({ status: 2, code: 'E_USAGE_CONFIG_KEY' });
      expect(await readFile(join(remote.syncDir, 'config.json'), 'utf8')).toBe(before);
    });

    it('config set still takes the keys the config has', async () => {
      const remote = await includeFixture();

      const include = runCli(remote, ['config', 'set', 'servers.alpha.skills.include', '["a"]']);
      const multiplex = runCli(remote, ['config', 'set', 'ssh_defaults.multiplex', 'false']);
      const nodeBin = runCli(remote, ['config', 'set', 'servers.alpha.node_bin', '~/n/bin/node']);

      expect([include.status, multiplex.status, nodeBin.status]).toEqual([0, 0, 0]);
      expect(await storedInclude(remote)).toEqual(['a']);
    });
  });
});
