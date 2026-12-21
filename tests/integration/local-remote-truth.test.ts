import { access, chmod, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { applyRemoteLinks } from '../../src/core/transport.js';
import { syncServers } from '../../src/core/sync_engine.js';
import { hashSkillDirectory } from '../../src/core/manifest.js';
import { useTempDirs } from '../helpers/temp-dir.js';
import { createLocalRemote, errorCode, localRuntime, readCalls, remoteWrites, resultData, runCli, type LocalRemote } from '../helpers/local-remote.js';

/**
 * Spec docs/superpowers/specs/2026-12-02-local-and-remote-truth-design.md §10. The remote is a local temp directory
 * served by the real receiver through fake ssh/rsync (tests/helpers/local-remote.ts); nothing touches ~/.syncskill.
 */

async function writeSkill(dir: string, body: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), body, 'utf8');
  return hashSkillDirectory(dir);
}

async function writeConfig(remote: LocalRemote, extra: { include?: string[]; sources?: Record<string, unknown>; links?: Record<string, string[]>; conflict?: string; agents?: Record<string, string> } = {}): Promise<void> {
  await mkdir(join(remote.root, 'remote', 'agents', 'claude'), { recursive: true });
  const config = {
    version: 1,
    conflict_resolution: extra.conflict ?? 'manual',
    agents: extra.agents ?? {},
    links: extra.links ?? {},
    servers: {
      alpha: {
        host: 'alpha.test',
        remote_repo: remote.remoteRoot,
        remote_agents: { claude: join(remote.root, 'remote', 'agents', 'claude') },
        ...(extra.include ? { skills: { include: extra.include } } : {})
      }
    },
    sources: extra.sources ?? {}
  };
  await writeFile(join(remote.syncDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

async function writeLocalManifest(remote: LocalRemote, skills: Record<string, unknown>, version: number = 1): Promise<void> {
  await mkdir(join(remote.syncDir, 'manifests'), { recursive: true });
  await writeFile(
    join(remote.syncDir, 'manifests', 'alpha.json'),
    `${JSON.stringify({ version, server: 'alpha', updated_at: '2026-01-01T00:00:00.000Z', skills }, null, 2)}\n`,
    'utf8'
  );
}

function row(hash: string | null, recorded: string | null = hash) {
  return { local_hash: hash, remote_hash: hash, recorded_hash: recorded, direction: 'skip', status: 'in-sync' };
}

async function enableLivePreview(remote: LocalRemote): Promise<void> {
  await writeFile(join(remote.bin, 'md5sum'), `#!${process.execPath}\nconst {createHash} = require('node:crypto');\nconst {readFileSync} = require('node:fs');\nconsole.log(createHash('md5').update(readFileSync(process.argv[2])).digest('hex'));\n`, { mode: 0o755 });
  const upgrade = runCli(remote, ['remote', 'upgrade', 'alpha']);
  expect(upgrade.status, upgrade.stdout + upgrade.stderr).toBe(0);
}

async function remoteSkillNames(remote: LocalRemote): Promise<string[]> {
  return (await readdir(join(remote.remoteRoot, 'skills'))).filter((name) => !name.startsWith('.')).sort();
}

// Each case spawns the built CLI several times; under a loaded shared machine the 5 s default is not enough.
describe('local and remote truth', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();

  async function fixture(): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    return remote;
  }

  /** §1 inference: a legacy v2 remote manifest reads as "remote_hash=null" everywhere, so the recorded-but-absent skills
   * become orphans and an approved push deletes them. C0 is this test run red on unmodified main; after step 1 it is C4. */
  async function legacyRemoteFixture(): Promise<LocalRemote> {
    const remote = await fixture();
    await writeConfig(remote, { include: ['keep', 'gone-a', 'gone-b'] });
    const keep = await writeSkill(join(remote.syncDir, 'skills', 'keep'), '# keep\n');
    const legacySkills: Record<string, { hash: string }> = {};
    for (const name of ['keep', 'gone-a', 'gone-b']) {
      legacySkills[name] = { hash: await writeSkill(join(remote.remoteRoot, 'skills', name), `# ${name}\n`) };
    }
    await writeFile(join(remote.remoteRoot, 'manifest.json'), `${JSON.stringify({ version: 2, skills: legacySkills }, null, 2)}\n`, 'utf8');
    await writeLocalManifest(remote, {
      keep: row(keep),
      'gone-a': row(legacySkills['gone-a'].hash),
      'gone-b': row(legacySkills['gone-b'].hash)
    });
    return remote;
  }

  it.each(['apply-links-only', 'apply-links-only --preserve-remote-skills', 'apply', 'apply-preserving-skills'])('%s only reconciles links and leaves crash backups and the manifest intact', async (invocation) => {
    const [command, ...args] = invocation.split(' ');
    const remote = await fixture();
    await writeConfig(remote, { links: { keep: ['claude'] } });
    await writeSkill(join(remote.syncDir, 'skills', 'keep'), '# keep\n');
    const seed = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(seed.status, seed.stdout + seed.stderr).toBe(0);
    const skills = join(remote.remoteRoot, 'skills');
    const remoteFiles = ['.demo.backup-crash', '.demo.staging-in-flight', 'unlisted', 'tombstone'];
    for (const name of remoteFiles) await writeSkill(join(skills, name), `# ${name}\n`);
    const manifestPath = join(remote.remoteRoot, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.skills.tombstone = row(null);
    manifest.skills.missing = row('old');
    const before = JSON.stringify(manifest);
    await writeFile(manifestPath, before, 'utf8');
    const agent = join(remote.root, 'remote', 'agents', 'claude');
    await rm(join(agent, 'keep'));

    const result = await localRuntime(remote).exec('ssh', ['alpha.test', 'node', JSON.stringify(join(remote.remoteRoot, 'sync_receiver.mjs')), command, ...args]);

    expect(JSON.parse(result.stdout)).toEqual(command === 'apply-links-only' ? { links_applied: true } : manifest);
    expect(await readFile(manifestPath, 'utf8')).toBe(before);
    expect(await readFile(join(agent, 'keep', 'SKILL.md'), 'utf8')).toBe('# keep\n');
    for (const name of remoteFiles) expect(await readFile(join(skills, name, 'SKILL.md'), 'utf8')).toBe(`# ${name}\n`);
    await expect(access(join(skills, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('declines link apply without fallback if an old receiver replaces the deployed one before execution', async () => {
    const remote = await fixture();
    const path = join(remote.remoteRoot, 'sync_receiver.mjs');
    const backup = join(remote.remoteRoot, 'skills', '.demo.backup-crash');
    await writeSkill(backup, '# only copy\n');
    // Executable model of the old receiver: unknown commands fail, legacy apply deletes unlisted directories.
    const legacy = `import { rm } from 'node:fs/promises';
const command = process.argv[2];
if (command === 'apply') await rm(${JSON.stringify(backup)}, { recursive: true });
else if (command !== 'apply-preserving-skills') throw new Error('Unsupported receiver command: ' + command);
`;
    let switched = false;
    const runtime = localRuntime(remote, { before: async (_file, args) => {
      if (!switched && ['apply-links-only', 'apply', 'apply-preserving-skills'].some((verb) => args.includes(verb))) {
        expect(await readFile(path, 'utf8')).toContain("command === 'apply-links-only'");
        await writeFile(path, legacy, 'utf8');
        switched = true;
      }
    } });

    await expect(applyRemoteLinks({ name: 'alpha', host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: {} }, runtime))
      .rejects.toThrow(/E_RECEIVER_UNSUPPORTED:.*apply-links-only/);

    expect(switched).toBe(true);
    expect(await readFile(join(backup, 'SKILL.md'), 'utf8')).toBe('# only copy\n');
    expect((await readCalls(remote)).filter((line) => / apply(?:-preserving-skills|-links-only)?$/.test(line)).map((line) => line.split(' ').at(-1)))
      .toEqual(['apply-links-only']);
  });

  it('an approved remote-only removal publishes absence even when the excluded skill still exists locally', async () => {
    const remote = await fixture();
    const skill = 'excluded';
    await writeConfig(remote, { include: [skill] });
    const hash = await writeSkill(join(remote.syncDir, 'skills', skill), '# keep locally\n');
    const seed = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(seed.status, seed.stdout + seed.stderr).toBe(0);
    await writeConfig(remote, { include: ['something-else'] });

    const cleanup = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);
    expect(cleanup.status, cleanup.stdout + cleanup.stderr).toBe(0);
    expect(resultData(cleanup)?.deleted).toEqual([{ skill, server: 'alpha' }]);
    expect(await remoteSkillNames(remote)).toEqual([]);
    expect(await readFile(join(remote.syncDir, 'skills', skill, 'SKILL.md'), 'utf8')).toBe('# keep locally\n');
    const manifestPath = join(remote.remoteRoot, 'manifest.json');
    const remoteRow = JSON.parse(await readFile(manifestPath, 'utf8')).skills[skill];

    const other = { ...remote, syncDir: join(remote.root, 'fresh-sync-dir') };
    await mkdir(other.syncDir);
    await writeConfig(other, { include: ['something-else'] });
    const read = runCli(other, ['--json', 'pull', 'alpha', '-y']);
    expect({ row: remoteRow, status: read.status, error: errorCode(read) }).toEqual({
      row: { local_hash: hash, remote_hash: null, recorded_hash: null, direction: 'push', status: 'new' },
      status: 0,
      error: undefined
    });
  });

  it('an expected replacement symlink keeps its existing usable agent link but cannot acquire a new one', async () => {
    const remote = await fixture();
    const include = ['keep', 'linked', 'not-linked'];
    const links = Object.fromEntries(include.map((skill) => [skill, ['claude']]));
    await writeConfig(remote, { include, links });
    for (const name of include) await writeSkill(join(remote.syncDir, 'skills', name), `# ${name}\n`);
    const seed = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(seed.status, seed.stdout + seed.stderr).toBe(0);

    const skills = join(remote.remoteRoot, 'skills');
    const agent = join(remote.root, 'remote', 'agents', 'claude');
    const priorTarget = await readlink(join(agent, 'linked'));
    await rm(join(agent, 'not-linked'));
    for (const name of ['linked', 'not-linked']) {
      const replacement = join(remote.root, `replacement-${name}`);
      await writeSkill(replacement, `# ${name} replacement\n`);
      await rm(join(skills, name), { recursive: true });
      await symlink(replacement, join(skills, name));
    }

    const push = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    expect(push.status, push.stdout + push.stderr).toBe(6);
    expect(warningsOf(push, 'remote-unverifiable')).toEqual(['linked', 'not-linked']);
    expect(await readlink(join(agent, 'linked'))).toBe(priorTarget);
    expect(await readFile(join(agent, 'linked', 'SKILL.md'), 'utf8')).toBe('# linked replacement\n');
    await expect(readlink(join(agent, 'not-linked'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('legacy remote manifest stops push', async () => {
    const remote = await legacyRemoteFixture();

    const run = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);

    expect({
      status: run.status,
      code: errorCode(run),
      writes: remoteWrites(await readCalls(remote)),
      remoteSkills: await remoteSkillNames(remote)
    }).toEqual({
      status: 8,
      code: 'E_REMOTE_MANIFEST_LEGACY',
      writes: [],
      remoteSkills: ['gone-a', 'gone-b', 'keep']
    });
  });

  it('legacy remote manifest stops pull delete', async () => {
    const remote = await fixture();
    await writeConfig(remote, { include: ['p'] });
    const hash = await writeSkill(join(remote.syncDir, 'skills', 'p'), '# p\n');
    await writeSkill(join(remote.remoteRoot, 'skills', 'p'), '# p\n');
    await writeFile(join(remote.remoteRoot, 'manifest.json'), `${JSON.stringify({ version: 2, skills: { p: { hash } } })}\n`, 'utf8');
    await writeLocalManifest(remote, { p: row(hash) });

    const run = runCli(remote, ['--json', 'pull', 'alpha', '--on-deletion', 'delete', '-y']);

    expect({
      status: run.status,
      code: errorCode(run),
      localExists: await access(join(remote.syncDir, 'skills', 'p')).then(() => true, () => false)
    }).toEqual({ status: 8, code: 'E_REMOTE_MANIFEST_LEGACY', localExists: true });
  });

  /** Pushes `names` for real, so both manifests list them; returns the paths of both manifest files. */
  async function pushedFixture(names: string[]): Promise<{ remote: LocalRemote; remoteManifest: string; localManifest: string }> {
    const remote = await fixture();
    await writeConfig(remote, { include: names });
    for (const name of names) await writeSkill(join(remote.syncDir, 'skills', name), `# ${name}\n`);
    const push = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(push.status, push.stdout + push.stderr).toBe(0);
    return {
      remote,
      remoteManifest: join(remote.remoteRoot, 'manifest.json'),
      localManifest: join(remote.syncDir, 'manifests', 'alpha.json')
    };
  }

  it('refresh --remote keeps the skill set', async () => {
    const { remote, remoteManifest, localManifest } = await pushedFixture(['a', 'b']);
    const before = JSON.parse(await readFile(localManifest, 'utf8')) as { updated_at: string };

    const run = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    const remoteAfter = JSON.parse(await readFile(remoteManifest, 'utf8')) as { skills: Record<string, unknown> };
    const localAfter = JSON.parse(await readFile(localManifest, 'utf8')) as { updated_at: string; skills: Record<string, unknown> };
    expect({
      status: run.status,
      remoteKeys: Object.keys(remoteAfter.skills).sort(),
      localKeys: Object.keys(localAfter.skills).sort(),
      advanced: localAfter.updated_at > before.updated_at
    }).toEqual({ status: 0, remoteKeys: ['a', 'b'], localKeys: ['a', 'b'], advanced: true });
  });

  it('observation authority: ordinary remote refresh retains absent baselines and untracked unreadable names', async () => {
    const { remote, localManifest, remoteManifest } = await pushedFixture(['a', 'b']);
    const { recorded_hash: baseline } = JSON.parse(await readFile(localManifest, 'utf8')).skills.a;
    await rm(join(remote.remoteRoot, 'skills', 'a'), { recursive: true });
    await writeFile(join(remote.remoteRoot, 'skills', 'untracked'), 'not a skill directory');

    const refresh = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    for (const file of [localManifest, remoteManifest]) {
      const { skills } = JSON.parse(await readFile(file, 'utf8'));
      expect.soft(skills.a).toMatchObject({ recorded_hash: baseline, remote_hash: null });
      expect.soft(skills.untracked).toMatchObject({ recorded_hash: null, remote_hash: null, remote_presence: 'unverifiable' });
    }
  });

  it('observation authority: finish-push does not apply links for an unreadable real directory', async () => {
    const { remote } = await pushedFixture(['linked', 'not-linked', 'healthy']);
    const agent = join(remote.root, 'remote', 'agents', 'claude');
    const initialLink = '../../.syncskill/skills/linked';
    await rm(join(agent, 'linked'));
    await symlink(initialLink, join(agent, 'linked'));
    await rm(join(agent, 'not-linked'));
    await rm(join(agent, 'healthy'));
    for (const skill of ['linked', 'not-linked']) {
      await writeFile(join(remote.remoteRoot, 'skills', skill, '.git'), 'checkout metadata');
    }

    const push = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    expect(push.status, push.stdout + push.stderr).toBe(6);
    expect.soft(await readlink(join(agent, 'linked'))).toBe(initialLink);
    await expect.soft(readlink(join(agent, 'not-linked'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(agent, 'healthy', 'SKILL.md'), 'utf8')).toBe('# healthy\n');
  });

  it('empty scan is refused', async () => {
    const { remote, remoteManifest, localManifest } = await pushedFixture(['a', 'b']);
    for (const name of ['a', 'b']) await rm(join(remote.remoteRoot, 'skills', name), { recursive: true, force: true });
    const remoteBefore = await readFile(remoteManifest, 'utf8');
    const localBefore = await readFile(localManifest, 'utf8');

    const run = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    expect({
      status: run.status,
      code: errorCode(run),
      remoteSame: (await readFile(remoteManifest, 'utf8')) === remoteBefore,
      localSame: (await readFile(localManifest, 'utf8')) === localBefore
    }).toEqual({ status: 8, code: 'E_REMOTE_SCAN_EMPTY', remoteSame: true, localSame: true });
  });

  it('accept-empty is the only way through', async () => {
    const { remote, remoteManifest, localManifest } = await pushedFixture(['a', 'b']);
    for (const name of ['a', 'b']) await rm(join(remote.remoteRoot, 'skills', name), { recursive: true, force: true });
    // The backups must come from this refresh, not from the push before it.
    await rm(`${remoteManifest}.bak`, { force: true });
    await rm(`${localManifest}.bak`, { force: true });

    const push = runCli(remote, ['--json', 'push', 'alpha', '--accept-empty']);
    const run = runCli(remote, ['--json', 'refresh', 'alpha', '--remote', '--accept-empty']);

    const keys = async (file: string) => Object.keys((JSON.parse(await readFile(file, 'utf8')) as { skills: object }).skills).sort();
    expect({
      pushStatus: push.status,
      status: run.status,
      remoteKeys: await keys(remoteManifest),
      localKeys: await keys(localManifest),
      remoteBak: await keys(`${remoteManifest}.bak`).catch(() => null),
      localBak: await keys(`${localManifest}.bak`).catch(() => null)
    }).toEqual({ pushStatus: 2, status: 0, remoteKeys: [], localKeys: [], remoteBak: ['a', 'b'], localBak: ['a', 'b'] });
  });

  it('refresh rebuilds legacy and keeps original', async () => {
    const remote = await legacyRemoteFixture();
    const original = await readFile(join(remote.remoteRoot, 'manifest.json'), 'utf8');

    const run = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    const rebuilt = JSON.parse(await readFile(join(remote.remoteRoot, 'manifest.json'), 'utf8')) as { version: number; skills: Record<string, { remote_hash: string }> };
    const diskHashes: Record<string, string> = {};
    for (const name of ['gone-a', 'gone-b', 'keep']) diskHashes[name] = await hashSkillDirectory(join(remote.remoteRoot, 'skills', name));
    expect({
      status: run.status,
      version: rebuilt.version,
      hashes: Object.fromEntries(Object.entries(rebuilt.skills).map(([name, state]) => [name, state.remote_hash])),
      legacy: await readFile(join(remote.remoteRoot, 'manifest.legacy-v2.json'), 'utf8').catch(() => null)
    }).toEqual({ status: 0, version: 1, hashes: diskHashes, legacy: original });
  });

  it('legacy copy is never overwritten', async () => {
    const remote = await legacyRemoteFixture();
    const earlier = '{"version":2,"skills":{"older":{"hash":"x"}}}\n';
    await writeFile(join(remote.remoteRoot, 'manifest.legacy-v2.json'), earlier, 'utf8');

    const run = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    expect({
      status: run.status,
      legacy: await readFile(join(remote.remoteRoot, 'manifest.legacy-v2.json'), 'utf8')
    }).toEqual({ status: 0, legacy: earlier });
  });

  it('local legacy manifest', async () => {
    const remote = await fixture();
    await writeConfig(remote, { include: ['s'] });
    const hash = await writeSkill(join(remote.syncDir, 'skills', 's'), '# s\n');
    await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# s\n');
    await writeFile(join(remote.remoteRoot, 'manifest.json'), `${JSON.stringify({ version: 1, server: 'alpha', updated_at: '2026-01-01T00:00:00.000Z', skills: { s: row(hash) } })}\n`, 'utf8');
    await writeLocalManifest(remote, { s: { hash } }, 2);
    const original = await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8');

    const status = runCli(remote, ['--json', 'status']);
    const push = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    const refresh = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    const rebuilt = JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')) as { version: number; skills: Record<string, { recorded_hash: string | null }> };
    expect({
      status: [status.status, errorCode(status)],
      push: [push.status, errorCode(push)],
      refresh: refresh.status,
      legacy: await readFile(join(remote.syncDir, 'manifests', 'alpha.legacy-v2.json'), 'utf8').catch(() => null),
      version: rebuilt.version,
      recorded: Object.values(rebuilt.skills).map((state) => state.recorded_hash)
    }).toEqual({
      status: [3, 'E_LOCAL_MANIFEST_LEGACY'],
      push: [3, 'E_LOCAL_MANIFEST_LEGACY'],
      refresh: 0,
      legacy: original,
      version: 1,
      recorded: [null]
    });
  });

  it('refresh keeps the local baseline and classifies', async () => {
    const remote = await fixture();
    await writeConfig(remote, { include: ['s'] });
    const a = await writeSkill(join(remote.syncDir, 'skills', 's'), '# s\n');
    await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# s\n');
    await writeFile(join(remote.remoteRoot, 'manifest.json'), `${JSON.stringify({ version: 1, server: 'alpha', updated_at: '2026-01-01T00:00:00.000Z', skills: { s: { ...row(a), recorded_hash: 'b'.repeat(32) } } })}\n`, 'utf8');
    await writeLocalManifest(remote, { s: row(a) });

    const run = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    const state = (JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')) as { skills: Record<string, Record<string, unknown>> }).skills.s;
    expect({ status: run.status, recorded: state?.recorded_hash, direction: state?.direction, row: state?.status })
      .toEqual({ status: 0, recorded: a, direction: 'skip', row: 'in-sync' });
  });

  // ---- step 2 (#621): source-backed skills are local truth ----

  async function writeRemoteManifest(remote: LocalRemote, skills: Record<string, unknown>): Promise<void> {
    await writeFile(join(remote.remoteRoot, 'manifest.json'), `${JSON.stringify({ version: 1, server: 'alpha', updated_at: '2026-01-01T00:00:00.000Z', skills }, null, 2)}\n`, 'utf8');
  }

  it.each(['delete', 'keep-local'] as const)('pull previews the same remote candidates in text and JSON (%s)', async (policy) => {
    const remote = await fixture();
    await writeConfig(remote);
    const skills = join(remote.syncDir, 'skills');
    const disk = join(remote.remoteRoot, 'skills');
    const modified = await writeSkill(join(skills, 'modified'), '# before\n');
    const deleted = await writeSkill(join(skills, 'deleted'), '# keep until approved\n');
    const baseline = { modified: row(modified), deleted: row(deleted) };
    await writeSkill(join(disk, 'modified'), '# after\n');
    await writeSkill(join(disk, 'added'), '# new\n');
    await writeLocalManifest(remote, baseline);
    await writeRemoteManifest(remote, baseline);
    // Check the actual deployed receiver bytes on both macOS and Linux test hosts.
    await writeFile(join(remote.bin, 'md5sum'), `#!${process.execPath}\nconst {createHash} = require('node:crypto');\nconst {readFileSync} = require('node:fs');\nconsole.log(createHash('md5').update(readFileSync(process.argv[2])).digest('hex'));\n`, { mode: 0o755 });
    expect(runCli(remote, ['remote', 'upgrade', 'alpha']).status).toBe(0);
    const args = ['pull', 'alpha', '--dry-run', '--remote', '--on-remote-deletion', policy];
    const manifestFile = join(remote.syncDir, 'manifests', 'alpha.json');
    const before = await readFile(manifestFile, 'utf8');
    const text = runCli(remote, args);
    const json = runCli(remote, ['--json', ...args]);

    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain(`Summary: 3 skill(s), 1 added, 1 modified, 1 ${policy === 'delete' ? 'deleted' : 'kept local'}`);
    expect(text.stdout).not.toContain('in-sync');
    expect(json.status, json.stderr).toBe(0);
    expect(json.events.at(-1)?.summary).toMatchObject({
      dry_run: true, pulled: 2, added: 1, modified: 1,
      deleted: Number(policy === 'delete'), kept_local: Number(policy === 'keep-local'),
      data: {
        remote_state: { source: 'remote' },
        changes: [
          { op: 'pull', skill: 'added', server: 'alpha' },
          { op: 'pull', skill: 'modified', server: 'alpha' },
          ...(policy === 'delete' ? [{ op: 'delete', skill: 'deleted', server: 'alpha' }] : [])
        ],
        backups: []
      }
    });
    expect(await readFile(manifestFile, 'utf8')).toBe(before);
    expect(await readdir(skills)).toEqual(['deleted', 'modified']);
    expect(await readFile(join(skills, 'modified', 'SKILL.md'), 'utf8')).toBe('# before\n');
    expect(await readFile(join(skills, 'deleted', 'SKILL.md'), 'utf8')).toBe('# keep until approved\n');
  });

  /** §8 shape: `names` live only in a local source repo, are recorded with that content, and are on the remote. */
  async function sourceBackedFixture(names: string[]): Promise<{ remote: LocalRemote; repo: string; hashes: Record<string, string> }> {
    const remote = await fixture();
    const repo = join(remote.root, 'src-repo');
    await writeConfig(remote, { include: names, sources: { mine: { type: 'local', path: repo } } });
    const hashes: Record<string, string> = {};
    for (const name of names) {
      hashes[name] = await writeSkill(join(repo, name), `# ${name}\n`);
      await writeSkill(join(remote.remoteRoot, 'skills', name), `# ${name}\n`);
    }
    await writeLocalManifest(remote, Object.fromEntries(names.map((name) => [name, row(hashes[name])])));
    await writeRemoteManifest(remote, Object.fromEntries(names.map((name) => [name, row(hashes[name])])));
    // As after `source update`: the pull registry then points these names at the repo itself, so an ungated pull would
    // write or delete there (without this state it would target skills/<name> and the repo check below would be vacuous).
    await mkdir(join(remote.syncDir, '.sources', 'mine'), { recursive: true });
    await writeFile(join(remote.syncDir, '.sources', 'mine', 'state.json'), JSON.stringify({ materialized_skills: names, updated_at: '2026-01-01T00:00:00.000Z' }), 'utf8');
    return { remote, repo, hashes };
  }

  function deletedOf(run: ReturnType<typeof runCli>): string[] {
    return ((resultData(run)?.deleted ?? []) as Array<{ skill: string }>).map((entry) => entry.skill).sort();
  }

  function warningsOf(run: ReturnType<typeof runCli>, code: string): string[] {
    return ((resultData(run)?.warnings ?? []) as Array<{ code: string; detail: string }>).filter((w) => w.code === code).map((w) => w.detail).sort();
  }

  it('source-backed skills are not deleted', async () => {
    const { remote } = await sourceBackedFixture(['s1', 's2', 's3']);

    const dry = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);
    const real = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);

    expect({
      dry: [dry.status, deletedOf(dry)],
      real: [real.status, deletedOf(real)],
      rm: (await readCalls(remote)).filter((call) => / rm -rf /.test(call)),
      remoteSkills: await remoteSkillNames(remote)
    }).toEqual({ dry: [0, []], real: [0, []], rm: [], remoteSkills: ['s1', 's2', 's3'] });
  });

  /** `gone` is recorded and on the remote but has no content anywhere; `keep` is a managed skill. */
  async function missingFixture(): Promise<LocalRemote> {
    const remote = await fixture();
    await writeConfig(remote, { include: ['gone', 'keep'] });
    const keep = await writeSkill(join(remote.syncDir, 'skills', 'keep'), '# keep\n');
    const gone = await writeSkill(join(remote.remoteRoot, 'skills', 'gone'), '# gone\n');
    await writeSkill(join(remote.remoteRoot, 'skills', 'keep'), '# keep\n');
    await writeLocalManifest(remote, { gone: row(gone), keep: row(keep) });
    await writeRemoteManifest(remote, { gone: row(gone), keep: row(keep) });
    return remote;
  }

  it('status and push agree on missing-local', async () => {
    const remote = await missingFixture();

    const status = runCli(remote, ['--json', 'status']);
    const dry = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);

    const rows = ((resultData(status)?.servers as Array<{ skills: Array<{ name: string; status: string; local_presence?: string }> }>)[0]?.skills ?? []);
    const pushed = ((resultData(dry)?.pushed ?? []) as Array<{ skill: string }>).map((entry) => entry.skill);
    expect({
      gone: rows.find((r) => r.name === 'gone'),
      deleted: deletedOf(dry),
      pushed
    }).toMatchObject({
      gone: { status: 'missing-local', local_presence: 'missing' },
      deleted: ['gone'],
      pushed: []
    });
  });

  it('refuses a lone destructive flag in a non-TTY before push starts (#630)', async () => {
    const remote = await missingFixture();
    const manifestPath = join(remote.syncDir, 'manifests', 'alpha.json');
    const before = await readFile(manifestPath, 'utf8');

    const run = runCli(remote, ['push', 'alpha', '--yes-destructive']);

    expect({
      status: run.status,
      remoteCalls: await readCalls(remote),
      localManifest: await readFile(manifestPath, 'utf8'),
      remoteSkills: await remoteSkillNames(remote),
      stderr: run.stderr
    }).toEqual({ status: 2, remoteCalls: [], localManifest: before, remoteSkills: ['gone', 'keep'], stderr: expect.stringContaining('--yes') });
    expect(run.stderr).toContain('--yes-destructive');
  });

  it('push cleanup still requires both unattended confirmations (#630)', async () => {
    const remote = await missingFixture();

    for (const flags of [[], ['-y']]) {
      const run = runCli(remote, ['--json', 'push', 'alpha', ...flags]);
      expect([run.status, deletedOf(run), await remoteSkillNames(remote)]).toEqual([0, [], ['gone', 'keep']]);
      expect(warningsOf(run, 'destructive-not-confirmed')).toEqual([expect.stringContaining('gone')]);
    }
    const preview = runCli(remote, ['--json', 'push', 'alpha', '-y', '--yes-destructive', '--dry-run']);
    const applied = runCli(remote, ['--json', 'push', 'alpha', '-y', '--yes-destructive']);
    expect([preview.status, deletedOf(preview), applied.status, deletedOf(applied), await remoteSkillNames(remote)]).toEqual([0, ['gone'], 0, ['gone'], ['keep']]);
  });

  it('no-refresh marks rows unrefreshed', async () => {
    const remote = await missingFixture();

    const run = runCli(remote, ['--json', '--no-refresh', 'status']);

    const data = resultData(run) as { unrefreshed?: boolean; servers: Array<{ skills: Array<{ unrefreshed?: boolean }> }> };
    expect({
      envelope: data?.unrefreshed,
      rows: data?.servers.flatMap((server) => server.skills.map((skill) => skill.unrefreshed))
    }).toEqual({ envelope: true, rows: [true, true] });
  });

  it('pull never touches a source-backed path', async () => {
    const snapshot = async (dir: string) => [await hashSkillDirectory(dir), await readFile(join(dir, 'SKILL.md'), 'utf8')];

    // (i) remote content change
    const one = await sourceBackedFixture(['s']);
    const changed = await writeSkill(join(one.remote.remoteRoot, 'skills', 's'), '# s remote edit\n');
    await writeRemoteManifest(one.remote, { s: { ...row(changed), recorded_hash: one.hashes.s } });
    const beforeOne = await snapshot(join(one.repo, 's'));
    const runOne = runCli(one.remote, ['--json', 'pull', 'alpha', '-y']);

    // (ii) remote deletion with --on-deletion delete (`t` stays, so the remote scan is not empty)
    const two = await sourceBackedFixture(['s', 't']);
    await rm(join(two.remote.remoteRoot, 'skills', 's'), { recursive: true, force: true });
    await writeRemoteManifest(two.remote, { t: row(two.hashes.t) });
    const beforeTwo = await snapshot(join(two.repo, 's'));
    const runTwo = runCli(two.remote, ['--json', 'pull', 'alpha', '--on-deletion', 'delete', '-y']);

    // (iii) conflict resolved toward the remote
    const three = await sourceBackedFixture(['s']);
    await writeSkill(join(three.repo, 's'), '# s local edit\n');
    const remoteEdit = await writeSkill(join(three.remote.remoteRoot, 'skills', 's'), '# s remote edit\n');
    await writeRemoteManifest(three.remote, { s: { ...row(remoteEdit), recorded_hash: three.hashes.s } });
    const beforeThree = await snapshot(join(three.repo, 's'));
    const runThree = runCli(three.remote, ['--json', 'pull', 'alpha', '--on-conflict', 'keep-remote', '-y']);

    const shadow = async (remote: LocalRemote) => access(join(remote.syncDir, 'skills', 's')).then(() => true, () => false);
    expect({
      one: [runOne.status, await snapshot(join(one.repo, 's')).catch(() => null), warningsOf(runOne, 'pull-source-backed')],
      two: [runTwo.status, await snapshot(join(two.repo, 's')).catch(() => null), warningsOf(runTwo, 'pull-source-backed')],
      three: [runThree.status, await snapshot(join(three.repo, 's')).catch(() => null), warningsOf(runThree, 'pull-source-backed')],
      managedShadow: [await shadow(one.remote), await shadow(two.remote), await shadow(three.remote)]
    }).toEqual({
      // A gated skill counts as skipped, so a single-target pull exits 6 (DIRTY_SKIP), the existing convention.
      one: [6, beforeOne, ['s']],
      two: [6, beforeTwo, ['s']],
      three: [6, beforeThree, ['s']],
      managedShadow: [false, false, false]
    });
  });

  /** local == remote == A on disk, while the recorded baseline is a stale B. */
  async function staleBaselineFixture(): Promise<{ remote: LocalRemote; a: string }> {
    const remote = await fixture();
    await writeConfig(remote, { include: ['s'] });
    const a = await writeSkill(join(remote.syncDir, 'skills', 's'), '# s\n');
    await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# s\n');
    const stale = { ...row(a), recorded_hash: 'b'.repeat(32) };
    await writeLocalManifest(remote, { s: stale });
    await writeRemoteManifest(remote, { s: stale });
    return { remote, a };
  }

  it('in-sync rerecords a stale baseline', async () => {
    const { remote, a } = await staleBaselineFixture();

    const pull = runCli(remote, ['--json', 'pull', 'alpha', '-y']);
    const recorded = (JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')) as { skills: Record<string, { recorded_hash: string }> }).skills.s?.recorded_hash;
    await writeSkill(join(remote.syncDir, 'skills', 's'), '# s local edit\n');
    const status = runCli(remote, ['--json', 'status']);

    const rows = ((resultData(status)?.servers as Array<{ skills: Array<{ name: string; status: string }> }>)[0]?.skills ?? []);
    expect({ pull: pull.status, recorded, after: rows.find((r) => r.name === 's')?.status })
      .toEqual({ pull: 0, recorded: a, after: 'local-changed' });
  });

  it.each(['push', 'pull', 'sync'] as const)('observation authority: %s does not rerecord cached equality for a live unreadable skill', async (command) => {
    const { remote } = await staleBaselineFixture();
    const file = join(remote.syncDir, 'manifests', 'alpha.json');
    const gitfile = join(remote.remoteRoot, 'skills', 's', '.git');
    await writeFile(gitfile, 'checkout metadata');
    const args = ['--json', '--yes-destructive', command, 'alpha', '-y'];
    const run = runCli(remote, args);

    expect.soft(run.status, run.stdout + run.stderr).toBe(6);
    expect.soft(JSON.parse(await readFile(file, 'utf8')).skills.s.recorded_hash).toBe('b'.repeat(32));
    expect.soft(warningsOf(run, 'remote-unverifiable')).toEqual(['s']);
    expect.soft((await readCalls(remote)).filter((call) => call.endsWith(' scan-skills'))).toHaveLength(command === 'sync' ? 2 : 1);
    expect.soft((await readCalls(remote)).filter((call) => /^rsync | rm -rf /.test(call))).toEqual([]);
    expect(await readFile(gitfile, 'utf8')).toBe('checkout metadata');

    await rm(gitfile);
    await writeFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), '# later remote edit\n');
    const later = runCli(remote, ['--json', 'pull', 'alpha', '-y']);
    expect.soft(resultData(later)?.conflicts).toContainEqual({ skill: 's', server: 'alpha' });
    expect(await readFile(join(remote.syncDir, 'skills', 's', 'SKILL.md'), 'utf8')).toBe('# s\n');
  });

  it('observation authority: live text and JSON name an unreadable row without cached equality or prior tracking', async () => {
    const { remote, a } = await staleBaselineFixture();
    await enableLivePreview(remote);
    const file = join(remote.syncDir, 'manifests', 'alpha.json');
    const before = await readFile(file, 'utf8');
    await writeFile(join(remote.remoteRoot, 'skills', 's', '.git'), 'checkout metadata');
    await writeFile(join(remote.remoteRoot, 'skills', 'untracked'), 'not a skill directory');

    const json = runCli(remote, ['--json', 'status', '--remote']);
    const text = runCli(remote, ['status', '--remote']);
    const dry = runCli(remote, ['--json', 'push', 'alpha', '--dry-run', '--remote']);

    expect(json.status, json.stdout + json.stderr).toBe(0);
    expect.soft(resultData(json)?.servers).toEqual([expect.objectContaining({ skills: [
      expect.objectContaining({ name: 's', action: 'skip', status: 'remote-unverifiable', remote_hash: a, recorded_hash: 'b'.repeat(32) }),
      expect.objectContaining({ name: 'untracked', action: 'skip', status: 'remote-unverifiable', remote_hash: null })
    ] })]);
    expect.soft(text.stdout).toContain('s\talpha\tskip\tremote-unverifiable');
    expect.soft(text.stdout).toContain('untracked\talpha\tskip\tremote-unverifiable');
    expect.soft(warningsOf(dry, 'remote-unverifiable')).toEqual(['s', 'untracked']);
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it.each(['--local', '--remote'])('observation authority: cached unreadability blocks manual resolve %s', async (choice) => {
    const { remote, a } = await staleBaselineFixture();
    const file = join(remote.syncDir, 'manifests', 'alpha.json');
    await writeLocalManifest(remote, { s: { ...row(a, 'a'.repeat(32)), remote_hash: 'c'.repeat(32), remote_presence: 'unverifiable' } });
    const before = await readFile(file, 'utf8');

    const run = runCli(remote, ['--json', '--no-refresh', 'resolve', 's', choice]);

    expect.soft(errorCode(run)).toBe('E_CONFLICT');
    expect.soft(run.stdout + run.stderr).toMatch(/unverifiable|could not verify/i);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readCalls(remote)).toEqual([]);
  });

  it('observation authority: automatic keep-remote cannot recover an empty target from a cached unreadable remote', async () => {
    const { remote } = await staleBaselineFixture();
    const local = join(remote.syncDir, 'skills', 's');
    await rm(join(local, 'SKILL.md'));
    await writeFile(join(remote.remoteRoot, 'skills', 's', '.git'), 'checkout metadata');

    const run = runCli(remote, ['--json', 'pull', 'alpha', '--on-conflict', 'keep-remote', '-y']);

    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(warningsOf(run, 'remote-unverifiable')).toEqual(['s']);
    expect(resultData(run)?.skipped).toEqual([{ skill: 's', server: 'alpha' }]);
    expect(resultData(run)?.conflicts).toEqual([]);
    expect(await readdir(local)).toEqual([]);
    expect(JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')).skills.s.recorded_hash).toBe('b'.repeat(32));
  });

  it.each([
    ['alpha', 'beta', 2, false, '# loser C\n'],
    ['beta', 'alpha', 2, false, '# loser C\n'],
    ['alpha', 'beta', 3, false, '# loser C\n'],
    ['beta', 'alpha', 3, false, '# chosen B\n'],
    ['beta', 'alpha', 3, true, '# loser C\n'],
    ['alpha', 'beta', 0, false, '# chosen B\n'],
    ['beta', 'alpha', 0, false, '# chosen B\n']
  ] as const)('review: winner evidence (order %s/%s, unreadable on scan %s, push-only winner %s)', async (first, second, unreadableOn, pushOnly, expectedBeta) => {
    const remote = await fixture();
    await writeConfig(remote, { include: ['s'] });
    const configFile = join(remote.syncDir, 'config.json');
    const config = JSON.parse(await readFile(configFile, 'utf8'));
    const betaRoot = join(remote.root, 'beta');
    config.servers.beta = { ...config.servers.alpha, host: 'beta.test', remote_repo: betaRoot, remote_agents: {} };
    if (pushOnly) config.servers.alpha.directions = { s: 'push' };
    await writeFile(configFile, JSON.stringify(config));
    const local = await writeSkill(join(remote.syncDir, 'skills', 's'), '# local D\n');
    const alphaDir = join(remote.remoteRoot, 'skills', 's');
    const alpha = await writeSkill(alphaDir, '# chosen B\n');
    const betaDir = join(betaRoot, 'skills', 's');
    const beta = await writeSkill(betaDir, '# loser C\n');
    const baseline = 'a'.repeat(32);
    await writeLocalManifest(remote, { s: { ...row(local), remote_hash: alpha } });
    const betaManifest = join(remote.syncDir, 'manifests', 'beta.json');
    await writeFile(betaManifest, JSON.stringify({ version: 1, server: 'beta', skills: { s: { ...row(local, baseline), remote_hash: beta } } }));
    let alphaScans = 0;
    const runtime = localRuntime(remote, { before: async (_file, args) => {
      if (args.includes('alpha.test') && args.includes('scan-skills') && ++alphaScans === unreadableOn) {
        await writeFile(join(alphaDir, '.git'), 'checkout metadata');
      }
    } });

    const results = await syncServers(remote.home, [first, second], { runtime, yes: true, json: true, crossServerPolicy: 'server:alpha' });

    const winner = results.find(({ server }) => server === 'alpha')!;
    const loser = results.find(({ server }) => server === 'beta')!;
    if (unreadableOn !== 0) {
      expect((unreadableOn === 2 ? winner.pull : winner.push).warnings).toContainEqual({ code: 'remote-unverifiable', detail: 's' });
    }
    const kept = expectedBeta === '# loser C\n';
    expect.soft(loser.push.skipped_skills.includes('s')).toBe(kept);
    expect.soft(JSON.parse(await readFile(betaManifest, 'utf8')).skills.s.recorded_hash).toBe(kept ? baseline : alpha);
    expect.soft(alphaScans).toBe(3);
    expect(await readFile(join(betaDir, 'SKILL.md'), 'utf8')).toBe(expectedBeta);
  });

  it('review: an unreadable retired server does not hold a healthy manual choice hostage', async () => {
    const { remote, a } = await staleBaselineFixture();
    const alpha = join(remote.syncDir, 'manifests', 'alpha.json');
    const retired = join(remote.syncDir, 'manifests', 'retired.json');
    await writeLocalManifest(remote, { s: { ...row(a, 'a'.repeat(32)), remote_hash: 'c'.repeat(32) } });
    const before = JSON.stringify({ version: 1, server: 'retired', skills: { s: { ...row(a), remote_presence: 'unverifiable' } } });
    await writeFile(retired, before);

    const run = runCli(remote, ['--json', '--no-refresh', 'resolve', 's', '--remote']);

    expect.soft(run.status, run.stdout + run.stderr).toBe(0);
    expect.soft(run.stdout + run.stderr).toMatch(/retired.*remote-unverifiable/);
    expect.soft(JSON.parse(await readFile(alpha, 'utf8')).skills.s.recorded_hash).toBe(a);
    expect(await readFile(retired, 'utf8')).toBe(before);
  });

  it('review: a previously untracked constructor name has explicit null hashes when unreadable', async () => {
    const { remote } = await staleBaselineFixture();
    await enableLivePreview(remote);
    await writeFile(join(remote.remoteRoot, 'skills', 'constructor'), 'not a skill directory');

    const run = runCli(remote, ['--json', 'status', '--remote']);

    expect(run.status, run.stdout + run.stderr).toBe(0);
    const servers = resultData(run)?.servers as Array<{ skills: Array<{ name: string }> }>;
    expect(servers[0]?.skills.find(({ name }) => name === 'constructor')).toMatchObject({
      action: 'skip', status: 'remote-unverifiable', local_hash: null, remote_hash: null, recorded_hash: null, baseline_hash: null
    });
  });

  it('review: local refresh records explicit empty predecessor hashes for a newly tracked constructor name', async () => {
    const remote = await fixture();
    await writeConfig(remote);
    const hash = await writeSkill(join(remote.syncDir, 'skills', 'constructor'), '# local constructor\n');
    await writeFile(join(remote.remoteRoot, 'skills', 'constructor'), 'not a skill directory');

    const run = runCli(remote, ['--json', 'refresh', 'alpha', '--local']);

    expect(run.status, run.stdout + run.stderr).toBe(0);
    const manifest = JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8'));
    expect(manifest.skills.constructor).toMatchObject({ local_hash: hash, remote_hash: null, recorded_hash: null });
  });

  it('shows managed Git metadata without servers or an include', async () => {
    const remote = await fixture();
    await writeFile(join(remote.syncDir, 'config.json'), JSON.stringify({ version: 1, agents: {}, links: {}, servers: {}, sources: {} }));
    const skills = join(remote.syncDir, 'skills');
    await writeSkill(join(skills, 'directory'), '# local edits\n');
    await mkdir(join(skills, 'directory', '.GIT'));
    await writeSkill(join(skills, 'nested'), '# local edits\n');
    await mkdir(join(skills, 'nested', 'child'));
    await writeFile(join(skills, 'nested', 'child', '.Git'), 'gitdir: elsewhere');
    await mkdir(join(skills, 'markerless'));
    await symlink('nowhere', join(skills, 'markerless', '.git'));
    await mkdir(join(skills, 'empty'));
    await writeSkill(join(skills, 'clean'), '# clean\n');
    await writeFile(join(skills, 'clean', '.gitignore'), '*.log');

    const doctor = runCli(remote, ['--json', 'doctor']);
    const fix = runCli(remote, ['doctor', '--fix', '--yes']);

    expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
    expect(fix.status, fix.stdout + fix.stderr).toBe(0);
    const summary = doctor.events.at(-1)?.summary as { warnings: Array<{ code: string; path: string }> };
    expect(summary.warnings.filter(({ code }) => code === 'managed-git-metadata')).toEqual(
      ['directory', 'markerless', 'nested'].map((name) => expect.objectContaining({
        path: join(skills, name), message: expect.stringContaining(name), suggestion: expect.stringMatching(/inspect.*untouched copy/i)
      }))
    );
    expect(fix.stdout).toContain('Found 0 auto-fixable issues');
    expect(fix.stdout).toContain(join(skills, 'markerless'));
    expect(await readlink(join(skills, 'markerless', '.git'))).toBe('nowhere');
    expect(await readFile(join(skills, 'nested', 'child', '.Git'), 'utf8')).toBe('gitdir: elsewhere');
    expect(await readCalls(remote)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('keeps unreadable-only managed trees distinct from positive metadata', async () => {
    const remote = await fixture();
    await writeConfig(remote, { include: ['hidden'] });
    const dir = join(remote.syncDir, 'skills', 'hidden');
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o000);
    try {
      await expect(readdir(dir)).rejects.toMatchObject({ code: 'EACCES' });
      const doctor = runCli(remote, ['--json', 'doctor']);
      const summary = doctor.events.at(-1)?.summary as { warnings: Array<{ code: string; message: string }> };
      expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
      expect(summary.warnings).toContainEqual(expect.objectContaining({ code: 'INCLUDE_NOT_VISIBLE', message: expect.stringContaining('unverifiable') }));
      expect(summary.warnings.map(({ code }) => code)).not.toContain('managed-git-metadata');
      await writeFile(join(remote.syncDir, 'config.json'), JSON.stringify({ version: 1, agents: {}, links: {}, servers: {}, sources: {} }));
      await mkdir(join(remote.syncDir, 'skills', 'partial', 'visible', '.git'), { recursive: true });
      const unseen = join(remote.syncDir, 'skills', 'partial', 'unseen');
      await mkdir(unseen);
      await chmod(unseen, 0o000);
      try {
        const standalone = runCli(remote, ['--json', 'doctor']);
        expect(standalone.status, standalone.stdout + standalone.stderr).toBe(0);
        expect(standalone.events.at(-1)?.summary).toMatchObject({ warnings: expect.arrayContaining([
          expect.objectContaining({ code: 'MANAGED_SKILL_UNVERIFIABLE', path: dir, message: expect.stringContaining('hidden') }),
          expect.objectContaining({ code: 'managed-git-metadata', path: join(remote.syncDir, 'skills', 'partial') })
        ]) });
        expect(standalone.events.at(-1)?.summary).not.toMatchObject({ warnings: expect.arrayContaining([
          expect.objectContaining({ code: 'managed-git-metadata', path: dir })
        ]) });
      } finally {
        await chmod(unseen, 0o700);
      }
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it('diff retains a blocked untracked skill beside a healthy skill', async () => {
    const remote = await fixture();
    await writeConfig(remote);
    const blocked = join(remote.syncDir, 'skills', 'blocked');
    await writeSkill(blocked, '# local edits\n');
    await writeFile(join(blocked, '.git'), 'gitdir: elsewhere');
    const healthyHash = await writeSkill(join(remote.syncDir, 'skills', 'healthy'), '# new\n');
    const cached = await writeSkill(join(remote.remoteRoot, 'skills', 'both-blocked'), '# cached\n');
    const both = join(remote.syncDir, 'skills', 'both-blocked');
    await mkdir(join(both, '.git'), { recursive: true });
    await writeLocalManifest(remote, { 'both-blocked': { ...row(cached), remote_presence: 'unverifiable' } });
    const localFinding = { reason: 'managed-git-metadata', name: 'blocked', path: blocked };

    const text = runCli(remote, ['diff', 'alpha']);
    const diff = runCli(remote, ['--json', 'diff', 'alpha']);
    const status = runCli(remote, ['--json', 'status']);
    const stored = runCli(remote, ['--json', '--no-refresh', 'status']);
    const storedDiff = runCli(remote, ['--json', '--no-refresh', 'diff', 'alpha']);
    for (const run of [text, diff, status, stored, storedDiff]) expect(run.status, run.stdout + run.stderr).toBe(0);
    expect.soft(text.stdout.split('\n')).toContain(`healthy\tpush\t${healthyHash}\t-\t-`);
    expect.soft(text.stdout).toMatch(/blocked\tskip\t-\t-\t-\tlocal-unverifiable\tmanaged-git-metadata/);
    for (const run of [diff, status]) {
      expect.soft(resultData(run)?.servers).toEqual([expect.objectContaining({ server: 'alpha', skills: expect.arrayContaining([
        expect.objectContaining({ name: 'blocked', status: 'local-unverifiable', action: 'skip', local_hash: null, local_finding: localFinding }),
        expect.objectContaining({ name: 'healthy', action: 'push', local_hash: healthyHash }),
        expect.objectContaining({ name: 'both-blocked', status: 'remote-unverifiable', local_presence: 'unverifiable', remote_presence: 'unverifiable',
          local_finding: { reason: 'managed-git-metadata', name: 'both-blocked', path: both } })
      ]) })]);
    }
    for (const run of [stored, storedDiff]) {
      expect(resultData(run)).toMatchObject({ unrefreshed: true });
      expect(run.stdout).not.toContain('managed-git-metadata');
    }
    const resolve = runCli(remote, ['--json', 'resolve', 'blocked', '--diff']);
    expect(resolve.status, resolve.stdout + resolve.stderr).toBe(0);
    expect(resultData(resolve)?.servers).toEqual([expect.objectContaining({ server: 'alpha', skills: [
      expect.objectContaining({ name: 'blocked', status: 'local-unverifiable', local_finding: localFinding })
    ] })]);
    await writeConfig(remote, { links: { blocked: [] } });
    const linkedScope = runCli(remote, ['diff', 'alpha']);
    expect(linkedScope.status, linkedScope.stdout + linkedScope.stderr).toBe(0);
    expect(linkedScope.stdout).toMatch(/^blocked\t.*managed-git-metadata/m);
    await writeConfig(remote, { include: ['blocked', 'healthy'] });
    const includedScope = runCli(remote, ['diff', 'alpha']);
    expect(includedScope.status, includedScope.stdout + includedScope.stderr).toBe(0);
    expect(includedScope.stdout).toMatch(/^blocked\t.*managed-git-metadata/m);
    await writeConfig(remote, { include: ['healthy'] });
    const restricted = runCli(remote, ['diff', 'alpha']);
    expect(restricted.stdout).not.toMatch(/^blocked\t/m);
    expect(restricted.stdout).toMatch(/^both-blocked\t.*remote-unverifiable\tmanaged-git-metadata/m);
    expect(await readCalls(remote)).toEqual([]);

    await writeFile(join(remote.remoteRoot, 'skills', 'both-blocked', '.git'), 'gitdir: elsewhere');
    await enableLivePreview(remote);
    const live = runCli(remote, ['--json', 'status', '--remote']);
    expect(live.status, live.stdout + live.stderr).toBe(0);
    expect(resultData(live)).toMatchObject({ remote_state: { source: 'remote' }, servers: [{ skills: expect.arrayContaining([
      expect.objectContaining({ name: 'both-blocked', remote_presence: 'unverifiable', local_finding: expect.objectContaining({ path: both }) })
    ]) }] });
    const preview = runCli(remote, ['--json', 'pull', 'alpha', '--dry-run', '--remote']);
    expect(warningsOf(preview, 'remote-unverifiable')).toEqual(['both-blocked']);
    expect(warningsOf(preview, 'managed-git-metadata')).toEqual(['both-blocked']);
  });

  it('readonly diff and resolve-diff leave local state alone', async () => {
    const remote = await fixture();
    await writeConfig(remote);
    const state = join(remote.syncDir, 'manifests', 'alpha.json');
    await writeSkill(join(remote.syncDir, 'skills', 's'), '# changed locally\n');
    await writeLocalManifest(remote, { s: { ...row('a'.repeat(32)), remote_hash: 'b'.repeat(32) } });
    const before = await readFile(state, 'utf8');
    const beforeEntries = (await readdir(remote.syncDir, { recursive: true })).sort();
    const diff = runCli(remote, ['diff', 'alpha']);
    expect(diff.status, diff.stdout + diff.stderr).toBe(0);
    expect(diff.stdout).toContain('s\tconflict\t');
    expect.soft(await readFile(state, 'utf8'), 'diff manifest bytes').toBe(before);
    await writeFile(state, before);
    const resolve = runCli(remote, ['resolve', 's', '--diff']);
    expect(resolve.status, resolve.stdout + resolve.stderr).toBe(0);
    expect(resolve.stdout).toContain('s\talpha\tlocal:');
    expect.soft(await readFile(state, 'utf8'), 'resolve --diff manifest bytes').toBe(before);
    expect(await readdir(remote.syncDir, { recursive: true }).then((entries) => entries.sort())).toEqual(beforeEntries);
    expect(await readCalls(remote)).toEqual([]);
  });

  it('read-only commands do not rerecord', async () => {
    const { remote } = await staleBaselineFixture();
    const file = join(remote.syncDir, 'manifests', 'alpha.json');
    const before = await readFile(file, 'utf8');

    const status = runCli(remote, ['--json', 'status']);
    const dry = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);

    expect({ status: status.status, dry: dry.status, same: (await readFile(file, 'utf8')) === before })
      .toEqual({ status: 0, dry: 0, same: true });
  });

  it('one skill one reason', async () => {
    const remote = await fixture();
    await writeConfig(remote, { include: ['gone', 'inl', 'keep'] });
    const keep = await writeSkill(join(remote.syncDir, 'skills', 'keep'), '# keep\n');
    const remoteRows: Record<string, unknown> = { keep: row(keep) };
    for (const name of ['gone', 'inl', 'orph']) remoteRows[name] = row(await writeSkill(join(remote.remoteRoot, 'skills', name), `# ${name}\n`));
    const hashOf = (name: string) => (remoteRows[name] as { remote_hash: string }).remote_hash;
    await writeLocalManifest(remote, {
      keep: row(keep),
      gone: row(hashOf('gone')),
      inl: { ...row(hashOf('inl'), null), local_hash: null },
      orph: { ...row(hashOf('orph'), null), local_hash: null }
    });
    await writeRemoteManifest(remote, remoteRows);

    const dry = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);

    const deleted = deletedOf(dry);
    const warned = ((resultData(dry)?.warnings ?? []) as Array<{ detail: string }>).map((w) => w.detail);
    expect({
      deleted,
      includedNotLocal: warningsOf(dry, 'included-not-local'),
      both: deleted.filter((skill) => warned.includes(skill))
    }).toEqual({ deleted: ['gone', 'orph'], includedNotLocal: ['inl'], both: [] });
  });
});


describe('local and remote truth: one push plan (#623)', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();

  async function fixture(): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    return remote;
  }

  /** demo-a and demo-b pushed for real (content and agent links on the remote), then demo-b removed locally. */
  async function removedFixture(): Promise<LocalRemote> {
    const remote = await fixture();
    await writeConfig(remote, { links: { 'demo-a': ['claude'], 'demo-b': ['claude'] } });
    await writeSkill(join(remote.syncDir, 'skills', 'demo-a'), '# demo-a\n');
    await writeSkill(join(remote.syncDir, 'skills', 'demo-b'), '# demo-b\n');
    const first = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    await rm(join(remote.syncDir, 'skills', 'demo-b'), { recursive: true, force: true });
    await writeFile(remote.log, '', 'utf8');
    return remote;
  }

  it('dry run and real run agree on deletions', async () => {
    const remote = await removedFixture();
    const agentDir = join(remote.root, 'remote', 'agents', 'claude');
    const linkedBefore = (await readdir(agentDir)).sort();
    const demoA = await hashSkillDirectory(join(remote.remoteRoot, 'skills', 'demo-a'));

    const dry = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);
    const real = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);

    const data = resultData(real);
    const skillsOf = (run: ReturnType<typeof runCli>, key: string) => ((resultData(run)?.[key] ?? []) as Array<{ skill: string }>).map((entry) => entry.skill).sort();
    expect({
      linkedBefore,
      dry: skillsOf(dry, 'deleted'),
      real: [real.status, skillsOf(real, 'deleted')],
      pushed: skillsOf(real, 'pushed'),
      rsyncB: (await readCalls(remote)).filter((call) => call.startsWith('rsync ') && call.includes('demo-b')),
      vanished: ((data?.warnings ?? []) as Array<{ code: string }>).filter((w) => w.code === 'local-skill-vanished'),
      remoteSkills: await remoteSkillNames(remote),
      linkedAfter: (await readdir(agentDir)).sort(),
      demoA: await hashSkillDirectory(join(remote.remoteRoot, 'skills', 'demo-a'))
    }).toEqual({
      linkedBefore: ['demo-a', 'demo-b'],
      dry: ['demo-b'],
      real: [0, ['demo-b']],
      pushed: [],
      rsyncB: [],
      vanished: [],
      remoteSkills: ['demo-a'],
      linkedAfter: ['demo-a'],
      demoA
    });
  });
});

describe('local and remote truth: executor (#623)', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();

  async function threeSkills(): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    await writeConfig(remote, { include: ['a', 'b', 'c'] });
    for (const name of ['a', 'b', 'c']) await writeSkill(join(remote.syncDir, 'skills', name), `# ${name}\n`);
    return remote;
  }

  const skillsOf = (run: ReturnType<typeof runCli>, key: string) => ((resultData(run)?.[key] ?? []) as Array<{ skill: string }>).map((entry) => entry.skill).sort();
  const warned = (run: ReturnType<typeof runCli>, code: string) => ((resultData(run)?.warnings ?? []) as Array<{ code: string; detail: string }>).filter((w) => w.code === code).map((w) => w.detail);

  it('vanished dir is skipped not fatal', async () => {
    const remote = await threeSkills();

    // The fake rsync removes local `b` while it copies `a`: after the plan, before `b`'s turn.
    const run = runCli(remote, ['--json', 'push', 'alpha', '-y'], {
      LRT_RSYNC_VANISH_AFTER: 'a',
      LRT_RSYNC_VANISH: join(remote.syncDir, 'skills', 'b')
    });

    expect({
      status: run.status,
      pushed: skillsOf(run, 'pushed'),
      vanished: warned(run, 'local-skill-vanished'),
      failed: skillsOf(run, 'failed'),
      rsyncB: (await readCalls(remote)).filter((call) => call.startsWith('rsync ') && call.includes('/skills/b/')),
      remoteSkills: await remoteSkillNames(remote)
    }).toEqual({ status: 0, pushed: ['a', 'c'], vanished: ['b'], failed: [], rsyncB: [], remoteSkills: ['a', 'c'] });
  });

  it('one transport failure does not stop the rest', async () => {
    const remote = await threeSkills();

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y'], { LRT_RSYNC_FAIL: 'a' });

    const failed = (resultData(run)?.failed ?? []) as Array<{ skill: string; code?: string }>;
    expect({
      status: run.status,
      failed: failed.map((entry) => [entry.skill, entry.code]),
      pushed: skillsOf(run, 'pushed'),
      remoteSkills: await remoteSkillNames(remote)
    }).toEqual({ status: 5, failed: [['a', 'E_REMOTE_TRANSPORT']], pushed: ['b', 'c'], remoteSkills: ['b', 'c'] });
  });
});

describe('local and remote truth: remote disk (#620)', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();

  /** `p` (and `keep`) pushed for real, so both manifests record them. */
  async function pushed(names: string[], include: string[] = names): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    await writeConfig(remote, { include });
    for (const name of names) await writeSkill(join(remote.syncDir, 'skills', name), `# ${name}\n`);
    const first = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    await writeFile(remote.log, '', 'utf8');
    return remote;
  }

  const skillsOf = (run: ReturnType<typeof runCli>, key: string) => ((resultData(run)?.[key] ?? []) as Array<{ skill: string }>).map((entry) => entry.skill).sort();

  it('direct remote edit is pulled', async () => {
    const remote = await pushed(['p']);
    await writeFile(join(remote.remoteRoot, 'skills', 'p', 'SKILL.md'), '# p edited on the server\n', 'utf8');

    const run = runCli(remote, ['--json', 'pull', 'alpha', '-y']);

    expect({
      status: run.status,
      pulled: skillsOf(run, 'pulled'),
      local: await readFile(join(remote.syncDir, 'skills', 'p', 'SKILL.md'), 'utf8')
    }).toEqual({ status: 0, pulled: ['p'], local: '# p edited on the server\n' });
  });

  it('remote edit plus local edit is a conflict', async () => {
    const remote = await pushed(['p']);
    await writeFile(join(remote.remoteRoot, 'skills', 'p', 'SKILL.md'), '# p edited on the server\n', 'utf8');
    await writeFile(join(remote.syncDir, 'skills', 'p', 'SKILL.md'), '# p edited here\n', 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    expect({
      conflicts: skillsOf(run, 'conflicts'),
      pushed: skillsOf(run, 'pushed'),
      remote: await readFile(join(remote.remoteRoot, 'skills', 'p', 'SKILL.md'), 'utf8')
    }).toEqual({ conflicts: ['p'], pushed: [], remote: '# p edited on the server\n' });
  });

  it.each(['push', 'pull', 'sync'])('%s JSONL ends with a failed result on conflict exit 6 (#631)', async (verb) => {
    const remote = await pushed(['p']);
    await writeFile(join(remote.remoteRoot, 'skills', 'p', 'SKILL.md'), '# remote edit\n');
    await writeFile(join(remote.syncDir, 'skills', 'p', 'SKILL.md'), '# local edit\n');

    const run = runCli(remote, ['--json', verb, 'alpha', '-y']);
    const events = run.stdout.trim().split('\n').map((line) => JSON.parse(line));

    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(events.filter((event) => event.type === 'result')).toEqual([events.at(-1)]);
    expect(events.at(-1)).toMatchObject({ type: 'result', command: verb, ok: false, summary: { conflicts: 1, data: { servers: [{ server: 'alpha', ok: false }] } } });
  });

  it.each(['--remote', '--local', '--all', ''])('refresh %s emits a successful terminal result (#628)', async (flag) => {
    const remote = await pushed(['p']);

    const run = runCli(remote, ['--json', 'refresh', 'alpha', ...(flag ? [flag] : [])]);
    const events = run.stdout.trim().split('\n').map((line) => JSON.parse(line));

    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'result', command: 'refresh', ok: true,
      summary: { data: { servers: [{ server: 'alpha', skills: [{ name: 'p', status: 'in-sync' }] }] } }
    });
  });

  it('push emits config warnings in the JSONL stdout stream (#643)', async () => {
    const remote = await pushed(['p']);
    await writeConfig(remote, { links: { missing: ['unknown'] } });

    const run = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);
    const events = run.stdout.trim().split('\n').map((line) => JSON.parse(line));

    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(events).toContainEqual(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Config has') }));
    expect(run.stderr).not.toContain('Config has');
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: true });
  });

  it('dry run says cache and sends no ssh', async () => {
    const remote = await pushed(['p']);
    const asOf = (JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')) as { updated_at: string }).updated_at;
    await writeFile(join(remote.syncDir, 'skills', 'p', 'SKILL.md'), '# p edited here\n', 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);

    expect({
      status: run.status,
      remoteState: resultData(run)?.remote_state,
      calls: await readCalls(remote)
    }).toEqual({ status: 0, remoteState: { source: 'cache', as_of: asOf }, calls: [] });
  });

  it('remote non-directory entry is not absent', async () => {
    const remote = await pushed(['keep', 'x'], ['keep']);
    // Replace the remote copy of `x` with a symlink to an identical directory elsewhere: not a real directory.
    const elsewhere = join(remote.root, 'elsewhere-x');
    await writeSkill(elsewhere, '# x\n');
    await rm(join(remote.remoteRoot, 'skills', 'x'), { recursive: true, force: true });
    await symlink(elsewhere, join(remote.remoteRoot, 'skills', 'x'));

    const push = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);
    const pull = runCli(remote, ['--json', 'pull', 'alpha', '--on-deletion', 'delete', '-y']);
    const status = runCli(remote, ['--json', 'status']);

    const rows = ((resultData(status)?.servers as Array<{ skills: Array<{ name: string; remote_presence?: string }> }>)[0]?.skills ?? []);
    expect({
      push: [push.status, skillsOf(push, 'deleted')],
      pull: [pull.status, skillsOf(pull, 'deleted')],
      rm: (await readCalls(remote)).filter((call) => / rm -rf /.test(call)),
      remoteX: await readdir(join(remote.remoteRoot, 'skills')).then((names) => names.includes('x')),
      localX: await access(join(remote.syncDir, 'skills', 'x')).then(() => true, () => false),
      presence: rows.find((r) => r.name === 'x')?.remote_presence
    }).toEqual({ push: [6, []], pull: [6, []], rm: [], remoteX: true, localX: true, presence: 'unverifiable' });
  });
});

describe('local and remote truth: Git checkout source (#629/#626)', { timeout: 30_000 }, () => {
  const tempDirs = useTempDirs();

  async function fixture(): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    return remote;
  }

  async function writeRemoteManifest(remote: LocalRemote, skills: Record<string, unknown>): Promise<void> {
    await writeFile(join(remote.remoteRoot, 'manifest.json'), `${JSON.stringify({ version: 1, server: 'alpha', updated_at: '2026-01-01T00:00:00.000Z', skills }, null, 2)}\n`, 'utf8');
  }

  /** The hash the Git projection uses: the ordinary file rule with every `.git` path excluded. */
  async function gitPayloadHash(dir: string): Promise<string> {
    const files: Array<{ relativePath: string; contents: Buffer }> = [];
    async function walk(current: string): Promise<void> {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        if (entry.name.toLowerCase() === '.git' || entry.isSymbolicLink()) continue;
        const fullPath = join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
          continue;
        }
        if (!entry.isFile()) continue;
        files.push({ relativePath: fullPath.slice(dir.length + 1).replaceAll('\\', '/'), contents: await readFile(fullPath) });
      }
    }
    await walk(dir);
    files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const hash = createHash('md5');
    for (const file of files) {
      hash.update(Buffer.from(file.relativePath, 'utf8'));
      hash.update(file.contents);
    }
    return hash.digest('hex');
  }

  async function writeGitCheckout(remote: LocalRemote, sourceName: string, files: Record<string, string>): Promise<string> {
    const checkout = join(remote.syncDir, '.sources', sourceName, 'checkout');
    await mkdir(join(checkout, '.git', 'objects'), { recursive: true });
    await writeFile(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(join(checkout, '.git', 'config'), '[credential]\n\thelper = never\n', 'utf8');
    for (const [relativePath, body] of Object.entries(files)) {
      await mkdir(dirname(join(checkout, relativePath)), { recursive: true });
      await writeFile(join(checkout, relativePath), body, 'utf8');
    }
    return checkout;
  }

  async function writeOwnership(remote: LocalRemote, owners: Record<string, string>): Promise<void> {
    await mkdir(join(remote.syncDir, '.sources'), { recursive: true });
    await writeFile(join(remote.syncDir, '.sources', 'skills.json'), `${JSON.stringify({ owners })}\n`, 'utf8');
  }

  async function writeSourceState(remote: LocalRemote, name: string, skills: string[]): Promise<void> {
    await mkdir(join(remote.syncDir, '.sources', name), { recursive: true });
    await writeFile(
      join(remote.syncDir, '.sources', name, 'state.json'),
      `${JSON.stringify({ materialized_skills: skills, updated_at: '2026-01-01T00:00:00.000Z', resolved_commit: null })}\n`,
      'utf8'
    );
  }

  /** One checkout with a root skill (`git-repo`) and a nested skill (`nested`), mirrored on the remote at its baseline. */
  async function checkoutFixture(): Promise<{ remote: LocalRemote; checkout: string; rootHash: string; nestedHash: string }> {
    const remote = await fixture();
    const checkout = await writeGitCheckout(remote, 'gitrepo', {
      'SKILL.md': '# root v1\n',
      'nested/SKILL.md': '# nested v1\n',
      'nested/.Git': 'gitdir: ../.git/modules/nested\n'
    });
    await symlink('SKILL.md', join(checkout, 'link.md'));
    await writeConfig(remote, {
      include: ['git-repo', 'nested'],
      sources: { gitrepo: { type: 'git', url: 'https://example.invalid/git-repo.git', path: '.', branch: 'main' } }
    });
    const rootHash = await gitPayloadHash(checkout);
    const nestedHash = await gitPayloadHash(join(checkout, 'nested'));
    for (const [name, body] of [['git-repo', '# root v1\n'], ['nested', '# nested v1\n']] as const) {
      await writeSkill(join(remote.remoteRoot, 'skills', name), body);
    }
    await writeSkill(join(remote.remoteRoot, 'skills', 'git-repo', 'nested'), '# nested v1\n');
    const rows = { 'git-repo': row(rootHash), nested: row(nestedHash) };
    await writeLocalManifest(remote, rows);
    await writeRemoteManifest(remote, rows);
    return { remote, checkout, rootHash, nestedHash };
  }

  /** rsync is missing in this PATH, so the same push runs the receiver's JSON fallback. */
  async function jsonFallbackEnv(remote: LocalRemote): Promise<Record<string, string>> {
    const bin = join(remote.root, 'bin-json-only');
    await mkdir(bin, { recursive: true });
    await symlink(join(remote.bin, 'ssh'), join(bin, 'ssh'));
    await writeFile(join(bin, 'rsync'), '#!/bin/sh\necho "rsync: command not found" >&2\nexit 127\n', { mode: 0o755 });
    return { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` };
  }

  it('pushes a checkout-only nested skill edit as actual bytes', async () => {
    const { remote, checkout } = await checkoutFixture();
    await writeFile(join(checkout, 'nested', 'SKILL.md'), '# checkout edit\n', 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    expect({
      status: run.status,
      pushed: ((resultData(run)?.pushed ?? []) as Array<{ skill: string }>).map((entry) => entry.skill).sort(),
      remote: await readFile(join(remote.remoteRoot, 'skills', 'nested', 'SKILL.md'), 'utf8'),
      checkout: await readFile(join(checkout, 'nested', 'SKILL.md'), 'utf8'),
      gitMetadata: await access(join(remote.remoteRoot, 'skills', 'nested', '.Git')).then(() => true, () => false)
    }).toEqual({ status: 0, pushed: ['git-repo', 'nested'], remote: '# checkout edit\n', checkout: '# checkout edit\n', gitMetadata: false });
  });

  it.each(['rsync', 'json'] as const)('pushes a root checkout without .git and keeps a relative link verbatim (%s)', async (arm) => {
    const { remote, checkout, rootHash } = await checkoutFixture();
    await writeFile(join(checkout, 'SKILL.md'), '# root edit\n', 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y'], arm === 'json' ? await jsonFallbackEnv(remote) : {});

    const remoteRoot = join(remote.remoteRoot, 'skills', 'git-repo');
    // The receiver's own rescan (status hashes the remote disk) proves the pushed bytes hash as the source does.
    await enableLivePreview(remote);
    const status = runCli(remote, ['--json', 'status', '--remote']);
    expect(status.status, status.stdout + status.stderr).toBe(0);
    const rowOf = ((resultData(status)?.servers as Array<{ skills: Array<{ name: string; status: string; local_hash: string; remote_hash: string }> }>)[0]?.skills ?? [])
      .find((entry) => entry.name === 'git-repo');
    expect({
      status: run.status,
      remote: await readFile(join(remoteRoot, 'SKILL.md'), 'utf8'),
      gitDir: await access(join(remoteRoot, '.git')).then(() => true, () => false),
      gitFile: await access(join(remoteRoot, 'nested', '.Git')).then(() => true, () => false),
      link: await readlink(join(remoteRoot, 'link.md')).catch(() => null),
      linkedBytes: await readFile(join(remoteRoot, 'link.md'), 'utf8').catch(() => null),
      rescan: rowOf && { local: rowOf.local_hash, remote: rowOf.remote_hash, status: rowOf.status },
      changedHash: (await gitPayloadHash(remoteRoot)) !== rootHash,
      transport: (await readCalls(remote)).some((call) => call.includes(arm === 'json' ? ' import-skill ' : ' promote-skill '))
    }).toEqual({
      status: 0,
      remote: '# root edit\n',
      gitDir: false,
      gitFile: false,
      link: 'SKILL.md',
      linkedBytes: '# root edit\n',
      rescan: { local: await gitPayloadHash(remoteRoot), remote: await gitPayloadHash(remoteRoot), status: 'in-sync' },
      changedHash: true,
      transport: true
    });
  });

  it('keeps an absolute Git path outside the checkout for manual repair and previews its skill after correction (#626, #629)', async () => {
    const remote = await fixture();
    const checkout = await writeGitCheckout(remote, 'gitrepo', { 'skills/s/SKILL.md': '# local edit\n' });
    const agentPath = '~/.claude/skills';
    await mkdir(join(remote.syncDir, '.agent-home', '.claude', 'skills'), { recursive: true });
    const configuredPath = join(remote.root, 'old-checkout', 'skills');
    const config = { include: ['s'], agents: { claude: agentPath }, links: { s: ['claude'] } };
    const source = { type: 'git', url: 'https://example.invalid/git-repo.git', path: configuredPath };
    await writeConfig(remote, { ...config, sources: { gitrepo: source } });
    const baseline = await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# baseline\n');
    await writeLocalManifest(remote, { s: row(baseline) });
    const configPath = join(remote.syncDir, 'config.json');
    const before = await readFile(configPath, 'utf8');

    const doctor = runCli(remote, ['doctor']);
    const repair = runCli(remote, ['doctor', '--fix', '-y']);
    const status = runCli(remote, ['--json', 'status']);
    const blocked = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);

    expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
    expect(doctor.stdout.match(/Warning: sources\.gitrepo.*$/gm)).toEqual(['Warning: sources.gitrepo.path']);
    expect(doctor.stdout).toContain(`"${configuredPath}"`);
    expect(doctor.stdout).toContain(`"${checkout}"`);
    expect(repair.status, repair.stdout + repair.stderr).toBe(0);
    expect(repair.stdout).toContain('Found 0 auto-fixable issues');
    expect(await readFile(configPath, 'utf8')).toBe(before);
    expect(resultData(status)?.servers).toEqual([expect.objectContaining({
      skills: [expect.objectContaining({ name: 's', local_presence: 'unverifiable', action: 'skip' })]
    })]);
    expect(resultData(blocked)).toMatchObject({
      pushed: [], deleted: [],
      warnings: expect.arrayContaining([expect.objectContaining({
        code: 'local-presence-unverifiable', detail: expect.stringContaining('gitrepo')
      })])
    });

    await writeConfig(remote, { ...config, sources: { gitrepo: { ...source, path: 'skills' } } });
    const fixedDoctor = runCli(remote, ['--json', 'doctor']);
    const preview = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);

    expect(fixedDoctor.events).toContainEqual(expect.objectContaining({
      type: 'result', ok: true, summary: expect.objectContaining({ errors: [], warnings: [] })
    }));
    expect(preview.status, preview.stdout + preview.stderr).toBe(0);
    expect(resultData(preview)).toMatchObject({ pushed: [expect.objectContaining({ skill: 's' })], deleted: [] });
    expect(await readCalls(remote)).toEqual([]);
    expect(await readFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), 'utf8')).toBe('# baseline\n');
  });

  /** #629: the pre-`.sources` layout stored a git source's path as its absolute clone `<syncDir>/sources/<name>`. */
  async function legacyGitPathRun(remote: LocalRemote, configuredPath: (checkout: string) => Promise<string>) {
    await mkdir(remote.syncDir, { recursive: true });
    const checkout = await writeGitCheckout(remote, 'gitrepo', { 's/SKILL.md': '# baseline\n' });
    const source = { type: 'git', url: 'https://example.invalid/git-repo.git', path: await configuredPath(checkout) };
    await writeConfig(remote, { include: ['s'], sources: { gitrepo: source } });
    const baseline = await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# baseline\n');
    await writeLocalManifest(remote, { s: row(baseline) });
    const configPath = join(remote.syncDir, 'config.json');
    const before = await readFile(configPath, 'utf8');
    const doctor = runCli(remote, ['--json', 'doctor']);
    const status = runCli(remote, ['--json', 'status']);
    const warnings = ((doctor.events.find((event) => event.type === 'result')?.summary as { warnings?: Array<{ code: string }> })?.warnings ?? [])
      .map((item) => item.code);
    return {
      doctorStatus: doctor.status,
      gitPathWarning: warnings.includes('SOURCE_GIT_PATH_ABSOLUTE'),
      row: ((resultData(status)?.servers as Array<{ skills: Array<Record<string, unknown>> }>)[0]?.skills ?? [])
        .map(({ name, status: rowStatus, local_presence }) => ({ name, status: rowStatus, local_presence })),
      configUnchanged: (await readFile(configPath, 'utf8')) === before
    };
  }

  const legacyRecognized = { doctorStatus: 0, gitPathWarning: false, row: [{ name: 's', status: 'in-sync', local_presence: 'present' }], configUnchanged: true };
  const legacyReported = { doctorStatus: 0, gitPathWarning: true, row: [{ name: 's', status: 'local-unverifiable', local_presence: 'unverifiable' }], configUnchanged: true };

  it('reads the old-layout absolute Git path as the whole checkout (#629)', async () => {
    const remote = await fixture();
    expect(await legacyGitPathRun(remote, async () => join(remote.syncDir, 'sources', 'gitrepo'))).toEqual(legacyRecognized);
  });

  it('reads an absolute path that resolves to the current checkout as the whole checkout (#629)', async () => {
    const remote = await fixture();
    expect(await legacyGitPathRun(remote, async (checkout) => {
      const alias = join(remote.root, 'checkout-alias');
      await symlink(checkout, alias);
      return alias;
    })).toEqual(legacyRecognized);
  });

  it('still reports an absolute Git path outside the checkout (#629)', async () => {
    const remote = await fixture();
    expect(await legacyGitPathRun(remote, async () => join(remote.syncDir, 'sources', 'other-repo'))).toEqual(legacyReported);
  });

  it('takes the old layout from the --sync-dir in effect (#629)', async () => {
    const base = await fixture();
    const remote = { ...base, syncDir: join(base.root, 'relocated') };
    expect(await legacyGitPathRun(remote, async () => join(remote.syncDir, 'sources', 'gitrepo'))).toEqual(legacyRecognized);
    const homeLayout = { ...base, syncDir: join(base.root, 'relocated-2') };
    expect(await legacyGitPathRun(homeLayout, async () => join(base.home, '.syncskill', 'sources', 'gitrepo'))).toEqual(legacyReported);
  });

  it('previews a real two-sided edit as a conflict and leaves both sides intact', async () => {
    const { remote, checkout } = await checkoutFixture();
    await writeFile(join(checkout, 'SKILL.md'), '# local edit\n', 'utf8');
    await writeFile(join(remote.remoteRoot, 'skills', 'git-repo', 'SKILL.md'), '# remote edit\n', 'utf8');

    await enableLivePreview(remote);
    const run = runCli(remote, ['--json', 'push', 'alpha', '--dry-run', '--remote']);

    expect({
      status: run.status,
      conflicts: ((resultData(run)?.conflicts ?? []) as Array<{ skill: string }>).map((entry) => entry.skill),
      pushed: resultData(run)?.pushed,
      remote: await readFile(join(remote.remoteRoot, 'skills', 'git-repo', 'SKILL.md'), 'utf8'),
      local: await readFile(join(checkout, 'SKILL.md'), 'utf8')
    }).toEqual({ status: 0, conflicts: ['git-repo'], pushed: [], remote: '# remote edit\n', local: '# local edit\n' });
  });

  it.each(['gone-source', 'wrong-source'])('keeps the remote when recorded owner %s cannot be resolved', async (owner) => {
    const { remote } = await checkoutFixture();
    if (owner === 'wrong-source') {
      await writeGitCheckout(remote, owner, {});
      await writeConfig(remote, {
        include: ['git-repo', 'nested'],
        sources: {
          gitrepo: { type: 'git', url: 'https://example.invalid/git-repo.git', path: '.' },
          [owner]: { type: 'git', url: 'https://example.invalid/wrong.git', path: '.' }
        }
      });
    }
    await writeOwnership(remote, { 'git-repo': owner });

    const run = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);

    const warnings = ((resultData(run)?.warnings ?? []) as Array<{ code: string; detail: string }>);
    expect({
      status: run.status,
      remote: await remoteSkillNames(remote),
      ignored: warnings.filter((warning) => warning.code === 'source-ignored-kept').map((warning) => warning.detail),
      unverified: warnings.filter((warning) => warning.code === 'local-presence-unverifiable').map((warning) => warning.detail)
    }).toEqual({
      status: 0,
      remote: ['git-repo', 'nested'],
      ignored: [],
      unverified: [expect.stringContaining(owner)]
    });
  });

  it.each(['duplicate', 'unreadable'] as const)('does not pick a checkout with a %s competing source', async (mode) => {
    const remote = await fixture();
    await writeGitCheckout(remote, 'one', { 's/SKILL.md': '# one\n' });
    if (mode === 'duplicate') await writeGitCheckout(remote, 'two', { 's/SKILL.md': '# two\n' });
    await writeConfig(remote, {
      include: ['s'],
      sources: {
        one: { type: 'git', url: 'https://example.invalid/one.git', path: '.', branch: 'main' },
        two: { type: 'git', url: 'https://example.invalid/two.git', path: '.', branch: 'main' }
      }
    });
    const hash = await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# remote\n');
    await writeLocalManifest(remote, { s: row(hash) });
    await writeRemoteManifest(remote, { s: row(hash) });

    const status = runCli(remote, ['--json', 'status']);
    const text = runCli(remote, ['status']);
    const rows = (resultData(status)?.servers as Array<{ skills: Array<{ name: string }> }>)[0]?.skills;
    expect(rows).toContainEqual(expect.objectContaining({ name: 's', local_presence: 'unverifiable', status: 'local-unverifiable', action: 'skip', local_hash: null }));
    expect(text.stdout).toMatch(/s\s+alpha\s+skip\s+local-unverifiable/);
    await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# remote edit\n');
    const run = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);

    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(resultData(run)).toMatchObject({ pushed: [], conflicts: [], deleted: [] });
    expect(resultData(run)?.warnings).toContainEqual(expect.objectContaining({ code: 'local-presence-unverifiable', detail: expect.stringContaining('two') }));
    expect(resultData(run)?.warnings).not.toContainEqual(expect.objectContaining({ code: 'source-ignored-kept' }));
    expect(await readFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), 'utf8')).toBe('# remote edit\n');

    if (mode === 'unreadable') {
      await writeOwnership(remote, { s: 'one' });
      const owned = runCli(remote, ['--json', 'status']);
      const ownedRows = (resultData(owned)?.servers as Array<{ skills: Array<{ name: string }> }>)[0]?.skills;
      expect(ownedRows).toContainEqual(expect.objectContaining({ name: 's', local_presence: 'present' }));
    }
  });

  it('keeps an explicitly ignored source ignored', async () => {
    const remote = await fixture();
    await writeGitCheckout(remote, 'gitrepo', { 's/SKILL.md': '# ignored\n' });
    await writeConfig(remote, {
      include: ['s'],
      sources: { gitrepo: { type: 'git', url: 'https://example.invalid/git-repo.git', path: '.', branch: 'main', ignore: ['s'] } }
    });
    const hash = await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# remote\n');
    await writeLocalManifest(remote, { s: row(hash) });
    await writeRemoteManifest(remote, { s: row(hash) });

    const run = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);

    const warnings = ((resultData(run)?.warnings ?? []) as Array<{ code: string; detail: string }>);
    expect({
      status: run.status,
      remote: await remoteSkillNames(remote),
      ignored: warnings.filter((warning) => warning.code === 'source-ignored-kept').map((warning) => warning.detail),
      unverified: warnings.filter((warning) => warning.code === 'local-presence-unverifiable').map((warning) => warning.detail)
    }).toEqual({ status: 0, remote: ['s'], ignored: ['s'], unverified: [] });
  });

  it('prefers readable managed content over the checkout', async () => {
    const { remote, checkout } = await checkoutFixture();
    const managed = join(remote.syncDir, 'skills', 'git-repo');
    const managedHash = await writeSkill(managed, '# managed\n');
    await writeFile(join(remote.remoteRoot, 'skills', 'git-repo', 'SKILL.md'), '# managed\n', 'utf8');
    await rm(join(remote.remoteRoot, 'skills', 'git-repo', 'nested'), { recursive: true });
    await writeLocalManifest(remote, { 'git-repo': row(managedHash), nested: row(await hashSkillDirectory(join(remote.remoteRoot, 'skills', 'nested'))) });
    await writeFile(join(managed, 'SKILL.md'), '# managed edit\n', 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    expect({
      status: run.status,
      remote: await readFile(join(remote.remoteRoot, 'skills', 'git-repo', 'SKILL.md'), 'utf8'),
      checkout: await readFile(join(checkout, 'SKILL.md'), 'utf8'),
      managed: await readFile(join(managed, 'SKILL.md'), 'utf8')
    }).toEqual({ status: 0, remote: '# managed edit\n', checkout: '# root v1\n', managed: '# managed edit\n' });
  });

  /** One checkout-only skill `s` mirrored on the remote at `# s v1`, with the stale registry path a source update leaves. */
  async function pullFixture(): Promise<{ remote: LocalRemote; checkout: string; hash: string }> {
    const remote = await fixture();
    const checkout = await writeGitCheckout(remote, 'mine', { 's/SKILL.md': '# s v1\n' });
    await writeConfig(remote, {
      include: ['s', 'keep'],
      sources: { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: '.', branch: 'main' } }
    });
    const hash = await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# s v1\n');
    const keepHash = await writeSkill(join(remote.remoteRoot, 'skills', 'keep'), '# keep\n');
    await writeSkill(join(remote.syncDir, 'skills', 'keep'), '# keep\n');
    const rows = { s: row(hash), keep: row(keepHash) };
    await writeLocalManifest(remote, rows);
    await writeRemoteManifest(remote, rows);
    await writeSourceState(remote, 'mine', ['s']);
    return { remote, checkout, hash };
  }

  it('a blocked managed skill is never replaced by its checkout or removed', async () => {
    const { remote, checkout, hash } = await pullFixture();
    const blocked = join(remote.syncDir, 'skills', 's');
    const agent = join(remote.syncDir, 'agent');
    const remoteBlocked = join(remote.remoteRoot, 'skills', 's');
    const localManifest = join(remote.syncDir, 'manifests', 'alpha.json');
    const sources = { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: '.', branch: 'main' } };
    await writeConfig(remote, { include: ['s', 'keep', 'checkout-only'], sources, links: { s: ['claude', 'codex'] }, agents: { claude: agent, codex: agent + '-codex' } });
    const remoteAgentsRoot = join(remote.root, 'remote', 'agents');
    const existingRemoteLink = join(remoteAgentsRoot, 'claude', 's');
    const absentRemoteLink = join(remoteAgentsRoot, 'codex', 's');
    const relativeTarget = '../../.syncskill/skills/s';
    const remoteConfigPath = join(remote.remoteRoot, 'receiver_config.json');
    const remoteConfig = JSON.stringify({ remote_agents: { claude: dirname(existingRemoteLink), codex: dirname(absentRemoteLink) }, links: { s: ['claude'] } });
    const configPath = join(remote.syncDir, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.servers.alpha.remote_agents.codex = dirname(absentRemoteLink);
    await writeFile(configPath, JSON.stringify(config));
    await mkdir(dirname(absentRemoteLink), { recursive: true });
    await mkdir(agent + '-codex');
    await symlink(relativeTarget, existingRemoteLink);
    await writeFile(remoteConfigPath, remoteConfig);
    await writeSkill(blocked, '# original edited copy\n');
    await writeFile(join(blocked, '.GIT'), 'gitdir: elsewhere');
    await mkdir(agent);
    await symlink(blocked, join(agent, 's'));
    await writeSkill(join(checkout, 'checkout-only'), '# real Git source\n');
    await writeFile(join(checkout, 'checkout-only', '.git'), 'gitdir: ../.git');
    const expectedWarning = expect.objectContaining({ code: 'managed-git-metadata', detail: 's', path: blocked });
    const assertWarning = (run: ReturnType<typeof runCli>) => {
      expect.soft(resultData(run)?.warnings, run.stdout + run.stderr).toContainEqual(expectedWarning);
    };

    for (const command of ['push', 'pull', 'sync']) {
      assertWarning(runCli(remote, ['--json', command, 'alpha', '--dry-run']));
    }
    const text = runCli(remote, ['push', 'alpha', '--dry-run']);
    expect(text.stdout).toMatch(/remote-links-deferred: .*links and their configuration.*would be left unchanged/i);
    expect(text.stdout).toContain(blocked);
    expect(await readCalls(remote)).toEqual([]);

    const push = runCli(remote, ['--json', 'push', 'alpha', '-y', '--on-conflict', 'keep-local']);
    assertWarning(push);
    expect(resultData(push)?.pushed).toEqual([{ skill: 'checkout-only', server: 'alpha' }]);
    expect.soft(await readlink(existingRemoteLink), 'do not re-point existing remote link').toBe(relativeTarget);
    expect.soft(await readlink(absentRemoteLink).catch(() => null), 'do not create absent remote link').toBeNull();
    expect.soft(await readFile(remoteConfigPath, 'utf8'), 'do not publish remote link configuration').toBe(remoteConfig);
    expect.soft(push.status, push.stdout + push.stderr).toBe(6);
    expect.soft(resultData(push)?.warnings).toContainEqual(expect.objectContaining({ code: 'remote-links-deferred', server: 'alpha' }));
    expect.soft(resultData(push)?.servers).toEqual([expect.objectContaining({ server: 'alpha', remote_links_deferred: true })]);
    const published = JSON.parse(await readFile(join(remote.remoteRoot, 'manifest.json'), 'utf8')).skills;
    expect.soft(published.s).toMatchObject({ remote_hash: hash, recorded_hash: hash });
    expect.soft(published.s).not.toHaveProperty('remote_presence');
    expect(await readFile(join(remote.remoteRoot, 'skills', 'checkout-only', 'SKILL.md'), 'utf8')).toBe('# real Git source\n');
    await expect(access(join(remote.remoteRoot, 'skills', 'checkout-only', '.git'))).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(join(remoteBlocked, 'SKILL.md'), '# remote edit\n');
    await writeFile(join(remote.remoteRoot, 'skills', 'keep', 'SKILL.md'), '# healthy remote edit\n');
    const pull = runCli(remote, ['--json', 'pull', 'alpha', '-y', '--on-conflict', 'keep-remote']);
    assertWarning(pull);
    expect(resultData(pull)?.pulled).toEqual([{ skill: 'keep', server: 'alpha' }]);
    expect(await readFile(join(remote.syncDir, 'skills', 'keep', 'SKILL.md'), 'utf8')).toBe('# healthy remote edit\n');

    await rename(remoteBlocked, join(remote.root, 'saved-remote-s'));
    const deletion = runCli(remote, ['--json', 'pull', 'alpha', '-y', '--on-remote-deletion', 'delete']);
    assertWarning(deletion);
    expect(resultData(deletion)?.deleted).toEqual([]);
    await rename(join(remote.root, 'saved-remote-s'), remoteBlocked);
    await writeConfig(remote, { include: ['keep', 'checkout-only'], sources, agents: { claude: agent } });
    const cleanupConfig = JSON.parse(await readFile(configPath, 'utf8'));
    cleanupConfig.servers.alpha.remote_agents = {};
    await writeFile(configPath, JSON.stringify(cleanupConfig));
    const cleanup = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);
    assertWarning(cleanup);
    expect(resultData(cleanup)?.deleted).toEqual([]);
    expect.soft(await readlink(existingRemoteLink).catch(() => null), 'cleanup must not unlink').toBe(relativeTarget);
    expect.soft(await readlink(absentRemoteLink).catch(() => null)).toBeNull();
    expect.soft(await readFile(remoteConfigPath, 'utf8')).toBe(remoteConfig);
    await writeFile(join(remote.remoteRoot, 'skills', 'keep', 'SKILL.md'), '# healthy sync edit\n');
    const sync = runCli(remote, ['--json', 'sync', 'alpha', '-y']);
    assertWarning(sync);
    expect(resultData(sync)?.pulled).toEqual([{ skill: 'keep', server: 'alpha' }]);
    expect(await readFile(join(remote.syncDir, 'skills', 'keep', 'SKILL.md'), 'utf8')).toBe('# healthy sync edit\n');
    expect((await readCalls(remote)).filter((line) => /^(rsync |.* (?:rm -rf|promote-skill|import-skill) )/.test(line) && /[/ ]s(?:[/ ']|$)/.test(line))).toEqual([]);
    expect(await readFile(join(remoteBlocked, 'SKILL.md'), 'utf8')).toBe('# remote edit\n');
    expect(await readFile(join(blocked, 'SKILL.md'), 'utf8')).toBe('# original edited copy\n');
    expect(await readFile(join(blocked, '.GIT'), 'utf8')).toBe('gitdir: elsewhere');
    expect(await readlink(join(agent, 's'))).toBe(blocked);
    expect(await readFile(join(checkout, 's', 'SKILL.md'), 'utf8')).toBe('# s v1\n');
    expect(JSON.parse(await readFile(localManifest, 'utf8')).skills.s.recorded_hash).toBe(hash);
  });

  it('pulls remote content into skills/<name> without writing the checkout', async () => {
    const { remote, checkout } = await pullFixture();
    await writeFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), '# s remote edit\n', 'utf8');

    await enableLivePreview(remote);
    const preview = runCli(remote, ['--json', 'pull', 'alpha', '--dry-run', '--remote']);
    const run = runCli(remote, ['--json', 'pull', 'alpha', '-y']);

    expect({
      preview: [preview.status, resultData(preview)?.pulled, resultData(preview)?.backups],
      status: run.status,
      pulled: ((resultData(run)?.pulled ?? []) as Array<{ skill: string }>).map((entry) => entry.skill),
      backups: resultData(run)?.backups,
      managed: await readFile(join(remote.syncDir, 'skills', 's', 'SKILL.md'), 'utf8').catch(() => null),
      checkout: await readFile(join(checkout, 's', 'SKILL.md'), 'utf8'),
      metadata: await readFile(join(checkout, '.git', 'HEAD'), 'utf8')
    }).toEqual({
      preview: [0, [{ skill: 's', server: 'alpha' }], []],
      status: 0,
      pulled: ['s'],
      backups: [],
      managed: '# s remote edit\n',
      checkout: '# s v1\n',
      metadata: 'ref: refs/heads/main\n'
    });
  });

  it('backs up the managed copy only on the second pull', async () => {
    const { remote, checkout } = await pullFixture();
    await writeFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), '# s remote edit\n', 'utf8');
    expect(runCli(remote, ['--json', 'pull', 'alpha', '-y']).status).toBe(0);
    await writeFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), '# s remote edit 2\n', 'utf8');

    const run = runCli(remote, ['--json', 'pull', 'alpha', '-y']);

    const backups = (resultData(run)?.backups ?? []) as Array<{ skill: string; backup_path: string; size_bytes: number }>;
    expect({
      status: run.status,
      backups: await Promise.all(backups.map(async (entry) => ({
        skill: entry.skill,
        path: entry.backup_path.slice(remote.syncDir.length),
        size: entry.size_bytes,
        content: await readFile(join(entry.backup_path, 'SKILL.md'), 'utf8')
      }))),
      managed: await readFile(join(remote.syncDir, 'skills', 's', 'SKILL.md'), 'utf8').catch(() => null),
      checkout: await readFile(join(checkout, 's', 'SKILL.md'), 'utf8')
    }).toEqual({
      status: 0,
      backups: [{ skill: 's', path: join('/.backups', 'skills', 's', 'pre-pull'), size: Buffer.byteLength('# s remote edit\n'), content: '# s remote edit\n' }],
      managed: '# s remote edit 2\n',
      checkout: '# s v1\n'
    });
  });

  it('refuses a pull target occupied by a symlink and sends nothing', async () => {
    const { remote, checkout } = await pullFixture();
    const managed = join(remote.syncDir, 'skills', 's');
    const occupied = join(remote.root, 'occupied');
    await writeSkill(occupied, '# occupied\n');
    await symlink(occupied, managed);
    await writeFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), '# s remote edit\n', 'utf8');

    await enableLivePreview(remote);
    await writeFile(remote.log, '');
    const preview = runCli(remote, ['--json', 'pull', 'alpha', '--dry-run', '--remote', '--on-conflict', 'keep-remote']);
    const run = runCli(remote, ['--json', 'pull', 'alpha', '-y', '--on-conflict', 'keep-remote']);

    const warnings = ((resultData(run)?.warnings ?? []) as Array<{ code: string; detail: string }>);
    expect({
      status: run.status,
      preview: resultData(preview)?.pulled,
      skipped: ((resultData(run)?.skipped ?? []) as Array<{ skill: string }>).map((entry) => entry.skill),
      warn: warnings.filter((warning) => warning.code === 'pull-target-unsafe').map((warning) => warning.detail),
      checkout: await readFile(join(checkout, 's', 'SKILL.md'), 'utf8'),
      rsyncCalls: (await readCalls(remote)).filter((call) => call.startsWith('rsync ') && call.includes('/s')),
      occupied: await readFile(join(occupied, 'SKILL.md'), 'utf8'),
      targetStillLink: await readlink(managed)
    }).toEqual({
      status: 6,
      preview: [],
      skipped: ['s'],
      warn: ['s'],
      checkout: '# s v1\n',
      rsyncCalls: [],
      occupied: '# occupied\n',
      targetStillLink: occupied
    });
  });

  it.each(['valid config', 'invalid config', 'absolute path'])('refuses managed writes when a rejected checkout alias overlaps the store (%s)', async (mode) => {
    const { remote, checkout } = await pullFixture();
    const managed = join(remote.syncDir, 'skills', 's');
    await writeSkill(managed, '# s v1\n');
    await rename(checkout, `${checkout}.saved`);
    await symlink(managed, checkout);
    if (mode === 'invalid config') await writeConfig(remote, { include: ['s', 'keep'], sources: { mine: { type: 'git', path: '.' } } });
    if (mode === 'absolute path') {
      await writeConfig(remote, { include: ['s', 'keep'], sources: { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: managed } } });
      const doctor = runCli(remote, ['--json', 'doctor']);
      expect(doctor.events).toContainEqual(expect.objectContaining({
        type: 'result', ok: true, summary: expect.objectContaining({ warnings: [expect.objectContaining({
          code: 'SOURCE_GIT_PATH_ABSOLUTE', path: 'sources.mine.path', message: expect.stringContaining(`"${checkout}"`)
        })] })
      }));
    }
    await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# remote edit\n');
    await enableLivePreview(remote);

    const preview = runCli(remote, ['--json', 'pull', 'alpha', '--dry-run', '--remote']);
    const applied = runCli(remote, ['--json', 'pull', 'alpha', '-y']);
    expect({
      preview: resultData(preview)?.pulled,
      status: applied.status,
      pulled: resultData(applied)?.pulled,
      warnings: resultData(applied)?.warnings,
      managed: await readFile(join(managed, 'SKILL.md'), 'utf8'),
      checkoutAlias: await readlink(checkout)
    }).toEqual({
      preview: [], status: 6, pulled: [],
      warnings: [expect.objectContaining({ code: 'pull-target-unsafe', detail: 's' })],
      managed: '# s v1\n', checkoutAlias: managed
    });
  });

  it.each(['CLI policy', 'configured policy', 'recorded resolution'])('recovers an empty real managed directory with %s', async (mode) => {
    const { remote } = await pullFixture();
    await writeConfig(remote, { include: ['s', 'keep'], conflict: mode === 'configured policy' ? 'keep-remote' : undefined });
    const target = join(remote.syncDir, 'skills', 's');
    await mkdir(target);
    const edited = await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# recovered\n');
    if (mode === 'recorded resolution') {
      const localManifest = join(remote.syncDir, 'manifests', 'alpha.json');
      const manifest = JSON.parse(await readFile(localManifest, 'utf8'));
      manifest.skills.s.remote_hash = edited;
      await writeFile(localManifest, JSON.stringify(manifest));
      const resolve = runCli(remote, ['--json', 'resolve', 's', '--remote']);
      expect(resolve.status, resolve.stdout + resolve.stderr).toBe(0);
    }
    const run = runCli(remote, ['--json', 'pull', 'alpha', ...(mode === 'CLI policy' ? ['--on-conflict', 'keep-remote'] : []), '-y']);
    expect({ status: run.status, pulled: resultData(run)?.pulled, content: await readFile(join(target, 'SKILL.md'), 'utf8').catch(() => null) })
      .toEqual({ status: 0, pulled: [{ skill: 's', server: 'alpha' }], content: '# recovered\n' });
  });

  it('pushes a Git skill with a readable relative SKILL.md link and rejects unavailable markers', async () => {
    const remote = await fixture();
    const checkout = await writeGitCheckout(remote, 'mine', { 'linked/content.md': '# linked content\n', 'outside.md': '# outside\n', 'filtered/.Git/marker.md': '# metadata\n' });
    await symlink('content.md', join(checkout, 'linked', 'SKILL.md'));
    for (const [name, target] of [['outside', '../outside.md'], ['filtered', '.Git/marker.md'], ['broken', 'missing.md']]) {
      await mkdir(join(checkout, name), { recursive: true });
      await symlink(target, join(checkout, name, 'SKILL.md'));
    }
    await writeConfig(remote, {
      include: ['linked', 'outside', 'filtered', 'broken'],
      sources: { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: '.' } }
    });

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    const sent = join(remote.remoteRoot, 'skills', 'linked');
    expect({
      status: run.status,
      paths: await remoteSkillNames(remote),
      marker: await readlink(join(sent, 'SKILL.md')).catch(() => null),
      content: await readFile(join(sent, 'SKILL.md'), 'utf8').catch(() => null)
    }).toEqual({ status: 0, paths: ['linked'], marker: 'content.md', content: '# linked content\n' });
  });

  it('discovers a nested skill below a dangling parent marker and preserves its config link', async () => {
    const remote = await fixture();
    const checkout = await writeGitCheckout(remote, 'mine', { 'parent/nested/SKILL.md': '# nested\n', 'unusual/inner/SKILL.md': '# inner\n' });
    await symlink('missing.md', join(checkout, 'parent', 'SKILL.md'));
    await mkdir(join(checkout, 'unusual', 'SKILL.md'));
    const prior = await writeSkill(join(remote.remoteRoot, 'skills', 'unusual'), '# retained\n');
    await writeLocalManifest(remote, { unusual: row(prior) });
    await writeRemoteManifest(remote, { unusual: row(prior) });
    const agent = join(remote.syncDir, 'agent', 'skills');
    await mkdir(agent, { recursive: true });
    await writeConfig(remote, {
      include: ['parent', 'nested', 'unusual', 'inner'], links: { nested: ['claude'], inner: ['claude'] }, agents: { claude: agent },
      sources: { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: '.' } }
    });

    const doctor = runCli(remote, ['doctor', '--fix', '-y']);
    const config = JSON.parse(await readFile(join(remote.syncDir, 'config.json'), 'utf8'));
    const push = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);
    expect(config.links.nested, doctor.stdout + doctor.stderr).toEqual(['claude']);
    expect(config.links.inner).toEqual(['claude']);
    expect(await remoteSkillNames(remote), push.stdout + push.stderr).toEqual(['inner', 'nested', 'unusual']);
    expect(await readFile(join(remote.remoteRoot, 'skills', 'unusual', 'SKILL.md'), 'utf8')).toBe('# retained\n');
    expect(doctor.stdout).toContain('mine');
  });

  it.each(['ignores', 'excluded by owner'] as const)('can pull and delete when an unreadable Git cache %s the skill', async (mode) => {
    const { remote, checkout } = await pullFixture();
    await rename(checkout, `${checkout}.saved`);
    const sources: Record<string, unknown> = { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: '.', ...(mode === 'ignores' ? { ignore: ['s', 'new'] } : {}) } };
    if (mode === 'excluded by owner') {
      await writeGitCheckout(remote, 'known', {});
      sources.known = { type: 'git', url: 'https://example.invalid/known.git', path: '.' };
      await writeOwnership(remote, { s: 'known' });
    }
    await writeConfig(remote, { include: ['s', 'keep', 'new'], sources });
    const managed = join(remote.syncDir, 'skills');
    await writeSkill(join(managed, 's'), '# s v1\n');
    await rm(join(remote.remoteRoot, 'skills', 's'), { recursive: true });
    if (mode === 'ignores') await writeSkill(join(remote.remoteRoot, 'skills', 'new'), '# new\n');

    const run = runCli(remote, ['--json', 'pull', 'alpha', '--on-deletion', 'delete', '-y']);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(resultData(run)?.deleted).toEqual([{ skill: 's', server: 'alpha' }]);
    await expect(access(join(managed, 's'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (mode === 'ignores') await expect(readFile(join(managed, 'new', 'SKILL.md'), 'utf8')).resolves.toBe('# new\n');
  });

  it('names the unverified local skill when an incomplete source prevents a pull', async () => {
    const { remote, checkout } = await pullFixture();
    await rename(checkout, `${checkout}.saved`);
    await writeSkill(join(remote.remoteRoot, 'skills', 's'), '# remote edit\n');
    const run = runCli(remote, ['--json', 'pull', 'alpha', '-y']);
    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(resultData(run)?.skipped).toEqual([{ skill: 's', server: 'alpha' }]);
    expect(resultData(run)?.warnings).toContainEqual(expect.objectContaining({ code: 'local-presence-unverifiable', detail: expect.stringContaining('s') }));
  });

  it.each(['ignored malformed marker', 'valid and malformed paths with the same name'])('retains the remote for %s', async (mode) => {
    const remote = await fixture();
    const ignored = mode === 'ignored malformed marker';
    const checkout = await writeGitCheckout(remote, 'mine', ignored ? {} : { 'one/s/SKILL.md': '# checkout edit\n' });
    await mkdir(join(checkout, 'two', 's'), { recursive: true });
    await symlink('missing.md', join(checkout, 'two', 's', 'SKILL.md'));
    await writeConfig(remote, {
      include: ['s'], sources: { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: '.', ...(ignored ? { ignore: ['s'] } : {}) } }
    });
    const destination = join(remote.remoteRoot, 'skills', 's');
    const hash = await writeSkill(destination, '# prior\n');
    await writeLocalManifest(remote, { s: row(hash) });
    await writeRemoteManifest(remote, { s: row(hash) });

    const status = runCli(remote, ['--json', 'status']);
    const rows = (resultData(status)?.servers as Array<{ skills: Array<{ name: string }> }>)[0]?.skills;
    const push = runCli(remote, ['--json', '--yes-destructive', 'push', 'alpha', '-y']);
    expect(rows).toContainEqual(expect.objectContaining({ name: 's', local_presence: ignored ? 'ignored' : 'unverifiable', local_hash: null }));
    expect(resultData(push)).toMatchObject({ pushed: [], deleted: [] });
    expect(resultData(push)?.warnings).toContainEqual(expect.objectContaining({ code: ignored ? 'source-ignored-kept' : 'local-presence-unverifiable' }));
    await expect(readFile(join(destination, 'SKILL.md'), 'utf8')).resolves.toBe('# prior\n');
  });

  it.each(['one\\two.txt', '__proto__'])('refuses a Git payload with an unrepresentable filename (%s)', async (filename) => {
    const remote = await fixture();
    await writeGitCheckout(remote, 'mine', { 's/SKILL.md': '# skill\n', [`s/${filename}`]: '# ordinary text\n' });
    await writeConfig(remote, { include: ['s'], sources: { mine: { type: 'git', url: 'https://example.invalid/mine.git', path: '.' } } });
    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(await remoteSkillNames(remote), run.stdout + run.stderr).toEqual([]);
    expect(await readCalls(remote)).not.toContainEqual(expect.stringMatching(/^rsync | import-skill /));
    expect(resultData(run)?.warnings).toContainEqual(expect.objectContaining({ code: 'local-presence-unverifiable', detail: expect.stringContaining('mine') }));
  });

  it.each(['checkout-only', 'managed shadow', 'unavailable checkout', 'corrupt ownership'])('retains the baseline and does not re-publish after remote deletion (%s)', async (local) => {
    const { remote, checkout, hash } = await pullFixture();
    const managed = join(remote.syncDir, 'skills', 's');
    const shadow = local !== 'checkout-only';
    const retainedCheckout = local === 'unavailable checkout' ? `${checkout}.saved` : checkout;
    if (retainedCheckout !== checkout) await rename(checkout, retainedCheckout);
    if (shadow) await writeSkill(managed, '# s v1\n');
    if (local === 'corrupt ownership') await writeFile(join(remote.syncDir, '.sources', 'skills.json'), '{');
    await rm(join(remote.remoteRoot, 'skills', 's'), { recursive: true, force: true });

    const pull = runCli(remote, ['--json', 'pull', 'alpha', '--on-deletion', 'delete', '-y']);
    const stored = JSON.parse(await readFile(join(remote.syncDir, 'manifests', 'alpha.json'), 'utf8')) as {
      skills: Record<string, { local_hash: string | null; remote_hash: string | null; recorded_hash: string | null }>;
    };
    if (retainedCheckout !== checkout) await rename(retainedCheckout, checkout);
    if (local === 'corrupt ownership') await writeOwnership(remote, { s: 'mine' });
    const push = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    expect({
      pull: pull.status,
      skipped: ((resultData(pull)?.skipped ?? []) as Array<{ skill: string }>).map((entry) => entry.skill),
      warned: ((resultData(pull)?.warnings ?? []) as Array<{ code: string; detail: string }>)
        .filter((warning) => warning.code === 'pull-git-checkout-kept').map((warning) => warning.detail),
      deleted: ((resultData(pull)?.deleted ?? []) as Array<{ skill: string }>).map((entry) => entry.skill),
      row: {
        local_hash: stored.skills.s?.local_hash,
        remote_hash: stored.skills.s?.remote_hash,
        recorded_hash: stored.skills.s?.recorded_hash
      },
      managed: await readFile(join(managed, 'SKILL.md'), 'utf8').catch(() => null),
      checkout: await readFile(join(checkout, 's', 'SKILL.md'), 'utf8'),
      push: push.status,
      pushed: resultData(push)?.pushed,
      remote: await remoteSkillNames(remote)
    }).toEqual({
      pull: 6,
      skipped: ['s'],
      warned: ['s'],
      deleted: [],
      row: { local_hash: hash, remote_hash: null, recorded_hash: hash },
      managed: shadow ? '# s v1\n' : null,
      checkout: '# s v1\n',
      push: 6,
      pushed: [],
      remote: ['keep']
    });
  });
});
