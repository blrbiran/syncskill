import { execFileSync } from 'node:child_process';
import { access, mkdir, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { hashSkillDirectory } from '../../src/core/manifest.js';
import { listMissingGitCheckouts, rebuildGitCheckout, scanSourceSkillEntries } from '../../src/source.js';
import { useTempDirs } from '../helpers/temp-dir.js';
import { createLocalRemote, resultData, runCli, type CliRun, type LocalRemote } from '../helpers/local-remote.js';

/** Spec docs/superpowers/specs/2026-12-19-git-checkout-on-demand-design.md (#629, round 55). */

function git(args: string[], cwd?: string): string {
  return execFileSync('git', cwd === undefined ? args : ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

const exists = (path: string) => access(path).then(() => true, () => false);

/** Protocol v0 (old git daemon, older Gitea/Bitbucket): the server refuses a fetch of an unadvertised commit. */
const PROTOCOL_V0 = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.version', GIT_CONFIG_VALUE_0: '0' };

describe('git checkout on demand (#629)', { timeout: 60_000 }, () => {
  const tempDirs = useTempDirs();

  interface Fixture {
    remote: LocalRemote;
    checkout: string;
    commitA: string;
    commitB: string;
  }

  /** Bare repo with `s` at `# v1` (A) then `# v2` (B); the state records A; the server holds `s` at `# v1`; no checkout. */
  async function fixture(options: { url?: (bare: string) => string } = {}): Promise<Fixture> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    const bare = join(remote.root, 'skills.git');
    const work = join(remote.root, 'work');
    git(['init', '-q', '--bare', '-b', 'main', bare]);
    git(['init', '-q', '-b', 'main', work]);
    await mkdir(join(work, 's'), { recursive: true });
    const commit = async (body: string) => {
      await writeFile(join(work, 's', 'SKILL.md'), body, 'utf8');
      git(['add', '.'], work);
      git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', body], work);
      return git(['rev-parse', 'HEAD'], work);
    };
    const commitA = await commit('# v1\n');
    const commitB = await commit('# v2\n');
    git(['push', '-q', bare, 'main'], work);

    await mkdir(join(remote.root, 'remote', 'agents', 'claude'), { recursive: true });
    await writeFile(join(remote.syncDir, 'config.json'), `${JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: {},
      links: {},
      servers: {
        alpha: {
          host: 'alpha.test',
          remote_repo: remote.remoteRoot,
          remote_agents: { claude: join(remote.root, 'remote', 'agents', 'claude') },
          skills: { include: ['s'] }
        }
      },
      sources: { gitrepo: { type: 'git', url: options.url?.(bare) ?? `file://${bare}`, path: '.', branch: 'main' } }
    }, null, 2)}\n`, 'utf8');
    await mkdir(join(remote.syncDir, '.sources', 'gitrepo'), { recursive: true });
    await writeFile(join(remote.syncDir, '.sources', 'gitrepo', 'state.json'),
      `${JSON.stringify({ materialized_skills: ['s'], updated_at: '2026-01-01T00:00:00.000Z', resolved_commit: commitA })}\n`, 'utf8');
    await writeFile(join(remote.syncDir, '.sources', 'skills.json'), `${JSON.stringify({ owners: { s: 'gitrepo' } })}\n`, 'utf8');

    const remoteSkill = join(remote.remoteRoot, 'skills', 's');
    await mkdir(remoteSkill, { recursive: true });
    await writeFile(join(remoteSkill, 'SKILL.md'), '# v1\n', 'utf8');
    const hash = await hashSkillDirectory(remoteSkill);
    const row = { local_hash: hash, remote_hash: hash, recorded_hash: hash, direction: 'skip', status: 'in-sync' };
    const manifest = (path: string) => writeFile(path,
      `${JSON.stringify({ version: 1, server: 'alpha', updated_at: '2026-01-01T00:00:00.000Z', skills: { s: row } }, null, 2)}\n`, 'utf8');
    await mkdir(join(remote.syncDir, 'manifests'), { recursive: true });
    await manifest(join(remote.syncDir, 'manifests', 'alpha.json'));
    await manifest(join(remote.remoteRoot, 'manifest.json'));

    return { remote, checkout: join(remote.syncDir, '.sources', 'gitrepo', 'checkout'), commitA, commitB };
  }

  function statusRow(remote: LocalRemote) {
    const status = runCli(remote, ['--json', 'status']);
    const rows = (resultData(status)?.servers as Array<{ skills: Array<Record<string, unknown>> }> | undefined)?.[0]?.skills ?? [];
    return rows.filter((entry) => entry.name === 's').map(({ status: rowStatus, local_presence }) => ({ status: rowStatus, local_presence }));
  }

  function warnings(run: CliRun) {
    return run.events.filter((event) => event.type === 'warning') as Array<{ code: string; message: string; hint?: string }>;
  }

  it.each([
    ['push', ['push', 'alpha', '-y'], {}],
    ['pull', ['pull', 'alpha', '-y'], {}],
    ['sync', ['sync', 'alpha', '-y'], {}],
    ['push over protocol v0', ['push', 'alpha', '-y'], PROTOCOL_V0]
  ])('%s rebuilds a missing checkout at the recorded commit and the skill is verifiable again', async (_name, args, env) => {
    const { remote, checkout, commitA } = await fixture();

    const run = runCli(remote, ['--json', ...args], env);

    expect({
      status: run.status,
      head: await exists(checkout) ? git(['rev-parse', 'HEAD'], checkout) : null,
      remote: await readFile(join(remote.remoteRoot, 'skills', 's', 'SKILL.md'), 'utf8'),
      row: statusRow(remote),
      warnings: warnings(run).map((warning) => warning.code)
    }, run.stdout + run.stderr).toEqual({
      status: 0,
      head: commitA,
      remote: '# v1\n',
      row: [{ status: 'in-sync', local_presence: 'present' }],
      warnings: []
    });
  });

  it('does not substitute a checkout for managed data with Git metadata and a missing marker (#758)', async () => {
    const { remote, checkout } = await fixture();
    git(['clone', '-q', `file://${join(remote.root, 'skills.git')}`, checkout]);
    const installed = join(remote.syncDir, 'skills', 's');
    await mkdir(join(installed, '.git'), { recursive: true });
    await writeFile(join(installed, 'editing.txt'), 'Local draft');
    // Do not classify the checkout as the local side merely because the user removed the managed marker.
    expect(statusRow(remote)).toEqual([{ status: 'local-unverifiable', local_presence: 'unverifiable' }]);
    expect(await readFile(join(installed, 'editing.txt'), 'utf8')).toBe('Local draft');
  });

  it('scans a missing checkout as a pure read that names the missing checkout', async () => {
    const { remote, checkout } = await fixture();
    const config = JSON.parse(await readFile(join(remote.syncDir, 'config.json'), 'utf8')) as { sources: Record<string, unknown> };
    const previousHome = process.env.HOME;
    process.env.HOME = remote.home;
    try {
      const scan = await scanSourceSkillEntries(remote.home, 'gitrepo', config.sources.gitrepo);
      expect({ unreadable: scan.unreadable, issue: scan.issue, entries: scan.entries, checkout: await exists(checkout) })
        .toEqual({ unreadable: true, issue: { kind: 'checkout-missing', expectedCheckout: checkout }, entries: [], checkout: false });
    } finally {
      process.env.HOME = previousHome;
    }
  });

  it('doctor names the one step and the old directory, and neither doctor, status nor a dry run clones', async () => {
    const { remote, checkout } = await fixture();
    const leftover = join(remote.syncDir, 'sources', 'gitrepo');
    await mkdir(leftover, { recursive: true });
    await writeFile(join(leftover, 'SKILL.md'), '# old copy\n', 'utf8');

    const doctor = runCli(remote, ['--json', 'doctor']);
    const items = ((doctor.events.find((event) => event.type === 'result')?.summary as { warnings?: Array<{ code: string; message: string; suggestion?: string }> })?.warnings ?? []);
    const row = statusRow(remote);
    const dryRun = runCli(remote, ['--json', 'push', 'alpha', '--dry-run']);
    const configIssues = warnings(dryRun).filter((warning) => warning.code === 'W_CONFIG_ISSUES').map((warning) => warning.message);

    // Ruling 2026-12-20 (human authorised rewriting criteria; #629 round 56): the old directory is its own item,
    // SOURCE_GIT_LEGACY_CHECKOUT, reported whether or not the checkout is missing (it outlives the rebuild).
    expect({
      codes: items.map((item) => item.code).filter((code) => code.startsWith('SOURCE_')),
      suggestion: items.find((item) => item.code === 'SOURCE_GIT_CHECKOUT_MISSING')?.suggestion?.includes('syncskill update gitrepo'),
      namesLeftover: items.find((item) => item.code === 'SOURCE_GIT_LEGACY_CHECKOUT')?.message.includes(leftover),
      row,
      dryRunWarning: warnings(dryRun).some((warning) => warning.code === 'SOURCE_GIT_CHECKOUT_MISSING' && `${warning.message} ${warning.hint ?? ''}`.includes('syncskill update gitrepo')),
      configIssues,
      checkout: await exists(checkout),
      leftover: await readFile(join(leftover, 'SKILL.md'), 'utf8')
    }, doctor.stdout + dryRun.stdout).toEqual({
      codes: ['SOURCE_GIT_CHECKOUT_MISSING', 'SOURCE_GIT_LEGACY_CHECKOUT'],
      suggestion: true,
      namesLeftover: true,
      row: [{ status: 'local-unverifiable', local_presence: 'unverifiable' }],
      dryRunWarning: true,
      // INCLUDE_NOT_VISIBLE and the old directory: the missing checkout is reported once, by its own warning.
      configIssues: ['⚠ Config has 2 issues (run `syncskill doctor` to fix)'],
      checkout: false,
      leftover: '# old copy\n'
    });
  });

  it('old directory with agent links into it: doctor puts the re-link first, and update + link build converge', async () => {
    const { remote } = await fixture();
    // The tester's machine (round 56): the git source's old checkout location still holds the skill, the agents link
    // into it, the new checkout is missing and the managed store has no copy of the skill.
    const leftover = join(remote.syncDir, 'sources', 'gitrepo');
    await mkdir(join(leftover, 's'), { recursive: true });
    await writeFile(join(leftover, 's', 'SKILL.md'), '# old copy\n', 'utf8');
    // Inside the --sync-dir root: an agent directory outside it is never scanned (AGENT_PATH_ESCAPE).
    const agentDir = join(remote.syncDir, 'agent-claude');
    await mkdir(agentDir, { recursive: true });
    await symlink(join(leftover, 's'), join(agentDir, 's'));
    const configPath = join(remote.syncDir, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    await writeFile(configPath, `${JSON.stringify({ ...config, agents: { claude: agentDir }, links: { s: ['claude'] } }, null, 2)}\n`, 'utf8');
    const legacyItem = (run: CliRun) => ((run.events.find((event) => event.type === 'result')?.summary as { warnings?: Array<{ code: string; message: string; suggestion?: string }> })?.warnings ?? [])
      .find((item) => item.code === 'SOURCE_GIT_LEGACY_CHECKOUT');

    const before = legacyItem(runCli(remote, ['--json', 'doctor']));
    // mutation: count no links (always say "delete it") -> the first doctor advises deleting a linked directory, red
    expect({
      linked: before?.message.includes('1 agent link still points into it'),
      relinkFirst: before?.suggestion?.includes('syncskill update gitrepo') && before.suggestion.includes('syncskill link build'),
      saysDelete: /\bdelete\b|\brm\b/i.test(`${before?.message ?? ''} ${before?.suggestion ?? ''}`.replace(/delete it after that/, ''))
    }).toEqual({ linked: true, relinkFirst: true, saysDelete: false });

    const update = runCli(remote, ['--json', 'update', 'gitrepo']);
    const build = runCli(remote, ['--json', 'link', 'build']);
    const after = legacyItem(runCli(remote, ['--json', 'doctor']));

    expect({
      update: update.status,
      build: build.status,
      link: await readlink(join(agentDir, 's')),
      afterLinked: after?.message.includes('no agent link points into it'),
      afterSuggestion: after?.suggestion?.includes(leftover)
    }, update.stdout + update.stderr + build.stdout + build.stderr).toEqual({
      update: 0,
      build: 0,
      link: join(remote.syncDir, 'skills', 's'),
      afterLinked: true,
      afterSuggestion: true
    });
  });

  it('reports a failed rebuild with the source and the one step, and leaves no checkout', async () => {
    const { remote, checkout } = await fixture({ url: (bare) => `${bare}-missing` });

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    const failed = warnings(run).filter((warning) => warning.code === 'SOURCE_GIT_CHECKOUT_FAILED');
    expect({
      count: failed.length,
      namesSource: failed[0]?.message.includes('"gitrepo"'),
      step: `${failed[0]?.message ?? ''} ${failed[0]?.hint ?? ''}`.includes('syncskill update gitrepo'),
      checkout: await exists(checkout),
      residue: (await readdir(join(checkout, '..'))).filter((entry) => entry !== 'state.json')
    }, run.stdout + run.stderr).toEqual({ count: 1, namesSource: true, step: true, checkout: false, residue: [] });
  });

  it('reports a recorded commit that is no longer on the remote instead of checking out the branch head', async () => {
    const { remote, checkout } = await fixture();
    const statePath = join(remote.syncDir, '.sources', 'gitrepo', 'state.json');
    const state = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
    await writeFile(statePath, `${JSON.stringify({ ...state, resolved_commit: 'f'.repeat(40) })}\n`, 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    const failed = warnings(run).filter((warning) => warning.code.startsWith('SOURCE_GIT_'));
    expect({
      codes: failed.map((warning) => warning.code),
      step: `${failed[0]?.message ?? ''} ${failed[0]?.hint ?? ''}`.includes('syncskill update gitrepo'),
      checkout: await exists(checkout)
    }, run.stdout + run.stderr).toEqual({ codes: ['SOURCE_GIT_COMMIT_MISSING'], step: true, checkout: false });
  });

  it('materializes the root skill without checkout metadata on update (#758)', async () => {
    const { remote, checkout } = await fixture();
    const work = join(remote.root, 'work');
    await writeFile(join(work, 'SKILL.md'), '# Root skill\n');
    await writeFile(join(work, '.gitignore'), 'cache\n');
    git(['add', 'SKILL.md', '.gitignore'], work);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'root skill'], work);
    git(['push', '-q', join(remote.root, 'skills.git'), 'main'], work);
    const attempt = runCli(remote, ['update', 'gitrepo', '--yes']);
    expect(attempt.status, attempt.stdout + attempt.stderr).toBe(0);
    const skills = join(remote.syncDir, 'skills');
    const roots = (await readdir(skills)).filter((name) => name !== 's');
    expect(roots).toHaveLength(1);
    const root = join(skills, roots[0]!);
    expect(await readFile(join(root, 'SKILL.md'), 'utf8')).toBe('# Root skill\n');
    expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe('cache\n');
    // Mutation: cp recursively without filtering -> the managed payload is a second checkout.
    expect((await readdir(root)).some((name) => name.toLowerCase() === '.git')).toBe(false);
    expect(await exists(join(checkout, '.git'))).toBe(true);
    expect(await hashSkillDirectory(root)).toBe(await hashSkillDirectory(checkout, { excludeGitMetadata: true }));
  });

  it('update moves a rebuilt checkout to the branch head and records it', async () => {
    const { remote, checkout, commitB } = await fixture();
    const push = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(push.status, push.stdout + push.stderr).toBe(0);

    const update = runCli(remote, ['update', 'gitrepo', '--yes']);

    const state = JSON.parse(await readFile(join(remote.syncDir, '.sources', 'gitrepo', 'state.json'), 'utf8')) as { resolved_commit: string };
    expect({ status: update.status, head: git(['rev-parse', 'HEAD'], checkout), recorded: state.resolved_commit }, update.stdout + update.stderr)
      .toEqual({ status: 0, head: commitB, recorded: commitB });
  });

  it('a rejected config refuses before anything is cloned', async () => {
    const { remote, checkout } = await fixture();
    await writeFile(join(remote.syncDir, 'skills'), 'not a directory\n', 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    expect({ error: run.events.find((event) => event.type === 'error')?.code, checkout: await exists(checkout) }, run.stdout + run.stderr)
      .toEqual({ error: 'E_CONFIG_UNHEALTHY', checkout: false });
  });

  it('ignores an interrupted build directory and keeps an existing checkout as it is', async () => {
    // Design: a build directory is never adopted (it may belong to a live concurrent build, so it is not deleted either);
    // an existing checkout is the cache `update` owns and is not re-checked out, whatever commit it is at.
    const first = await fixture();
    const stale = join(first.checkout, '..', 'checkout.build-interrupted');
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, 'partial'), 'x', 'utf8');
    const run = runCli(first.remote, ['--json', 'push', 'alpha', '-y']);

    const second = await fixture();
    git(['clone', '-q', `file://${join(second.remote.root, 'skills.git')}`, second.checkout]);
    const kept = runCli(second.remote, ['--json', 'push', 'alpha', '-y']);

    expect({
      status: run.status,
      head: git(['rev-parse', 'HEAD'], first.checkout),
      stale: await readFile(join(stale, 'partial'), 'utf8'),
      keptHead: git(['rev-parse', 'HEAD'], second.checkout),
      keptFetches: warnings(kept).map((warning) => warning.code).filter((code) => code.startsWith('SOURCE_GIT_'))
    }, run.stdout + kept.stdout).toEqual({ status: 0, head: first.commitA, stale: 'x', keptHead: second.commitB, keptFetches: [] });
  });

  it('two concurrent rebuilds both succeed and neither removes the other\'s checkout', async () => {
    const { remote, checkout, commitA } = await fixture();
    const config = JSON.parse(await readFile(join(remote.syncDir, 'config.json'), 'utf8')) as { sources: Record<string, unknown> };
    const [source] = await listMissingGitCheckouts(remote.home, config.sources);

    const results = await Promise.allSettled([rebuildGitCheckout(remote.home, source!), rebuildGitCheckout(remote.home, source!)]);

    expect({
      results: results.map((result) => result.status),
      head: git(['rev-parse', 'HEAD'], checkout),
      entries: (await readdir(join(checkout, '..'))).sort()
    }).toEqual({ results: ['fulfilled', 'fulfilled'], head: commitA, entries: ['checkout', 'state.json'] });
  });
});
