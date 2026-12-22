import { cp, lstat, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { getConfiguredServer, getSyncPaths, isAgentPathContained, loadConfig, type ConfiguredServer, type ConflictResolution } from '../config/config.js';
import type { SyncSkillConfig } from '../config/types.js';
import { buildSkillsRegistry, readableGitMarker } from '../source.js';
import { applyResolution, keepLocalRefusal, reconcileManifest } from './conflict.js';
import {
  applyRemoteSnapshot,
  collectRemoteHistoryEntries,
  finalizePulledSkills,
  finalizePushedSkills,
  hashSkillDirectory,
  isGitMetadata,
  isRepresentableGitEntry,
  loadManifestHistory,
  loadServerManifest,
  readStoredManifestUpdatedAt,
  rerecordInSync,
  saveManifestHistory,
  saveServerManifest,
  type ManifestHistoryEntry,
  type ManifestSkillState,
  type ServerManifest
} from './manifest.js';
import { confirm, select } from '@inquirer/prompts';
import {
  assertRemoteManifestCurrent,
  assertScanNotEmpty,
  createTransportRuntime,
  deleteRemoteSkills,
  deployReceiver,
  scanRemoteSkills,
  pullSkillDirectories,
  finishPush,
  pushManifest,
  pushSkillDirectories,
  receiverNeedsUpdate,
  withTimeout,
  type TransportRuntime
} from './transport.js';
import { buildReceiverConfigPayload, createEmptyReceiverBackup, loadReceiverBackupIfExists, mergeConfiguredLinksIntoReceiverBackup, saveReceiverBackup } from './server.js';
import { backupSkillBeforePull } from '../utils/backup.js';
import { isNotFoundError } from '../utils/utils.js';
import { isValidSkillName } from './skill-name.js';
import { printText } from '../cli/output.js';
import { buildLocalState, hasReadableSkillFile, isSourceBacked, managedSkillFindingMessage, MANAGED_GIT_METADATA, MANAGED_SKILL_RECOVERY, presenceOf, verifyGitSkill, type ManagedSkillFinding, type ResolvedLocalSkills } from './local-skills.js';
import { escapeTerminalText } from '../cli/terminal-text.js';
import { planPush } from './push-plan.js';

interface CrossServerWinner {
  server: string;
  hash: string;
  usable: boolean;
}

interface CrossServerPushChoices {
  winners: ReadonlyMap<string, CrossServerWinner>;
  losersByServer: Record<string, string[]>;
}

export interface SyncEngineOptions {
  crossServerPushChoices?: CrossServerPushChoices;
  runtime?: TransportRuntime;
  now?: string;
  dryRun?: boolean;
  /** #620: with dryRun, read the remote disk once (read-only `scan-skills`) instead of the cache. */
  remoteRead?: boolean;
  noRefresh?: boolean;
  yes?: boolean;
  noInteractive?: boolean;
  yesDestructive?: boolean;
  json?: boolean;
  timeout?: number;
  pullBackup?: boolean;
  onConflict?: 'keep-local' | 'keep-remote' | 'skip' | 'abort';
  onDeletion?: 'keep-local' | 'delete' | 'prompt';
  crossServerPolicy?: string;
  skipPullSkillsByServer?: Record<string, string[]>;
  preferLocalSkillsByServer?: Record<string, string[]>;
}

type ResolvedCrossServerPolicy = 'first-wins' | 'last-wins' | 'abort' | 'prompt' | { type: 'server'; server: string };

interface CrossServerConflict {
  skill: string;
  servers: string[];
}

function createSyncEngineError(code: 'E_CONFLICT' | 'E_SERVER_NOT_FOUND' | 'E_REMOTE_NOT_FOUND' | 'E_NEEDS_INPUT' | 'E_USAGE', message: string): Error {
  return new Error(`${code}: ${message}`);
}

/**
 * Issue 406: `--timeout <seconds>` bounds one server's remote phase. The subprocess is not killed
 * (withTimeout's documented semantics): the CLI reports and releases, and ssh/rsync finish or die on
 * their own.
 */
async function withServerTimeout<T>(
  serverName: string,
  options: SyncEngineOptions,
  work: () => Promise<T>
): Promise<T> {
  const seconds = options.timeout;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return work();
  }
  return withTimeout(work(), seconds * 1000, `sync with ${serverName}`);
}

export interface PushResult {
  server: string;
  pushed_skills: string[];
  skipped_skills: string[];
  conflicted_skills: string[];
  manifest: ServerManifest;
  /**
   * Tester #449: the remote skills this push deleted (or, under --dry-run, WOULD delete). `pull` already reported its
   * counterpart; without this a `--json` consumer could not tell that a push removed anything.
   */
  deleted_skills?: string[];
  /** Tester #449: reasons a person should read before trusting the plan (`no-skills-configured`, ...). Tester #477: a
   * stable `code` and its prose `detail` are separate fields, so a script matches the code and a person reads the detail. */
  warnings?: PushWarning[];
  /** Spec 2026-12-02 §5.4 (#623): skills whose transfer failed; the others were still pushed. Exit 5 when non-empty. */
  failed?: PushFailure[];
  remote_state?: RemoteStateNote;
  remote_links_deferred?: true;
}

/** Spec 2026-12-02 §5.3: read-only output says where its remote state came from. */
export interface RemoteStateNote {
  /** #620: `remote` when `--remote` read the remote disk in this command. */
  source: 'cache' | 'remote';
  as_of: string | null;
  /** #620: `--remote` was asked for but the read failed; the cache was used instead. */
  fallback?: { code: string; reason: string };
  /** Canonical stored manifest for an unconfigured server: cached, not a refresh target. */
  historical?: true;
}

export interface PushFailure {
  skill: string;
  code: string;
  message: string;
}

export interface PushWarning {
  code:
    | 'no-skills-configured'
    | 'included-not-local'
    | 'remote-state-unknown'
    | 'remote-links-deferred'
    | 'direction-pull'
    | 'receiver-backup-missing'
    | 'no-remote-agents'
    | 'local-presence-unverifiable'
    | typeof MANAGED_GIT_METADATA
    | 'source-ignored-kept'
    | 'pull-source-backed'
    | 'pull-target-unsafe'
    | 'pull-git-checkout-kept'
    | 'local-skill-vanished'
    | 'remote-unverifiable'
    | 'cross-server-winner-unverified'
    | 'destructive-not-confirmed'
    | 'keep-local-no-local-content'
    | 'remote-changed-kept'
    | 'skill-name-invalid';
  detail: string;
  path?: string;
}

/**
 * Tester #449: the three states of `servers.<name>.skills.include` — `unset` (fall back to the link matrix), `empty`
 * (the person configured "no skills" — NOT a licence to delete every remote skill), `list`.
 */
export type IncludeState = { kind: 'unset' } | { kind: 'empty' } | { kind: 'list'; skills: Set<string> };

export interface PullBackupRecord {
  skill: string;
  server: string;
  backup_path: string;
  size_bytes: number;
}

export interface PullResult {
  server: string;
  preview?: { pulled: string[]; deleted: string[]; added: number; modified: number; keptLocal: number };
  pulled_skills: string[];
  deleted_skills?: string[];
  skipped_skills: string[];
  conflicted_skills: string[];
  backups?: PullBackupRecord[];
  manifest: ServerManifest;
  /** Spec 2026-12-02 §5.4: `pull-source-backed` -- a source-backed skill pull left untouched (R8). */
  warnings?: PushWarning[];
  remote_state?: RemoteStateNote;
}

export interface SyncStepResult {
  server: string;
  direction: 'pull' | 'push';
  skills: string[];
  conflicted_skills: string[];
}

export interface SyncResult {
  server: string;
  pull: PullResult;
  push: PushResult;
}

function resolveSingleServerConflictPolicy(
  configuredPolicy: ConflictResolution,
  override?: SyncEngineOptions['onConflict']
): ConflictResolution {
  if (override === 'keep-local') {
    return 'keep-local';
  }

  if (override === 'keep-remote') {
    return 'keep-remote';
  }

  if (override === 'skip' || override === 'abort') {
    return 'manual';
  }

  return configuredPolicy;
}

function resolvePullBackupEnabled(
  config: Awaited<ReturnType<typeof loadConfig>>,
  options: SyncEngineOptions
): boolean {
  if (typeof options.pullBackup === 'boolean') {
    return options.pullBackup;
  }

  if (process.env.SYNCSKILL_PULL_BACKUP === '0') {
    return false;
  }

  if (process.env.SYNCSKILL_PULL_BACKUP === '1') {
    return true;
  }

  if (typeof config.pull_backup === 'boolean') {
    return config.pull_backup;
  }

  return true;
}

async function lstatOptional(path: string) {
  return lstat(path).catch((error: unknown) => {
    if (isNotFoundError(error)) return null;
    throw error;
  });
}

async function checkedManagedTarget(homeDir: string, skill: string, resolved: ResolvedLocalSkills, syncRoot: string | null): Promise<string | null> {
  if (!syncRoot || !/^[a-zA-Z0-9_-]+$/.test(skill)) return null;
  const { syncDir, skillsDir } = getSyncPaths(homeDir);
  try {
    if (await realpath(syncDir) !== syncRoot) return null;
    const root = join(syncRoot, basename(skillsDir));
    const parent = await lstatOptional(skillsDir);
    if (parent && (!parent.isDirectory() || await realpath(skillsDir) !== root)) return null;
    if ([...resolved.gitCheckouts].some((checkout) => isAgentPathContained(root, checkout) || isAgentPathContained(checkout, root))) return null;
    const target = join(root, skill);
    const entry = await lstatOptional(target);
    if (entry && (!entry.isDirectory() || await realpath(target) !== target)) return null;
    return join(skillsDir, skill);
  } catch {
    return null;
  }
}

async function getDirectorySize(path: string): Promise<number> {
  const entry = await stat(path);
  if (entry.isFile()) {
    return entry.size;
  }

  if (!entry.isDirectory()) {
    return 0;
  }

  const entries = await readdir(path, { withFileTypes: true });
  let total = 0;

  for (const child of entries) {
    if (!child.isFile() && !child.isDirectory()) {
      continue;
    }

    total += await getDirectorySize(join(path, child.name));
  }

  return total;
}

async function backupPullTargets(
  homeDir: string,
  serverName: string,
  skills: string[],
  targets: Map<string, string>
): Promise<PullBackupRecord[]> {
  const backups: PullBackupRecord[] = [];

  for (const skill of uniqueSorted(skills)) {
    const targetPath = targets.get(skill)!;
    if (!(await lstatOptional(targetPath))) {
      continue;
    }

    const backupPath = await backupSkillBeforePull({
      homeDir,
      skillName: skill,
      skillPath: targetPath
    });

    backups.push({
      skill,
      server: serverName,
      backup_path: backupPath,
      size_bytes: await getDirectorySize(backupPath)
    });
  }

  return backups;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function mergeSkillMaps(
  left?: Record<string, string[]>,
  right?: Record<string, string[]>
): Record<string, string[]> | undefined {
  const merged = new Map<string, string[]>();

  for (const [server, skills] of Object.entries(left ?? {})) {
    merged.set(server, [...skills]);
  }

  for (const [server, skills] of Object.entries(right ?? {})) {
    merged.set(server, uniqueSorted([...(merged.get(server) ?? []), ...skills]));
  }

  return merged.size > 0 ? Object.fromEntries(merged) : undefined;
}

function parseCrossServerPolicy(
  config: Awaited<ReturnType<typeof loadConfig>>,
  policy: string | undefined,
  yes: boolean | undefined
): ResolvedCrossServerPolicy {
  if (!policy || policy.length === 0) {
    return yes ? 'abort' : 'prompt';
  }

  if (policy === 'first-wins' || policy === 'last-wins' || policy === 'abort' || policy === 'prompt') {
    return policy;
  }

  if (!policy.startsWith('server:')) {
    throw createSyncEngineError('E_REMOTE_NOT_FOUND', `Remote not found: ${policy}. Use server:${policy}`);
  }

  const server = policy.slice('server:'.length);
  if (!server || !(server in config.servers)) {
    throw createSyncEngineError('E_REMOTE_NOT_FOUND', `Remote not found: ${server}`);
  }

  return { type: 'server', server };
}

function detectCrossServerConflicts(
  manifests: Array<{ server: string; manifest: ServerManifest }>,
  targetServers: string[]
): CrossServerConflict[] {
  const bySkill = new Map<string, Array<{ server: string; hash: string }>>();

  for (const { server, manifest } of manifests) {
    for (const [skill, state] of Object.entries(manifest.skills)) {
      if (state.remote_presence === 'unverifiable' || typeof state.remote_hash !== 'string') {
        continue;
      }

      const entries = bySkill.get(skill) ?? [];
      entries.push({ server, hash: state.remote_hash });
      bySkill.set(skill, entries);
    }
  }

  return [...bySkill.entries()]
    .map(([skill, entries]) => {
      const distinctHashes = new Set(entries.map((entry) => entry.hash));
      if (entries.length < 2 || distinctHashes.size < 2) {
        return null;
      }

      return {
        skill,
        servers: targetServers.filter((server) => entries.some((entry) => entry.server === server))
      } satisfies CrossServerConflict;
    })
    .filter((value): value is CrossServerConflict => value !== null)
    .sort((left, right) => left.skill.localeCompare(right.skill));
}

async function chooseConflictWinner(
  conflict: CrossServerConflict,
  policy: ResolvedCrossServerPolicy,
  options: SyncEngineOptions
): Promise<string> {
  if (policy === 'abort') {
    throw createSyncEngineError(
      'E_CONFLICT',
      `Cross-server conflict for skill ${conflict.skill}: ${conflict.servers.join(', ')}`
    );
  }

  if (policy === 'first-wins') {
    return conflict.servers[0] as string;
  }

  if (policy === 'last-wins') {
    return conflict.servers[conflict.servers.length - 1] as string;
  }

  if (typeof policy === 'object') {
    if (!conflict.servers.includes(policy.server)) {
      throw createSyncEngineError(
        'E_CONFLICT',
        `Cross-server conflict for skill ${conflict.skill} does not include selected server ${policy.server}`
      );
    }

    return policy.server;
  }

  if (options.noInteractive) {
    throw createSyncEngineError('E_NEEDS_INPUT', `Cross-server conflict for skill ${conflict.skill} requires a winner`);
  }

  try {
    return await select({
      message: `Choose which server wins for skill "${conflict.skill}"`,
      choices: [
        ...conflict.servers.map((server) => ({ name: server, value: server })),
        { name: 'Abort', value: '__abort__' }
      ]
    }).then((value) => {
      if (value === '__abort__') {
        throw createSyncEngineError(
          'E_CONFLICT',
          `Cross-server conflict for skill ${conflict.skill}: ${conflict.servers.join(', ')}`
        );
      }

      return value;
    });
  } catch (error) {
    if (error instanceof Error && /^E_(CONFLICT|NEEDS_INPUT):/.test(error.message)) {
      throw error;
    }

    throw createSyncEngineError('E_NEEDS_INPUT', `Cross-server conflict for skill ${conflict.skill} requires a winner`);
  }
}

async function planCrossServerResolution(
  homeDir: string,
  targetServers: string[],
  options: SyncEngineOptions
): Promise<{
  skipPullSkillsByServer?: Record<string, string[]>;
  preferLocalSkillsByServer?: Record<string, string[]>;
  winnerBySkill?: Map<string, CrossServerWinner>;
}> {
  if (targetServers.length < 2) {
    return {};
  }

  const config = await loadConfig(homeDir);
  const policy = parseCrossServerPolicy(config, options.crossServerPolicy, options.yes);
  const runtime = options.runtime ?? createTransportRuntime();
  const manifests: Array<{ server: string; manifest: ServerManifest }> = [];

  for (const serverName of targetServers) {
    const server = getConfiguredServer(config, serverName);
    const updated = await prepareManifest(homeDir, server, runtime, options.now, options.dryRun === true, options.remoteRead === true);
    manifests.push({ server: serverName, manifest: updated.manifest });
  }

  const conflicts = detectCrossServerConflicts(manifests, targetServers);
  if (conflicts.length === 0) {
    return {};
  }
  const skipPullSkillsByServer = new Map<string, string[]>();
  const preferLocalSkillsByServer = new Map<string, string[]>();
  const preflightByServer = new Map(manifests.map(({ server, manifest }) => [server, manifest]));
  const winnerBySkill = new Map<string, CrossServerWinner>();

  for (const conflict of conflicts) {
    const winner = await chooseConflictWinner(conflict, policy, options);
    const hash = preflightByServer.get(winner)?.skills[conflict.skill]?.remote_hash;
    if (typeof hash === 'string') winnerBySkill.set(conflict.skill, { server: winner, hash, usable: false });

    for (const server of conflict.servers) {
      if (server === winner) {
        continue;
      }

      skipPullSkillsByServer.set(server, uniqueSorted([...(skipPullSkillsByServer.get(server) ?? []), conflict.skill]));
      preferLocalSkillsByServer.set(server, uniqueSorted([...(preferLocalSkillsByServer.get(server) ?? []), conflict.skill]));
    }
  }

  return {
    skipPullSkillsByServer: skipPullSkillsByServer.size > 0 ? Object.fromEntries(skipPullSkillsByServer) : undefined,
    preferLocalSkillsByServer: preferLocalSkillsByServer.size > 0 ? Object.fromEntries(preferLocalSkillsByServer) : undefined,
    winnerBySkill
  };
}

export async function pushToServers(homeDir: string, servers?: string[], options: SyncEngineOptions = {}): Promise<PushResult[]> {
  const config = await loadConfig(homeDir);
  const targetServers = resolveTargetServers(config, servers);
  const results: PushResult[] = [];
  for (const serverName of targetServers) {
    results.push(await withServerTimeout(serverName, options, () => pushToServer(homeDir, serverName, options, config)));
  }
  return results;
}

async function pushToServer(
  homeDir: string,
  serverName: string,
  options: SyncEngineOptions,
  config: SyncSkillConfig
): Promise<PushResult> {
  const runtime = options.runtime ?? createTransportRuntime();
  const configuredConflictPolicy = resolveSingleServerConflictPolicy(config.conflict_resolution, options.onConflict);

  {
    const server = getConfiguredServer(config, serverName);
    const includeState = includeStateOf(config, serverName);
    const preserveRemoteSkills = includeState.kind === 'unset';
    const pushSet = includeState.kind === 'list' ? includeState.skills : includeState.kind === 'unset' ? null : new Set<string>();
    const direction = directionOf(config, serverName);
    const inPushSet = (skill: string): boolean => pushSet === null || pushSet.has(skill);
    const includeWarnings: PushWarning[] = [
      ...invalidIncludeWarnings(config, serverName),
      ...includeState.kind === 'empty'
        ? [{ code: 'no-skills-configured' as const, detail: 'this server\'s skills.include is empty; nothing is carried to it (and that alone deletes nothing)' }]
        : includeState.kind === 'unset'
          ? [{ code: 'no-skills-configured' as const, detail: 'skills.include is not set and no links are configured. Local skills can still be uploaded. Push will not remove remote skills.' }]
          : []
    ];
    const updated = await prepareManifest(homeDir, server, runtime, options.now, options.dryRun === true, options.remoteRead === true);
    const managedBlocks = managedFindingsForServer(config, updated.manifest, updated.resolved.managedFindings, includeState);
    includeWarnings.push(...managedBlocks.map(managedFindingWarning));
    const blockedPushSkills = options.crossServerPushChoices
      ? crossServerPushBlocks(serverName, options.crossServerPushChoices, updated.manifest, updated.remoteUnreadable)
      : undefined;
    const included = (skill: string): boolean => inPushSet(skill) && direction(skill) !== 'pull' && !blockedPushSkills?.has(skill);
    const savedReceiverBackup = await loadReceiverBackupIfExists(homeDir, serverName);
    const deferRemoteLinks = updated.resolved.managedFindings.size > 0;
    if (deferRemoteLinks) {
      includeWarnings.push({
        code: 'remote-links-deferred',
        detail: `Remote agent links and their configuration on ${serverName} ${options.dryRun ? 'would be' : 'were'} left unchanged to protect managed copies with Git metadata: ${[...updated.resolved.managedFindings.keys()].join(', ')}. Inspect and preserve the local copies before retrying.`
      });
    }
    let receiverBackup = savedReceiverBackup;
    if (!savedReceiverBackup && options.dryRun) {
      includeWarnings.push({
        code: 'receiver-backup-missing',
        detail: 'This dry-run is not constrained by the receiver link matrix; a first push may push fewer skills.'
      });
    }
    if (!deferRemoteLinks && receiverBackup) {
      const mergedBackup = mergeConfiguredLinksIntoReceiverBackup(
        receiverBackup,
        config.links,
        getIncludedServerSkills(config, serverName),
        options.now ?? new Date().toISOString(),
        receiverBackup.default_unlisted_links === 'all'
      );
      if (mergedBackup !== receiverBackup) {
        // Tester #474: a dry run uses the merged links in memory and writes nothing locally.
        if (options.dryRun !== true) await saveReceiverBackup(homeDir, mergedBackup);
        receiverBackup = mergedBackup;
      }
    } else if (!deferRemoteLinks) {
      const initialBackup = createEmptyReceiverBackup(serverName);
      initialBackup.remote_agents = { ...server.remote_agents };
      const seededBackup = mergeConfiguredLinksIntoReceiverBackup(
        initialBackup,
        config.links,
        getIncludedServerSkills(config, serverName),
        options.now ?? new Date().toISOString(),
        true
      );
      if (seededBackup !== initialBackup) {
        // Only empty targets activated the matrix: retain the receiver's previous default for other skills.
        if (Object.values(seededBackup.links).every((targets) => targets.length === 0)) {
          seededBackup.default_unlisted_links = 'all';
        }
        if (options.dryRun !== true) await saveReceiverBackup(homeDir, seededBackup);
        receiverBackup = seededBackup;
      }
    }
    const receiverConfig = buildReceiverConfigPayload(server, receiverBackup);
    if (receiverBackup?.default_unlisted_links === 'all') {
      const defaults = Object.fromEntries(Object.keys(updated.manifest.skills).map((skill) => [skill, ['*']]));
      receiverConfig.links = { ...defaults, ...receiverBackup.links };
    }
    // Issue 561: the receiver links skills only into the agents it is told about; with none it copies and links nothing.
    if (Object.keys(receiverConfig.remote_agents).length === 0) {
      includeWarnings.push({
        code: 'no-remote-agents',
        detail: `${serverName} declares no remote agents, so skills are copied but linked into no agent; declare one with \`syncskill remote agent add ${serverName} <name> <path>\` (\`syncskill refresh ${serverName} --remote\` lists the usual skill directories that exist on the server)`
      });
    }
    if (updated.remoteUnknown) includeWarnings.push({ code: 'remote-state-unknown', detail: `no syncskill receiver on ${serverName}; a dry run does not install one` });
    includeWarnings.push(...invalidRemoteNameWarnings(serverName, updated.remoteInvalidNames), ...remoteUnverifiableWarnings(updated.remoteUnreadable));
    if (blockedPushSkills) {
      for (const skill of blockedPushSkills) {
        includeWarnings.push({ code: 'cross-server-winner-unverified', detail: skill });
      }
    }
    const manifest = await applyConflictPolicy(updated.manifest, configuredConflictPolicy, updated.updatedAt, updated.resolved,
      options.preferLocalSkillsByServer?.[serverName] ?? [], includeWarnings, blockedPushSkills);
    // Tester #490: a skill this push would carry but the server pins `pull` is named, not silently left out.
    includeWarnings.push(...Object.keys(manifest.skills).filter((skill) => inPushSet(skill) && direction(skill) === 'pull').sort()
      .map((skill) => ({ code: 'direction-pull' as const, detail: skill })));

    const conflictedSkills = listSkillsByDirection(manifest, 'conflict').filter(included);
    const pullSkills = listSkillsByDirection(manifest, 'pull').filter(included);

    if (options.onConflict === 'abort' && conflictedSkills.length > 0) {
      throw createSyncEngineError('E_CONFLICT', `Content conflict on ${serverName}: ${conflictedSkills.join(', ')}`);
    }

    // Print warnings for skills that have remote changes (tester #477: not into --json's stdout)
    if (options.json !== true) {
      for (const skill of pullSkills) {
        console.log(`  Skipping ${skill}: remote has changes. Use \`syncskill pull\` to update local.`);
      }
    }

    const useLiveScan = options.dryRun !== true || updated.remoteState?.source === 'remote';
    const remoteSkills = useLiveScan ? updated.remoteListing : uniqueSorted([
      ...Object.entries(updated.previousManifest.skills)
        .filter(([, state]) => state.remote_hash !== null)
        .map(([skill]) => skill),
      ...Object.keys(savedReceiverBackup?.links ?? {})
    ]);
    const pushPlan = planPush({
      manifest,
      sourcesComplete: updated.resolved.sourcesComplete,
      unreadableSources: updated.resolved.unreadableSources,
      included,
      includeState,
      preserveRemoteSkills,
      remoteSkills,
      remoteUnreadable: updated.remoteUnreadable,
      keep: (skill) => direction(skill) === 'pull' || blockedPushSkills?.has(skill) === true,
      preserveObservedEdit: (skill) => {
        const recordedHash = updated.previousManifest.skills[skill]?.recorded_hash;
        const observedHash = updated.observedRemoteHashes?.[skill];
        return recordedHash != null && observedHash != null && recordedHash !== observedHash;
      }
    });
    includeWarnings.push(...pushPlan.warnings);

    if (options.dryRun) {
      const plan: PushResult = {
        server: serverName,
        pushed_skills: pushPlan.content,
        skipped_skills: uniqueSorted([
          ...pullSkills,
          ...updated.remoteUnreadable,
          ...managedBlocks.map(({ name }) => name),
          ...(blockedPushSkills ?? []),
          ...(options.onConflict === 'skip' ? conflictedSkills : [])
        ]),
        conflicted_skills: conflictedSkills,
        manifest,
        deleted_skills: pushPlan.deletions,
        ...(includeWarnings.length === 0 ? {} : { warnings: includeWarnings }),
        ...(deferRemoteLinks ? { remote_links_deferred: true as const } : {}),
        ...(updated.remoteState ? { remote_state: updated.remoteState } : {})
      };
      if (options.json !== true) {
        for (const line of formatPushPlan(plan)) printText('log', line);
      }
      return plan;
    }

    // #623: a directory that vanished since the plan is skipped by name, and one skill's transport failure is recorded
    // while the rest are still sent; rsync is never pointed at a missing source.
    const transfers: Array<{ skill: string; sourceDir: string }> = [];
    const stagingFailures: Array<{ skill: string; error: unknown }> = [];
    let stagingRoot: string | undefined;
    let transferred: Awaited<ReturnType<typeof pushSkillDirectories>>;
    try {
      for (const skill of pushPlan.content) {
        const source = updated.resolved.skills.get(skill);
        if (source?.origin !== 'git') {
          if (!source || !(await stat(source.path).then((entry) => entry.isDirectory(), () => false))) {
            includeWarnings.push({ code: 'local-skill-vanished', detail: skill });
            continue;
          }
          transfers.push({ skill, sourceDir: source.path });
          continue;
        }
        try {
          if (!/^[a-zA-Z0-9_-]+$/.test(skill) || !await verifyGitSkill(source)) {
            throw new Error('E_SKILL_PATH_INVALID: Git skill no longer matches its discovered checkout');
          }
          stagingRoot ??= await mkdtemp(join(tmpdir(), 'syncskill-git-push-'));
          const sourceDir = join(stagingRoot, skill);
          await cp(source.path, sourceDir, {
            recursive: true, verbatimSymlinks: true, filter: (path) => {
              const name = basename(path);
              if (isGitMetadata(name)) return false;
              if (!isRepresentableGitEntry(name, dirname(path) === source.path)) throw new Error('E_SKILL_PATH_INVALID: Git payload contains an unsupported filename');
              return true;
            }
          });
          if (!await readableGitMarker(sourceDir) || await hashSkillDirectory(sourceDir) !== source.hash) {
            throw new Error('E_SKILL_PATH_INVALID: Git skill content changed since planning');
          }
          transfers.push({ skill, sourceDir });
        } catch (error) {
          stagingFailures.push({ skill, error });
        }
      }
      transferred = await pushSkillDirectories(server, transfers, runtime);
    } finally {
      if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true });
    }
    const pushedSkills = transferred.pushed;
    for (const skill of transferred.vanished) includeWarnings.push({ code: 'local-skill-vanished', detail: skill });
    const failed: PushFailure[] = [...stagingFailures, ...transferred.failed].map(({ skill, error }) => {
      const message = error instanceof Error ? error.message : String(error);
      const code = /^(E_[A-Z_]+):\s*/.exec(message);
      return { skill, code: code?.[1] ?? 'E_REMOTE_TRANSPORT', message: code ? message.slice(code[0].length) : message };
    });

    // Remote skills not in local config (issue 404), and local deletions to carry. Tester #449: an explicitly empty
    // include authorises no deletion -- it says the server carries no skills, not that whatever is on it should go.
    const orphanSkills = pushPlan.deletions;
    let deletedSkills: string[] = [];

    if (orphanSkills.length > 0 && !options.dryRun) {
      if (options.json !== true) {
        console.log(`\nRemote skills to remove (no longer in local config):`);
        for (const skill of orphanSkills) {
          console.log(`  - ${skill}`);
        }
      }

      cleanupEnsureAllowed(updated.previousManifest, serverName, orphanSkills, options);
      if (options.json !== true) cleanupRiskWarning(updated.previousManifest, serverName, orphanSkills);

      let shouldDelete = cleanupShouldDelete(options);
      if (!shouldDelete && cleanupShouldPrompt(options)) {
        const prompt = cleanupPromptConfig(updated.previousManifest, serverName, orphanSkills);
        try {
          shouldDelete = await confirm(prompt);
        } catch {
          shouldDelete = false;
        }
      } else if (cleanupShouldSkipPrompt(options)) {
        shouldDelete = false;
      }

      if (shouldDelete) {
        await deleteRemoteSkills(server, orphanSkills, runtime);
        deletedSkills = [...orphanSkills];
        if (options.json !== true) console.log(`  Removed ${orphanSkills.length} remote skill(s)`);
      } else {
        if (options.json === true) {
          includeWarnings.push({
            code: 'destructive-not-confirmed',
            detail: `Kept ${orphanSkills.join(', ')} on ${serverName}; unattended remote cleanup requires -y and --yes-destructive`
          });
        } else {
          console.log(cleanupSkippedMessage(updated.previousManifest, serverName, orphanSkills));
        }
      }
    }

    const observedManifest = rerecordInSync(manifest, updated.observedRemoteHashes, blockedPushSkills);
    const finalizedManifest = finalizeDeletedSkills(finalizePushedSkills(observedManifest, pushedSkills, updated.updatedAt), deletedSkills, updated.updatedAt);
    // The receiver applies the whole link matrix; only the manifest can be published without touching protected links.
    if (deferRemoteLinks) await pushManifest(server, finalizedManifest, runtime);
    else await finishPush(server, runtime, finalizedManifest, receiverConfig, { preserveRemoteSkills });
    await persistManifestState(homeDir, updated.previousManifest, finalizedManifest, updated.updatedAt);

    return {
      server: server.name,
      pushed_skills: pushedSkills,
      deleted_skills: deletedSkills,
      ...(includeWarnings.length === 0 ? {} : { warnings: includeWarnings }),
      ...(failed.length === 0 ? {} : { failed }),
      ...(deferRemoteLinks ? { remote_links_deferred: true as const } : {}),
      skipped_skills: uniqueSorted([
        ...pullSkills,
        ...updated.remoteUnreadable,
        ...managedBlocks.map(({ name }) => name),
        ...(blockedPushSkills ?? []),
        ...(options.onConflict === 'skip' ? conflictedSkills : [])
      ]),
      conflicted_skills: conflictedSkills,
      manifest: finalizedManifest
    };
  }
}

export async function pullFromServer(homeDir: string, serverName: string, options: SyncEngineOptions = {}): Promise<PullResult> {
  return withServerTimeout(serverName, options, () => pullFromServerWork(homeDir, serverName, options));
}

async function pullFromServerWork(homeDir: string, serverName: string, options: SyncEngineOptions = {}): Promise<PullResult> {
  const config = await loadConfig(homeDir);
  const server = getConfiguredServer(config, serverName);
  const runtime = options.runtime ?? createTransportRuntime();
  const updated = await prepareManifest(homeDir, server, runtime, options.now, options.dryRun === true, options.remoteRead === true);
  if (updated.remoteUnknown && options.json !== true) console.log(`  warning: remote-state-unknown: no syncskill receiver on ${serverName}; a dry run does not install one`);
  const managedBlocks = managedFindingsForServer(config, updated.manifest, updated.resolved.managedFindings);
  const pullWarnings = [
    ...invalidRemoteNameWarnings(serverName, updated.remoteInvalidNames),
    ...remoteUnverifiableWarnings(updated.remoteUnreadable),
    ...managedBlocks.map(managedFindingWarning)
  ];
  const policy = resolveSingleServerConflictPolicy(config.conflict_resolution, options.onConflict);
  const skippedCrossServerSkills = new Set(options.skipPullSkillsByServer?.[serverName] ?? []);
  let manifest = await applyConflictPolicy(
    updated.manifest,
    policy,
    updated.updatedAt,
    updated.resolved,
    options.preferLocalSkillsByServer?.[serverName] ?? [],
    pullWarnings,
    skippedCrossServerSkills
  );

  const conflictedSkills = listSkillsByDirection(manifest, 'conflict').filter((skill) => !skippedCrossServerSkills.has(skill));
  if (options.onConflict === 'abort' && conflictedSkills.length > 0) {
    throw createSyncEngineError('E_CONFLICT', `Content conflict on ${serverName}: ${conflictedSkills.join(', ')}`);
  }

  const skippedConflictSkills = options.onConflict === 'skip' ? conflictedSkills : [];
  const reportedConflicts = options.onConflict === 'skip' ? [] : conflictedSkills;
  const direction = directionOf(config, serverName);
  const directionSkipped = new Set<string>();
  const emptyRecovery = (skill: string) => {
    const state = manifest.skills[skill];
    return updated.resolved.emptyManaged.has(skill) && !updated.resolved.skills.has(skill) &&
      state?.remote_presence !== 'unverifiable' && state?.local_presence !== 'unverifiable' &&
      state?.remote_hash != null && (state.direction === 'pull' || policy === 'keep-remote');
  };
  const emptyDestination = (skill: string) => updated.resolved.emptyManaged.has(skill) && !updated.resolved.skills.has(skill);
  const canWriteEmptyDestination = (skill: string, target: string) => !emptyDestination(skill) ||
    (emptyRecovery(skill) && readdir(target).then((entries) => entries.length === 0, () => false));
  const unverifiedPulls = Object.entries(manifest.skills).flatMap(([skill, state]) =>
    state.remote_presence !== 'unverifiable' && state.local_presence === 'unverifiable' &&
      !updated.resolved.managedFindings.has(skill) && state.remote_hash !== null && state.remote_hash !== state.recorded_hash ? [skill] : []);

  const selectedPullSkills = uniqueSorted([
    ...listSkillsByDirection(manifest, 'pull'),
    ...[...updated.resolved.emptyManaged].filter(emptyRecovery),
    ...unverifiedPulls
  ]).filter(
    (skill) => {
      const selected = !skippedCrossServerSkills.has(skill) && !skippedConflictSkills.includes(skill);
      if (selected && direction(skill) === 'push') directionSkipped.add(skill);
      return selected && direction(skill) !== 'push';
    }
  );
  // Spec 2026-12-02 §5.4 / R8: pull never writes, deletes or resolves toward the remote at a path in a person's own
  // source directory. The gate sits after conflict resolution, so --on-conflict=keep-remote and an earlier
  // `resolve --take remote` reach it as ordinary pulls; the row keeps the state it had before this run's policy.
  const registry = await buildSkillsRegistry(homeDir);
  const syncRoot = await realpath(getSyncPaths(homeDir).syncDir).catch(() => null);
  const targets = new Map<string, string>();
  const blocked: string[] = [];
  for (const skill of selectedPullSkills) {
    const entry = Object.hasOwn(registry.skills, skill) ? registry.skills[skill] : undefined;
    const deletion = isRemoteDeletionState(manifest.skills[skill]);
    let code: PushWarning['code'];
    if (manifest.skills[skill]?.local_presence === 'unverifiable') {
      code = 'local-presence-unverifiable';
    } else if (isSourceBacked(updated.resolved, skill, homeDir, entry?.type === 'git' ? undefined : entry?.path)) {
      code = 'pull-source-backed';
    } else if (deletion && updated.resolved.mayHaveGitFallback(skill)) {
      code = 'pull-git-checkout-kept';
    } else {
      const target = await checkedManagedTarget(homeDir, skill, updated.resolved, syncRoot);
      const unresolved = updated.resolved.unresolved.has(skill) && (deletion || !updated.resolved.skills.has(skill));
      if (target && !unresolved && await canWriteEmptyDestination(skill, target)) {
        targets.set(skill, target);
        continue;
      }
      code = 'pull-target-unsafe';
    }
    blocked.push(skill);
    pullWarnings.push({ code, detail: skill });
    const before = updated.manifest.skills[skill];
    if (before) manifest.skills[skill] = before;
  }
  const pulledSkillsForExecution = [...targets.keys()];
  const remoteDeletionCandidates = pulledSkillsForExecution.filter((skill) => isRemoteDeletionState(manifest.skills[skill]));
  const pulledContentSkills = pulledSkillsForExecution.filter((skill) => !remoteDeletionCandidates.includes(skill));
  const { deleteSkills: deletedSkillsForExecution, keepLocalSkills: keptLocalDeletionSkills } = await resolvePullDeletionActions(
    serverName,
    remoteDeletionCandidates,
    options
  );
  const skippedResultSkills = uniqueSorted([
    ...[...skippedCrossServerSkills],
    ...skippedConflictSkills,
    ...[...directionSkipped],
    ...updated.remoteUnreadable,
    ...managedBlocks.map(({ name }) => name),
    ...blocked
  ]);


  if (options.dryRun) {
    const isNew = (skill: string) => Boolean(manifest.skills[skill].remote_hash && !manifest.skills[skill].local_hash);
    const added = pulledContentSkills.filter(isNew).length;
    const preview = {
      pulled: pulledContentSkills,
      deleted: deletedSkillsForExecution,
      added,
      modified: pulledContentSkills.length - added,
      keptLocal: keptLocalDeletionSkills.length
    };
    if (options.json !== true) {
      console.log(`\n[dry-run] pull from ${serverName}:\n`);
      if (updated.remoteState) console.log(formatRemoteStateNote(serverName, updated.remoteState));

      for (const skill of preview.pulled) {
        console.log(isNew(skill) ? `  + ${skill} (new)` : `  ~ ${skill} (modified)`);
      }
      for (const skill of preview.deleted) {
        console.log(`  - ${skill} (deleted)`);
      }

      for (const skill of keptLocalDeletionSkills) {
        console.log(`  = ${skill} (kept local)`);
      }

      for (const skill of reportedConflicts) {
        console.log(`  ! ${skill} (conflict)`);
      }

      if (
        pulledContentSkills.length === 0 &&
        deletedSkillsForExecution.length === 0 &&
        keptLocalDeletionSkills.length === 0 &&
        reportedConflicts.length === 0
      ) {
        console.log('  (no changes)');
      } else {
        const parts: string[] = [];
        if (preview.added > 0) parts.push(`${preview.added} added`);
        if (preview.modified > 0) parts.push(`${preview.modified} modified`);
        if (preview.deleted.length > 0) parts.push(`${preview.deleted.length} deleted`);
        if (preview.keptLocal > 0) parts.push(`${preview.keptLocal} kept local`);
        if (reportedConflicts.length > 0) parts.push(`${reportedConflicts.length} conflict(s)`);

        const skillCount =
          pulledContentSkills.length + deletedSkillsForExecution.length + keptLocalDeletionSkills.length + reportedConflicts.length;
        console.log(`\nSummary: ${skillCount} skill(s), ${parts.join(', ')}`);
      }
    }

    return {
      server: serverName,
      preview,
      pulled_skills: [],
      deleted_skills: [],
      skipped_skills: uniqueSorted([
        ...keptLocalDeletionSkills,
        ...skippedResultSkills
      ]),
      conflicted_skills: reportedConflicts,
      backups: [],
      manifest,
      ...(pullWarnings.length === 0 ? {} : { warnings: pullWarnings }),
      ...(updated.remoteState ? { remote_state: updated.remoteState } : {})
    };
  }

  const assertTargets = async (skills: string[]): Promise<void> => {
    for (const skill of skills) {
      const target = await checkedManagedTarget(homeDir, skill, updated.resolved, syncRoot);
      if (!target || target !== targets.get(skill) || !await canWriteEmptyDestination(skill, target)) {
        throw new Error(`E_SKILL_PATH_INVALID: pull target for ${skill} changed after planning`);
      }
    }
  };
  const affectedSkills = [...pulledContentSkills, ...deletedSkillsForExecution];
  await assertTargets(affectedSkills);
  const backups = resolvePullBackupEnabled(config, options)
    ? await backupPullTargets(homeDir, serverName, affectedSkills, targets)
    : [];

  if (pulledContentSkills.length > 0) {
    await assertTargets(pulledContentSkills);
    const pullTransfers = pulledContentSkills.map((skill) => ({ skill, targetDir: targets.get(skill)! }));
    const transferred = await pullSkillDirectories(server, pullTransfers, runtime);
    if (transferred.failed.length > 0) throw transferred.failed[0].error;
  }

  for (const skill of deletedSkillsForExecution) {
    await assertTargets([skill]);
    await rm(targets.get(skill)!, { recursive: true, force: true });
  }

  const localHashes = pulledContentSkills.length === 0 && deletedSkillsForExecution.length === 0 ? {} : (await buildLocalState(homeDir)).hashes;
  const observedManifest = rerecordInSync(manifest, updated.observedRemoteHashes, skippedCrossServerSkills);
  const refreshedManifest = reconcileManifest({
    ...observedManifest,
    skills: Object.fromEntries(
      Object.entries(observedManifest.skills).map(([skill, state]) => [
        skill,
        pulledContentSkills.includes(skill)
          ? {
              ...state,
              local_hash: localHashes[skill] ?? state.local_hash
            }
          : deletedSkillsForExecution.includes(skill)
            ? {
                ...state,
                local_hash: localHashes[skill] ?? null
              }
            : state
      ])
    )
  });
  let finalizedManifest = finalizePulledSkills(refreshedManifest, pulledContentSkills, updated.updatedAt);
  finalizedManifest = detachKeptLocalDeletionSkills(finalizedManifest, keptLocalDeletionSkills, updated.updatedAt);
  finalizedManifest = finalizePulledDeletionSkills(finalizedManifest, deletedSkillsForExecution, updated.updatedAt);

  await persistManifestState(homeDir, updated.previousManifest, finalizedManifest, updated.updatedAt);

  return {
    server: server.name,
    pulled_skills: pulledContentSkills,
    deleted_skills: deletedSkillsForExecution,
    skipped_skills: uniqueSorted([
      ...keptLocalDeletionSkills,
      ...skippedResultSkills
    ]),
    conflicted_skills: reportedConflicts,
    backups,
    manifest: finalizedManifest,
    ...(pullWarnings.length === 0 ? {} : { warnings: pullWarnings })
  };
}

export async function pullFromServers(homeDir: string, servers?: string[], options: SyncEngineOptions = {}): Promise<PullResult[]> {
  const config = await loadConfig(homeDir);
  const targetServers = resolveTargetServers(config, servers);
  const planned = await planCrossServerResolution(homeDir, targetServers, options);
  const resolvedOptions: SyncEngineOptions = {
    ...options,
    skipPullSkillsByServer: mergeSkillMaps(options.skipPullSkillsByServer, planned.skipPullSkillsByServer),
    preferLocalSkillsByServer: mergeSkillMaps(options.preferLocalSkillsByServer, planned.preferLocalSkillsByServer)
  };
  const results: PullResult[] = [];

  for (const serverName of targetServers) {
    results.push(await pullFromServer(homeDir, serverName, resolvedOptions));
  }

  return results;
}

export async function syncServers(homeDir: string, servers?: string[], options: SyncEngineOptions = {}): Promise<SyncResult[]> {
  const config = await loadConfig(homeDir);
  const targetServers = resolveTargetServers(config, servers);
  const planned = await planCrossServerResolution(homeDir, targetServers, options);
  const resolvedOptions: SyncEngineOptions = {
    ...options,
    skipPullSkillsByServer: mergeSkillMaps(options.skipPullSkillsByServer, planned.skipPullSkillsByServer),
    preferLocalSkillsByServer: mergeSkillMaps(options.preferLocalSkillsByServer, planned.preferLocalSkillsByServer)
  };
  const pulls: PullResult[] = [];

  for (const serverName of targetServers) {
    pulls.push(await pullFromServer(homeDir, serverName, resolvedOptions));
  }

  const crossServerPushChoices = planned.winnerBySkill && planned.preferLocalSkillsByServer
    ? bindCrossServerPushChoices(planned.winnerBySkill, planned.preferLocalSkillsByServer, pulls)
    : undefined;
  const pushes = await pushToServers(homeDir, targetServers, { ...resolvedOptions, crossServerPushChoices });

  return targetServers.map((serverName) => {
    const pull = pulls.find((result) => result.server === serverName);
    const push = pushes.find((result) => result.server === serverName);

    if (!pull || !push) {
      throw new Error(`Missing sync result for server: ${serverName}`);
    }

    const oncePerServer = ({ code }: PushWarning) => code === 'skill-name-invalid' || code === 'remote-unverifiable';
    const warningKey = ({ code, detail }: PushWarning) => `${code}:${detail}`;
    const reported = new Set((pull.warnings ?? []).filter(oncePerServer).map(warningKey));
    const pushWarnings = push.warnings?.filter((warning) => !oncePerServer(warning) || !reported.has(warningKey(warning)));
    return {
      server: serverName,
      pull,
      push: pushWarnings === undefined ? push : { ...push, warnings: pushWarnings }
    };
  });
}

function bindCrossServerPushChoices(
  winners: ReadonlyMap<string, CrossServerWinner>,
  losersByServer: Record<string, string[]>,
  pulls: PullResult[]
): CrossServerPushChoices {
  const byServer = new Map(pulls.map((pull) => [pull.server, { pull, materialized: new Set(pull.pulled_skills) }]));
  for (const [skill, winner] of winners) {
    const result = byServer.get(winner.server);
    const state = result?.pull.manifest.skills[skill];
    winner.usable = state?.remote_presence !== 'unverifiable' && state?.remote_hash === winner.hash &&
      (result?.materialized.has(skill) === true || (state.local_presence === 'present' && state.local_hash === winner.hash));
  }
  return { winners, losersByServer };
}

function crossServerPushBlocks(
  server: string,
  choices: CrossServerPushChoices,
  manifest: ServerManifest,
  remoteUnreadable: string[]
): Set<string> {
  for (const skill of remoteUnreadable) {
    const winner = choices.winners.get(skill);
    if (winner?.server === server) winner.usable = false;
  }
  const blocked = new Set<string>();
  const proposed = Object.hasOwn(choices.losersByServer, server) ? choices.losersByServer[server] : [];
  for (const skill of proposed) {
    const winner = choices.winners.get(skill);
    const state = manifest.skills[skill];
    if (!winner?.usable || state?.local_presence !== 'present' || state.local_hash !== winner.hash) blocked.add(skill);
  }
  return blocked;
}

async function prepareManifest(
  homeDir: string,
  server: ConfiguredServer,
  runtime: TransportRuntime,
  now?: string,
  readOnly = false,
  remoteRead = false,
  localState?: Awaited<ReturnType<typeof buildLocalState>>
): Promise<{
  previousManifest: ServerManifest;
  manifest: ServerManifest;
  updatedAt: string;
  remoteUnknown: boolean;
  resolved: ResolvedLocalSkills;
  remoteUnreadable: string[];
  observedRemoteHashes: Readonly<Record<string, string>> | undefined;
  /** #626: names the remote listed that fail `isValidSkillName`; excluded from every set below. */
  remoteInvalidNames: string[];
  /** Orca #644 (spec 2026-12-08-push-round-trips-design.md M2): the names `ls` of the skills dir would list, from this command's scan. */
  remoteListing: string[];
  remoteState?: RemoteStateNote;
}> {
  const updatedAt = now ?? new Date().toISOString();
  const previousManifest = await loadServerManifest(homeDir, server.name);
  const { hashes: localHashes, resolved } = localState ?? await buildLocalState(homeDir, !readOnly);
  // Spec 2026-12-02 §5.3 (#620): a non-read-only command takes remote_hash from the remote disk in this command; the
  // manifest is only the baseline. A read-only one stays SSH-free and says its remote state is the cache.
  const cachedHashes = Object.fromEntries(
    Object.entries(previousManifest.skills).map(([skill, state]) => [skill, state.remote_hash]).filter((entry): entry is [string, string] => entry[1] !== null)
  );
  const preview = readOnly && remoteRead ? await previewRemoteState(server, runtime, previousManifest) : null;
  const scan = readOnly ? preview?.scan ?? null : await fetchRemoteState(server, runtime, previousManifest);
  const remoteUnreadable = scan?.unreadable ?? Object.keys(previousManifest.skills)
    .filter((skill) => previousManifest.skills[skill]?.remote_presence === 'unverifiable');
  const remoteUnreadableSet = scan ? new Set(remoteUnreadable) : null;
  const remoteHashes = !scan ? cachedHashes : remoteUnreadable.length === 0 ? scan.remoteHashes : {
    ...scan.remoteHashes,
    ...Object.fromEntries(remoteUnreadable.flatMap((skill) => Object.hasOwn(cachedHashes, skill) ? [[skill, cachedHashes[skill]]] : []))
  };
  const remoteManifest = { skills: remoteHashes };
  const remoteUnknown = false;
  const nextManifest = reconcileManifest({
    ...applyRemoteSnapshot(
      {
        ...previousManifest,
        updated_at: updatedAt,
        skills: Object.fromEntries(
          [...new Set([...Object.keys(previousManifest.skills), ...Object.keys(localHashes), ...Object.keys(remoteManifest.skills), ...remoteUnreadable])]
            .sort()
            .map((skill) => [
              skill,
              {
                ...(Object.hasOwn(previousManifest.skills, skill) ? previousManifest.skills[skill] : {
                  local_hash: null,
                  remote_hash: null,
                  recorded_hash: null,
                  direction: 'skip' as const,
                  status: 'in-sync' as const
                }),
                local_hash: Object.hasOwn(localHashes, skill) ? localHashes[skill] : null,
                local_presence: presenceOf(resolved, skill)
              }
            ])
            .map(([skill, state]) => {
              if (!remoteUnreadableSet) return [skill, state];
              const { remote_presence: _previous, ...rest } = state as ManifestSkillState;
              return [skill, remoteUnreadableSet.has(skill as string) ? { ...rest, remote_presence: 'unverifiable' as const } : rest];
            })
        )
      },
      remoteHashes,
      updatedAt
    )
  });

  return {
    previousManifest,
    manifest: nextManifest,
    updatedAt,
    remoteUnknown,
    resolved,
    remoteUnreadable,
    observedRemoteHashes: scan?.remoteHashes,
    remoteInvalidNames: scan?.invalidNames ?? [],
    // The receiver's scan walks the names `ls` lists (a directory is hashed, anything else is unreadable).
    remoteListing: scan ? [...new Set([...Object.keys(scan.remoteHashes), ...scan.unreadable])].sort() : [],
    ...(readOnly
      ? {
          remoteState: preview?.scan
            ? { source: 'remote' as const, as_of: updatedAt }
            : { source: 'cache' as const, as_of: await readStoredManifestUpdatedAt(homeDir, server.name), ...(preview?.fallback ? { fallback: preview.fallback } : {}) }
        }
      : {})
  };
}

/**
 * #620: `--remote` on a read-only command. One `scan-skills` and nothing else: no receiver deploy, no mkdir. A receiver
 * that is missing or not this CLI's is not asked (its scan may mean something else), and a failed read falls back to the
 * cache with the reason. A legacy or empty remote throws as the real run would, since the real run would stop there too.
 */
async function previewRemoteState(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  localManifest: ServerManifest
): Promise<{ scan?: { remoteHashes: Record<string, string>; unreadable: string[]; invalidNames: string[] }; fallback?: { code: string; reason: string } }> {
  try {
    if (await receiverNeedsUpdate(server, runtime, { throwOnTransport: true })) {
      return { fallback: { code: 'E_RECEIVER_UNSUPPORTED', reason: `the receiver on ${server.name} is missing or older than this CLI; run \`syncskill remote upgrade ${server.name}\` to install it (a preview writes nothing on the remote)` } };
    }
    const scan = await scanRemoteSkills(server, runtime);
    assertRemoteManifestCurrent(server, scan.manifestVersion);
    assertScanNotEmpty(server, scan, localManifest);
    return { scan: { remoteHashes: scan.remoteHashes, unreadable: scan.unreadable, invalidNames: scan.invalidNames } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const match = /^(E_[A-Z_]+):\s*(.*)$/s.exec(message);
    if (match?.[1] === 'E_REMOTE_MANIFEST_LEGACY' || match?.[1] === 'E_REMOTE_SCAN_EMPTY') throw error;
    return { fallback: { code: match?.[1] ?? 'E_REMOTE_TRANSPORT', reason: (match?.[2] ?? message).split('\n')[0]!.slice(0, 300) } };
  }
}

/** Spec 2026-12-02 §5.3: one `scan-skills` per command, after the receiver redeploy; both guards run before any write. */
async function fetchRemoteState(server: ConfiguredServer, runtime: TransportRuntime, localManifest: ServerManifest): Promise<{ remoteHashes: Record<string, string>; unreadable: string[]; invalidNames: string[] }> {
  await deployReceiver(server, runtime, null);
  const scan = await scanRemoteSkills(server, runtime);
  assertRemoteManifestCurrent(server, scan.manifestVersion);
  assertScanNotEmpty(server, scan, localManifest);
  return { remoteHashes: scan.remoteHashes, unreadable: scan.unreadable, invalidNames: scan.invalidNames };
}

async function applyConflictPolicy(
  manifest: ServerManifest,
  policy: ConflictResolution,
  updatedAt: string,
  resolved: ResolvedLocalSkills,
  preferredLocal: string[],
  warnings: PushWarning[],
  blocked?: ReadonlySet<string>
): Promise<ServerManifest> {
  let current = reconcileManifest(manifest);
  const preferred = new Set(preferredLocal);
  for (const [skill, state] of Object.entries(current.skills)) {
    if (state.direction !== 'conflict' || blocked?.has(skill)) continue;
    if (policy === 'keep-remote') {
      current = applyResolution(current, skill, 'remote', updatedAt);
    } else if (policy === 'keep-local' || preferred.has(skill)) {
      if (state.local_hash === null || !(await hasReadableSkillFile(resolved, skill))) {
        warnings.push({ code: 'keep-local-no-local-content', detail: keepLocalRefusal(skill, manifest.server) });
        continue;
      }
      current = applyResolution(current, skill, 'local', updatedAt);
    }
  }
  return current;
}

function resolveDeletionPolicy(policy: SyncEngineOptions['onDeletion']): 'keep-local' | 'delete' | 'prompt' {
  return policy ?? 'keep-local';
}

function requiresDestructiveApproval(options: SyncEngineOptions): boolean {
  return options.yes === true || options.noInteractive === true || options.json === true;
}

function listNoBaselineRemoteSkills(previousManifest: ServerManifest, orphanSkills: string[]): string[] {
  return orphanSkills.filter((skill) => previousManifest.skills[skill]?.recorded_hash == null);
}

function formatNoBaselineWarning(serverName: string, skills: string[]): string {
  return `W_NO_BASELINE_RISK: ${serverName} remote-only skills would be deleted without a baseline: ${skills.join(', ')}`;
}

function cleanupEnsureAllowed(
  previousManifest: ServerManifest,
  serverName: string,
  orphanSkills: string[],
  options: SyncEngineOptions
): void {
  const riskySkills = listNoBaselineRemoteSkills(previousManifest, orphanSkills);
  if (riskySkills.length === 0) {
    return;
  }

  if (requiresDestructiveApproval(options) && options.yesDestructive !== true) {
    throw createSyncEngineError(
      'E_USAGE',
      `Push to ${serverName} would delete remote skills without a baseline: ${riskySkills.join(', ')}. ${cleanupUsageHint()}`
    );
  }
}

function cleanupRiskWarning(previousManifest: ServerManifest, serverName: string, orphanSkills: string[]): void {
  const riskySkills = listNoBaselineRemoteSkills(previousManifest, orphanSkills);
  if (riskySkills.length > 0) {
    console.log(formatNoBaselineWarning(serverName, riskySkills));
  }
}

function cleanupPromptConfig(
  previousManifest: ServerManifest,
  serverName: string,
  orphanSkills: string[]
): { message: string; default: boolean } {
  const riskySkills = listNoBaselineRemoteSkills(previousManifest, orphanSkills);
  if (riskySkills.length === 0) {
    return {
      message: `Remove ${orphanSkills.length} remote skill(s)?`,
      default: false
    };
  }

  return {
    message: `No baseline exists for ${riskySkills.join(', ')} on ${serverName}. Remove ${orphanSkills.length} remote skill(s)?`,
    default: false
  };
}

function cleanupSkippedMessage(_previousManifest: ServerManifest, _serverName: string, _orphanSkills: string[]): string {
  return '  Skipped remote cleanup';
}

function cleanupShouldDelete(options: SyncEngineOptions): boolean {
  return options.yes === true && options.yesDestructive === true;
}

function cleanupShouldSkipPrompt(options: SyncEngineOptions): boolean {
  return options.yes === false || (requiresDestructiveApproval(options) && !cleanupShouldDelete(options));
}

function cleanupShouldPrompt(options: SyncEngineOptions): boolean {
  return options.yes !== true && options.yes !== false && options.noInteractive !== true && options.json !== true;
}

function cleanupUsageHint(): string {
  return 'Re-run with -y and --yes-destructive to allow remote cleanup';
}

function isRemoteDeletionState(state: ManifestSkillState | undefined): boolean {
  return state !== undefined && state.remote_hash === null && state.recorded_hash !== null && state.local_hash === state.recorded_hash;
}

async function resolvePullDeletionActions(
  serverName: string,
  deletionCandidates: string[],
  options: SyncEngineOptions
): Promise<{ deleteSkills: string[]; keepLocalSkills: string[] }> {
  if (deletionCandidates.length === 0) {
    return { deleteSkills: [], keepLocalSkills: [] };
  }

  const policy = resolveDeletionPolicy(options.onDeletion);
  if (policy === 'delete') {
    return { deleteSkills: deletionCandidates, keepLocalSkills: [] };
  }

  if (policy === 'keep-local') {
    return { deleteSkills: [], keepLocalSkills: deletionCandidates };
  }

  if (options.noInteractive) {
    throw createSyncEngineError('E_NEEDS_INPUT', `Remote deletion on ${serverName} requires a decision`);
  }

  const deleteSkills: string[] = [];
  const keepLocalSkills: string[] = [];

  for (const skill of deletionCandidates) {
    let shouldDelete = false;

    try {
      shouldDelete = await confirm({
        message: `Delete local skill "${skill}" removed from ${serverName}?`,
        default: false
      });
    } catch {
      shouldDelete = false;
    }

    if (shouldDelete) {
      deleteSkills.push(skill);
    } else {
      keepLocalSkills.push(skill);
    }
  }

  return { deleteSkills, keepLocalSkills };
}

function detachKeptLocalDeletionSkills(manifest: ServerManifest, skills: string[], updatedAt: string): ServerManifest {
  if (skills.length === 0) {
    return manifest;
  }

  return reconcileManifest({
    ...manifest,
    updated_at: updatedAt,
    skills: { ...manifest.skills }
  });
}

function finalizePulledDeletionSkills(manifest: ServerManifest, skills: string[], updatedAt: string): ServerManifest {
  return reconcileManifest({
    ...manifest,
    updated_at: updatedAt,
    skills: Object.fromEntries(
      Object.entries(manifest.skills).map(([skill, state]) => {
        if (!skills.includes(skill)) {
          return [skill, state];
        }

        return [
          skill,
          {
            ...state,
            local_hash: null,
            remote_hash: null,
            recorded_hash: null
          }
        ];
      })
    )
  });
}

function listSkillsByDirection(manifest: ServerManifest, direction: 'push' | 'pull' | 'skip' | 'conflict'): string[] {
  return Object.entries(reconcileManifest(manifest).skills)
    .filter(([, state]) => state.direction === direction)
    .map(([skill]) => skill)
    .sort();
}

async function persistManifestState(
  homeDir: string,
  previousManifest: ServerManifest,
  nextManifest: ServerManifest,
  updatedAt: string
): Promise<void> {
  const history = await loadManifestHistory(homeDir);
  history.entries.push(...collectRemoteHistoryEntries(previousManifest, nextManifest, updatedAt), ...collectRecordedHistoryEntries(previousManifest, nextManifest, updatedAt));
  await saveServerManifest(homeDir, nextManifest);
  await saveManifestHistory(homeDir, history);
}

function collectRecordedHistoryEntries(
  previous: ServerManifest,
  next: ServerManifest,
  updatedAt: string
): ManifestHistoryEntry[] {
  const skills = [...new Set([...Object.keys(previous.skills), ...Object.keys(next.skills)])].sort();

  return skills.flatMap((skill) => {
    const before = previous.skills[skill]?.recorded_hash ?? null;
    const after = next.skills[skill]?.recorded_hash ?? null;

    if (before === after) {
      return [];
    }

    return [
      {
        skill,
        server: next.server,
        old_hash: before,
        new_hash: after,
        direction: 'remote',
        updated_at: updatedAt
      }
    ];
  });
}

function resolveTargetServers(
  config: Awaited<ReturnType<typeof loadConfig>>,
  servers?: string[]
): string[] {
  return servers === undefined || servers.length === 0 ? Object.keys(config.servers) : [...new Set(servers)];
}

/**
 * #626: the include boundary. String entries that fail `isValidSkillName` are set aside (and warned about once per
 * command) instead of reaching a name or path; `null` when the server declares no include array.
 */
function readServerInclude(config: SyncSkillConfig, serverName: string): { skills: string[]; invalid: string[] } | null {
  const serverRecord = config.servers[serverName] as Record<string, unknown> | undefined;
  const serverSkills = serverRecord?.skills as { include?: unknown } | undefined;
  if (!Array.isArray(serverSkills?.include)) return null;
  const entries = [...new Set(serverSkills.include.filter((skill): skill is string => typeof skill === 'string'))].sort();
  return { skills: entries.filter(isValidSkillName), invalid: entries.filter((skill) => !isValidSkillName(skill)) };
}

function getIncludedServerSkills(config: SyncSkillConfig, serverName: string): string[] {
  return readServerInclude(config, serverName)?.skills ?? Object.keys(config.links).filter(isValidSkillName).sort();
}

/**
 * Issue 404: the skills a server is served. An explicit `servers.<name>.skills.include` wins; without
 * one the link matrix (`config.links` keys) is the set. A config that declares neither names no subset at all: the
 * push carries every local skill, but nothing is authorised to remove anything from the remote (tester #480 --
 * "absent" is not "empty"). `null` means no limit.
 */
function invalidIncludeWarnings(config: SyncSkillConfig, serverName: string): PushWarning[] {
  const invalid = readServerInclude(config, serverName)?.invalid ?? [];
  return invalid.length === 0 ? [] : [{
    code: 'skill-name-invalid',
    detail: `servers.${serverName}.skills.include has ${invalid.length} entr${invalid.length === 1 ? 'y' : 'ies'} that ${invalid.length === 1 ? 'is' : 'are'} not a valid skill name and ${invalid.length === 1 ? 'was' : 'were'} ignored: ${invalid.map((skill) => `"${skill}"`).join(', ')}`
  }];
}

export function managedFindingsForServer(
  config: SyncSkillConfig,
  manifest: ServerManifest,
  findings: ReadonlyMap<string, ManagedSkillFinding>,
  include = includeStateOf(config, manifest.server)
): ManagedSkillFinding[] {
  return [...findings.values()].filter(({ name }) => Object.hasOwn(manifest.skills, name) ||
    include.kind === 'unset' || (include.kind === 'list' && include.skills.has(name)));
}

function managedFindingWarning({ reason, name, path }: ManagedSkillFinding): PushWarning {
  return { code: reason, detail: name, path };
}

function remoteUnverifiableWarnings(skills: string[]): PushWarning[] {
  return skills.map((detail) => ({ code: 'remote-unverifiable', detail }));
}

function invalidRemoteNameWarnings(serverName: string, invalid: string[]): PushWarning[] {
  return invalid.length === 0 ? [] : [{
    code: 'skill-name-invalid',
    detail: `${serverName} lists ${invalid.length} remote skill director${invalid.length === 1 ? 'y' : 'ies'} whose name is not a valid skill name; ${invalid.length === 1 ? 'it was' : 'they were'} ignored (not pulled, pushed or removed): ${invalid.map((skill) => `"${skill}"`).join(', ')}`
  }];
}

function includeStateOf(config: SyncSkillConfig, serverName: string): IncludeState {
  const include = readServerInclude(config, serverName);
  if (include !== null) {
    // An include of only invalid names is treated as empty: it names nothing this machine can send or remove.
    const skills = new Set(include.skills);
    // Tester #449: an explicitly empty include means "this server carries no skills", which is not the same statement as
    // "delete whatever is there". Reachable only by hand-editing the config (the UI unsets instead), and it used to
    // authorise `ssh rm -rf` of every remote skill.
    return skills.size === 0 ? { kind: 'empty' } : { kind: 'list', skills };
  }
  const linkNames = Object.keys(config.links).filter(isValidSkillName);
  return linkNames.length > 0 ? { kind: 'list', skills: new Set(linkNames) } : { kind: 'unset' };
}

/**
 * Tester #490: `servers.<name>.directions` from a migrated syncskills config -- a skill pinned `pull` is never pushed
 * (and never removed remotely); one pinned `push` is never pulled. A server's own port/identity and these directions used
 * to be read by nothing, so a pull-only skill was silently pushed.
 */
export function directionOf(config: SyncSkillConfig, serverName: string): (skill: string) => 'push' | 'pull' | 'both' {
  const raw = (config.servers[serverName] as { directions?: Record<string, unknown> } | undefined)?.directions;
  // Absent `directions` is the old behaviour: both directions. A declared `default` applies to every skill that does
  // not name its own.
  if (raw === undefined || raw === null || typeof raw !== 'object') return () => 'both';
  const fallback = raw.default === 'pull' || raw.default === 'push' ? raw.default : 'both';
  return (skill) => {
    const value = raw[skill];
    return value === 'pull' || value === 'push' ? value : fallback;
  };
}

function finalizeDeletedSkills(manifest: ServerManifest, skills: string[], updatedAt: string): ServerManifest {
  return reconcileManifest({
    ...manifest,
    updated_at: updatedAt,
    skills: Object.fromEntries(
      Object.entries(manifest.skills).map(([skill, state]) => {
        if (!skills.includes(skill)) {
          return [skill, state];
        }

        const { remote_presence: _remotePresence, forced_conflict: _forcedConflict, ...retained } = state;
        // Approved removal resets the shared baseline; any retained local copy is new to this remote.
        return [
          skill,
          {
            ...retained,
            remote_hash: null,
            recorded_hash: null
          }
        ];
      })
    )
  });
}

/** One warning, one line, in both the dry-run plan and a real push's output (tester #477). */
export function formatPushWarning(warning: PushWarning): string {
  if (warning.code === MANAGED_GIT_METADATA && warning.path !== undefined) {
    return `  warning: ${warning.code}: ${escapeTerminalText(managedSkillFindingMessage(warning.detail))} ${escapeTerminalText(warning.path)}. ${MANAGED_SKILL_RECOVERY}`;
  }
  return `  warning: ${warning.code}: ${warning.detail}`;
}

/** Spec 2026-12-02 §5.3: the one human line a read-only plan prints about where its remote state came from. */
export function formatRemoteStateNote(server: string, note: RemoteStateNote): string {
  if (note.source === 'remote') return `  remote state read from ${server}'s disk just now (--remote)`;
  if (note.historical === true) {
    return `  remote state is historical/cached (as of ${note.as_of ?? 'never'}); remote is not configured. Configure it before requesting a live read`;
  }
  if (note.fallback) return `  could not read ${server}'s disk (${note.fallback.code}: ${note.fallback.reason}); remote state from cache (as of ${note.as_of ?? 'never'})`;
  return `  remote state from cache (as of ${note.as_of ?? 'never'}); add --remote, run without --dry-run, or run \`syncskill refresh ${server} --remote\` to read the remote disk`;
}

/** #620: a status preview -- the same read-only manifest a dry run plans from, with `--remote` reading the remote disk. */
export async function previewServerManifest(
  homeDir: string,
  serverName: string,
  options: { remoteRead?: boolean; runtime?: TransportRuntime; localState?: Awaited<ReturnType<typeof buildLocalState>> } = {}
): Promise<{ manifest: ServerManifest; remoteState?: RemoteStateNote }> {
  const server = getConfiguredServer(await loadConfig(homeDir), serverName);
  const updated = await prepareManifest(homeDir, server, options.runtime ?? createTransportRuntime(), undefined, true, options.remoteRead === true, options.localState);
  return { manifest: updated.manifest, remoteState: updated.remoteState };
}

/** Tester #477: the dry-run plan a person reads, rendered only from the result --json reports. */
export function formatPushPlan(result: PushResult): string[] {
  const lines = ['', `[dry-run] push to ${result.server}:`, ''];
  let added = 0;
  let modified = 0;
  for (const skill of result.pushed_skills) {
    const state = result.manifest.skills[skill];
    if (state?.local_hash && !state.remote_hash) {
      lines.push(`  + ${skill} (new)`);
      added++;
    } else {
      lines.push(`  ~ ${skill} (modified)`);
      modified++;
    }
  }
  const deleted = result.deleted_skills ?? [];
  for (const skill of deleted) lines.push(`  - ${skill} (deleted)`);
  for (const skill of result.conflicted_skills) lines.push(`  ! ${skill} (conflict)`);
  for (const warning of result.warnings ?? []) lines.push(formatPushWarning(warning));
  if (result.remote_state) lines.push(formatRemoteStateNote(result.server, result.remote_state));

  const total = result.pushed_skills.length + deleted.length + result.conflicted_skills.length;
  if (total === 0) {
    lines.push('  (no changes)');
    return lines;
  }
  const parts: string[] = [];
  if (added > 0) parts.push(`${added} added`);
  if (modified > 0) parts.push(`${modified} modified`);
  if (deleted.length > 0) parts.push(`${deleted.length} deleted`);
  if (result.conflicted_skills.length > 0) parts.push(`${result.conflicted_skills.length} conflict(s)`);
  lines.push('', `Summary: ${total} skill(s), ${parts.join(', ')}`);
  return lines;
}
