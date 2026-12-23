import { access, copyFile, mkdir, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { hashSkillDirectory } from '../../src/core/manifest.js';
import { pullSkillDirectories, pushSkillDirectories } from '../../src/core/transport.js';
import { holdsGitMetadata } from '../../src/utils/skill-tree.js';
import { createLocalRemote, localRuntime, resultData, runCli, type LocalRemote } from '../helpers/local-remote.js';
import { useTempDirs } from '../helpers/temp-dir.js';

/** Spec docs/superpowers/specs/2026-12-23-git-metadata-invisible-design.md (Orca #758, #629). */
const STALE = 'b'.repeat(32);

async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), text, 'utf8');
  }
}
/** What an old `update` left behind: a real repository at the root and a gitfile below. */
async function addGit(dir: string): Promise<void> {
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    if (run.status !== 0) throw new Error(run.stderr);
  };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'unpushed work');
  await write(dir, { 'sub/.git': 'gitdir: elsewhere', 'sub/f.md': 'below\n' });
}
const kept = async (root: string): Promise<string[]> => readdir(join(root, 'replaced')).catch(() => []);
const missing = (path: string) => access(path).then(() => false, () => true);
async function expectWholeRepository(dir: string): Promise<void> {
  expect(spawnSync('git', ['log', '--format=%s'], { cwd: dir, encoding: 'utf8' }).stdout).toBe('unpushed work\n');
  expect(await readFile(join(dir, 'sub', '.git'), 'utf8')).toBe('gitdir: elsewhere');
}

describe('Git metadata is not skill content', { timeout: 60_000 }, () => {
  const tempDirs = useTempDirs();

  async function world() {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    const agent = join(remote.root, 'remote', 'agents', 'claude');
    await mkdir(agent, { recursive: true });
    await write(remote.syncDir, { 'config.json': JSON.stringify({
      version: 1, conflict_resolution: 'manual', pull_backup: false, agents: {}, links: { s: ['claude'] }, sources: {},
      servers: { alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: agent }, skills: { include: ['s', 'other'] } } }
    }) });
    await copyFile(fileURLToPath(new URL('../../src/receiver/sync_receiver.mjs', import.meta.url)), join(remote.remoteRoot, 'sync_receiver.mjs'));
    // `status --remote` compares the receiver by md5sum, which this PATH does not have.
    await writeFile(join(remote.bin, 'md5sum'), `#!${process.execPath}\nconst {createHash} = require('node:crypto');\nconst {readFileSync} = require('node:fs');\nconsole.log(createHash('md5').update(readFileSync(process.argv[2])).digest('hex'));\n`, { mode: 0o755 });
    const local = join(remote.syncDir, 'skills', 's'), far = join(remote.remoteRoot, 'skills', 's');
    for (const dir of [local, far]) await write(dir, { 'SKILL.md': '# s\n', 'sub/f.md': 'below\n' });
    for (const root of [remote.syncDir, remote.remoteRoot]) await write(join(root, 'skills', 'other'), { 'SKILL.md': '# other\n' });
    return { remote, agent, local, far };
  }
  async function manifest(remote: LocalRemote, dir: string, recorded: string): Promise<void> {
    const hash = await hashSkillDirectory(dir);
    await write(remote.syncDir, { 'manifests/alpha.json': JSON.stringify({ version: 1, server: 'alpha', updated_at: '2026-01-01T00:00:00.000Z',
      skills: { s: { local_hash: hash, remote_hash: hash, recorded_hash: recorded, direction: 'skip', status: 'in-sync' } } }) });
  }
  const recordedOf = async (remote: LocalRemote) =>
    JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')).skills.s.recorded_hash;
  const ok = (run: ReturnType<typeof runCli>) => { expect(run.status, run.stdout + run.stderr).toBe(0); return run; };

  it('a copy that differs only by .git is in sync, re-records its baseline and gets its links', async () => {
    const { remote, agent, local, far } = await world();
    await addGit(local);
    await addGit(far);
    const hash = await hashSkillDirectory(local);
    await manifest(remote, local, STALE);

    const push = ok(runCli(remote, ['--json', 'push', 'alpha', '-y']));
    expect(resultData(push)?.pushed).toEqual([]);
    expect(await recordedOf(remote)).toBe(hash);
    expect(await readFile(join(agent, 's', 'SKILL.md'), 'utf8')).toBe('# s\n');
    expect(await readlink(join(agent, 's'))).toContain('skills/s');

    spawnSync('git', ['status'], { cwd: local });
    const status = ok(runCli(remote, ['--json', 'status', '--remote']));
    expect(status.stdout).toContain('"in-sync"');
    expect(await hashSkillDirectory(local)).toBe(hash);
    for (const dir of [local, far]) await expectWholeRepository(dir);
    const doctor = runCli(remote, ['--json', 'doctor']);
    expect(doctor.stdout).not.toMatch(/git.?metadata/i);
  });

  it('a stale baseline with one edited side is a conflict; keep-remote sets the local repository aside', async () => {
    const { remote, local, far } = await world();
    await addGit(local);
    await manifest(remote, local, STALE);
    await write(far, { 'SKILL.md': '# edited there\n' });

    const refused = runCli(remote, ['--json', 'pull', 'alpha', '-y']);
    expect(resultData(refused)?.conflicts).toEqual([{ skill: 's', server: 'alpha' }]);
    const pull = ok(runCli(remote, ['--json', 'pull', 'alpha', '-y', '--on-conflict', 'keep-remote']));

    expect(await readFile(join(local, 'SKILL.md'), 'utf8')).toBe('# edited there\n');
    expect(await holdsGitMetadata(local)).toBe(false);
    const [name] = await kept(remote.syncDir);
    await expectWholeRepository(join(remote.syncDir, 'replaced', name!));
    expect(resultData(pull)?.warnings).toContainEqual(expect.objectContaining({ code: 'git-metadata-kept', path: join(remote.syncDir, 'replaced', name!) }));
  });

  it.each(['batch', 'single', 'json'] as const)('%s push replaces the content and sets a remote repository aside', async (route) => {
    const { remote, local, far } = await world();
    await addGit(local);
    await addGit(far);
    await write(local, { 'SKILL.md': '# edited here\n' });
    const skills = route === 'batch' ? ['s', 'other'] : ['s'];
    const noRsync = route !== 'json' ? {} : { before: async (file: string) => {
      if (file === 'rsync') throw Object.assign(new Error('spawn rsync ENOENT'), { code: 'ENOENT' });
    } };

    const answer = await pushSkillDirectories({ name: 'alpha', host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: {} } as never,
      skills.map((skill) => ({ skill, sourceDir: join(remote.syncDir, 'skills', skill) })), localRuntime(remote, noRsync));

    expect(answer).toMatchObject({ pushed: skills, failed: [] });
    expect(await hashSkillDirectory(far)).toBe(await hashSkillDirectory(local));
    expect(await holdsGitMetadata(far)).toBe(false);
    const names = await kept(remote.remoteRoot);
    expect(names).toHaveLength(1);
    await expectWholeRepository(join(remote.remoteRoot, 'replaced', names[0]!));
    expect((await readdir(join(remote.remoteRoot, 'skills'))).sort()).toEqual(['other', 's']);
  });

  it.each(['batch', 'single', 'json'] as const)('%s pull replaces the content and sets a local repository aside', async (route) => {
    const { remote, local, far } = await world();
    await addGit(local);
    // The directory that held the nested .git is a file on the remote now.
    await rm(join(far, 'sub'), { recursive: true });
    await write(far, { 'SKILL.md': '# edited there\n', sub: 'a file now\n' });
    const skills = route === 'batch' ? ['s', 'other'] : ['s'];
    const noRsync = route !== 'json' ? {} : { before: async (file: string) => {
      if (file === 'rsync') throw Object.assign(new Error('spawn rsync ENOENT'), { code: 'ENOENT' });
    } };

    const answer = await pullSkillDirectories({ name: 'alpha', host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: {} } as never,
      skills.map((skill) => ({ skill, targetDir: join(remote.syncDir, 'skills', skill) })), localRuntime(remote, noRsync));

    expect(answer).toMatchObject({ pulled: skills, failed: [], kept: [{ skill: 's' }] });
    expect(await hashSkillDirectory(local)).toBe(await hashSkillDirectory(far));
    await expectWholeRepository(answer.kept[0]!.path);
    expect((await readdir(join(remote.syncDir, 'skills'))).sort()).toEqual(['other', 's']);
  });

  it('a nested .git alone is enough to set the replaced copy aside', async () => {
    const { remote, local, far } = await world();
    await write(local, { 'sub/.git': 'gitdir: elsewhere' });
    await write(far, { 'SKILL.md': '# edited there\n' });
    const answer = await pullSkillDirectories({ name: 'alpha', host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: {} } as never,
      [{ skill: 's', targetDir: local }], localRuntime(remote));
    expect(await readFile(join(answer.kept[0]!.path, 'sub', '.git'), 'utf8')).toBe('gitdir: elsewhere');
    expect(await readFile(join(local, 'SKILL.md'), 'utf8')).toBe('# edited there\n');
  });

  it('a transfer that fails leaves the old tree live', async () => {
    const { remote, local } = await world();
    await addGit(local);
    const failing = localRuntime(remote, { before: async (file: string) => { if (file === 'rsync') throw new Error('rsync: injected'); } });
    const answer = await pullSkillDirectories({ name: 'alpha', host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: {} } as never,
      [{ skill: 's', targetDir: local }], failing);
    expect(answer.failed).toHaveLength(1);
    await expectWholeRepository(local);
    expect(await kept(remote.syncDir)).toEqual([]);
  });

  it('a deletion on either side sets the repository aside', async () => {
    const { remote, local, far } = await world();
    await manifest(remote, local, await hashSkillDirectory(local));
    await addGit(local);
    await rm(far, { recursive: true });
    ok(runCli(remote, ['--json', 'pull', 'alpha', '-y', '--on-remote-deletion', 'delete']));
    expect(await missing(local)).toBe(true);
    const [name] = await kept(remote.syncDir);
    await expectWholeRepository(join(remote.syncDir, 'replaced', name!));

    await write(far, { 'SKILL.md': '# s\n', 'sub/f.md': 'below\n' });
    await addGit(far);
    const receiver = JSON.stringify(join(remote.remoteRoot, 'sync_receiver.mjs'));
    await localRuntime(remote).exec('ssh', ['alpha.test', 'node', receiver, 'remove-skills', 's', 'other', 'not-there']);
    expect(await readdir(join(remote.remoteRoot, 'skills'))).toEqual([]);
    const names = await kept(remote.remoteRoot);
    expect(names).toEqual([expect.stringMatching(/^s-/)]);
    await expectWholeRepository(join(remote.remoteRoot, 'replaced', names[0]!));
    await expect(localRuntime(remote).exec('ssh', ['alpha.test', 'node', receiver, 'remove-skills', '../x'])).rejects.toThrow();
  });

  it('a managed directory holding only .git or .DS_Store is an empty copy', async () => {
    const { remote, local, far } = await world();
    await manifest(remote, local, await hashSkillDirectory(local));
    await addGit(local);
    for (const path of ['SKILL.md', 'sub/f.md']) await rm(join(local, path));
    await write(local, { '.DS_Store': 'x' });
    await write(far, { 'SKILL.md': '# edited there\n' });
    ok(runCli(remote, ['--json', 'pull', 'alpha', '-y', '--on-conflict', 'keep-remote']));
    expect(await readFile(join(local, 'SKILL.md'), 'utf8')).toBe('# edited there\n');
    expect(await kept(remote.syncDir)).toHaveLength(1);
  });
});
