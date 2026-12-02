import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDirs } from '../helpers/temp-dir.js';
import { createFakeSshBin } from '../helpers/fake-ssh.js';
import { saveConfig } from '../../src/config/config.js';
import { hashSkillDirectory, saveServerManifest, type ManifestSkillState } from '../../src/core/manifest.js';
import { createProgram } from '../../src/index.js';

/**
 * Tester #477: one `push --dry-run` gave three answers. Human output said "1 modified, 2 deleted", --json said
 * `pushed: 0, deleted: 0` (the dry-run result carried `pushed_skills: []`, and the human "deleted" was the manifest's
 * local deletions while JSON's was the orphan set), and the named warnings were printed nowhere and reached --json
 * only as a count. Both surfaces now render the same result; this runs the CLI twice on copies of one fixture.
 *
 * Fixture (real runtime, fake ssh): local has only `alpha` (changed since the last sync). The manifest recorded
 * `gamma` and `delta` as synced and they are gone locally (local deletions to carry). The remote lists alpha, gamma,
 * `elsewhere` (included, never on this machine -> kept, warned) and `old-one` (not included -> orphan). `delta` is no
 * longer in the listing, so only the manifest knows it is a deletion.
 */
const NO_AGENTS_DETAIL = 'lab declares no remote agents, so skills are copied but linked into no agent; declare one with `syncskill remote agent add lab <name> <path>` (`syncskill refresh lab --remote` lists the usual skill directories that exist on the server)';
const state = (hash: string): ManifestSkillState => ({ local_hash: hash, remote_hash: hash, recorded_hash: hash, direction: 'skip', status: 'in-sync' });

async function fixture(tempDirs: string[]): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'syncskill-surfaces-'));
  tempDirs.push(home);
  await saveConfig({
    version: 1, conflict_resolution: 'manual', agents: {}, links: {},
    servers: { lab: { host: 'lab.example.invalid', remote_agents: {}, skills: { include: ['alpha', 'gamma', 'delta', 'elsewhere'] } } },
    sources: {},
  } as never, home);
  await mkdir(join(home, '.syncskill', 'skills', 'alpha'), { recursive: true });
  await writeFile(join(home, '.syncskill', 'skills', 'alpha', 'SKILL.md'), '# alpha v2\n', 'utf8');
  await saveServerManifest(home, {
    version: 1, server: 'lab', updated_at: '2026-01-01T00:00:00Z',
    skills: { alpha: state('ra'), gamma: state('rg'), delta: state('rd') },
  });
  return home;
}

describe('push --dry-run: human output and --json report the same plan (#477)', () => {
  const tempDirs = useTempDirs();
  const saved = { PATH: process.env.PATH, json: process.env.FAKE_SSH_MANIFEST_JSON, listing: process.env.FAKE_SSH_LISTING };

  beforeEach(async () => {
    const bin = await createFakeSshBin();
    tempDirs.push(bin);
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    process.env.FAKE_SSH_MANIFEST_JSON = JSON.stringify({
      version: 1, server: 'lab', updated_at: '2026-01-01T00:00:00Z',
      skills: { alpha: state('ra'), gamma: state('rg'), delta: state('rd'), elsewhere: state('re') },
    });
    process.env.FAKE_SSH_LISTING = 'alpha gamma elsewhere old-one';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.PATH = saved.PATH;
    if (saved.json === undefined) delete process.env.FAKE_SSH_MANIFEST_JSON; else process.env.FAKE_SSH_MANIFEST_JSON = saved.json;
    if (saved.listing === undefined) delete process.env.FAKE_SSH_LISTING; else process.env.FAKE_SSH_LISTING = saved.listing;
  });

  async function run(argv: string[], home?: string): Promise<string[]> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    await createProgram(home ?? await fixture(tempDirs)).parseAsync(['node', 'syncskill', ...argv], { from: 'node' });
    vi.restoreAllMocks();
    return lines;
  }

  it('counts, deletion set and warnings agree between the two surfaces', async () => {
    const human = await run(['push', 'lab', '--dry-run']);
    const jsonLines = await run(['--json', 'push', 'lab', '--dry-run']);

    // --json stdout is JSON events only; a plan printed there would make it unparseable.
    const events = jsonLines.map((line) => JSON.parse(line) as { type: string; summary?: Record<string, any> });
    const summary = events.find((event) => event.type === 'result')?.summary as Record<string, any>;

    const humanPushed = human.filter((line) => / \((new|modified)\)$/.test(line)).length;
    const humanDeleted = human.filter((line) => / \(deleted\)$/.test(line)).map((line) => line.trim().replace(/^- /, '').replace(/ \(deleted\)$/, ''));
    const humanWarnings = human.map((line) => line.trim()).filter((line) => line.startsWith('warning: '));

    // Tester #555 (session 1cdb9811): a dry run no longer lists the remote, so the remote-only orphan
    // `old-one` is not in the plan; the manifest's own local deletions (delta, gamma) still are.
    expect(humanDeleted.sort()).toEqual(['delta', 'gamma']);
    expect(humanPushed).toBe(1);

    // mutation: dry-run returns pushed_skills: [] again -> JSON pushed 0 vs human 1 modified, red
    expect(summary.pushed).toBe(humanPushed);
    // mutation: report only the orphan set as deleted -> delta missing on one side, red
    expect(summary.deleted).toBe(humanDeleted.length);
    expect(summary.data.deleted.map((entry: { skill: string }) => entry.skill).sort()).toEqual(humanDeleted.sort());
    expect(human).toContain('Summary: 3 skill(s), 1 modified, 2 deleted');

    // Tester #555 (session 1cdb9811): the dry run cannot see the remote listing, so `elsewhere` is not
    // known to be remote-only; it warns instead that no receiver backup constrains this plan.
    // Issue 561: the fixture declares no remote agents, so the plan also says nothing will be linked.
    expect(summary.data.warnings).toEqual([{ code: 'receiver-backup-missing', server: 'lab',
      detail: 'This dry-run is not constrained by the receiver link matrix; a first push may push fewer skills.' },
    { code: 'no-remote-agents', server: 'lab', detail: NO_AGENTS_DETAIL }]);
    // mutation: stop printing warnings in the human plan -> the person never sees why this plan may be partial, red
    expect(humanWarnings).toEqual(['warning: receiver-backup-missing: This dry-run is not constrained by the receiver link matrix; a first push may push fewer skills.',
      `warning: no-remote-agents: ${NO_AGENTS_DETAIL}`]);
    expect(summary.warnings).toBe(humanWarnings.length);
  });

  /**
   * Tester #481: `--json` promises JSONL on stdout. The engine's human lines (the remote-cleanup block among them)
   * were written straight to stdout and made the stream unparseable. One result event is one line; that is the contract.
   */
  it.each([
    [['--json', 'push', 'lab', '--dry-run']],
    // The safety-net line is printed before the plan; --no-refresh reaches it without a real remote.
    [['--json', 'push', 'lab', '--dry-run', '--no-refresh']],
    [['--json', 'pull', 'lab', '--dry-run']],
    [['--json', 'sync', 'lab', '--dry-run']],
  ])('%j writes exactly one parseable JSON line (#481)', async (argv) => {
    const jsonLines = await run(argv);
    expect(jsonLines).toHaveLength(1);
    expect(() => JSON.parse(jsonLines[0]!)).not.toThrow();
    expect((JSON.parse(jsonLines[0]!) as { type: string }).type).toBe('result');
  });

  /**
   * The remote-cleanup block only runs on a real push, so it needs its own fixture. Nothing is pushed here (no local
   * skill content), which also keeps rsync out of the test: alpha is a remote-only skill the include list names and
   * the baseline records, so it is kept; old-one is the orphan the cleanup block reports.
   */
  it('--json push keeps the remote-cleanup block out of stdout (#481)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'syncskill-surfaces-cleanup-'));
    tempDirs.push(home);
    await saveConfig({
      version: 1, conflict_resolution: 'manual', agents: {}, links: {},
      servers: { lab: { host: 'lab.example.invalid', remote_agents: {}, skills: { include: ['alpha'] } } },
      sources: {},
    } as never, home);
    // alpha is in sync (same hash on both sides), so nothing is pushed and rsync never runs.
    await mkdir(join(home, '.syncskill', 'skills', 'alpha'), { recursive: true });
    await writeFile(join(home, '.syncskill', 'skills', 'alpha', 'SKILL.md'), '# alpha\n', 'utf8');
    const hash = await hashSkillDirectory(join(home, '.syncskill', 'skills', 'alpha'));
    await saveServerManifest(home, {
      version: 1, server: 'lab', updated_at: '2026-01-01T00:00:00Z',
      skills: { alpha: state(hash), 'old-one': state('ro') },
    });
    process.env.FAKE_SSH_MANIFEST_JSON = JSON.stringify({
      version: 1, server: 'lab', updated_at: '2026-01-01T00:00:00Z',
      skills: { alpha: state(hash), 'old-one': state('ro') },
    });
    process.env.FAKE_SSH_LISTING = 'alpha old-one';

    const jsonLines = await run(['--json', 'push', 'lab'], home);
    expect(jsonLines).toHaveLength(1);
    expect(() => JSON.parse(jsonLines[0]!)).not.toThrow();
  });

  /**
   * Issue 561: a server that never declared remote agents gets its skills copied and linked into nothing, and the push
   * used to say nothing about it. A real push (not a plan) names the server and both ways out, in text and --json, and
   * still succeeds; a server with an agent gets no such warning.
   */
  async function realPushFixture(remoteAgents: Record<string, string>): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'syncskill-surfaces-agents-'));
    tempDirs.push(home);
    await saveConfig({
      version: 1, conflict_resolution: 'manual', agents: {}, links: {},
      servers: { lab: { host: 'lab.example.invalid', remote_agents: remoteAgents, skills: { include: ['alpha'] } } },
      sources: {},
    } as never, home);
    await mkdir(join(home, '.syncskill', 'skills', 'alpha'), { recursive: true });
    await writeFile(join(home, '.syncskill', 'skills', 'alpha', 'SKILL.md'), '# alpha\n', 'utf8');
    const hash = await hashSkillDirectory(join(home, '.syncskill', 'skills', 'alpha'));
    await saveServerManifest(home, { version: 1, server: 'lab', updated_at: '2026-01-01T00:00:00Z', skills: { alpha: state(hash) } });
    process.env.FAKE_SSH_MANIFEST_JSON = JSON.stringify({ version: 1, server: 'lab', updated_at: '2026-01-01T00:00:00Z', skills: { alpha: state(hash) } });
    process.env.FAKE_SSH_LISTING = 'alpha';
    return home;
  }

  it('a real push to a server with no remote agents warns no-remote-agents in text and --json (#561)', async () => {
    const human = await run(['push', 'lab'], await realPushFixture({}));
    const jsonLines = await run(['--json', 'push', 'lab'], await realPushFixture({}));

    // mutation: drop the no-remote-agents push in pushToServer -> neither surface names it, red
    expect(human.map((line) => line.trim())).toContain(`warning: no-remote-agents: ${NO_AGENTS_DETAIL}`);
    expect(NO_AGENTS_DETAIL).toContain('syncskill refresh lab --remote');
    expect(NO_AGENTS_DETAIL).toContain('syncskill remote agent add lab <name> <path>');
    expect(jsonLines).toHaveLength(1);
    const result = JSON.parse(jsonLines[0]!) as { ok: boolean; summary: { data: { warnings: unknown[] } } };
    expect(result.ok).toBe(true);
    expect(result.summary.data.warnings).toContainEqual({ code: 'no-remote-agents', server: 'lab', detail: NO_AGENTS_DETAIL });
  });

  it('a push to a server with a declared remote agent does not warn no-remote-agents (#561)', async () => {
    const jsonLines = await run(['--json', 'push', 'lab'], await realPushFixture({ claude: '~/.claude/skills' }));
    const result = JSON.parse(jsonLines[0]!) as { summary: { data: { warnings?: Array<{ code: string }> } } };
    // mutation: warn unconditionally (drop the length check) -> this server is warned too, red
    expect((result.summary.data.warnings ?? []).map((warning) => warning.code)).not.toContain('no-remote-agents');
  });
});
