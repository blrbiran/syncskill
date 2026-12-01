// Tester #521: #491 made doctor, source list, remote list and link list answer `--json` with one result line. Three more
// commands still print human text (or a bare JSON object with no envelope) under the same flag: `scan --dry-run`,
// `update`, and `config show`. An agent that reads stdout as one JSON document gets a parse error on the first two and
// no `type`/`command`/`ok` on the third. Each now emits the same envelope as link list.
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultConfig, loadConfig, saveConfig } from '../../src/config/config.js';
import { createProgram } from '../../src/index.js';

const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0)) void dir; });

/** One `console.log` line that parses as a JSON object with the #491 envelope. */
const oneEnvelope = (log: ReturnType<typeof vi.spyOn>, command: string) => {
  expect(log.mock.calls, `expected exactly one line for ${command}`).toHaveLength(1);
  const event = JSON.parse(log.mock.calls[0]![0] as string) as { type?: string; command?: string; ok?: boolean; summary?: unknown };
  expect(event).toMatchObject({ type: 'result', command, ok: true });
  return event;
};

async function home(): Promise<string> {
  const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-json-521-'));
  tempDirs.push(homeDir);
  const agentDir = join(homeDir, '.claude', 'skills');
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(homeDir, '.syncskill', 'skills', 'alpha'), { recursive: true });
  await writeFile(join(homeDir, '.syncskill', 'skills', 'alpha', 'SKILL.md'), '# alpha', 'utf8');
  await saveConfig({ ...createDefaultConfig(homeDir, { claude: agentDir }), links: { alpha: ['claude'] } }, homeDir);
  return homeDir;
}

describe("--json envelopes (#521)", () => {
  it("config show answers one envelope carrying the config", async () => {
    const homeDir = await home();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'config', 'show'], { from: 'node' });
    const event = oneEnvelope(consoleLog, 'config show');
    const config = await loadConfig(homeDir);
    expect((event.summary as { config?: unknown }).config).toMatchObject({ agents: config.agents });
  });

  it("scan --dry-run answers one envelope and still writes nothing", async () => {
    const homeDir = await home();
    const before = await loadConfig(homeDir);
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'scan', '--dry-run'], { from: 'node' });
    const event = oneEnvelope(consoleLog, 'scan');
    expect(event.summary).toMatchObject({ dry_run: true });
    expect(await loadConfig(homeDir)).toEqual(before);
  });

  it("update answers one envelope instead of bare text", async () => {
    const homeDir = await home();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'update'], { from: 'node' });
    oneEnvelope(consoleLog, 'update');
  });
});