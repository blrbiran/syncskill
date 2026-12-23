// Tester #521 tails: `update --all --json` gave each source's status but not when it was last updated, and under --json
// every stderr line printed while the update ran was swallowed with the human text. The result event now
// carries each source's `updated_at` and those lines as `warnings`.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultConfig, saveConfig } from '../../src/config/config.js';
import { createProgram } from '../../src/index.js';
import { loadSourceState } from '../../src/source.js';
import { useTempDirs } from '../helpers/temp-dir.js';

// A warning printed from inside the update, the way a lower layer reports one.
vi.mock('../../src/source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/source.js')>();
  const { printText } = await import('../../src/cli/output.js');
  return {
    ...actual,
    updateAllSources: async (...args: Parameters<typeof actual.updateAllSources>) => {
      printText('WARNING: source team: something worth knowing', 'warn');
      return actual.updateAllSources(...args);
    }
  };
});

const execFileAsync = promisify(execFile);
const git = (args: string[]) => execFileAsync('git', args);

describe('update --all --json (#521)', () => {
  const tempDirs = useTempDirs();
  afterEach(() => { vi.restoreAllMocks(); });

  it('carries each source updated_at and the warnings printed during the update', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-update-json-'));
    tempDirs.push(homeDir);
    const bare = join(homeDir, 'remote.git');
    const work = join(homeDir, 'work');
    await git(['init', '--bare', bare]);
    await git(['clone', bare, work]);
    await git(['-C', work, 'branch', '-M', 'main']);
    await mkdir(join(work, 'skills', 'alpha'), { recursive: true });
    await writeFile(join(work, 'skills', 'alpha', 'SKILL.md'), '# alpha\n', 'utf8');
    await git(['-C', work, 'add', '.']);
    await git(['-C', work, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial']);
    await git(['-C', work, 'push', '-u', 'origin', 'main']);
    const config = createDefaultConfig(homeDir, {});
    config.sources.team = { type: 'git', url: bare, path: 'skills', branch: 'main' };
    await saveConfig(config, homeDir);

    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'update', '--all', '-y'], { from: 'node' });

    const events = lines.map((line) => JSON.parse(line));
    expect(events).toMatchObject([{ type: 'warning', code: 'W_CONFIG_ISSUES' }, { type: 'result', ok: true }]);
    const event = events[1] as { summary: { results: Array<{ source: string; status: string; updated_at: unknown }>; warnings: string[] } };
    const state = await loadSourceState(homeDir, 'team');
    expect(state?.updated_at).toEqual(expect.any(String));
    expect(event.summary.results).toEqual([expect.objectContaining({ source: 'team', status: 'success', updated_at: state!.updated_at })]);
    expect(event.summary.warnings).toEqual(['WARNING: source team: something worth knowing']);
  });
});
