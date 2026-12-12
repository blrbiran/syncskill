import { lstat, mkdir, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import { getSyncPaths, isAgentPathContained, loadConfig, type SyncSkillConfig } from '../config/config.js';
import { loadSkillOwnershipState, scanSourceSkillEntries } from '../source.js';
import { isNotFoundError } from '../utils/utils.js';
import { hashSkillDirectory, isGitMetadata, type LocalPresence } from './manifest.js';

interface GitSkill {
  origin: 'git';
  source: string;
  path: string;
  checkout: string;
  dev: number;
  ino: number;
}

type LocalSkill = ({ path: string; origin: 'managed' | `source:${string}` } | GitSkill) & { hash: string };

export interface ResolvedLocalSkills {
  skills: Map<string, LocalSkill>;
  gitFallbacks: Set<string>;
  gitCheckouts: Set<string>;
  ignored: Set<string>;
  unresolved: Set<string>;
  emptyManaged: Set<string>;
  sourceDiscoveryIncomplete: boolean;
  gitDiscoveryIncomplete: boolean;
  sourcesComplete: boolean;
  unreadableSources: string[];
}

async function readableMarker(path: string): Promise<boolean> {
  const marker = join(path, 'SKILL.md');
  try {
    if (!(await stat(marker)).isFile()) return false;
    await readFile(marker);
    return true;
  } catch {
    return false;
  }
}

export async function readableGitMarker(path: string): Promise<boolean> {
  let current = path;
  let components = ['SKILL.md'];
  let links = 0;
  try {
    while (components.length > 0) {
      const name = components.shift()!;
      if (name === '' || name === '.') continue;
      if (name === '..') {
        if (current === path) return false;
        current = dirname(current);
        continue;
      }
      if (isGitMetadata(name)) return false;
      const target = join(current, name);
      const entry = await lstat(target);
      if (entry.isSymbolicLink()) {
        const destination = await readlink(target);
        if (isAbsolute(destination) || ++links > 40) return false;
        components = [...destination.split(sep), ...components];
      } else if (components.length > 0) {
        if (!entry.isDirectory()) return false;
        current = target;
      } else {
        if (!entry.isFile()) return false;
        await readFile(target);
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export async function verifyGitSkill(skill: GitSkill): Promise<boolean> {
  try {
    if (!isAgentPathContained(skill.path, skill.checkout) || await realpath(skill.path) !== skill.path) return false;
    const entry = await lstat(skill.path);
    return entry.isDirectory() && entry.dev === skill.dev && entry.ino === skill.ino && await readableGitMarker(skill.path);
  } catch {
    return false;
  }
}

export async function resolveLocalSkills(homeDir: string, create = true, config?: SyncSkillConfig | null): Promise<ResolvedLocalSkills> {
  const { skillsDir } = getSyncPaths(homeDir);
  const skills = new Map<string, LocalSkill>();
  const gitFallbacks = new Set<string>();
  const gitCheckouts = new Set<string>();
  const ignored = new Set<string>();
  const unresolved = new Set<string>();
  const emptyManaged = new Set<string>();
  let sourceDiscoveryIncomplete = false;
  let gitDiscoveryIncomplete = false;
  const unreadable = new Set<string>();
  const markUnresolved = (name: string, source: string) => {
    unresolved.add(name);
    unreadable.add(source);
  };

  const sources = (config === undefined ? await loadConfig(homeDir).catch(() => null) : config)?.sources ?? {};
  const scans = new Map(await Promise.all(Object.entries(sources).map(async ([name, def]) =>
    [name, await scanSourceSkillEntries(homeDir, name, def)] as const
  )));
  const bySkill = new Map<string, Array<{ source: string; path: string }>>();
  for (const [source, scan] of scans) {
    if (scan.unreadable) {
      sourceDiscoveryIncomplete = true;
      if (scan.type === 'git') gitDiscoveryIncomplete = true;
      unreadable.add(source);
    }
    if (scan.checkout) gitCheckouts.add(scan.checkout);
    for (const entry of scan.entries) {
      const candidates = bySkill.get(entry.name) ?? [];
      candidates.push({ source, path: entry.absolutePath });
      bySkill.set(entry.name, candidates);
    }
  }

  const managedRoot = await lstat(skillsDir).catch(async (error: unknown) => {
    if (isNotFoundError(error)) {
      if (create) await mkdir(skillsDir, { recursive: true });
    } else {
      sourceDiscoveryIncomplete = true;
      unreadable.add('managed skills');
    }
    return null;
  });
  if (managedRoot) {
    const root = await realpath(skillsDir).catch(() => null);
    if (!managedRoot.isDirectory() || !root) {
      sourceDiscoveryIncomplete = true;
      unreadable.add('managed skills');
    } else {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => {
        sourceDiscoveryIncomplete = true;
        unreadable.add('managed skills');
        return [];
      });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.')) continue;
        const path = join(root, entry.name);
        if (entry.isDirectory() && await readableMarker(path)) {
          const hash = await hashSkillDirectory(path).catch(() => null);
          if (hash !== null) {
            skills.set(entry.name, { origin: 'managed', path, hash });
            continue;
          }
        }
        if (entry.isDirectory() && await readdir(path).then((files) => files.length === 0, () => false)) {
          emptyManaged.add(entry.name);
          unreadable.add('managed skills');
        } else {
          markUnresolved(entry.name, 'managed skills');
        }
      }
    }
  }

  let owners: Record<string, string> = {};
  try {
    owners = (await loadSkillOwnershipState(homeDir)).owners;
  } catch {
    unreadable.add('skill ownership');
    for (const name of bySkill.keys()) if (!skills.has(name)) unresolved.add(name);
    return { skills, gitFallbacks, gitCheckouts, ignored, unresolved, emptyManaged, sourceDiscoveryIncomplete: true, gitDiscoveryIncomplete, sourcesComplete: false, unreadableSources: [...unreadable].sort() };
  }
  for (const name of new Set([...bySkill.keys(), ...Object.keys(owners)])) {
    const owner = Object.hasOwn(owners, name) ? owners[name] : undefined;
    const discovered = bySkill.get(name) ?? [];
    const candidates = discovered.filter(({ source }) => (owner === undefined || owner === source) && !scans.get(source)!.ignored.has(name));
    const managed = skills.has(name);
    if (owner !== undefined && scans.get(owner)?.ignored.has(name)) {
      if (!managed) ignored.add(name);
      continue;
    }
    if (candidates.length === 0) {
      if (owner !== undefined && (!managed || scans.get(owner)?.unreadable !== false)) markUnresolved(name, owner);
      else if (!managed && discovered.length > 0) ignored.add(name);
      continue;
    }

    let directLocal = false;
    for (const { source, path } of candidates) {
      if (scans.get(source)!.type !== 'local') continue;
      if (await readableMarker(path)) {
        const hash = await hashSkillDirectory(path).catch(() => null);
        if (hash !== null) {
          if (!managed) skills.set(name, { path, origin: `source:${source}`, hash });
          unresolved.delete(name);
          directLocal = true;
          break;
        }
      }
      markUnresolved(name, source);
    }
    if (directLocal) continue;

    const git = candidates.filter(({ source }) => scans.get(source)!.type === 'git');
    if (git.length !== 1) {
      for (const { source } of git.length > 1 ? git : candidates) markUnresolved(name, source);
      continue;
    }
    const { source, path } = git[0];
    const scan = scans.get(source)!;
    const entry = await lstat(path).catch(() => null);
    const uncertainCompetitor = owner === undefined && [...scans].some(([other, candidate]) =>
      other !== source && candidate.unreadable && candidate.type !== 'http' && !candidate.ignored.has(name));
    if (scan.unreadable || uncertainCompetitor || !scan.checkout || !entry) {
      markUnresolved(name, source);
      continue;
    }
    const skill: GitSkill = { origin: 'git', source, path, checkout: scan.checkout, dev: entry.dev, ino: entry.ino };
    const hash = await verifyGitSkill(skill) ? await hashSkillDirectory(path, { excludeGitMetadata: true }).catch(() => null) : null;
    if (hash === null) {
      markUnresolved(name, source);
      continue;
    }
    gitFallbacks.add(name);
    if (!managed) skills.set(name, { ...skill, hash });
    unresolved.delete(name);
  }

  return { skills, gitFallbacks, gitCheckouts, ignored, unresolved, emptyManaged, sourceDiscoveryIncomplete, gitDiscoveryIncomplete, sourcesComplete: unreadable.size === 0, unreadableSources: [...unreadable].sort() };
}

export async function hasReadableSkillFile(resolved: ResolvedLocalSkills, skill: string): Promise<boolean> {
  const source = resolved.skills.get(skill);
  if (!source) return false;
  return source.origin === 'git' ? verifyGitSkill(source) : readableMarker(source.path);
}

export function presenceOf(resolved: ResolvedLocalSkills, skill: string): LocalPresence {
  if (resolved.skills.has(skill)) return 'present';
  if (resolved.ignored.has(skill)) return 'ignored';
  if (resolved.unresolved.has(skill) || resolved.sourceDiscoveryIncomplete) return 'unverifiable';
  return 'missing';
}

/** R8: direct local sources live in a person's own directory. */
export function isSourceBacked(resolved: ResolvedLocalSkills, skill: string, homeDir: string, registryPath?: string): boolean {
  if (resolved.skills.get(skill)?.origin.startsWith('source:') === true) return true;
  if (registryPath === undefined) return false;
  const inside = relative(getSyncPaths(homeDir).syncDir, registryPath);
  return inside.startsWith('..') || isAbsolute(inside);
}

export async function buildLocalState(homeDir: string, create = true): Promise<{ hashes: Record<string, string>; resolved: ResolvedLocalSkills }> {
  const resolved = await resolveLocalSkills(homeDir, create);
  return { hashes: Object.fromEntries([...resolved.skills].map(([name, skill]) => [name, skill.hash])), resolved };
}
