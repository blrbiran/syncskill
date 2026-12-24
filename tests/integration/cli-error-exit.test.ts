// An error no command handled used to escape `createProgram().parse()` as an unhandled rejection: Node printed the
// stack, the process exited 1, and under --json stdout was empty. Every one of these now ends in the failure output:
// one error event and a `result ok:false` line under --json, the exit code from the table, and no stack.
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { FAKE_SSH_FILE_PUBLISH_PATTERN, remoteFilePublishTarget } from '../helpers/fake-ssh.js';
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
    expect(events.filter((event) => event.type === 'result')).toEqual([events.at(-1)]);
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: false });
    const error = events.find((event) => event.type === 'error');
    expect(error).toBeDefined();
    return error!;
  }

  const noStack = (stderr: string) => expect(stderr).not.toMatch(/\n\s+at |Node\.js v\d/);

  it('a corrupt config under --json answers the envelope with E_CONFIG_CORRUPT and the config exit code', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), '{"version":1,"agents":{', 'utf8');

    const result = run(env, ['--sync-dir', env.dir, '--json', 'status']);

    expect(result.status).toBe(3);
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_CONFIG_CORRUPT' });
    noStack(result.stderr);
  });

  it('an unknown remote leaves the error message and hint in the one terminal result (#638)', async () => {
    const env = await syncDir();
    await withServer(env.dir);

    const result = run(env, ['--sync-dir', env.dir, '--json', 'pull', 'missing']);
    const events = result.stdout.trim().split('\n').map((line) => JSON.parse(line));

    expect(result.status).toBe(2);
    expect(events.filter((event) => event.type === 'result')).toEqual([events.at(-1)]);
    expect(events.at(-1)).toMatchObject({
      type: 'result', command: 'pull', ok: false,
      summary: { error: 'E_REMOTE_NOT_FOUND', message: 'Remote not found: missing', hint: expect.stringContaining('remote list') }
    });
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_REMOTE_NOT_FOUND' });
  });

  it('a push with no configured servers still emits the JSONL terminal diagnostic (#638)', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), JSON.stringify({ version: 1, agents: {}, servers: {}, links: {}, sources: {} }));

    const result = run(env, ['--sync-dir', env.dir, '--json', 'push']);

    expect(result.status).toBe(3);
    expect(envelope(result.stdout)).toMatchObject({ message: 'No servers configured.' });
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toMatchObject({
      command: 'push', summary: { message: 'No servers configured.', hint: expect.stringContaining('remote add') }
    });
  });

  it('JSONL lists the ways to select a server when a prompt would be needed (#638)', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), JSON.stringify({
      version: 1, agents: {}, links: {}, sources: {},
      servers: { one: { host: 'one.invalid' }, two: { host: 'two.invalid' } }
    }));

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', 'push']);

    expect(result.status).toBe(4);
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_NEEDS_INPUT' });
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toMatchObject({
      command: 'push', summary: { error: 'E_NEEDS_INPUT', hint: expect.stringContaining('--all') }
    });
  });

  it('status with nothing to compare says why instead of printing nothing', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), JSON.stringify({ version: 1, conflict_resolution: 'manual', agents: {}, links: {}, servers: {}, sources: {} }), 'utf8');
    for (const args of [['status'], ['status', '--remote']]) {
      const none = run(env, ['--sync-dir', env.dir, ...args]);
      // mutation: drop the empty-state line -> both streams are empty, red
      expect(none).toMatchObject({ status: 0, stdout: '', stderr: expect.stringContaining('syncskill remote add') });
    }
    await withServer(env.dir);
    const untracked = run(env, ['--sync-dir', env.dir, 'status']);
    expect(untracked).toMatchObject({ status: 0, stderr: expect.stringMatching(/lab/) });
    expect(untracked.stderr).not.toContain('No servers configured');
  });

  it('a corrupt config without --json prints the message and the .bak path, no stack', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), '{"version":1,"agents":{', 'utf8');

    const result = run(env, ['--sync-dir', env.dir, 'status']);

    expect(result.status).toBe(3);
    expect(result.stderr).toContain('is not valid JSON');
    expect(result.stderr).toContain(`${join(env.dir, 'config.json')}.bak`);
    noStack(result.stderr);
  });

  it('a receiver that does not know the command answers E_RECEIVER_UNSUPPORTED with the remote exit code', async () => {
    const env = await syncDir();
    await withServer(env.dir);

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', '--no-refresh', 'prune', 'lab'], {
      FAKE_SSH_STDERR: 'Unsupported receiver command: prune-staging', FAKE_SSH_EXIT: '1'
    });

    expect(result.status).toBe(8);
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_RECEIVER_UNSUPPORTED' });
    noStack(result.stderr);
  });

  it('a receiver failure keeps its diagnostic in the final JSONL result (#638)', async () => {
    const env = await syncDir();
    await withServer(env.dir);

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-refresh', 'prune', 'lab'], {
      FAKE_SSH_STDERR: 'Error: synthetic receiver failure', FAKE_SSH_EXIT: '1'
    });

    expect(result.status).toBe(8);
    const error = envelope(result.stdout);
    expect(error).toMatchObject({ code: 'E_RECEIVER_FAILED', message: expect.stringContaining('synthetic receiver failure') });
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toMatchObject({
      command: 'prune', ok: false, summary: { error: error.code, message: error.message }
    });
  });

  // #522 residual: a receiver that prints a usage line and exits non-zero is an old receiver; it used to end as
  // E_UNEXPECTED, exit 1, like a crash.
  it('a receiver that prints usage and exits non-zero answers E_RECEIVER_UNSUPPORTED, exit 8', async () => {
    const env = await syncDir();
    await withServer(env.dir);

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', '--no-refresh', 'prune', 'lab'], {
      FAKE_SSH_STDERR: 'usage: sync_receiver.mjs <command>', FAKE_SSH_EXIT: '2'
    });

    expect(result.status).toBe(8);
    expect(envelope(result.stdout)).toMatchObject({ code: 'E_RECEIVER_UNSUPPORTED' });
    noStack(result.stderr);
  });

  // The bootstrap script names the remote Node problem on stderr; it used to reach the CLI as "ssh exited with code
  // 8: E_RECEIVER_NODE_TOO_OLD: ..." and end as E_UNEXPECTED, exit 1, so scripts could not tell it from a crash.
  it.each([
    ['E_RECEIVER_NODE_TOO_OLD', 'receiver requires Node.js 18 or newer; found v16.20.0 from node', '8'],
    ['E_RECEIVER_NODE_NOT_FOUND', 'node is not executable on the remote host', '1'],
    ['E_RECEIVER_NODE_VERSION', 'node reported an invalid version: banana', '1'],
  ])('a remote Node the bootstrap refuses answers %s with the remote exit code', async (code, detail, exit) => {
    const env = await syncDir();
    await withServer(env.dir);
    // Only the bootstrap call (`sh -s --`) fails; mkdir and md5sum succeed so deployReceiver reaches it.
    await writeFile(join(env.bin, 'ssh'), `#!/bin/sh
case "$*" in
  *"sh -s --"*) printf '%s\\n' "$FAKE_SSH_STDERR" >&2; exit "$FAKE_SSH_EXIT" ;;
esac
exit 0
`, 'utf8');

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', 'refresh', 'lab'], {
      FAKE_SSH_STDERR: `${code}: ${detail}`, FAKE_SSH_EXIT: exit
    });

    expect(result.status).toBe(8);
    const error = envelope(result.stdout);
    expect(error.code).toBe(code);
    expect(error.message).toContain(detail);
    expect(error.message).toContain('lab');
    noStack(result.stderr);
  });

  // #522: one old or unreachable server used to abort `prune --all`; the servers after it were never asked.
  it('prune --all asks every server, reports the one that failed, and exits non-zero at the end', async () => {
    const env = await syncDir();
    await writeFile(join(env.dir, 'config.json'), `${JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: {}, links: {},
      servers: {
        'a-old': { host: 'old.example.invalid', remote_agents: {} },
        'b-new': { host: 'new.example.invalid', remote_agents: {} }
      },
      sources: {}
    }, null, 2)}\n`, 'utf8');
    await writeFile(join(env.bin, 'ssh'), `#!/bin/sh
case "$*" in
  *old.example.invalid*) printf 'Unsupported receiver command: prune-staging\\n' >&2; exit 1 ;;
esac
printf '{"applied":false,"pruned":[],"skipped":[]}'
`, 'utf8');

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', '--no-refresh', 'prune', '--all']);

    expect(result.status).toBe(8);
    const error = envelope(result.stdout);
    expect(error).toMatchObject({ code: 'E_RECEIVER_UNSUPPORTED' });
    // The hint upgrades the receiver without pushing skills.
    expect(error.message).toContain('syncskill remote upgrade a-old');
    expect(error.message).not.toContain('syncskill push');
    const summary = (JSON.parse(result.stdout.trim().split('\n').at(-1)!) as { summary: { servers: Array<{ server: string }>; failed: Array<{ server: string; code: string }> } }).summary;
    expect(summary.servers.map((row) => row.server)).toEqual(['b-new']);
    expect(summary.failed).toEqual([expect.objectContaining({ server: 'a-old', code: 'E_RECEIVER_UNSUPPORTED' })]);
    noStack(result.stderr);

    const text = run(env, ['--sync-dir', env.dir, '--no-interactive', '--no-refresh', 'prune', '--all']);
    expect(text.status).toBe(8);
    expect(text.stdout).toContain('b-new: no stale staging trees');
    expect(text.stderr).toContain('a-old');
  });

  // #522: the old hint said "syncskill push writes the current receiver" -- pushing content only to upgrade. `remote
  // upgrade` installs the receiver and must keep the remote receiver_config.json (its links), which a bare deploy overwrote.
  it('remote upgrade installs the receiver without pushing skills or rewriting receiver_config.json', async () => {
    const env = await syncDir();
    await withServer(env.dir);
    const log = join(env.home, 'ssh.log');
    await writeFile(join(env.bin, 'ssh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_SSH_LOG"
case "$*" in *"sh -s"*|${FAKE_SSH_FILE_PUBLISH_PATTERN}) cat > /dev/null ;; esac
exit 0
`, 'utf8');

    const result = run(env, ['--sync-dir', env.dir, '--json', '--no-interactive', 'remote', 'upgrade', 'lab'], { FAKE_SSH_LOG: log });

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toMatchObject({ type: 'result', ok: true, summary: { data: { server: 'lab', receiver: 'upgraded' } } });
    const calls = await readFile(log, 'utf8');
    expect(calls.split('\n').map(remoteFilePublishTarget).filter(Boolean)).toEqual(['sync_receiver.mjs']);
    expect(calls).not.toContain('receiver_config.json');
    expect(calls).not.toMatch(/\bapply\b|skills\/[a-z]/);
  });

  it('removing a source that is not configured answers E_SOURCE_NOT_FOUND with the usage exit code', async () => {
    const env = await syncDir();
    await withServer(env.dir);

    const json = run(env, ['--sync-dir', env.dir, '--json', 'source', 'remove', 'nope']);
    expect(json.status).toBe(2);
    expect(envelope(json.stdout)).toMatchObject({ code: 'E_SOURCE_NOT_FOUND', message: expect.stringContaining('nope') });

    const text = run(env, ['--sync-dir', env.dir, 'source', 'remove', 'nope']);
    expect(text.status).toBe(2);
    expect(text.stderr).toContain('Source not found: nope');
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
