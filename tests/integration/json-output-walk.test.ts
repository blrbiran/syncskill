// Issues #788, #789, #794: under --json each command decided for itself what reached stdout, so some printed text, some
// nothing, and help below the first level was plain text. These walks hold the rule for every registered command: a new
// command fails here until it is listed with a way to run it.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';

import { createProgram } from '../../src/index.js';
import { useTempDirs } from '../helpers/temp-dir.js';

const DIST = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const WALK_TIMEOUT = 180_000;
vi.setConfig({ testTimeout: 60_000 });

function walk(command: Command, path: string[] = []): string[] {
  return [path.join(' '), ...command.commands.flatMap((child) => walk(child, [...path, child.name()]))];
}
const REGISTERED = walk(createProgram('/nonexistent')).sort();

/**
 * Nothing registered is excluded. Not registered commands, so not in the walk: commander's own `help [command]` (one
 * case below) and `--version`, which prints the bare version in both modes (pinned by
 * cli-usage-json-error.test.ts). Prompts on an attached terminal are not walked: every run here has no TTY.
 */
const RUNS: Record<string, string[][]> = {
  '': [[], ['--quiet'], ['bogus']],
  init: [['init', '--skip-scan', '--skip-self'], ['init', '-y'], ['init']],
  install: [['install'], ['install', 'self'], ['--plan', 'install', 'self'], ['install', './missing'], ['--apply', './missing.json', 'install', 'self']],
  config: [['config']],
  'config show': [['config', 'show']],
  'config set': [['config', 'set'], ['config', 'set', '--show-paths'], ['config', 'set', 'conflict_resolution', 'manual'], ['config', 'set', 'bogus.key', '1']],
  'config link': [['config', 'link']],
  'config remote': [['config', 'remote']],
  scan: [['scan'], ['scan', '--dry-run'], ['scan', '--migrate-unmanaged'], ['scan', '--migrate-unmanaged', '--dry-run']],
  link: [['link']],
  'link list': [['link', 'list'], ['link', 'ls', '--verbose']],
  'link edit': [['link', 'edit'], ['link', 'edit', 'alpha']],
  'link set': [['link', 'set', 'alpha', 'cursor', '--dry-run'], ['link', 'set', 'alpha', 'claude'], ['link', 'set', 'alpha', 'cursor', '-y'], ['link', 'set', 'alpha', 'cursor'], ['link', 'set', 'alpha', 'nope']],
  'link add': [['link', 'add', 'alpha', 'cursor', '--dry-run'], ['link', 'add', 'alpha', 'cursor']],
  'link remove': [['link', 'remove', 'alpha', 'claude', '--dry-run'], ['link', 'remove', 'alpha', 'claude']],
  'link clear': [['link', 'clear', 'alpha', '--dry-run'], ['link', 'clear', 'alpha'], ['--yes-destructive', 'link', 'clear', 'alpha']],
  'link build': [['link', 'build', '--dry-run'], ['link', 'build'], ['link', 'build', '-y']],
  unlink: [['unlink', 'alpha', '--dry-run'], ['unlink', 'alpha'], ['--yes-destructive', 'unlink', 'alpha'], ['unlink', 'nope']],
  skill: [['skill']],
  'skill remove': [['skill', 'remove', 'alpha', '--dry-run'], ['skill', 'remove', 'alpha'], ['--yes-destructive', 'skill', 'remove', 'alpha'], ['skill', 'remove', '../x']],
  profile: [['profile']],
  'profile set': [['profile', 'set', 'p2', 'alpha'], ['profile', 'set', 'p2', 'nope']],
  'profile list': [['profile', 'list'], ['profile', 'list', 'nope']],
  'profile rm': [['profile', 'rm', 'p1'], ['profile', 'rm', 'nope']],
  inject: [['inject', '--profile', 'p1', '--target', './injected'], ['inject', '--target', './injected']],
  source: [['source']],
  'source list': [['source', 'list']],
  'source remove': [['source', 'remove', 'mine'], ['source', 'remove', 'mine', '--force'], ['source', 'remove', 'nope']],
  update: [['update'], ['update', '--all', '--dry-run'], ['update', 'mine'], ['update', 'nope']],
  remote: [['remote']],
  'remote add': [['remote', 'add', 'new', '--host', 'new.test'], ['remote', 'add', 'new']],
  'remote rm': [['remote', 'rm', 'lab'], ['remote', 'rm', 'nope']],
  'remote list': [['remote', 'list']],
  'remote show': [['remote', 'show', 'lab']],
  'remote check': [['remote', 'check', 'lab'], ['remote', 'check', 'nope']],
  'remote upgrade': [['remote', 'upgrade', 'lab']],
  'remote include': [['remote', 'include']],
  'remote include list': [['remote', 'include', 'list', 'lab']],
  'remote include add': [['remote', 'include', 'add', 'lab', 'alpha', 'absent']],
  'remote include rm': [['remote', 'include', 'rm', 'lab', 'absent']],
  'remote agent': [['remote', 'agent']],
  'remote agent ls': [['remote', 'agent', 'ls', 'lab']],
  'remote agent add': [['remote', 'agent', 'add', 'lab', 'claude', '/srv/skills']],
  'remote agent rm': [['remote', 'agent', 'rm', 'lab', 'claude']],
  'remote link': [['remote', 'link']],
  'remote link ls': [['remote', 'link', 'ls', 'lab']],
  'remote link add': [['remote', 'link', 'add', 'lab', 'alpha', 'claude']],
  'remote link rm': [['remote', 'link', 'rm', 'lab', 'alpha'], ['remote', 'link', 'rm', 'lab', 'alpha', 'claude']],
  'remote takeover': [['remote', 'takeover', 'lab', 'alpha'], ['--yes-destructive', 'remote', 'takeover', 'lab', 'alpha', '--dry-run']],
  refresh: [['refresh'], ['refresh', '--local'], ['refresh', 'lab', '--remote']],
  status: [['status'], ['status', '--remote'], ['--no-refresh', 'status']],
  diff: [['diff', 'lab'], ['diff', 'nope']],
  resolve: [['resolve', 'alpha'], ['resolve', 'alpha', '--diff'], ['resolve', 'alpha', '--local']],
  restore: [['restore', 'alpha'], ['restore', 'alpha', '--dry-run']],
  push: [['push', 'lab', '--dry-run'], ['push', 'lab'], ['push', '--remote']],
  pull: [['pull', 'lab', '--dry-run'], ['pull', 'lab']],
  sync: [['sync', 'lab', '--dry-run'], ['sync', 'lab']],
  prune: [['prune', 'lab'], ['prune', '--all', '--recover-backups']],
  doctor: [['doctor'], ['doctor', '--dry-run'], ['doctor', '--fix'], ['doctor', '--fix', '--dry-run'], ['doctor', '--fix', '--dry-run', '--yes'], ['doctor', '--fix', '--yes']]
};

type ConfigState = 'healthy' | 'missing' | 'corrupt' | 'unhealthy';
interface Run { argv: string[]; code: number; stdout: string; stderr: string }

const tempDirs = useTempDirs();

async function createHome(state: ConfigState): Promise<string> {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'syncskill-json-walk-')));
  tempDirs.push(home);
  const syncDir = join(home, 'state');
  const agentHome = join(syncDir, '.agent-home');
  await mkdir(join(home, 'bin'), { recursive: true });
  // No network: every remote is unreachable, which is a refusal the walk covers too.
  for (const tool of ['ssh', 'scp', 'rsync']) await writeFile(join(home, 'bin', tool), '#!/bin/sh\nexit 255\n', { mode: 0o755 });
  if (state === 'missing') return home;
  for (const dir of [join(syncDir, 'skills', 'alpha'), join(home, 'mine', 'gamma')]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), '# skill\n');
  }
  for (const agent of ['.claude', '.cursor']) await mkdir(join(agentHome, agent, 'skills'), { recursive: true });
  await writeFile(join(syncDir, 'config.json'), state === 'corrupt' ? '{ not json' : JSON.stringify({
    version: 1,
    conflict_resolution: 'manual',
    agents: { claude: '~/.claude/skills', cursor: '~/.cursor/skills' },
    links: { alpha: ['claude'], ...(state === 'unhealthy' ? { gone: ['claude'], alpha: ['claude', 'absent-agent'] } : {}) },
    profiles: { p1: ['alpha'] },
    servers: { lab: { host: 'lab.test', remote_agents: {} } },
    sources: { mine: { type: 'local', path: join(home, 'mine') } }
  }));
  return home;
}

function run(home: string, argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${join(home, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR, ...extraEnv };
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [DIST, '--sync-dir', join(home, 'state'), ...argv], { env, cwd: home, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ argv, code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr });
    });
    child.stdin?.end();
  });
}

async function runAll<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  }));
  return results;
}

const parse = (line: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
};
const lines = (stdout: string): string[] => stdout.split('\n').filter((line, index, all) => index < all.length - 1 || line !== '');
const eventsOf = (result: Run) => lines(result.stdout).map((line) => JSON.parse(line) as { type: string; code?: string; ok?: boolean; command?: string; summary?: Record<string, unknown> });

/** One line per broken run, so a failure names every command at once. */
function violations(results: Run[]): string[] {
  return results.flatMap(({ argv, code, stdout, stderr }) => {
    const name = argv.join(' ');
    const events = lines(stdout).map(parse);
    const bad = events.findIndex((event) => event === null || typeof event.type !== 'string');
    if (bad !== -1) return [`${name}: not an event: ${lines(stdout)[bad]}`];
    const found = events.filter((event) => event!.type === 'result');
    if (found.length !== 1 || events.at(-1) !== found[0]) return [`${name}: ${found.length} result events (exit ${code}); stderr: ${stderr.trim()}`];
    if (found[0]!.ok !== (code === 0)) return [`${name}: ok ${String(found[0]!.ok)} with exit ${code}`];
    return [];
  });
}

describe('--json output of every registered command', () => {
  it('the walk lists every registered command and nothing else', () => {
    expect(Object.keys(RUNS).sort()).toEqual(REGISTERED);
  });

  it.each([
    ['--json <command> --help', (path: string[]) => ['--json', ...path, '--help']],
    ['<command> --help --json', (path: string[]) => [...path, '--help', '--json']]
  ])('%s is the introspection JSON at any depth', async (_title, argvFor) => {
    const home = await createHome('missing');
    const results = await runAll(REGISTERED, async (name) => ({ name, result: await run(home, argvFor(name === '' ? [] : name.split(' '))) }));
    const broken = results.flatMap(({ name, result }) => {
      const documents = lines(result.stdout).map(parse);
      const document = documents[0];
      const named = name === '' ? Array.isArray(document?.commands) : document?.name === name && Array.isArray(document.flags);
      return result.code === 0 && result.stderr === '' && documents.length === 1 && named ? [] : [`${name}: ${result.stdout.slice(0, 80)}`];
    });
    expect(broken).toEqual([]);
  }, WALK_TIMEOUT);

  it('a group\'s own `help [command]` and SYNCSKILL_JSON=1 follow the same rule', async () => {
    const home = await createHome('missing');
    expect(JSON.parse((await run(home, ['--json', 'source', 'help', 'remove'])).stdout)).toMatchObject({ name: 'source remove' });
    expect(JSON.parse((await run(home, ['remote', 'add', '--help'], { SYNCSKILL_JSON: '1' })).stdout)).toMatchObject({ name: 'remote add' });
    const unknown = await run(home, ['--json', 'source', 'help', 'bogus']);
    expect(violations([unknown])).toEqual([]);
    expect(eventsOf(unknown)[0]).toMatchObject({ type: 'error', code: 'E_USAGE', message: expect.stringContaining('bogus') });
  });

  it.each<ConfigState>(['healthy', 'missing', 'corrupt', 'unhealthy'])('every command ends with one result event and no other text (%s config)', async (state) => {
    // Without a readable config every variant of a command stops at the same place, so one run each is enough.
    const runs = state === 'missing' || state === 'corrupt' ? Object.values(RUNS).map(([first]) => first!) : Object.values(RUNS).flat();
    const results = await runAll(runs, async (argv) => run(await createHome(state), ['--json', ...argv]).then((result) => ({ ...result, argv })));
    expect(violations(results)).toEqual([]);
  }, WALK_TIMEOUT);

  it('every command refuses an unknown option with one E_USAGE result', async () => {
    const home = await createHome('healthy');
    const results = await runAll(REGISTERED, (name) => run(home, ['--json', ...(name === '' ? [] : name.split(' ')), '--no-such-option']));
    expect(violations(results)).toEqual([]);
    expect(results.filter(({ code, stdout }) => code !== 2 || !stdout.includes('"code":"E_USAGE"')).map(({ argv }) => argv)).toEqual([]);
  }, WALK_TIMEOUT);

  it.each([[['config']], [['config', 'link']], [['config', 'remote']], [['remote']], [['link']], [['link', 'edit', 'alpha']], [['scan', '--migrate-unmanaged']], [['source', 'remove', 'mine']]])(
    'a command that needs a person refuses instead of prompting: %s', async (argv) => {
      const home = await createHome('healthy');
      await mkdir(join(home, 'state', '.agent-home', '.claude', 'skills', 'stray'), { recursive: true });
      await writeFile(join(home, 'state', '.agent-home', '.claude', 'skills', 'stray', 'SKILL.md'), '# stray\n');
      const result = await run(home, ['--json', ...argv]);
      expect(violations([{ ...result, argv }])).toEqual([]);
      expect(result.code).toBe(4);
      expect(eventsOf(result).find((event) => event.type === 'error')).toMatchObject({ code: 'E_NEEDS_INPUT' });
    });
});

describe('doctor --json (#788)', () => {
  it.each<[ConfigState, string, number]>([['missing', 'E_UNEXPECTED', 1], ['corrupt', 'E_CONFIG_CORRUPT', 3]])(
    'a %s config is the same error as status, with and without --fix', async (state, code, exit) => {
      const home = await createHome(state);
      const status = await run(home, ['--json', 'status']);
      const expected = eventsOf(status).find((event) => event.type === 'error');
      expect(expected).toMatchObject({ code });
      for (const flags of [[], ['--fix'], ['--dry-run'], ['--fix', '--yes']]) {
        const result = await run(home, ['--json', 'doctor', ...flags]);
        expect({ code: result.code, stderr: result.stderr }).toEqual({ code: exit, stderr: '' });
        const [error, final, ...rest] = eventsOf(result);
        expect(error).toEqual(expected);
        expect(final).toMatchObject({ type: 'result', command: 'doctor', ok: false, summary: { error: code } });
        expect(rest).toEqual([]);
      }
      const text = await run(home, ['doctor']);
      expect(text.code).toBe(exit);
      expect(text.stdout).toBe('');
      expect(text.stderr).toMatch(/^Failed to load config: /);
    });

  it('--fix --yes reports what it fixed, --dry-run what it would fix, and --fix alone needs -y', async () => {
    const home = await createHome('unhealthy');
    const summary = async (...flags: string[]) => {
      const result = await run(home, ['--json', 'doctor', '--fix', ...flags]);
      return { code: result.code, summary: eventsOf(result).at(-1)!.summary! };
    };
    expect(await summary()).toMatchObject({ code: 4, summary: { error: 'E_NEEDS_INPUT', fixed: [] } });
    const preview = await summary('--dry-run', '--yes');
    expect(preview).toMatchObject({ code: 0, summary: { dry_run: true, skipped: [] } });
    expect(preview.summary.fixed).toEqual(expect.arrayContaining(['links.gone']));
    const applied = await summary('--yes');
    expect(applied.summary).toMatchObject({ dry_run: false, fixed: preview.summary.fixed });
    expect((await summary('--yes')).summary.fixed).not.toContain('links.gone');
  });
});

describe('config set --json (#789)', () => {
  it('missing arguments are E_USAGE and exit 2 in both modes', async () => {
    const home = await createHome('healthy');
    const json = await run(home, ['--json', 'config', 'set']);
    expect({ code: json.code, stderr: json.stderr }).toEqual({ code: 2, stderr: '' });
    expect(eventsOf(json)[0]).toMatchObject({ type: 'error', code: 'E_USAGE' });
    const text = await run(home, ['config', 'set', 'only-a-key']);
    expect(text).toMatchObject({ code: 2, stdout: '', stderr: '✗ config set requires <key> and <value>, or use --show-paths\n' });
  });

  it('--show-paths lists the paths the TSV shows, with the same values', async () => {
    const home = await createHome('healthy');
    const text = await run(home, ['config', 'set', '--show-paths']);
    const rows = lines(text.stdout).map((line) => line.split('\t')).map(([path, value]) => ({ path, value: JSON.parse(value!) as unknown }));
    expect(rows.length).toBeGreaterThan(3);
    const json = await run(home, ['--json', 'config', 'set', '--show-paths']);
    expect(eventsOf(json)).toEqual([expect.objectContaining({ type: 'result', command: 'config set', ok: true, summary: { paths: rows } })]);
  });
});

describe('install --plan --json', () => {
  it('carries the plan in the result, and --apply takes the saved stream', async () => {
    const home = await createHome('healthy');
    const planned = await run(home, ['--json', '--plan', 'install', 'self']);
    expect(eventsOf(planned).at(-1)).toMatchObject({ type: 'result', ok: true, summary: { data: { version: 1, command: 'install' } } });
    await writeFile(join(home, 'plan.jsonl'), planned.stdout);
    const applied = await run(home, ['--json', '--apply', './plan.jsonl', 'install', 'self']);
    expect(applied.code, applied.stdout).toBe(0);
    expect(eventsOf(applied).at(-1)).toMatchObject({ ok: true, summary: { installed: true } });
  });
});
