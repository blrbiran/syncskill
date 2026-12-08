import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';
import { pushSkillDirectories } from '../../src/core/transport.js';
import { clearCalls, createLocalRemote, localRuntime, readCalls, resultData, runCli, type LocalRemote } from '../helpers/local-remote.js';

/**
 * Orca #644, spec docs/superpowers/specs/2026-12-08-batched-skill-transfer-design.md: a push sends every skill whose
 * local directory is a real directory named after it in ONE rsync and promotes them with ONE receiver call, instead of
 * an rsync and a promote (a remote Node start) per skill. Failure stays per skill (#623); nothing is left behind (#426).
 */
const RECEIVER = fileURLToPath(new URL('../../src/receiver/sync_receiver.mjs', import.meta.url));

async function writeSkill(dir: string, body: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), body, 'utf8');
}

async function writeConfig(remote: LocalRemote, include: string[]): Promise<void> {
  await mkdir(join(remote.root, 'remote', 'agents', 'claude'), { recursive: true });
  await writeFile(join(remote.syncDir, 'config.json'), `${JSON.stringify({
    version: 1, conflict_resolution: 'manual', agents: {}, links: {}, sources: {},
    servers: { alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: join(remote.root, 'remote', 'agents', 'claude') }, skills: { include } } }
  }, null, 2)}\n`, 'utf8');
}

const pushedOf = (run: ReturnType<typeof runCli>) => ((resultData(run)?.pushed ?? []) as Array<{ skill: string }>).map((entry) => entry.skill).sort();
const remoteEntries = async (remote: LocalRemote) => (await readdir(join(remote.remoteRoot, 'skills'))).sort();

describe('batched skill transfer (Orca #644)', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();
  async function skills(names: string[]): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    await writeConfig(remote, names);
    for (const name of names) await writeSkill(join(remote.syncDir, 'skills', name), `# ${name}\n`);
    return remote;
  }

  it('three skills travel in one rsync and one promote-skills, and land as real trees', async () => {
    const remote = await skills(['a', 'b', 'c']);
    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    const calls = await readCalls(remote);
    expect({
      status: run.status,
      pushed: pushedOf(run),
      rsync: calls.filter((call) => call.startsWith('rsync -az')).length,
      batchPromotes: calls.filter((call) => / promote-skills /.test(call)).length,
      singlePromotes: calls.filter((call) => / promote-skill /.test(call)).length,
      // Orca #644: the receiver is checked once per command, not before the scan and again before the links.
      receiverChecks: calls.filter((call) => call.startsWith('ssh ') && / md5sum /.test(call)).length,
      ssh: calls.filter((call) => call.startsWith('ssh ')).length,
      remote: await remoteEntries(remote),
      body: await readFile(join(remote.remoteRoot, 'skills', 'b', 'SKILL.md'), 'utf8')
    }).toEqual({ status: 0, pushed: ['a', 'b', 'c'], rsync: 1, batchPromotes: 1, singlePromotes: 0, receiverChecks: 1, ssh: 10, remote: ['a', 'b', 'c'], body: '# b\n' });
  });

  it('a source whose root is a symlink goes the per-skill way and lands as files, not a link (review C1)', async () => {
    const remote = await skills(['a']);
    expect(runCli(remote, ['--json', 'push', 'alpha', '-y']).status).toBe(0); // deploys the receiver
    await clearCalls(remote);
    const elsewhere = join(remote.root, 'elsewhere');
    await writeSkill(join(elsewhere, 'x'), '# x\n');
    await writeSkill(join(elsewhere, 'real-c'), '# c\n');
    await symlink(join(elsewhere, 'real-c'), join(elsewhere, 'c'));
    const server = { name: 'alpha', host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: {} };
    const result = await pushSkillDirectories(server as never, [
      { skill: 'a', sourceDir: join(remote.syncDir, 'skills', 'a') },
      { skill: 'x', sourceDir: join(elsewhere, 'x') },
      { skill: 'c', sourceDir: join(elsewhere, 'c') }
    ], localRuntime(remote));
    const calls = await readCalls(remote);
    expect({
      result: { pushed: result.pushed, failed: result.failed.length, vanished: result.vanished },
      rsync: calls.filter((call) => call.startsWith('rsync -az')).length,
      batchPromotes: calls.filter((call) => / promote-skills /.test(call)).length,
      singlePromotes: calls.filter((call) => / promote-skill /.test(call)).length,
      cIsLink: (await lstat(join(remote.remoteRoot, 'skills', 'c'))).isSymbolicLink(),
      cBody: await readFile(join(remote.remoteRoot, 'skills', 'c', 'SKILL.md'), 'utf8')
    }).toEqual({ result: { pushed: ['a', 'x', 'c'], failed: 0, vanished: [] }, rsync: 2, batchPromotes: 1, singlePromotes: 1, cIsLink: false, cBody: '# c\n' });
  });

  it('a batch rsync failure falls back per skill: the failing skill fails alone, no staging tree is left', async () => {
    const remote = await skills(['a', 'b', 'c']);
    const run = runCli(remote, ['--json', 'push', 'alpha', '-y'], { LRT_RSYNC_FAIL: 'b' });
    const failed = (resultData(run)?.failed ?? []) as Array<{ skill: string; code?: string }>;
    expect({
      status: run.status,
      failed: failed.map((entry) => [entry.skill, entry.code]),
      pushed: pushedOf(run),
      leftovers: (await remoteEntries(remote)).filter((name) => name.startsWith('.'))
    }).toEqual({ status: 5, failed: [['b', 'E_REMOTE_TRANSPORT']], pushed: ['a', 'c'], leftovers: [] });
  });
});

describe('receiver promote-skills (Orca #644)', () => {
  const tempDirs = useTempDirs();
  async function root(): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'syncskill-promote-')));
    tempDirs.push(dir);
    await mkdir(join(dir, 'skills'), { recursive: true });
    return dir;
  }
  const promote = (syncRoot: string, batch: string, names: unknown) => spawnSync(process.execPath, [RECEIVER, 'promote-skills', batch], {
    input: JSON.stringify(names), encoding: 'utf8', env: { ...process.env, SYNCSKILL_ROOT: syncRoot }
  });

  it('promotes every listed tree, reports a missing, unsafe or repeated name without stopping, ignores an unlisted tree, and removes the batch root', async () => {
    const syncRoot = await root();
    const skillsDir = join(syncRoot, 'skills');
    await writeSkill(join(skillsDir, 'x'), '# old x\n');
    const batch = join(skillsDir, '..batch.staging-t1');
    for (const name of ['x', 'y', 'unlisted']) await writeSkill(join(batch, name), `# new ${name}\n`);
    const result = promote(syncRoot, batch, ['x', 'missing', '../evil', 'y', 'x']);
    const answer = JSON.parse(result.stdout.trim()) as { promoted: string[]; failed: Array<{ skill: string; message: string }> };
    expect({
      status: result.status,
      promoted: answer.promoted,
      failed: answer.failed.map((row) => row.skill),
      x: await readFile(join(skillsDir, 'x', 'SKILL.md'), 'utf8'),
      entries: (await readdir(skillsDir)).sort()
    }).toEqual({ status: 0, promoted: ['x', 'y'], failed: ['missing', '../evil', 'x'], x: '# new x\n', entries: ['x', 'y'] });
  });

  it('refuses a batch path that is not a direct ..batch.staging child of skills/', async () => {
    const syncRoot = await root();
    const outside = join(syncRoot, '..batch.staging-t2');
    await writeSkill(join(outside, 'x'), '# x\n');
    const wrongName = join(syncRoot, 'skills', '.x.staging-t2');
    await mkdir(wrongName, { recursive: true });
    expect([promote(syncRoot, outside, ['x']).status, promote(syncRoot, wrongName, ['x']).status]).toEqual([1, 1]);
    await rename(outside, `${outside}-kept`);
    expect((await readdir(join(syncRoot, 'skills'))).sort()).toEqual(['.x.staging-t2']);
  });
});
