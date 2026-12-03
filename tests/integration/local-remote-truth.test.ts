import { access, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { applyRemoteLinks } from '../../src/core/transport.js';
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

async function writeConfig(remote: LocalRemote, extra: { include?: string[]; sources?: Record<string, unknown>; links?: Record<string, string[]> } = {}): Promise<void> {
  await mkdir(join(remote.root, 'remote', 'agents', 'claude'), { recursive: true });
  const config = {
    version: 1,
    conflict_resolution: 'manual',
    agents: {},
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

    expect(push.status, push.stdout + push.stderr).toBe(0);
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
    }).toEqual({ push: [0, []], pull: [0, []], rm: [], remoteX: true, localX: true, presence: 'unverifiable' });
  });
});
