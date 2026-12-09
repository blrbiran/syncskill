import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { saveConfig, type SyncSkillConfig } from '../../src/config/config.js';
import type { ManifestDirection, ManifestSkillState, ManifestStatus } from '../../src/core/manifest.js';
import { makeConfig } from './config.js';

/** A fresh home directory, registered for cleanup with `useTempDirs()`. */
export async function makeHome(tempDirs: string[], prefix: string): Promise<string> {
  const homeDir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(homeDir);
  return homeDir;
}

/** Servers named `<name>` at host `<name>.example.com` with no remote agents. */
function makeServers(...names: string[]): SyncSkillConfig['servers'] {
  return Object.fromEntries(names.map((name) => [name, { host: `${name}.example.com`, remote_agents: {} }]));
}

/** Saves a complete config holding `makeServers(...names)` plus `overrides`. */
export async function saveServersConfig(homeDir: string, names: string[], overrides: Partial<SyncSkillConfig> = {}): Promise<void> {
  await saveConfig(makeConfig({ ...overrides, servers: makeServers(...names) }), homeDir);
}

/** Writes `~/.syncskill/skills/<name>/SKILL.md` and returns the skill directory. */
export async function writeLocalSkill(homeDir: string, name: string, contents: string): Promise<string> {
  const skillDir = join(homeDir, '.syncskill', 'skills', name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), contents, 'utf8');
  return skillDir;
}

/** One manifest entry, fields in the order the manifest stores them. */
export function skillState(
  local_hash: string | null,
  remote_hash: string | null,
  recorded_hash: string | null,
  direction: ManifestDirection,
  status: ManifestStatus
): ManifestSkillState {
  return { local_hash, remote_hash, recorded_hash, direction, status };
}
