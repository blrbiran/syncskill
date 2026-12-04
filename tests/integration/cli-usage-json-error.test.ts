import { spawnSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';

const dist = fileURLToPath(new URL('../../dist/index.js', import.meta.url));

describe('CLI usage errors under --json', () => {
  const tempDirs = useTempDirs();

  async function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const home = await mkdtemp(join(tmpdir(), 'syncskill-usage-error-'));
    tempDirs.push(home);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SYNCSKILL_')));
    const result = spawnSync(process.execPath, [dist, ...args], {
      encoding: 'utf8', env: { ...env, HOME: home, SYNCSKILL_DIR: join(home, 'state'), ...extraEnv }, timeout: 10_000,
    });
    if (result.error) throw result.error;
    return result;
  }

  it.each([
    { args: ['--json', 'status', '--unknown-option'], env: {}, detail: '--unknown-option' },
    { args: ['--json', 'source', 'remove'], env: {}, detail: 'name' },
    { args: ['--json', 'source'], env: {}, detail: 'subcommand' },
    { args: ['source'], env: { SYNCSKILL_JSON: '1' }, detail: 'subcommand' },
    { args: ['status', '--unknown-option'], env: { SYNCSKILL_JSON: '1' }, detail: '--unknown-option' },
  ])('finishes with one E_USAGE result and exit 2 for $args (env: $env)', async ({ args, env, detail }) => {
    const result = await run(args, env);
    expect(result.stderr).toBe('');
    const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(events.filter(event => event.type === 'result')).toEqual([events.at(-1)]);
    expect(events[0]).toMatchObject({ type: 'error', code: 'E_USAGE', message: expect.stringContaining(detail) });
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: false, summary: { error: 'E_USAGE' } });
    expect(result.status).toBe(2);
  });

  it('preserves the text error without --json', async () => {
    const result = await run(['status', '--unknown-option']);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain("unknown option '--unknown-option'");
  });

  it('keeps JSON help as an introspection document and exits 0', async () => {
    const result = await run(['--json', '--help']);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ version: expect.any(String), commands: expect.any(Array) });
  });

  it('preserves explicit source help in both output modes', async () => {
    const text = await run(['source', '--help']);
    expect({ status: text.status, stderr: text.stderr }).toEqual({ status: 0, stderr: '' });
    expect(text.stdout).toContain('Usage: syncskill source');
    const json = await run(['--json', 'source', '--help']);
    expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 0, stderr: '' });
    expect(JSON.parse(json.stdout)).toMatchObject({ name: 'source', flags: expect.any(Array) });
  });

  it.each([['--version'], ['--json', '--version']])('still prints the version and exits 0 for %s', async (...args) => {
    const result = await run(args);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
