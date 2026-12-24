import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import YAML from 'yaml';

import { isNotFoundError, writeJsonAtomic } from '../utils/utils.js';

// Re-export types from types.ts
export type { SyncPaths, ConflictResolution, SyncSkillConfig, ConfiguredServer, SourceConfig } from './types.js';
import type { SyncPaths, ConflictResolution, SyncSkillConfig, ConfiguredServer } from './types.js';

export const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

export const KNOWN_AGENT_DIRS = {
  claude: '.claude/skills',
  agents: '.agents/skills',
  cursor: '.cursor/skills',
  windsurf: '.windsurf/skills',
  codex: '.codex/skills',
  gemini: '.gemini/skills',
  antigravity: '.gemini/antigravity/skills',
  kiro: '.kiro/skills',
  augment: '.augment/skills',
  amp: '.config/agents/skills',
  cline: '.cline/skills',
  opencode: '.config/opencode/skills',
  qwen: '.qwen/skills',
  openclaw: '.openclaw/skills',
  hermes: '.hermes/skills',
  qoder: '.qoder/skills',
  aone_copilot: '.aone_copilot/skills'
} as const;

export const DEFAULT_PRIVATE_AGENTS = ['claude', 'codex', 'gemini', 'cursor', 'kiro', 'augment', 'cline', 'hermes'];

let syncDirOverride: string | undefined;

// Set once per CLI invocation from --sync-dir / SYNCSKILL_DIR; library callers never read the environment.
export function setSyncDirOverride(dir: string | undefined): void {
  syncDirOverride = dir;
}

export function getSyncDir(homeDir = homedir()): string {
  return syncDirOverride ?? join(homeDir, '.syncskill');
}

export function getSyncPaths(homeDir = homedir()): SyncPaths {
  const syncDir = getSyncDir(homeDir);

  return {
    syncDir,
    configFile: join(syncDir, 'config.json'),
    skillsDir: join(syncDir, 'skills'),
    manifestsDir: join(syncDir, 'manifests'),
    tempDir: join(syncDir, '.tmp'),
    backupsDir: join(syncDir, '.backups'),
    historyFile: join(syncDir, 'manifest_history.json')
  };
}

let agentContainmentBoundary: string | undefined;

/**
 * Tester #586: `--sync-dir` promises agent directories stay inside the relocated runtime, but a
 * config with an absolute agent path walked straight out of that bucket. The boundary names the
 * relocated sync dir while the override is active; `resolveAgentPath` refuses any path outside it.
 * The CLI sets this once per invocation; library callers leave it unset and keep their own home.
 */
export function setAgentContainmentBoundary(boundary: string | undefined): void {
  agentContainmentBoundary = boundary;
}

export function getAgentContainmentBoundary(): string | undefined {
  return agentContainmentBoundary;
}

/** A path is contained when it is the boundary itself or sits below it (a sibling that merely shares the
 *  prefix, e.g. `.syncskill-escaped`, is not). This is a lexical test on resolved paths: an ordinary name
 *  beginning with two dots (`..foo`) is contained; `..` as a path segment is not. */
export function isAgentPathContained(candidate: string, boundary: string): boolean {
  const relativePath = relative(resolve(boundary), resolve(candidate));
  return relativePath === ''
    || (!isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${sep}`));
}

export async function detectAgents(homeDir = homedir()): Promise<Record<string, string>> {
  const detected = await Promise.all(
    Object.entries(KNOWN_AGENT_DIRS).map(async ([agent, relativePath]) => {
      const fullPath = join(homeDir, relativePath);

      try {
        await access(fullPath);
        return [agent, fullPath] as const;
      } catch {
        return null;
      }
    })
  );

  return Object.fromEntries(detected.filter((entry): entry is readonly [string, string] => entry !== null));
}

export function createDefaultConfig(homeDir = homedir(), agents: Record<string, string> = {}): SyncSkillConfig {
  void homeDir;

  return {
    version: 1,
    conflict_resolution: 'manual',
    agents,
    links: {},
    profiles: {},
    servers: {},
    sources: {},
    private_agents: DEFAULT_PRIVATE_AGENTS
  };
}

export function validateConfig(value: unknown): SyncSkillConfig {
  if (!isRecord(value)) {
    throw new Error('Config must be an object');
  }

  if (!('version' in value)) {
    throw new Error('Config is missing required key: version');
  }

  if (!('agents' in value)) {
    throw new Error('Config is missing required key: agents');
  }

  if (!('links' in value) || value.links === undefined) {
    throw new Error('Config is missing required key: links');
  }

  // Keep every top-level key this tool does not model, so a write never silently deletes one
  // (e.g. `ssh_defaults`, or a key a newer version added).
  const passthrough: Record<string, unknown> = { ...value };

  for (const known of [
    'version',
    'conflict_resolution',
    'agents',
    'links',
    'profiles',
    'servers',
    'sources',
    'private_agents',
    'pull_backup'
  ]) {
    delete passthrough[known];
  }

  return {
    ...passthrough,
    version: value.version as number,
    conflict_resolution: isConflictResolution(value.conflict_resolution)
      ? value.conflict_resolution
      : 'manual',
    agents: normalizeAgents(value.agents),
    links: normalizeLinks(value.links),
    profiles: normalizeProfiles(value.profiles),
    servers: isRecord(value.servers) ? value.servers : {},
    sources: isRecord(value.sources) ? value.sources : {},
    private_agents: Array.isArray(value.private_agents)
      ? value.private_agents.filter((agent): agent is string => typeof agent === 'string')
      : DEFAULT_PRIVATE_AGENTS,
    ...(typeof value.pull_backup === 'boolean' ? { pull_backup: value.pull_backup } : {})
  };
}

/**
 * #489: config.json as each loaded config object found it, and as this process last wrote it. saveConfig refuses when
 * the file changed in between and the change is not this process's own write: another command (Orca runs several in
 * parallel) saved after this one read, and writing now would silently drop that command's change.
 */
const loadedConfigText = new WeakMap<SyncSkillConfig, string | null>();
const ownConfigWrites = new Map<string, string>();

async function readConfigText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

const fingerprint = (text: string | null): string | null => text === null ? null : createHash('sha256').update(text).digest('hex');

export async function loadConfig(homeDir = homedir()): Promise<SyncSkillConfig> {
  const { syncDir } = getSyncPaths(homeDir);
  const jsonPath = join(syncDir, 'config.json');
  const yamlPath = join(syncDir, 'config.yaml');

  try {
    const raw = await readFile(jsonPath, 'utf8');
    const config = validateConfig(JSON.parse(raw));
    loadedConfigText.set(config, fingerprint(raw));
    return config;
  } catch (jsonError) {
    // A config that parses as neither JSON nor (fallback) YAML must not be reported as missing:
    // `init` would overwrite the corrupt file and its recoverable `.bak`.
    if (jsonError instanceof SyntaxError) {
      throw new Error(
        `E_CONFIG_CORRUPT: ${jsonPath} is not valid JSON; the previous copy is at ${jsonPath}.bak. Do not run \`init\`: it would overwrite it.`
      );
    }

    if (!isNotFoundError(jsonError)) {
      throw jsonError;
    }
  }

  try {
    const raw = await readFile(yamlPath, 'utf8');
    const config = validateConfig(YAML.parse(raw));
    loadedConfigText.set(config, null);
    return config;
  } catch (yamlError) {
    if (isNotFoundError(yamlError)) {
      throw new Error('Config not found. Run `syncskill init` first.');
    }

    throw yamlError;
  }
}

export async function saveConfig(config: SyncSkillConfig, homeDir = homedir()): Promise<void> {
  const { syncDir } = getSyncPaths(homeDir);
  const jsonPath = join(syncDir, 'config.json');
  const yamlPath = join(syncDir, 'config.yaml');

  await mkdir(syncDir, { recursive: true });
  const text = JSON.stringify(config, null, 2) + '\n';
  await writeJsonAtomic(jsonPath, text, async () => {
    if (!loadedConfigText.has(config)) return;
    const current = fingerprint(await readConfigText(jsonPath));
    if (current !== loadedConfigText.get(config) && current !== ownConfigWrites.get(jsonPath)) {
      throw new Error(`E_CONFIG_CHANGED: ${jsonPath} changed after this command read it (another syncskill command saved it); nothing was written. Run this command again.`);
    }
  });
  loadedConfigText.set(config, fingerprint(text));
  ownConfigWrites.set(jsonPath, fingerprint(text)!);

  try {
    await rm(yamlPath);
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  }
}

export function parseConfigValue(raw: string): unknown {
  const trimmed = raw.trim();

  if (trimmed === '') {
    return '';
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

const TOP_LEVEL_KEYS = ['version', 'conflict_resolution', 'agents', 'links', 'profiles', 'servers', 'sources', 'private_agents', 'pull_backup', 'ssh_defaults'];
const SSH_DEFAULT_KEYS = ['port', 'identity_file', 'multiplex'];
const SERVER_KEYS = ['host', 'user', 'port', 'identity_file', 'remote_repo', 'node_bin', 'connect_timeout_ms', 'remote_agents', 'skills', 'directions'];
const SERVER_SKILLS_KEYS = ['include'];
const SOURCE_KEYS = ['type', 'url', 'path', 'branch', 'skill_subdir', 'ignore', 'archive_path', 'resolved_commit', 'updated_at'];
/** Keyed maps: one free-form name segment, then a leaf. */
const NAMED_LEAF_MAPS = new Set(['agents', 'links', 'profiles']);

function configKeyError(dottedPath: string, problem: string, valid: string[]): Error {
  return new Error(
    `E_USAGE_CONFIG_KEY: ${dottedPath}: ${problem}; nothing was written. ` +
    (valid.length > 0 ? `Valid here: ${valid.join(', ')}. ` : '') +
    'See `syncskill config set --show-paths`'
  );
}

/**
 * A typo in a `config set` path used to create a key nothing reads (`servers.a.skill.include`), so the setting the person
 * meant never changed. Every segment must be a key this tool reads, or a name in one of its maps; a key already in the
 * file is always accepted, so a value this version does not model can still be edited.
 */
export function assertConfigPathKnown(config: SyncSkillConfig, dottedPath: string): void {
  const segments = dottedPath.split('.');
  if (segments.some((segment) => segment === '' || segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
    throw configKeyError(dottedPath, 'empty or reserved path segment', []);
  }
  const raw = config as unknown as Record<string, unknown>;
  const has = (record: unknown, key: string): boolean => isRecord(record) && Object.hasOwn(record, key);
  const allowed = (known: string[], record: unknown): string[] => [...new Set([...known, ...(isRecord(record) ? Object.keys(record) : [])])].sort();
  const [top, name, field, sub, ...rest] = segments;

  if (!allowed(TOP_LEVEL_KEYS, raw).includes(top!)) throw configKeyError(dottedPath, `unknown key "${top}"`, allowed(TOP_LEVEL_KEYS, raw));
  if (name === undefined) return;

  if (NAMED_LEAF_MAPS.has(top!)) {
    if (field !== undefined) throw configKeyError(dottedPath, `${top}.<name> is a leaf`, []);
    return;
  }
  if (top === 'ssh_defaults') {
    if (!allowed(SSH_DEFAULT_KEYS, raw.ssh_defaults).includes(name) || field !== undefined) {
      throw configKeyError(dottedPath, `unknown key "${name}" under ssh_defaults`, allowed(SSH_DEFAULT_KEYS, raw.ssh_defaults));
    }
    return;
  }
  if (top === 'servers' || top === 'sources') {
    if (field === undefined) return;
    const entries = raw[top];
    if (!has(entries, name)) {
      const kind = top === 'servers' ? 'server' : 'source';
      throw configKeyError(dottedPath, `no ${kind} named "${name}"`, isRecord(entries) ? Object.keys(entries).sort() : []);
    }
    const entry = (entries as Record<string, unknown>)[name];
    const fields = allowed(top === 'servers' ? SERVER_KEYS : SOURCE_KEYS, entry);
    if (!fields.includes(field)) throw configKeyError(dottedPath, `unknown key "${field}" under ${top}.${name}`, fields);
    if (sub === undefined) return;
    const value = isRecord(entry) ? entry[field] : undefined;
    if (top === 'servers' && (field === 'remote_agents' || field === 'directions' || field === 'agents') && rest.length === 0) return;
    if (top === 'servers' && field === 'skills' && rest.length === 0 && allowed(SERVER_SKILLS_KEYS, value).includes(sub)) return;
    throw configKeyError(
      dottedPath,
      `unknown key "${sub}" under ${top}.${name}.${field}`,
      top === 'servers' && field === 'skills' ? allowed(SERVER_SKILLS_KEYS, value) : []
    );
  }
  if (segments.length > 1 && !has(raw[top!], name)) {
    throw configKeyError(dottedPath, `"${top}" has no key "${name}"`, isRecord(raw[top!]) ? Object.keys(raw[top!] as Record<string, unknown>).sort() : []);
  }
}

export function setConfigValue(
  config: SyncSkillConfig,
  dottedPath: string,
  value: unknown
): SyncSkillConfig {
  const next = structuredClone(config) as unknown as Record<string, unknown>;
  const segments = dottedPath.split('.');
  let cursor: Record<string, unknown> = next;

  for (const segment of segments.slice(0, -1)) {
    const current = cursor[segment];

    if (!isRecord(current)) {
      cursor[segment] = {};
    }

    cursor = cursor[segment] as Record<string, unknown>;
  }

  cursor[segments.at(-1) as string] = value;

  const edited = validateConfig(next);
  // The edit is a copy, and saveConfig looks up what was read by object: without this it would save over another command's change.
  const loaded = loadedConfigText.get(config);
  if (loaded !== undefined) loadedConfigText.set(edited, loaded);
  return edited;
}

export function expandTargetAgents(config: SyncSkillConfig, targets: string[]): string[] {
  const registeredAgents = new Set(Object.keys(config.agents));

  if (targets.includes('*')) {
    return Object.keys(config.agents).sort();
  }

  // Filter to only include agents that are registered in config.agents
  return [...new Set(targets)].filter((agent) => registeredAgents.has(agent)).sort();
}

/**
 * A link target is valid when it is registered in config.agents or is the shared
 * `agents` target (~/.agents/skills), which install links by default without
 * registering it. The linker and doctor must both use this rule.
 */
export function isKnownLinkTarget(target: string, registeredAgents: ReadonlySet<string>): boolean {
  return target === 'agents' || registeredAgents.has(target);
}

export function expandMaterializedTargetAgents(config: SyncSkillConfig, targets: string[]): string[] {
  const registeredAgents = new Set(Object.keys(config.agents));
  const expanded = targets.includes('*')
    ? Object.keys(config.agents)
    : targets.filter((agent) => isKnownLinkTarget(agent, registeredAgents));

  return [...new Set(expanded)].sort();
}

/**
 * Resolve an agent path, expanding ~ to the actual home directory.
 * CRITICAL: Always use this function when accessing agent paths on the filesystem.
 * Using config.agents[x] directly will create a literal ./~/ directory!
 *
 * Tester #586: while a relocated sync dir is active, an absolute agent path is only honoured when it
 * stays inside that runtime. Otherwise the caller's home boundary (--sync-dir's .agent-home) is bypassed
 * and `link add` would write outside it while doctor still called the config healthy.
 *
 * The containment check is lexical: it compares the resolved string against the boundary and does not
 * call realpath(). A symlink inside the boundary whose link target points outside is therefore not caught
 * here -- it would already be the user's own on-disk arrangement, and following it needs a write into an
 * existing directory. The threat this closes is the config value itself naming a path outside the bucket.
 */
export function resolveAgentPath(agentPath: string, homeDir: string): string {
  const resolvedPath = expandAgentPath(agentPath, homeDir);

  // Tester #586: while a relocated sync dir is active, an absolute agent path is only honoured when it
  // stays inside that runtime. Otherwise the caller's home boundary (--sync-dir's .agent-home) is bypassed
  // and `link add` would write outside it while doctor still called the config healthy.
  if (agentContainmentBoundary !== undefined && !isAgentPathContained(resolvedPath, agentContainmentBoundary)) {
    throw new Error(
      `E_AGENT_PATH_ESCAPE: agent path ${JSON.stringify(agentPath)} resolves to ${resolvedPath}, outside the --sync-dir root ${agentContainmentBoundary}. ` +
      'Use a "~/..." path so --sync-dir can relocate it.'
    );
  }

  return resolvedPath;
}

/** Non-throwing counterpart of resolveAgentPath for read-only diagnosis: the resolved path plus whether an
 *  active sync-dir boundary would refuse it. */
export function inspectAgentPath(
  agentPath: string,
  homeDir: string
): { resolvedPath: string; insideBoundary: boolean } {
  const resolvedPath = expandAgentPath(agentPath, homeDir);
  return {
    resolvedPath,
    insideBoundary: agentContainmentBoundary === undefined || isAgentPathContained(resolvedPath, agentContainmentBoundary)
  };
}

function expandAgentPath(agentPath: string, homeDir: string): string {
  if (agentPath.startsWith('~/')) {
    return homeDir + agentPath.slice(1);
  }
  if (agentPath === '~') {
    return homeDir;
  }
  return agentPath;
}

export function getConfiguredServer(config: SyncSkillConfig, name: string): ConfiguredServer {
  const raw = config.servers[name];

  if (raw === undefined) {
    throw new Error(`Server not found: ${name}`);
  }

  if (!isRecord(raw) || typeof raw.host !== 'string') {
    throw new Error(`Server config is invalid: ${name}`);
  }

  // Tester #490: `ssh_defaults` is the machine-wide ssh setting a config migrated from syncskills carries; a server's
  // own port / identity_file overrides it. It used to be read by nothing.
  const defaults = isRecord(config.ssh_defaults) ? config.ssh_defaults : {};
  const port = typeof raw.port === 'number' ? raw.port : typeof defaults.port === 'number' ? defaults.port : undefined;
  const identityFile = typeof raw.identity_file === 'string' ? raw.identity_file
    : typeof defaults.identity_file === 'string' ? defaults.identity_file : undefined;
  return {
    name,
    host: raw.host,
    ...(typeof raw.user === 'string' ? { user: raw.user } : {}),
    ...(port === undefined ? {} : { port }),
    ...(identityFile === undefined ? {} : { identity_file: identityFile }),
    ...(typeof raw.remote_repo === 'string' ? { remote_repo: raw.remote_repo } : {}),
    ...(typeof raw.node_bin === 'string' ? { node_bin: raw.node_bin } : {}),
    ...(typeof raw.connect_timeout_ms === 'number' ? { connect_timeout_ms: raw.connect_timeout_ms } : {}),
    ssh_multiplex: defaults.multiplex !== false && !/^(0|false|no|off)$/i.test(process.env.SYNCSKILL_SSH_MULTIPLEX?.trim() ?? ''),
    remote_agents: isRecord(raw.remote_agents)
      ? Object.fromEntries(
          Object.entries(raw.remote_agents).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        )
      : raw.remote_agents === undefined && isRecord(raw.agents)
        ? Object.fromEntries(
            Object.entries(raw.agents).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          )
        : {}
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConflictResolution(value: unknown): value is ConflictResolution {
  return value === 'manual' || value === 'keep-local' || value === 'keep-remote';
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function normalizeAgents(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }

  const agents: Record<string, string> = {};

  for (const [key, path] of Object.entries(value)) {
    if (typeof path === 'string') {
      agents[key] = path;
    }
  }

  return agents;
}

function normalizeLinks(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, targets]) => [key, normalizeStringArray(targets)])
  );
}

function normalizeProfiles(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(([name]) => name !== '__proto__').map(([name, skills]) => [
      name,
      [...new Set(Array.isArray(skills) ? skills.filter((skill): skill is string => typeof skill === 'string') : [])].sort()
    ])
  );
}

export function getConfigPaths(config: SyncSkillConfig): Array<{ path: string; value: unknown }> {
  const paths: Array<{ path: string; value: unknown }> = [];

  function walk(obj: unknown, currentPath: string): void {
    if (obj === null || typeof obj !== 'object') {
      paths.push({ path: currentPath, value: obj });
      return;
    }

    if (Array.isArray(obj)) {
      paths.push({ path: currentPath, value: obj });
      return;
    }

    for (const [key, value] of Object.entries(obj)) {
      const nextPath = currentPath ? `${currentPath}.${key}` : key;
      walk(value, nextPath);
    }
  }

  walk(config, '');
  return paths.filter(p => p.path !== '');
}
