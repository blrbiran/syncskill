import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getConfiguredServer, getSyncPaths, loadConfig, type ConfiguredServer } from '../config/config.js';
import { isNotFoundError } from '../utils/utils.js';
import { probeServerAccess, type ReceiverConfigPayload, type RemoteAgentScanResult, type ServerProbeResult } from './transport.js';

export type ProbeLine = ServerProbeResult;

export interface ReceiverBackup {
  version: 1;
  server: string;
  updated_at: string;
  remote_agents: Record<string, string>;
  links: Record<string, string[]>;
  default_unlisted_links?: 'all';
}

type ReceiverBackupSection = 'remote_agents' | 'links';

const EMPTY_BACKUP_UPDATED_AT = '1970-01-01T00:00:00.000Z';

export function formatServerListLines(names: string[]): string[] {
  return [...names].sort();
}

export function formatServerShowLines(backup: ReceiverBackup): string[] {
  return [
    `version\t${backup.version}`,
    `server\t${backup.server}`,
    `updated_at\t${backup.updated_at}`,
    ...formatRemoteAgentLines(backup),
    ...formatRemoteLinkLines(backup)
  ];
}

export function formatRemoteAgentLines(backup: ReceiverBackup): string[] {
  return Object.entries(backup.remote_agents)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([agent, remotePath]) => `remote_agent\t${agent}\t${remotePath}`);
}

export function formatRemoteLinkLines(backup: ReceiverBackup): string[] {
  return Object.entries(backup.links)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([skill, agents]) => `link\t${skill}\t${[...agents].sort().join(',')}`);
}

export function formatProbeLines(results: ProbeLine[]): string[] {
  return results.map((result) => `${result.check}\t${result.ok ? 'ok' : 'fail'}\t${result.detail}`);
}

export function createEmptyReceiverBackup(server: string): ReceiverBackup {
  return {
    version: 1,
    server,
    updated_at: EMPTY_BACKUP_UPDATED_AT,
    remote_agents: {},
    links: {}
  };
}

export function expandReceiverLinkAgents(backup: ReceiverBackup, skill: string): string[] {
  const targets = backup.links[skill] ?? [];

  if (targets.includes('*')) {
    return Object.keys(backup.remote_agents).sort();
  }

  return [...new Set(targets)].sort();
}

export function snapshotReceiverBackupState(
  backup: ReceiverBackup,
  section: ReceiverBackupSection
): Record<ReceiverBackupSection, Record<string, string> | Record<string, string[]>> {
  return JSON.parse(JSON.stringify({ [section]: backup[section] })) as Record<ReceiverBackupSection, Record<string, string> | Record<string, string[]>>;
}

export function touchReceiverBackup(backup: ReceiverBackup, updatedAt: string): ReceiverBackup {
  backup.updated_at = updatedAt;
  return backup;
}

export async function mutateReceiverBackup(
  homeDir: string,
  server: string,
  mutate: (backup: ReceiverBackup) => boolean | void,
  options: { createIfMissing?: boolean; updatedAt?: string } = {}
): Promise<ReceiverBackup | null> {
  const backup = options.createIfMissing === false
    ? await loadReceiverBackupIfExists(homeDir, server)
    : await loadReceiverBackup(homeDir, server);

  if (backup === null) {
    return null;
  }

  const changed = mutate(backup);
  if (changed === false) {
    return backup;
  }

  touchReceiverBackup(backup, options.updatedAt ?? new Date().toISOString());
  await saveReceiverBackup(homeDir, backup);
  return backup;
}

export function buildReceiverConfigPayload(
  server: ConfiguredServer,
  backup: ReceiverBackup | null
): ReceiverConfigPayload {
  if (backup === null) {
    return { remote_agents: server.remote_agents };
  }

  return {
    remote_agents: backup.remote_agents,
    links: backup.links
  };
}

function normalizeReceiverBackupLinks(links: Record<string, string[]>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(links)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([skill, agents]) => [skill, agents.includes('*') ? ['*'] : [...new Set(agents)].sort()])
  );
}

export function mergeConfiguredLinksIntoReceiverBackup(
  backup: ReceiverBackup,
  configuredLinks: Record<string, string[]>,
  includedSkills: string[],
  updatedAt: string,
  seedEmptyTargets = false
): ReceiverBackup {
  const nextLinks = Object.fromEntries(Object.entries(backup.links).map(([skill, agents]) => [skill, [...agents]]));
  let changed = false;

  for (const skill of [...new Set(includedSkills)].sort()) {
    if (skill in nextLinks) {
      continue;
    }

    if (!Object.hasOwn(configuredLinks, skill)) continue;

    // An explicitly configured skill can have no compatible targets. Keep its empty entry so the
    // first push still sends a link matrix and does not activate the receiver's all-agent default.
    const configuredTargets = configuredLinks[skill];
    const seededTargets = configuredTargets.includes('*')
      ? ['*']
      : [...new Set(configuredTargets.filter((agent) => Object.hasOwn(backup.remote_agents, agent)))].sort();
    if (seededTargets.length === 0 && !seedEmptyTargets) continue;
    nextLinks[skill] = seededTargets;
    changed = true;
  }

  if (!changed) {
    return backup;
  }

  return {
    ...backup,
    updated_at: updatedAt,
    links: normalizeReceiverBackupLinks(nextLinks)
  };
}

export function mergeRefreshedReceiverBackup(
  previous: ReceiverBackup | null,
  server: ConfiguredServer,
  scanned: RemoteAgentScanResult,
  updatedAt: string
): ReceiverBackup {
  const backup: ReceiverBackup = previous === null
    ? createEmptyReceiverBackup(server.name)
    : {
        ...previous,
        version: 1,
        server: previous.server,
        updated_at: previous.updated_at,
        remote_agents: { ...previous.remote_agents },
        links: Object.fromEntries(Object.entries(previous.links).map(([skill, agents]) => [skill, [...agents]]))
      };

  backup.server = server.name;
  backup.updated_at = updatedAt;

  const discoveredAgents = scanned.discovered_agents.length > 0
    ? scanned.discovered_agents.map(({ name, path }) => [name, path] as const)
    : previous === null
      ? Object.entries(server.remote_agents)
      : [];

  for (const [name, path] of discoveredAgents) {
    backup.remote_agents[name] = path;
  }

  for (const agent of scanned.discovered_agents) {
    for (const skill of agent.symlinked_skills) {
      const currentTargets = backup.links[skill] ?? [];
      backup.links[skill] = currentTargets.includes('*')
        ? ['*']
        : [...new Set([...currentTargets, agent.name])].sort();
    }

    for (const skill of agent.directory_skills) {
      backup.links[skill] ??= [];
    }
  }

  for (const skill of scanned.remote_only_skills) {
    backup.links[skill] ??= [];
  }

  backup.remote_agents = Object.fromEntries(
    Object.entries(backup.remote_agents).sort(([left], [right]) => left.localeCompare(right))
  );
  backup.links = normalizeReceiverBackupLinks(backup.links);

  return backup;
}

export async function listServers(homeDir: string): Promise<string[]> {
  return Object.keys((await loadConfig(homeDir)).servers).sort();
}

export async function showServer(homeDir: string, name: string): Promise<ReceiverBackup> {
  return loadReceiverBackup(homeDir, name);
}

export async function loadReceiverBackup(homeDir: string, server: string): Promise<ReceiverBackup> {
  return (await loadReceiverBackupIfExists(homeDir, server)) ?? createEmptyReceiverBackup(server);
}

export async function loadReceiverBackupIfExists(homeDir: string, server: string): Promise<ReceiverBackup | null> {
  try {
    const raw = await readFile(getReceiverBackupFile(homeDir, server), 'utf8');
    return validateReceiverBackup(server, JSON.parse(raw));
  } catch (error) {
    if (isNotFoundError(error)) {
      return null;
    }

    throw error;
  }
}

export async function saveReceiverBackup(homeDir: string, backup: ReceiverBackup): Promise<void> {
  const receiversDir = getReceiversDir(homeDir);
  const filePath = getReceiverBackupFile(homeDir, backup.server);
  const tempPath = `${filePath}.tmp`;

  await mkdir(receiversDir, { recursive: true });
  await writeFile(tempPath, JSON.stringify(backup, null, 2) + '\n', 'utf8');
  await rename(tempPath, filePath);
}

export async function probeServer(homeDir: string, name: string): Promise<ProbeLine[]> {
  return probeServerAccess(getConfiguredServer(await loadConfig(homeDir), name));
}

function getReceiversDir(homeDir: string): string {
  return join(getSyncPaths(homeDir).syncDir, 'receivers');
}

function getReceiverBackupFile(homeDir: string, server: string): string {
  return join(getReceiversDir(homeDir), `${server}.json`);
}

function validateReceiverBackup(server: string, value: unknown): ReceiverBackup {
  if (!isRecord(value)) {
    return createEmptyReceiverBackup(server);
  }

  return {
    version: 1,
    server: typeof value.server === 'string' ? value.server : server,
    updated_at: typeof value.updated_at === 'string' ? value.updated_at : EMPTY_BACKUP_UPDATED_AT,
    remote_agents: normalizeStringRecord(value.remote_agents),
    links: normalizeLinks(value.links),
    ...(value.default_unlisted_links === 'all' ? { default_unlisted_links: 'all' as const } : {})
  };
}

function normalizeStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  );
}

function normalizeLinks(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, agents]) => [key, normalizeStringArray(agents)])
  );
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
