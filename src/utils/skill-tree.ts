import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isNotFoundError } from './utils.js';

/** Git checkout metadata is never skill content, whatever the letter case of its name (spec 2026-12-23). */
export function isGitMetadata(name: string): boolean {
  return name.toLowerCase() === '.git';
}

/** Whether the tree at `dir` holds Git metadata at any depth. One that cannot be searched counts as holding it. */
export async function holdsGitMetadata(dir: string): Promise<boolean> {
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (isGitMetadata(entry.name) || (entry.isDirectory() && await holdsGitMetadata(join(dir, entry.name)))) return true;
    }
    return false;
  } catch (error) {
    return !isNotFoundError(error) && (error as NodeJS.ErrnoException).code !== 'ENOTDIR';
  }
}

/** A tree without a single file (`.git` and `.DS_Store` aside) is an empty installed skill. Throws when unreadable. */
export async function hasSkillContent(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (isGitMetadata(entry.name) || entry.name === '.DS_Store') continue;
    if (!entry.isDirectory() || await hasSkillContent(join(dir, entry.name))) return true;
  }
  return false;
}

/**
 * Spec 2026-12-23 rule 3: remove an installed skill tree syncskill replaces or drops by itself. One that holds `.git` may
 * be someone's repository, so it is renamed whole into `replaced/`, beside the skills directory. Returns that path.
 */
export async function discardSkillTree(dir: string, name: string): Promise<string | null> {
  const info = await lstat(dir).catch((error: unknown) => {
    if (isNotFoundError(error)) return null;
    throw error;
  });
  if (info === null) return null;
  if (!info.isDirectory() || !await holdsGitMetadata(dir)) {
    await rm(dir, { recursive: true, force: true });
    return null;
  }
  const keptRoot = join(dirname(await realpath(dirname(dir))), 'replaced');
  await mkdir(keptRoot, { recursive: true });
  const kept = join(keptRoot, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);
  await rename(dir, kept);
  return kept;
}
