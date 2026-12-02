// An error no command handled used to escape `createProgram().parse()` as an unhandled rejection: Node printed the
// stack, the process exited 1, and under --json stdout was empty. Every one of these now ends in the failure output:
// one error event and a `result ok:false` line under --json, the exit code from the table, and no stack.
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../helpers/temp-dir.js';

const DIST = fileURLToPath(new URL('../../dist/index.js', import.meta.url));

/** A fake ssh: `$FAKE_SSH_STDERR` to stderr, exit `$FAKE_SSH_EXIT`. No network. */
const FAKE_SSH = `#!/bin/sh
printf '%s\\n' "$FAKE_SSH_STDERR" >&2
exit "$FAKE_SSH_EXIT"
`;

describe('errors no command handled go through the failure output', () => {
  const tempDirs = useTempDirs();

  async function syncDir(): Promise<{ home: string; dir: string; bin: string }> {
    const home = await mkdtemp(join(tmpdir(), 'syncskill-error-exit-'));
    tempDirs.push(home);
    const dir = join(home, 'sd');
    const bin = join(home, 'bin');
    await mkdir(dir, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'ssh'), FAKE_SSH, 'utf8');
    await chmod(join(bin, 'ssh'), 0o755);
    return { home, dir, bin };
  }

  async function withServer(dir: string): Promise<void> {
    await writeFile(join(dir, 'config.json'), `${JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: {}, links: {},
      servers: { lab: { host: 'lab.example.invalid', remote_agents: {} } }, sources: {}
    }, null, 2)}\n`, 'utf8');
  }

  function run(env: { home: string; bin: string }, args: string[], extra: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, [DIST, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: env.home, PATH: `${env.bin}:/usr/bin:/bin`, ...extra }
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  /** Every stdout line is JSON; returns the error event and asserts the closing `result ok:false`. */
  function envelope(stdout: string): { code?: string; message?: string } {
    const events = stdout.trim().split('\n').map((line) => JSON.parse(line) as { type?: string; ok?: boolean; code?: string; message?: string });
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: false });
    const error = events.find((event) => event.type === 'error');
    expect(error).toBeDefined();
    return error!;
  }

  const noStack = (stderr: string) => expect(stderr).not.toMatch(/\n\s+at |Node\.js v\d/);

  it('a corrupt config under --json answers the envelope with E_CONFIG_CORRUPT and exit 1', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), '{"version":1,"agents":{', 'utf8');

    const result = run(env, ['--sync-dir', env.dir, '--json', 'status']);

    expect(result.status).toBe(1);
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_CONFIG_CORRUPT' });
    noStack(result.stderr);
  });

  it('a corrupt config without --json prints the message and the .bak path, no stack', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), '{"version":1,"agents":{', 'utf8');

    const result = run(env, ['--sync-dir', env.dir, 'status']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is not valid JSON');
    expect(result.stderr).toContain(`${join(env.dir, 'config.json')}.bak`);
    noStack(result.stderr);
  });

  it('a receiver that does not know the command answers E_RECEIVER_UNSUPPORTED', async () => {
    const env = await syncDir();
    await withServer(env.dir);

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', '--no-refresh', 'prune', 'lab'], {
      FAKE_SSH_STDERR: 'Unsupported receiver command: prune-staging', FAKE_SSH_EXIT: '1'
    });

    expect(result.status).toBe(1);
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_RECEIVER_UNSUPPORTED' });
    noStack(result.stderr);
  });

  it('an unreachable host answers E_REMOTE_TRANSPORT with the network exit code', async () => {
    const env = await syncDir();
    await withServer(env.dir);

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', '--no-refresh', 'prune', 'lab'], {
      FAKE_SSH_STDERR: 'ssh: connect to host lab.example.invalid port 22: Connection refused', FAKE_SSH_EXIT: '255'
    });

    expect(result.status).toBe(5);
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_REMOTE_TRANSPORT' });
    noStack(result.stderr);
  });

  it('an error that is not a syncskill error still ends in the envelope, exit 1, no stack', async () => {
    const env = await syncDir();
    await mkdir(join(env.dir, 'config.json'));

    const json = run(env, ['--sync-dir', env.dir, '--json', 'status']);
    expect(json.status).toBe(1);
    expect(envelope(json.stdout)).toMatchObject({ code: 'E_UNEXPECTED', message: expect.stringContaining('EISDIR') });
    noStack(json.stderr);

    const text = run(env, ['--sync-dir', env.dir, 'status']);
    expect(text.status).toBe(1);
    expect(text.stderr).toContain('EISDIR');
    noStack(text.stderr);
  });
});
