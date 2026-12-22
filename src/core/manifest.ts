import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { getSyncPaths } from '../config/config.js';
import { reconcileManifest } from './conflict.js';
import { isValidSkillName } from './skill-name.js';
import { isNotFoundError, writeJsonAtomic } from '../utils/utils.js';

/** `create: false` (tester #474, read-only commands) reads a missing skills directory as empty instead of creating it. */
export async function listLocalSkillNames(homeDir: string, create = true): Promise<string[]> {
  const { skillsDir } = getSyncPaths(homeDir);

  if (create) await mkdir(skillsDir, { recursive: true });

  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch (error) {
    if (!create && isNotFoundError(error)) return [];
    throw error;
  }

  return entries
    .filter((entry) => entry.isDirectory() && isValidSkillName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function isGitMetadata(name: string): boolean {
  return name.toLowerCase() === '.git';
}

export function isRepresentableGitEntry(name: string, atPayloadRoot: boolean): boolean {
  // The legacy JSON maps assign relative paths as properties on ordinary objects.
  return !name.includes('\\') && (!atPayloadRoot || name !== '__proto__');
}

export const GIT_METADATA_RSYNC_PATTERN = '.[gG][iI][tT]';
export class GitMetadataInSkill extends Error {
  constructor() { super('Git checkout metadata is not part of a managed skill'); }
}

export async function hasGitMetadata(dir: string): Promise<boolean> {
  try {
    await collectSkillFiles(dir, { rejectGitMetadata: true, entriesOnly: true });
    return false;
  } catch (error) {
    if (error instanceof GitMetadataInSkill) return true;
    throw error;
  }
}

export async function hashSkillDirectory(skillDir: string, options: { excludeGitMetadata?: boolean; rejectGitMetadata?: boolean; requireJsonPaths?: boolean } = {}): Promise<string> {
  const { excludeGitMetadata = false, rejectGitMetadata = false, requireJsonPaths = excludeGitMetadata } = options;
  const files = await collectSkillFiles(skillDir, { excludeGitMetadata, rejectGitMetadata, requireJsonPaths });
  const hash = createHash('md5');

  for (const file of files) {
    hash.update(Buffer.from(file.relativePath, 'utf8'));
    hash.update(await readFile(file.path));
  }

  return hash.digest('hex');
}

export type ManifestDirection = 'push' | 'pull' | 'skip' | 'conflict';
/** Spec 2026-12-02 §5.2: `missing-local` is a recorded skill with no content anywhere, all sources readable. */
export type ManifestStatus = 'in-sync' | 'local-changed' | 'remote-changed' | 'conflict' | 'new' | 'missing-local' | 'remote-unverifiable';
/** Spec 2026-12-02 §5.1. `missing` is the only presence that can become a deletion, and only with every source readable. */
export type LocalPresence = 'present' | 'missing' | 'ignored' | 'unverifiable';

export interface ManifestSkillState {
  local_hash: string | null;
  remote_hash: string | null;
  recorded_hash: string | null;
  direction: ManifestDirection;
  status: ManifestStatus;
  forced_conflict?: boolean;
  /** In memory only (never written): where the local content stands this run. */
  local_presence?: LocalPresence;
  /** Spec 2026-12-02 §5.3: the remote entry is not a real directory; its last known remote_hash is kept. */
  remote_presence?: 'unverifiable';
}

export interface ServerManifest {
  version: 1;
  server: string;
  updated_at: string;
  skills: Record<string, ManifestSkillState>;
}

export interface ManifestHistoryEntry {
  skill: string;
  server: string;
  old_hash: string | null;
  new_hash: string | null;
  direction: 'local' | 'remote';
  updated_at: string;
}

export interface ManifestHistory {
  version: 1;
  entries: ManifestHistoryEntry[];
}

export async function buildLocalSkillHashes(homeDir: string, create = true): Promise<Record<string, string>> {
  const { skillsDir } = getSyncPaths(homeDir);
  const skillNames = await listLocalSkillNames(homeDir, create);
  const entries = await Promise.all(
    skillNames.map(async (skillName) => [skillName, await hashSkillDirectory(join(skillsDir, skillName))] as const)
  );

  return Object.fromEntries(entries);
}

export function createEmptyManifest(server: string, updatedAt = nowIso()): ServerManifest {
  return {
    version: 1,
    server,
    updated_at: updatedAt,
    skills: {}
  };
}

/** Tester #474: a read-only command (status, any --dry-run) refreshes the manifests in memory only. While a preview is
 * set for a manifests directory, loadServerManifest answers from it, so the command sees current disk state and the
 * files stay byte-identical. */
const manifestPreviews = new Map<string, Map<string, ServerManifest>>();

export function setManifestPreview(homeDir: string, manifests: ServerManifest[] | null): void {
  const { manifestsDir } = getSyncPaths(homeDir);
  if (manifests === null) manifestPreviews.delete(manifestsDir);
  else manifestPreviews.set(manifestsDir, new Map(manifests.map((manifest) => [manifest.server, manifest])));
}

export async function loadServerManifest(homeDir: string, server: string): Promise<ServerManifest> {
  const { manifestsDir } = getSyncPaths(homeDir);
  const preview = manifestPreviews.get(manifestsDir)?.get(server);
  if (preview) return structuredClone(preview);
  const manifestFile = join(manifestsDir, `${server}.json`);

  let rawText: string;
  try {
    rawText = await readFile(manifestFile, 'utf8');
  } catch (error) {
    if (isNotFoundError(error)) {
      return createEmptyManifest(server);
    }

    throw error;
  }

  let raw: Partial<ServerManifest>;
  try {
    raw = JSON.parse(rawText) as Partial<ServerManifest>;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    throw new Error(
      `manifest-invalid: ${manifestFile} is not valid JSON (${detail}); restore ${manifestFile}.bak or remove the file to start fresh`
    );
  }

  const version = (raw as { version?: unknown }).version;
  if (isLegacyManifestVersion(version)) {
    throw new Error(
      `E_LOCAL_MANIFEST_LEGACY: ${manifestFile} is manifest version ${String(version)}, which this syncskill does not read; nothing was changed. ` +
        `Run \`syncskill refresh ${server} --remote\` to rebuild it from the remote disk (the original is kept as ${legacyArchiveBaseName(server, version)}.json)`
    );
  }

  return {
    version: 1,
    server,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : nowIso(),
    skills: Object.fromEntries(
      Object.entries(raw.skills ?? {}).map(([skill, state]) => [skill, normalizeSkillState(state)])
    )
  };
}

/** Spec 2026-12-02 §5.3: a `version` that is present and not 1 is a manifest this code must not interpret. */
export function isLegacyManifestVersion(version: unknown): boolean {
  return version !== undefined && version !== null && version !== 1;
}

export function legacyVersionTag(version: unknown): string {
  return String(version).replace(/[^A-Za-z0-9._-]/g, '_');
}

const LEGACY_ARCHIVE_SEPARATOR = '.legacy-v';
const LEGACY_ARCHIVE_TAG = /^\d[A-Za-z0-9._-]*$/;

function legacyArchiveBaseName(server: string, version: unknown): string {
  return `${server}${LEGACY_ARCHIVE_SEPARATOR}${legacyVersionTag(version)}`;
}

export function isLegacyArchiveBaseName(name: string): boolean {
  const marker = name.lastIndexOf(LEGACY_ARCHIVE_SEPARATOR);
  return marker > 0 && LEGACY_ARCHIVE_TAG.test(name.slice(marker + LEGACY_ARCHIVE_SEPARATOR.length));
}

/**
 * Spec 2026-12-02 §5.3: `refresh --remote` is the one command that may replace a legacy local manifest. It copies the
 * file once to `<server>.legacy-v<N>.json` (an existing copy is never overwritten) and reports true, so the caller
 * rebuilds from an empty baseline.
 */
export async function setAsideLegacyLocalManifest(homeDir: string, server: string): Promise<boolean> {
  const { manifestsDir } = getSyncPaths(homeDir);
  const manifestFile = join(manifestsDir, `${server}.json`);
  let version: unknown;
  try {
    version = (JSON.parse(await readFile(manifestFile, 'utf8')) as { version?: unknown }).version;
  } catch {
    return false;
  }
  if (!isLegacyManifestVersion(version)) return false;
  try {
    await copyFile(manifestFile, join(manifestsDir, `${legacyArchiveBaseName(server, version)}.json`), constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return true;
}

export async function saveServerManifest(homeDir: string, manifest: ServerManifest): Promise<void> {
  const { manifestsDir } = getSyncPaths(homeDir);
  await mkdir(manifestsDir, { recursive: true });
  await writeJsonAtomic(join(manifestsDir, `${manifest.server}.json`), serializeManifest(manifest));
}

const TRANSIENT_SKILL_FIELDS = new Set(['local_presence']);

/** The manifest file format: per-run fields such as `local_presence` are reported, not stored. */
export function serializeManifest(manifest: ServerManifest): string {
  return `${JSON.stringify(manifest, (key, value) => (TRANSIENT_SKILL_FIELDS.has(key) ? undefined : value), 2)}\n`;
}

/**
 * Spec 2026-12-02 §5.2: a non-read-only command that read both sides and found them equal re-records a stale baseline,
 * so the first one-sided edit after a migration is not judged a conflict.
 */
export function rerecordInSync(
  manifest: ServerManifest,
  observedRemoteHashes: Readonly<Record<string, string>> | undefined,
  blocked?: ReadonlySet<string>
): ServerManifest {
  if (!observedRemoteHashes) return manifest;
  return reconcileManifest({
    ...manifest,
    skills: Object.fromEntries(
      Object.entries(manifest.skills).map(([skill, state]) => [
        skill,
        !blocked?.has(skill) && state.local_presence === 'present' && state.remote_presence !== 'unverifiable' && !state.forced_conflict &&
          state.local_hash !== null && Object.hasOwn(observedRemoteHashes, skill) &&
          state.local_hash === observedRemoteHashes[skill] && state.recorded_hash !== state.local_hash
          ? { ...state, recorded_hash: state.local_hash }
          : state
      ])
    )
  });
}

export async function loadManifestHistory(homeDir: string): Promise<ManifestHistory> {
  const { historyFile } = getSyncPaths(homeDir);

  try {
    const text = await readFile(historyFile, 'utf8');
    let raw: Partial<ManifestHistory>;
    try {
      raw = JSON.parse(text) as Partial<ManifestHistory>;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `E_MANIFEST_HISTORY_CORRUPT: ${historyFile} is not valid JSON (${detail}); restore ${historyFile}.bak or remove the file to start fresh`
      );
    }

    return {
      version: 1,
      entries: Array.isArray(raw.entries) ? raw.entries.flatMap(normalizeHistoryEntry) : []
    };
  } catch (error) {
    if (isNotFoundError(error)) {
      return { version: 1, entries: [] };
    }
    throw error;
  }
}

export async function saveManifestHistory(homeDir: string, history: ManifestHistory): Promise<void> {
  const { historyFile, syncDir } = getSyncPaths(homeDir);
  await mkdir(syncDir, { recursive: true });
  // #489: temp + fsync + rename, previous version kept as .bak (a crash never leaves a truncated history).
  await writeJsonAtomic(historyFile, `${JSON.stringify(history, null, 2)}\n`);
}

export function applyRemoteSnapshot(
  manifest: ServerManifest,
  remoteHashes: Record<string, string>,
  updatedAt: string
): ServerManifest {
  const skillNames = [...new Set([...Object.keys(manifest.skills), ...Object.keys(remoteHashes)])].sort();

  return reconcileManifest({
    ...manifest,
    updated_at: updatedAt,
    skills: Object.fromEntries(
      skillNames.map((skill) => {
        const previous = Object.hasOwn(manifest.skills, skill) ? manifest.skills[skill] : createEmptySkillState();

        return [
          skill,
          {
            ...previous,
            remote_hash: Object.hasOwn(remoteHashes, skill) ? remoteHashes[skill] : null
          }
        ];
      })
    )
  });
}

/**
 * Refresh observations without discarding tracked comparison bases. Named unreadable entries keep their display hash;
 * a tracked but absent entry retains only its prior baseline and local state. Explicit empty recovery can drop those rows.
 */
export function rebuildRemoteManifestFromHashes(
  localManifest: ServerManifest,
  remoteHashes: Record<string, string>,
  unreadable: string[],
  updatedAt: string,
  resetEmpty = false
): ServerManifest {
  const unreadableSet = new Set(unreadable);
  const tracked = resetEmpty ? [] : Object.keys(localManifest.skills).filter((skill) => localManifest.skills[skill]?.recorded_hash != null);
  const skillNames = [...new Set([...Object.keys(remoteHashes), ...unreadable, ...tracked])].sort();

  return reconcileManifest({
    version: 1,
    server: localManifest.server,
    updated_at: updatedAt,
    skills: Object.fromEntries(
      skillNames.map((skill) => {
        const { remote_presence: _stale, ...previous } = Object.hasOwn(localManifest.skills, skill) ? localManifest.skills[skill] : createEmptySkillState();
        return [skill, {
          ...previous,
          remote_hash: unreadableSet.has(skill) ? previous.remote_hash : Object.hasOwn(remoteHashes, skill) ? remoteHashes[skill] : null,
          ...(unreadableSet.has(skill) ? { remote_presence: 'unverifiable' as const } : {})
        }];
      })
    )
  });
}

export function collectRemoteHistoryEntries(
  previous: ServerManifest,
  next: ServerManifest,
  updatedAt: string
): ManifestHistoryEntry[] {
  const skillNames = [...new Set([...Object.keys(previous.skills), ...Object.keys(next.skills)])].sort();

  return skillNames.flatMap((skill) => {
    const before = previous.skills[skill]?.remote_hash ?? null;
    const after = next.skills[skill]?.remote_hash ?? null;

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

export function finalizePushedSkills(
  manifest: ServerManifest,
  skills: string[],
  updatedAt: string
): ServerManifest {
  return reconcileManifest({
    ...manifest,
    updated_at: updatedAt,
    skills: Object.fromEntries(
      Object.entries(manifest.skills).map(([skill, state]) => {
        if (!skills.includes(skill) || state.local_hash === null) {
          return [skill, state];
        }

        return [
          skill,
          {
            ...state,
            remote_hash: state.local_hash,
            recorded_hash: state.local_hash
          }
        ];
      })
    )
  });
}

export function finalizePulledSkills(
  manifest: ServerManifest,
  skills: string[],
  updatedAt: string
): ServerManifest {
  return reconcileManifest({
    ...manifest,
    updated_at: updatedAt,
    skills: Object.fromEntries(
      Object.entries(manifest.skills).map(([skill, state]) => {
        if (!skills.includes(skill) || state.remote_hash === null) {
          return [skill, state];
        }

        return [
          skill,
          {
            ...state,
            local_hash: state.remote_hash,
            recorded_hash: state.remote_hash
          }
        ];
      })
    )
  });
}

export async function refreshLocalManifest(
  homeDir: string,
  server: string,
  updatedAt = nowIso(),
  persist = true,
  base?: ServerManifest,
  local?: { hashes: Record<string, string>; presence: (skill: string) => LocalPresence }
): Promise<ServerManifest> {
  const manifest = base ?? await loadServerManifest(homeDir, server);
  const history = await loadManifestHistory(homeDir);
  const localHashes = local?.hashes ?? await buildLocalSkillHashes(homeDir, persist);
  const skillNames = [...new Set([...Object.keys(manifest.skills), ...Object.keys(localHashes)])].sort();
  const nextSkills: Record<string, ManifestSkillState> = Object.create(null);

  for (const skill of skillNames) {
    const previous = Object.hasOwn(manifest.skills, skill) ? manifest.skills[skill] : createEmptySkillState();
    const nextLocalHash = Object.hasOwn(localHashes, skill) ? localHashes[skill] : null;

    if (previous.local_hash !== null && previous.local_hash !== nextLocalHash) {
      history.entries.push({
        skill,
        server: 'local',
        old_hash: previous.local_hash,
        new_hash: nextLocalHash,
        direction: 'local',
        updated_at: updatedAt
      });
    }

    nextSkills[skill] = {
      ...previous,
      local_hash: nextLocalHash,
      ...(local ? { local_presence: local.presence(skill) } : {})
    };
  }

  const nextManifest: ServerManifest = {
    ...manifest,
    updated_at: updatedAt,
    skills: nextSkills
  };

  if (persist) {
    await saveServerManifest(homeDir, nextManifest);
    await saveManifestHistory(homeDir, history);
  }

  return nextManifest;
}

function nowIso(): string {
  return new Date().toISOString();
}

function createEmptySkillState(): ManifestSkillState {
  return {
    local_hash: null,
    remote_hash: null,
    recorded_hash: null,
    direction: 'skip',
    status: 'in-sync'
  };
}

function normalizeSkillState(value: unknown): ManifestSkillState {
  const state = (value ?? {}) as Partial<ManifestSkillState>;

  return {
    local_hash: typeof state.local_hash === 'string' ? state.local_hash : null,
    remote_hash: typeof state.remote_hash === 'string' ? state.remote_hash : null,
    recorded_hash: typeof state.recorded_hash === 'string' ? state.recorded_hash : null,
    direction: state.direction === 'push' || state.direction === 'pull' || state.direction === 'conflict' ? state.direction : 'skip',
    status:
      state.status === 'local-changed' ||
      state.status === 'remote-changed' ||
      state.status === 'conflict' ||
      state.status === 'new' ||
      state.status === 'missing-local' ||
      state.status === 'remote-unverifiable'
        ? state.status
        : 'in-sync',
    ...(state.forced_conflict === true ? { forced_conflict: true } : {}),
    ...(state.remote_presence === 'unverifiable' ? { remote_presence: 'unverifiable' as const } : {})
  };
}

/** The stored file's `updated_at` (not a read-only preview's): when the remote state in it was last read. */
export async function readStoredManifestUpdatedAt(homeDir: string, server: string): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(join(getSyncPaths(homeDir).manifestsDir, `${server}.json`), 'utf8')) as { updated_at?: unknown };
    return typeof raw.updated_at === 'string' ? raw.updated_at : null;
  } catch {
    return null;
  }
}

function normalizeHistoryEntry(value: unknown): ManifestHistoryEntry[] {
  if (!isRecord(value)) {
    return [];
  }

  const direction = value.direction === 'local' || value.direction === 'remote' ? value.direction : null;
  const skill = typeof value.skill === 'string' ? value.skill : null;
  const server = typeof value.server === 'string' ? value.server : null;
  const updatedAt = typeof value.updated_at === 'string' ? value.updated_at : null;

  if (direction === null || skill === null || server === null || updatedAt === null) {
    return [];
  }

  return [
    {
      skill,
      server,
      old_hash: typeof value.old_hash === 'string' ? value.old_hash : null,
      new_hash: typeof value.new_hash === 'string' ? value.new_hash : null,
      direction,
      updated_at: updatedAt
    }
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function collectSkillFiles(
  rootDir: string,
  { excludeGitMetadata, rejectGitMetadata, requireJsonPaths, entriesOnly }: {
    excludeGitMetadata?: boolean;
    rejectGitMetadata?: boolean;
    requireJsonPaths?: boolean;
    entriesOnly?: boolean;
  }
): Promise<Array<{ path: string; relativePath: string }>> {
  const files: Array<{ path: string; relativePath: string }> = [];
  let readFailure: unknown;

  async function walk(currentDir: string): Promise<void> {
    try {
      const entries = await readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (isGitMetadata(entry.name)) {
          if (rejectGitMetadata) throw new GitMetadataInSkill();
          if (excludeGitMetadata) continue;
        }
        if (requireJsonPaths && !isRepresentableGitEntry(entry.name, currentDir === rootDir)) {
          throw new Error('Git payload contains a filename that cannot be transferred consistently');
        }
        const path = join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walk(path);
        } else if (!entriesOnly && !entry.isSymbolicLink()) {
          if (!entry.isFile()) {
            const info = await lstat(path).catch((error: unknown) => {
              if (!rejectGitMetadata) throw error;
              readFailure ??= error;
              return null;
            });
            if (!info?.isFile()) continue;
          }
          files.push({ path, relativePath: relative(rootDir, path).replaceAll('\\', '/') });
        }
      }
    } catch (error) {
      if (!rejectGitMetadata || error instanceof GitMetadataInSkill) throw error;
      // Continue checking sibling directories for positive evidence after an incomplete read.
      readFailure ??= error;
    }
  }

  await walk(rootDir);
  if (readFailure !== undefined) throw readFailure;
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}
