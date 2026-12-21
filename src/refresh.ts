import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { relative, isAbsolute } from 'node:path';

import { getConfiguredServer, loadConfig, getSyncPaths, type ConfiguredServer } from './config/config.js';
import type { SyncSkillConfig } from './config/types.js';
import { isNotFoundError } from './utils/utils.js';
import { getDiffRows, getStatusRows, reconcileManifest } from './core/conflict.js';
import { escapeTerminalText } from './cli/terminal-text.js';
import {
  createEmptyManifest,
  loadServerManifest,
  refreshLocalManifest,
  setAsideLegacyLocalManifest,
  saveServerManifest,
  setManifestPreview,
  type ManifestDirection,
  type ManifestStatus,
  type ServerManifest
} from './core/manifest.js';
import {
  loadReceiverBackupIfExists,
  mergeRefreshedReceiverBackup,
  saveReceiverBackup,
} from './core/server.js';
import { createTransportRuntime, refreshRemoteManifestFromServer, scanRemoteAgents } from './core/transport.js';
import { buildLocalState, MANAGED_SKILL_RECOVERY, presenceOf, type ManagedSkillFinding } from './core/local-skills.js';

type LocalState = Awaited<ReturnType<typeof buildLocalState>>;
type FindingsForServer = (manifest: ServerManifest) => readonly ManagedSkillFinding[];

export interface RefreshStoredManifestOptions {
  all?: boolean;
  local?: boolean;
  remote?: boolean;
  server?: string;
  now?: string;
  /** Tester #474: false computes the refreshed manifests without writing anything (read-only commands). */
  persist?: boolean;
  localState?: LocalState;
  /** Spec 2026-12-02 §5.3: let an empty remote scan replace manifests that list remote skills. */
  acceptEmpty?: boolean;
  /** #561: called when a server declares no remote agents and the remote has candidate skill dirs (never adopted). */
  onAgentSuggestions?: (server: string, suggestions: AgentSuggestion[]) => void;
  /** #626: remote skill directory names that fail `isValidSkillName`; reported once per server, never adopted. */
  onInvalidSkillNames?: (server: string, names: string[]) => void;
}

export interface AgentSuggestion {
  name: string;
  path: string;
  command: string;
}

/** #561: the usual skill dirs, then the local agent targets under HOME, in remote-home (`~/…`) form. */
const COMMON_AGENT_DIRS: Array<{ name: string; path: string }> = [
  { name: 'claude', path: '~/.claude/skills' },
  { name: 'codex', path: '~/.codex/skills' },
  { name: 'agents', path: '~/.agents/skills' }
];

export function agentDirCandidates(config: SyncSkillConfig, home: string = homedir()): Array<{ name: string; path: string }> {
  const candidates = [...COMMON_AGENT_DIRS];
  for (const [name, path] of Object.entries(config.agents ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
    if (typeof path !== 'string') continue;
    let remotePath: string | null = null;
    if (path === '~' || path.startsWith('~/')) remotePath = path;
    else if (isAbsolute(path)) {
      const rel = relative(home, path);
      if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) remotePath = `~/${rel.split('\\').join('/')}`;
    }
    if (remotePath === null || candidates.some((candidate) => candidate.path === remotePath)) continue;
    candidates.push({ name, path: remotePath });
  }
  return candidates.filter((candidate) => /^[A-Za-z0-9_.-]+$/.test(candidate.name));
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function listTrackedServers(homeDir: string): Promise<string[]> {
  const [configuredServers, storedServers] = await Promise.all([
    listConfiguredServers(homeDir),
    listStoredServers(homeDir)
  ]);

  return [...new Set([...configuredServers, ...storedServers])].sort();
}

export async function loadTrackedManifests(homeDir: string, server?: string): Promise<ServerManifest[]> {
  const servers = await resolveTargetServers(homeDir, server);
  const manifests = await Promise.all(servers.map(async (name) => reconcileManifest(await loadServerManifest(homeDir, name))));

  return manifests.sort((left, right) => left.server.localeCompare(right.server));
}

export function shouldRefreshLocal(options: RefreshStoredManifestOptions): boolean {
  if (options.all === true) {
    return true;
  }

  return options.local === true || options.remote !== true;
}

export function shouldRefreshRemote(options: RefreshStoredManifestOptions): boolean {
  if (options.all === true) {
    return true;
  }

  return options.remote === true;
}

export async function refreshStoredManifests(
  homeDir: string,
  options: RefreshStoredManifestOptions = {}
): Promise<ServerManifest[]> {
  const refreshLocal = shouldRefreshLocal(options);
  const refreshRemote = shouldRefreshRemote(options);
  const updatedAt = options.now ?? new Date().toISOString();
  const persist = options.persist !== false;
  const servers = await resolveTargetServers(homeDir, options.server);
  const manifests: ServerManifest[] = [];

  const config = refreshRemote ? await loadConfig(homeDir) : null;
  // Spec 2026-12-02 §5.1: local truth is the linker's -- managed dirs plus skills resolved through configured sources.
  const localState = refreshLocal ? options.localState ?? await buildLocalState(homeDir, persist) : null;
  const local = localState ? { hashes: localState.hashes, presence: (skill: string) => presenceOf(localState.resolved, skill) } : undefined;

  for (const server of servers) {
    // Spec 2026-12-02 §5.3: only a remote refresh may replace a legacy local manifest; it rebuilds from an empty baseline.
    const base = refreshRemote && persist && await setAsideLegacyLocalManifest(homeDir, server) ? createEmptyManifest(server, updatedAt) : undefined;
    const loaded = refreshLocal
      ? await refreshLocalManifest(homeDir, server, updatedAt, persist, base, local)
      : base ?? await loadServerManifest(homeDir, server);
    let reconciled = reconcileManifest(loaded);

    if (refreshRemote) {
      const configuredServer = getConfiguredServer(config ?? await loadConfig(homeDir), server);
      const runtime = createTransportRuntime();
      const invalidNames = new Set<string>();
      const refreshedRemote = await refreshRemoteManifestFromServer(
        configuredServer,
        runtime,
        reconciled,
        updatedAt,
        { acceptEmpty: options.acceptEmpty, onInvalidNames: (names) => names.forEach((name) => invalidNames.add(name)) }
      );
      if (persist) await saveServerManifest(homeDir, refreshedRemote);

      if (persist && options.server === server) {
        const backup = await saveRefreshedReceiverBackup(homeDir, configuredServer, runtime, updatedAt, agentDirCandidates(config ?? await loadConfig(homeDir)));
        if (backup.suggestions.length > 0) options.onAgentSuggestions?.(server, backup.suggestions);
        backup.invalidSkillNames.forEach((name) => invalidNames.add(name));
      }
      if (invalidNames.size > 0) options.onInvalidSkillNames?.(server, [...invalidNames].sort());

      manifests.push(refreshedRemote);
      continue;
    }

    if (persist) await saveServerManifest(homeDir, reconciled);
    manifests.push(reconciled);
  }

  return manifests.sort((left, right) => left.server.localeCompare(right.server));
}

export interface StatusJsonSkill {
  name: string;
  status: ManifestStatus | 'local-unverifiable';
  action: ManifestDirection;
  local_hash: string | null;
  remote_hash: string | null;
  baseline_hash: string | null;
  recorded_hash: string | null;
  /** Spec 2026-12-02 §5.2: present / missing / ignored / unverifiable, when this run resolved local content. */
  local_presence?: string;
  /** `--no-refresh`: the row is stored state, not re-read this run. */
  unrefreshed?: true;
  /** Spec 2026-12-02 §5.3: the remote entry was not a real directory at the last read. */
  remote_presence?: 'unverifiable';
  local_finding?: ManagedSkillFinding;
}

export interface StatusJsonServer {
  server: string;
  skills: StatusJsonSkill[];
}

export function formatManagedFinding(finding: ManagedSkillFinding): string {
  return `${finding.reason}\t${escapeTerminalText(finding.path)}\t${MANAGED_SKILL_RECOVERY}`;
}

export function formatStatusLines(manifests: ServerManifest[], findings?: FindingsForServer): string[] {
  return manifests.flatMap((manifest) => getStatusRows(manifest, findings?.(manifest)).map((row) =>
    `${row.skill}\t${row.server}\t${row.direction}\t${row.status}${row.local_finding ? `\t${formatManagedFinding(row.local_finding)}` : ''}`
  ));
}

export function buildStatusJson(
  manifests: ServerManifest[],
  options: { unrefreshed?: boolean; diff?: boolean; findings?: FindingsForServer } = {}
): { servers: StatusJsonServer[]; unrefreshed?: true } {
  const unrefreshed = options.unrefreshed === true ? { unrefreshed: true as const } : {};
  const rows = options.diff ? getDiffRows : getStatusRows;
  return {
    servers: manifests.map((manifest) => ({
      server: manifest.server,
      skills: rows(manifest, options.findings?.(manifest)).map((row) => {
        const presence = row.local_finding ? 'unverifiable' : manifest.skills[row.skill]?.local_presence;
        const remotePresence = manifest.skills[row.skill]?.remote_presence;
        return {
          name: row.skill,
          status: row.status,
          action: row.direction,
          local_hash: row.local_hash,
          remote_hash: row.remote_hash,
          baseline_hash: row.recorded_hash,
          recorded_hash: row.recorded_hash,
          ...(presence === undefined ? {} : { local_presence: presence }),
          ...(remotePresence === undefined ? {} : { remote_presence: remotePresence }),
          ...(row.local_finding === undefined ? {} : { local_finding: row.local_finding }),
          ...unrefreshed
        };
      })
    })),
    ...unrefreshed
  };
}

export function formatDiffLines(manifest: ServerManifest, findings?: readonly ManagedSkillFinding[]): string[] {
  return getDiffRows(manifest, findings).map((row) => {
    const blocked = row.status === 'remote-unverifiable' || row.status === 'local-unverifiable';
    return `${row.skill}\t${row.direction}\t${row.local_hash ?? '-'}\t${row.remote_hash ?? '-'}\t${row.recorded_hash ?? '-'}${blocked ? `\t${row.status}` : ''}${row.local_finding ? `\t${formatManagedFinding(row.local_finding)}` : ''}`;
  });
}

/** Tester #474: `readOnly` (status, any --dry-run) refreshes in memory only -- the command reads the refreshed manifests
 * through loadServerManifest's preview and nothing under the sync dir is written. */
export async function autoRefreshManifests(homeDir: string, enabled: boolean, options: { readOnly?: boolean } = {}): Promise<LocalState | undefined> {
  setManifestPreview(homeDir, null);
  if (!enabled) {
    return;
  }

  try {
    const persist = options.readOnly !== true;
    const localState = await buildLocalState(homeDir, persist);
    const manifests = await refreshStoredManifests(homeDir, { local: true, persist, localState });
    if (!persist) setManifestPreview(homeDir, manifests);
    return localState;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`WARNING: auto refresh failed: ${message}`);
  }
}

async function saveRefreshedReceiverBackup(
  homeDir: string,
  server: ConfiguredServer,
  runtime: ReturnType<typeof createTransportRuntime>,
  updatedAt: string,
  candidates: Array<{ name: string; path: string }>
): Promise<{ suggestions: AgentSuggestion[]; invalidSkillNames: string[] }> {
  const previous = await loadReceiverBackupIfExists(homeDir, server.name);
  const scanned = await scanRemoteAgents(server, runtime, { deploy: false, candidates });
  const backup = mergeRefreshedReceiverBackup(previous, server, scanned, updatedAt);
  await saveReceiverBackup(homeDir, backup);
  const invalidSkillNames = scanned.invalid_skill_names ?? [];
  // Suggestions only while the server still links into no agent; they are printed, never merged into the backup.
  if (Object.keys(backup.remote_agents).length > 0) return { suggestions: [], invalidSkillNames };
  return {
    invalidSkillNames,
    suggestions: (scanned.suggested_agents ?? []).map(({ name, path }) => ({
      name,
      path,
      command: `syncskill remote agent add ${server.name} ${name} ${shellSingleQuote(path)}`
    }))
  };
}

async function listConfiguredServers(homeDir: string): Promise<string[]> {
  try {
    return Object.keys((await loadConfig(homeDir)).servers).sort();
  } catch (error) {
    if (isNotFoundError(error)) {
      return [];
    }
    throw error;
  }
}

async function listStoredServers(homeDir: string): Promise<string[]> {
  const { manifestsDir } = getSyncPaths(homeDir);
  // Tester #474: listing does not create the directory (status must write nothing); none yet means no stored manifests.
  let entries;
  try {
    entries = await readdir(manifestsDir, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundError(error)) return [];
    throw error;
  }

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
    .sort();
}

async function resolveTargetServers(homeDir: string, server?: string): Promise<string[]> {
  if (typeof server === 'string') {
    return [server];
  }

  return listTrackedServers(homeDir);
}
