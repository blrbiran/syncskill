import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';
import { clearCalls, createLocalRemote, readCalls, resultData, runCli, type LocalRemote } from '../helpers/local-remote.js';
import { deployReceiver, type TransportRuntime } from '../../src/core/transport.js';

/**
 * Orca #644, spec docs/superpowers/specs/2026-12-08-push-round-trips-design.md: a push to a current server is five round
 * trips, not nine. M1 (here): the root's `mkdir` and the receiver's `md5sum` are ONE `sh -c` call that prints a sentinel
 * before the hash, so a login-profile line or a missing `md5sum` cannot be read as "current".
 */
const RECEIVER = fileURLToPath(new URL('../../src/receiver/sync_receiver.mjs', import.meta.url));
const server = { name: 'alpha', host: 'alpha.example.com', remote_agents: {} };

async function localHash(): Promise<string> {
  return createHash('md5').update(await readFile(RECEIVER, 'utf8')).digest('hex');
}

/** `prepare` answers the merged call (the one carrying the sentinel); every other call succeeds with no output. */
function runtimeWith(prepare: (command: string) => { stdout: string } | Error) {
  const calls: Array<{ command: string; stdin?: string }> = [];
  const runtime: TransportRuntime = {
    async exec(_file, args, options = {}) {
      const command = args.slice(args.indexOf('alpha.example.com') + 1).join(' ');
      calls.push({ command, ...(typeof options.stdin === 'string' ? { stdin: options.stdin } : {}) });
      if (command.includes('SYNCSKILL_MD5')) {
        const answer = prepare(command);
        if (answer instanceof Error) throw answer;
        return { stdout: answer.stdout, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }
  };
  return { runtime, calls };
}
const uploaded = (calls: Array<{ command: string }>) => calls.some((call) => call.command.includes('cat > ') && call.command.includes('sync_receiver.mjs'));

describe('M1: one prepare call (Orca #644)', () => {
  it('a current receiver costs exactly one ssh call, and it is a plain `sh -c`, not a login shell', async () => {
    // mutation: keep the separate mkdir call and md5sum call (deployReceiver issues two) -> red
    const hash0 = await localHash();
    const { runtime, calls } = runtimeWith(() => ({ stdout: `SYNCSKILL_MD5 ${hash0}  /x/sync_receiver.mjs\n` }));
    await expect(deployReceiver(server, runtime, null)).resolves.toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toMatch(/^sh -c /);
    expect(calls[0]!.command).not.toContain('-lc');
  });

  it('a profile line before the sentinel still reads as current', async () => {
    // mutation: parse the first word of stdout instead of the word after the sentinel -> red
    const hash = await localHash();
    const { runtime, calls } = runtimeWith(() => ({ stdout: `Welcome back, last login today\nSYNCSKILL_MD5 ${hash}  /x/sync_receiver.mjs\n` }));
    await expect(deployReceiver(server, runtime, null)).resolves.toBe(false);
    expect(uploaded(calls)).toBe(false);
  });

  it.each([
    ['exit 0 and no hash at all', ''],
    ['the sentinel and nothing after it (md5sum: not found, stderr swallowed)', 'SYNCSKILL_MD5 '],
    ['a hash that is not this CLI\'s', 'SYNCSKILL_MD5 0123456789abcdef0123456789abcdef  /x/sync_receiver.mjs\n']
  ])('%s leads to the receiver upload', async (_name, stdout) => {
    // mutation: "no hash => current" (an unparsable answer returns false from the needs-update check) -> red
    const { runtime, calls } = runtimeWith(() => ({ stdout }));
    await expect(deployReceiver(server, runtime, null)).resolves.toBe(true);
    expect(uploaded(calls)).toBe(true);
  });

  it('an unwritable root fails E_REMOTE_ROOT naming the root; ssh exit 255 fails E_REMOTE_TRANSPORT', async () => {
    // mutation: map every prepare failure to E_REMOTE_ROOT (drop the transport branch) -> red
    const denied = runtimeWith(() => Object.assign(new Error('ssh exited with code 1: mkdir: Permission denied'), { code: 1 }));
    await expect(deployReceiver(server, denied.runtime, null)).rejects.toThrow(/E_REMOTE_ROOT: cannot create ~\/\.syncskill on alpha/);
    const down = runtimeWith(() => Object.assign(new Error('ssh exited with code 255: Connection refused'), { code: 255 }));
    await expect(deployReceiver(server, down.runtime, null)).rejects.toThrow(/E_REMOTE_TRANSPORT: cannot reach alpha/);
  });
});

describe('M2: the cleanup view is this command\'s own scan (Orca #644)', () => {
  const tempDirs = useTempDirs();
  async function pushed(names: string[], include: string[]): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    await mkdir(join(remote.root, 'remote', 'agents', 'claude'), { recursive: true });
    await writeFile(join(remote.syncDir, 'config.json'), `${JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: {}, links: {}, sources: {},
      servers: { alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: join(remote.root, 'remote', 'agents', 'claude') }, skills: { include } } }
    }, null, 2)}\n`, 'utf8');
    for (const name of names) {
      await mkdir(join(remote.syncDir, 'skills', name), { recursive: true });
      await writeFile(join(remote.syncDir, 'skills', name, 'SKILL.md'), `# ${name}\n`, 'utf8');
    }
    return remote;
  }
  const lsCalls = (calls: string[]) => calls.filter((call) => call.startsWith('ssh ') && / ls /.test(call));

  it('a push whose remote holds orphans a and b deletes exactly [a, b], with no ls call', async () => {
    // mutation: keep the `ls` listing (listRemoteSkills) for the cleanup view -> the ls-count assertion is red
    const remote = await pushed(['keep'], ['keep']);
    for (const name of ['a', 'b']) {
      await mkdir(join(remote.remoteRoot, 'skills', name), { recursive: true });
      await writeFile(join(remote.remoteRoot, 'skills', name, 'SKILL.md'), `# ${name}\n`, 'utf8');
    }
    const run = runCli(remote, ['--json', 'push', 'alpha', '-y', '--yes-destructive']);
    expect({ status: run.status, deleted: ((resultData(run)?.deleted ?? []) as Array<{ skill: string }>).map((entry) => entry.skill).sort(), ls: lsCalls(await readCalls(remote)).length, left: (await readdir(join(remote.remoteRoot, 'skills'))).sort() })
      .toEqual({ status: 0, deleted: ['a', 'b'], ls: 0, left: ['keep'] });
  });

  it('--no-refresh: a skip skill whose remote entry is a regular file is not force-pushed, and nothing runs ls', async () => {
    // mutation: build the safety-net set from remote_hashes only (drop `∪ unreadable`) -> the file entry reads as missing, the safety net forces it to a new push (status 'new') and prints its line
    const remote = await pushed(['a', 'b'], ['a', 'b']); // b stays a real directory, so the scan is not empty
    expect(runCli(remote, ['--json', 'push', 'alpha', '-y']).status).toBe(0);
    await rm(join(remote.remoteRoot, 'skills', 'a'), { recursive: true });
    await writeFile(join(remote.remoteRoot, 'skills', 'a'), 'not a directory\n', 'utf8');
    await clearCalls(remote);
    const run = runCli(remote, ['--json', '--no-refresh', 'push', 'alpha', '-y']);
    const calls = await readCalls(remote);
    const recorded = (JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')) as { skills: Record<string, { direction: string; status: string }> }).skills.a!;
    expect({ forced: recorded.status === 'new', rsync: calls.filter((call) => call.startsWith('rsync ')).length, ls: lsCalls(calls).length, scans: calls.filter((call) => / scan-skills$/.test(call)).length, stillAFile: (await lstat(join(remote.remoteRoot, 'skills', 'a'))).isFile(), status: run.status, detail: run.status === 0 ? '' : run.stdout.slice(-300) })
      .toEqual({ forced: false, rsync: 0, ls: 0, scans: 1, stillAFile: true, status: 0, detail: '' });
  });
});
