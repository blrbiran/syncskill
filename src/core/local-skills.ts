import { join } from 'node:path';

import { getSyncPaths, loadConfig } from '../config/config.js';
import { resolveLinkedSkillSourcePath, scanSourceSkills } from '../source.js';
import { hashSkillDirectory, listLocalSkillNames } from './manifest.js';

/** Spec 2026-12-02 §5.1. `missing` is the only presence that can become a deletion, and only with every source readable. */
export type LocalPresence = 'present' | 'missing' | 'ignored';

export interface ResolvedLocalSkills {
  skills: Map<string, { path: string; origin: string }>;
  /** Names a readable source lists but that do not resolve to content here (ignored by it, or not resolvable). */
  ignored: Set<string>;
  sourcesComplete: boolean;
  unreadableSources: string[];
}

/**
 * #621: the engine's local truth uses the linker's rule. A managed `skills/<name>` directory wins; any other name a
 * configured source lists resolves through `resolveLinkedSkillSourcePath` (ownership table first, then the first source
 * that has it and does not ignore it), the same function `link build` uses.
 */
export async function resolveLocalSkills(homeDir: string, create = true): Promise<ResolvedLocalSkills> {
  const { skillsDir } = getSyncPaths(homeDir);
  const skills = new Map<string, { path: string; origin: string }>();
  for (const name of await listLocalSkillNames(homeDir, create)) {
    skills.set(name, { path: join(skillsDir, name), origin: 'managed' });
  }

  const config = await loadConfig(homeDir).catch(() => null);
  const ignored = new Set<string>();
  const unreadableSources: string[] = [];
  for (const [sourceName, sourceDef] of Object.entries(config?.sources ?? {})) {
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

export function presenceOf(resolved: ResolvedLocalSkills, skill: string): LocalPresence {
  if (resolved.skills.has(skill)) return 'present';
  return resolved.ignored.has(skill) ? 'ignored' : 'missing';
}

export function isSourceBacked(resolved: ResolvedLocalSkills, skill: string): boolean {
  return resolved.skills.get(skill)?.origin.startsWith('source:') === true;
}

export async function buildLocalState(homeDir: string, create = true): Promise<{ hashes: Record<string, string>; resolved: ResolvedLocalSkills }> {
  const resolved = await resolveLocalSkills(homeDir, create);
  const entries = await Promise.all(
    [...resolved.skills].map(async ([name, { path }]) => [name, await hashSkillDirectory(path)] as const)
  );
  return { hashes: Object.fromEntries(entries), resolved };
}
