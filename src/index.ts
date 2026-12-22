#!/usr/bin/env node

import { cp, lstat, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { checkbox, select, confirm } from '@inquirer/prompts';
import { Command, InvalidArgumentError, Option } from 'commander';
import { createRequire } from 'node:module';
import { createOutput, setGlobalOutput, getGlobalOutput, printText } from './cli/index.js';
import { canPromptInteractively, isNonInteractive, loadEnvConfig, mergeWithFlags } from './cli/env.js';
import { ExitCode, errorCodeToExitCode } from './cli/exit-codes.js';
import { createPlan, addAction, serializePlan, type Plan } from './cli/plan.js';
import { withPlanExecute, type PlanExecuteOptions } from './cli/plan-execute.js';
import type { Resolutions } from './cli/resolution.js';

interface SelectServersOptions {
  all?: boolean;
  yes?: boolean;
  noInteractive?: boolean;
  json?: boolean;
}

async function selectTargetServers(
  allServers: string[],
  server: string | undefined,
  options: SelectServersOptions,
  action: 'push' | 'pull' | 'sync' | 'prune'
): Promise<string[] | null> {
  if (options.all) {
    return allServers;
  }

  if (server) {
    if (!allServers.includes(server)) {
      return failWithOutputError('E_REMOTE_NOT_FOUND', `Remote not found: ${server}`, 'Use `syncskill remote list` to inspect configured remotes');
    }

    return [server];
  }

  if (allServers.length === 0) {
    if (options.json) {
      return failWithOutputError('E_CONFIG_NO_SERVERS', 'No servers configured.', 'Use `syncskill remote add` to configure a remote');
    }
    console.error('No servers configured.');
    getGlobalOutput().exit(ExitCode.CONFIG_ERROR);
    return null; // unreachable, but satisfies TypeScript
  }

  if (allServers.length === 1 || options.yes) {
    return allServers;
  }

  if (options.json) {
    return failForNoInteractive('Pass a server name, --all, or -y where supported');
  }
  if (options.noInteractive) {
    console.error('Error: This command requires interactive input. Use --no-interactive only with non-interactive commands.');
    getGlobalOutput().exit(ExitCode.NEEDS_INPUT);
    return null;
  }

  const message = action === 'push'
    ? 'Select servers to push:'
    : action === 'pull'
      ? 'Select servers to pull from:'
      : action === 'prune'
        ? 'Select servers to prune:'
        : 'Select servers to sync:';
  const selected = await checkbox({
    message,
    choices: [
      { name: 'All servers', value: '__all__', checked: true },
      ...allServers.map(s => ({ name: s, value: s }))
    ]
  });

  if (selected.includes('__all__')) {
    return allServers;
  }

  if (selected.length === 0) {
    console.log('No servers selected. Cancelled.');
    return null;
  }

  return selected;
}

async function prepareSyncTargetServers(
  homeDir: string,
  server: string | undefined,
  options: SelectServersOptions,
  action: 'push' | 'pull' | 'sync' | 'prune'
): Promise<string[] | null> {
  const config = await loadConfig(homeDir);
  return selectTargetServers(Object.keys(config.servers), server, options, action);
}

import { applyResolution, keepLocalRefusal, reconcileManifest } from './core/conflict.js';
import { computeDefaultLinkTargets, ensureSharedSkillsDirectory, listSelectableAgentNames } from './core/private-agents.js';
import {
  autoDiagnoseConfig,
  diagnoseConfig,
  formatDiagnosticItem,
  formatDiagnosticReport,
  repairConfig,
  repairRegistry,
  updateSourceCommand,
  isRegistryDiagnostic,
  type DiagnosticItem,
  DiagnosticCode,
  type RepairOptions
} from './config/config-doctor.js';
import { injectSkills, InjectError, normalizeSkillList } from './inject.js';
import { isValidSkillName } from './core/skill-name.js';
import { buildExternalInstallPlan, executeExternalInstallPlan, installSyncskillSkill } from './install.js';
import { PROFILE_NAME_PATTERN, assertConfigPathKnown, expandMaterializedTargetAgents, getConfigPaths, getConfiguredServer, getSyncPaths, loadConfig, parseConfigValue, resolveAgentPath, saveConfig, setAgentContainmentBoundary, setConfigValue, setSyncDirOverride, type SyncSkillConfig } from './config/config.js';
import { createPromptApi, runConfigUi } from './config/config-ui.js';
import { buildLinkMatrixJson, collectLinkStatus, discoverSkills, resolveConfiguredSkillSourceDir, findStaleLinks, findUnmanagedSkills, formatLinkStatusMatrix, linkConfiguredSkills, reconcileStaleLinks, unlinkSkill, unlinkSkillFromAgent, type StaleLinksBySkill } from './linker.js';
import { listLocalSkillNames, loadServerManifest, readStoredManifestUpdatedAt, saveServerManifest, setManifestPreview, type ServerManifest } from './core/manifest.js';
import {
  expandReceiverLinkAgents,
  formatRemoteAgentLines,
  formatRemoteLinkLines,
  formatServerListLines,
  formatServerShowLines,
  listServers,
  loadReceiverBackup,
  loadReceiverBackupIfExists,
  mutateReceiverBackup,
  snapshotReceiverBackupState,
  showServer,
} from './core/server.js';
import { initializeRepo } from './repo.js';
import { getPullBackupDir, getRestorePreBackupDir, restoreSkillFromPullBackup } from './utils/backup.js';
import { pathExists } from './utils/utils.js';
import { hasReadableSkillFile, resolveLocalSkills } from './core/local-skills.js';
import { checkServer, createTransportRuntime, deployReceiver, pruneRemoteStaging, recoverRemoteBackups, takeOverRemoteSkill, type RemoteBackupRecoverResult, type RemoteStagingPruneResult } from './core/transport.js';
import {
  autoRefreshManifests,
  buildStatusJson,
  formatDiffLines,
  formatManagedFinding,
  formatStatusLines,
  isConfiguredServer,
  listConfiguredServers,
  listTrackedServers,
  loadTrackedManifests,
  refreshStoredManifests
} from './refresh.js';
import {
  buildSourceListJson,
  findOrphanSkills,
  formatSourceListLines,
  listSourcesWithDetails,
  loadSkillOwnershipState,
  loadSourceState,
  RemovalAction,
  removeSource,
  updateAllSources,
  updateSource,
  listMissingGitCheckouts,
  rebuildGitCheckout,
  GitRecordedCommitMissingError,
  buildSkillsRegistry,
} from './source.js';
import { rebuildRegistryV2 } from './core/registry-builder.js';
import { saveSkillsRegistryV2 } from './core/skills-registry.js';
import { formatPushWarning, formatRemoteStateNote, managedFindingsForServer, previewServerManifest, pullFromServers, pushToServers, syncServers, type PullResult, type PushResult, type RemoteStateNote, type SyncResult } from './core/sync_engine.js';
import { formatDashboardSummary, loadDashboardSummary } from './dashboard.js';

function getCommandPath(command: Command): string {
  const commandPath: string[] = [];
  let current: Command | null = command;

  while (current && current.parent) {
    commandPath.unshift(current.name());
    current = current.parent;

    if (!current.parent) {
      break;
    }
  }

  return commandPath.join(' ');
}

function shouldSkipCommandPreflight(command: Command): boolean {
  const commandPath = getCommandPath(command);
  const skipCommands = [
    '',
    'init',
    'config',
    'config show',
    'config set',
    'config link',
    'config remote',
    'refresh',
    'doctor',
    'restore',
    'skill remove'
  ];
  return skipCommands.includes(commandPath);
}

const UNHEALTHY_CONFIG_READ_COMMANDS = new Set([
  'status',
  'scan',
  'update',
  'diff',
  'dashboard',
  'profile list',
  'source list',
  'remote list',
  'remote show',
  'remote check',
  'remote include list',
  'remote agent ls',
  'remote link ls',
  'link list',
  'link ls'
]);

function canRunWithUnhealthyConfig(command: Command, planMode: boolean): boolean {
  if (planMode || command.opts<{ dryRun?: boolean }>().dryRun === true) {
    return true;
  }

  return UNHEALTHY_CONFIG_READ_COMMANDS.has(getCommandPath(command));
}

async function runCommandPreflight(homeDir: string, json: boolean, omit?: ReadonlySet<string>): Promise<Awaited<ReturnType<typeof autoDiagnoseConfig>>> {
  const config = await loadConfig(homeDir);
  const { skillsDir } = getSyncPaths(homeDir);
  const reportIssue = json ? (message: string) => getGlobalOutput().warning('W_CONFIG_ISSUES', message) : undefined;
  return autoDiagnoseConfig(config, skillsDir, homeDir, reportIssue, omit);
}

/**
 * #629: a git source's checkout is a cache of its url. The commands that go to the network rebuild a missing one before
 * the preflight scan, but only for a config that may run; a dry run writes nothing, so it only says so. Each missing
 * checkout is reported here once, and the preflight summary leaves it out.
 */
async function prepareGitCheckouts(homeDir: string, dryRun: boolean): Promise<void> {
  const config = await loadConfig(homeDir).catch(() => null);
  if (!config) return;
  const missing = await listMissingGitCheckouts(homeDir, config.sources);
  if (missing.length === 0) return;
  const output = getGlobalOutput();
  const update = updateSourceCommand;
  if (dryRun) {
    for (const source of missing) {
      output.warning(GIT_CHECKOUT_MISSING, `Git source "${source.name}" has no checkout; a dry run does not fetch it, so its skills cannot be verified`,
        { hint: `Run without --dry-run, or run ${update(source.name)}` });
    }
    return;
  }
  if (!(await diagnoseConfig(config, getSyncPaths(homeDir).skillsDir, homeDir, { showManagedFindings: false })).canProceed) return;
  for (const source of missing) output.progress('source', `Fetching git source "${source.name}" (no local checkout)`);
  const failures = await Promise.all(missing.map((source) => rebuildGitCheckout(homeDir, source).then(() => null, (error: unknown) => error)));
  missing.forEach((source, index) => {
    const error = failures[index];
    if (error === null) return;
    if (error instanceof GitRecordedCommitMissingError) {
      output.warning('SOURCE_GIT_COMMIT_MISSING', `Git source "${source.name}" has no checkout and ${error.message}`,
        { hint: `Run ${update(source.name)} to move it to the branch head` });
      return;
    }
    const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    output.warning('SOURCE_GIT_CHECKOUT_FAILED', `Git source "${source.name}" has no checkout and fetching it failed: ${reason}`,
      { hint: `Restore access to the source, then run ${update(source.name)} (the next push, pull or sync also retries)` });
  });
}

const GIT_CHECKOUT_MISSING = DiagnosticCode.SOURCE_GIT_CHECKOUT_MISSING;

/** #533/#626: a refused command used to exit 3 with nothing on stdout, so `--json` callers got no envelope at all. */
function failForUnhealthyConfig(command: string, errors: DiagnosticItem[], json: boolean): never {
  const shown = errors.slice(0, 3).map((item) => {
    const { path, message } = json ? item : formatDiagnosticItem(item);
    return `${path}: ${message}`;
  }).join('; ');
  const more = errors.length > 3 ? `; and ${errors.length - 3} more` : '';
  return failWithOutputError(
    'E_CONFIG_UNHEALTHY',
    `\`${command}\` did not run: the config has ${errors.length} error${errors.length === 1 ? '' : 's'}: ${shown}${more}`,
    'Run `syncskill doctor` to see each error with its fix, or `syncskill doctor --fix` to repair'
  );
}

function failForNeedsInput(message: string, hint: string): never {
  return failWithOutputError('E_NEEDS_INPUT', message, hint);
}

function failForAgentNotConfigured(agent: string): never {
  return failWithOutputError('E_AGENT_NOT_CONFIGURED', `Agent '${agent}' not configured`);
}

function formatNoReceiverBackupNoOp(server: string): string {
  return `Receiver backup does not exist for ${server}; no-op.`;
}

function normalizeReceiverLinkTargets(remoteAgents: Record<string, string>, targets: string[]): string[] {
  if (targets.includes('*')) {
    return Object.keys(remoteAgents).sort();
  }

  return [...new Set(targets)].sort();
}

async function removeAllSkillLinks(homeDir: string, skill: string, config: SyncSkillConfig): Promise<void> {
  await unlinkSkill(homeDir, skill);
  delete config.links[skill];
  await saveConfig(config, homeDir);
}

type ReceiverBackupMutation = Awaited<ReturnType<typeof mutateReceiverBackup>>;
type ReceiverBackupSnapshot = NonNullable<ReceiverBackupMutation>;

function resolveMaterializedAgentPath(config: SyncSkillConfig, agent: string, homeDir: string): string {
  if (agent === 'agents') {
    return join(homeDir, '.agents', 'skills');
  }

  return resolveAgentPath(config.agents[agent], homeDir);
}

function getLinkedAgentsForSkill(config: SyncSkillConfig, skill: string): string[] {
  return [...new Set(expandMaterializedTargetAgents(config, config.links[skill] ?? []))].sort();
}

async function executeRemoveAllSkillLinks(
  homeDir: string,
  program: Command,
  skill: string,
  config: SyncSkillConfig,
  options: { yes?: boolean; dryRun?: boolean },
  behavior: {
    verb: string;
    showNoLinksMessage?: boolean;
    getDryRunLines: (skill: string, agents: string[]) => string[];
  }
): Promise<void> {
  const agents = getLinkedAgentsForSkill(config, skill);

  if (agents.length === 0 && behavior.showNoLinksMessage) {
    console.log(`No links found for "${skill}".`);
    return;
  }

  if (options.dryRun) {
    for (const line of behavior.getDryRunLines(skill, agents)) {
      console.log(line);
    }
    return;
  }

  ensureDestructiveVerbAllowed(program, behavior.verb, options);

  if (!shouldSkipLinkRemovalPrompt(program, options)) {
    const confirmed = await confirm({
      message: `Unlink ${skill} from all agents (${agents.join(', ')})?`,
      default: false,
    });
    if (!confirmed) {
      console.log('Cancelled.');
      return;
    }
  }

  await removeAllSkillLinks(homeDir, skill, config);
  logLinkRemovalSummary(skill, agents);
}

async function removeReceiverAgentLinks(homeDir: string, serverName: string, agentName: string): Promise<{
  backup: ReceiverBackupMutation;
  before: Record<string, unknown> | null;
  changed: boolean;
}> {
  let before: Record<string, unknown> | null = null;
  let changed = true;
  const backup = await mutateReceiverBackup(
    homeDir,
    serverName,
    (currentBackup) => {
      const hadAgent = agentName in currentBackup.remote_agents;
      const previousAgents = Object.keys(currentBackup.remote_agents).sort();
      before = snapshotReceiverBackupState(currentBackup, 'remote_agents') as Record<string, unknown>;

      delete currentBackup.remote_agents[agentName];
      for (const [skillName, targets] of Object.entries(currentBackup.links)) {
        currentBackup.links[skillName] = targets.includes('*')
          ? previousAgents.filter((target) => target !== agentName)
          : targets.filter((target) => target !== agentName);
      }

      if (!hadAgent && previousAgents.every((target) => !Object.values(currentBackup.links).some((targets) => targets.includes(target)))) {
        changed = false;
        return false;
      }
    },
    { createIfMissing: false }
  );

  return { backup, before, changed };
}

async function removeReceiverSkillLink(homeDir: string, serverName: string, skill: string, agentName?: string): Promise<{
  backup: ReceiverBackupMutation;
  before: Record<string, unknown> | null;
  changed: boolean;
}> {
  let before: Record<string, unknown> | null = null;
  let changed = true;
  const backup = await mutateReceiverBackup(
    homeDir,
    serverName,
    (currentBackup) => {
      const currentTargets = currentBackup.links[skill] ?? [];
      if (currentTargets.length === 0 && agentName !== undefined) {
        changed = false;
        return false;
      }

      before = snapshotReceiverBackupState(currentBackup, 'links') as Record<string, unknown>;
      currentBackup.links[skill] = agentName === undefined
        ? []
        : normalizeReceiverLinkTargets(
            currentBackup.remote_agents,
            currentTargets.includes('*')
              ? Object.keys(currentBackup.remote_agents).filter((target) => target !== agentName)
              : currentTargets.filter((target) => target !== agentName)
          );
    },
    { createIfMissing: false }
  );

  return { backup, before, changed };
}

function emitReceiverBackupNoOp(serverName: string): void {
  const output = getGlobalOutput();
  output.info(formatNoReceiverBackupNoOp(serverName));
}

function emitReceiverBackupNoOpResult(program: Command, serverName: string, op: string): void {
  emitReceiverBackupNoOp(serverName);
  if (hasJsonOutputEnabled(program)) {
    getGlobalOutput().setResultSummary({
      server: serverName,
      op,
      noop: true,
      reason: 'receiver-backup-missing'
    });
  }
}

function emitReceiverBackupMutationResult(
  program: Command,
  backup: ReceiverBackupSnapshot,
  payload: { server: string; op: string; before: Record<string, unknown>; after: Record<string, unknown> },
  formatLines: (backup: ReceiverBackupSnapshot) => string[]
): void {
  if (hasJsonOutputEnabled(program)) {
    getGlobalOutput().setResultSummary({
      data: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    });
    return;
  }

  for (const line of formatLines(backup)) {
    console.log(line);
  }
}

function logLinkRemovalSummary(skill: string, agents: string[]): void {
  console.log(`✓ Unlinked ${skill} from all agents (${agents.join(', ')})`);
  console.log(`✓ Removed "${skill}" from config links.`);
}

function hasJsonOutputEnabled(program: Command): boolean {
  return program.opts<{ json?: boolean }>().json === true;
}

/**
 * Tester #521: `scan` and `update` print their human report from several layers (`updateAllSources` in source.ts writes
 * twenty lines of its own). Under `--json` the contract is one JSON document on stdout, so those prints are swallowed for
 * the duration and the command emits a single result event afterwards. The originals are always restored, including when
 * the wrapped command throws.
 */
async function withHumanOutputSilenced<T>(run: () => Promise<T>, warnings?: string[]): Promise<T> {
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const noop = (): void => undefined;
  // What would have gone to stderr is kept for the result event's `warnings` instead of being dropped.
  const keep = (...args: unknown[]): void => { warnings?.push(args.map(String).join(' ')); };
  console.log = noop; console.error = keep; console.warn = keep; console.info = noop;
  try {
    return await run();
  } finally {
    Object.assign(console, original);
  }
}

function shouldSkipLinkRemovalPrompt(program: Command, options: { yes?: boolean }): boolean {
  return options.yes === true || isNoInteractive(program) === true || hasJsonOutputEnabled(program);
}

function shouldSkipInstallPreflight(command: Command): boolean {
  return getCommandPath(command) === 'install';
}

function normalizeConfiguredTargets(targets: string[]): string[] {
  if (targets.includes('*')) {
    return ['*'];
  }

  return [...new Set(targets)].sort();
}

function buildPlanRefMap(plan: Plan, op: string): Map<string, string> {
  const refs = new Map<string, string>();

  for (const action of plan.actions) {
    if (action.op !== op || typeof action.id !== 'string' || typeof action.skill !== 'string') {
      continue;
    }

    if (typeof action.agent === 'string') {
      refs.set(`${action.skill}:${action.agent}`, action.id);
      continue;
    }

    refs.set(action.skill, action.id);
  }

  return refs;
}

function summarizeRemovedLinks(
  config: SyncSkillConfig,
  ownedSkills: string[],
  plan: Plan
): Array<{ skill: string; agents: string[]; plan_ref?: string }> {
  const refs = buildPlanRefMap(plan, 'remove.unlink');

  return ownedSkills
    .map((skill) => {
      const agents = expandMaterializedTargetAgents(config, config.links[skill] ?? []);
      if (agents.length === 0) {
        return null;
      }

      return {
        skill,
        agents,
        ...(refs.get(skill) ? { plan_ref: refs.get(skill) } : {})
      };
    })
    .filter((item): item is { skill: string; agents: string[]; plan_ref?: string } => item !== null);
}

function buildSourceRemovePlan(ownedSkills: string[]): Plan {
  let plan = createPlan('source remove');

  for (const skill of ownedSkills) {
    plan = addAction(plan, { op: 'remove.unlink', skill });
  }

  return plan;
}

function buildLinkBuildPlan(homeDir: string, config: SyncSkillConfig, staleBySkill: StaleLinksBySkill): Plan {
  let plan = createPlan('link build');
  const { skillsDir } = getSyncPaths(homeDir);

  for (const skill of Object.keys(config.links).sort()) {
    const agents = expandMaterializedTargetAgents(config, config.links[skill] ?? []);

    for (const agent of agents) {
      let to: string;
      try {
        to = join(resolveMaterializedAgentPath(config, agent, homeDir), skill);
      } catch {
        // An escaped agent path (#586) is reported as a failed cell by linkConfiguredSkills; the plan
        // simply does not schedule a symlink for it.
        continue;
      }
      plan = addAction(plan, {
        op: 'create-symlink',
        skill,
        agent,
        from: join(skillsDir, skill),
        to
      });
    }
  }

  for (const skill of Object.keys(staleBySkill).sort()) {
    for (const stale of [...staleBySkill[skill]].sort((left, right) => left.agent.localeCompare(right.agent))) {
      plan = addAction(plan, {
        op: 'remove-symlink',
        skill: stale.skill,
        agent: stale.agent,
        path: stale.path
      });
    }
  }

  return plan;
}

function summarizeLinkBuild(
  homeDir: string,
  config: SyncSkillConfig,
  linkResults: Array<{ skill: string; agent: string }>,
  removedLinks: Array<{ skill: string; agent: string; path: string }>,
  plan: Plan
): {
  changes: Array<{
    skill: string;
    config_before: string[];
    config_after: string[];
    symlinks_created: Array<{ agent: string; path: string; plan_ref?: string }>;
    symlinks_removed: Array<{ agent: string; path: string; plan_ref?: string }>;
  }>;
} {
  const createRefs = buildPlanRefMap(plan, 'create-symlink');
  const removeRefs = buildPlanRefMap(plan, 'remove-symlink');
  const skills = new Set<string>([
    ...Object.keys(config.links),
    ...linkResults.map((result) => result.skill),
    ...removedLinks.map((result) => result.skill)
  ]);

  const changes = [...skills]
    .sort()
    .map((skill) => {
      const configTargets = normalizeConfiguredTargets(config.links[skill] ?? []);
      const symlinksCreated = linkResults
        .filter((result) => result.skill === skill)
        .sort((left, right) => left.agent.localeCompare(right.agent))
        .map((result) => ({
          agent: result.agent,
          path: join(resolveMaterializedAgentPath(config, result.agent, homeDir), skill),
          ...(createRefs.get(`${result.skill}:${result.agent}`)
            ? { plan_ref: createRefs.get(`${result.skill}:${result.agent}`) }
            : {})
        }));
      const symlinksRemoved = removedLinks
        .filter((result) => result.skill === skill)
        .sort((left, right) => left.agent.localeCompare(right.agent))
        .map((result) => ({
          agent: result.agent,
          path: result.path,
          ...(removeRefs.get(`${result.skill}:${result.agent}`)
            ? { plan_ref: removeRefs.get(`${result.skill}:${result.agent}`) }
            : {})
        }));

      if (symlinksCreated.length === 0 && symlinksRemoved.length === 0) {
        return null;
      }

      return {
        skill,
        config_before: configTargets,
        config_after: configTargets,
        symlinks_created: symlinksCreated,
        symlinks_removed: symlinksRemoved
      };
    })
    .filter((item): item is {
      skill: string;
      config_before: string[];
      config_after: string[];
      symlinks_created: Array<{ agent: string; path: string; plan_ref?: string }>;
      symlinks_removed: Array<{ agent: string; path: string; plan_ref?: string }>;
    } => item !== null);

  return { changes };
}

function collectRemovedLinks(
  staleBySkill: StaleLinksBySkill,
  removedPaths: string[]
): Array<{ skill: string; agent: string; path: string }> {
  const removedPathSet = new Set(removedPaths);

  return Object.values(staleBySkill)
    .flat()
    .filter((link) => removedPathSet.has(link.path))
    .sort((left, right) => {
      if (left.skill !== right.skill) {
        return left.skill.localeCompare(right.skill);
      }
      return left.agent.localeCompare(right.agent);
    });
}

function summarizeDeletedPaths(homeDir: string, sourceName: string, ownedSkills: string[]): string[] {
  const { skillsDir, syncDir } = getSyncPaths(homeDir);

  return [
    ...ownedSkills.map((skill) => join(skillsDir, skill)),
    join(syncDir, '.sources', sourceName)
  ];
}

function summarizeSourceRemoval(
  homeDir: string,
  name: string,
  action: RemovalAction,
  config: SyncSkillConfig,
  ownedSkills: string[]
): Record<string, unknown> {
  const plan = buildSourceRemovePlan(ownedSkills);

  if (action === RemovalAction.ConvertToLocal) {
    return {
      name,
      mode: 'keep-files',
      converted_to_local: true,
      deleted_paths: [],
      removed_skills: [],
      removed_links: []
    };
  }

  return {
    name,
    mode: action === RemovalAction.RemoveAll ? 'completely' : 'keep-files',
    deleted_paths: action === RemovalAction.RemoveAll ? summarizeDeletedPaths(homeDir, name, ownedSkills) : [],
    removed_skills: ownedSkills,
    removed_links: summarizeRemovedLinks(config, ownedSkills, plan)
  };
}

interface StaleLinkCleanupSummary {
  staleBySkill: StaleLinksBySkill;
  removed: Array<{ skill: string; agent: string; path: string }>;
  errors: string[];
}

function formatPullRows(result: PullResult): string[] {
  return [
    ...result.pulled_skills.map((skill: string) => `${skill}\t${result.server}\tpull\tin-sync`),
    ...(result.deleted_skills ?? []).map((skill: string) => `${skill}\t${result.server}\tdelete\tin-sync`),
    ...result.conflicted_skills.map((skill: string) => `${skill}\t${result.server}\tconflict\tconflict`),
    ...(result.warnings ?? []).map(formatPushWarning)
  ];
}

function formatPushRows(result: PushResult): string[] {
  return [
    ...result.pushed_skills.map((skill: string) => `${skill}\t${result.server}\tpush\tin-sync`),
    // Tester #449: a push can delete remote skills; pull already printed its own deletions this way.
    ...(result.deleted_skills ?? []).map((skill: string) => `${skill}\t${result.server}\tdelete\tin-sync`),
    ...result.conflicted_skills.map((skill: string) => `${skill}\t${result.server}\tconflict\tconflict`),
    // Tester #477: every warning on its own line; --json carries the same list in data.warnings.
    ...(result.warnings ?? []).map(formatPushWarning),
    ...(result.failed ?? []).map((failure) => `${failure.skill}\t${result.server}\tfailed\t${failure.code}`)
  ];
}

function formatSkillRows(action: 'pull', result: PullResult): string[];
function formatSkillRows(action: 'push', result: PushResult): string[];
function formatSkillRows(action: 'pull' | 'push', result: PullResult | PushResult): string[] {
  return action === 'pull' ? formatPullRows(result as PullResult) : formatPushRows(result as PushResult);
}

/** Spec 2026-12-02 §5.3: a read-only result names its remote state as the cache, as of the oldest server's last read.
 * #620: `remote` only when `--remote` read every server's disk; a failed read is named in `fallback`. */
function summarizeRemoteState(notes: Array<Partial<RemoteStateNote> & { as_of: string | null } | undefined>): Record<string, unknown> {
  const present = notes.filter((note): note is Partial<RemoteStateNote> & { as_of: string | null } => note !== undefined);
  if (present.length === 0) return {};
  const cached = present.filter((note) => note.source !== 'remote');
  const fallback = present.find((note) => note.fallback !== undefined)?.fallback;
  const earliest = (list: typeof present): string | null => {
    const times = list.map((note) => note.as_of).filter((value): value is string => value !== null).sort();
    return list.some((note) => note.as_of === null) ? null : times[0] ?? null;
  };
  if (cached.length === 0) return { remote_state: { source: 'remote', as_of: earliest(present) } };
  const historical = cached.some((note) => note.historical === true);
  return { remote_state: { source: 'cache', as_of: earliest(cached), ...(historical ? { historical: true } : {}), ...(fallback ? { fallback } : {}) } };
}

/** #620: `--remote` was asked for and a read failed; the plan was shown from the cache, and the exit code says so. */
function exitForRemoteFallback(notes: Array<RemoteStateNote | undefined>): void {
  const fallback = notes.find((note) => note?.fallback !== undefined)?.fallback;
  if (fallback) getGlobalOutput().exit(errorCodeToExitCode(fallback.code));
}

/** #620: `--remote` reads the remote disk for a preview; a real push/pull/sync already does, so it needs --dry-run. */
function refuseRemoteWithoutDryRun(command: string, options: { remote?: boolean; dryRun?: boolean }): boolean {
  if (options.remote !== true || options.dryRun === true) return false;
  failWithOutputError('E_USAGE', `--remote applies to ${command} --dry-run`, `A real ${command} already reads the remote disk; add --dry-run to preview against it`);
  return true;
}

function warningsForServer(server: string, warnings: NonNullable<PushResult['warnings']>) {
  return warnings.map(({ code, detail, path }) => ({ code, server, detail, ...(path === undefined ? {} : { path }) }));
}

function summarizePushResults(results: PushResult[]): Record<string, unknown> {
  const pushed = results.flatMap((result) => result.pushed_skills.map((skill) => ({ skill, server: result.server })));
  // Tester #449: what this push removed (or would, under --dry-run), and any warning behind it.
  const deleted = results.flatMap((result) => (result.deleted_skills ?? []).map((skill) => ({ skill, server: result.server })));
  const warnings = results.flatMap(({ server, warnings }) => warningsForServer(server, warnings ?? []));
  const skipped = results.flatMap((result) => result.skipped_skills.map((skill) => ({ skill, server: result.server })));
  const conflicts = results.flatMap((result) => result.conflicted_skills.map((skill) => ({ skill, server: result.server })));
  const failed = results.flatMap((result) => (result.failed ?? []).map((failure) => ({ ...failure, server: result.server })));
  const servers = results.map((result) => ({
    server: result.server,
    ok: (result.failed ?? []).length === 0 && result.conflicted_skills.length === 0,
    pushed: result.pushed_skills.length,
    pulled: 0,
    deleted: (result.deleted_skills ?? []).length,
    skipped: result.skipped_skills.length,
    conflicts: result.conflicted_skills.length,
    ...(result.remote_links_deferred ? { remote_links_deferred: true } : {})
  }));

  return {
    pushed: pushed.length,
    pulled: 0,
    deleted: deleted.length,
    skipped: skipped.length,
    conflicts: conflicts.length,
    warnings: warnings.length,
    data: {
      servers,
      pushed,
      pulled: [],
      // Tester #449: pull already listed its deletions here; push reports its own now.
      deleted,
      // Tester #477: the warnings themselves, not only their count.
      warnings,
      skipped,
      conflicts,
      failed,
      changes: [...pushed.map((entry) => ({ op: 'push', ...entry })), ...deleted.map((entry) => ({ op: 'delete', ...entry }))],
      backups: [],
      ...summarizeRemoteState(results.map((result) => result.remote_state))
    }
  };
}

function summarizePullResults(results: PullResult[], dryRun?: boolean): Record<string, unknown> {
  const pulled = results.flatMap((result) => (result.preview?.pulled ?? result.pulled_skills).map((skill) => ({ skill, server: result.server })));
  const deleted = results.flatMap((result) => (result.preview?.deleted ?? result.deleted_skills ?? []).map((skill) => ({ skill, server: result.server })));
  const skipped = results.flatMap((result) => result.skipped_skills.map((skill) => ({ skill, server: result.server })));
  const conflicts = results.flatMap((result) => result.conflicted_skills.map((skill) => ({ skill, server: result.server })));
  const backups = results.flatMap((result) => result.backups ?? []);
  const warnings = results.flatMap(({ server, warnings }) => warningsForServer(server, warnings ?? []));
  const servers = results.map((result) => ({
    server: result.server,
    ok: result.conflicted_skills.length === 0,
    pushed: 0,
    pulled: (result.preview?.pulled ?? result.pulled_skills).length,
    skipped: result.skipped_skills.length,
    conflicts: result.conflicted_skills.length
  }));

  return {
    pushed: 0,
    pulled: pulled.length,
    ...(dryRun ? {
      dry_run: true,
      added: results.reduce((count, result) => count + (result.preview?.added ?? 0), 0),
      modified: results.reduce((count, result) => count + (result.preview?.modified ?? 0), 0),
      deleted: deleted.length,
      kept_local: results.reduce((count, result) => count + (result.preview?.keptLocal ?? 0), 0)
    } : {}),
    skipped: skipped.length,
    conflicts: conflicts.length,
    warnings: warnings.length,
    data: {
      servers,
      pushed: [],
      pulled,
      deleted,
      warnings,
      skipped,
      conflicts,
      failed: [],
      changes: [
        ...pulled.map((entry) => ({ op: 'pull', ...entry })),
        ...deleted.map((entry) => ({ op: 'delete', ...entry }))
      ],
      backups,
      ...summarizeRemoteState(results.map((result) => result.remote_state))
    }
  };
}

function summarizeSyncResults(results: SyncResult[]): Record<string, unknown> {
  const pushed = results.flatMap((result) => result.push.pushed_skills.map((skill) => ({ skill, server: result.server })));
  const pulled = results.flatMap((result) => result.pull.pulled_skills.map((skill) => ({ skill, server: result.server })));
  const deleted = results.flatMap((result) => (result.pull.deleted_skills ?? []).map((skill) => ({ skill, server: result.server })));
  const skipped = results.flatMap((result) => [
    ...result.pull.skipped_skills.map((skill) => ({ skill, server: result.server, phase: 'pull' })),
    ...result.push.skipped_skills.map((skill) => ({ skill, server: result.server, phase: 'push' }))
  ]);
  const conflictMap = new Map<string, { skill: string; server: string }>();
  for (const result of results) {
    for (const skill of [...result.pull.conflicted_skills, ...result.push.conflicted_skills]) {
      conflictMap.set(`${result.server}:${skill}`, { skill, server: result.server });
    }
  }
  const conflicts = [...conflictMap.values()];
  const backups = results.flatMap((result) => result.pull.backups ?? []);
  // Tester #477: the push phase's warnings, as push --json reports them.
  const warnings = results.flatMap(({ server, pull, push }) => warningsForServer(server, [...(pull.warnings ?? []), ...(push.warnings ?? [])]));
  const failed = results.flatMap((result) => (result.push.failed ?? []).map((failure) => ({ ...failure, server: result.server })));
  const servers = results.map((result) => ({
    server: result.server,
    ok: (result.push.failed ?? []).length === 0 && result.pull.conflicted_skills.length === 0 && result.push.conflicted_skills.length === 0,
    pushed: result.push.pushed_skills.length,
    pulled: result.pull.pulled_skills.length,
    skipped: result.pull.skipped_skills.length + result.push.skipped_skills.length,
    conflicts: new Set([...result.pull.conflicted_skills, ...result.push.conflicted_skills]).size,
    ...(result.push.remote_links_deferred ? { remote_links_deferred: true } : {})
  }));

  return {
    pushed: pushed.length,
    pulled: pulled.length,
    skipped: skipped.length,
    conflicts: conflicts.length,
    warnings: warnings.length,
    data: {
      servers,
      pushed,
      pulled,
      deleted,
      warnings,
      skipped,
      conflicts,
      failed,
      changes: [
        ...pulled.map((entry) => ({ op: 'pull', ...entry })),
        ...deleted.map((entry) => ({ op: 'delete', ...entry })),
        ...pushed.map((entry) => ({ op: 'push', ...entry }))
      ],
      backups,
      ...summarizeRemoteState(results.map((result) => result.push.remote_state ?? result.pull.remote_state))
    }
  };
}

/** Spec 2026-12-02 §5.3: accepting an empty remote is a refresh decision, never a side effect of push/pull/sync. */
function refuseAcceptEmpty(command: string, server: string | undefined): never {
  return failWithOutputError(
    'E_USAGE_ACCEPT_EMPTY',
    `--accept-empty is not supported on ${command}`,
    `Only \`syncskill refresh ${server ?? '<server>'} --remote --accept-empty\` accepts an empty remote`
  );
}

function isNoInteractive(program: Command): true | undefined {
  const options = program.opts<{ noInteractive?: boolean; interactive?: boolean }>();
  return options.noInteractive === true || options.interactive === false ? true : undefined;
}

function isStrictMode(): boolean {
  return loadEnvConfig().strict;
}

function isYesDestructiveEnabled(program: Command): boolean {
  const options = program.opts<{ yesDestructive?: boolean }>();
  return options.yesDestructive === true || process.env.SYNCSKILL_YES_DESTRUCTIVE === '1';
}

function ensureDestructiveVerbAllowed(program: Command, verb: string, options: { yes?: boolean }): void {
  const rootOptions = program.opts<{ json?: boolean }>();
  const requiresNonInteractiveOverride = options.yes === true || isNoInteractive(program) === true || rootOptions.json === true;

  if (!requiresNonInteractiveOverride || isYesDestructiveEnabled(program)) {
    return;
  }

  failWithOutputError(
    'E_USAGE',
    `Destructive command \"${verb}\" requires --yes-destructive in non-interactive mode`,
    `Re-run with --yes-destructive to allow ${verb}`
  );
}

function shouldExitDirtySkip<T>(
  results: T[],
  options: {
    strict: boolean;
    dryRun?: boolean;
    countSkips: (result: T) => number;
    hasSuccessfulTarget: (result: T) => boolean;
  }
): boolean {
  if (options.dryRun) {
    return false;
  }

  const hasAnySkips = results.some((result) => options.countSkips(result) > 0);
  if (!hasAnySkips) {
    return false;
  }

  if (results.length === 1 || options.strict) {
    return true;
  }

  return !results.some((result) => options.hasSuccessfulTarget(result));
}

function countPushSkips(result: PushResult): number {
  return result.skipped_skills.length + result.conflicted_skills.length + Number(result.remote_links_deferred === true);
}

function countPullSkips(result: PullResult): number {
  return result.skipped_skills.length + result.conflicted_skills.length;
}

function countSyncSkips(result: { pull: PullResult; push: PushResult }): number {
  return new Set([
    ...result.pull.skipped_skills.map((skill) => `pull:skip:${skill}`),
    ...result.pull.conflicted_skills.map((skill) => `pull:conflict:${skill}`),
    ...result.push.skipped_skills.map((skill) => `push:skip:${skill}`),
    ...result.push.conflicted_skills.map((skill) => `push:conflict:${skill}`)
  ]).size + Number(result.push.remote_links_deferred === true);
}

function hasSuccessfulPushTarget(result: PushResult): boolean {
  return result.pushed_skills.length > 0 || countPushSkips(result) === 0;
}

function hasSuccessfulPullTarget(result: PullResult): boolean {
  return result.pulled_skills.length > 0 || (result.deleted_skills?.length ?? 0) > 0 || countPullSkips(result) === 0;
}

function hasSuccessfulSyncTarget(result: { pull: PullResult; push: PushResult }): boolean {
  return (
    result.pull.pulled_skills.length > 0 ||
    (result.pull.deleted_skills?.length ?? 0) > 0 ||
    result.push.pushed_skills.length > 0 ||
    countSyncSkips(result) === 0
  );
}

function failForNoInteractive(hint?: string): never {
  return failWithOutputError(
    'E_NEEDS_INPUT',
    'This command requires interactive input',
    hint ?? 'Use non-interactive flags or remove --no-interactive'
  );
}

function parseInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    throw new InvalidArgumentError('Expected an integer value');
  }
  return parsed;
}

function parseOnConflict(value: string): 'keep-local' | 'keep-remote' | 'skip' | 'abort' {
  if (value === 'keep-local' || value === 'keep-remote' || value === 'skip' || value === 'abort') {
    return value;
  }

  throw new InvalidArgumentError('Expected one of: keep-local, keep-remote, skip, abort');
}

function parseOnDeletion(value: string): 'keep-local' | 'delete' | 'prompt' {
  if (value === 'keep-local' || value === 'delete' || value === 'prompt') {
    return value;
  }

  throw new InvalidArgumentError('Expected one of: keep-local, delete, prompt');
}

function failWithOutputError(code: string, message: string, hint?: string): never {
  const output = getGlobalOutput();
  return output.exit(output.error(code, message, hint ? { hint } : undefined));
}

function parseStructuredError(error: unknown): { code: string; message: string } | null {
  if (!(error instanceof Error)) {
    return null;
  }

  const match = error.message.match(/^(E_[A-Z_]+):\s*(.*)$/s);
  if (!match) {
    return null;
  }

  return {
    code: match[1],
    message: match[2] || error.message
  };
}

function handleSyncCommandError(error: unknown): never {
  const parsed = parseStructuredError(error);
  if (!parsed) {
    throw error;
  }

  if (parsed.code === 'E_SERVER_NOT_FOUND' || parsed.code === 'E_REMOTE_NOT_FOUND') {
    return failWithOutputError(parsed.code, parsed.message, 'Use `syncskill remote list` to inspect configured remotes');
  }

  if (parsed.code === 'E_CONFLICT') {
    return failWithOutputError(parsed.code, parsed.message);
  }

  if (parsed.code === 'E_NEEDS_INPUT') {
    return failWithOutputError(parsed.code, parsed.message, 'Use --cross-server-policy / --on-conflict / --on-remote-deletion, or remove --no-interactive');
  }

  if (parsed.code === 'E_USAGE') {
    return failWithOutputError(parsed.code, parsed.message, 'Re-run with --yes-destructive or remove non-interactive flags');
  }

  if (parsed.code === 'E_TAKEOVER_FAILED' || parsed.code === 'E_AGENT_NOT_CONFIGURED') {
    return failWithOutputError(parsed.code, parsed.message);
  }

  // Tester #456: a remote that cannot be read must fail the command, not print a stack trace. The
  // exit code comes from errorCodeToExitCode (E_REMOTE_TRANSPORT -> NETWORK_ERROR).
  if (parsed.code === 'E_REMOTE_TRANSPORT' || parsed.code === 'E_REMOTE_ROOT') {
    return failWithOutputError(parsed.code, parsed.message);
  }

  throw error;
}

function handleInstallCommandError(error: unknown): never {
  const parsed = parseStructuredError(error);
  if (!parsed) {
    throw error;
  }

  if (parsed.code === 'E_NEEDS_INPUT') {
    return failWithOutputError(parsed.code, parsed.message, 'Use -y / --resolutions, or remove --no-interactive');
  }

  if (parsed.code === 'E_UNRESOLVED') {
    return failWithOutputError(parsed.code, parsed.message, 'Provide --resolutions when using --apply');
  }

  if (parsed.code === 'E_USAGE') {
    return failWithOutputError(parsed.code, parsed.message);
  }

  throw error;
}

// Install-specific plan actions
type InstallAction =
  | { op: 'install-self'; to: string }
  | { op: 'link-skill'; skill: string; agents: string[] };

interface InstallExecutionRuntimeOptions {
  yes?: boolean;
  applyMode?: boolean;
  selectSkills?: (skills: Array<{ name: string; relativePath: string }>, existingSkills: Set<string>) => Promise<string[]>;
}

async function buildInstallPlan(
  homeDir: string,
  urlOrPath: string | undefined,
  options: { self?: boolean; sharedAgents?: boolean; yes?: boolean; name?: string; path?: string; skillSubdir?: string; type?: 'git' | 'http' | 'local'; branch?: string }
): Promise<Plan> {
  let plan = createPlan('install');
  const { skillsDir } = getSyncPaths(homeDir);

  if (options.self || urlOrPath === 'self') {
    const targetPath = join(skillsDir, 'syncskill');
    plan = addAction(plan, { op: 'install-self', to: targetPath } satisfies InstallAction);

    const config = await loadConfig(homeDir);
    const targets = config.links['syncskill'] ?? (await computeDefaultLinkTargets(homeDir, config, options.sharedAgents)).targets;
    const agents = expandMaterializedTargetAgents(config, targets);

    if (agents.length > 0) {
      plan = addAction(plan, { op: 'link-skill', skill: 'syncskill', agents } satisfies InstallAction);
    }

    return options.sharedAgents ? addAction(plan, { op: 'enable-shared-agents' }) : plan;
  }

  if (!urlOrPath) {
    throw new Error('E_USAGE: install requires a URL/path or use "self"');
  }

  plan = await buildExternalInstallPlan(homeDir, urlOrPath, options);
  return options.sharedAgents ? addAction(plan, { op: 'enable-shared-agents' }) : plan;
}

async function executeInstallPlan(
  homeDir: string,
  plan: Plan,
  resolutions: Resolutions,
  deprecations: string[] = [],
  runtimeOptions: InstallExecutionRuntimeOptions = {}
): Promise<void> {
  const output = getGlobalOutput();
  const installAction = plan.actions.find((action) => action.op === 'install-self');
  const linkAction = plan.actions.find((action) => action.op === 'link-skill' && action.skill === 'syncskill');

  if (plan.actions.some((action) => action.op === 'enable-shared-agents')) {
    if (!await ensureSharedSkillsDirectory(homeDir)) {
      throw new Error('E_USAGE: Could not enable ~/.agents/skills');
    }
  }

  if (installAction && installAction.op === 'install-self') {
    const result = await installSyncskillSkill(homeDir);
    let summary: Record<string, unknown>;

    if (result.alreadyInstalled) {
      output.info('syncskill skill already installed');
      summary = {
        installed: false,
        skill: 'syncskill',
        alreadyInstalled: true,
        linkedAgents: result.linkedAgents ?? [],
        ...(deprecations.length > 0 ? { deprecations } : {}),
        data: {
          skills: {
            already_installed: ['syncskill']
          }
        }
      };
    } else {
      output.change('add', 'skill', 'syncskill', { target: result.installedPath });
      if (result.linkedAgents?.length) {
        output.info(`Linked to: ${result.linkedAgents.join(', ')}`);
      }
      summary = {
        installed: true,
        skill: 'syncskill',
        path: result.installedPath,
        linkedAgents: result.linkedAgents ?? [],
        ...(deprecations.length > 0 ? { deprecations } : {}),
        data: {
          skills: {
            installed: [
              {
                name: 'syncskill',
                path: result.installedPath,
                ...(installAction.id ? { plan_ref: installAction.id } : {})
              }
            ]
          },
          links_created: (result.linkedAgents ?? []).map((agent) => ({
            skill: 'syncskill',
            agent,
            ...(linkAction?.id ? { plan_ref: linkAction.id } : {})
          }))
        }
      };
    }

    output.setResultSummary(summary);
    return;
  }

  const result = await executeExternalInstallPlan(homeDir, plan, resolutions, runtimeOptions);
  const config = await loadConfig(homeDir);
  const { skillsDir } = getSyncPaths(homeDir);

  if (result.installedSkills.length === 0) {
    if (result.alreadyInstalledSkills.length > 0) {
      output.info(`Already installed: ${result.alreadyInstalledSkills.join(', ')}`);
    } else {
      output.info('No skills installed.');
    }
  } else {
    output.info(`Installed ${result.installedSkills.length} skill(s)`);
    for (const skill of result.installedSkills) {
      output.change('add', 'skill', skill, { target: await resolveConfiguredSkillSourceDir(homeDir, skill) });
    }
  }

  for (const conflict of result.skippedConflicts) {
    if (conflict.reason === 'owned-by-other-source') {
      output.warning(
        'E_SKILL_OWNED',
        `Skipped ${conflict.skill} (already owned by source '${conflict.owner}')`,
        { hint: `Run \`syncskill remove ${conflict.owner}\` then reinstall to take it over.` }
      );
    } else if (conflict.reason === 'invalid-name') {
      output.warning(
        'E_SKILL_NAME_INVALID',
        `Skipped "${conflict.skill}" (not a valid skill name: empty, leading ".", path separator, or control character)`,
        { hint: 'Rename that directory in the source to letters, digits, "-" or "_", then reinstall.' }
      );
    } else {
      output.warning(
        'E_SKILL_PATH_OCCUPIED',
        `Skipped ${conflict.skill} (a directory already exists at ${join(skillsDir, conflict.skill)}, not tracked by any source)`,
        { path: join(skillsDir, conflict.skill), hint: `Remove or rename that directory, then reinstall to take it over.` }
      );
    }
  }

  if (result.linkedAgents.length > 0) {
    output.info(`Linked to: ${result.linkedAgents.join(', ')}`);
  }

  output.setResultSummary({
    source: result.source,
    installedSkills: result.installedSkills,
    linkedAgents: result.linkedAgents,
    ...(deprecations.length > 0 ? { deprecations } : {}),
    data: {
      source: result.source,
      skills: {
        installed: result.installedSkills.map((skill) => ({
          name: skill,
          path: join(skillsDir, skill),
          ...(result.installActionId ? { plan_ref: result.installActionId } : {})
        })),
        ignored: result.ignoredSkills.map((skill) => ({
          name: skill,
          reason: 'user-deselected'
        })),
        already_installed: result.alreadyInstalledSkills,
        skipped_conflicts: result.skippedConflicts.map((conflict) => ({
          name: conflict.skill,
          reason: conflict.reason,
          ...(conflict.owner !== undefined ? { owner: conflict.owner } : {})
        }))
      },
      links_created: result.linkStatuses.map((status) => ({
        skill: status.skill,
        agent: status.agent,
        path: join(resolveMaterializedAgentPath(config, status.agent, homeDir), status.skill),
        ...(result.linkActionId ? { plan_ref: result.linkActionId } : {})
      }))
    }
  });
}

async function resolveRestoreTargetPath(homeDir: string, skill: string): Promise<string> {
  const registry = await buildSkillsRegistry(homeDir);
  const registryPath = registry.skills[skill]?.path;

  if (typeof registryPath === 'string' && registryPath.length > 0) {
    return registryPath;
  }

  return join(getSyncPaths(homeDir).skillsDir, skill);
}

async function markRestoreConflicts(
  homeDir: string,
  skill: string,
  servers: string[],
  updatedAt: string,
  dryRun: boolean
): Promise<{
  affected_servers: Array<{ server: string; status_set: 'conflict'; direction_set: 'conflict' }>;
  skipped_servers: Array<{ server: string; reason: string }>;
}> {
  const affected_servers: Array<{ server: string; status_set: 'conflict'; direction_set: 'conflict' }> = [];
  const skipped_servers: Array<{ server: string; reason: string }> = [];

  for (const server of servers) {
    const manifest = await loadServerManifest(homeDir, server);

    if (!(skill in manifest.skills)) {
      skipped_servers.push({ server, reason: 'skill not in manifest' });
      continue;
    }

    affected_servers.push({ server, status_set: 'conflict', direction_set: 'conflict' });

    if (dryRun) {
      continue;
    }

    await saveServerManifest(homeDir, {
      ...manifest,
      updated_at: updatedAt,
      skills: {
        ...manifest.skills,
        [skill]: {
          ...manifest.skills[skill],
          direction: 'conflict',
          status: 'conflict',
          forced_conflict: true
        }
      }
    });
  }

  return { affected_servers, skipped_servers };
}

/**
 * Build CLI introspection data for --help --json.
 * See spec §11.10 for schema.
 */
type CommandAudience = 'human' | 'agent' | 'both';

type JsonSchema = Record<string, unknown>;

interface CommandMetadata {
  audience: CommandAudience;
  prefer: string | null;
}

interface CommandSchemas {
  plan_schema: JsonSchema | null;
  result_schema: JsonSchema;
  resolutions_schema: JsonSchema | null;
}

interface IntrospectionArg {
  name: string;
  required: boolean;
}

interface IntrospectionFlag {
  name: string;
  type: 'boolean' | 'string';
  description: string;
}

interface CommandIntrospectionEntry {
  name: string;
  aliases: string[];
  description: string;
  args: IntrospectionArg[];
  flags: IntrospectionFlag[];
  audience: CommandAudience;
  prefer: string | null;
  plan_schema: JsonSchema | null;
  result_schema: JsonSchema;
  resolutions_schema: JsonSchema | null;
}

const GENERIC_RESULT_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: true,
};

const INSTALL_PLAN_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: true,
  required: ['version', 'command', 'generated_at', 'actions', 'unresolved', 'warnings'],
  properties: {
    version: { type: 'number' },
    command: { const: 'install' },
    generated_at: { type: 'string' },
    actions: { type: 'array' },
    unresolved: { type: 'array' },
    warnings: { type: 'array' },
  },
};

const INSTALL_RESOLUTIONS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: true,
};

function getCommandMetadata(commandPath: string): CommandMetadata {
  switch (commandPath) {
    case 'link edit':
    case 'link add':
    case 'link remove':
    case 'link clear':
    case 'unlink':
      return { audience: 'human', prefer: 'link set' };
    case 'link set':
    case 'link build':
    case 'link list':
      return { audience: 'agent', prefer: null };
    default:
      return { audience: 'both', prefer: null };
  }
}

function getCommandSchemas(commandPath: string): CommandSchemas {
  if (commandPath === 'install') {
    return {
      plan_schema: INSTALL_PLAN_SCHEMA,
      result_schema: GENERIC_RESULT_SCHEMA,
      resolutions_schema: INSTALL_RESOLUTIONS_SCHEMA,
    };
  }

  return {
    plan_schema: null,
    result_schema: GENERIC_RESULT_SCHEMA,
    resolutions_schema: null,
  };
}

function isVisibleOption(option: Option): boolean {
  return (option as Option & { hidden?: boolean }).hidden !== true;
}

function normalizeCliName(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function getOptionType(option: Option): 'boolean' | 'string' {
  return option.flags.includes('<') || option.flags.includes('[') ? 'string' : 'boolean';
}

function buildFlagIntrospection(option: Option): IntrospectionFlag {
  return {
    name: option.long ?? option.flags,
    type: getOptionType(option),
    description: option.description,
  };
}

function buildCommandIntrospection(command: Command): CommandIntrospectionEntry {
  const commandPath = getCommandPath(command);
  const metadata = getCommandMetadata(commandPath);
  const schemas = getCommandSchemas(commandPath);

  return {
    name: commandPath,
    aliases: command.aliases(),
    description: command.description(),
    args: command.registeredArguments.map(arg => ({
      name: normalizeCliName(arg.name()),
      required: arg.required,
    })),
    flags: command.options.filter(isVisibleOption).map(buildFlagIntrospection),
    audience: metadata.audience,
    prefer: metadata.prefer,
    plan_schema: schemas.plan_schema,
    result_schema: schemas.result_schema,
    resolutions_schema: schemas.resolutions_schema,
  };
}

function flattenCommandIntrospection(command: Command): CommandIntrospectionEntry[] {
  return [
    buildCommandIntrospection(command),
    ...command.commands.flatMap(child => flattenCommandIntrospection(child)),
  ];
}

function buildCliIntrospection(program: Command): object {
  return {
    version: program.version() ?? '0.1.0',
    commands: program.commands.flatMap(cmd => flattenCommandIntrospection(cmd)),
    global_flags: program.options.filter(isVisibleOption).map(buildFlagIntrospection),
    // R10-F: the build this binary was compiled from, so a running CLI can name its commit (health names the build it
    // loaded). `dist/build-info.json` is written by `npm run build`; a source checkout with no build reports absent.
    build: buildIdentity(),
  };
}

/** `dist/build-info.json` of the running CLI, or `{ present: false }` when the binary was not built (tsx/dev). */
function buildIdentity(): object {
  try {
    const info = JSON.parse(readFileSync(new URL('../dist/build-info.json', import.meta.url), 'utf8')) as {
      commit?: unknown; dirty?: unknown; builtAt?: unknown; treeSha256?: unknown;
    };
    return { present: true, commit: info.commit ?? null, dirty: info.dirty === true, builtAt: info.builtAt ?? null, treeSha256: info.treeSha256 ?? null };
  } catch {
    return { present: false };
  }
}

function buildHelpIntrospection(command: Command): object {
  return command.parent ? buildCommandIntrospection(command) : buildCliIntrospection(command);
}

function packageVersion(): string {
  return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
}

export function createProgram(homeDir?: string, exit?: (code: number) => never): Command {
  // Tester #488: a --sync-dir override relocates the whole runtime, so the home boundary (agent directories, registry)
  // has to move with it. The override is only known after flags are parsed, so this is assigned in preAction.
  let resolvedHomeDir = homeDir ?? process.env.HOME ?? '';
  let syncDirOverrideActive = false;
  let refreshedLocal: Awaited<ReturnType<typeof autoRefreshManifests>>;
  const findingsForServer = async () => {
    const findings = refreshedLocal?.resolved.managedFindings;
    if (!findings?.size) return () => [];
    const config = await loadConfig(resolvedHomeDir);
    return (manifest: ServerManifest) => managedFindingsForServer(config, manifest, findings);
  };
  const program = new Command()
    .name('syncskill')
    .description('Multi-device AI Agent Skill sync tool. No args: show local dashboard summary')
    // Tester #473: src/ and dist/ both sit one level below package.json.
    .version(packageVersion(), '-V, --version', 'Print the syncskill version')
    .option('--json', 'Output in JSONL format for machine consumption')
    .option('--no-interactive', 'Disable interactive prompts')
    .option('--yes-destructive', 'Allow destructive actions in non-interactive mode')
    .option('--plan', 'Output plan without executing')
    .option('--apply <path|->', 'Execute a pre-generated plan file or read plan from stdin')
    .addOption(new Option('--apply-stdin').hideHelp())
    .option('--resolutions <path|->', 'Provide resolutions file or read resolutions from stdin')
    .addOption(new Option('--resolutions-stdin').hideHelp())
    .option('--sync-dir <path>', 'Override ~/.syncskill directory (agent directories resolve under <path>/.agent-home)')
    .option('--config <path>', 'Alias for --sync-dir when it names config.json or config.yaml')
    .option('--dry-run', 'Preview without making changes (on commands that support it)')
    .option('-y, --yes', 'Accept defaults without prompting (on commands that support it)')
    .option('--force', 'Skip confirmation prompts (on commands that support it)')
    .option('--quiet', 'Not supported: redirect stdout or use --json')
    .option('--no-refresh', 'Skip automatic manifest refresh before commands')
    .configureHelp({
      formatHelp: (cmd, helper) => {
        const rootOpts = cmd.parent?.opts() ?? cmd.opts();
        if (rootOpts.json) {
          const introspection = buildHelpIntrospection(cmd);
          return JSON.stringify(introspection, null, 2);
        }

        const formatter = Object.getPrototypeOf(helper).formatHelp as (this: object, cmd: Command, helper: object) => string;
        return formatter.call(helper, cmd, helper);
      }
    })
    .hook('preAction', async (thisCommand, actionCommand) => {
      const envConfig = loadEnvConfig();
      const opts = thisCommand.opts<{
        json?: boolean;
        noInteractive?: boolean;
        syncDir?: string;
        config?: string;
        refresh?: boolean;
      }>();
      const mergedConfig = mergeWithFlags(envConfig, {
        json: opts.json,
        noInteractive: opts.noInteractive,
        syncDir: opts.syncDir,
        configPath: opts.config,
      });
      thisCommand.setOptionValue('json', mergedConfig.json);
      const output = createOutput({
        json: mergedConfig.json,
        noColor: mergedConfig.noColor,
        exit,
      });
      output.setCommand(getCommandPath(actionCommand) || actionCommand.name());
      setGlobalOutput(output);

      if (mergedConfig.configPath !== undefined) {
        // Issue 411: the mature CLI's `--config <file>` names the config file; here the directory is
        // what relocates everything, so a file named config.json / config.yaml maps losslessly and
        // anything else is refused with the supported alternative.
        const configPath = resolve(mergedConfig.configPath);
        const fileName = basename(configPath);
        if (fileName !== 'config.json' && fileName !== 'config.yaml') {
          return failWithOutputError(
            'E_USAGE_CONFIG_PATH',
            `--config must name syncskill's config.json or config.yaml: ${JSON.stringify(mergedConfig.configPath)}`,
            'Use --sync-dir <absolute directory> to relocate the whole runtime directory'
          );
        }
        const configDir = dirname(configPath);
        if (mergedConfig.syncDir !== undefined && resolve(mergedConfig.syncDir) !== configDir) {
          return failWithOutputError('E_USAGE_CONFIG_PATH', '--config and --sync-dir name different directories', 'Pass only one of them');
        }
        mergedConfig.syncDir = configDir;
      }
      if (mergedConfig.syncDir !== undefined && !isAbsolute(mergedConfig.syncDir)) {
        return failWithOutputError('E_USAGE_SYNC_DIR', `--sync-dir / SYNCSKILL_DIR must be an absolute path: ${JSON.stringify(mergedConfig.syncDir)}`);
      }
      setSyncDirOverride(mergedConfig.syncDir === undefined ? undefined : resolve(mergedConfig.syncDir));
      syncDirOverrideActive = mergedConfig.syncDir !== undefined;
      // Tester #586: while the runtime is relocated, agent directories must stay inside it. The boundary is
      // the relocated sync dir; resolveAgentPath refuses any agent path that would land outside it.
      setAgentContainmentBoundary(mergedConfig.syncDir === undefined ? undefined : resolve(mergedConfig.syncDir));
      // Tester #488: with no explicit home, agent directories default under a synthetic home *inside* the override.
      // dirname(dirname(syncDir)) was an ancestor of the override and could leave the tree (e.g. /tmp/x -> /);
      // a contained default keeps every `~`-relative location inside the relocated runtime.
      if (homeDir === undefined && mergedConfig.syncDir !== undefined) {
        resolvedHomeDir = join(resolve(mergedConfig.syncDir), '.agent-home');
      }

      // Issue 411: the mature CLI accepted --dry-run / -y / --force before the command. They are
      // honoured only where the command declares them; elsewhere they would be silently ignored,
      // which is exactly the wrong answer for a safety flag.
      const globalFlags = thisCommand.opts<{ dryRun?: boolean; plan?: boolean; yes?: boolean; force?: boolean; quiet?: boolean }>();
      const commandName = getCommandPath(actionCommand) || actionCommand.name();
      for (const [value, key, long, flag] of [
        [globalFlags.dryRun, 'dryRun', '--dry-run', '--dry-run'],
        // Tester #484: --plan is the command's own --dry-run (push/pull/sync used to ignore it and really push).
        // install reads --plan itself and prints a serialized plan, so it is left to install.
        [commandName === 'install' ? undefined : globalFlags.plan, 'dryRun', '--dry-run', '--plan'],
        [globalFlags.yes, 'yes', '--yes', '--yes'],
        [globalFlags.force, 'force', '--force', '--force']
      ] as const) {
        if (value !== true) continue;
        if (!actionCommand.options.some((option) => option.long === long)) {
          return failWithOutputError(
            'E_USAGE_GLOBAL_FLAG',
            `${flag} is not supported by \`${commandName}\``,
            `See \`syncskill ${commandName} --help\` for the options it does take`
          );
        }
        actionCommand.setOptionValue(key, true);
      }
      if (globalFlags.quiet === true) {
        return failWithOutputError('E_USAGE_GLOBAL_FLAG', '--quiet is not supported', 'Use --json for machine output, or redirect stdout');
      }

      const commandOptions = actionCommand.opts<{ dryRun?: boolean; yes?: boolean; diff?: boolean; local?: boolean; remote?: boolean }>();
      const resolveDiffOnly = commandName === 'resolve' && commandOptions.diff && !commandOptions.local && !commandOptions.remote;
      if ((commandName === 'push' || commandName === 'sync') && !commandOptions.dryRun && !commandOptions.yes
        && isYesDestructiveEnabled(program) && (mergedConfig.json || mergedConfig.noInteractive || !process.stdout.isTTY || !process.stdin.isTTY)) {
        return failWithOutputError(
          'E_USAGE',
          `${commandName}: --yes-destructive requires -y/--yes for unattended remote cleanup`,
          'Pass -y and --yes-destructive together, or use a terminal to confirm cleanup interactively'
        );
      }

      const linkTargetChange = (commandName === 'link set' || commandName === 'link add')
        && actionCommand.opts<{ dryRun?: boolean }>().dryRun !== true;
      if (linkTargetChange) {
        // Tester #533: link set/add are writes, so a config the diagnosis says cannot proceed refuses
        // them before any link is written; they keep skipping the manifest auto-refresh they always skipped.
        const diagnosis = await runCommandPreflight(resolvedHomeDir, mergedConfig.json);
        if (!diagnosis.canProceed) {
          return failForUnhealthyConfig(commandName, diagnosis.errors, mergedConfig.json);
        }
        return;
      }
      if (shouldSkipCommandPreflight(actionCommand) || shouldSkipInstallPreflight(actionCommand)) {
        return;
      }

      const rebuildsGitCheckouts = commandName === 'push' || commandName === 'pull' || commandName === 'sync';
      if (rebuildsGitCheckouts) await prepareGitCheckouts(resolvedHomeDir, commandOptions.dryRun === true);
      const diagnosis = await runCommandPreflight(resolvedHomeDir, mergedConfig.json, rebuildsGitCheckouts ? new Set([GIT_CHECKOUT_MISSING]) : undefined);
      if (!diagnosis.canProceed && !resolveDiffOnly && !canRunWithUnhealthyConfig(actionCommand, globalFlags.plan === true)) {
        return failForUnhealthyConfig(commandName, diagnosis.errors, mergedConfig.json);
      }
      // inject copies a snapshot and must not rewrite stored manifests (spec 5.6); many run in parallel.
      // Tester #474: status and every --dry-run are read-only -- they refresh in memory and write nothing.
      // Tester #491: the JSON read-only entry points are read-only in the same way.
      const readOnly = commandName === 'status'
        || commandName === 'diff'
        || resolveDiffOnly
        || commandName === 'source list'
        || commandName === 'remote list'
        || commandName === 'link list'
        || actionCommand.opts<{ dryRun?: boolean }>().dryRun === true;
      refreshedLocal = await autoRefreshManifests(resolvedHomeDir, opts.refresh !== false && commandName !== 'inject', { readOnly });
    })
    // Tester #474: the in-memory preview lives only as long as the command that asked for it.
    .hook('postAction', () => {
      refreshedLocal = undefined;
      setManifestPreview(resolvedHomeDir, null);
      getGlobalOutput().finish(Number(process.exitCode ?? ExitCode.SUCCESS));
    });

  if (exit) {
    const jsonUsageError = (message: string, command: Command = program): boolean => {
      const env = loadEnvConfig();
      if (!hasJsonOutputEnabled(program) && !env.json) return false;

      const output = createOutput({ json: true, noColor: env.noColor, exit });
      output.setCommand(getCommandPath(command) || command.name());
      return output.exit(output.error('E_USAGE', message));
    };
    program.configureOutput({
      outputError: (message, write) => {
        if (!jsonUsageError(message.trimEnd())) write(message);
      }
    });
    program.on('beforeAllHelp', ({ error, command }: { error: boolean; command: Command }) => {
      if (error && command.args.length === 0 && command.commands.length > 0) {
        jsonUsageError(`Missing subcommand for ${getCommandPath(command) || command.name()}`, command);
      }
    });
  }

  program
    .command('init')
    .description('Initialize the local syncskill repository')
    .option('--skip-scan', 'Skip migrating skills from detected agent directories')
    .option('--skip-self', 'Skip installing syncskill skill')
    .option('-y, --yes', 'Accept all defaults')
    .action(async (options: { skipScan?: boolean; skipSelf?: boolean; yes?: boolean }) => {
      await initializeRepo(resolvedHomeDir, {
        skipScan: Boolean(options.skipScan),
        skipSelf: Boolean(options.skipSelf),
        yes: Boolean(options.yes)
      });
    });

  program
    .command('install [url-or-path]')
    .alias('i')
    .description('Install skill(s). Use "self" for built-in skill; URL/path for external source')
    .option('--name <name>', 'Source name (for URL/path)')
    .option('--path <path>', 'Repo-relative subdirectory within source containing skills')
    .option('--skill-subdir <dir>', 'Alias for --path')
    .option('--type <type>', 'Source type: git, http, or local')
    .option('--branch <branch>', 'Git branch')
    .option('--shared-agents', 'Enable ~/.agents/skills as a default target for new skills')
    .option('-y, --yes', 'Skip confirmation prompts')
    .action(async (urlOrPath: string | undefined, options: {
      sharedAgents?: boolean;
      name?: string;
      path?: string;
      skillSubdir?: string;
      type?: 'git' | 'http' | 'local';
      branch?: string;
      yes?: boolean;
      _planMode?: boolean;
      _applyPath?: string;
      _resolutionsPath?: string;
    }) => {
      const output = getGlobalOutput();

      const rootOptions = program.opts<{
        json?: boolean;
        noInteractive?: boolean;
        plan?: boolean;
        apply?: string;
        applyStdin?: boolean;
        resolutions?: string;
        resolutionsStdin?: boolean;
      }>();
      const deprecatedApplyStdin = rootOptions.applyStdin ? '-' : undefined;
      const deprecatedResolutionsStdin = rootOptions.resolutionsStdin ? '-' : undefined;
      const planMode = options._planMode ?? rootOptions.plan;
      const applyPath = options._applyPath ?? rootOptions.apply ?? deprecatedApplyStdin;
      const resolutionsPath = options._resolutionsPath ?? rootOptions.resolutions ?? deprecatedResolutionsStdin;

      if (rootOptions.applyStdin) {
        output.info('Deprecated alias: use --apply -', { deprecated: '--apply-stdin', replacement: '--apply -' });
      }
      if (rootOptions.resolutionsStdin) {
        output.info('Deprecated alias: use --resolutions -', { deprecated: '--resolutions-stdin', replacement: '--resolutions -' });
      }

      if (!urlOrPath) {
        const installCommand = program.commands.find(c => c.name() === 'install');
        if (rootOptions.noInteractive && !rootOptions.json) {
          installCommand?.outputHelp();
          return;
        }

        if (rootOptions.json) {
          output.setResultSummary({
            message: 'no target provided; use `install self` or `install <url>`',
            data: {
              hint: 'first-run users: run `syncskill init` for guided setup'
            }
          });
          return;
        }

        installCommand?.outputHelp();
        return;
      }

      const selfPathExists = urlOrPath === 'self' ? await pathExists(resolve('./self')) : false;
      const isSelfInstall = urlOrPath === 'self';

      if (isSelfInstall && selfPathExists) {
        output.warning(
          'W_INSTALL_SELF_AMBIGUOUS',
          'A directory named "./self" exists in the current working directory. "install self" installs the built-in syncskill skill (not your local directory).',
          { hint: 'To install ./self, run `syncskill install ./self` instead.' }
        );
      }
      const planOptions: PlanExecuteOptions = {
        plan: planMode,
        apply: applyPath,
        resolutions: resolutionsPath,
        yes: options.yes
      };

      const deprecations: string[] = [];
      if (rootOptions.applyStdin) {
        deprecations.push('--apply-stdin');
      }
      if (rootOptions.resolutionsStdin) {
        deprecations.push('--resolutions-stdin');
      }

      const interactiveSelectSkills = (!applyPath && !rootOptions.json && !isNoInteractive(program))
        ? async (skills: Array<{ name: string; relativePath: string }>, existingSkills: Set<string>) => {
            const available = skills.filter((skill) => !existingSkills.has(skill.name));

            if (available.length === 0) {
              output.info('All skills from this source already exist.');
              return [];
            }

            if (options.yes) {
              return available.map((skill) => skill.name);
            }

            console.log(`\nFound ${skills.length} skill(s):\n`);

            const selected = await checkbox({
              message: 'Select skills to install:',
              choices: available.map((skill) => ({
                name: `${skill.name} (${skill.relativePath})`,
                value: skill.name,
                checked: true
              }))
            });

            return selected;
          }
        : undefined;

      const guardInstallPlanExecution = async (plan: Plan): Promise<Resolutions> => {
        if (plan.unresolved.length === 0 || options.yes) {
          return {};
        }

        if (applyPath) {
          throw new Error('E_UNRESOLVED: install plan contains execute-phase skill-selection; provide --resolutions when using --apply');
        }

        if (rootOptions.json || isNoInteractive(program)) {
          throw new Error('E_NEEDS_INPUT: This command requires interactive input');
        }

        return {};
      };

      try {
        const result = await withPlanExecute({
          buildPlan: () => buildInstallPlan(resolvedHomeDir, urlOrPath, options),
          executePlan: (plan, resolutions) => executeInstallPlan(resolvedHomeDir, plan, resolutions, deprecations, {
            yes: options.yes,
            applyMode: Boolean(applyPath),
            selectSkills: interactiveSelectSkills
          }),
          collectResolutions: guardInstallPlanExecution,
          options: planOptions
        });

        if (result.planOnly && result.plan) {
          console.log(serializePlan(result.plan));
        }
      } catch (error) {
        return handleInstallCommandError(error);
      }

      return;
    });

  const configCommand = program.command('config').description('Manage syncskill config');

  configCommand.action(async () => {
    if (isNoInteractive(program)) {
      return failForNoInteractive();
    }

    await runConfigUi(resolvedHomeDir);
  });

  configCommand
    .command('show')
    .description('Show current config')
    .action(async () => {
      const config = await loadConfig(homeDir);
      // Tester #521: one result event, not a bare JSON object. The config lives under `summary.config` so the envelope
      // shape matches link list / source list (#491) and a reader can tell a success from a refusal by `ok`.
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary({ config });
        return;
      }
      console.log(JSON.stringify(config, null, 2));
    });

  configCommand
    .command('set [key] [value]')
    .description('Set a config value')
    .option('--show-paths', 'Show all valid config paths')
    .action(async (key: string | undefined, value: string | undefined, options: { showPaths?: boolean }) => {
      const current = await loadConfig(homeDir);

      if (options.showPaths) {
        for (const { path, value: configValue } of getConfigPaths(current)) {
          console.log(`${path}\t${JSON.stringify(configValue)}`);
        }
        return;
      }

      if (key === undefined || value === undefined) {
        throw new Error('config set requires <key> and <value>, or use --show-paths');
      }

      try {
        assertConfigPathKnown(current, key);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failWithOutputError('E_USAGE_CONFIG_KEY', message.replace(/^E_USAGE_CONFIG_KEY:\s*/, ''));
      }
      const parsed = parseConfigValue(value);
      const next = setConfigValue(current, key, parsed);
      await saveConfig(next, homeDir);
    });

  configCommand
    .command('link')
    .description('Edit skill → agent links (matrix editor) [deprecated: use "link" instead]')
    .action(async () => {
      if (isNoInteractive(program)) {
        return failForNoInteractive();
      }

      console.log('Note: "config link" is deprecated. Use "syncskill link" instead.');
      await runConfigUi(resolvedHomeDir, createPromptApi(), { directEntry: 'link' });
    });

  configCommand
    .command('remote')
    .description('Edit skill → remote sync mapping (matrix editor)')
    .action(async () => {
      if (isNoInteractive(program)) {
        return failForNoInteractive();
      }

      await runConfigUi(resolvedHomeDir, createPromptApi(), { directEntry: 'remote' });
    });

  program
    .command('scan')
    .description('Scan for new skills in sources and ~/.syncskill/skills/, check for unmanaged agent skills')
    .option('--migrate-unmanaged', 'Migrate unmanaged skills from agent directories to ~/.syncskill/skills/')
    .option('--dry-run', 'Preview scan results without making changes')
    .action(async (options: { migrateUnmanaged?: boolean; dryRun?: boolean }) => {
      const config = await loadConfig(resolvedHomeDir);

      const isDryRun = Boolean(options.dryRun);
      // Tester #521: under --json the whole report is one result event. The body below prints as it always has; the
      // prints are swallowed for the JSON case and the envelope is emitted after it completes.
      const json = hasJsonOutputEnabled(program);
      const performScan = async () => {

      if (isDryRun) {
        console.log('[dry-run] Scanning for skills...\n');
      }

      // Discover skills from sources and manual directory. Tester #488: under --sync-dir the home boundary is the
      // contained `.agent-home` inside the override, so adopting agent directories is opt-in via the explicit flag.
      const migrateUnmanaged = syncDirOverrideActive ? options.migrateUnmanaged === true : true;
      const addedSkills = await discoverSkills(resolvedHomeDir, {
        allAgents: true,
        dryRun: isDryRun,
        migrateUnmanaged
      });

      if (addedSkills.length > 0) {
        console.log(isDryRun ? 'Would add new skills from the sync skills directory and configured sources:' : 'Found new skills in the sync skills directory and configured sources:');
        for (const skillName of addedSkills) {
          console.log(`  + ${isDryRun ? 'Would add' : 'Added'} "${skillName}"`);
        }
      }

      // Check for unmanaged skills in agent directories
      const unmanagedRaw = await findUnmanagedSkills(resolvedHomeDir);

      // Deduplicate by skill name (same skill may exist in multiple agent directories)
      const seenNames = new Set<string>();
      const unmanaged = unmanagedRaw.filter((skill) => {
        if (seenNames.has(skill.name)) {
          return false;
        }
        seenNames.add(skill.name);
        return true;
      });

      if (unmanaged.length > 0) {
        console.log('\nFound unmanaged skills in agent directories:');
        for (const skill of unmanaged) {
          console.log(`  ${skill.path}`);
        }

        if (isDryRun) {
          if (options.migrateUnmanaged) {
            console.log(`\n[dry-run] Would migrate ${unmanaged.length} skill(s) to ~/.syncskill/skills/`);
          }
        } else if (options.migrateUnmanaged) {
          if (isNoInteractive(program)) {
            return failForNoInteractive();
          }

          const confirmed = await confirm({
            message: `Migrate ${unmanaged.length} skill(s) to ~/.syncskill/skills/?`,
            default: true
          });

          if (confirmed) {
            const { skillsDir } = getSyncPaths(resolvedHomeDir);

            for (const skill of unmanaged) {
              const targetPath = join(skillsDir, skill.name);

              // Check if skill already exists in managed directory
              try {
                await stat(targetPath);
                console.log(`  ⚠ Skipping "${skill.name}" - already exists in managed skills`);
                continue;
              } catch {
                // Target doesn't exist, safe to copy
              }

              await cp(skill.path, targetPath, { recursive: true });
              console.log(`  ✓ Migrated "${skill.name}"`);
            }

            // Re-run scan to register migrated skills
            await discoverSkills(resolvedHomeDir, {
              allAgents: true,
              migrateUnmanaged: true
            });
          }
        } else {
          console.log('\nUse `syncskill scan --migrate-unmanaged` to migrate unmanaged skills.');
        }
      }

      // Generate skills-registry.json (skip in dry-run mode)
      if (!isDryRun) {
        const registry = await rebuildRegistryV2(resolvedHomeDir, config);
        await saveSkillsRegistryV2(resolvedHomeDir, registry);
      }
      return {
        dry_run: isDryRun,
        added: addedSkills,
        unmanaged: unmanaged.map((skill) => ({ name: skill.name, path: skill.path })),
        migrated: isDryRun ? 0 : undefined
      };
      };
      if (json) {
        const warnings: string[] = [];
        getGlobalOutput().setResultSummary({ ...(await withHumanOutputSilenced(performScan, warnings)), warnings });
      }
      else await performScan();
    });

  async function ensureLinkCommandReady(): Promise<SyncSkillConfig> {
    return loadConfig(resolvedHomeDir);
  }

  function validateTargetAgents(config: SyncSkillConfig, targets: string[]): void {
    for (const agent of targets) {
      if (agent === '*' || agent === 'agents') {
        continue;
      }

      if (!config.agents[agent]) {
        return failForAgentNotConfigured(agent);
      }

      if (agent !== 'agents') {
        // Tester #586: a --sync-dir override refuses to write outside its own tree, so a config that still
        // names an absolute agent path fails here, before config.links is touched, instead of writing outside.
        try {
          resolveAgentPath(config.agents[agent], resolvedHomeDir);
        } catch (error) {
          return failWithOutputError(
            'E_AGENT_PATH_ESCAPE',
            error instanceof Error ? error.message.replace(/^E_AGENT_PATH_ESCAPE:\s*/, '') : String(error),
            'Use a "~/..." path in config.agents so --sync-dir can relocate it'
          );
        }
      }
    }
  }

  function normalizeSkillTargets(config: SyncSkillConfig, targets: string[]): string[] {
    if (targets.includes('*')) {
      return ['*'];
    }

    validateTargetAgents(config, targets);
    return [...new Set(targets)].sort();
  }

  async function applySkillLinks(skill: string, options: { dryRun?: boolean; yes?: boolean }): Promise<void> {
    if (options.dryRun) {
      console.log(`[dry-run] Would link ${skill}`);
      const staleBySkill = await findStaleLinks(resolvedHomeDir, [skill]);
      await displayStaleLinksPreview(staleBySkill);
      return;
    }

    const results = await linkConfiguredSkills(resolvedHomeDir, { all: false, skillName: skill });
    const agents = results.map((result) => result.agent);
    if (agents.length > 0) {
      console.log(`✓ Linked ${skill} to: ${agents.join(', ')}`);
    }
    await handleStaleLinksReconciliation(resolvedHomeDir, [skill], { ...options, targetChange: true });
  }

  const linkCommand = program
    .command('link')
    .description('Manage skill-to-agent links')
    .action(async () => {
      await ensureLinkCommandReady();

      if (isNoInteractive(program)) {
        return failForNoInteractive();
      }

      if (!process.stdout.isTTY) {
        linkCommand.outputHelp();
        return;
      }

      await runConfigUi(resolvedHomeDir, createPromptApi(), { directEntry: 'link' });
    });

  linkCommand
    .command('list')
    .alias('ls')
    .description('Show realized link status matrix')
    .option('-v, --verbose', 'Show text status instead of symbols')
    .action(async (options: { verbose?: boolean }) => {
      const config = await ensureLinkCommandReady();
      const statuses = await collectLinkStatus(resolvedHomeDir);
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary(buildLinkMatrixJson(statuses));
        return;
      }
      console.log(formatLinkStatusMatrix(statuses, options.verbose ?? false, config.private_agents));
    });

  linkCommand
    .command('edit [skill]')
    .description('Open matrix editor for humans')
    .action(async (skill: string | undefined) => {
      const config = await ensureLinkCommandReady();

      if (!process.stdout.isTTY) {
        return failForNeedsInput(
          '`link edit` requires an interactive terminal',
          'Use `syncskill link set <skill> <agent>...`, `syncskill link add <skill> <agent>...`, or `syncskill link clear <skill>` instead.'
        );
      }

      if (isNoInteractive(program)) {
        return failForNoInteractive();
      }

      if (!skill) {
        await runConfigUi(resolvedHomeDir, createPromptApi(), { directEntry: 'link' });
        return;
      }

      const currentTargets = config.links[skill] ?? [];
      const allAgents = await listSelectableAgentNames(resolvedHomeDir, config, currentTargets);
      const selectedAgents = await checkbox({
        message: `${skill} is currently linked to:\n`,
        choices: allAgents.map((agent) => ({
          name: agent,
          value: agent,
          checked: currentTargets.includes('*') || currentTargets.includes(agent)
        }))
      });

      const previousAgents = new Set(currentTargets.includes('*') ? allAgents : currentTargets);
      const nextAgents = [...selectedAgents].sort();
      config.links[skill] = nextAgents;
      await saveConfig(config, resolvedHomeDir);
      await linkConfiguredSkills(resolvedHomeDir, { all: false, skillName: skill });
      await handleStaleLinksReconciliation(resolvedHomeDir, [skill], {});

      const linkedAgents = nextAgents.filter((agent) => !previousAgents.has(agent));
      const unlinkedAgents = [...previousAgents].filter((agent) => !nextAgents.includes(agent)).sort();
      const changes: string[] = [];
      if (linkedAgents.length > 0) {
        changes.push(`linked to ${linkedAgents.join(', ')}`);
      }
      if (unlinkedAgents.length > 0) {
        changes.push(`unlinked from ${unlinkedAgents.join(', ')}`);
      }
      console.log(`✓ Updated ${skill}${changes.length > 0 ? `: ${changes.join(', ')}` : ''}`);
    });

  linkCommand
    .command('set <skill> <agents...>')
    .description('Set skill targets declaratively')
    .option('--dry-run', 'Preview changes without applying')
    .option('-y, --yes', 'Auto-confirm stale link removal')
    .action(async (skill: string, agents: string[], options: { dryRun?: boolean; yes?: boolean }) => {
      const config = await ensureLinkCommandReady();
      const nextTargets = normalizeSkillTargets(config, agents);
      validateTargetAgents(config, expandMaterializedTargetAgents(config, nextTargets));

      if (options.dryRun) {
        console.log(`[dry-run] Would set ${skill} targets to ${nextTargets.join(', ')}`);
        return;
      }

      config.links[skill] = nextTargets;
      await preflightLinkTargetChange(skill, config, options);
      await saveConfig(config, resolvedHomeDir);
      await applySkillLinks(skill, options);
    });

  linkCommand
    .command('add <skill> <agents...>')
    .description('Add agents to skill targets')
    .option('--dry-run', 'Preview changes without applying')
    .option('-y, --yes', 'Auto-confirm stale link removal')
    .action(async (skill: string, agents: string[], options: { dryRun?: boolean; yes?: boolean }) => {
      const config = await ensureLinkCommandReady();
      validateTargetAgents(config, agents);

      const currentTargets = config.links[skill] ?? [];
      const nextTargets = currentTargets.includes('*')
        ? currentTargets
        : [...new Set([...currentTargets, ...agents])].sort();
      validateTargetAgents(config, expandMaterializedTargetAgents(config, nextTargets));

      if (options.dryRun) {
        console.log(`[dry-run] Would link ${skill} to ${agents.join(', ')}`);
        const staleBySkill = await findStaleLinks(resolvedHomeDir, [skill]);
        await displayStaleLinksPreview(staleBySkill);
        return;
      }

      config.links[skill] = nextTargets;
      await preflightLinkTargetChange(skill, config, options);
      await saveConfig(config, resolvedHomeDir);
      await applySkillLinks(skill, options);
    });

  linkCommand
    .command('remove <skill> <agents...>')
    .description('Remove agents from skill targets')
    .option('--dry-run', 'Preview changes without applying')
    .action(async (skill: string, agents: string[], options: { dryRun?: boolean }) => {
      const config = await ensureLinkCommandReady();
      validateTargetAgents(config, agents);

      const currentTargets = expandMaterializedTargetAgents(config, config.links[skill] ?? []);
      const nextTargets = currentTargets.filter((target) => !agents.includes(target));

      if (options.dryRun) {
        console.log(`[dry-run] Would remove ${agents.join(', ')} from ${skill}`);
        return;
      }

      if (nextTargets.length === 0) {
        delete config.links[skill];
      } else {
        config.links[skill] = nextTargets;
      }
      await saveConfig(config, resolvedHomeDir);
      for (const agent of agents) {
        await unlinkSkillFromAgent(resolvedHomeDir, skill, agent);
      }
      console.log(`✓ Removed ${agents.join(', ')} from ${skill}`);
    });

  linkCommand
    .command('clear <skill>')
    .description('Remove all links for a skill')
    .option('-y, --yes', 'Skip confirmation')
    .option('--dry-run', 'Preview changes without applying')
    .action(async (skill: string, options: { yes?: boolean; dryRun?: boolean }) => {
      const config = await ensureLinkCommandReady();
      await executeRemoveAllSkillLinks(resolvedHomeDir, program, skill, config, options, {
        verb: 'link clear',
        getDryRunLines: (name, agents) => [`[dry-run] Would unlink ${name} from all agents (${agents.join(', ')})`]
      });
    });

  program
    .command('unlink <skill>')
    .description('Remove all skill links (alias for "link clear")')
    .option('-y, --yes', 'Skip confirmation')
    .option('--dry-run', 'Preview changes without applying')
    .action(async (skill: string, options: { yes?: boolean; dryRun?: boolean }) => {
      const config = await ensureLinkCommandReady();
      await executeRemoveAllSkillLinks(resolvedHomeDir, program, skill, config, options, {
        verb: 'unlink',
        showNoLinksMessage: true,
        getDryRunLines: (name, agents) => [
          `[dry-run] Would unlink ${name} from all agents (${agents.join(', ')})`,
          `[dry-run] Would remove "${name}" from config links.`
        ]
      });
    });

  linkCommand
    .command('build')
    .description('Reconcile symlinks to match config')
    .option('--dry-run', 'Preview changes without applying')
    .option('-y, --yes', 'Auto-confirm stale link removal')
    .action(async (options: { dryRun?: boolean; yes?: boolean }) => {
      setCommandName('link build');
      const output = getGlobalOutput();
      const config = await ensureLinkCommandReady();

      if (options.dryRun) {
        output.info('[dry-run] Would link all configured skills');
        const staleBySkill = await findStaleLinks(resolvedHomeDir);
        await displayStaleLinksPreview(staleBySkill);
        return;
      }

      const staleBySkill = await findStaleLinks(resolvedHomeDir);
      const plan = buildLinkBuildPlan(resolvedHomeDir, config, staleBySkill);
      const allResults = await linkConfiguredSkills(resolvedHomeDir, { all: true });
      const results = allResults.filter((result) => result.state !== 'failed');
      const failed = allResults.filter((result) => result.state === 'failed');
      const skillCount = new Set(results.map(r => r.skill)).size;
      output.info(`Linked ${skillCount} skill${skillCount !== 1 ? 's' : ''}`);

      for (const failure of failed) {
        output.warning(
          'W_LINK_SKIPPED',
          `Skipped "${failure.skill}" for agent "${failure.agent}": ${failure.error ?? 'unknown error'}`,
          {
            path: `links.${failure.skill}`,
            hint: describeLinkFailureHint(failure.error)
          }
        );
      }

      // A partially applied run is not a success: without a non-zero exit the
      // skipped links are invisible to scripts and easy to miss interactively.
      if (failed.length > 0) {
        process.exitCode = ExitCode.GENERAL_ERROR;
      }

      const cleanupSummary = await handleStaleLinksReconciliation(resolvedHomeDir, undefined, options);
      output.setResultSummary({
        ...summarizeLinkBuild(resolvedHomeDir, config, results, cleanupSummary.removed, plan),
        ...(failed.length > 0
          ? {
            skipped: failed.map((failure) => ({
              skill: failure.skill,
              agent: failure.agent,
              reason: failure.error ?? 'unknown error'
            }))
          }
          : {})
      });
    });

  program
    .command('skill')
    .description('Manage installed skills')
    .command('remove <name>')
    .description('Remove a managed skill and its agent links')
    .option('--keep-files', 'Remove links and config entry but keep managed skill files')
    .option('--dry-run', 'Preview removal without making changes')
    .action(async (name: string, options: { keepFiles?: boolean; dryRun?: boolean }) => {
      if (!isValidSkillName(name)) {
        return failWithOutputError('E_USAGE_SKILL_NAME', `Invalid skill name: ${JSON.stringify(name)}`);
      }

      const config = await ensureLinkCommandReady();
      const { skillsDir } = getSyncPaths(resolvedHomeDir);
      const managedRoot = resolve(skillsDir);
      const managedPath = join(managedRoot, name);
      let existingManagedPath: string | null = null;

      try {
        let rootStats;
        try {
          rootStats = await lstat(managedRoot);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }

        if (rootStats?.isSymbolicLink()) {
          return failWithOutputError('E_SKILL_PATH_ESCAPE', `Refusing to remove skill because the managed skills root is a symlink: ${managedRoot}`);
        }
        if (rootStats && !rootStats.isDirectory()) {
          return failWithOutputError('E_SKILL_PATH_INVALID', `Managed skills root is not a directory: ${managedRoot}`);
        }

        if (rootStats) {
          const realManagedRoot = await realpath(managedRoot);
          let targetStats;
          try {
            targetStats = await lstat(managedPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }

          if (targetStats) {
            if (targetStats.isSymbolicLink()) {
              return failWithOutputError('E_SKILL_PATH_ESCAPE', `Refusing to remove skill path outside managed skills tree: ${managedPath} (symlink)`);
            }
            if (!targetStats.isDirectory()) {
              return failWithOutputError('E_SKILL_PATH_INVALID', `Managed skill path is not a directory: ${managedPath}`);
            }

            const realManagedPath = await realpath(managedPath);
            const relativeManagedPath = relative(realManagedRoot, realManagedPath);
            if (relativeManagedPath === '' || relativeManagedPath === '..' || relativeManagedPath.startsWith(`..${sep}`) || isAbsolute(relativeManagedPath)) {
              return failWithOutputError('E_SKILL_PATH_ESCAPE', `Refusing to remove skill path outside managed skills tree: ${managedPath}`);
            }
            existingManagedPath = managedPath;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }

      const agents = getLinkedAgentsForSkill(config, name);
      if (options.dryRun) {
        if (hasJsonOutputEnabled(program)) {
          getGlobalOutput().setResultSummary({
            skill: name,
            dry_run: true,
            keep_files: Boolean(options.keepFiles),
            unlinked_agents: agents,
            files_deleted: false
          });
          return;
        }
        console.log(`[dry-run] Would unlink ${name} from agents (${agents.join(', ')})`);
        console.log(`[dry-run] Would ${options.keepFiles ? 'keep' : 'remove'} managed skill files for ${name}`);
        console.log(`[dry-run] Would remove "${name}" from config links.`);
        return;
      }

      const nonInteractive = isNoInteractive(program) === true || hasJsonOutputEnabled(program) || !process.stdin.isTTY;
      if (!options.keepFiles) {
        ensureDestructiveVerbAllowed(program, 'skill remove', { yes: nonInteractive });
      }

      if (!nonInteractive) {
        const confirmed = await confirm({
          message: `Remove skill "${name}" and unlink it from all agents (${agents.join(', ')})?`,
          default: false
        });
        if (!confirmed) {
          console.log('Cancelled.');
          return;
        }
      }

      for (const agent of agents) {
        await unlinkSkillFromAgent(resolvedHomeDir, name, agent);
      }
      if (!options.keepFiles && existingManagedPath) {
        await rm(existingManagedPath, { recursive: true, force: true });
      }
      delete config.links[name];
      await saveConfig(config, resolvedHomeDir);
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary({
          skill: name,
          dry_run: false,
          keep_files: Boolean(options.keepFiles),
          unlinked_agents: agents,
          files_deleted: !options.keepFiles && existingManagedPath !== null
        });
        return;
      }
      console.log(`✓ Removed skill "${name}"${options.keepFiles ? ' (files kept)' : ''}`);
    });

  const profileCommand = program.command('profile').description('Manage named skill profiles');


  profileCommand
    .command('set <name> <skills...>')
    .description('Set a profile to exactly these skills')
    .action(async (name: string, skills: string[]) => {
      if (!PROFILE_NAME_PATTERN.test(name) || name === '__proto__') {
        return failWithOutputError('E_USAGE_PROFILE_NAME', `Invalid profile name: ${name}`);
      }
      const config = await loadConfig(resolvedHomeDir);
      const members = normalizeSkillList(skills);
      for (const skill of members) {
        if (!isValidSkillName(skill)) {
          return failWithOutputError('E_USAGE_SKILL_NAME', `Invalid skill name: ${JSON.stringify(skill)}`);
        }
      }
      for (const skill of members) {
        try {
          await resolveConfiguredSkillSourceDir(resolvedHomeDir, skill);
        } catch (error) {
          return failWithOutputError('E_SKILL_NOT_FOUND', `Skill not found: ${skill} (${(error as Error).message})`);
        }
      }
      config.profiles[name] = members;
      await saveConfig(config, resolvedHomeDir);
      const output = getGlobalOutput();
      output.change('modify', 'skill', name, { after: members.join(',') });
      output.setResultSummary({ profile: name, skills: members });
    });

  profileCommand
    .command('list [name]')
    .alias('ls')
    .description('Show profiles')
    .action(async (name?: string) => {
      const config = await loadConfig(resolvedHomeDir);
      if (name !== undefined && !Object.hasOwn(config.profiles, name)) {
        return failWithOutputError('E_PROFILE_NOT_FOUND', `Profile not found: ${name}`);
      }
      const profiles = name === undefined ? config.profiles : { [name]: config.profiles[name]! };
      const output = getGlobalOutput();
      for (const [profile, members] of Object.entries(profiles)) output.info(`${profile}: ${members.join(', ')}`);
      output.setResultSummary({ profiles });
    });

  profileCommand
    .command('rm <name>')
    .description('Remove a profile')
    .action(async (name: string) => {
      const config = await loadConfig(resolvedHomeDir);
      if (!Object.hasOwn(config.profiles, name)) {
        return failWithOutputError('E_PROFILE_NOT_FOUND', `Profile not found: ${name}`);
      }
      delete config.profiles[name];
      await saveConfig(config, resolvedHomeDir);
      const output = getGlobalOutput();
      output.change('delete', 'skill', name);
      output.setResultSummary({ profile: name });
    });

  program
    .command('inject')
    .description('Copy a skill set into a directory as a snapshot, with a lock file')
    .option('--profile <name>', 'Profile to inject')
    .option('--skills <list>', 'Comma-separated skills to inject')
    .requiredOption('--target <dir>', 'Directory to copy the skills into')
    .action(async (options: { profile?: string; skills?: string; target: string }) => {
      if ((options.profile === undefined) === (options.skills === undefined)) {
        return failWithOutputError('E_USAGE_INJECT_SELECTION', 'Give exactly one of --profile or --skills');
      }
      let skills: string[];
      if (options.profile !== undefined) {
        const config = await loadConfig(resolvedHomeDir);
        const members = Object.hasOwn(config.profiles, options.profile) ? config.profiles[options.profile] : undefined;
        if (members === undefined) {
          return failWithOutputError('E_PROFILE_NOT_FOUND', `Profile not found: ${options.profile}`);
        }
        skills = members;
      } else {
        skills = options.skills!.split(',').map((skill) => skill.trim()).filter((skill) => skill.length > 0);
      }
      let injected: Awaited<ReturnType<typeof injectSkills>>;
      try {
        injected = await injectSkills(resolvedHomeDir, { skills, profile: options.profile ?? null, target: options.target });
      } catch (error) {
        if (error instanceof InjectError) return failWithOutputError(error.code, error.message);
        throw error;
      }
      const output = getGlobalOutput();
      for (const entry of injected.lock.skills) output.change('add', 'skill', entry.name, { target: join(injected.target, entry.name) });
      output.setResultSummary({ target: injected.target, lock: injected.lockPath, skills: injected.lock.skills });
    });

  /**
   * Turn a link failure into an actionable next step.
   *
   * "Source directory not found" has two very different causes, and the old
   * blanket `doctor --fix` hint only covered one of them: doctor resolves
   * skills through live source discovery, so it stays silent for a skill whose
   * source simply has not been refreshed — following that hint led nowhere.
   */
  function describeLinkFailureHint(error?: string): string {
    if (error?.includes('Refusing to replace existing non-symlink target')) {
      return 'Move or remove the conflicting directory, then run `syncskill link build` again.';
    }

    if (error?.includes('Skill source directory not found') || error?.includes('Skill source path is not a directory')) {
      return 'Run `syncskill update <source>` to re-register skills from their source, or `syncskill doctor --fix` to drop the entry if the skill is gone.';
    }

    return 'Run `syncskill doctor` to inspect the config, then run `syncskill link build` again.';
  }

  async function displayStaleLinksPreview(staleBySkill: StaleLinksBySkill): Promise<void> {
    const allStale = Object.values(staleBySkill).flat();
    if (allStale.length === 0) return;

    console.log('\nLinks to remove (no longer in config):');
    for (const [skillName, links] of Object.entries(staleBySkill)) {
      const agents = links.map(l => l.agent).join(', ');
      console.log(`  ${skillName}: ${agents}`);
    }
    console.log(`\n[dry-run] Would remove ${allStale.length} link${allStale.length !== 1 ? 's' : ''}`);
  }

  function cannotPromptForTargetChange(): boolean {
    const disabled = isNonInteractive(program.opts<{ noInteractive?: boolean; interactive?: boolean }>());
    return !canPromptInteractively(disabled, process.stdin.isTTY, process.stdout.isTTY);
  }

  const STALE_LINK_INPUT_HINT =
    'Re-run with `-y` to remove the stale links, or run `syncskill link build` from a terminal.';
  const LINK_TARGET_INPUT_HINT =
    'Re-run the same `link set` or `link add` command with `-y` to remove the stale links.';

  async function preflightLinkTargetChange(
    skill: string,
    proposedConfig: SyncSkillConfig,
    options: { yes?: boolean }
  ): Promise<void> {
    if (!options.yes && cannotPromptForTargetChange()) {
      const staleBySkill = await findStaleLinks(resolvedHomeDir, [skill], proposedConfig);
      if (Object.values(staleBySkill).some((links) => links.length > 0)) {
        return failForNoInteractive(LINK_TARGET_INPUT_HINT);
      }
    }

    await runCommandPreflight(resolvedHomeDir, hasJsonOutputEnabled(program));
    await autoRefreshManifests(resolvedHomeDir, program.opts<{ refresh?: boolean }>().refresh !== false);
  }

  async function handleStaleLinksReconciliation(
    homeDir: string,
    skillNames: string[] | undefined,
    options: { dryRun?: boolean; yes?: boolean; targetChange?: boolean }
  ): Promise<StaleLinkCleanupSummary> {
    const output = getGlobalOutput();
    const cannotPrompt = () => options.targetChange
      ? cannotPromptForTargetChange()
      : isNoInteractive(program) === true || !process.stdout.isTTY;
    const inputHint = options.targetChange ? LINK_TARGET_INPUT_HINT : STALE_LINK_INPUT_HINT;
    const staleBySkill = await findStaleLinks(homeDir, skillNames);
    const allStale = Object.values(staleBySkill).flat();

    if (allStale.length === 0) {
      return { staleBySkill, removed: [], errors: [] };
    }

    const config = await loadConfig(homeDir);

    if (skillNames && skillNames.length === 1) {
      const skillName = skillNames[0];
      const staleLinks = staleBySkill[skillName] ?? [];
      if (staleLinks.length === 0) {
        return { staleBySkill, removed: [], errors: [] };
      }

      const agents = staleLinks.map(l => l.agent).join(', ');

      if (options.dryRun) {
        output.info(`[dry-run] Would remove ${skillName} from: ${agents}`);
        return { staleBySkill, removed: [], errors: [] };
      }

      let shouldRemove = options.yes;
      if (!shouldRemove) {
        if (cannotPrompt()) {
          return failForNoInteractive(inputHint);
        }

        shouldRemove = await confirm({
          message: `Remove ${skillName} from ${agents}? (no longer in config)`,
          default: true
        });
      }

      if (!shouldRemove) {
        return { staleBySkill, removed: [], errors: [] };
      }

      const result = await reconcileStaleLinks(homeDir, skillNames, config);
      if (result.removed.length > 0) {
        output.info('Removed stale links');
      }
      if (result.errors.length > 0) {
        output.info(`Failed to remove ${result.errors.length} link(s)`);
      }

      return {
        staleBySkill,
        removed: collectRemovedLinks(staleBySkill, result.removed),
        errors: result.errors
      };
    }

    output.info('Links to remove (no longer in config):');
    for (const [skillName, links] of Object.entries(staleBySkill)) {
      const agents = links.map(l => l.agent).join(', ');
      output.info(`  ${skillName}: ${agents}`);
    }

    if (options.dryRun) {
      output.info(`[dry-run] Would remove ${allStale.length} link${allStale.length !== 1 ? 's' : ''}`);
      return { staleBySkill, removed: [], errors: [] };
    }

    let shouldRemove = options.yes;
    if (!shouldRemove) {
      if (cannotPrompt()) {
        return failForNoInteractive(inputHint);
      }

      shouldRemove = await confirm({
        message: `Remove ${allStale.length} link${allStale.length !== 1 ? 's' : ''}?`,
        default: true
      });
    }

    if (!shouldRemove) {
      return { staleBySkill, removed: [], errors: [] };
    }

    const result = await reconcileStaleLinks(homeDir, [], config);
    if (result.removed.length > 0) {
      output.info(`Removed ${result.removed.length} stale link${result.removed.length !== 1 ? 's' : ''}`);
    }
    if (result.errors.length > 0) {
      output.info(`Failed to remove ${result.errors.length} link(s)`);
    }

    return {
      staleBySkill,
      removed: collectRemovedLinks(staleBySkill, result.removed),
      errors: result.errors
    };
  }

  function setCommandName(name: string): void {
    getGlobalOutput().setCommand(name);
  }

  const sourceCommand = program.command('source').description('Manage external skill sources');

  sourceCommand
    .command('list')
    .alias('ls')
    .description('List configured sources')
    .action(async () => {
      const sources = await listSourcesWithDetails(resolvedHomeDir);
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary(buildSourceListJson(sources));
        return;
      }
      for (const line of formatSourceListLines(sources)) {
        console.log(line);
      }
    });


  // Top-level source refresh command
  program
    .command('update [name]')
    .description('Update configured source(s)')
    .option('--all', 'Update all configured sources')
    .option('-y, --yes', 'Skip confirmation prompts, auto-skip dirty sources')
    .option('--force', 'Force update dirty sources (backs up first)')
    .option('--dry-run', 'Preview update without making changes')
    .action(async (name: string | undefined, options: { all?: boolean; yes?: boolean; force?: boolean; dryRun?: boolean }) => {
      const strict = isStrictMode();
      // Tester #521: updateAllSources/updateSource print their own report from source.ts; under --json those prints are
      // swallowed and this command emits one result event carrying the same outcome.
      const json = hasJsonOutputEnabled(program);
      const updateOptions = { yes: options.yes, force: options.force, dryRun: options.dryRun };

      if (options.all || name === undefined) {
        const updatedAt = new Date().toISOString();
        const runAll = () => updateAllSources(resolvedHomeDir, updatedAt, updateOptions);
        const warnings: string[] = [];
        const outcome = json ? await withHumanOutputSilenced(runAll, warnings) : await runAll();
        if (json) {
          const results = [];
          for (const { sourceName, status, reason, addedSkills, removedSkills } of outcome.results) {
            results.push({
              source: sourceName, status, ...(reason === undefined ? {} : { reason }), added: addedSkills, removed: removedSkills,
              // The source's recorded update time: this run's for a success, the previous one for a skip or failure.
              updated_at: (await loadSourceState(resolvedHomeDir, sourceName))?.updated_at ?? null
            });
          }
          getGlobalOutput().setResultSummary({
            dry_run: Boolean(options.dryRun),
            results,
            warnings
          });
        }

        const hasFailure = outcome.results.some((result) => result.status === 'failed');
        if ((!hasFailure || strict) && shouldExitDirtySkip(outcome.results, {
          strict,
          dryRun: options.dryRun,
          countSkips: (result) => result.status === 'skipped' ? 1 : 0,
          hasSuccessfulTarget: (result) => result.status === 'success'
        })) {
          return getGlobalOutput().exit(ExitCode.DIRTY_SKIP);
        }
        if (hasFailure && !outcome.results.some((result) => result.status === 'success')) {
          return getGlobalOutput().exit(ExitCode.GENERAL_ERROR);
        }
        return;
      }

      const updatedAt = new Date().toISOString();
      const runOne = () => updateSource(resolvedHomeDir, name, updateOptions, updatedAt);
      const warnings: string[] = [];
      const result = json ? await withHumanOutputSilenced(runOne, warnings) : await runOne();
      if (json) {
        getGlobalOutput().setResultSummary({
          dry_run: Boolean(options.dryRun),
          source: name,
          skills: result.materialized_skills ?? [],
          updated_at: result.updated_at ?? null,
          warnings
        });
      }

      if (!options.dryRun && result.updated_at !== updatedAt) {
        getGlobalOutput().exit(ExitCode.DIRTY_SKIP);
      }
    });

  sourceCommand
    .command('remove <name>')
    .description('Remove a configured source')
    .option('--force', 'Skip confirmation prompts')
    .action(async (name: string, options: { force?: boolean }) => {
      setCommandName('source remove');
      const output = getGlobalOutput();
      const config = await loadConfig(resolvedHomeDir);
      const sourceRaw = config.sources[name];

      if (!sourceRaw) {
        return failWithOutputError('E_SOURCE_NOT_FOUND', `Source not found: ${name}`, 'Use `syncskill source list` to inspect configured sources');
      }

      const sourceType = (sourceRaw as Record<string, unknown>).type;
      const isGitSource = sourceType === 'git';

      const ownershipState = await loadSkillOwnershipState(resolvedHomeDir);
      const localSkills = new Set(await listLocalSkillNames(resolvedHomeDir));
      const orphans = findOrphanSkills(name, config, ownershipState, localSkills);
      const ownedSkills = Object.entries(ownershipState.owners)
        .filter(([, owner]) => owner === name)
        .map(([skill]) => skill)
        .sort();

      if (ownedSkills.length > 0) {
        output.info(`Skills provided by source "${name}":`);
        for (const skill of ownedSkills) {
          const isOrphan = orphans.includes(skill);
          output.info(`  - ${skill}${isOrphan ? ' (orphan - only from this source)' : ''}`);
        }
      } else {
        output.info(`Source "${name}" provides no skills.`);
      }

      let action: RemovalAction;

      if (options.force) {
        action = RemovalAction.RemoveAll;
      } else {
        const choices = [
          ...(isGitSource
            ? [
                {
                  name: 'Convert to local source (keep files, no more git updates)',
                  value: RemovalAction.ConvertToLocal,
                },
              ]
            : []),
          {
            name: 'Remove config + links only (keep skill files on disk)',
            value: RemovalAction.RemoveConfigKeepFiles,
          },
          {
            name: 'Remove everything (config, links, and skill files)',
            value: RemovalAction.RemoveAll,
          },
        ];

        const choice = await select({
          message: `How do you want to remove source "${name}" (type: ${sourceType})?`,
          choices,
        });
        action = choice;
      }

      if (action === RemovalAction.RemoveAll && orphans.length > 0) {
        const confirmed = await confirm({
          message: `This will permanently delete ${orphans.length} orphan skill(s). Continue?`,
          default: false,
        });
        if (!confirmed) {
          output.info('Cancelled.');
          return;
        }
      }

      await removeSource(resolvedHomeDir, name, { action });

      switch (action) {
        case RemovalAction.ConvertToLocal:
          output.info(`Converted source "${name}" to local type.`);
          break;
        case RemovalAction.RemoveConfigKeepFiles:
          output.info(`Removed source "${name}" (skill files kept on disk).`);
          break;
        case RemovalAction.RemoveAll:
          output.info(`Removed source "${name}" and all associated files.`);
          break;
      }

      output.setResultSummary(summarizeSourceRemoval(resolvedHomeDir, name, action, config, ownedSkills));
    });

  const remoteCommand = program.command('remote').description('Manage and inspect remotes');

  remoteCommand.action(async () => {
    if (isNoInteractive(program)) {
      return failForNoInteractive();
    }

    await runConfigUi(resolvedHomeDir, createPromptApi(), { directEntry: 'remote' });
  });

  remoteCommand
    .command('add <name>')
    .description('Add a configured remote endpoint, or amend an existing one')
    .option('--host <host>', 'SSH host (required for a new remote)')
    .option('--user <user>', 'SSH user')
    .option('--port <port>', 'SSH port', parseInteger)
    .option('--identity-file <path>', 'SSH identity file')
    .option('--remote-repo <path>', 'Remote syncskill repository path')
    .option('--node-bin <path>', 'Remote Node.js executable (for example, an nvm/fnm/volta path)')
    .action(async (name: string, options: { host?: string; user?: string; port?: number; identityFile?: string; remoteRepo?: string; nodeBin?: string }) => {
      const config = await loadConfig(resolvedHomeDir);
      const existing = config.servers[name];
      const existingRecord = typeof existing === 'object' && existing !== null && !Array.isArray(existing)
        ? existing as Record<string, unknown>
        : null;

      if (existingRecord === null && typeof options.host !== 'string') {
        return failWithOutputError(
          'E_USAGE',
          `--host is required for a new remote: ${name}`,
          `Re-run with --host <host> to add \`${name}\`; an existing remote can be amended without it`
        );
      }

      // Tester #457: amend the stored entry instead of rebuilding it from this call's flags. The old
      // rebuild dropped every field not re-supplied -- including `skills.include`, which is what
      // bounds what a later `--yes-destructive` push may delete.
      const server: Record<string, unknown> = { ...(existingRecord ?? {}) };
      const changedFields: string[] = [];
      const setField = (field: string, value: unknown): void => {
        if (value === undefined || server[field] === value) return;
        server[field] = value;
        changedFields.push(field);
      };

      setField('host', options.host);
      setField('user', options.user);
      setField('port', options.port);
      setField('identity_file', options.identityFile);
      setField('remote_repo', options.remoteRepo);
      setField('node_bin', options.nodeBin);
      if (existingRecord === null) {
        server.remote_agents = {};
      }

      config.servers[name] = server;
      await saveConfig(config, resolvedHomeDir);

      const op = existingRecord === null ? 'remote.add' : 'remote.update';
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary({
          name,
          op,
          mode: existingRecord === null ? 'create' : 'merge',
          changed_fields: changedFields,
          data: { server }
        });
        return;
      }

      const summary = changedFields.length === 0 ? 'no fields changed' : changedFields.join(', ');
      console.log(existingRecord === null
        ? `Added remote "${name}": ${summary}`
        : `Updated remote "${name}" (merge): ${summary}`);
    });

  remoteCommand
    .command('rm <name>')
    .description('Remove a configured remote endpoint')
    .action(async (name: string) => {
      const config = await loadConfig(resolvedHomeDir);
      if (!(name in config.servers)) {
        return failWithOutputError('E_REMOTE_NOT_FOUND', `Remote not found: ${name}`, 'Use `syncskill remote list` to inspect configured remotes');
      }

      delete config.servers[name];
      await saveConfig(config, resolvedHomeDir);
      console.log(name);
    });

  remoteCommand
    .command('list')
    .alias('ls')
    .description('List configured remotes')
    .action(async () => {
      const servers = await listServers(resolvedHomeDir);
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary({ servers });
        return;
      }
      for (const line of formatServerListLines(servers)) {
        console.log(line);
      }
    });

  remoteCommand
    .command('show <name>')
    .description('Show local receiver backup for one remote')
    .action(async (name: string) => {
      const backup = await showServer(resolvedHomeDir, name);

      if (program.opts<{ json?: boolean }>().json) {
        getGlobalOutput().setResultSummary({
          data: JSON.parse(JSON.stringify(backup)) as Record<string, unknown>
        });
        return;
      }

      for (const line of formatServerShowLines(backup)) {
        console.log(line);
      }
    });

  remoteCommand
    .command('check <name>')
    .description('Check a remote without changing it: ssh, node_bin and its version, receiver version, remote manifest version')
    .action(async (name: string) => {
      const config = await loadConfig(resolvedHomeDir);
      if (!(name in config.servers)) {
        return failWithOutputError('E_REMOTE_NOT_FOUND', `Remote not found: ${name}`, 'Use `syncskill remote list` to inspect configured remotes');
      }
      // #626: read-only, so a stale node_bin is found before a push needs it; nothing on the remote is written.
      const checks = await checkServer(getConfiguredServer(config, name));
      const failed = checks.find((check) => check.status === 'fail');

      if (hasJsonOutputEnabled(program)) {
        const output = getGlobalOutput();
        const exitCode = failed ? output.error(failed.code ?? 'E_UNEXPECTED', `${name}: ${failed.check}: ${failed.detail}`) : 0;
        output.setResultSummary({ server: name, data: { server: name, checks } });
        if (exitCode !== 0) getGlobalOutput().exit(exitCode);
        return;
      }

      for (const check of checks) {
        console.log(`${check.status}\t${check.check}\t${check.detail}`);
        for (const command of check.commands ?? []) console.log(`  ${command}`);
      }
      if (failed) {
        getGlobalOutput().exit(errorCodeToExitCode(failed.code ?? 'E_UNEXPECTED'));
      }
    });

  remoteCommand
    .command('upgrade <name>')
    .description("Install this CLI's receiver on a remote without pushing skills; the remote receiver_config.json is kept")
    .action(async (name: string) => {
      const config = await loadConfig(resolvedHomeDir);
      if (!(name in config.servers)) {
        return failWithOutputError('E_REMOTE_NOT_FOUND', `Remote not found: ${name}`, 'Use `syncskill remote list` to inspect configured remotes');
      }
      // #522: prune and other maintenance commands need a current receiver; pushing skills just to get one is wrong.
      let replaced: boolean;
      try {
        replaced = await deployReceiver(getConfiguredServer(config, name), createTransportRuntime(), null);
      } catch (error) {
        return handleSyncCommandError(error);
      }
      const receiver = replaced ? 'upgraded' : 'current';
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary({ server: name, data: { server: name, receiver } });
        return;
      }
      console.log(replaced ? `${name}: receiver upgraded to this CLI's version` : `${name}: receiver already matches this CLI; nothing changed`);
    });

  // servers.<name>.skills.include had no command of its own: only `config set` with a JSON array, where a typo in the
  // path wrote a key nothing reads.
  const remoteIncludeCommand = remoteCommand.command('include').description('Manage the skills a remote carries (servers.<name>.skills.include)');

  const loadIncludeTarget = async (serverName: string): Promise<{ config: SyncSkillConfig; server: Record<string, unknown>; include: string[] | null }> => {
    const config = await loadConfig(resolvedHomeDir);
    const server = config.servers[serverName];
    if (typeof server !== 'object' || server === null || Array.isArray(server)) {
      return failWithOutputError('E_REMOTE_NOT_FOUND', `Remote not found: ${serverName}`, 'Use `syncskill remote list` to inspect configured remotes');
    }
    const record = server as Record<string, unknown>;
    const skills = record.skills as { include?: unknown } | undefined;
    const include = Array.isArray(skills?.include) ? skills.include.filter((skill): skill is string => typeof skill === 'string') : null;
    return { config, server: record, include };
  };

  const saveInclude = async (serverName: string, target: Awaited<ReturnType<typeof loadIncludeTarget>>, include: string[], op: string, warnings: Array<{ code: string; message: string }>): Promise<void> => {
    const skills = typeof target.server.skills === 'object' && target.server.skills !== null ? target.server.skills as Record<string, unknown> : {};
    target.config.servers[serverName] = { ...target.server, skills: { ...skills, include } };
    await saveConfig(target.config, resolvedHomeDir);
    const output = getGlobalOutput();
    for (const warning of warnings) output.warning(warning.code, warning.message);
    if (hasJsonOutputEnabled(program)) {
      output.setResultSummary({ op, server: serverName, data: { server: serverName, include } });
      return;
    }
    console.log(`servers.${serverName}.skills.include: ${include.length === 0 ? '[] (this remote carries no skills; that deletes nothing)' : include.join(', ')}`);
  };

  remoteIncludeCommand
    .command('list <server>')
    .alias('ls')
    .description('List the skills a remote carries (nothing listed: the link matrix decides)')
    .action(async (serverName: string) => {
      const { include } = await loadIncludeTarget(serverName);
      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary({ server: serverName, data: { server: serverName, include } });
        return;
      }
      if (include === null) {
        console.error(`servers.${serverName}.skills.include is not set; the link matrix decides what ${serverName} carries`);
        return;
      }
      for (const skill of include) console.log(skill);
    });

  remoteIncludeCommand
    .command('add <server> <skills...>')
    .description('Add skills to a remote\'s include list')
    .action(async (serverName: string, skills: string[]) => {
      const invalid = skills.filter((skill) => !/^[a-zA-Z0-9_-]+$/.test(skill));
      if (invalid.length > 0) {
        return failWithOutputError('E_USAGE', `Invalid skill name: ${invalid.join(', ')}`, 'Skill names use letters, digits, "-" and "_"');
      }
      const target = await loadIncludeTarget(serverName);
      const resolved = await resolveLocalSkills(resolvedHomeDir, false, target.config);
      const notLocal = [...new Set(skills)].filter((skill) => !resolved.skills.has(skill));
      const include = [...new Set([...(target.include ?? []), ...skills])];
      await saveInclude(serverName, target, include, 'include.add', notLocal.length === 0 ? [] : [{
        code: 'include-not-local',
        message: `no local content for ${notLocal.join(', ')}${resolved.sourcesComplete ? '' : ` (source(s) ${resolved.unreadableSources.join(', ')} could not be read)`}; added anyway, push will not send them until they exist under skills/ or a source`
      }]);
    });

  remoteIncludeCommand
    .command('rm <server> <skills...>')
    .description('Remove skills from a remote\'s include list')
    .action(async (serverName: string, skills: string[]) => {
      const target = await loadIncludeTarget(serverName);
      const current = target.include ?? [];
      const absent = skills.filter((skill) => !current.includes(skill));
      await saveInclude(serverName, target, current.filter((skill) => !skills.includes(skill)), 'include.rm',
        absent.length === 0 ? [] : [{ code: 'include-not-listed', message: `not in servers.${serverName}.skills.include: ${absent.join(', ')}` }]);
    });

  const remoteAgentCommand = remoteCommand.command('agent').description('Manage local remote-agent backup entries');

  remoteAgentCommand
    .command('ls <server>')
    .description('List remote agents from local receiver backup')
    .action(async (serverName: string) => {
      const backup = await loadReceiverBackup(resolvedHomeDir, serverName);

      if (program.opts<{ json?: boolean }>().json) {
        getGlobalOutput().setResultSummary({
          data: JSON.parse(JSON.stringify(backup.remote_agents)) as Record<string, unknown>
        });
        return;
      }

      for (const line of formatRemoteAgentLines(backup)) {
        console.log(line);
      }
    });

  remoteAgentCommand
    .command('add <server> <name> <path>')
    .description('Add one remote agent path to local receiver backup')
    .action(async (serverName: string, agentName: string, remotePath: string) => {
      let before: Record<string, unknown> | null = null;
      const backup = await mutateReceiverBackup(
        resolvedHomeDir,
        serverName,
        (currentBackup) => {
          before = snapshotReceiverBackupState(currentBackup, 'remote_agents') as Record<string, unknown>;
          currentBackup.remote_agents[agentName] = remotePath;
        }
      );

      if (backup === null || before === null) {
        return;
      }

      emitReceiverBackupMutationResult(program, backup, {
        server: serverName,
        op: 'agent.add',
        before,
        after: { remote_agents: backup.remote_agents }
      }, formatRemoteAgentLines);
    });

  remoteAgentCommand
    .command('rm <server> <name>')
    .description('Remove one remote agent from local receiver backup')
    .action(async (serverName: string, agentName: string) => {
      const { backup, before, changed } = await removeReceiverAgentLinks(resolvedHomeDir, serverName, agentName);

      if (backup === null) {
        emitReceiverBackupNoOpResult(program, serverName, 'agent.rm');
        return;
      }

      if (before === null || !changed) {
        return;
      }

      emitReceiverBackupMutationResult(program, backup, {
        server: serverName,
        op: 'agent.rm',
        before,
        after: { remote_agents: backup.remote_agents }
      }, formatRemoteAgentLines);
    });

  const remoteLinkCommand = remoteCommand.command('link').description('Manage local remote-link backup entries');

  remoteLinkCommand
    .command('ls <server>')
    .description('List remote skill links from local receiver backup')
    .action(async (serverName: string) => {
      const backup = await loadReceiverBackup(resolvedHomeDir, serverName);

      if (program.opts<{ json?: boolean }>().json) {
        getGlobalOutput().setResultSummary({
          data: JSON.parse(JSON.stringify(backup.links)) as Record<string, unknown>
        });
        return;
      }

      for (const line of formatRemoteLinkLines(backup)) {
        console.log(line);
      }
    });

  remoteLinkCommand
    .command('add <server> <skill> <agent>')
    .description('Add one remote skill link to local receiver backup')
    .action(async (serverName: string, skill: string, agentName: string) => {
      let before: Record<string, unknown> | null = null;
      let blocked = false;
      const backup = await mutateReceiverBackup(
        resolvedHomeDir,
        serverName,
        (currentBackup) => {
          if (!(agentName in currentBackup.remote_agents)) {
            blocked = true;
            failWithOutputError('E_AGENT_NOT_CONFIGURED', `Remote agent not configured: ${agentName}`);
            return false;
          }

          before = snapshotReceiverBackupState(currentBackup, 'links') as Record<string, unknown>;
          const currentTargets = currentBackup.links[skill] ?? [];
          currentBackup.links[skill] = currentTargets.includes('*') ? ['*'] : [...new Set([...currentTargets, agentName])].sort();
        }
      );

      if (backup === null || before === null || blocked) {
        return;
      }

      emitReceiverBackupMutationResult(program, backup, {
        server: serverName,
        op: 'link.add',
        before,
        after: { links: backup.links }
      }, formatRemoteLinkLines);
    });

  remoteLinkCommand
    .command('rm <server> <skill> [agent]')
    .description('Remove one remote skill link from local receiver backup')
    .action(async (serverName: string, skill: string, agentName: string | undefined) => {
      const { backup, before, changed } = await removeReceiverSkillLink(resolvedHomeDir, serverName, skill, agentName);

      if (backup === null) {
        emitReceiverBackupNoOpResult(program, serverName, 'link.rm');
        return;
      }

      if (before === null || !changed) {
        return;
      }

      emitReceiverBackupMutationResult(program, backup, {
        server: serverName,
        op: 'link.rm',
        before,
        after: { links: backup.links }
      }, formatRemoteLinkLines);
    });

  remoteCommand
    .command('takeover <server> <skill>')
    .description('Replace remote directories with syncskill-managed symlinks')
    .option('--agent <agent>', 'Take over only one remote agent path')
    .option('--dry-run', 'Preview takeover without making changes')
    .option('-y, --yes', 'Skip confirmation prompts')
    .action(async (serverName: string, skill: string, options: { agent?: string; dryRun?: boolean; yes?: boolean }) => {
      const rootOptions = program.opts<{ json?: boolean }>();
      const destructiveBlocked = (options.yes === true || isNoInteractive(program) === true || rootOptions.json === true)
        && !isYesDestructiveEnabled(program);
      if (destructiveBlocked) {
        ensureDestructiveVerbAllowed(program, 'remote takeover', options);
        return;
      }

      try {
        const backup = await loadReceiverBackupIfExists(resolvedHomeDir, serverName);
        if (backup === null) {
          return failWithOutputError('E_REMOTE_NOT_INITIALIZED', `Remote not initialized: ${serverName}`, `Run \`syncskill refresh ${serverName}\` first`);
        }

        const linkedAgents = expandReceiverLinkAgents(backup, skill);
        if (linkedAgents.length === 0) {
          return failWithOutputError('E_USAGE', `Remote skill has no linked agents in backup: ${skill}`, `Run \`syncskill remote link add ${serverName} ${skill} <agent>\` first`);
        }

        if (options.agent && !linkedAgents.includes(options.agent)) {
          return failWithOutputError('E_AGENT_NOT_CONFIGURED', `Remote agent not configured for ${skill}: ${options.agent}`);
        }

        const config = await loadConfig(resolvedHomeDir);
        const configuredServer = getConfiguredServer(config, serverName);
        const selectedAgents = options.agent ? [options.agent] : linkedAgents;
        const selectedRemoteAgents = Object.fromEntries(
          selectedAgents.map((agent) => [agent, backup.remote_agents[agent]]).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        );

        if (Object.keys(selectedRemoteAgents).length !== selectedAgents.length) {
          const missingAgent = selectedAgents.find((agent) => !(agent in selectedRemoteAgents)) ?? options.agent ?? skill;
          return failWithOutputError('E_AGENT_NOT_CONFIGURED', `Remote agent not configured: ${missingAgent}`);
        }

        const result = await takeOverRemoteSkill(
          {
            ...configuredServer,
            remote_agents: selectedRemoteAgents
          },
          skill,
          {
            agent: options.agent,
            dryRun: options.dryRun,
          }
        );

        if (program.opts<{ json?: boolean }>().json) {
          getGlobalOutput().setResultSummary({
            data: JSON.parse(JSON.stringify(result)) as Record<string, unknown>
          });
          return;
        }

        for (const entry of result.takeovers) {
          console.log(`${options.dryRun ? 'would-takeover' : 'takeover'}\t${entry.agent}\t${entry.path}\t${entry.remote_type}`);
        }

        for (const entry of result.skipped) {
          console.log(`skip\t${entry.agent}\t${entry.path}\t${entry.reason}`);
        }

        if (result.takeovers.length === 0 && result.skipped.length === 0) {
          console.log('No remote takeover actions needed.');
        }
      } catch (error) {
        const parsed = parseStructuredError(error);
        if (parsed?.code === 'E_USAGE' || parsed?.code === 'E_AGENT_NOT_CONFIGURED' || parsed?.code === 'E_TAKEOVER_FAILED') {
          return failWithOutputError(parsed.code, parsed.message);
        }
        handleSyncCommandError(error);
      }
    });


  program
    .command('refresh [server]')
    .description('Refresh manifest state (no flags: local + remote, then show status)')
    .option('--all', 'Refresh both local and remote')
    .option('--local', 'Refresh local manifest state')
    .option('--remote', 'Refresh remote manifest state')
    .option('--accept-empty', 'With --remote: accept an empty remote and write empty manifests (old ones kept as .bak)')
    .action(async (server: string | undefined, options: { all?: boolean; local?: boolean; remote?: boolean; acceptEmpty?: boolean }) => {
      const showStatus = !options.all && !options.local && !options.remote;
      if (options.acceptEmpty && options.local && !options.remote && !options.all) {
        return failWithOutputError('E_USAGE_ACCEPT_EMPTY', '--accept-empty applies only to a remote refresh', `Run \`syncskill refresh ${server ?? '<server>'} --remote --accept-empty\``);
      }
      const manifests = await refreshStoredManifests(resolvedHomeDir, {
        all: showStatus || Boolean(options.all),
        local: Boolean(options.local),
        remote: Boolean(options.remote),
        server,
        acceptEmpty: Boolean(options.acceptEmpty),
        // #561: printed for the person to copy; refresh never adopts them.
        onAgentSuggestions: (name, suggestions) => {
          const message = `${name} declares no remote agents; these skill directories exist on it. To link skills into one, run:`;
          if (hasJsonOutputEnabled(program)) {
            getGlobalOutput().info(message, { server: name, suggested_agents: suggestions });
            return;
          }
          console.log(message);
          for (const suggestion of suggestions) console.log(`  ${suggestion.command}`);
        },
        onInvalidSkillNames: (name, names) => {
          getGlobalOutput().warning(
            'E_SKILL_NAME_INVALID',
            `${name} has ${names.length} remote skill director${names.length === 1 ? 'y' : 'ies'} whose name is not a valid skill name; ignored: ${names.map((skill) => `"${skill}"`).join(', ')}`,
            { hint: 'Rename it on the remote to letters, digits, "-" or "_" if it is meant to be a skill.' }
          );
        }
      }).catch(handleSyncCommandError);

      if (hasJsonOutputEnabled(program)) {
        getGlobalOutput().setResultSummary({ data: buildStatusJson(manifests) });
        return;
      }
      if (showStatus) {
        for (const line of formatStatusLines(manifests)) {
          console.log(line);
        }
      }
    });

  program
    .command('status')
    .description('Show reconciliation status for all tracked manifests')
    .option('--remote', 'Read each configured server\'s disk once (read-only) instead of the cached remote state')
    .action(async (options: { remote?: boolean }) => {
      const unrefreshed = program.opts<{ refresh?: boolean }>().refresh === false;
      if (options.remote === true && unrefreshed) {
        return failWithOutputError('E_USAGE', '--remote cannot be combined with --no-refresh', 'Use `status --no-refresh` for stored state, or `status --remote` to read the remote disk');
      }
      let manifests = await loadTrackedManifests(resolvedHomeDir);
      const findings = await findingsForServer();
      const configuredNames = new Set(await listConfiguredServers(resolvedHomeDir));
      // #620: each row's remote side comes from the cache unless --remote reads the server's disk (no receiver deploy).
      const notes: RemoteStateNote[] = [];
      manifests = await Promise.all(manifests.map(async (manifest, index) => {
        const configured = configuredNames.has(manifest.server);
        if (options.remote === true && configured) {
          const preview = await previewServerManifest(resolvedHomeDir, manifest.server, { remoteRead: true, localState: refreshedLocal });
          notes[index] = preview.remoteState ?? { source: 'cache', as_of: null };
          return preview.manifest;
        }
        notes[index] = {
          source: 'cache',
          as_of: await readStoredManifestUpdatedAt(resolvedHomeDir, manifest.server),
          ...(configured ? {} : { historical: true })
        };
        return manifest;
      }));

      if (program.opts<{ json?: boolean }>().json) {
        getGlobalOutput().setResultSummary({
          data: {
            ...buildStatusJson(manifests, { unrefreshed, findings }),
            ...summarizeRemoteState(notes)
          }
        });
        exitForRemoteFallback(notes);
        return;
      }

      for (const line of formatStatusLines(manifests, findings)) {
        console.log(line);
      }
      if (unrefreshed) console.error('Stored local state (--no-refresh).');
      // #620: the same note a dry run prints; on stderr so the tab-separated rows on stdout stay parseable.
      for (const [index, manifest] of manifests.entries()) {
        console.error(`${manifest.server}: ${formatRemoteStateNote(manifest.server, notes[index]!).trim()}`);
      }
      exitForRemoteFallback(notes);
    });

  program
    .command('diff <server>')
    .description('Show pending reconciliation rows for one server')
    .action(async (server: string) => {
      const [manifest] = await loadTrackedManifests(resolvedHomeDir, server).catch(handleSyncCommandError);
      const historical = !(await isConfiguredServer(resolvedHomeDir, server));
      const asOf = historical ? await readStoredManifestUpdatedAt(resolvedHomeDir, server) : null;

      const findings = await findingsForServer();
      const { json, refresh } = program.opts<{ json?: boolean; refresh?: boolean }>();
      const unrefreshed = refresh === false;
      if (json) {
        getGlobalOutput().setResultSummary({ data: {
          ...buildStatusJson([manifest], { unrefreshed, diff: true, findings }),
          ...(historical ? { remote_state: { source: 'cache', as_of: asOf, historical: true } } : {})
        } });
        return;
      }
      for (const line of formatDiffLines(manifest, findings(manifest))) {
        console.log(line);
      }
      if (historical) console.error(`${manifest.server}: remote side is historical/cached (as of ${asOf ?? 'never'}); not a configured remote`);
      if (unrefreshed) console.error('Stored local state (--no-refresh).');
    });

  program
    .command('resolve <skill>')
    .description('Resolve a conflict by choosing local or remote state')
    .option('--local', 'Keep local version, overwrite remote')
    .option('--remote', 'Keep remote version, overwrite local')
    .option('--diff', 'Show hash differences (can be combined with --local/--remote)')
    .action(
      async (
        skill: string,
        options: { local?: boolean; remote?: boolean; diff?: boolean }
      ) => {
        let side: 'local' | 'remote' | undefined;

        if (options.local && options.remote) {
          throw new Error('Cannot specify both --local and --remote');
        } else if (options.local) {
          side = 'local';
        } else if (options.remote) {
          side = 'remote';
        }

        let showDiffThenAsk = false;

        // If no options at all, enter interactive mode
        if (!side && !options.diff) {
          if (isNoInteractive(program)) {
            return failForNoInteractive();
          }

          const answer = await select({
            message: `How to resolve "${skill}"?`,
            choices: [
              { name: 'Keep local version', value: 'local' },
              { name: 'Keep remote version', value: 'remote' },
              { name: 'Show diff first', value: 'diff' }
            ]
          });

          if (answer === 'diff') {
            // Show diff then ask again
            options.diff = true;
            showDiffThenAsk = true;
          } else {
            side = answer as 'local' | 'remote';
          }
        }

        const servers = await listTrackedServers(resolvedHomeDir);

        if (servers.length === 0) {
          console.error('No tracked servers found. Run "syncskill refresh" first to track server manifests.');
          return getGlobalOutput().exit(1);
        }

        const diffOnly = options.diff && !side && !showDiffThenAsk;
        const scopedFindings = diffOnly ? await findingsForServer() : undefined;
        const loadConflicts = async () => {
          const conflicts = [];
          for (const server of servers) {
            const manifest = reconcileManifest(await loadServerManifest(resolvedHomeDir, server));
            const current = Object.hasOwn(manifest.skills, skill) ? manifest.skills[skill] : undefined;
            const finding = scopedFindings?.(manifest).find(({ name }) => name === skill);
            if (finding || current?.direction === 'conflict' || current?.status === 'remote-unverifiable') {
              conflicts.push({ server, manifest, current, finding });
            }
          }
          return conflicts;
        };
        let conflicts = await loadConflicts();
        if (conflicts.length === 0) {
          throw new Error(`No tracked conflict found for skill: ${skill}`);
        }

        if (options.diff) {
          const { json, refresh } = program.opts<{ json?: boolean; refresh?: boolean }>();
          const unrefreshed = refresh === false;
          if (json && diffOnly) {
            const manifests = conflicts.map(({ manifest, current }) => ({
              ...manifest, skills: current ? { [skill]: current } : {}
            }));
            const findings = new Map(conflicts.map(({ server, finding }) => [server, finding ? [finding] : []]));
            getGlobalOutput().setResultSummary({ data: buildStatusJson(manifests, { unrefreshed, diff: true, findings: (manifest) => findings.get(manifest.server) ?? [] }) });
          } else {
            for (const { server, current, finding } of conflicts) {
              const localHash = finding ? '-' : current?.local_hash ?? '-';
              const remoteHash = current?.remote_hash ?? '-';
              const recordedHash = current?.recorded_hash ?? '-';
              const remoteLabel = current?.status === 'remote-unverifiable' ? 'remote-unverifiable (cached)' : 'remote';
              console.log(`${skill}\t${server}\tlocal:${localHash}\t${remoteLabel}:${remoteHash}\tbase:${recordedHash}${finding ? `\t${formatManagedFinding(finding)}` : ''}`);
            }
            if (unrefreshed) console.error('Stored local state (--no-refresh).');
          }
        }

        if (showDiffThenAsk) {
          if (isNoInteractive(program)) {
            return failForNoInteractive();
          }

          const answer = await select({
            message: `Now choose how to resolve "${skill}":`,
            choices: [
              { name: 'Keep local version', value: 'local' },
              { name: 'Keep remote version', value: 'remote' }
            ]
          });
          side = answer as 'local' | 'remote';
          conflicts = await loadConflicts();
        }
        if (!side || conflicts.length === 0) return;

        const blocked = conflicts.filter(({ current }) => current?.status === 'remote-unverifiable');
        const actionable = conflicts.filter(({ current }) => current?.direction === 'conflict');
        if (actionable.length === 0 && blocked.length > 0) {
          return failWithOutputError('E_CONFLICT', `${skill} on ${blocked.map(({ server }) => server).join(', ')} is remote-unverifiable; no conflict choice was saved.`,
            'Restore access and refresh the affected remote before retrying.');
        }
        for (const { server } of blocked) {
          getGlobalOutput().warning('W_REMOTE_UNVERIFIABLE', `${skill} on ${server} is remote-unverifiable; its tracked state was not changed.`);
        }
        if (side === 'local') {
          const readable = await resolveLocalSkills(resolvedHomeDir, false)
            .then((resolved) => hasReadableSkillFile(resolved, skill), () => false);
          if (!readable) {
            return failWithOutputError('E_CONFLICT', keepLocalRefusal(skill, actionable[0]!.server));
          }
        }

        const chosenSide = side;
        const updatedAt = new Date().toISOString();
        const resolutions = actionable.map(({ manifest }) => applyResolution(manifest, skill, chosenSide, updatedAt));
        for (const manifest of resolutions) {
          await saveServerManifest(resolvedHomeDir, manifest);
          const updatedSkill = manifest.skills[skill];
          console.log(`${skill}\t${manifest.server}\t${updatedSkill.direction}\t${updatedSkill.status}`);
        }
      }
    );

  program
    .command('restore <skill>')
    .description('Restore a skill from its latest pre-pull backup and mark manifests as conflict')
    .option('--server <server>', 'Only mark one tracked manifest as conflict')
    .option('--all-servers', 'Mark all tracked manifests as conflict (default)')
    .option('--dry-run', 'Preview restore without modifying files or manifests')
    .action(async (skill: string, options: { server?: string; allServers?: boolean; dryRun?: boolean }) => {
      setCommandName('restore');
      const output = getGlobalOutput();

      if (options.server && options.allServers) {
        return failWithOutputError('E_USAGE', 'Cannot specify both --server and --all-servers');
      }

      const backupPath = getPullBackupDir(resolvedHomeDir, skill);
      if (!(await pathExists(backupPath))) {
        return failWithOutputError(
          'E_BACKUP_NOT_FOUND',
          `No backup found for ${skill}`,
          'Backups are created when config.pull_backup is true (default) and SYNCSKILL_PULL_BACKUP is not 0.'
        );
      }

      const targetPath = await resolveRestoreTargetPath(resolvedHomeDir, skill);
      const preRestoreBackupPath = getRestorePreBackupDir(resolvedHomeDir, skill);
      const scopedServers = options.server ? [options.server] : await listTrackedServers(resolvedHomeDir);
      const updatedAt = new Date().toISOString();

      try {
        const manifestSummary = await markRestoreConflicts(
          resolvedHomeDir,
          skill,
          scopedServers,
          updatedAt,
          Boolean(options.dryRun)
        );

        if (options.dryRun) {
          const conflictTargets = scopedServers.length > 0 ? scopedServers.join(', ') : '(none)';
          output.info(`[dry-run] Would restore ${skill} from ${backupPath}; would mark conflict in: ${conflictTargets}`);
          output.setResultSummary({
            skill,
            restored_from: backupPath,
            restored_to: targetPath,
            pre_restore_backup: preRestoreBackupPath,
            ...manifestSummary
          });
          return;
        }

        await restoreSkillFromPullBackup({
          homeDir: resolvedHomeDir,
          skillName: skill,
          targetPath
        });

        output.info(`Restored ${skill} from ${backupPath}`);
        output.info(`Pre-restore backup saved at ${preRestoreBackupPath}`);
        if (manifestSummary.affected_servers.length > 0) {
          output.info(`Marked conflict in manifests: ${manifestSummary.affected_servers.map(({ server }) => server).join(', ')}`);
        }
        if (manifestSummary.skipped_servers.length > 0) {
          output.info(`Skipped manifests without skill entry: ${manifestSummary.skipped_servers.map(({ server }) => server).join(', ')}`);
        }
        output.info(`Run \`syncskill resolve ${skill}\` to choose final direction.`);
        output.setResultSummary({
          skill,
          restored_from: backupPath,
          restored_to: targetPath,
          pre_restore_backup: preRestoreBackupPath,
          ...manifestSummary
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failWithOutputError(
          'E_RESTORE_FAILED',
          `Failed to restore ${skill}: ${message}`,
          `Manual recovery: restore from ${preRestoreBackupPath} if it exists.`
        );
      }
    });

  program
    .command('push [server]')
    .description('Push local skill changes to one server or all configured servers. Unattended remote cleanup requires -y and --yes-destructive')
    .option('--all', 'Push to all configured servers')
    .option('--dry-run', 'Preview changes without pushing')
    .option('--remote', 'With --dry-run: read the remote disk once (read-only) instead of the cached remote state')
    .option('--timeout <seconds>', 'Per-server timeout in seconds (running rsync, scp, or ssh may continue after the CLI exits)', parseInteger)
    .option('--on-conflict <policy>', 'How to resolve per-server conflicts: keep-local, keep-remote, skip, abort', parseOnConflict)
    .option('-y, --yes', 'Skip confirmation prompts')
    .addOption(new Option('--on-local-deletion <policy>').hideHelp())
    .addOption(new Option('--accept-empty').hideHelp())
    .action(async (server: string | undefined, options: { all?: boolean; dryRun?: boolean; remote?: boolean; timeout?: number; onConflict?: 'keep-local' | 'keep-remote' | 'skip' | 'abort'; yes?: boolean; onLocalDeletion?: string; acceptEmpty?: boolean }) => {
      if (options.acceptEmpty) return refuseAcceptEmpty('push', server);
      if (refuseRemoteWithoutDryRun('push', options)) return;
      try {
        // Issue 411: the mature CLI's push/sync took --on-local-deletion. Here the same need is served
        // by --yes-destructive (or the prompt), and the pull direction has --on-remote-deletion; say so
        // instead of letting commander answer with a bare "unknown option".
        if (options.onLocalDeletion !== undefined) {
          return failWithOutputError(
            'E_USAGE_ON_LOCAL_DELETION',
            '--on-local-deletion is not supported on push',
            'Unattended remote cleanup after a local deletion requires -y and --yes-destructive; the pull direction uses pull --on-remote-deletion'
          );
        }
        const noInteractive = isNoInteractive(program);
        const json = hasJsonOutputEnabled(program);
        const targetServers = await prepareSyncTargetServers(resolvedHomeDir, server, { ...options, noInteractive, json }, 'push');
        if (!targetServers) return;

        const results = await pushToServers(resolvedHomeDir, targetServers, {
          dryRun: options.dryRun,
          ...(options.remote === true ? { remoteRead: true } : {}),
          noRefresh: !program.opts<{ refresh: boolean }>().refresh,
          timeout: options.timeout,
          onConflict: options.onConflict,
          yes: options.yes,
          noInteractive,
          yesDestructive: isYesDestructiveEnabled(program),
          json
        });

        // Tester #477: a dry run's plan (warnings included) was printed from this same result; rows would restate it as
        // "in-sync" pushes that did not happen.
        if (!json && !options.dryRun) {
          for (const result of results) {
            for (const line of formatSkillRows('push', result)) {
              printText('log', line);
            }
          }
        }

        getGlobalOutput().setResultSummary(summarizePushResults(results));
        exitForRemoteFallback(results.map((result) => result.remote_state));

        // #623: the other skills were pushed; a per-skill transport failure still fails the command.
        if (results.some((result) => (result.failed ?? []).length > 0)) getGlobalOutput().exit(ExitCode.NETWORK_ERROR);

        if (shouldExitDirtySkip(results, {
          strict: isStrictMode(),
          dryRun: options.dryRun,
          countSkips: countPushSkips,
          hasSuccessfulTarget: hasSuccessfulPushTarget
        })) {
          getGlobalOutput().exit(ExitCode.DIRTY_SKIP);
        }
      } catch (error) {
        handleSyncCommandError(error);
      }
    });

  program
    .command('pull [server]')
    .description('Pull remote skill changes from one server or all configured servers')
    .option('--all', 'Pull from all configured servers')
    .option('--dry-run', 'Preview changes without pulling')
    .option('--remote', 'With --dry-run: read the remote disk once (read-only) instead of the cached remote state')
    .option('--timeout <seconds>', 'Per-server timeout in seconds (running rsync, scp, or ssh may continue after the CLI exits)', parseInteger)
    .option('--cross-server-policy <policy>', 'How to resolve cross-server conflicts: first-wins, last-wins, abort, prompt, or server:<name>')
    .option('--on-conflict <policy>', 'How to resolve per-server conflicts: keep-local, keep-remote, skip, abort', parseOnConflict)
    .option('--on-remote-deletion <policy>', 'How to handle remote deletions: keep-local, delete, prompt', parseOnDeletion)
    .addOption(new Option('--on-deletion <policy>').hideHelp().argParser(parseOnDeletion))
    .option('-y, --yes', 'Skip confirmation prompts')
    .addOption(new Option('--accept-empty').hideHelp())
    .action(async (
      server: string | undefined,
      options: {
        all?: boolean;
        dryRun?: boolean;
        remote?: boolean;
        timeout?: number;
        pullBackup?: boolean;
        yes?: boolean;
        acceptEmpty?: boolean;
        crossServerPolicy?: string;
        onConflict?: 'keep-local' | 'keep-remote' | 'skip' | 'abort';
        onRemoteDeletion?: 'keep-local' | 'delete' | 'prompt';
        onDeletion?: 'keep-local' | 'delete' | 'prompt';
      }
    ) => {
      if (options.acceptEmpty) return refuseAcceptEmpty('pull', server);
      if (refuseRemoteWithoutDryRun('pull', options)) return;
      try {
        const noInteractive = isNoInteractive(program);
        const json = hasJsonOutputEnabled(program);
        const targetServers = await prepareSyncTargetServers(resolvedHomeDir, server, { ...options, noInteractive, json }, 'pull');
        if (!targetServers) return;

        const results = await pullFromServers(resolvedHomeDir, targetServers, {
          dryRun: options.dryRun,
          ...(options.remote === true ? { remoteRead: true } : {}),
          timeout: options.timeout,
          pullBackup: options.pullBackup,
          yes: options.yes,
          noInteractive,
          ...(json ? { json: true } : {}),
          crossServerPolicy: options.crossServerPolicy,
          onConflict: options.onConflict,
          onDeletion: options.onRemoteDeletion ?? options.onDeletion
        });

        if (!json) {
          for (const result of results) {
            for (const line of formatSkillRows('pull', result)) {
              printText('log', line);
            }
          }
        }

        getGlobalOutput().setResultSummary(summarizePullResults(results, options.dryRun));
        exitForRemoteFallback(results.map((result) => result.remote_state));

        if (shouldExitDirtySkip(results, {
          strict: isStrictMode(),
          dryRun: options.dryRun,
          countSkips: countPullSkips,
          hasSuccessfulTarget: hasSuccessfulPullTarget
        })) {
          getGlobalOutput().exit(ExitCode.DIRTY_SKIP);
        }
      } catch (error) {
        handleSyncCommandError(error);
      }
    });

  program
    .command('sync [server]')
    .description('Pull then push changes for one server or all configured servers')
    .option('--all', 'Sync all configured servers')
    .option('--dry-run', 'Preview changes without syncing')
    .option('--remote', 'With --dry-run: read the remote disk once (read-only) instead of the cached remote state')
    .option('--timeout <seconds>', 'Per-server timeout in seconds (running rsync, scp, or ssh may continue after the CLI exits)', parseInteger)
    .option('--cross-server-policy <policy>', 'How to resolve cross-server conflicts: first-wins, last-wins, abort, prompt, or server:<name>')
    .option('--on-conflict <policy>', 'How to resolve per-server conflicts: keep-local, keep-remote, skip, abort', parseOnConflict)
    .option('--on-remote-deletion <policy>', 'How to handle remote deletions: keep-local, delete, prompt', parseOnDeletion)
    .addOption(new Option('--on-deletion <policy>').hideHelp().argParser(parseOnDeletion))
    .option('-y, --yes', 'Skip confirmation prompts')
    .addOption(new Option('--on-local-deletion <policy>').hideHelp())
    .addOption(new Option('--accept-empty').hideHelp())
    .action(async (
      server: string | undefined,
      options: {
        all?: boolean;
        dryRun?: boolean;
        remote?: boolean;
        timeout?: number;
        pullBackup?: boolean;
        yes?: boolean;
        acceptEmpty?: boolean;
        onLocalDeletion?: string;
        crossServerPolicy?: string;
        onConflict?: 'keep-local' | 'keep-remote' | 'skip' | 'abort';
        onRemoteDeletion?: 'keep-local' | 'delete' | 'prompt';
        onDeletion?: 'keep-local' | 'delete' | 'prompt';
      }
    ) => {
      if (options.acceptEmpty) return refuseAcceptEmpty('sync', server);
      if (refuseRemoteWithoutDryRun('sync', options)) return;
      try {
        if (options.onLocalDeletion !== undefined) {
          return failWithOutputError(
            'E_USAGE_ON_LOCAL_DELETION',
            '--on-local-deletion is not supported on sync',
            'Unattended remote cleanup after a local deletion requires -y and --yes-destructive; the pull direction uses --on-remote-deletion'
          );
        }
        const noInteractive = isNoInteractive(program);
        const globalOptions = program.opts<{ refresh: boolean }>();
        const json = hasJsonOutputEnabled(program);
        const targetServers = await prepareSyncTargetServers(resolvedHomeDir, server, { ...options, noInteractive, json }, 'sync');
        if (!targetServers) return;

        const results = await syncServers(resolvedHomeDir, targetServers, {
          dryRun: options.dryRun,
          ...(options.remote === true ? { remoteRead: true } : {}),
          noRefresh: !globalOptions.refresh,
          timeout: options.timeout,
          pullBackup: options.pullBackup,
          yes: options.yes,
          noInteractive,
          yesDestructive: isYesDestructiveEnabled(program),
          json,
          crossServerPolicy: options.crossServerPolicy,
          onConflict: options.onConflict,
          onDeletion: options.onRemoteDeletion ?? options.onDeletion
        });

        if (!json) {
          for (const result of results) {
            for (const line of formatSkillRows('pull', result.pull)) {
              printText('log', line);
            }
          }

          // Tester #477: under --dry-run the push plan was printed from this result already.
          for (const result of options.dryRun ? [] : results) {
            for (const line of formatSkillRows('push', result.push)) {
              printText('log', line);
            }
          }
        }

        const allConflicts: Array<{ server: string; skill: string }> = [];
        for (const result of results) {
          for (const skill of result.pull.conflicted_skills) {
            allConflicts.push({ server: result.server, skill });
          }
          for (const skill of result.push.conflicted_skills) {
            if (!allConflicts.some(c => c.server === result.server && c.skill === skill)) {
              allConflicts.push({ server: result.server, skill });
            }
          }
        }

        if (!program.opts<{ json?: boolean }>().json && allConflicts.length > 0) {
          console.log('\nConflicts skipped:');
          for (const c of allConflicts) {
            console.log(`  ${c.skill} (${c.server})`);
          }
          console.log('\nRun `syncskill resolve <skill>` to resolve conflicts.');
        }

        getGlobalOutput().setResultSummary(summarizeSyncResults(results));
        exitForRemoteFallback(results.map((result) => result.push.remote_state ?? result.pull.remote_state));

        if (results.some((result) => (result.push.failed ?? []).length > 0)) getGlobalOutput().exit(ExitCode.NETWORK_ERROR);

        if (shouldExitDirtySkip(results, {
          strict: isStrictMode(),
          dryRun: options.dryRun,
          countSkips: countSyncSkips,
          hasSuccessfulTarget: hasSuccessfulSyncTarget
        })) {
          getGlobalOutput().exit(ExitCode.DIRTY_SKIP);
        }
      } catch (error) {
        handleSyncCommandError(error);
      }
    });

  function formatAge(ms: number): string {
    const hours = Math.floor(ms / 3_600_000);
    if (hours >= 24) return `${Math.floor(hours / 24)}d`;
    if (hours >= 1) return `${hours}h`;
    return `${Math.max(1, Math.round(ms / 60_000))}m`;
  }

  program
    .command('prune [server]')
    .description('Remove stale staging trees an interrupted push left on the remote, and put back a crash-orphaned backup (dry run unless --apply)')
    .option('--all', 'Prune all configured servers')
    .option('--apply', 'Delete the staged trees, or restore the backups, instead of listing them')
    .option('--older-than <hours>', 'Only prune staging trees older than this many hours', parseInteger, 24)
    .option('--recover-backups', 'Also restore a .<skill>.backup-* tree whose live tree a crash between renames removed')
    .action(async (server: string | undefined, options: { all?: boolean; apply?: boolean; olderThan?: number; recoverBackups?: boolean }) => {
      try {
        const noInteractive = isNoInteractive(program);
        const targetServers = await prepareSyncTargetServers(resolvedHomeDir, server, { ...options, noInteractive, json: hasJsonOutputEnabled(program) }, 'prune');
        if (!targetServers) return;

        const config = await loadConfig(resolvedHomeDir);
        const runtime = createTransportRuntime();
        const hours = typeof options.olderThan === 'number' && Number.isFinite(options.olderThan) ? options.olderThan : 24;
        const olderThanMs = Math.max(0, hours) * 3_600_000;
        const results: Array<{ server: string; result: RemoteStagingPruneResult; backups?: RemoteBackupRecoverResult }> = [];
        // #522: one unreachable or old server used to abort `prune --all` before the others were asked.
        const failures: Array<{ server: string; code: string; message: string }> = [];
        for (const name of targetServers) {
          try {
            const configured = getConfiguredServer(config, name);
            results.push({
              server: name,
              result: await pruneRemoteStaging(configured, runtime, { apply: options.apply, olderThanMs }),
              ...(options.recoverBackups === true
                ? { backups: await recoverRemoteBackups(configured, runtime, { apply: options.apply }) }
                : {})
            });
          } catch (error) {
            const parsed = parseStructuredError(error);
            failures.push({ server: name, code: parsed?.code ?? 'E_UNEXPECTED', message: parsed?.message ?? (error instanceof Error ? error.message : String(error)) });
          }
        }
        const serversPayload = () => results.map(({ server: name, result, backups }) => ({
          server: name,
          ...result,
          ...(backups === undefined ? {} : { backups })
        }));
        const finishFailures = (): void => {
          if (failures.length === 0) return;
          const output = getGlobalOutput();
          let exitCode: number = ExitCode.GENERAL_ERROR;
          failures.forEach((failure, index) => {
            const code = output.error(failure.code, failure.message);
            if (index === 0) exitCode = code;
          });
          output.setResultSummary({ servers: serversPayload(), failed: failures });
          getGlobalOutput().exit(exitCode);
        };

        const json = program.opts<{ json?: boolean }>().json === true;
        if (json) {
          finishFailures();
          getGlobalOutput().setResultSummary({ servers: serversPayload() });
          return;
        }

        let total = 0;
        for (const { server: name, result } of results) {
          if (result.pruned.length === 0) {
            const note = result.skipped.length > 0 ? ` (${result.skipped.length} not old enough)` : '';
            console.log(`${name}: no stale staging trees${note}`);
            continue;
          }
          for (const row of result.pruned) {
            total += row.bytes;
            console.log(`${name}: ${options.apply ? 'removed' : 'would remove'} ${row.name} (${formatAge(row.age_ms)}, ${row.bytes} B)`);
          }
        }
        for (const { server: name, backups } of results) {
          if (backups === undefined) continue;
          for (const row of backups.recovered) {
            console.log(`${name}: ${options.apply ? 'restored' : 'would restore'} ${row.skill} from ${row.from} (its live tree is gone)`);
          }
          for (const row of backups.skipped) {
            // A live tree is real content; two backups are a judgement call. Neither is code's to delete.
            console.log(`${name}: left ${row.skill} alone (${row.reason}); backups: ${row.backups.join(', ')}`);
          }
        }
        if (!options.apply && total > 0) {
          console.log(`Dry run: ${total} B reclaimable. Re-run with --apply to delete.`);
        }
        finishFailures();
        getGlobalOutput().setResultSummary({ applied: options.apply === true, total_bytes: total });
      } catch (error) {
        handleSyncCommandError(error);
      }
    });

  program
    .command('doctor')
    .description('Diagnose and repair config issues; duplicate underlying agent directories are warned, not auto-fixed')
    .option('--fix', 'Interactively fix issues')
    .option('--dry-run', 'Preview fixes without applying')
    .option('-y, --yes', 'Auto-fix all auto-fixable issues without prompting')
    .action(async (options: { fix?: boolean; dryRun?: boolean; yes?: boolean }) => {
      const { skillsDir } = getSyncPaths(resolvedHomeDir);

      let config: SyncSkillConfig;
      try {
        config = await loadConfig(resolvedHomeDir);
      } catch (error) {
        console.error('Failed to load config:', error instanceof Error ? error.message : error);
        const parsed = parseStructuredError(error);
        return getGlobalOutput().exit(parsed ? errorCodeToExitCode(parsed.code) : ExitCode.GENERAL_ERROR);
      }

      const report = await diagnoseConfig(config, skillsDir, resolvedHomeDir);

      if (!options.fix) {
        if (hasJsonOutputEnabled(program)) {
          getGlobalOutput().setResultSummary({
            errors: report.errors,
            warnings: report.warnings,
            fixed: [],
            skipped: []
          });
          getGlobalOutput().exit(report.canProceed ? ExitCode.SUCCESS : ExitCode.CONFIG_ERROR);
          return;
        }

        console.log(formatDiagnosticReport(report));
        if (Object.keys(config.servers).some((name) => {
          try {
            getConfiguredServer(config, name);
            return true;
          } catch {
            return false;
          }
        })) {
          console.log('\nDoctor did not check remotes. To check SSH, Node, receiver and manifest, run `syncskill remote check` with a configured server name. Reuse the same config selection (--sync-dir, --config, or environment overrides).');
        }
        getGlobalOutput().exit(report.canProceed ? ExitCode.SUCCESS : ExitCode.CONFIG_ERROR);
      }

      if (report.isHealthy) {
        console.log('✓ No issues found. Config is healthy.');
        return;
      }

      const allItems = [...report.errors, ...report.warnings];
      const unmanagedLinkedSkills = new Set(allItems
        .filter((item) => item.code === DiagnosticCode.LINK_UNMANAGED)
        .map((item) => item.path.slice(item.path.lastIndexOf('/') + 1)));
      const autoFixableItems = allItems.filter((item) =>
        isRegistryDiagnostic(item.code)
        || (item.code === DiagnosticCode.SKILL_NOT_FOUND
          && !report.unreadableSources?.length
          && !unmanagedLinkedSkills.has(item.path.slice('links.'.length)))
        || item.code === DiagnosticCode.SKILL_NAME_INVALID
        || item.code === DiagnosticCode.AGENT_NOT_CONFIGURED
        || item.code === DiagnosticCode.AGENT_PATH_INVALID
        || (item.code === DiagnosticCode.SOURCE_PATH_INVALID && !report.unreadableSources?.includes(item.path.slice('sources.'.length)))
        || (item.code === DiagnosticCode.LINK_DANGLING && !report.unreadableSources?.length)
      );
      const manualItems = allItems.filter((item) => !autoFixableItems.includes(item));

      console.log(`Found ${autoFixableItems.length} auto-fixable issue${autoFixableItems.length !== 1 ? 's' : ''}.\n`);

      if (autoFixableItems.length === 0) {
        if (manualItems.length > 0) {
          console.log('Remaining manual issues:');
          for (const item of manualItems) {
            const displayed = formatDiagnosticItem(item);
            console.log(`⚠ ${displayed.path}`);
            console.log(`  ${displayed.message}`);
            if (displayed.suggestion) console.log(`  Fix: ${displayed.suggestion}`);
          }
          console.log('');
        }

        if (options.dryRun) {
          console.log('[dry-run] No auto-fixable issues would be applied.');
        } else {
          console.log('No auto-fixable issues were applied.');
        }
        return;
      }

      if (manualItems.length > 0) {
        console.log('Manual issues requiring user attention:');
        for (const item of manualItems) {
          const displayed = formatDiagnosticItem(item);
          console.log(`⚠ ${displayed.path}`);
          console.log(`  ${displayed.message}`);
          if (displayed.suggestion) console.log(`  Fix: ${displayed.suggestion}`);
        }
        console.log('');
      }


      let configChanged = false;
      let registryChanged = false;

      for (const item of autoFixableItems) {
        const displayed = formatDiagnosticItem(item);
        const shouldFix = options.yes || (await (async () => {
          if (isNoInteractive(program)) {
            return failForNoInteractive();
          }

          return confirm({
            message: `${displayed.suggestion ?? `Fix ${displayed.path}`}?`,
            default: true
          });
        })());

        if (shouldFix) {
          if (item.code === DiagnosticCode.LINK_DANGLING) {
            // Tester #510: the config entry alone does not remove the symlink; drop both, so a later `link build` can
            // recreate the link if the skill comes back.
            if (!options.dryRun) {
              const match = /^agents\.([^/]+)\/(.+)$/.exec(item.path);
              if (match !== null) {
                await unlinkSkillFromAgent(resolvedHomeDir, match[2], match[1]);
                if (config.links[match[2]] !== undefined) {
                  config.links[match[2]] = config.links[match[2]].filter((agent) => agent !== match[1]);
                  if (config.links[match[2]].length === 0) delete config.links[match[2]];
                  configChanged = true;
                }
              }
            }
          } else if (isRegistryDiagnostic(item.code)) {
            // Handle registry repairs
            if (!options.dryRun) {
              await repairRegistry(
                resolvedHomeDir,
                config,
                { errors: [], warnings: [item], isHealthy: false, canProceed: true },
                { rebuildRegistry: true }
              );
              registryChanged = true;
            }
          } else {
            // Handle config repairs
            const repairOpts: RepairOptions = {
              removeInvalidSkillLinks: item.code === 'SKILL_NOT_FOUND' || item.code === 'SKILL_NAME_INVALID',
              removeInvalidAgentLinks: item.code === 'AGENT_NOT_CONFIGURED',
              removeInvalidAgents: item.code === 'AGENT_PATH_INVALID',
              removeInvalidSources: item.code === 'SOURCE_PATH_INVALID'
            };

            if (!options.dryRun) {
              config = repairConfig(config, { errors: [], warnings: [item], isHealthy: false, canProceed: true }, repairOpts);
              configChanged = true;
            }
          }
          console.log(`✓ Fixed ${displayed.path}`);
        } else {
          console.log(`⊘ Skipped ${displayed.path}`);
        }
      }

      if (!options.dryRun) {
        if (configChanged) {
          await saveConfig(config, resolvedHomeDir);
        }
        if (configChanged || registryChanged) {
          console.log('\nChanges saved.');
        } else {
          console.log('\nNo auto-fixable issues were applied.');
        }
      } else {
        console.log('\n[dry-run] No changes written.');
      }
    });

  program.action(async () => {
    const summary = await loadDashboardSummary(resolvedHomeDir);
    console.log(formatDashboardSummary(summary));
  });

  return program;
}

class CliExit extends Error {
  constructor(readonly code: number) {
    super();
  }
}

export async function runCli(argv: string[], homeDir?: string): Promise<void> {
  setGlobalOutput(createOutput({ json: false, noColor: false }));
  try {
    await createProgram(homeDir, (code) => { throw new CliExit(code); }).parseAsync(argv);
  } catch (error) {
    let code: number;
    if (error instanceof CliExit) {
      code = error.code;
    } else {
      const parsed = parseStructuredError(error);
      const output = getGlobalOutput();
      code = output.error(parsed?.code ?? 'E_UNEXPECTED', parsed?.message ?? (error instanceof Error ? error.message : String(error)));
      output.finish(code);
    }
    // Drain the CLI output without waiting for an SSH or rsync process that timed out.
    await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => {
      stream.write('', () => resolve());
    })));
    process.exit(code);
  }
}

import { fileURLToPath } from 'node:url';
import { readFileSync, realpathSync } from 'node:fs';

const entryArg = process.argv[1];

if (typeof entryArg === 'string') {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const entryFile = realpathSync(entryArg);

    if (thisFile === entryFile) {
      void runCli(process.argv);
    }
  } catch {
    // Ignore errors from realpath (e.g., file not found)
  }
}
