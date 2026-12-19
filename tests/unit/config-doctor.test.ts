import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as localSkills from '../../src/core/local-skills.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

import type { SyncSkillConfig } from '../../src/config/config.js';
import { setAgentContainmentBoundary } from '../../src/config/config.js';
import {
  type DiagnosticItem,
  type DiagnosticReport,
  type RepairOptions,
  DiagnosticCode,
  checkLinkTargets,
  checkAgentPaths,
  checkSkillReferences,
  checkAgentReferences,
  checkSourcePaths,
  checkRegistryHealth,
  diagnoseConfig,
  repairConfig,
  formatDiagnosticReport,
  formatDiagnosticSummary
} from '../../src/config/config-doctor.js';
import { makeConfig } from '../helpers/config.js';

describe('DiagnosticCode', () => {
  it('exports all expected diagnostic codes', () => {
    expect(DiagnosticCode.NO_VALID_AGENTS).toBe('NO_VALID_AGENTS');
    expect(DiagnosticCode.AGENT_PATH_INVALID).toBe('AGENT_PATH_INVALID');
    expect(DiagnosticCode.AGENT_PATH_DUPLICATE).toBe('AGENT_PATH_DUPLICATE');
    expect(DiagnosticCode.SKILL_NOT_FOUND).toBe('SKILL_NOT_FOUND');
    expect(DiagnosticCode.AGENT_NOT_CONFIGURED).toBe('AGENT_NOT_CONFIGURED');
    expect(DiagnosticCode.SOURCE_PATH_INVALID).toBe('SOURCE_PATH_INVALID');
    expect(DiagnosticCode.REGISTRY_CORRUPT).toBe('REGISTRY_CORRUPT');
    expect(DiagnosticCode.SKILL_NAME_INVALID).toBe('SKILL_NAME_INVALID');
    expect(DiagnosticCode.LINK_DANGLING).toBe('LINK_DANGLING');
    expect(DiagnosticCode.LINK_UNMANAGED).toBe('LINK_UNMANAGED');
  });
});

describe('checkLinkTargets (#510)', () => {
  const testDir = join(tmpdir(), `config-doctor-links-${Date.now()}`);
  const syncDir = join(testDir, '.syncskill');
  const agentDir = join(testDir, '.claude', 'skills');

  beforeEach(async () => {
    await mkdir(agentDir, { recursive: true });
    await mkdir(syncDir, { recursive: true });
    await writeFile(join(syncDir, 'config.json'), JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: agentDir },
      links: { dead: ['claude'], other: ['claude'] },
      servers: {},
      sources: {}
    }));
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it('reports a dangling link into the store as an error and an unmanaged one as a warning', async () => {
    const deadTarget = join(syncDir, 'skills', 'dead');
    await symlink(deadTarget, join(agentDir, 'dead'));
    const elsewhere = join(testDir, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await symlink(elsewhere, join(agentDir, 'other'));

    const items = await checkLinkTargets(testDir);

    // mutation: read only the config (drop checkLinkTargets from diagnoseConfig) -> both absent, red
    expect(items).toContainEqual(expect.objectContaining({ code: DiagnosticCode.LINK_DANGLING, severity: 'error', path: 'agents.claude/dead' }));
    expect(items).toContainEqual(expect.objectContaining({ code: DiagnosticCode.LINK_UNMANAGED, severity: 'warning', path: 'agents.claude/other' }));
    // #626: the person must see which file and which missing target; the target used to be dropped for dangling links.
    const dead = items.find((item) => item.path === 'agents.claude/dead')!;
    expect(dead.message).toContain(join(agentDir, 'dead'));
    expect(dead.message).toContain(deadTarget);
  });

  it('prints link commands whose shell words round-trip exactly, and a static hint when quoting cannot help', async () => {
    const ownedAgent = agentDir;
    const unmanagedAgent = join(testDir, 'other-agent');
    const foreignAgent = join(testDir, 'foreign-agent');
    const configuredAgents = { claude: ownedAgent, codex: unmanagedAgent, cursor: foreignAgent };
    const safeSkill = 'safe-1.2';
    const unsafeSkills = ['~', '~root', '-flag', '=node', 'with space', 'semi;colon', '$value', '`value`', "a'b", 'a"b',
      'wild*card', 'plus+sign', 'line\n', 'esc\u001b', 'bidi\u202e', 'tag\u{E0001}', 'é', 'nested/skill'];
    const skills = [safeSkill, ...unsafeSkills];
    const unmanagedTarget = join(testDir, 'present-target');
    const missingTarget = join(testDir, 'missing-target');
    await mkdir(unmanagedTarget, { recursive: true });
    await writeFile(join(unmanagedTarget, 'sentinel'), 'keep');
    await writeFile(join(syncDir, 'config.json'), JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: configuredAgents,
      links: Object.fromEntries(skills.map((skill) => [skill, Object.keys(configuredAgents)])), servers: {}, sources: {}
    }));
    for (const [agent, target] of [[ownedAgent, undefined], [unmanagedAgent, unmanagedTarget], [foreignAgent, missingTarget]] as const) {
      for (const skill of skills) {
        const linkPath = join(agent, skill);
        await mkdir(dirname(linkPath), { recursive: true });
        await symlink(target ?? join(syncDir, 'skills', skill), linkPath);
      }
    }

    const items = await checkLinkTargets(testDir);
    const byPath = (agent: string, skill: string) => items.find((item) => item.path === `agents.${agent}/${skill}`)!;
    expect(byPath('claude', safeSkill).suggestion).toBe(`Remove the dangling link: syncskill link clear ${safeSkill} (or rebuild it with syncskill link build)`);
    expect(byPath('codex', safeSkill).suggestion).toBe(`Re-link it with syncskill link build, or remove it with syncskill link clear ${safeSkill}`);
    expect(byPath('cursor', safeSkill).suggestion).toBe(`rm ${join(foreignAgent, safeSkill)}`);
    // A printed command is only useful if the shell hands the exact value back: run each word through printf in sh and
    // zsh (zsh expands a bare leading `=`); nothing in the suggestion itself is executed.
    const shells = ['/bin/sh', '/bin/zsh'].filter((shell) => existsSync(shell));
    const shellRoundTrip = (word: string) => shells.map((shell) => execFileSync(shell, ['-c', `printf '%s' ${word}`], { encoding: 'utf8' }));
    const controlBearing = /[\p{Cc}\p{Cf}]/u;
    for (const skill of unsafeSkills) {
      const linkPath = join(foreignAgent, skill);
      const dangling = byPath('claude', skill).suggestion!;
      const unmanaged = byPath('codex', skill).suggestion!;
      const foreign = byPath('cursor', skill).suggestion!;
      if (controlBearing.test(skill) || skill.startsWith('-')) {
        expect.soft(dangling, skill).toBe('Inspect the dangling symlink and remove only the link entry after verifying it.');
        expect.soft(unmanaged, skill).toBe('Inspect the unmanaged symlink and remove only the link entry if it is no longer needed.');
      } else {
        const fromDangling = dangling.match(/^Remove the dangling link: syncskill link clear (.+) \(or rebuild it with syncskill link build\)$/)?.[1];
        const fromUnmanaged = unmanaged.match(/^Re-link it with syncskill link build, or remove it with syncskill link clear (.+)$/)?.[1];
        expect.soft(fromDangling, skill).toBe(fromUnmanaged);
        expect.soft(shellRoundTrip(fromDangling!), skill).toEqual(shells.map(() => skill));
      }
      if (controlBearing.test(skill)) {
        expect.soft(foreign, skill).toBe('Inspect the unmanaged symlink and remove only the link entry if it is no longer needed.');
      } else {
        // The rm argument is the symlink entry, not its (missing) target.
        const word = foreign.match(/^rm (.+)$/)?.[1];
        expect.soft(shellRoundTrip(word!), skill).toEqual(shells.map(() => linkPath));
      }
    }
    expect(await readFile(join(unmanagedTarget, 'sentinel'), 'utf8')).toBe('keep');
  });

  // #626 / #533 residual: a test run's leftover link (target in a deleted temp sync dir) is not syncskill's. As an error it
  // stopped push, pull and link with exit 3 although syncskill never made it, and doctor --fix would have deleted it.
  it('reports a dangling link syncskill did not make as a warning with the exact rm, and the config can proceed', async () => {
    const leftover = join(testDir, 'ss-del.qeAOZm', 'skills', 'stray');
    await writeFile(join(syncDir, 'config.json'), JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: { claude: agentDir }, links: { stray: ['claude'] }, servers: {}, sources: {}
    }));
    await symlink(leftover, join(agentDir, 'stray'));

    const items = await checkLinkTargets(testDir);
    const report = await diagnoseConfig({ version: 1, conflict_resolution: 'manual', agents: { claude: agentDir }, links: { stray: ['claude'] }, servers: {}, sources: {} } as never, join(syncDir, 'skills'), testDir);

    expect(items).toEqual([expect.objectContaining({
      code: DiagnosticCode.LINK_DANGLING_UNMANAGED,
      severity: 'warning',
      path: 'agents.claude/stray',
      suggestion: `rm ${join(agentDir, 'stray')}`
    })]);
    expect(items[0]!.message).toContain(leftover);
    expect(items[0]!.message).toContain('syncskill did not create this link');
    expect(report.canProceed).toBe(true);
  });

  it('makes the config unhealthy and recommends the link command, not only the config entry', async () => {
    await symlink(join(syncDir, 'skills', 'dead'), join(agentDir, 'dead'));
    const report = await diagnoseConfig({ version: 1, conflict_resolution: 'manual', agents: { claude: agentDir }, links: { dead: ['claude'], other: ['claude'] }, servers: {}, sources: {} } as never, join(testDir, '.syncskill', 'skills'), testDir);
    const dangling = report.errors.find((item) => item.code === DiagnosticCode.LINK_DANGLING)!;
    expect(report.isHealthy).toBe(false);
    expect(report.canProceed).toBe(false);
    expect(dangling.suggestion).toContain('syncskill link clear dead');
  });
});

describe('checkAgentPaths', () => {
  const testDir = join(tmpdir(), `config-doctor-test-${Date.now()}`);

  beforeEach(async () => {
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it('returns empty array when all agent paths exist', async () => {
    const agentDir = join(testDir, 'claude-skills');
    await mkdir(agentDir, { recursive: true });

    const agents = { claude: agentDir };
    const items = await checkAgentPaths(agents, testDir);

    expect(items).toEqual([]);
  });

  it('expands ~ agent paths against the selected home root (#487)', async () => {
    const home = join(testDir, 'home');
    const names = ['claude', 'codex', 'gemini', 'cursor', 'kiro', 'hermes'];
    await Promise.all(names.map((name) => mkdir(join(home, name), { recursive: true })));

    const agents = Object.fromEntries(names.map((name) => [name, `~/${name}`]));
    const items = await checkAgentPaths(agents, home);

    expect(items).toEqual([]);
  });

  it('reports only the missing expanded ~ agent path (#487)', async () => {
    const home = join(testDir, 'home-partial');
    const names = ['claude', 'codex', 'gemini', 'cursor', 'kiro', 'hermes'];
    await Promise.all(names.map((name) => mkdir(join(home, name), { recursive: true })));
    await rm(join(home, 'hermes'), { recursive: true, force: true });

    const agents = Object.fromEntries(names.map((name) => [name, `~/${name}`]));
    const items = await checkAgentPaths(agents, home);

    // Without expansion every path is invalid -> NO_VALID_AGENTS; with it only hermes is missing.
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'AGENT_PATH_INVALID',
      severity: 'warning',
      path: 'agents.hermes'
    });
  });

  it('keeps the canonical duplicate check when ~ expands (#487)', async () => {
    const home = join(testDir, 'home-duplicate');
    await mkdir(join(home, 'real'), { recursive: true });
    await symlink(join(home, 'real'), join(home, 'link'));

    const items = await checkAgentPaths({ claude: '~/real', codex: '~/link' }, home);

    expect(items).toContainEqual(expect.objectContaining({
      code: 'AGENT_PATH_DUPLICATE',
      severity: 'warning',
      path: 'agents.codex'
    }));
  });

  it('returns warning for single invalid agent path', async () => {
    const validDir = join(testDir, 'claude-skills');
    await mkdir(validDir, { recursive: true });

    const agents = {
      claude: validDir,
      hermes: join(testDir, 'nonexistent')
    };
    const items = await checkAgentPaths(agents, testDir);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'AGENT_PATH_INVALID',
      severity: 'warning',
      path: 'agents.hermes'
    });
  });

  it('returns warning when multiple agents resolve to the same directory', async () => {
    const claudeDir = join(testDir, 'claude-skills');
    const codexRoot = join(testDir, 'codex');
    const codexDir = join(codexRoot, 'skills');
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexRoot, { recursive: true });
    await symlink(claudeDir, codexDir);

    const items = await checkAgentPaths({
      claude: claudeDir,
      codex: codexDir
    }, testDir);

    expect(items).toContainEqual(expect.objectContaining({
      code: 'AGENT_PATH_DUPLICATE',
      severity: 'warning',
      path: 'agents.codex'
    }));
    expect(items.some((item) => item.message.includes('same underlying directory'))).toBe(true);
  });

  it('returns error when all agent paths are invalid', async () => {
    const agents = {
      claude: join(testDir, 'missing1'),
      hermes: join(testDir, 'missing2')
    };
    const items = await checkAgentPaths(agents, testDir);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'NO_VALID_AGENTS',
      severity: 'error'
    });
  });
});

describe('checkSkillReferences', () => {
  it('returns empty array when all skills exist', () => {
    const links = { 'skill-a': ['claude'], 'skill-b': ['hermes'] };
    const existingSkills = new Set(['skill-a', 'skill-b']);
    const items = checkSkillReferences(links, existingSkills);

    expect(items).toEqual([]);
  });

  it('returns warning for missing skill', () => {
    const links = { 'skill-a': ['claude'], 'missing-skill': ['claude'] };
    const existingSkills = new Set(['skill-a']);
    const items = checkSkillReferences(links, existingSkills);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'SKILL_NOT_FOUND',
      severity: 'warning',
      path: 'links.missing-skill'
    });
  });

  it('skips skills with empty targets', () => {
    const links = { 'skill-a': [] };
    const existingSkills = new Set<string>();
    const items = checkSkillReferences(links, existingSkills);

    expect(items).toEqual([]);
  });

  it('flags hidden directory names that are not skills', () => {
    const links = { '.curator_backups': ['claude'], 'skill-a': ['claude'] };
    const existingSkills = new Set(['.curator_backups', 'skill-a']);
    const items = checkSkillReferences(links, existingSkills);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'SKILL_NAME_INVALID',
      severity: 'warning',
      path: 'links..curator_backups'
    });
  });

  it('flags hidden names even when no targets are configured', () => {
    const items = checkSkillReferences({ '.system': [] }, new Set(['.system']));

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ code: 'SKILL_NAME_INVALID' });
  });

  it('reports a hidden name only once when the skill is also missing', () => {
    const items = checkSkillReferences({ '.omc': ['claude'] }, new Set<string>());

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ code: 'SKILL_NAME_INVALID' });
  });
});

describe('checkAgentReferences', () => {
  it('returns empty array when all agents are configured', () => {
    const links = { 'skill-a': ['claude', 'hermes'] };
    const configuredAgents = new Set(['claude', 'hermes']);
    const items = checkAgentReferences(links, configuredAgents);

    expect(items).toEqual([]);
  });

  it('returns warning for unconfigured agent in links', () => {
    const links = { 'skill-a': ['claude', 'missing-agent'] };
    const configuredAgents = new Set(['claude']);
    const items = checkAgentReferences(links, configuredAgents);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'AGENT_NOT_CONFIGURED',
      severity: 'warning',
      path: 'links.skill-a'
    });
    expect(items[0].message).toContain('missing-agent');
  });

  it('ignores wildcard target', () => {
    const links = { 'skill-a': ['*'] };
    const configuredAgents = new Set(['claude']);
    const items = checkAgentReferences(links, configuredAgents);

    expect(items).toEqual([]);
  });

  // #462: install links the shared ~/.agents/skills target by default without registering it in config.agents.
  it('accepts the shared agents target even when it is not registered in config.agents', () => {
    const links = { 'skill-a': ['agents', 'claude'] };
    const configuredAgents = new Set(['claude']);
    const items = checkAgentReferences(links, configuredAgents);

    expect(items).toEqual([]);
  });
});

describe('checkSourcePaths', () => {
  const testDir = join(tmpdir(), `config-doctor-source-test-${Date.now()}`);

  beforeEach(async () => {
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it('returns empty array when local source path exists', async () => {
    const sourceDir = join(testDir, 'my-source');
    await mkdir(sourceDir, { recursive: true });

    const sources = {
      'my-source': { type: 'local', path: sourceDir }
    };
    const items = await checkSourcePaths(sources, testDir);

    expect(items).toEqual([]);
  });

  it('checks a canonical local source at url + relative path, not at cwd (#487)', async () => {
    const sourceRoot = join(testDir, 'canonical-source');
    const subdir = `nested-${Date.now()}`;
    await mkdir(join(sourceRoot, subdir), { recursive: true });

    const items = await checkSourcePaths({
      canonical: { type: 'local', url: sourceRoot, path: subdir }
    }, testDir);

    // The old check statted the relative subdir against cwd and reported it missing.
    expect(items).toEqual([]);
  });

  it('reports a canonical local source whose relative subdirectory is missing (#487)', async () => {
    const sourceRoot = join(testDir, 'canonical-source-missing');
    await mkdir(sourceRoot, { recursive: true });

    const items = await checkSourcePaths({
      canonical: { type: 'local', url: sourceRoot, path: 'missing-skills' }
    }, testDir);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'SOURCE_PATH_INVALID',
      severity: 'warning',
      path: 'sources.canonical'
    });
  });

  it('expands a ~ local source path against the selected home root (#487)', async () => {
    const home = join(testDir, 'home-source');
    await mkdir(join(home, 'src'), { recursive: true });

    expect(await checkSourcePaths({ legacy: { type: 'local', path: '~/src' } }, home)).toEqual([]);
    expect(await checkSourcePaths({ legacy: { type: 'local', path: '~/missing' } }, home)).toHaveLength(1);
  });

  it('does not stat an unsupported relative source path against cwd (#487)', async () => {
    const items = await checkSourcePaths({
      unsupported: { type: 'local', path: `relative-${Date.now()}-does-not-exist` }
    }, testDir);

    // Operational resolution cannot name a root for this shape; SOURCE_UNREADABLE reports it.
    expect(items).toEqual([]);
  });

  it('escapes invalid source paths in the human diagnostic while preserving the structured locator', async () => {
    const name = 'a\n\u001b\u007f\u0085"\\\u202e\u2028\u{E0001}';
    const config = makeConfig({ sources: { [name]: { type: 'local', path: join(testDir, name, 'missing') } } });
    const report = await diagnoseConfig(config, join(testDir, 'skills'), testDir);
    const item = report.warnings.find(({ code }) => code === DiagnosticCode.SOURCE_PATH_INVALID)!;
    const output = formatDiagnosticReport(report);
    expect(item.path).toBe(`sources.${name}`);
    expect(item.message).toBe(`Path does not exist: ${join(testDir, name, 'missing')}`);
    expect(item.suggestion).toBe(`Remove "${name}" from sources`);
    expect(output).toContain(String.raw`Warning: sources.a\u000a\u001b\u007f\u0085"\\u202e\u2028\udb40\udc01`);
    expect(output).toContain(String.raw`Path does not exist: ` + join(testDir, String.raw`a\u000a\u001b\u007f\u0085"\\u202e\u2028\udb40\udc01`, 'missing'));
    expect(output).not.toContain(name);
  });

  it('returns warning for invalid local source path', async () => {
    const sources = {
      'my-source': { type: 'local', path: join(testDir, 'nonexistent') }
    };
    const items = await checkSourcePaths(sources, testDir);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      code: 'SOURCE_PATH_INVALID',
      severity: 'warning',
      path: 'sources.my-source'
    });
  });

  it('skips non-local sources', async () => {
    const sources = {
      'git-source': { type: 'git', url: 'https://github.com/test/repo' }
    };
    const items = await checkSourcePaths(sources, testDir);

    expect(items).toEqual([]);
  });
});

describe('checkRegistryHealth', () => {
  let testDir: string;
  let homeDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `registry-health-test-${Date.now()}`);
    homeDir = testDir;
    const syncDir = join(homeDir, '.syncskill');
    await mkdir(join(syncDir, 'skills'), { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  const baseConfig = makeConfig();

  it('returns empty array when registry file does not exist', async () => {
    const skillsDir = join(homeDir, '.syncskill', 'skills');

    const items = await checkRegistryHealth(homeDir, baseConfig, skillsDir);

    expect(items).toEqual([]);
  });

  it('returns REGISTRY_CORRUPT when JSON is invalid', async () => {
    const skillsDir = join(homeDir, '.syncskill', 'skills');
    const registryPath = join(homeDir, '.syncskill', 'skills-registry.json');

    await writeFile(registryPath, 'not valid json {{{');

    const items = await checkRegistryHealth(homeDir, baseConfig, skillsDir);

    expect(items).toHaveLength(1);
    expect(items[0].code).toBe(DiagnosticCode.REGISTRY_CORRUPT);
  });

  it('returns REGISTRY_CORRUPT when registry still contains ignored entries', async () => {
    const skillsDir = join(homeDir, '.syncskill', 'skills');
    const registryPath = join(homeDir, '.syncskill', 'skills-registry.json');

    const registry = {
      version: 2,
      ignored: {
        'old-skill': { reason: 'user-choice' }
      },
      http_baselines: {}
    };
    await writeFile(registryPath, JSON.stringify(registry));

    const items = await checkRegistryHealth(homeDir, baseConfig, skillsDir);

    expect(items).toHaveLength(1);
    expect(items[0].code).toBe(DiagnosticCode.REGISTRY_CORRUPT);
  });

  it('returns REGISTRY_CORRUPT when HTTP baselines are out of sync', async () => {
    const skillsDir = join(homeDir, '.syncskill', 'skills');
    const registryPath = join(homeDir, '.syncskill', 'skills-registry.json');
    const sourcePath = join(homeDir, 'http-source');
    const skillPath = join(sourcePath, 'my-http-skill');

    await mkdir(skillPath, { recursive: true });
    await writeFile(join(skillPath, 'SKILL.md'), '# My HTTP Skill');

    const config: SyncSkillConfig = {
      ...baseConfig,
      sources: {
        remote: {
          type: 'http',
          url: 'https://example.com/archive.tar.gz',
          path: sourcePath
        }
      }
    };

    await writeFile(registryPath, JSON.stringify({ version: 2, http_baselines: {} }));

    const items = await checkRegistryHealth(homeDir, config, skillsDir);

    expect(items).toHaveLength(1);
    expect(items[0].code).toBe(DiagnosticCode.REGISTRY_CORRUPT);
    expect(items[0].message).toContain('http baselines are out of sync');
  });

  it('returns empty array when registry is healthy', async () => {
    const skillsDir = join(homeDir, '.syncskill', 'skills');
    const registryPath = join(homeDir, '.syncskill', 'skills-registry.json');

    await writeFile(registryPath, JSON.stringify({ version: 2, http_baselines: {} }));

    const items = await checkRegistryHealth(homeDir, baseConfig, skillsDir);

    expect(items).toHaveLength(0);
  });
});

describe('diagnoseConfig', () => {
  const testDir = join(tmpdir(), `config-doctor-diag-test-${Date.now()}`);

  beforeEach(async () => {
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it('returns healthy report for valid config', async () => {
    const agentDir = join(testDir, 'claude-skills');
    const skillsDir = join(testDir, 'skills');
    const skillDir = join(skillsDir, 'my-skill');
    await mkdir(agentDir, { recursive: true });
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill');

    const config = makeConfig({
      agents: { claude: agentDir },
      links: { 'my-skill': ['claude'] }
    });

    const report = await diagnoseConfig(config, skillsDir, testDir);

    expect(report.isHealthy).toBe(true);
    expect(report.canProceed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('six ~ agent paths that all exist are healthy (#487)', async () => {
    const home = join(testDir, 'diagnose-home');
    const names = ['claude', 'codex', 'gemini', 'cursor', 'kiro', 'hermes'];
    await Promise.all(names.map((name) => mkdir(join(home, name), { recursive: true })));
    const skillsDir = join(home, 'skills');
    await mkdir(skillsDir, { recursive: true });

    const config = makeConfig({
      agents: Object.fromEntries(names.map((name) => [name, `~/${name}`]))
    });

    const report = await diagnoseConfig(config, skillsDir, home);

    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('finds linked skills from tilde sources inside the selected home (#487)', async () => {
    const home = join(testDir, 'source-home');
    const skillsDir = join(home, 'managed');
    const legacy = join(home, 'legacy-skills', 'legacy');
    const canonical = join(home, 'canonical-root', 'skills', 'canonical');
    await Promise.all([skillsDir, legacy, canonical].map((dir) => mkdir(dir, { recursive: true })));
    await Promise.all([legacy, canonical].map((dir) => writeFile(join(dir, 'SKILL.md'), '# Skill\n')));

    const config: SyncSkillConfig = {
      version: 1, conflict_resolution: 'manual', agents: { claude: '~/managed' },
      links: { legacy: ['claude'], canonical: ['claude'] }, servers: {}, profiles: {}, private_agents: [],
      sources: {
        legacy: { type: 'local', path: '~/legacy-skills' },
        canonical: { type: 'local', url: '~/canonical-root', path: 'skills' }
      }
    };
    const report = await diagnoseConfig(config, skillsDir, home);
    expect(report.unreadableSources).toBeUndefined();
    expect(report.warnings).toEqual([]);
  });

  it('treats top-level managed directories as existing local skills', async () => {
    const agentDir = join(testDir, 'claude-skills');
    const skillsDir = join(testDir, 'skills');
    const bundleDir = join(skillsDir, 'apple');
    await mkdir(agentDir, { recursive: true });
    await mkdir(bundleDir, { recursive: true });

    const config = makeConfig({
      agents: { claude: agentDir },
      links: { apple: ['claude'] }
    });

    const report = await diagnoseConfig(config, skillsDir, testDir);

    expect(report.isHealthy).toBe(true);
    expect(report.canProceed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('treats recursive source-derived active skills as existing', async () => {
    const agentDir = join(testDir, 'claude-skills');
    const skillsDir = join(testDir, 'skills');
    const sourceRoot = join(testDir, 'source-root');
    await mkdir(agentDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await mkdir(join(sourceRoot, 'skills', 'llmfusion'), { recursive: true });
    await writeFile(join(sourceRoot, 'skills', 'llmfusion', 'SKILL.md'), '# llmfusion');

    const config = makeConfig({
      agents: { claude: agentDir },
      links: { llmfusion: ['claude'] },
      sources: {
        llmfusion: {
          type: 'local',
          url: sourceRoot,
          path: '.'
        }
      }
    });

    const report = await diagnoseConfig(config, skillsDir, testDir);

    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.isHealthy).toBe(true);
  });

  it('returns canProceed false when no valid agents', async () => {
    const skillsDir = join(testDir, 'skills');
    await mkdir(skillsDir, { recursive: true });

    const config = makeConfig({
      agents: { claude: join(testDir, 'missing') }
    });

    const report = await diagnoseConfig(config, skillsDir, testDir);

    expect(report.isHealthy).toBe(false);
    expect(report.canProceed).toBe(false);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].code).toBe('NO_VALID_AGENTS');
  });

  // Tester #486: a source doctor cannot read must not authorise deleting the links that pointed into it.
  // `{type:'local', path:'nope'}` has no url, so the normalizer cannot name a root -- the skill may live there.
  const unreadableConfig: SyncSkillConfig = {
    version: 1,
    conflict_resolution: 'manual',
    agents: { claude: join(testDir, 'claude-skills') },
    links: { 'src-skill': ['claude'] },
    profiles: {},
    private_agents: [],
    servers: {},
    sources: { bad: { type: 'local', path: 'nope' } }
  };

  it('names a source it could not read and does not delete its skill link', async () => {
    const skillsDir = join(testDir, 'skills');
    await mkdir(join(testDir, 'claude-skills'), { recursive: true });
    await mkdir(skillsDir, { recursive: true });

    const fileRoot = join(testDir, 'not-a-directory');
    await writeFile(fileRoot, 'not a source directory');
    const config = {
      ...unreadableConfig,
      sources: {
        ...unreadableConfig.sources,
        missing: { type: 'local', path: join(testDir, 'missing') },
        unreadable: { type: 'local', path: fileRoot }
      }
    };
    const report = await diagnoseConfig(config, skillsDir, testDir);

    expect(report.unreadableSources).toEqual(['bad', 'missing', 'unreadable']);
    expect(report.warnings.filter((warning) => warning.code === DiagnosticCode.SOURCE_UNREADABLE)
      .map((warning) => warning.path)).toEqual(['sources.bad', 'sources.missing', 'sources.unreadable']);

    const repaired = repairConfig(config, report, {
      removeInvalidSkillLinks: true,
      removeInvalidAgentLinks: true,
      removeInvalidAgents: true,
      removeInvalidSources: false
    });
    expect(repaired.links['src-skill']).toEqual(['claude']);
  });

  it('preserves raw unreadable source fields and escapes only their human display', async () => {
    const name = 'broken\nsource\u001b\u202e';
    const fileRoot = join(testDir, 'unreadable-source-file');
    await writeFile(fileRoot, 'not a directory');
    const report = await diagnoseConfig(
      makeConfig({ sources: { [name]: { type: 'local', path: fileRoot } } }),
      join(testDir, 'skills'),
      testDir
    );
    const item = report.warnings.find(({ code }) => code === DiagnosticCode.SOURCE_UNREADABLE)!;

    expect(item).toMatchObject({
      path: `sources.${name}`,
      message: `Source "${name}" could not be read; skills it provides cannot be verified`,
      suggestion: `Fix or remove "${name}" from sources (no link is removed while a source is unreadable)`
    });
    const output = formatDiagnosticReport(report);
    expect(output).toContain(String.raw`Source "broken\u000asource\u001b\u202e" could not be read`);
    expect(output).not.toContain(name);
  });

  it('explains an absolute Git path even before a checkout exists (#626)', async () => {
    const name = 'team\ncache\u202e\u{E0001}';
    const path = join(testDir, 'old\rcheckout\u001b[1m\u0085\u2028skills\u202e\u{E0001}');
    const config = makeConfig({
      sources: {
        [name]: { type: 'git', url: 'https://example.invalid/team.git', path },
        missing: { type: 'git', url: 'https://example.invalid/missing.git', path: '.' }
      },
      servers: { alpha: { host: 'alpha.test', skills: { include: ['not-visible'] } } }
    });

    const report = await diagnoseConfig(config, join(testDir, 'skills'), testDir);

    expect(report.canProceed).toBe(true);
    expect(report.unreadableSources).toEqual([name, 'missing']);
    // #626: stored fields are raw (JSON encodes them once); only the human text escapes, exactly once.
    const checkoutRoot = join(testDir, '.syncskill', '.sources', name, 'checkout');
    expect(JSON.parse(JSON.stringify(report.warnings))).toEqual([
      expect.objectContaining({ code: DiagnosticCode.INCLUDE_NOT_VISIBLE, message: expect.stringContaining(name) }),
      {
        code: 'SOURCE_GIT_PATH_ABSOLUTE', severity: 'warning', path: `sources.${name}.path`,
        message: `Git source path "${path}" is absolute. The expected checkout root is "${checkoutRoot}".`,
        suggestion: 'Use "." for the whole checkout, or specify a subdirectory relative to the checkout.'
      },
      // #629: no checkout exists yet, so doctor names the missing cache and its one step.
      expect.objectContaining({ code: DiagnosticCode.SOURCE_GIT_CHECKOUT_MISSING, path: 'sources.missing', suggestion: expect.stringContaining('syncskill update missing') })
    ]);
    const output = formatDiagnosticReport(report);
    expect(output).toContain(String.raw`Warning: sources.team\u000acache\u202e\udb40\udc01.path`);
    expect(output).toContain(join(testDir, '.syncskill', '.sources', String.raw`team\u000acache\u202e\udb40\udc01`, 'checkout'));
    expect(output).toContain(String.raw`old\u000dcheckout\u001b[1m\u0085\u2028skills\u202e\udb40\udc01`);
    expect(output).toContain('relative to the checkout');
    expect(output).not.toMatch(/[\r\u001b\u0085\u2028\u202e\u{E0001}]|team\ncache/u);
  });

  it('keeps links when a nested skill marker cannot be inspected (#486)', async () => {
    const root = join(testDir, 'source');
    const hidden = join(root, 'nested', 'src-skill');
    const readable = join(root, 'readable');
    await mkdir(hidden, { recursive: true });
    await mkdir(readable, { recursive: true });
    await mkdir(unreadableConfig.agents.claude, { recursive: true });
    // A symlink loop yields ELOOP even when the test runs as root.
    await symlink('SKILL.md', join(hidden, 'SKILL.md'));
    await writeFile(join(readable, 'SKILL.md'), '# readable');
    const config = {
      ...unreadableConfig,
      sources: { shared: { type: 'local', path: root } }
    };

    const report = await diagnoseConfig(config, join(testDir, 'skills'), testDir);
    const repaired = repairConfig(config, report, {
      removeInvalidSkillLinks: true,
      removeInvalidAgentLinks: true,
      removeInvalidAgents: true,
      removeInvalidSources: false
    });

    expect(repaired.links['src-skill']).toEqual(['claude']);
    expect(report.unreadableSources).toEqual(['shared']);
    const { discoverActiveSourceSkillNames } = await import('../../src/source.js');
    await expect(discoverActiveSourceSkillNames(testDir, config.sources)).resolves.toEqual(new Set(['readable']));
  });

  it('still deletes a link for a missing skill when every source was readable', async () => {
    const skillsDir = join(testDir, 'skills');
    await mkdir(join(testDir, 'claude-skills'), { recursive: true });
    await mkdir(skillsDir, { recursive: true });

    const report = await diagnoseConfig(
      { ...unreadableConfig, sources: {} },
      skillsDir,
      testDir
    );

    expect(report.unreadableSources ?? []).toEqual([]);

    const repaired = repairConfig({ ...unreadableConfig, sources: {} }, report, {
      removeInvalidSkillLinks: true,
      removeInvalidAgentLinks: true,
      removeInvalidAgents: true,
      removeInvalidSources: false
    });
    expect(repaired.links['src-skill']).toBeUndefined();
  });

  it('collects warnings from all checks', async () => {
    const agentDir = join(testDir, 'claude-skills');
    const skillsDir = join(testDir, 'skills');
    await mkdir(agentDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });

    const config = makeConfig({
      agents: { claude: agentDir },
      links: { 'missing-skill': ['claude', 'missing-agent'] }
    });

    const report = await diagnoseConfig(config, skillsDir, testDir);

    expect(report.isHealthy).toBe(false);
    expect(report.canProceed).toBe(true);
    expect(report.warnings.length).toBeGreaterThanOrEqual(2);
  });
});

describe('repairConfig', () => {
  it('removes invalid skill from links', () => {
    const config = makeConfig({
      agents: { claude: '/valid' },
      links: { 'valid-skill': ['claude'], 'invalid-skill': ['claude'] }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.SKILL_NOT_FOUND,
          severity: 'warning',
          message: 'Skill not found',
          path: 'links.invalid-skill'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: true,
      removeInvalidAgentLinks: false,
      removeInvalidAgents: false,
      removeInvalidSources: false
    };

    const repaired = repairConfig(config, report, options);

    expect(repaired.links).toEqual({ 'valid-skill': ['claude'] });
  });

  it('removes hidden-name link entries', () => {
    const config = makeConfig({
      agents: { claude: '/valid' },
      links: { 'valid-skill': ['claude'], '.curator_backups': ['claude'] }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.SKILL_NAME_INVALID,
          severity: 'warning',
          message: 'Not a skill directory',
          path: 'links..curator_backups'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: true,
      removeInvalidAgentLinks: false,
      removeInvalidAgents: false,
      removeInvalidSources: false
    };

    const repaired = repairConfig(config, report, options);

    expect(repaired.links).toEqual({ 'valid-skill': ['claude'] });
  });

  it('removes invalid agent from link targets', () => {
    const config = makeConfig({
      agents: { claude: '/valid' },
      links: { 'my-skill': ['claude', 'invalid-agent'] }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.AGENT_NOT_CONFIGURED,
          severity: 'warning',
          message: 'Agent "invalid-agent" not configured',
          path: 'links.my-skill'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: false,
      removeInvalidAgentLinks: true,
      removeInvalidAgents: false,
      removeInvalidSources: false
    };

    const repaired = repairConfig(config, report, options);

    expect(repaired.links['my-skill']).toEqual(['claude']);
  });

  it('removes invalid agent from agents', () => {
    const config = makeConfig({
      agents: { claude: '/valid', hermes: '/invalid' }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.AGENT_PATH_INVALID,
          severity: 'warning',
          message: 'Path invalid',
          path: 'agents.hermes'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: false,
      removeInvalidAgentLinks: false,
      removeInvalidAgents: true,
      removeInvalidSources: false
    };

    const repaired = repairConfig(config, report, options);

    expect(repaired.agents).toEqual({ claude: '/valid' });
  });

  it('does not remove duplicate-path agent warnings during invalid-agent repair', () => {
    const config = makeConfig({
      agents: { claude: '/valid', codex: '/same-as-claude' },
      links: { demo: ['codex'] }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.AGENT_PATH_DUPLICATE,
          severity: 'warning',
          message: 'Duplicate underlying directory',
          path: 'agents.codex'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: false,
      removeInvalidAgentLinks: false,
      removeInvalidAgents: true,
      removeInvalidSources: false
    };

    const repaired = repairConfig(config, report, options);

    expect(repaired.agents).toEqual({ claude: '/valid', codex: '/same-as-claude' });
    expect(repaired.links).toEqual({ demo: ['codex'] });
  });

  it('removes invalid source from sources', () => {
    const config = makeConfig({
      agents: { claude: '/valid' },
      sources: {
        'valid-source': { type: 'local', path: '/valid' },
        'invalid-source': { type: 'local', path: '/invalid' }
      }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.SOURCE_PATH_INVALID,
          severity: 'warning',
          message: 'Path does not exist',
          path: 'sources.invalid-source'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: false,
      removeInvalidAgentLinks: false,
      removeInvalidAgents: false,
      removeInvalidSources: true
    };

    const repaired = repairConfig(config, report, options);

    expect(repaired.sources).toEqual({ 'valid-source': { type: 'local', path: '/valid' } });
  });

  it('does not mutate original config', () => {
    const config = makeConfig({
      agents: { claude: '/valid', hermes: '/invalid' }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.AGENT_PATH_INVALID,
          severity: 'warning',
          message: 'Path invalid',
          path: 'agents.hermes'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: false,
      removeInvalidAgentLinks: false,
      removeInvalidAgents: true,
      removeInvalidSources: false
    };

    repairConfig(config, report, options);

    // Original config should be unchanged
    expect(config.agents).toEqual({ claude: '/valid', hermes: '/invalid' });
  });

  it('does nothing when options are all false', () => {
    const config = makeConfig({
      agents: { claude: '/valid', hermes: '/invalid' },
      links: { 'invalid-skill': ['claude'] }
    });

    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        {
          code: DiagnosticCode.AGENT_PATH_INVALID,
          severity: 'warning',
          message: 'Path invalid',
          path: 'agents.hermes'
        },
        {
          code: DiagnosticCode.SKILL_NOT_FOUND,
          severity: 'warning',
          message: 'Skill not found',
          path: 'links.invalid-skill'
        }
      ],
      isHealthy: false,
      canProceed: true
    };

    const options: RepairOptions = {
      removeInvalidSkillLinks: false,
      removeInvalidAgentLinks: false,
      removeInvalidAgents: false,
      removeInvalidSources: false
    };

    const repaired = repairConfig(config, report, options);

    expect(repaired.agents).toEqual({ claude: '/valid', hermes: '/invalid' });
    expect(repaired.links).toEqual({ 'invalid-skill': ['claude'] });
  });
});

describe('formatDiagnosticReport', () => {
  it('formats healthy report', () => {
    const report: DiagnosticReport = {
      errors: [],
      warnings: [],
      isHealthy: true,
      canProceed: true
    };

    const output = formatDiagnosticReport(report);

    expect(output).toContain('No issues found');
  });

  it('formats report with errors and warnings', () => {
    const report: DiagnosticReport = {
      errors: [
        {
          code: DiagnosticCode.NO_VALID_AGENTS,
          severity: 'error',
          message: 'All agent paths are invalid',
          path: 'agents'
        }
      ],
      warnings: [
        {
          code: DiagnosticCode.SKILL_NOT_FOUND,
          severity: 'warning',
          message: 'Skill "test" not found',
          path: 'links.test'
        }
      ],
      isHealthy: false,
      canProceed: false
    };

    const output = formatDiagnosticReport(report);

    expect(output).toContain('Error');
    expect(output).toContain('Warning');
    expect(output).toContain('1 error');
    expect(output).toContain('1 warning');
  });

  it('renders every dynamic diagnostic on one line without mutating stored values', () => {
    const dynamic = 'value\n\u001b\u007f\u0085\u202e\u2028\u{E0001}';
    const escaped = String.raw`value\u000a\u001b\u007f\u0085\u202e\u2028\udb40\udc01`;
    const report: DiagnosticReport = {
      errors: [{
        code: DiagnosticCode.MANAGED_SKILLS_UNREADABLE,
        severity: 'error',
        message: `${dynamic} store unavailable`,
        path: `skills/${dynamic}`,
        suggestion: `Restore ${dynamic}`
      }, {
        code: DiagnosticCode.LINK_DANGLING,
        severity: 'error',
        message: `Missing link for ${dynamic}`,
        path: `agents.${dynamic}/skill`,
        suggestion: `syncskill link clear ${dynamic}`
      }],
      warnings: [
        ...[DiagnosticCode.AGENT_PATH_INVALID, DiagnosticCode.AGENT_PATH_ESCAPE, DiagnosticCode.AGENT_PATH_DUPLICATE,
          DiagnosticCode.SKILL_NOT_FOUND, DiagnosticCode.AGENT_NOT_CONFIGURED, DiagnosticCode.SKILL_NAME_INVALID,
          DiagnosticCode.LINK_UNMANAGED].map((code) => ({
          code,
          severity: 'warning' as const,
          message: `Configured value ${dynamic}`,
          path: `config.${dynamic}`,
          suggestion: `Check ${dynamic}`
        })),
        {
          code: DiagnosticCode.LINK_DANGLING_UNMANAGED,
          severity: 'warning',
          message: `Dangling path ${dynamic}`,
          path: `links.${dynamic}`,
          suggestion: `rm '/tmp/${dynamic}'`
        },
        {
          code: DiagnosticCode.INCLUDE_NOT_VISIBLE,
          severity: 'warning',
          message: `Include names missing: "${dynamic}"`,
          path: `servers.${dynamic}.skills.include`,
          suggestion: 'Restore the skill locally'
        },
        {
          code: DiagnosticCode.SOURCE_PATH_INVALID,
          severity: 'warning',
          message: `Path does not exist: /tmp/${dynamic}`,
          path: `sources.${dynamic}`,
          suggestion: `Remove "${dynamic}" from sources`
        },
        {
          code: DiagnosticCode.SOURCE_UNREADABLE,
          severity: 'warning',
          message: `Source "${dynamic}" could not be read`,
          path: `sources.${dynamic}`,
          suggestion: `Fix "${dynamic}"`
        },
        {
          code: DiagnosticCode.SOURCE_GIT_PATH_ABSOLUTE,
          severity: 'warning',
          message: `Git path "${dynamic}" is absolute`,
          path: `sources.${dynamic}.path`,
          suggestion: 'Use a relative path'
        }
      ],
      isHealthy: false,
      canProceed: false
    };
    const before = structuredClone(report);

    const output = formatDiagnosticReport(report);

    const lines = output.split('\n');
    expect(lines.every((line) => !/[\r\u001b\u007f-\u009f\u2028\u2029\u202e\u{E0001}]/u.test(line))).toBe(true);
    expect(output).toContain(`skills/${escaped}`);
    expect(output).toContain(`Include names missing: "${escaped}"`);
    expect(output).toContain(`Git path "${escaped}" is absolute`);
    expect(output).toContain(`Warning: sources.${escaped}.path`);
    expect(output).toContain(`Fix: rm '/tmp/${escaped}'`);
    // Escaped exactly once: no escape sequence is itself escaped again.
    expect(output).not.toContain(String.raw`\\u`);
    expect(report).toEqual(before);
  });

  // #626: the suggestion was built for every item and printed by none, so doctor named problems but never the fix.
  it('prints each item\'s suggestion under it', () => {
    const output = formatDiagnosticReport({
      errors: [{ code: DiagnosticCode.LINK_DANGLING, severity: 'error', message: 'm1', path: 'agents.claude/a', suggestion: 'syncskill link clear a' }],
      warnings: [{ code: DiagnosticCode.LINK_DANGLING_UNMANAGED, severity: 'warning', message: 'm2', path: 'agents.claude/b', suggestion: "rm '/x y/b'" }],
      isHealthy: false,
      canProceed: false
    });

    expect(output).toContain('  m1\n  Fix: syncskill link clear a');
    expect(output).toContain("  m2\n  Fix: rm '/x y/b'");
  });
});

describe('formatDiagnosticSummary', () => {
  it('formats one-line summary', () => {
    const report: DiagnosticReport = {
      errors: [],
      warnings: [
        { code: DiagnosticCode.SKILL_NOT_FOUND, severity: 'warning', message: '', path: '' },
        { code: DiagnosticCode.AGENT_PATH_INVALID, severity: 'warning', message: '', path: '' }
      ],
      isHealthy: false,
      canProceed: true
    };

    const output = formatDiagnosticSummary(report);

    expect(output).toContain('2 issues');
    expect(output).toContain('syncskill doctor');
  });
});

describe('agent path containment diagnostics (#586)', () => {
  const testDir = join(tmpdir(), `config-doctor-containment-${Date.now()}`);

  beforeEach(async () => {
    await mkdir(join(testDir, '.syncskill', 'skills'), { recursive: true });
    await mkdir(join(testDir, 'outside', 'agentdir'), { recursive: true });
  });

  afterEach(async () => {
    setAgentContainmentBoundary(undefined);
    await rm(testDir, { recursive: true, force: true });
  });

  it('warns with the agent name and resolved path when a path escapes an active sync dir override', async () => {
    setAgentContainmentBoundary(join(testDir, '.syncskill'));
    const config: SyncSkillConfig = {
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: join(testDir, 'outside', 'agentdir') },
      links: {},
      servers: {},
      sources: {},
      profiles: {},
      private_agents: []
    };

    const report = await diagnoseConfig(config, join(testDir, '.syncskill', 'skills'), join(testDir, '.syncskill', '.agent-home'));

    // mutation: drop the containment check from diagnoseConfig -> no warning, isHealthy true, red
    expect(report.isHealthy).toBe(false);
    expect(report.canProceed).toBe(true);
    expect(report.warnings).toContainEqual(expect.objectContaining({
      code: DiagnosticCode.AGENT_PATH_ESCAPE,
      severity: 'warning',
      path: 'agents.claude',
      message: expect.stringContaining(join(testDir, 'outside', 'agentdir'))
    }));
  });

  it('keeps a contained agent path healthy while the boundary is active (#488 non-regression)', async () => {
    setAgentContainmentBoundary(join(testDir, '.syncskill'));
    await mkdir(join(testDir, '.syncskill', '.agent-home', '.claude', 'skills'), { recursive: true });
    const config: SyncSkillConfig = {
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: '~/.claude/skills' },
      links: {},
      servers: {},
      sources: {},
      profiles: {},
      private_agents: []
    };

    const report = await diagnoseConfig(config, join(testDir, '.syncskill', 'skills'), join(testDir, '.syncskill', '.agent-home'));

    expect(report.isHealthy).toBe(true);
    expect(report.warnings).toEqual([]);
  });

  it('leaves ordinary absolute paths alone when no boundary is active', async () => {
    const config: SyncSkillConfig = {
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: join(testDir, 'outside', 'agentdir') },
      links: {},
      servers: {},
      sources: {},
      profiles: {},
      private_agents: []
    };

    const report = await diagnoseConfig(config, join(testDir, '.syncskill', 'skills'), join(testDir, '.syncskill', '.agent-home'));

    expect(report.warnings).toEqual([]);
    expect(report.isHealthy).toBe(true);
  });
});

describe('INCLUDE_NOT_VISIBLE (spec 2026-12-02 §5.5)', () => {
  const testDir = join(tmpdir(), `config-doctor-include-${Date.now()}`);
  const syncDir = join(testDir, '.syncskill');
  const repo = join(testDir, 'repo');

  beforeEach(async () => {
    await mkdir(join(syncDir, 'skills', 'managed'), { recursive: true });
    await writeFile(join(syncDir, 'skills', 'managed', 'SKILL.md'), '# managed\n');
    await mkdir(join(repo, 'sourced'), { recursive: true });
    await writeFile(join(repo, 'sourced', 'SKILL.md'), '# sourced\n');
    await writeFile(join(syncDir, 'config.json'), JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: {},
      links: {},
      servers: { alpha: { host: 'alpha.test', remote_agents: {}, skills: { include: ['managed', 'sourced', 'nowhere'] } } },
      sources: { mine: { type: 'local', path: repo } }
    }));
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it('warns once per server for include names the engine cannot see (INCLUDE_NOT_VISIBLE)', async () => {
    const config = {
      version: 1,
      conflict_resolution: 'manual',
      agents: {},
      links: {},
      servers: { alpha: { host: 'alpha.test', remote_agents: {}, skills: { include: ['managed', 'sourced', 'nowhere'] } } },
      sources: { mine: { type: 'local', path: repo } }
    } as unknown as SyncSkillConfig;

    const report = await diagnoseConfig(config, join(syncDir, 'skills'), testDir);

    const items = [...report.errors, ...report.warnings].filter((item) => item.code === 'INCLUDE_NOT_VISIBLE');
    expect({
      count: items.length,
      severity: items[0]?.severity,
      names: items[0]?.message.match(/nowhere|sourced|managed/g),
      canProceed: report.canProceed
    }).toEqual({ count: 1, severity: 'warning', names: ['nowhere'], canProceed: true });
  });
});

describe('INCLUDE_NOT_VISIBLE follows Git checkout readability (#626/#629)', () => {
  const testDir = join(tmpdir(), `config-doctor-git-include-${Date.now()}`);
  const home = join(testDir, 'home');
  const syncDir = join(home, '.syncskill');
  const checkout = join(syncDir, '.sources', 'gitrepo', 'checkout');

  async function snapshotTree(root: string): Promise<Record<string, string>> {
    const entries: Record<string, string> = {};
    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const fullPath = join(dir, entry.name);
        const key = relative(root, fullPath);
        if (entry.isDirectory()) {
          entries[key] = 'dir';
          await walk(fullPath);
        } else {
          entries[key] = await readFile(fullPath, 'utf8');
        }
      }
    }
    await walk(root);
    return entries;
  }

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it('counts managed and checkout-only content, and does not write fixture bytes', async () => {
    await mkdir(join(syncDir, 'skills', 'managed'), { recursive: true });
    await writeFile(join(syncDir, 'skills', 'managed', 'SKILL.md'), '# managed\n');
    await mkdir(join(syncDir, 'skills', 'no-content'), { recursive: true });
    await mkdir(join(checkout, '.git'), { recursive: true });
    await writeFile(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await mkdir(join(checkout, 'checkout-only'), { recursive: true });
    await writeFile(join(checkout, 'checkout-only', 'SKILL.md'), '# checkout only\n');
    const config = {
      version: 1,
      conflict_resolution: 'manual',
      agents: {},
      links: {},
      servers: { alpha: { host: 'alpha.test', remote_agents: {}, skills: { include: ['managed', 'checkout-only', 'no-content', 'absent'] } } },
      sources: { gitrepo: { type: 'git', url: 'https://example.invalid/git-repo.git', path: '.', branch: 'main' } }
    } as unknown as SyncSkillConfig;
    await writeFile(join(syncDir, 'config.json'), JSON.stringify(config));
    const before = await snapshotTree(home);

    const report = await diagnoseConfig(config, join(syncDir, 'skills'), home);

    const items = [...report.errors, ...report.warnings].filter((item) => item.code === DiagnosticCode.INCLUDE_NOT_VISIBLE);
    const names = items[0]?.message.match(/"(?:absent|no-content|managed|checkout-only)"/g)?.map((name) => JSON.parse(name));
    expect({
      count: items.length,
      names,
      bytes: await snapshotTree(home)
    }).toEqual({ count: 1, names: ['absent', 'no-content'], bytes: before });
  });

  it('names an unreadable Git source and still writes nothing', async () => {
    // #629: the checkout exists but its configured path does not; a missing checkout is SOURCE_GIT_CHECKOUT_MISSING.
    await mkdir(join(checkout, '.git'), { recursive: true });
    await writeFile(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const config = {
      version: 1,
      conflict_resolution: 'manual',
      agents: {},
      links: {},
      servers: { alpha: { host: 'alpha.test', remote_agents: {}, skills: { include: ['nowhere'] } } },
      sources: { gitrepo: { type: 'git', url: 'https://example.invalid/git-repo.git', path: 'missing', branch: 'main' } }
    } as unknown as SyncSkillConfig;
    await writeFile(join(syncDir, 'config.json'), JSON.stringify(config));
    const before = await snapshotTree(home);

    const report = await diagnoseConfig(config, join(syncDir, 'skills'), home);

    const include = [...report.errors, ...report.warnings].find((item) => item.code === DiagnosticCode.INCLUDE_NOT_VISIBLE);
    const unreadable = [...report.errors, ...report.warnings].find((item) => item.code === DiagnosticCode.SOURCE_UNREADABLE);
    expect({
      includeNamesSource: include?.message.includes('gitrepo') === true,
      unreadableNamesSource: unreadable?.message.includes('gitrepo') === true,
      bytes: await snapshotTree(home)
    }).toEqual({ includeNamesSource: true, unreadableNamesSource: true, bytes: before });
  });

  it('explains each reason while a bad owned Git marker leaves other names independently classifiable', async () => {
    const direct = join(testDir, 'direct');
    const entries = [
      [checkout, 'git-present'], [direct, 'ignored-local'], [direct, 'ignored-but-managed'],
      [join(syncDir, 'skills'), 'ignored-but-managed']
    ];
    for (const [root, skill] of entries) {
      await mkdir(join(root, skill), { recursive: true });
      await writeFile(join(root, skill, 'SKILL.md'), '# Skill');
    }
    await mkdir(join(checkout, 'owned-broken'));
    await symlink('unavailable.md', join(checkout, 'owned-broken', 'SKILL.md'));
    await writeFile(join(syncDir, '.sources', 'skills.json'), JSON.stringify({ owners: { 'owned-broken': 'gitrepo' } }));
    const config = makeConfig({
      servers: {
        alpha: { skills: { include: ['owned-broken', 'ignored-local', 'absent', 'absent', 'git-present', 'ignored-but-managed'] } },
        beta: { skills: { include: ['owned-broken'] } }
      },
      sources: {
        gitrepo: { type: 'git', path: '.', url: 'https://example.invalid/git-repo.git' },
        direct: { type: 'local', path: direct, ignore: ['ignored-local', 'ignored-but-managed'] }
      }
    });
    const report = await diagnoseConfig(config, join(syncDir, 'skills'), home);
    const include = report.warnings.filter((item) => item.code === DiagnosticCode.INCLUDE_NOT_VISIBLE);
    expect(include.map(({ code, severity, path }) => ({ code, severity, path }))).toEqual([
      { code: 'INCLUDE_NOT_VISIBLE', severity: 'warning', path: 'servers.alpha.skills.include' },
      { code: 'INCLUDE_NOT_VISIBLE', severity: 'warning', path: 'servers.beta.skills.include' }
    ]);
    expect(include[0]?.message).toMatch(/ignored \(1\): "ignored-local".*unverifiable \(1\): "owned-broken".*missing \(1\): "absent"/);
    expect(include[0]?.message).not.toMatch(/git-present|ignored-but-managed/);
    expect(include[0]?.suggestion).toMatch(/ignore.*rerun doctor.*restore/);
    expect(include.map(({ message }) => message.includes('gitrepo'))).toEqual([true, false]);
    expect(include.every(({ suggestion }) => !suggestion?.match(/remov|delet/i))).toBe(true);
    expect(report).toMatchObject({ canProceed: true, errors: [], unreadableSources: ['gitrepo'] });
  });

  it('counts every non-present skill even when its reason has no example within the first 20', async () => {
    const direct = join(testDir, 'direct');
    await mkdir(join(direct, 'z-ignored'), { recursive: true });
    await writeFile(join(direct, 'z-ignored', 'SKILL.md'), '# Ignored');
    const absent = Array.from({ length: 22 }, (_, i) => `a-${String(i).padStart(2, '0')}`);
    const config = makeConfig({
      servers: { alpha: { skills: { include: ['z-ignored', ...[...absent].reverse(), 'a-00'] } } },
      sources: { direct: { type: 'local', path: direct, ignore: ['z-ignored'] } }
    });
    const report = await diagnoseConfig(config, join(syncDir, 'skills'), home);
    const include = report.warnings.find((item) => item.code === DiagnosticCode.INCLUDE_NOT_VISIBLE);
    expect(include?.message).toContain('ignored (1)');
    expect(include?.message).toContain('missing (22)');
    expect(include?.message).toMatch(/missing \(22\): .*"a-19"; 3 more not shown$/);
    expect(include?.message.match(/"a-\d\d"/g)).toEqual(absent.slice(0, 20).map((skill) => `"${skill}"`));
    expect(include?.message).not.toContain('z-ignored');
    expect(include?.suggestion).toMatch(/ignore.*restore/);
  });

  it('uses only active HTTP skills when sharing source scans with other source types', async () => {
    const http = join(testDir, 'http');
    const local = join(testDir, 'local');
    for (const [root, skill] of [[http, 'http-active'], [http, 'http-ignored'], [local, 'local-only']]) {
      await mkdir(join(root, skill), { recursive: true });
      await writeFile(join(root, skill, 'SKILL.md'), '# Skill');
    }
    const registryFile = join(syncDir, 'skills-registry.json');
    await mkdir(join(syncDir, 'skills'), { recursive: true });
    const config = makeConfig({
      agents: {}, links: {}, servers: {},
      sources: {
        remote: { type: 'http', path: http, url: 'https://example.invalid/archive.tar.gz', ignore: ['http-ignored'] },
        local: { type: 'local', path: local }
      }
    });
    await writeFile(registryFile, JSON.stringify({ version: 2, http_baselines: { 'http-active': { hash: 'a', source: 'remote' } } }));

    const healthy = await diagnoseConfig(config, join(syncDir, 'skills'), home);
    expect(healthy.warnings.some(({ code }) => code === DiagnosticCode.REGISTRY_CORRUPT)).toBe(false);

    await writeFile(registryFile, JSON.stringify({ version: 2, http_baselines: {
      'http-active': { hash: 'a', source: 'remote' }, 'local-only': { hash: 'b', source: 'local' }
    } }));
    const stale = await diagnoseConfig(config, join(syncDir, 'skills'), home);
    expect(stale.warnings).toContainEqual(expect.objectContaining({ code: DiagnosticCode.REGISTRY_CORRUPT }));
  });

  it('reads each source root once including HTTP baselines, and classifies shared names once', async () => {
    const direct = join(testDir, 'direct');
    const http = join(testDir, 'http');
    for (const [root, skill] of [[checkout, 'git-present'], [direct, 'direct-present'], [http, 'needs-baseline']]) {
      await mkdir(join(root, skill), { recursive: true });
      await writeFile(join(root, skill, 'SKILL.md'), '# Skill');
    }
    await writeFile(join(syncDir, 'skills-registry.json'), JSON.stringify({ version: 2, http_baselines: {} }));
    const config = makeConfig({
      servers: {
        alpha: { skills: { include: ['absent', 'git-present', 'direct-present', 'absent'] } },
        beta: { skills: { include: ['absent', 'direct-present'] } }
      },
      sources: {
        gitrepo: { type: 'git', path: '.', url: 'https://example.invalid/git-repo.git' },
        direct: { type: 'local', path: direct },
        http: { type: 'http', path: http, url: 'https://example.invalid/archive.tar.gz' }
      }
    });
    const roots = [await realpath(checkout), direct, http];
    vi.mocked(readdir).mockClear();
    const classify = vi.spyOn(localSkills, 'presenceOf');
    try {
      const report = await diagnoseConfig(config, join(syncDir, 'skills'), home);
      expect(report.warnings.map(({ code }) => code)).toEqual(['REGISTRY_CORRUPT', 'INCLUDE_NOT_VISIBLE', 'INCLUDE_NOT_VISIBLE']);
      expect(roots.map((root) => vi.mocked(readdir).mock.calls.filter(([path]) => path === root).length)).toEqual([1, 1, 1]);
      expect(classify.mock.calls.map(([, skill]) => skill).sort()).toEqual(['absent', 'direct-present', 'git-present']);
    } finally {
      classify.mockRestore();
    }
  });

  it('keeps ownership uncertainty out of the source-failure repair guard', async () => {
    const agent = join(testDir, 'agent');
    await mkdir(agent, { recursive: true });
    await mkdir(join(syncDir, '.sources'), { recursive: true });
    await writeFile(join(syncDir, '.sources', 'skills.json'), '{');
    const config = makeConfig({
      agents: { valid: agent }, links: { absent: ['valid'] },
      servers: { alpha: { skills: { include: ['absent'] } } }
    });

    const report = await diagnoseConfig(config, join(syncDir, 'skills'), home);
    expect(report.warnings).toContainEqual(expect.objectContaining({
      code: DiagnosticCode.INCLUDE_NOT_VISIBLE,
      message: expect.stringMatching(/unverifiable \(1\): "absent".*"skill ownership"/)
    }));
    expect(report.unreadableSources).toBeUndefined();
    expect(report.warnings.some(({ code }) => code === DiagnosticCode.SOURCE_UNREADABLE)).toBe(false);
    expect(repairConfig(config, report, {
      removeInvalidSkillLinks: true, removeInvalidAgentLinks: false,
      removeInvalidAgents: false, removeInvalidSources: false
    }).links).toEqual({});
    expect(config.links).toEqual({ absent: ['valid'] });
  });

  it.each([
    ['null server', null],
    ['unset', { host: 'unset.example.invalid' }],
    ['malformed', { skills: { include: 'missing' } }],
    ['empty', { skills: { include: [false, null, 7] } }]
  ])('does not add include work for %s lists', async (_shape, server) => {
    const sourceRoot = join(testDir, 'malformed-source');
    await mkdir(join(sourceRoot, 'visible'), { recursive: true });
    await writeFile(join(sourceRoot, 'visible', 'SKILL.md'), '# Visible');
    const config = makeConfig({
      servers: { alpha: server },
      sources: { direct: { type: 'local', path: sourceRoot } }
    });
    vi.mocked(readdir).mockClear();
    const resolveLocal = vi.spyOn(localSkills, 'resolveLocalSkills');
    const classify = vi.spyOn(localSkills, 'presenceOf');
    try {
      const report = await diagnoseConfig(config, join(syncDir, 'skills'), home);
      expect(report).toMatchObject({ warnings: [], errors: [], isHealthy: true });
      expect(resolveLocal).not.toHaveBeenCalled();
      expect(classify).not.toHaveBeenCalled();
      expect(vi.mocked(readdir).mock.calls.filter(([path]) => path === sourceRoot)).toHaveLength(1);
    } finally {
      resolveLocal.mockRestore();
      classify.mockRestore();
    }
  });
});
