import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import type { TransportRuntime } from '../../src/core/transport.js';

/**
 * A "remote" that is a local temp directory. `ssh` and `rsync` on PATH are shell scripts that drop the host and run the
 * remote command (or the copy) locally, so the real receiver runs against `<root>/remote` and the controller's calls are
 * logged one per line to `$LRT_LOG`. No network and no real ssh; nothing outside the temp root is touched.
 */
const FAKE_SSH = `#!/bin/sh
printf 'ssh %s\\n' "$*" >> "$LRT_LOG"
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-p|-i) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
exec sh -c "$*"
`;

const FAKE_RSYNC = String.raw`#!/bin/sh
printf 'rsync %s\n' "$*" >> "$LRT_LOG"
# Orca #644: several sources then one destination (a batched push), or one source (per skill). Fault injection matches a
# source by its basename, with or without a trailing slash, so a batch carrying the named skill fails like a single push.
flags=""
while [ $# -gt 0 ]; do
  case "$1" in
    -e) shift 2 ;;
    -*) flags="$flags $1"; shift ;;
    *) break ;;
  esac
done
unhost() {
  case "$1" in
    /*) printf '%s' "$1" ;;
    *:*) eval "printf '%s' $(printf '%s' "$1" | sed 's/^[^:]*://')" ;;
    *) printf '%s' "$1" ;;
  esac
}
count=$#
while [ "$count" -gt 0 ]; do
  arg=$(unhost "$1"); shift
  if [ "$count" -gt 1 ]; then
    name=$(basename "$arg")
    if [ -n "$LRT_RSYNC_VANISH_AFTER" ] && [ "$name" = "$LRT_RSYNC_VANISH_AFTER" ]; then rm -rf "$LRT_RSYNC_VANISH"; fi
    if [ -n "$LRT_RSYNC_FAIL" ] && [ "$name" = "$LRT_RSYNC_FAIL" ]; then echo "rsync: injected failure for $LRT_RSYNC_FAIL" >&2; exit 23; fi
  fi
  set -- "$@" "$arg"
  count=$((count - 1))
done
exec /usr/bin/rsync $flags "$@"
`;

export interface LocalRemote {
  root: string;
  home: string;
  syncDir: string;
  remoteRoot: string;
  bin: string;
  log: string;
  env: Record<string, string>;
}

export async function createLocalRemote(): Promise<LocalRemote> {
  // realpath: the receiver compares paths against its own (resolved) location; macOS tmpdir is a /var symlink.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'syncskill-lrt-')));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const syncDir = join(home, '.syncskill');
  const remoteRoot = join(root, 'remote', '.syncskill');
  const log = join(root, 'calls.log');
  await mkdir(bin, { recursive: true });
  await mkdir(syncDir, { recursive: true });
  await mkdir(join(remoteRoot, 'skills'), { recursive: true });
  await writeFile(join(bin, 'ssh'), FAKE_SSH, 'utf8');
  await writeFile(join(bin, 'rsync'), FAKE_RSYNC, 'utf8');
  await chmod(join(bin, 'ssh'), 0o755);
  await chmod(join(bin, 'rsync'), 0o755);
  await writeFile(log, '', 'utf8');
  const env = {
    HOME: home,
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    LRT_LOG: log,
    SYNCSKILL_SSH_CONTROL_DIR: join(root, 'ctl')
  };
  return { root, home, syncDir, remoteRoot, bin, log, env };
}

export async function readCalls(remote: LocalRemote): Promise<string[]> {
  return (await readFile(remote.log, 'utf8')).split('\n').filter((line) => line.length > 0);
}

export async function clearCalls(remote: LocalRemote): Promise<void> {
  await writeFile(remote.log, '', 'utf8');
}

/** Calls that change the remote (anything beyond reading it or redeploying the receiver). */
export function remoteWrites(calls: string[]): string[] {
  return calls.filter((call) =>
    call.startsWith('rsync ') ||
    / write-manifest$/.test(call) ||
    / finish-push$/.test(call) || // Orca #644: the manifest, config and link writes of a push are this one call

    / apply(?:-preserving-skills|-links-only(?: --preserve-remote-skills)?)?$/.test(call) ||
    / (?:rm -rf|remove-skills) /.test(call) ||
    / promote-skills? /.test(call) ||
    / import-skill /.test(call)
  );
}

/** The same scripts as a TransportRuntime, with hooks for observing calls and controlling stdin boundaries. */
export function localRuntime(
  remote: LocalRemote,
  options: {
    extraEnv?: Record<string, string>;
    before?: (file: string, args: string[]) => Promise<void> | void;
    sendInput?: (args: string[], input: string, stdin: Writable) => void;
  } = {}
): TransportRuntime {
  return {
    async exec(file, args, execOptions = {}) {
      await options.before?.(file, args);
      const env = { ...process.env, ...remote.env };
      delete env.SYNCSKILL_ROOT;
      return new Promise((resolve, reject) => {
        const child = spawn(join(remote.bin, file), args, {
          env: { ...env, ...options.extraEnv },
          stdio: ['pipe', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => { stdout += chunk; });
        child.stderr.on('data', (chunk: string) => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve({ stdout, stderr });
          else reject(Object.assign(new Error(`${file} exited with code ${code}: ${stderr}`), { code: code ?? undefined, stderr }));
        });
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPIPE') reject(error);
        });
        if (options.sendInput && execOptions.stdin !== undefined) {
          options.sendInput(args, execOptions.stdin, child.stdin);
        } else {
          child.stdin.end(execOptions.stdin ?? '');
        }
      });
    }
  };
}

const DIST = fileURLToPath(new URL('../../dist/index.js', import.meta.url));

export interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
  events: Array<Record<string, unknown>>;
}

/** Runs the built CLI against the local remote; `--json` output is parsed into events. */
export function runCli(remote: LocalRemote, args: string[], extraEnv: Record<string, string> = {}): CliRun {
  const result = spawnSync(process.execPath, [DIST, '--sync-dir', remote.syncDir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...remote.env, ...extraEnv }
  });
  const events = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, events };
}

export function errorCode(run: CliRun): string | undefined {
  return run.events.find((event) => event.type === 'error')?.code as string | undefined;
}

export function resultData(run: CliRun): Record<string, unknown> | undefined {
  const summary = run.events.find((event) => event.type === 'result')?.summary as { data?: Record<string, unknown> } | undefined;
  return summary?.data;
}
