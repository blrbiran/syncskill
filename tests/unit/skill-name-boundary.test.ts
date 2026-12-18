import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOutput } from '../../src/cli/output.js';
import type { SyncSkillConfig } from '../../src/config/config.js';
import { checkSkillReferences, diagnoseConfig, formatDiagnosticItem } from '../../src/config/config-doctor.js';
import { resolveLocalSkills } from '../../src/core/local-skills.js';
import { listLocalSkillNames } from '../../src/core/manifest.js';
import { isValidSkillName } from '../../src/core/skill-name.js';
import { resolveConfiguredSkillSourceDir } from '../../src/linker.js';
import { scanRemoteAgents, scanRemoteSkills, type TransportRuntime } from '../../src/core/transport.js';
import { materializeSource, scanSourceSkillEntries } from '../../src/source.js';
import { saveConfig } from '../../src/config/config.js';
import { makeConfig } from '../helpers/config.js';

// #626: names that must never reach a path or a terminal unescaped.
const INVALID = ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'nl\nname', 'esc\u001bname', 'nul\u0000name', 'bidi\u202ename'];

describe('isValidSkillName (#626)', () => {
  it.each(INVALID)('rejects %j', (name) => {
    expect(isValidSkillName(name)).toBe(false);
  });

  it.each(['plain', 'my-skill_2', 'with.dot', 'with space', 'ünïcode', '技能'])('accepts %j', (name) => {
    expect(isValidSkillName(name)).toBe(true);
  });
});

async function writeSkill(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), '# skill\n');
}

describe('skill name boundaries on disk (#626)', () => {
  let home: string;
  let skillsDir: string;
  let repo: string;
  // Names a directory can actually carry ('/' cannot); readdir hands them back verbatim.
  const onDisk = ['nl\nname', 'esc\u001bname', 'bidi\u202ename'];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'skill-name-boundary-'));
    skillsDir = join(home, '.syncskill', 'skills');
    repo = join(home, 'repo');
    for (const name of ['good', ...onDisk]) {
      await writeSkill(join(skillsDir, name));
      await writeSkill(join(repo, name));
    }
    await mkdir(join(skillsDir, '.staging'), { recursive: true });
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('source discovery keeps valid names and sets invalid ones aside', async () => {
    const scan = await scanSourceSkillEntries(home, 'mine', { type: 'local', path: repo });
    // mutation: drop the isValidSkillName check in discoverMaterializedSkillEntries -> entries gain the three names, red
    expect(scan.entries.map((entry) => entry.name)).toEqual(['good']);
    expect([...scan.invalidNames].sort()).toEqual([...onDisk].sort());
    expect(scan.unreadable).toBe(false);
  });

  it('materializing a source skips an invalid name as a reported conflict and writes nothing for it', async () => {
    const managed = join(home, 'other-home');
    const source = { type: 'local' as const, url: repo, path: '.' };
    await saveConfig(makeConfig({ sources: { mine: source } }), managed);
    const result = await materializeSource(managed, 'mine', source, '2026-12-18T00:00:00.000Z');
    // mutation: drop the invalid-name push in syncSource -> skipped_conflicts lacks them, red
    expect(result.skipped_conflicts).toEqual([...onDisk].sort().map((skill) => ({ skill, reason: 'invalid-name' })));
    expect(result.materialized_skills).toEqual(['good']);
  });

  it('an invalid inferred root name is set aside too', async () => {
    const root = join(home, 'root\u001bskill');
    await writeSkill(root);
    const scan = await scanSourceSkillEntries(home, 'rooted', { type: 'local', path: root });
    expect(scan.entries).toEqual([]);
    expect([...scan.invalidNames]).toEqual(['root\u001bskill']);
  });

  it('the managed store never resolves or lists an invalid name', async () => {
    const resolved = await resolveLocalSkills(home, false, makeConfig());
    // mutation: revert local-skills.ts to `startsWith('.')` -> the three names resolve as managed skills, red
    expect([...resolved.skills.keys()]).toEqual(['good']);
    // mutation: drop isValidSkillName from listLocalSkillNames -> '.staging' and the three names are listed, red
    expect(await listLocalSkillNames(home, false)).toEqual(['good']);
  });

  it('doctor reports each excluded name once, raw in the item and escaped when rendered', async () => {
    const config = makeConfig({
      sources: { mine: { type: 'local', path: repo } },
      servers: { alpha: { host: 'alpha.test', remote_agents: {}, skills: { include: ['good', '../up', 'x/y', '', 'tab\u001b'] } } }
    } as unknown as Partial<SyncSkillConfig>);
    const report = await diagnoseConfig(config, skillsDir, home);
    const excluded = report.warnings.filter((item) => item.code === 'SKILL_NAME_EXCLUDED');

    const byPath = (path: string) => excluded.filter((item) => item.path === path).map((item) => item.message.match(/"([^"]*)"/s)?.[1]);
    // mutation: return [] from excludedNameItems -> managed and source entries missing, red
    expect(byPath(skillsDir).sort()).toEqual([...onDisk].sort());
    expect(byPath('sources.mine').sort()).toEqual([...onDisk].sort());
    // mutation: keep invalid entries in checkIncludeVisible's include set -> no include items, they become INCLUDE_NOT_VISIBLE, red
    expect(byPath('servers.alpha.skills.include').sort()).toEqual(['', '../up', 'tab\u001b', 'x/y']);
    expect(report.warnings.filter((item) => item.code === 'INCLUDE_NOT_VISIBLE')).toEqual([]);
    expect(excluded.every((item) => item.severity === 'warning')).toBe(true);
    // Hidden managed directories belong to other tools and are not reported.
    expect(excluded.some((item) => item.message.includes('.staging'))).toBe(false);

    for (const item of excluded) {
      const shown = formatDiagnosticItem(item);
      expect(shown.message).not.toMatch(/[\u0000-\u001f\u202e]/u);
    }
    const esc = excluded.find((item) => item.message.includes('esc\u001bname'))!;
    expect(formatDiagnosticItem(esc).message).toContain('"esc\\u001bname"');
  });

  it('a config links key never resolves to a path outside the store', async () => {
    await mkdir(join(home, '.syncskill', 'escape'), { recursive: true });
    // mutation: drop the guard in resolveConfiguredSkillSourceDir -> resolves to <sync>/escape, red
    await expect(resolveConfiguredSkillSourceDir(home, '../escape')).rejects.toThrow('Invalid skill name: "../escape"');
    await expect(resolveConfiguredSkillSourceDir(home, 'good')).resolves.toBe(join(skillsDir, 'good'));
  });

  it('config links with an invalid key are SKILL_NAME_INVALID (removable), not looked up', () => {
    const items = checkSkillReferences({ 'esc\u001bname': ['claude'], good: ['claude'] }, new Set(['good']));
    // mutation: restore the `startsWith('.')`-only check -> the key is reported SKILL_NOT_FOUND instead, red
    expect(items).toEqual([expect.objectContaining({ code: 'SKILL_NAME_INVALID', path: 'links.esc\u001bname' })]);
  });
});

describe('remote listing boundary (#626)', () => {
  const server = { name: 'alpha', host: 'alpha.test', remote_agents: {} };
  const runtimeAnswering = (payload: unknown): TransportRuntime => ({
    exec: async () => ({ stdout: JSON.stringify(payload), stderr: '' })
  });

  it('scan-skills: invalid names are neither hashed nor unreadable, and are returned once', async () => {
    const scan = await scanRemoteSkills(server, runtimeAnswering({
      manifest_version: 1,
      remote_hashes: { good: 'h1', 'nl\nname': 'h2', '../up': 'h3', '': 'h4', 'esc\u001bname': 'h5' },
      unreadable: ['odd', 'a/b', 'esc\u001bname']
    }));
    // mutation: make validRemoteSkillNames keep every name -> remoteHashes gains four entries, red
    expect(scan.remoteHashes).toEqual({ good: 'h1' });
    expect(scan.unreadable).toEqual(['odd']);
    expect(scan.invalidNames).toEqual(['', '../up', 'a/b', 'esc\u001bname', 'nl\nname']);
  });

  it('scan-agents: invalid names stay out of the link lists', async () => {
    const scanned = await scanRemoteAgents(server, runtimeAnswering({
      discovered_agents: [{ name: 'claude', path: '/srv/skills', symlinked_skills: ['good', '..'], directory_skills: ['x\ny'] }],
      remote_only_skills: ['solo', 'esc\u001b']
    }), { deploy: false });
    expect(scanned).toEqual({
      discovered_agents: [{ name: 'claude', path: '/srv/skills', symlinked_skills: ['good'], directory_skills: [] }],
      remote_only_skills: ['solo'],
      invalid_skill_names: ['..', 'esc\u001b', 'x\ny']
    });
  });
});

describe('text output layer (#626)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escapes terminal controls once in text mode, keeps layout, and leaves JSON raw', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const text = createOutput({ json: false, noColor: true });
    text.info('line one\n\tline two \u001b[31mred\u001b[0m\r');
    text.warning('E_X', 'skill "esc\u001bname"', { hint: 'bidi\u202e' });
    // mutation: print without escapeTerminalText -> raw ESC/CR/RLO reach the console, red
    expect(log.mock.calls).toEqual([['line one\n\tline two \\u001b[31mred\\u001b[0m\\u000d']]);
    expect(error.mock.calls).toEqual([['⚠ skill "esc\\u001bname"'], ['  Hint: bidi\\u202e']]);

    log.mockClear();
    const json = createOutput({ json: true, noColor: true });
    json.info('esc\u001bname');
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ message: 'esc\u001bname' });
  });
});
