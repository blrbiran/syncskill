import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { hashSkillDirectory } from '../../src/core/manifest.js';
import { scanSourceSkillEntries } from '../../src/source.js';
import { useTempDirs } from '../helpers/temp-dir.js';
import { createLocalRemote, resultData, runCli, type CliRun, type LocalRemote } from '../helpers/local-remote.js';

/** Spec docs/superpowers/specs/2026-12-19-git-checkout-on-demand-design.md (#629, round 55). */

function git(args: string[], cwd?: string): string {
  return execFileSync('git', cwd === undefined ? args : ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

const exists = (path: string) => access(path).then(() => true, () => false);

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
      sources: { gitrepo: { type: 'git', url: options.url?.(bare) ?? bare, path: '.', branch: 'main' } }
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
    ['push', ['push', 'alpha', '-y']],
    ['pull', ['pull', 'alpha', '-y']],
    ['sync', ['sync', 'alpha', '-y']]
  ])('%s rebuilds a missing checkout at the recorded commit and the skill is verifiable again', async (_name, args) => {
    const { remote, checkout, commitA } = await fixture();

    const run = runCli(remote, ['--json', ...args]);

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

    expect({
      codes: items.map((item) => item.code).filter((code) => code.startsWith('SOURCE_')),
      suggestion: items.find((item) => item.code === 'SOURCE_GIT_CHECKOUT_MISSING')?.suggestion?.includes('syncskill update gitrepo'),
      namesLeftover: items.find((item) => item.code === 'SOURCE_GIT_CHECKOUT_MISSING')?.message.includes(leftover),
      row,
      dryRunWarning: warnings(dryRun).some((warning) => warning.code === 'SOURCE_GIT_CHECKOUT_MISSING' && `${warning.message} ${warning.hint ?? ''}`.includes('syncskill update gitrepo')),
      checkout: await exists(checkout),
      leftover: await readFile(join(leftover, 'SKILL.md'), 'utf8')
    }, doctor.stdout + dryRun.stdout).toEqual({
      codes: ['SOURCE_GIT_CHECKOUT_MISSING'],
      suggestion: true,
      namesLeftover: true,
      row: [{ status: 'local-unverifiable', local_presence: 'unverifiable' }],
      dryRunWarning: true,
      checkout: false,
      leftover: '# old copy\n'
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
      checkout: await exists(checkout)
    }, run.stdout + run.stderr).toEqual({ count: 1, namesSource: true, step: true, checkout: false });
  });

  it('reports a recorded commit that is no longer on the remote instead of checking out the branch head', async () => {
    const { remote, checkout } = await fixture();
    const statePath = join(remote.syncDir, '.sources', 'gitrepo', 'state.json');
    const state = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
    await writeFile(statePath, `${JSON.stringify({ ...state, resolved_commit: 'f'.repeat(40) })}\n`, 'utf8');

    const run = runCli(remote, ['--json', 'push', 'alpha', '-y']);

    const failed = warnings(run).filter((warning) => warning.code === 'SOURCE_GIT_CHECKOUT_FAILED');
    expect({ count: failed.length, step: `${failed[0]?.message ?? ''} ${failed[0]?.hint ?? ''}`.includes('syncskill update gitrepo'), checkout: await exists(checkout) },
      run.stdout + run.stderr).toEqual({ count: 1, step: true, checkout: false });
  });
});
