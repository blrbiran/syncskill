import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { getSyncPaths, loadConfig, type SyncSkillConfig } from '../config/config.js';
import { resolveLinkedSkillSourcePath, scanSourceSkills } from '../source.js';
import { hashSkillDirectory, listLocalSkillNames, type LocalPresence } from './manifest.js';

export interface ResolvedLocalSkills {
  skills: Map<string, { path: string; origin: string }>;
  /** Names a readable source lists but that do not resolve to content here (ignored by it, or not resolvable). */
  ignored: Set<string>;
  sourcesComplete: boolean;
  unreadableSources: string[];
}

/**
 * #621 (spec 2026-12-02 §5.1): the engine's local truth uses the linker's rule. A managed `skills/<name>` directory
 * wins; any other name a configured source lists resolves through `resolveLinkedSkillSourcePath` (ownership table
 * first, then the first source that has it and does not ignore it), the same function `link build` uses.
 */
export async function resolveLocalSkills(homeDir: string, create = true, config?: SyncSkillConfig | null): Promise<ResolvedLocalSkills> {
  const { skillsDir } = getSyncPaths(homeDir);
  const skills = new Map<string, { path: string; origin: string }>();
  for (const name of await listLocalSkillNames(homeDir, create)) {
    skills.set(name, { path: join(skillsDir, name), origin: 'managed' });
  }

  const sources = (config === undefined ? await loadConfig(homeDir).catch(() => null) : config)?.sources ?? {};
  const ignored = new Set<string>();
  const unreadableSources: string[] = [];
  for (const [sourceName, sourceDef] of Object.entries(sources)) {
    const scan = await scanSourceSkills(homeDir, sourceName, sourceDef);
    if (scan.unreadable) unreadableSources.push(sourceName);
    for (const name of scan.ignored) ignored.add(name);
    for (const name of scan.skills) {
      if (skills.has(name)) continue;
      const path = await resolveLinkedSkillSourcePath(homeDir, name);
      if (path) skills.set(name, { path, origin: `source:${sourceName}` });
      else ignored.add(name);
    }
  }
  for (const name of skills.keys()) ignored.delete(name);

  return { skills, ignored, sourcesComplete: unreadableSources.length === 0, unreadableSources };
}

export async function hasReadableSkillFile(resolved: ResolvedLocalSkills, skill: string): Promise<boolean> {
  const source = resolved.skills.get(skill);
  if (!source) return false;

  const path = join(source.path, 'SKILL.md');
  try {
    if (!(await stat(path)).isFile()) return false;
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

export function presenceOf(resolved: ResolvedLocalSkills, skill: string): LocalPresence {
  if (resolved.skills.has(skill)) return 'present';
  return resolved.ignored.has(skill) ? 'ignored' : 'missing';
}

/** R8: content that is not under the sync dir lives in a person's own directory; pull never writes there. */
export function isSourceBacked(resolved: ResolvedLocalSkills, skill: string, homeDir: string, registryPath?: string): boolean {
  if (resolved.skills.get(skill)?.origin.startsWith('source:') === true) return true;
  if (registryPath === undefined) return false;
  const inside = relative(getSyncPaths(homeDir).syncDir, registryPath);
  return inside.startsWith('..') || isAbsolute(inside);
}

export async function buildLocalState(homeDir: string, create = true): Promise<{ hashes: Record<string, string>; resolved: ResolvedLocalSkills }> {
  const resolved = await resolveLocalSkills(homeDir, create);
  const entries = await Promise.all(
    [...resolved.skills].map(async ([name, { path }]) => [name, await hashSkillDirectory(path)] as const)
  );
  return { hashes: Object.fromEntries(entries), resolved };
}
