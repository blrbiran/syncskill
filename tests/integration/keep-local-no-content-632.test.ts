import { access, mkdir, readFile, readlink, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../../src/cli/exit-codes.js';
import { hashSkillDirectory, type ManifestSkillState, type ServerManifest } from '../../src/core/manifest.js';
import { pullFromServer, pushToServers } from '../../src/core/sync_engine.js';
import { clearCalls, createLocalRemote, errorCode, localRuntime, readCalls, resultData, runCli, type LocalRemote } from '../helpers/local-remote.js';
import { useTempDirs } from '../helpers/temp-dir.js';

const localSkill = (remote: LocalRemote, name: string) => join(remote.syncDir, 'skills', name);
const remoteSkill = (remote: LocalRemote, name: string) => join(remote.remoteRoot, 'skills', name);
const localManifest = (remote: LocalRemote, server = 'alpha') => join(remote.syncDir, 'manifests', `${server}.json`);
const remoteManifest = (remote: LocalRemote) => join(remote.remoteRoot, 'manifest.json');
const readManifest = async (path: string): Promise<ServerManifest> => JSON.parse(await readFile(path, 'utf8'));
const edit = '---\nname: s1\ndescription: d\n---\nREMOTE EDIT\n';
const s1 = { skill: 's1', server: 'alpha' };
const s2 = { skill: 's2', server: 'alpha' };

async function writeConfig(remote: LocalRemote, policy = 'manual', include = ['s1', 's2']) {
  const agent = join(remote.root, 'remote', 'agents', 'claude');
  await mkdir(agent, { recursive: true });
  await writeFile(join(remote.syncDir, 'config.json'), JSON.stringify({
    version: 1,
    conflict_resolution: policy,
    agents: {},
    links: {},
    servers: {
      alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: agent }, skills: { include } }
    },
    sources: {}
  }));
}

function approvePush(remote: LocalRemote, ...args: string[]) {
  return runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y', ...args]);
}

function expectOrphanCleanup(remote: LocalRemote, row: ManifestSkillState) {
  return Promise.all([
    expect(readFile(join(remoteSkill(remote, 's1'), 'SKILL.md'), 'utf8')).resolves.toBe(edit),
    expect(access(remoteSkill(remote, 's2'))).rejects.toMatchObject({ code: 'ENOENT' }),
    expect(readManifest(remoteManifest(remote))).resolves.toMatchObject({ skills: { s1: row } })
  ]);
}

// The real CLI and receiver communicate only through the temp fixture's fake SSH and rsync.
describe('#632 keep-local with no local content', { timeout: 60_000 }, () => {
  const tempDirs = useTempDirs();

  async function seed(): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    await writeFile(join(remote.bin, 'md5sum'), `#!${process.execPath}
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
console.log(createHash('md5').update(readFileSync(process.argv[2])).digest('hex'));
`, { mode: 0o755 });
    await writeConfig(remote);
    for (const name of ['s1', 's2']) {
      const path = localSkill(remote, name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\nv1\n`);
    }
    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(resultData(run)?.pushed).toEqual([s1, s2]);
    return remote;
  }

  async function missingLocalConflict() {
    const remote = await seed();
    await writeFile(join(remoteSkill(remote, 's1'), 'SKILL.md'), edit);
    for (const name of ['s1', 's2']) await rename(localSkill(remote, name), join(remote.root, `${name}.away`));
    const baseline = (await readManifest(localManifest(remote))).skills.s1.recorded_hash;
    expect(baseline).toEqual(expect.any(String));
    return { remote, baseline };
  }

  it.each(['flag', 'config'])('retains the conflict and baseline with keep-local from %s', async (policySource) => {
    const { remote, baseline } = await missingLocalConflict();
    await writeConfig(remote, policySource === 'flag' ? 'keep-remote' : 'keep-local');
    const run = approvePush(remote, ...(policySource === 'flag' ? ['--on-conflict', 'keep-local'] : []));
    const data = resultData(run);
    expect({ status: run.status, conflicts: data?.conflicts }).toEqual({ status: ExitCode.DIRTY_SKIP, conflicts: [s1] });
    expect(data?.warnings).toContainEqual({
      code: 'keep-local-no-local-content', server: 'alpha', detail: expect.stringContaining('syncskill resolve s1 --remote')
    });
    const row = (await readManifest(localManifest(remote))).skills.s1;
    expect(row).toMatchObject({ direction: 'conflict', local_hash: null, recorded_hash: baseline, remote_hash: expect.any(String) });
    expect(row.remote_hash).not.toBe(baseline);
    expect(data?.deleted).toEqual([s2]);
    await expectOrphanCleanup(remote, row);
  });

  it.each(['plain', 'skip'])('preserves the edited orphan during approved %s push', async (policy) => {
    const { remote, baseline } = await missingLocalConflict();
    const skip = policy === 'skip';
    if (skip) await writeConfig(remote, 'keep-local', ['s2']);
    const run = approvePush(remote, ...(skip ? ['--on-conflict', 'skip'] : []));
    const data = resultData(run);
    expect({ status: run.status, conflicts: data?.conflicts, deleted: data?.deleted }).toEqual({
      status: skip ? 0 : ExitCode.DIRTY_SKIP,
      conflicts: skip ? [] : [s1],
      deleted: [s2]
    });
    expect(data?.warnings).toContainEqual({ code: 'remote-changed-kept', server: 'alpha', detail: 's1' });
    expect(data?.warnings).not.toContainEqual(expect.objectContaining({ code: 'keep-local-no-local-content' }));
    const row = (await readManifest(localManifest(remote))).skills.s1;
    expect(row.recorded_hash).toBe(baseline);
    await expectOrphanCleanup(remote, row);
  });

  it('compares the edit to the baseline from before conflict policy', async () => {
    const remote = await seed();
    await writeConfig(remote, 'keep-local', ['s2']);
    await writeFile(join(localSkill(remote, 's1'), 'SKILL.md'), 'local edit\n');
    await writeFile(join(remoteSkill(remote, 's1'), 'SKILL.md'), edit);
    const run = approvePush(remote);
    expect(resultData(run)?.deleted).toEqual([]);
    expect(resultData(run)?.warnings).toContainEqual({ code: 'remote-changed-kept', server: 'alpha', detail: 's1' });
    await expect(readFile(join(remoteSkill(remote, 's1'), 'SKILL.md'), 'utf8')).resolves.toBe(edit);
  });

  it('explicit abort overrides configured keep-local before any cleanup', async () => {
    const { remote } = await missingLocalConflict();
    await writeConfig(remote, 'keep-local');
    const before = await readFile(remoteManifest(remote));
    const run = approvePush(remote, '--on-conflict', 'abort');
    expect({ status: run.status, code: errorCode(run) }).toEqual({ status: ExitCode.CONFLICT_UNRESOLVED, code: 'E_CONFLICT' });
    await expect(readFile(remoteManifest(remote))).resolves.toEqual(before);
    await expect(access(remoteSkill(remote, 's2'))).resolves.toBeUndefined();
  });

  it('pull refuses keep-local with no content and still pulls another skill', async () => {
    const { remote, baseline } = await missingLocalConflict();
    await writeFile(join(remoteSkill(remote, 's2'), 'SKILL.md'), 'separate remote skill\n');
    await rename(remoteSkill(remote, 's2'), remoteSkill(remote, 'new-skill'));
    const run = runCli(remote, ['--json', 'pull', 'alpha', '-y', '--on-conflict', 'keep-local']);
    expect({ status: run.status, conflicts: resultData(run)?.conflicts, pulled: resultData(run)?.pulled }).toEqual({
      status: ExitCode.DIRTY_SKIP, conflicts: [s1], pulled: [{ skill: 'new-skill', server: 'alpha' }]
    });
    expect(resultData(run)?.warnings).toContainEqual({
      code: 'keep-local-no-local-content', server: 'alpha', detail: expect.stringContaining('syncskill pull alpha')
    });
    expect((await readManifest(localManifest(remote))).skills.s1.recorded_hash).toBe(baseline);
  });

  it('keeps the remote bytes and baseline when the local directory is empty', async () => {
    const remote = await seed();
    const local = localSkill(remote, 's1');
    const remoteFile = join(remoteSkill(remote, 's1'), 'SKILL.md');
    await rename(local, join(remote.root, 's1.away'));
    await mkdir(local);
    await writeFile(remoteFile, edit);
    const observed = await readManifest(remoteManifest(remote));
    const row = observed.skills.s1;
    observed.skills.s1 = {
      ...row,
      local_hash: await hashSkillDirectory(local),
      remote_hash: await hashSkillDirectory(remoteSkill(remote, 's1')),
      direction: 'conflict',
      status: 'conflict'
    };
    const before = `${JSON.stringify(observed, null, 2)}\n`;
    await writeFile(remoteManifest(remote), before);
    await clearCalls(remote);

    const [result] = await pushToServers(remote.home, ['alpha'], {
      runtime: localRuntime(remote), now: observed.updated_at, onConflict: 'keep-local', yes: true, yesDestructive: true, json: true
    });
    expect({ conflicts: result.conflicted_skills, pushed: result.pushed_skills, deleted: result.deleted_skills })
      .toEqual({ conflicts: ['s1'], pushed: [], deleted: [] });
    expect(result.warnings).toContainEqual({ code: 'keep-local-no-local-content', detail: expect.stringContaining('syncskill resolve s1 --remote') });
    expect((await readManifest(localManifest(remote))).skills.s1).toEqual(observed.skills.s1);
    expect(await readCalls(remote)).not.toContainEqual(expect.stringMatching(/^rsync | rm -rf /));
    await expect(readFile(remoteFile, 'utf8')).resolves.toBe(edit);
    await expect(readFile(remoteManifest(remote), 'utf8')).resolves.toBe(before);

    const restored = '---\nname: s1\ndescription: d\n---\nLOCAL EDIT\n';
    await writeFile(join(local, 'SKILL.md'), restored);
    const control = approvePush(remote, '--on-conflict', 'keep-local');
    expect(control.status, control.stdout + control.stderr).toBe(0);
    expect(resultData(control)?.pushed).toEqual([s1]);
    await expect(readFile(remoteFile, 'utf8')).resolves.toBe(restored);
  });

  it.each(['automatic', 'manual'])('keeps local when SKILL.md links to a regular file in the skill (%s)', async (mode) => {
    const remote = await seed();
    const local = localSkill(remote, 's1');
    await rename(join(local, 'SKILL.md'), join(local, 'content.md'));
    const content = '---\nname: s1\ndescription: d\n---\nLOCAL EDIT THROUGH LINK\n';
    await writeFile(join(local, 'content.md'), content);
    await symlink('content.md', join(local, 'SKILL.md'));
    await writeFile(join(remoteSkill(remote, 's1'), 'SKILL.md'), edit);

    if (mode === 'manual') {
      const refresh = runCli(remote, ['--json', 'refresh', 'alpha']);
      expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
      expect((await readManifest(localManifest(remote))).skills.s1.direction).toBe('conflict');
      const resolve = runCli(remote, ['--json', '--no-refresh', 'resolve', 's1', '--local']);
      expect(resolve.status, resolve.stdout + resolve.stderr).toBe(0);
    }
    const push = approvePush(remote, ...(mode === 'automatic' ? ['--on-conflict', 'keep-local'] : []));
    expect(push.status, push.stdout + push.stderr).toBe(0);
    expect(resultData(push)?.pushed).toEqual([s1]);
    const remoteFile = join(remoteSkill(remote, 's1'), 'SKILL.md');
    await expect(readlink(remoteFile)).resolves.toBe('content.md');
    await expect(readFile(remoteFile, 'utf8')).resolves.toBe(content);
  });

  it.each(['missing', 'empty'])('cross-server preferred-local keeps conflicts with %s local directories in push and pull plans', async (presence) => {
    const { remote, baseline } = await missingLocalConflict();
    if (presence === 'empty') await mkdir(localSkill(remote, 's1'));
    const options = { runtime: localRuntime(remote), dryRun: true, remoteRead: true, json: true, preferLocalSkillsByServer: { alpha: ['s1'] } };
    const [push] = await pushToServers(remote.home, ['alpha'], options);
    const pull = await pullFromServer(remote.home, 'alpha', options);
    for (const result of [push, pull]) {
      expect(result.conflicted_skills).toEqual(['s1']);
      expect(result.manifest.skills.s1.recorded_hash).toBe(baseline);
      expect(result.warnings).toContainEqual({ code: 'keep-local-no-local-content', detail: expect.stringContaining('s1') });
    }
  });

  it('refuses cached local content before resolving any tracked row', async () => {
    const remote = await seed();
    await writeFile(join(localSkill(remote, 's1'), 'SKILL.md'), 'local edit\n');
    await writeFile(join(remoteSkill(remote, 's1'), 'SKILL.md'), edit);
    const refresh = runCli(remote, ['--json', 'refresh', 'alpha']);
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    const before = await readManifest(localManifest(remote));
    expect(before.skills.s1).toMatchObject({ direction: 'conflict', local_hash: expect.any(String) });
    await writeFile(localManifest(remote, 'beta'), JSON.stringify({ ...before, server: 'beta' }));
    const paths = ['alpha', 'beta'].map((server) => localManifest(remote, server));
    const snapshot = () => Promise.all(paths.map((path) => readFile(path, 'utf8')));
    const stored = await snapshot();
    await rename(localSkill(remote, 's1'), join(remote.root, 's1.away'));

    for (const flags of [['--local'], ['--local', '--diff']]) {
      const run = runCli(remote, ['--json', '--no-refresh', 'resolve', 's1', ...flags]);
      expect({ status: run.status, code: errorCode(run), manifests: await snapshot() }).toEqual({
        status: ExitCode.CONFLICT_UNRESOLVED, code: 'E_CONFLICT', manifests: stored
      });
    }
    const resolve = runCli(remote, ['--json', 'resolve', 's1', '--remote']);
    expect(resolve.status, resolve.stdout + resolve.stderr).toBe(0);
    const pull = runCli(remote, ['--json', 'pull', 'alpha', '-y']);
    expect(pull.status, pull.stdout + pull.stderr).toBe(0);
    await expect(readFile(join(localSkill(remote, 's1'), 'SKILL.md'), 'utf8')).resolves.toBe(edit);
  });

  it('online preview and execution use live membership while offline preview uses cached membership', async () => {
    const remote = await seed();
    for (const name of ['s1', 's2']) await rename(localSkill(remote, name), join(remote.root, `${name}.away`));
    await rename(remoteSkill(remote, 's2'), join(remote.root, 'remote-s2.away'));
    const cached = await readManifest(localManifest(remote));
    cached.skills.s1.remote_hash = null;
    await writeFile(localManifest(remote), JSON.stringify(cached));
    const before = await readFile(remoteManifest(remote));
    await clearCalls(remote);

    const offline = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);
    expect(offline.status, offline.stdout + offline.stderr).toBe(0);
    expect(resultData(offline)).toMatchObject({ remote_state: { source: 'cache' }, deleted: [s2] });
    expect(await readCalls(remote)).toEqual([]);

    const online = runCli(remote, ['--json', 'push', 'alpha', '--dry-run', '--remote']);
    expect(online.status, online.stdout + online.stderr).toBe(0);
    expect(resultData(online)).toMatchObject({ remote_state: { source: 'remote' }, deleted: [s1] });
    await expect(readFile(remoteManifest(remote))).resolves.toEqual(before);
    await expect(access(remoteSkill(remote, 's1'))).resolves.toBeUndefined();
    const real = approvePush(remote);
    expect(real.status, real.stdout + real.stderr).toBe(0);
    expect(resultData(real)?.deleted).toEqual([s1]);
  });
});
