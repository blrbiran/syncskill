import { constants } from 'node:fs';
import { access, copyFile, lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';

import { getSyncPaths, inspectAgentPath, isKnownLinkTarget, loadConfig, type SyncSkillConfig } from './config.js';
import { rebuildRegistryV2 } from '../core/registry-builder.js';
import { inspectManagedFindings, managedSkillFindingMessage, MANAGED_GIT_METADATA, MANAGED_SKILL_RECOVERY, presenceOf, resolveLocalSkills, type ManagedSkillFinding } from '../core/local-skills.js';
import {
  discoverActiveSourceSkillNames, discoverActiveSourceSkillNamesWithFailures, resolveLocalSourceRoot,
  scanConfiguredSourceSkills, type SourceSkillScan
} from '../source.js';
import { isNotFoundError, pathExists } from '../utils/utils.js';
import { escapeTerminalText, hasTerminalControl } from '../cli/terminal-text.js';
import { isValidSkillName } from '../core/skill-name.js';
import {
  getSkillsRegistryPath,
  loadSkillsRegistryV2,
  saveSkillsRegistryV2,
} from '../core/skills-registry.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function collectManagedLocalSkillNames(root: string): Promise<{ names: string[]; invalid: string[] } | undefined> {
  try {
    await access(root, constants.X_OK);
    const entries = await readdir(root, { withFileTypes: true });
    const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    // Hidden directories belong to other tools and stay silent; any other invalid name is reported.
    return { names: names.filter(isValidSkillName), invalid: names.filter((name) => !isValidSkillName(name) && !name.startsWith('.')).sort() };
  } catch (error) {
    if (!isNotFoundError(error)) return undefined;
    // A dangling root symlink is unavailable, not an empty store.
    return lstat(root).then(() => undefined, (lookupError) => isNotFoundError(lookupError) ? { names: [], invalid: [] } : undefined);
  }
}

const EXCLUDED_NAME = 'is not a valid skill name (empty, leading ".", path separator, or control/format character); SyncSkill ignores it and never uses it as a path';

function excludedNameItems(scans: ReadonlyMap<string, SourceSkillScan>, skillsDir: string, managedInvalid: string[]): DiagnosticItem[] {
  const items: DiagnosticItem[] = managedInvalid.map((name) => ({
    code: DiagnosticCode.SKILL_NAME_EXCLUDED,
    severity: 'warning',
    message: `Managed skill directory "${name}" ${EXCLUDED_NAME}`,
    path: skillsDir,
    suggestion: 'Rename the directory to letters, digits, "-" or "_" if it is meant to be a skill'
  }));
  for (const [source, scan] of scans) {
    for (const name of [...scan.invalidNames].sort()) {
      items.push({
        code: DiagnosticCode.SKILL_NAME_EXCLUDED,
        severity: 'warning',
        message: `Skill directory "${name}" in source "${source}" ${EXCLUDED_NAME}`,
        path: `sources.${source}`,
        suggestion: 'Rename the directory in the source to letters, digits, "-" or "_" if it is meant to be a skill'
      });
    }
  }
  return items;
}

async function discoverExpectedHttpSkills(
  homeDir: string,
  sources: Record<string, unknown>,
  scans?: ReadonlyMap<string, SourceSkillScan>
): Promise<Set<string>> {
  const httpSources: Record<string, unknown> = {};

  for (const [name, sourceRaw] of Object.entries(sources)) {
    if (isRecord(sourceRaw) && sourceRaw.type === 'http') {
      httpSources[name] = sourceRaw;
    }
  }

  return discoverActiveSourceSkillNames(homeDir, httpSources, scans);
}

async function discoverExistingSkills(
  homeDir: string,
  skillsDir: string,
  sources: Record<string, unknown>,
  scans: ReadonlyMap<string, SourceSkillScan>
) {
  const managed = await collectManagedLocalSkillNames(skillsDir);
  const discovered = await discoverActiveSourceSkillNamesWithFailures(homeDir, sources, scans);
  return {
    ...discovered,
    names: new Set([...managed?.names ?? [], ...discovered.names]),
    managedReadable: managed !== undefined,
    managedInvalid: managed?.invalid ?? []
  };
}

async function registryExists(homeDir: string): Promise<boolean> {
  try {
    await access(getSkillsRegistryPath(homeDir));
    return true;
  } catch {
    return false;
  }
}

function getRegistryBackupPath(homeDir: string): string {
  return `${getSkillsRegistryPath(homeDir)}.bak`;
}

async function loadValidatedRegistryV2(homeDir: string): Promise<void> {
  const content = await readFile(getSkillsRegistryPath(homeDir), 'utf8');
  const parsed = JSON.parse(content) as unknown;

  if (!isRecord(parsed)) {
    throw new Error('Registry must be an object');
  }

  if (parsed.version === 1) {
    return;
  }

  if (parsed.version !== 2) {
    throw new Error('Registry version is invalid');
  }

  if ('ignored' in parsed) {
    throw new Error('Registry must not contain ignored entries');
  }

  if (!isRecord(parsed.http_baselines)) {
    throw new Error('Registry http_baselines is invalid');
  }
}

async function checkRegistryBaselineCoverage(
  homeDir: string,
  config: SyncSkillConfig,
  scans?: ReadonlyMap<string, SourceSkillScan>
): Promise<DiagnosticItem[]> {
  const expectedSkills = await discoverExpectedHttpSkills(homeDir, config.sources, scans);
  const registry = await loadSkillsRegistryV2(homeDir);
  const actualSkills = new Set(Object.keys(registry.http_baselines));

  const missing = [...expectedSkills].filter((skill) => !actualSkills.has(skill));
  const stale = [...actualSkills].filter((skill) => !expectedSkills.has(skill));

  if (missing.length === 0 && stale.length === 0) {
    return [];
  }

  return [{
    code: DiagnosticCode.REGISTRY_CORRUPT,
    severity: 'warning',
    message: 'skills-registry.json http baselines are out of sync with configured HTTP sources',
    path: 'skills-registry.json',
    suggestion: 'Run `syncskill link build` to regenerate skills-registry.json'
  }];
}

async function checkRegistryIntegrity(
  homeDir: string,
  config: SyncSkillConfig,
  scans?: ReadonlyMap<string, SourceSkillScan>
): Promise<DiagnosticItem[]> {
  if (!(await registryExists(homeDir))) {
    return [];
  }

  try {
    await loadValidatedRegistryV2(homeDir);
  } catch {
    return [{
      code: DiagnosticCode.REGISTRY_CORRUPT,
      severity: 'warning',
      message: 'skills-registry.json is corrupt or invalid',
      path: 'skills-registry.json',
      suggestion: 'Run `syncskill link build` to regenerate skills-registry.json'
    }];
  }

  return checkRegistryBaselineCoverage(homeDir, config, scans);
}

export const DiagnosticCode = {
  NO_VALID_AGENTS: 'NO_VALID_AGENTS',
  AGENT_PATH_INVALID: 'AGENT_PATH_INVALID',
  AGENT_PATH_DUPLICATE: 'AGENT_PATH_DUPLICATE',
  SKILL_NOT_FOUND: 'SKILL_NOT_FOUND',
  AGENT_NOT_CONFIGURED: 'AGENT_NOT_CONFIGURED',
  SOURCE_PATH_INVALID: 'SOURCE_PATH_INVALID',
  SOURCE_GIT_PATH_ABSOLUTE: 'SOURCE_GIT_PATH_ABSOLUTE',
  SOURCE_UNREADABLE: 'SOURCE_UNREADABLE',
  /** #629: a git source's checkout cache does not exist; `update` or the next push/pull/sync rebuilds it. */
  SOURCE_GIT_CHECKOUT_MISSING: 'SOURCE_GIT_CHECKOUT_MISSING',
  /** #629 round 56: a git source's old checkout location (`<syncDir>/sources/<name>`) still exists. syncskill never
   *  reads it; the advice depends on whether agent links still point into it (re-link first) or not (delete it). */
  SOURCE_GIT_LEGACY_CHECKOUT: 'SOURCE_GIT_LEGACY_CHECKOUT',
  MANAGED_SKILLS_UNREADABLE: 'MANAGED_SKILLS_UNREADABLE',
  MANAGED_SKILL_UNVERIFIABLE: 'MANAGED_SKILL_UNVERIFIABLE',
  MANAGED_GIT_METADATA,
  REGISTRY_CORRUPT: 'REGISTRY_CORRUPT',
  SKILL_NAME_INVALID: 'SKILL_NAME_INVALID',
  /** Tester #510: the links on disk, not only the config. A dangling target is an error; an existing but unmanaged
   *  target is a warning (the skill may have been linked by hand). */
  LINK_DANGLING: 'LINK_DANGLING',
  /** #626/#533: a dangling link whose target was never under syncskill's store or a source (a test run's temp dir,
   *  another tool's link). Not this tool's to block on or to delete: a warning naming the `rm` to run. */
  LINK_DANGLING_UNMANAGED: 'LINK_DANGLING_UNMANAGED',
  LINK_UNMANAGED: 'LINK_UNMANAGED',
  /** Tester #586: an agent path that resolves outside an active --sync-dir boundary would write outside the
   *  relocated runtime; doctor names it instead of reporting a healthy config. */
  AGENT_PATH_ESCAPE: 'AGENT_PATH_ESCAPE',
  /** Spec 2026-12-02 §5.5: `servers.<n>.skills.include` names that the sync engine cannot see; push will not send them.
   *  A warning, never an error -- an error would trip the preflight gate and block the commands that recover. */
  INCLUDE_NOT_VISIBLE: 'INCLUDE_NOT_VISIBLE',
  /** #626: a discovered directory or include entry whose name fails `isValidSkillName`. It is excluded at the boundary
   *  and never used as a path; reported once per location. Manual: doctor --fix changes nothing for it. */
  SKILL_NAME_EXCLUDED: 'SKILL_NAME_EXCLUDED'
} as const;

export type DiagnosticCodeType = (typeof DiagnosticCode)[keyof typeof DiagnosticCode];

export interface DiagnosticItem {
  code: DiagnosticCodeType;
  severity: 'error' | 'warning';
  message: string;
  path: string;
  suggestion?: string;
}

export interface DiagnosticReport {
  errors: DiagnosticItem[];
  warnings: DiagnosticItem[];
  isHealthy: boolean;
  canProceed: boolean;
  /** Tester #486: sources that could not be read during diagnosis. While any of them is unreadable, a
   * "skill not found" verdict is not a fact and `repairConfig` does not act on it. */
  unreadableSources?: string[];
}

export interface RepairOptions {
  removeInvalidSkillLinks: boolean;
  removeInvalidAgentLinks: boolean;
  removeInvalidAgents: boolean;
  removeInvalidSources: boolean;
}

export interface RepairRegistryOptions {
  rebuildRegistry: boolean;
}

export async function checkAgentPaths(
  agents: Record<string, string>,
  homeDir: string
): Promise<DiagnosticItem[]> {
  const entries = Object.entries(agents);
  if (entries.length === 0) {
    return [];
  }

  const results = await Promise.all(
    entries.map(async ([name, path]) => {
      const { resolvedPath, insideBoundary } = inspectAgentPath(path, homeDir);
      try {
        await access(resolvedPath);
        return { name, path, resolvedPath, insideBoundary, valid: true };
      } catch {
        return { name, path, resolvedPath, insideBoundary, valid: false };
      }
    })
  );

  const validCount = results.filter((result) => result.valid).length;
  const invalidResults = results.filter((result) => !result.valid);
  // Tester #586: an agent path outside an active --sync-dir boundary is a warning, not a hard error --
  // the user can fix it by switching to a "~/..." path rather than losing the whole config.
  const escapeWarnings = results
    .filter((result) => !result.insideBoundary)
    .map((result) => ({
      code: DiagnosticCode.AGENT_PATH_ESCAPE,
      severity: 'warning' as const,
      message: `Agent "${result.name}" resolves to ${result.resolvedPath}, outside the --sync-dir root; writes would land outside the relocated runtime`,
      path: `agents.${result.name}`,
      suggestion: `Use a "~/..." path for "${result.name}" so --sync-dir can relocate it`
    }));

  if (validCount === 0) {
    return [{
      code: DiagnosticCode.NO_VALID_AGENTS,
      severity: 'error',
      message: 'All agent paths are invalid. At least one is required.',
      path: 'agents'
    }];
  }

  const duplicateWarnings: DiagnosticItem[] = [];
  const canonicalOwners = new Map<string, string>();
  for (const result of results) {
    if (!result.valid) {
      continue;
    }

    const canonicalPath = await realpath(result.resolvedPath).catch(() => result.resolvedPath);
    const firstOwner = canonicalOwners.get(canonicalPath);
    if (!firstOwner) {
      canonicalOwners.set(canonicalPath, result.name);
      continue;
    }

    duplicateWarnings.push({
      code: DiagnosticCode.AGENT_PATH_DUPLICATE,
      severity: 'warning',
      message: `Agent "${result.name}" resolves to the same underlying directory as "${firstOwner}": ${canonicalPath}`,
      path: `agents.${result.name}`,
      suggestion: `Keep only one agent mapping for ${canonicalPath}`
    });
  }

  return [
    ...escapeWarnings,
    ...invalidResults.map((result) => ({
      code: DiagnosticCode.AGENT_PATH_INVALID,
      severity: 'warning' as const,
      message: `Path does not exist: ${result.path}`,
      path: `agents.${result.name}`,
      suggestion: `Remove "${result.name}" from agents`
    })),
    ...duplicateWarnings
  ];
}

export function checkSkillReferences(
  links: Record<string, string[]>,
  existingSkills: Set<string>,
  managedReadable = true
): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];

  for (const [skill, targets] of Object.entries(links)) {
    // Hidden directories (`.curator_backups`, `.omc`, ...) belong to other
    // tools and are never skills; they only end up here through discovery bugs.
    // #626: any other key that fails isValidSkillName is equally unusable.
    if (!isValidSkillName(skill)) {
      items.push({
        code: DiagnosticCode.SKILL_NAME_INVALID,
        severity: 'warning',
        message: skill.startsWith('.') ? `"${skill}" is a hidden directory, not a skill` : `"${skill}" is not a valid skill name`,
        path: `links.${skill}`,
        suggestion: `Remove "${skill}" from links`
      });
      continue;
    }

    if (targets.length === 0) {
      continue;
    }

    if (managedReadable && !existingSkills.has(skill)) {
      items.push({
        code: DiagnosticCode.SKILL_NOT_FOUND,
        severity: 'warning',
        message: `Skill "${skill}" not found in ~/.syncskill/skills/ or sources`,
        path: `links.${skill}`,
        suggestion: `Remove "${skill}" from links`
      });
    }
  }

  return items;
}

export function checkAgentReferences(
  links: Record<string, string[]>,
  configuredAgents: Set<string>
): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];

  for (const [skill, targets] of Object.entries(links)) {
    const missingAgents = targets.filter(
      (agent) => agent !== '*' && !isKnownLinkTarget(agent, configuredAgents)
    );

    for (const agent of missingAgents) {
      items.push({
        code: DiagnosticCode.AGENT_NOT_CONFIGURED,
        severity: 'warning',
        message: `Agent "${agent}" not configured in agents`,
        path: `links.${skill}`,
        suggestion: `Remove "${agent}" from links.${skill} targets`
      });
    }
  }

  return items;
}

export async function checkSourcePaths(
  sources: Record<string, unknown>,
  homeDir: string
): Promise<DiagnosticItem[]> {
  const items: DiagnosticItem[] = [];

  for (const [name, sourceDef] of Object.entries(sources)) {
    const sourceRoot = resolveLocalSourceRoot(sourceDef, homeDir);
    if (sourceRoot === null) continue;

    try {
      await access(sourceRoot);
    } catch {
      items.push({
        code: DiagnosticCode.SOURCE_PATH_INVALID,
        severity: 'warning',
        message: `Path does not exist: ${sourceRoot}`,
        path: `sources.${name}`,
        suggestion: `Remove "${name}" from sources`
      });
    }
  }

  return items;
}

export async function checkRegistryHealth(
  homeDir: string,
  config: SyncSkillConfig,
  _skillsDir: string
): Promise<DiagnosticItem[]> {
  return checkRegistryIntegrity(homeDir, config);
}

const UNMANAGED_LINK_MANUAL = 'Inspect the unmanaged symlink and remove only the link entry if it is no longer needed.';

/**
 * Tester #510: doctor used to read only the config, while `link list` reads the disk -- so 5 symlinks pointing at deleted
 * directories were reported healthy. The same `collectLinkStatus` the list uses is the one fact this reads; a dangling
 * target is an error (a new session sees a skill that cannot be read), an unmanaged target a warning.
 * #626/#533: only a dangling link into syncskill's own store or a configured source is an error. One pointing anywhere
 * else (e.g. a deleted test sync dir) syncskill never made: it used to block push, pull and link with exit 3.
 */
export async function checkLinkTargets(homeDir: string, config?: SyncSkillConfig, skillNames?: Iterable<string>): Promise<DiagnosticItem[]> {
  const { collectLinkStatus } = await import('../linker.js');
  const resolvedConfig = config ?? await loadConfig(homeDir);
  const ownedRoots = [
    getSyncPaths(homeDir).skillsDir,
    ...Object.values(resolvedConfig.sources ?? {}).flatMap((source) => resolveLocalSourceRoot(source, homeDir) ?? [])
  ].map((root) => resolve(root));
  const isOwned = (target: string) => ownedRoots.some((root) => {
    const rel = relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
  const items: DiagnosticItem[] = [];
  for (const link of await collectLinkStatus(homeDir, resolvedConfig, skillNames)) {
    if (link.state !== 'broken') continue;
    const path = `agents.${link.agent}/${link.skill}`;
    const at = link.linkPath ?? `${link.agent}/${link.skill}`;
    const skill = shellWord(link.skill);
    if (link.brokenReason === 'dangling') {
      const resolvedTarget = link.target === undefined ? undefined : resolve(dirname(at), link.target);
      if (resolvedTarget !== undefined && !isOwned(resolvedTarget)) {
        // The rm argument is the inspected symlink entry itself, never its target.
        const entry = link.linkPath === undefined ? undefined : shellWord(link.linkPath);
        items.push({
          code: DiagnosticCode.LINK_DANGLING_UNMANAGED,
          severity: 'warning',
          message: `${at} points at ${link.target}, which does not exist. syncskill did not create this link (its target is outside the store ${ownedRoots[0]} and every configured source); it may be left over from a test run or another tool, and doctor --fix leaves it alone`,
          path,
          suggestion: entry === undefined ? UNMANAGED_LINK_MANUAL : `rm ${entry}`
        });
        continue;
      }
      items.push({
        code: DiagnosticCode.LINK_DANGLING,
        severity: 'error',
        message: `${at} (skill "${link.skill}", agent "${link.agent}") points at ${link.target ?? 'a target'}, which does not exist`,
        path,
        suggestion: skill === undefined
          ? 'Inspect the dangling symlink and remove only the link entry after verifying it.'
          : `Remove the dangling link: syncskill link clear ${skill} (or rebuild it with syncskill link build)`
      });
    } else {
      items.push({
        code: DiagnosticCode.LINK_UNMANAGED,
        severity: 'warning',
        message: `Skill link "${link.skill}" for agent "${link.agent}" points outside the managed skills${link.target ? `: ${link.target}` : ''}`,
        path,
        suggestion: skill === undefined
          ? UNMANAGED_LINK_MANUAL
          : `Re-link it with syncskill link build, or remove it with syncskill link clear ${skill}`
      });
    }
  }
  return items;
}

/**
 * #626: a shell word a person can paste, or undefined when quoting cannot make it inert. Single quotes neutralise every
 * shell metacharacter (including a leading `~` or `=`), but not a leading `-` (option parsing) and not terminal control
 * or format characters, which would also corrupt the line the person copies from.
 */
function shellWord(value: string): string | undefined {
  if (value === '' || value.startsWith('-') || hasTerminalControl(value)) return undefined;
  return /^[\w./@%+:,][\w./@%+=:,-]*$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** #629: the pasteable command that refetches one source (every source when its name cannot be quoted inertly). */
/**
 * #629 round 56: a git source's old checkout location outlives the move to `.sources/<name>/checkout` (it is never read
 * or deleted). Deleting it while agent links still point into it breaks them, so the advice is to re-link first:
 * `update` rebuilds the checkout and the managed copy, `link build` re-points every configured link at that copy.
 */
async function checkLegacyGitCheckouts(homeDir: string, config: SyncSkillConfig): Promise<DiagnosticItem[]> {
  const { agentLinksInto } = await import('../linker.js');
  const items: DiagnosticItem[] = [];
  for (const [name, source] of Object.entries(config.sources ?? {})) {
    if (!isRecord(source) || source.type !== 'git') continue;
    const leftover = join(getSyncPaths(homeDir).syncDir, 'sources', name);
    if (!(await pathExists(leftover).catch(() => false))) continue;
    const links = await agentLinksInto(homeDir, config, leftover);
    const word = shellWord(leftover);
    items.push(links.length > 0
      ? {
        code: DiagnosticCode.SOURCE_GIT_LEGACY_CHECKOUT,
        severity: 'warning',
        message: `syncskill no longer reads "${leftover}" (git source "${name}" now lives under .sources/${name}/checkout), but ${links.length} agent link${links.length === 1 ? ' still points' : 's still point'} into it: ${links.join(', ')}`,
        path: `sources.${name}`,
        suggestion: `Run ${updateSourceCommand(name)} and then \`syncskill link build\`, which re-points the links at the managed copy; delete it after that`
      }
      : {
        code: DiagnosticCode.SOURCE_GIT_LEGACY_CHECKOUT,
        severity: 'warning',
        message: `syncskill no longer reads "${leftover}" (git source "${name}" now lives under .sources/${name}/checkout) and no agent link points into it`,
        path: `sources.${name}`,
        suggestion: word === undefined ? `Delete the directory "${leftover}" by hand` : `Delete it: rm -r ${word}`
      });
  }
  return items;
}

export function updateSourceCommand(name: string): string {
  const word = shellWord(name);
  return word === undefined ? '`syncskill update` (it updates every source)' : `\`syncskill update ${word}\``;
}

/**
 * #626: the one human-text projection of a diagnostic. Stored fields stay raw for JSON, repair and sync; every text
 * consumer (report, doctor --fix, preflight refusal) renders through this, so each value is escaped exactly once.
 */
export function formatDiagnosticItem(item: DiagnosticItem): { path: string; message: string; suggestion?: string } {
  return {
    path: escapeTerminalText(item.path),
    message: escapeTerminalText(item.message),
    ...(item.suggestion === undefined ? {} : { suggestion: escapeTerminalText(item.suggestion) })
  };
}

const INCLUDE_RECOVERY = {
  ignored: 'If the ignore is not intentional, review your source ignore settings.',
  unverifiable: 'Check source and managed-store access or skill ownership, then rerun doctor.',
  missing: 'Check the spelling or restore these skills from their source or in the managed store.'
} satisfies Record<Exclude<ReturnType<typeof presenceOf>, 'present'>, string>;

function managedFindingItems(findings: ReadonlyMap<string, ManagedSkillFinding>): DiagnosticItem[] {
  return [...findings.values()].map(({ reason, name, path }) => ({
    code: reason, severity: 'warning', path,
    message: managedSkillFindingMessage(name), suggestion: MANAGED_SKILL_RECOVERY
  }));
}

async function checkManagedAndIncludeVisibility(
  config: SyncSkillConfig,
  homeDir: string,
  skillsDir: string,
  scans: ReadonlyMap<string, SourceSkillScan>,
  showManagedFindings: boolean
): Promise<DiagnosticItem[]> {
  const servers = Object.entries(config.servers ?? {}).flatMap(([name, server]) => {
    const settings = isRecord(server) && isRecord(server.skills) ? server.skills : undefined;
    if (!Array.isArray(settings?.include)) return [];
    const entries = new Set(settings.include.filter((skill): skill is string => typeof skill === 'string'));
    const include = new Set([...entries].filter(isValidSkillName));
    const invalid = [...entries].filter((skill) => !isValidSkillName(skill)).sort();
    return include.size || invalid.length ? [{ name, include, invalid }] : [];
  });
  const items: DiagnosticItem[] = servers.flatMap(({ name, invalid }) => invalid.map((skill): DiagnosticItem => ({
    code: DiagnosticCode.SKILL_NAME_EXCLUDED,
    severity: 'warning',
    message: `Include entry "${skill}" ${EXCLUDED_NAME}`,
    path: `servers.${name}.skills.include`,
    suggestion: 'Correct the spelling of this entry; push ignores it until then'
  })));
  if (!servers.some(({ include }) => include.size > 0)) {
    if (showManagedFindings) {
      const { findings, unverifiable } = await inspectManagedFindings(skillsDir);
      items.push(...managedFindingItems(findings));
      for (const [name, path] of unverifiable) {
        items.push({
          code: DiagnosticCode.MANAGED_SKILL_UNVERIFIABLE, severity: 'warning', path,
          message: `Managed skill "${name}" could not be fully inspected.`,
          suggestion: 'Check access to this managed directory and rerun doctor.'
        });
      }
    }
    return items;
  }

  const resolved = await resolveLocalSkills(homeDir, false, config, scans);
  if (showManagedFindings) items.push(...managedFindingItems(resolved.managedFindings));
  const presenceByName = new Map<string, ReturnType<typeof presenceOf>>();
  let reportedIncomplete = false;
  for (const { name, include } of servers) {
    const counts = { ignored: 0, unverifiable: 0, missing: 0 };
    const hidden: string[] = [];
    for (const skill of include) {
      if (showManagedFindings && resolved.managedFindings.has(skill)) continue;
      let presence = presenceByName.get(skill);
      if (presence === undefined) {
        presence = presenceOf(resolved, skill);
        presenceByName.set(skill, presence);
      }
      if (presence === 'present') continue;
      counts[presence]++;
      hidden.push(skill);
    }
    if (!hidden.length) continue;

    const examples: Record<keyof typeof counts, string[]> = { ignored: [], unverifiable: [], missing: [] };
    for (const skill of hidden.sort().slice(0, 20)) {
      const reason = presenceByName.get(skill);
      if (reason && reason !== 'present') examples[reason].push(`"${skill}"`);
    }
    const reasons = (Object.keys(counts) as Array<keyof typeof counts>).filter((reason) => counts[reason] > 0);
    const groups = reasons.map((reason) => `${reason} (${counts[reason]})${examples[reason].length ? `: ${examples[reason].join(', ')}` : ''}`);
    const omitted = hidden.length > 20 ? `; ${hidden.length - 20} more not shown` : '';
    let incomplete = '';
    if (counts.unverifiable && !resolved.sourcesComplete && !reportedIncomplete) {
      const labels = resolved.unreadableSources.map((label) => `"${label}"`).join(', ');
      incomplete = `. Local inventory could not be verified for: ${labels}`;
      reportedIncomplete = true;
    }
    items.push({
      code: DiagnosticCode.INCLUDE_NOT_VISIBLE,
      severity: 'warning',
      message: `${hidden.length} included skill(s) are not available to send from this machine: ${groups.join('; ')}${omitted}${incomplete}`,
      path: `servers.${name}.skills.include`,
      suggestion: reasons.map((reason) => INCLUDE_RECOVERY[reason]).join(' ')
    });
  }
  return items;
}

export async function diagnoseConfig(
  config: SyncSkillConfig,
  skillsDir: string,
  homeDir: string,
  { showManagedFindings = true }: { showManagedFindings?: boolean } = {}
): Promise<DiagnosticReport> {
  const errors: DiagnosticItem[] = [];
  const warnings: DiagnosticItem[] = [];

  const agentItems = await checkAgentPaths(config.agents, homeDir);
  for (const item of agentItems) {
    if (item.severity === 'error') {
      errors.push(item);
    } else {
      warnings.push(item);
    }
  }

  const scans = await scanConfiguredSourceSkills(homeDir, config.sources);
  const discovered = await discoverExistingSkills(homeDir, skillsDir, config.sources, scans);
  if (discovered.managedReadable) {
    for (const item of await checkLinkTargets(homeDir, config, discovered.names)) {
      (item.severity === 'error' ? errors : warnings).push(item);
    }
  } else {
    errors.push({
      code: DiagnosticCode.MANAGED_SKILLS_UNREADABLE,
      severity: 'error',
      message: `${skillsDir} could not be read; skill presence and on-disk links cannot be verified`,
      path: skillsDir,
      suggestion: 'Restore access to the managed skills directory and rerun doctor'
    });
  }

  warnings.push(...excludedNameItems(scans, skillsDir, discovered.managedInvalid));
  warnings.push(...checkSkillReferences(config.links, discovered.names, discovered.managedReadable));
  warnings.push(...checkAgentReferences(config.links, new Set(Object.keys(config.agents))));
  warnings.push(...await checkSourcePaths(config.sources, homeDir));

  warnings.push(...await checkRegistryIntegrity(homeDir, config, scans));

  warnings.push(...await checkManagedAndIncludeVisibility(config, homeDir, skillsDir, scans, showManagedFindings && discovered.managedReadable));

  for (const name of discovered.unreadable) {
    const issue = discovered.issues.get(name);
    if (issue?.kind === 'absolute-git-path') {
      warnings.push({
        code: DiagnosticCode.SOURCE_GIT_PATH_ABSOLUTE,
        severity: 'warning',
        message: `Git source path "${issue.configuredPath}" is absolute. The expected checkout root is "${issue.expectedCheckout}".`,
        path: `sources.${name}.path`,
        suggestion: 'Use "." for the whole checkout, or specify a subdirectory relative to the checkout.'
      });
      continue;
    }
    if (issue?.kind === 'checkout-missing') {
      warnings.push({
        code: DiagnosticCode.SOURCE_GIT_CHECKOUT_MISSING,
        severity: 'warning',
        message: `Git source "${name}" has no checkout at "${issue.expectedCheckout}"; skills it provides cannot be verified`,
        path: `sources.${name}`,
        suggestion: `Run ${updateSourceCommand(name)} to fetch it (the next push, pull or sync also fetches it)`
      });
      continue;
    }
    warnings.push({
      code: DiagnosticCode.SOURCE_UNREADABLE,
      severity: 'warning',
      message: `Source "${name}" could not be read; skills it provides cannot be verified`,
      path: `sources.${name}`,
      suggestion: `Fix or remove "${name}" from sources (no link is removed while a source is unreadable)`
    });
  }

  warnings.push(...await checkLegacyGitCheckouts(homeDir, config));

  return {
    errors,
    warnings,
    isHealthy: errors.length === 0 && warnings.length === 0,
    canProceed: errors.length === 0,
    ...(discovered.unreadable.length === 0 ? {} : { unreadableSources: discovered.unreadable })
  };
}

export function repairConfig(
  config: SyncSkillConfig,
  report: DiagnosticReport,
  options: RepairOptions
): SyncSkillConfig {
  const result = structuredClone(config);
  const allItems = [...report.errors, ...report.warnings];
  // Tester #486: while any source is unreadable, "skill not found" is not a fact -- the skill may live in the source
  // that could not be read. Keep the link until the source can be checked.
  const blocked = new Set(report.unreadableSources ?? []);

  for (const item of allItems) {
    if (
      (item.code === DiagnosticCode.SKILL_NAME_INVALID || (item.code === DiagnosticCode.SKILL_NOT_FOUND && blocked.size === 0))
      && options.removeInvalidSkillLinks
    ) {
      const skillName = item.path.replace('links.', '');
      delete result.links[skillName];
    }

    if (item.code === DiagnosticCode.AGENT_NOT_CONFIGURED && options.removeInvalidAgentLinks) {
      const skillName = item.path.replace('links.', '');
      const agentMatch = item.message.match(/Agent "([^"]+)"/);
      if (agentMatch && result.links[skillName]) {
        result.links[skillName] = result.links[skillName].filter((agent) => agent !== agentMatch[1]);
      }
    }

    if (item.code === DiagnosticCode.AGENT_PATH_INVALID && options.removeInvalidAgents) {
      const agentName = item.path.replace('agents.', '');
      delete result.agents[agentName];
    }

    if (item.code === DiagnosticCode.SOURCE_PATH_INVALID && options.removeInvalidSources) {
      const sourceName = item.path.replace('sources.', '');
      delete result.sources[sourceName];
    }
  }

  return result;
}

export async function repairRegistry(
  homeDir: string,
  config: SyncSkillConfig,
  report: DiagnosticReport,
  options: RepairRegistryOptions
): Promise<{ repaired: string[] }> {
  if (!options.rebuildRegistry) {
    return { repaired: [] };
  }

  const hasCorruptRegistry = [...report.errors, ...report.warnings].some(
    (item) => item.code === DiagnosticCode.REGISTRY_CORRUPT
  );

  if (!hasCorruptRegistry) {
    return { repaired: [] };
  }

  const registryPath = getSkillsRegistryPath(homeDir);
  if (await registryExists(homeDir)) {
    await copyFile(registryPath, getRegistryBackupPath(homeDir));
  }

  const registry = await rebuildRegistryV2(homeDir, config);
  await saveSkillsRegistryV2(homeDir, registry);
  return { repaired: ['skills-registry.json'] };
}

export function isRegistryDiagnostic(code: DiagnosticCodeType): boolean {
  return code === DiagnosticCode.REGISTRY_CORRUPT;
}

export function formatDiagnosticReport(report: DiagnosticReport): string {
  if (report.isHealthy) {
    return '✓ No issues found. Config is healthy.';
  }

  const lines: string[] = [];
  lines.push('Config Diagnosis');
  lines.push('─'.repeat(40));
  lines.push('');

  // #626: the suggestion (the command that fixes the item) used to be built and never printed.
  for (const error of report.errors) {
    const displayed = formatDiagnosticItem(error);
    lines.push(`✗ Error: ${displayed.path}`);
    lines.push(`  ${displayed.message}`);
    if (displayed.suggestion) lines.push(`  Fix: ${displayed.suggestion}`);
    lines.push('');
  }

  for (const warning of report.warnings) {
    const displayed = formatDiagnosticItem(warning);
    lines.push(`⚠ Warning: ${displayed.path}`);
    lines.push(`  ${displayed.message}`);
    if (displayed.suggestion) lines.push(`  Fix: ${displayed.suggestion}`);
    lines.push('');
  }

  lines.push('─'.repeat(40));

  const parts: string[] = [];
  if (report.errors.length > 0) {
    parts.push(`${report.errors.length} error${report.errors.length > 1 ? 's' : ''}`);
  }
  if (report.warnings.length > 0) {
    parts.push(`${report.warnings.length} warning${report.warnings.length > 1 ? 's' : ''}`);
  }
  lines.push(parts.join(', '));

  if (!report.canProceed) {
    lines.push('');
    lines.push('Run `syncskill doctor --fix` to repair.');
  }

  return lines.join('\n');
}

export function formatDiagnosticSummary(report: DiagnosticReport): string {
  const total = report.errors.length + report.warnings.length;
  return `⚠ Config has ${total} issue${total > 1 ? 's' : ''} (run \`syncskill doctor\` to fix)`;
}

export async function autoDiagnoseConfig(
  config: SyncSkillConfig | null,
  skillsDir: string,
  homeDir: string,
  reportIssue?: (message: string) => void,
  /** #629: codes the calling command reports itself, left out of the summary so each is reported once. */
  omit?: ReadonlySet<string>
): Promise<{ healthy: boolean; canProceed: boolean; errors: DiagnosticItem[] }> {
  if (!config) {
    return { healthy: true, canProceed: true, errors: [] };
  }

  const diagnosed = await diagnoseConfig(config, skillsDir, homeDir, { showManagedFindings: false });
  const warnings = omit === undefined ? diagnosed.warnings : diagnosed.warnings.filter((item) => !omit.has(item.code));
  const report = { ...diagnosed, warnings, isHealthy: diagnosed.errors.length === 0 && warnings.length === 0 };

  if (!report.isHealthy) {
    const message = formatDiagnosticSummary(report);
    if (reportIssue) {
      reportIssue(message);
    } else {
      console.error(message);
      if (!report.canProceed) {
        console.error('Run `syncskill doctor --fix` to repair.');
      }
    }
  }

  return { healthy: report.isHealthy, canProceed: report.canProceed, errors: report.errors };
}
