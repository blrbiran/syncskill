/**
 * The JSONL contract (docs/syncskill-design.md §11.2): the final `result` event's `ok` and the process exit status agree,
 * and each source's own diagnosis survives to the summary. `update --all --json` collected every source's status but
 * returned without touching the exit status, so a run where *every* source failed still printed `ok:true` and exited 0.
 * A partial failure keeps exiting 0 (§11.2: the command did what it could) -- that is the boundary these criteria pin.
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultConfig, saveConfig } from '../../src/config/config.js';
import { createProgram } from '../../src/index.js';
import { useTempDirs } from '../helpers/temp-dir.js';

const outcomes = { current: [] as Array<{ sourceName: string; status: string; reason?: string }> };

vi.mock('../../src/source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/source.js')>();
  return {
    ...actual,
    updateAllSources: async () => ({
      results: outcomes.current.map(({ sourceName, status, reason }) => ({
        sourceName, status, ...(reason === undefined ? {} : { reason }), addedSkills: [], removedSkills: [],
      })),
    }),
  };
});

async function configuredHome(sources: string[]): Promise<string> {
  const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-update-all-exit-'));
  for (const name of sources) {
    const url = join(homeDir, `${name}.git`);
    await mkdir(url, { recursive: true });
    await writeFile(join(homeDir, name), name, 'utf8');
  }
  const config = createDefaultConfig(homeDir, {});
  for (const name of sources) config.sources[name] = { type: 'git', url: join(homeDir, `${name}.git`), path: 'skills', branch: 'main' };
  await saveConfig(config, homeDir);
  return homeDir;
}

async function runJsonUpdate(homeDir: string): Promise<{ events: any[]; exitCode: unknown }> {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  let exitCode: unknown = undefined;
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { exitCode = code; return undefined as never; }) as never);
  await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'update', '--all', '-y'], { from: 'node' });
  return { events: lines.map((line) => JSON.parse(line)), exitCode };
}

describe('update --all --json finalizes from the sources it saw', () => {
  const tempDirs = useTempDirs();
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); outcomes.current = []; });

  it('reports ok:false and a non-zero exit when every source failed, keeping each reason', async () => {
    outcomes.current = [
      { sourceName: 'team', status: 'failed', reason: 'remote unreachable' },
      { sourceName: 'work', status: 'failed', reason: 'bare repository missing' },
    ];
    const homeDir = await configuredHome(['team', 'work']);
    tempDirs.push(homeDir);

    const { events, exitCode } = await runJsonUpdate(homeDir);
    expect(events.at(-1)).toMatchObject({
      type: 'result', command: 'update', summary: { results: [
        expect.objectContaining({ source: 'team', status: 'failed', reason: 'remote unreachable' }),
        expect.objectContaining({ source: 'work', status: 'failed', reason: 'bare repository missing' }),
      ] },
    });
    expect({ ok: events.at(-1)?.ok, exitCode }).toEqual({ ok: false, exitCode: 1 });
  });

  it('keeps an empty batch successful', async () => {
    const homeDir = await configuredHome([]);
    tempDirs.push(homeDir);

    const { events, exitCode } = await runJsonUpdate(homeDir);
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: true, summary: { results: [] } });
    expect(exitCode).toBeUndefined();
  });

  it('still reports ok:true when one source succeeded beside a failure', async () => {
    outcomes.current = [
      { sourceName: 'team', status: 'success' },
      { sourceName: 'work', status: 'failed', reason: 'remote unreachable' },
    ];
    const homeDir = await configuredHome(['team', 'work']);
    tempDirs.push(homeDir);

    const { events, exitCode } = await runJsonUpdate(homeDir);
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: true });
    expect(exitCode).toBeUndefined();
  });

  it('returns dirty-skip exit 6 under strict mode when success, skip and failure coexist', async () => {
    outcomes.current = [
      { sourceName: 'team', status: 'success' },
      { sourceName: 'dirty', status: 'skipped', reason: 'dirty worktree' },
      { sourceName: 'work', status: 'failed', reason: 'remote unreachable' },
    ];
    const homeDir = await configuredHome(['team', 'dirty', 'work']);
    tempDirs.push(homeDir);
    vi.stubEnv('SYNCSKILL_STRICT', '1');

    const { events, exitCode } = await runJsonUpdate(homeDir);
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: false, summary: { results: [
      expect.objectContaining({ source: 'team', status: 'success' }),
      expect.objectContaining({ source: 'dirty', status: 'skipped', reason: 'dirty worktree' }),
      expect.objectContaining({ source: 'work', status: 'failed', reason: 'remote unreachable' }),
    ] } });
    expect(exitCode).toBe(6);
  });

  it('reports ok:false when the only source was skipped under strict mode', async () => {
    outcomes.current = [{ sourceName: 'team', status: 'skipped', reason: 'dirty worktree' }];
    const homeDir = await configuredHome(['team']);
    tempDirs.push(homeDir);
    vi.stubEnv('SYNCSKILL_STRICT', '1');

    const { events, exitCode } = await runJsonUpdate(homeDir);
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: false });
    expect(exitCode).toBe(6);
  });
});
