import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { remoteFilePublishTarget } from '../helpers/fake-ssh.js';
import { useTempDirs } from '../helpers/temp-dir.js';
import { clearCalls, createLocalRemote, localRuntime, readCalls, resultData, runCli, type LocalRemote } from '../helpers/local-remote.js';
import { createEmptyManifest } from '../../src/core/manifest.js';
import { applyRemoteLinks, deployReceiver, finishPush, pushManifest, type ReceiverConfigPayload, type TransportRuntime } from '../../src/core/transport.js';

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
const uploaded = (calls: Array<{ command: string; stdin?: string }>) => calls.some((call) =>
  remoteFilePublishTarget(call.command) === 'sync_receiver.mjs' && Boolean(call.stdin)
);

describe('M1: one prepare call (Orca #644)', { timeout: 30_000 }, () => {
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

describe('M2: the cleanup view is this command\'s own scan (Orca #644)', { timeout: 30_000 }, () => {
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
    // mutation: bring back a --no-refresh safety net that force-pushes a skip skill absent from remote_hashes -> the file entry is forced to a new push (status 'new'), red
    const remote = await pushed(['a', 'b'], ['a', 'b']); // b stays a real directory, so the scan is not empty
    expect(runCli(remote, ['--json', 'push', 'alpha', '-y']).status).toBe(0);
    await rm(join(remote.remoteRoot, 'skills', 'a'), { recursive: true });
    await writeFile(join(remote.remoteRoot, 'skills', 'a'), 'not a directory\n', 'utf8');
    await clearCalls(remote);
    const run = runCli(remote, ['--json', '--no-refresh', 'push', 'alpha', '-y']);
    const calls = await readCalls(remote);
    const recorded = (JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')) as { skills: Record<string, { direction: string; status: string }> }).skills.a!;
    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(resultData(run)?.skipped).toEqual([{ skill: 'a', server: 'alpha' }]);
    expect({ status: recorded.status, rsync: calls.filter((call) => call.startsWith('rsync ')).length, ls: lsCalls(calls).length, scans: calls.filter((call) => / scan-skills$/.test(call)).length, stillAFile: (await lstat(join(remote.remoteRoot, 'skills', 'a'))).isFile() })
      .toEqual({ status: 'remote-unverifiable', rsync: 0, ls: 0, scans: 1, stillAFile: true });
  });
});

describe('M3: finish-push ends a push in one receiver call (Orca #644)', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();
  const now = '2026-12-08T00:00:00.000Z';
  async function world() {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    const agentDir = join(remote.root, 'remote', 'agents', 'claude');
    const srv = { name: 'alpha', host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: agentDir } };
    await mkdir(join(remote.remoteRoot, 'skills', 'welcome'), { recursive: true });
    await writeFile(join(remote.remoteRoot, 'skills', 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');
    const manifest = createEmptyManifest('alpha', now);
    manifest.skills.welcome = { local_hash: 'h', remote_hash: 'h', recorded_hash: 'h', direction: 'skip', status: 'in-sync', local_presence: 'present' };
    const config: ReceiverConfigPayload = { remote_agents: { claude: agentDir }, links: { welcome: ['claude'] } };
    const runtime = localRuntime(remote);
    await deployReceiver(srv, runtime, null);
    await clearCalls(remote);
    return { remote, srv, manifest, config, runtime, agentDir };
  }
  const snapshot = async (remote: LocalRemote, agentDir: string) => ({
    manifest: await readFile(join(remote.remoteRoot, 'manifest.json'), 'utf8'),
    config: await readFile(join(remote.remoteRoot, 'receiver_config.json'), 'utf8'),
    link: await readlink(join(agentDir, 'welcome'))
  });

  it('leaves the same manifest bytes, receiver_config.json bytes and links as the separate transport calls', async () => {
    // mutation: send the manifest as a plain JSON.stringify(manifest) instead of serializeManifest -> local_presence reaches manifest.json, red
    const before = await world();
    await pushManifest(before.srv, before.manifest, before.runtime);
    await applyRemoteLinks(before.srv, before.runtime, before.config, { preserveRemoteSkills: false });
    const expected = await snapshot(before.remote, before.agentDir);

    const after = await world();
    await finishPush(after.srv, after.runtime, after.manifest, after.config, { preserveRemoteSkills: false });
    const actual = await snapshot(after.remote, after.agentDir);

    // The two worlds have different temp roots, so compare with the root names normalised.
    const norm = (value: Awaited<ReturnType<typeof snapshot>>, remote: LocalRemote) => JSON.parse(JSON.stringify(value).split(remote.root).join('<root>'));
    expect(norm(actual, after.remote)).toEqual(norm(expected, before.remote));
    expect(actual.manifest).not.toContain('local_presence');
    expect(actual.manifest.endsWith('\n')).toBe(true);
    const calls = await readCalls(after.remote);
    expect(calls.filter((call) => / finish-push$/.test(call))).toHaveLength(1);
    expect(calls.some((call) => / write-manifest$/.test(call) || / apply-links-only/.test(call) || /cat > /.test(call) || remoteFilePublishTarget(call) !== undefined)).toBe(false);
  });

  it('a finish whose link step throws fails with the receiver\'s message and issues nothing after it', async () => {
    // mutation: swallow the receiver's failure in finishPush (treat any answer as applied) -> the push reports success, red
    const w = await world();
    await writeFile(join(w.remote.root, 'a-file'), 'x', 'utf8');
    const broken = { ...w.config, remote_agents: { claude: join(w.remote.root, 'a-file', 'agents') } };
    await expect(finishPush(w.srv, w.runtime, w.manifest, broken)).rejects.toThrow(/E_RECEIVER_FAILED: alpha's receiver failed `finish-push`: .*(ENOTDIR|EEXIST|not a directory)/);
    const calls = await readCalls(w.remote);
    expect(calls.at(-1)).toMatch(/ finish-push$/);
    // today's order is kept: the manifest was written before the link step failed
    expect(await readFile(join(w.remote.remoteRoot, 'manifest.json'), 'utf8')).toContain('"welcome"');
  });

  it('a receiver that refuses finish-push fails E_RECEIVER_UNSUPPORTED and no write-manifest or apply-links-only follows', async () => {
    // mutation: fall back to write-manifest + apply-links-only when finish-push is unsupported -> the follow-up calls appear, red
    const w = await world();
    await writeFile(join(w.remote.remoteRoot, 'sync_receiver.mjs'), '#!/usr/bin/env node\nthrow new Error(`Unsupported receiver command: ${process.argv[2]}`);\n', 'utf8');
    await expect(finishPush(w.srv, w.runtime, w.manifest, w.config)).rejects.toThrow(/E_RECEIVER_UNSUPPORTED.*finish-push.*remote upgrade/s);
    const calls = await readCalls(w.remote);
    expect(calls.filter((call) => / write-manifest$/.test(call) || / apply-links-only/.test(call))).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

describe('round-trip counts on the fake remote (Orca #644, spec §3 and §4.1)', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();
  const kind = (call: string): string => {
    if (call.startsWith('rsync --server')) return 'rsync-child'; // the real rsync re-executes the fake `rsync` as its own server half
    if (call.startsWith('rsync ')) return 'rsync';
    if (call.includes('SYNCSKILL_MD5')) return 'prepare';
    if (/ scan-skills$/.test(call)) return 'scan-skills';
    if (/ promote-skills /.test(call)) return 'promote-skills';
    if (/ finish-push$/.test(call)) return 'finish-push';
    if (/ sh -s /.test(call)) return 'bootstrap';
    if (remoteFilePublishTarget(call) === 'sync_receiver.mjs') return 'upload-receiver';
    return call; // anything else names itself, so an extra `ls`, `md5sum` or `write-manifest` shows in the diff
  };
  async function remoteWithSkill(): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    await mkdir(join(remote.root, 'remote', 'agents', 'claude'), { recursive: true });
    await writeFile(join(remote.syncDir, 'config.json'), `${JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: {}, links: {}, sources: {},
      servers: { alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: join(remote.root, 'remote', 'agents', 'claude') }, skills: { include: ['a', 'b'] } } }
    }, null, 2)}\n`, 'utf8');
    for (const name of ['a', 'b']) { // two skills: a single one takes the per-skill path, not the batch
      await mkdir(join(remote.syncDir, 'skills', name), { recursive: true });
      await writeFile(join(remote.syncDir, 'skills', name, 'SKILL.md'), `# ${name}\n`, 'utf8');
    }
    // macOS has no md5sum: the same shim local-remote-truth.test.ts uses, so a deployed receiver can read as current.
    await writeFile(join(remote.bin, 'md5sum'), `#!${process.execPath}\nconst {createHash} = require('node:crypto');\nconst {readFileSync} = require('node:fs');\nconsole.log(createHash('md5').update(readFileSync(process.argv[2])).digest('hex'));\n`, { mode: 0o755 });
    return remote;
  }

  it('a fresh server: prepare, bootstrap, upload, scan, rsync, promote, finish (6 ssh + 1 rsync)', async () => {
    // mutations: keep the `ls`; keep the separate md5sum call; keep `write-manifest` (+ apply-links-only) in push -> the list gains an entry, red
    const remote = await remoteWithSkill();
    expect(runCli(remote, ['--json', 'push', 'alpha', '-y']).status).toBe(0);
    expect((await readCalls(remote)).map(kind).filter((name) => name !== 'rsync-child')).toEqual(['prepare', 'bootstrap', 'upload-receiver', 'scan-skills', 'rsync', 'promote-skills', 'finish-push']);
  });

  it('a current server: prepare, scan, rsync, promote, finish (4 ssh + 1 rsync)', async () => {
    // mutations: as above
    const remote = await remoteWithSkill();
    expect(runCli(remote, ['--json', 'push', 'alpha', '-y']).status).toBe(0);
    for (const name of ['a', 'b']) await writeFile(join(remote.syncDir, 'skills', name, 'SKILL.md'), `# ${name} changed\n`, 'utf8');
    await clearCalls(remote);
    expect(runCli(remote, ['--json', 'push', 'alpha', '-y']).status).toBe(0);
    expect((await readCalls(remote)).map(kind).filter((name) => name !== 'rsync-child')).toEqual(['prepare', 'scan-skills', 'rsync', 'promote-skills', 'finish-push']);
  });
});
