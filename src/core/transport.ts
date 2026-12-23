import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { type ConfiguredServer } from '../config/config.js';
import { discardSkillTree, holdsGitMetadata, isGitMetadata } from '../utils/skill-tree.js';
import { createEmptyManifest, GIT_METADATA_RSYNC_PATTERN, isLegacyManifestVersion, isRepresentableGitEntry, legacyVersionTag, rebuildRemoteManifestFromHashes, serializeManifest, type ServerManifest } from './manifest.js';
import { execFileAsync } from '../utils/utils.js';
import { printText } from '../cli/output.js';
import { isValidSkillName } from './skill-name.js';

export interface ServerProbeResult {
  check: string;
  ok: boolean;
  detail: string;
}

export interface RemoteAgentScanEntry {
  name: string;
  path: string;
  symlinked_skills: string[];
  directory_skills: string[];
}

export interface RemoteAgentScanResult {
  discovered_agents: RemoteAgentScanEntry[];
  remote_only_skills: string[];
  /** #626: remote names that fail `isValidSkillName`; left out of every list above and never used as a path. */
  invalid_skill_names?: string[];
  /** #561: with no declared remote agents, the candidate skill dirs that exist on the remote; suggestions only. */
  suggested_agents?: Array<{ name: string; path: string }>;
}

export interface ReceiverConfigPayload {
  remote_agents: Record<string, string>;
  links?: Record<string, string[]>;
}

const DEFAULT_REMOTE_ROOT = '~/.syncskill';
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

const SAFE_SKILL_NAME = /^[a-zA-Z0-9_-]+$/;

/** Issue 405: every remote path follows `server.remote_repo` (the value `remote add --remote-repo`
 * writes) instead of a hardcoded `~/.syncskill`, so a configured non-default root is really used. */
function remoteRoot(server: ConfiguredServer): string {
  const configured = typeof server.remote_repo === 'string' ? server.remote_repo.trim() : '';
  return configured === '' ? DEFAULT_REMOTE_ROOT : configured.replace(/\/+$/, '');
}

function remoteReceiver(server: ConfiguredServer): string {
  return `${remoteRoot(server)}/sync_receiver.mjs`;
}

function remoteSkillsDir(server: ConfiguredServer): string {
  return `${remoteRoot(server)}/skills`;
}

function remoteConfigPath(server: ConfiguredServer): string {
  return `${remoteRoot(server)}/receiver_config.json`;
}

/** Issue 408: nvm/fnm/volta installs are not on a non-login ssh PATH, so the receiver's interpreter is configurable.
 * #518: quoted like every remote path, so `~/…` means the remote home in bootstrap and in receiver calls alike. */
function remoteNode(server: ConfiguredServer): string {
  const configured = typeof server.node_bin === 'string' ? server.node_bin.trim() : '';
  return configured === '' ? 'node' : quoteRemotePath(configured);
}

const TRANSPORT_ERRNOS = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ETIMEDOUT', 'ENETUNREACH']);

/** Exit 255 is ssh's own failure (unreachable host, refused key, reset connection); the errno names
 * cover a missing ssh binary and the network errnos Node reports. A remote command that fails for a
 * reason of its own (exit 2, "Permission denied" on a directory) is not in this set.
 *
 * Tester #456: the real runtime's `execFile` error says `Command failed: ssh …` and carries the exit
 * status in `error.code`, not in its text, so the code decides whenever there is one; the message is
 * read only for an error without a code (a test runtime's text, a killed process). */
export function isTransportFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'number') return code === 255;
  if (typeof code === 'string') return TRANSPORT_ERRNOS.has(code);
  const message = error instanceof Error ? error.message : String(error);
  return /exited with code 255|ENOENT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH/i.test(message);
}

function connectTimeoutSeconds(server: ConfiguredServer): number {
  const ms = typeof server.connect_timeout_ms === 'number' && server.connect_timeout_ms > 0
    ? server.connect_timeout_ms
    : DEFAULT_CONNECT_TIMEOUT_MS;
  return Math.max(1, Math.round(ms / 1000));
}

/** A unix socket path is at most 103 bytes on macOS (104 with the NUL). ssh binds the master's socket at the
 * expanded ControlPath plus a 17-byte random suffix, and `%C` expands to 40 hex characters. */
const MAX_SOCKET_PATH_BYTES = 103;
const CONTROL_PATH_TOKEN_BYTES = 40;
const CONTROL_PATH_BIND_SUFFIX_BYTES = 17;
const CONTROL_PERSIST = '60s';

/** The directory under it must stay short, so not `$TMPDIR` (macOS's is ~50 bytes already). */
export function controlDir(): string {
  const override = process.env.SYNCSKILL_SSH_CONTROL_DIR?.trim();
  return override === undefined || override === '' ? `/tmp/syncskill-${process.getuid?.() ?? 'user'}` : override.replace(/\/+$/, '');
}

export function controlPathFits(dir: string): boolean {
  return Buffer.byteLength(dir) + 1 + CONTROL_PATH_TOKEN_BYTES + CONTROL_PATH_BIND_SUFFIX_BYTES <= MAX_SOCKET_PATH_BYTES;
}

const usableControlDirs = new Map<string, boolean>();

/** The directory holds live sockets to the user's servers: it must be ours, a real directory, and closed to others.
 * One that is not (another user created it first, a symlink, a wider mode) turns multiplexing off; it is never
 * chmod'ed or replaced. */
function ensureControlDir(dir: string): boolean {
  const known = usableControlDirs.get(dir);
  if (known !== undefined) return known;
  let usable = false;
  try {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stats = lstatSync(dir);
    usable = stats.isDirectory() && (process.getuid === undefined || stats.uid === process.getuid()) && (stats.mode & 0o077) === 0;
  } catch {
    usable = false;
  }
  usableControlDirs.set(dir, usable);
  return usable;
}

/** Issue 538: one push opens a dozen ssh connections, and OpenSSH >= 10.1 prints its post-quantum warning on each
 * handshake. A shared master per server makes it one handshake (one warning) per push; the master exits
 * CONTROL_PERSIST after its last client. Command-line options win over ~/.ssh/config, so a user's own ControlPath
 * for the host is not used here; `ssh_defaults.multiplex: false` hands control back to it. */
function multiplexOptions(server: ConfiguredServer): string[] {
  if (server.ssh_multiplex !== true || process.platform === 'win32') return [];
  const dir = controlDir();
  if (!controlPathFits(dir) || !ensureControlDir(dir)) return [];
  return ['-o', 'ControlMaster=auto', '-o', `ControlPath=${dir}/%C`, '-o', `ControlPersist=${CONTROL_PERSIST}`];
}

/** Issue 408: unattended calls never wait on a password or host-key prompt, and an unreachable host
 * fails inside the configured window instead of hanging. */
function sshOptions(server: ConfiguredServer): string[] {
  return ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${connectTimeoutSeconds(server)}`, ...multiplexOptions(server)];
}

export interface TransportRuntime {
  calls?: Array<{ file: string; args: string[]; stdin?: string }>;
  exec(file: string, args: string[], options?: { stdin?: string }): Promise<{ stdout: string; stderr: string }>;
}

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(
        `E_REMOTE_TRANSPORT: Timeout: ${message} exceeded ${timeoutMs / 1000}s\n` +
        `  Running rsync, scp, or ssh operations (including remote deletions) may continue after the CLI exits.`
      ));
    }, timeoutMs);

    promise
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

export function createTransportRuntime(): TransportRuntime {
  return {
    async exec(file, args, options = {}) {
      if (options.stdin === undefined) {
        const result = await execFileAsync(file, args, { encoding: 'utf8' });
        return {
          stdout: result.stdout,
          stderr: result.stderr
        };
      }

      return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(file, args, {
          stdio: ['pipe', 'pipe', 'pipe']
        });

        let stdout = '';
        let stderr = '';

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) {
            resolve({ stdout, stderr });
            return;
          }

          reject(Object.assign(
            new Error(`${file} exited with code ${code ?? 'unknown'}${stderr === '' ? '' : `: ${stderr}`}`),
            { code: code ?? undefined, stderr }
          ));
        });

        // A child that exits without reading its stdin (EPIPE) is judged by its exit code in 'close' above; without a
        // listener the write error is an uncaught exception that crashes the CLI.
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPIPE') reject(error);
        });
        child.stdin.end(options.stdin);
      });
    }
  };
}

function buildSshTarget(server: ConfiguredServer): string {
  return typeof server.user === 'string' ? `${server.user}@${server.host}` : server.host;
}

function buildSshArgs(server: ConfiguredServer, remoteArgs: string[]): string[] {
  return [
    ...(typeof server.port === 'number' ? ['-p', String(server.port)] : []),
    ...(typeof server.identity_file === 'string' ? ['-i', server.identity_file] : []),
    ...sshOptions(server),
    buildSshTarget(server),
    ...remoteArgs
  ];
}

interface RsyncOptions {
  delete?: boolean;
}

/**
 * Issue 424: rsync takes `-e` as one string and tokenizes it itself, so a plain `join(' ')` splits a
 * path containing spaces (macOS `Application Support` is a real identity_file). Quote each word the
 * way a POSIX shell would, and leave words without metacharacters untouched so existing argv text is
 * unchanged (`\''` is the only escape a single-quoted string needs).
 */
function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function buildRsyncArgs(server: ConfiguredServer, source: string | readonly string[], destination: string, options: RsyncOptions = {}): string[] {
  const sshParts = [
    'ssh',
    ...(typeof server.port === 'number' ? ['-p', String(server.port)] : []),
    ...(typeof server.identity_file === 'string' ? ['-i', server.identity_file] : []),
    ...sshOptions(server)
  ];

  return [
    '-az',
    `--exclude=${GIT_METADATA_RSYNC_PATTERN}`,
    ...(options.delete ? ['--delete'] : []),
    '-e',
    sshParts.map(shellQuote).join(' '),
    ...(typeof source === 'string' ? [source] : source),
    destination
  ];
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').sort()
    : [];
}

/** #626: the remote-listing boundary. Invalid names go to `invalid` instead of the returned list. */
function validRemoteSkillNames(value: unknown, invalid: Set<string>): string[] {
  return normalizeStringArray(value).filter((name) => {
    if (isValidSkillName(name)) return true;
    invalid.add(name);
    return false;
  });
}

function normalizeRemoteAgentScanEntry(value: unknown, invalid: Set<string>): RemoteAgentScanEntry[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [];
  }

  const record = value as Record<string, unknown>;

  if (typeof record.name !== 'string' || typeof record.path !== 'string') {
    return [];
  }

  return [{
    name: record.name,
    path: record.path,
    symlinked_skills: validRemoteSkillNames(record.symlinked_skills, invalid),
    directory_skills: validRemoteSkillNames(record.directory_skills, invalid)
  }];
}

export interface RemoteSkillScan {
  manifestVersion: unknown;
  manifest: ServerManifest;
  remoteHashes: Record<string, string>;
  unreadable: string[];
  invalidNames: string[];
}

/** Spec 2026-12-02 §5.3: the receiver's `scan-skills` — hashes of the canonical `skills/<name>` copies on the remote disk. */
export async function scanRemoteSkills(server: ConfiguredServer, runtime: TransportRuntime): Promise<RemoteSkillScan> {
  const parsed = await askReceiver(server, runtime, 'scan-skills');
  const hashes = typeof parsed.remote_hashes === 'object' && parsed.remote_hashes !== null ? parsed.remote_hashes as Record<string, unknown> : {};
  const invalid = new Set<string>();
  const hashed = new Set(validRemoteSkillNames(Object.keys(hashes), invalid));
  return {
    manifestVersion: parsed.manifest_version ?? null,
    manifest: { ...createEmptyManifest(server.name), ...(parsed.manifest as Partial<ServerManifest> | undefined), server: server.name },
    remoteHashes: Object.fromEntries(Object.entries(hashes).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && hashed.has(entry[0]))),
    unreadable: validRemoteSkillNames(parsed.unreadable, invalid),
    invalidNames: [...invalid].sort()
  };
}

/** Spec 2026-12-02 §5.3 step 1: a remote manifest whose `version` is present and not 1 is never interpreted. */
export function assertRemoteManifestCurrent(server: ConfiguredServer, version: unknown): void {
  if (!isLegacyManifestVersion(version)) return;
  throw new Error(
    `E_REMOTE_MANIFEST_LEGACY: ${server.name}'s remote manifest.json is version ${String(version)}, which this syncskill does not read; nothing was changed. ` +
      `Run \`syncskill refresh ${server.name} --remote\` to rebuild it from the remote disk (the original is kept as manifest.legacy-v${legacyVersionTag(version)}.json)`
  );
}

function countRemoteCopies(manifest: ServerManifest): number {
  return Object.values(manifest.skills ?? {}).filter((state) => typeof state?.remote_hash === 'string').length;
}

/**
 * Spec 2026-12-02 §5.3 step 2 (#619, #449/#480 family): a scan that finds nothing never replaces a manifest that lists
 * remote skills. The only way through is `refresh --remote --accept-empty`.
 */
export function assertScanNotEmpty(server: ConfiguredServer, scan: RemoteSkillScan, localManifest: ServerManifest): void {
  if (Object.keys(scan.remoteHashes).length > 0 || scan.unreadable.length > 0) return;
  const remoteCount = isLegacyManifestVersion(scan.manifestVersion) ? 0 : countRemoteCopies(scan.manifest);
  const localCount = countRemoteCopies(localManifest);
  if (remoteCount === 0 && localCount === 0) return;
  throw new Error(
    `E_REMOTE_SCAN_EMPTY: found no skill directories in ${remoteSkillsDir(server)} on ${server.name}, while the remote manifest lists ${remoteCount} ` +
      `and the local manifests/${server.name}.json lists ${localCount} remote skill(s); nothing was changed. ` +
      `If the remote really was emptied, run \`syncskill refresh ${server.name} --remote --accept-empty\` (both old manifests are kept as .bak)`
  );
}

export async function refreshRemoteManifestFromServer(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  localManifest: ServerManifest,
  updatedAt: string,
  options: { acceptEmpty?: boolean; onInvalidNames?: (names: string[]) => void } = {}
): Promise<ServerManifest> {
  await deployReceiver(server, runtime, null);
  const scan = await scanRemoteSkills(server, runtime);
  if (scan.invalidNames.length > 0) options.onInvalidNames?.(scan.invalidNames);
  if (options.acceptEmpty !== true) assertScanNotEmpty(server, scan, localManifest);
  const resetEmpty = options.acceptEmpty === true && Object.keys(scan.remoteHashes).length === 0 && scan.unreadable.length === 0;
  const corrected = rebuildRemoteManifestFromHashes(localManifest, scan.remoteHashes, scan.unreadable, updatedAt, resetEmpty);
  await pushManifest(server, corrected, runtime);
  return corrected;
}

export async function scanRemoteAgents(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  options: { deploy?: boolean; candidates?: Array<{ name: string; path: string }> } = {}
): Promise<RemoteAgentScanResult> {
  if (options.deploy !== false) {
    await deployReceiver(server, runtime, null);
  }

  // Single-quoted for the remote shell, so `~` reaches the receiver literally and it expands it to the remote home.
  const candidateArgs = (options.candidates ?? []).flatMap(({ name, path }) => ['--candidate', `'${`${name}=${path}`.replaceAll("'", "'\\''")}'`]);
  const parsed = await askReceiver(server, runtime, 'scan-agents', candidateArgs) as {
    discovered_agents?: unknown[];
    remote_only_skills?: unknown;
    suggested_agents?: unknown;
  };

  const suggested = Array.isArray(parsed.suggested_agents)
    ? parsed.suggested_agents.flatMap((entry) => {
        const record = entry as { name?: unknown; path?: unknown } | null;
        return typeof record?.name === 'string' && typeof record.path === 'string' ? [{ name: record.name, path: record.path }] : [];
      })
    : [];
  const invalid = new Set<string>();
  const discovered = Array.isArray(parsed.discovered_agents)
    ? parsed.discovered_agents.flatMap((entry) => normalizeRemoteAgentScanEntry(entry, invalid)).sort((left, right) => left.name.localeCompare(right.name))
    : [];
  const remoteOnly = validRemoteSkillNames(parsed.remote_only_skills, invalid);
  return {
    discovered_agents: discovered,
    remote_only_skills: remoteOnly,
    ...(invalid.size > 0 ? { invalid_skill_names: [...invalid].sort() } : {}),
    ...(suggested.length > 0 ? { suggested_agents: suggested } : {})
  };
}

/** #626: where nvm, volta and fnm put node on the remote, plus what a login shell finds; `~/…` for the remote home. */
const NODE_CANDIDATE_SCRIPT = [
  'for f in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.volta/bin/node',
  '"$HOME"/.local/share/fnm/node-versions/*/installation/bin/node "$HOME"/.fnm/node-versions/*/installation/bin/node',
  '"$(command -v node 2>/dev/null)"; do',
  'if [ -n "$f" ] && [ -x "$f" ]; then case "$f" in "$HOME"/*) printf \'%s\\n\' "~${f#"$HOME"}" ;; *) printf \'%s\\n\' "$f" ;; esac; fi;',
  'done; true'
].join(' ');

/** #626: node binaries that exist on the remote (read-only; best effort, `[]` when the listing itself fails). */
export async function listRemoteNodeCandidates(server: ConfiguredServer, runtime: TransportRuntime): Promise<string[]> {
  try {
    const { stdout } = await runtime.exec('ssh', buildSshArgs(server, ['sh', '-lc', shellQuote(NODE_CANDIDATE_SCRIPT)]));
    return [...new Set(stdout.split('\n').map((line) => line.trim()).filter((line) => line !== ''))];
  } catch {
    return [];
  }
}

function singleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** #626: the sentence a missing node_bin error ends with -- what exists on the remote and the command that selects it. */
export function nodeBinRemedy(server: ConfiguredServer, candidates: string[]): string {
  if (candidates.length === 0) {
    return `no node was found under ~/.nvm, ~/.volta, ~/.local/share/fnm or on the login PATH of ${server.name}; install Node.js 18+ there, then run \`syncskill remote add ${server.name} --node-bin '<path>'\``;
  }
  return `node found on ${server.name}: ${candidates.join(', ')}. Select one with: ${candidates.map((path) => `syncskill remote add ${server.name} --node-bin ${singleQuote(path)}`).join(' | ')}`;
}

async function nodeNotFound(server: ConfiguredServer, runtime: TransportRuntime, what: string, cause: unknown): Promise<Error> {
  const configured = typeof server.node_bin === 'string' && server.node_bin.trim() !== '' ? server.node_bin.trim() : 'node';
  return new Error(
    `E_RECEIVER_NODE_NOT_FOUND: ${server.name}: ${what} (node_bin ${configured}); ${nodeBinRemedy(server, await listRemoteNodeCandidates(server, runtime))}`,
    { cause }
  );
}

export type ServerCheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface ServerCheck {
  check: 'transport' | 'node' | 'receiver' | 'manifest';
  status: ServerCheckStatus;
  detail: string;
  /** The error code a failing check stands for (spec §11.3 decides the exit code). */
  code?: string;
  node_candidates?: string[];
  commands?: string[];
}

/**
 * #626: `remote check` -- read-only. ssh reachability, the configured node and its version, whether the remote receiver
 * is this CLI's (md5), and the remote manifest's version. Unlike probeServerAccess it never deploys the receiver or
 * creates a directory: every call is `true`, `<node> --version`, `md5sum` or a `cat`.
 */
export async function checkServer(server: ConfiguredServer, runtime: TransportRuntime = createTransportRuntime()): Promise<ServerCheck[]> {
  const checks: ServerCheck[] = [];
  const skipped = (check: ServerCheck['check']): ServerCheck => ({ check, status: 'skipped', detail: 'not checked: ssh failed' });
  try {
    await runtime.exec('ssh', buildSshArgs(server, ['true']));
    checks.push({ check: 'transport', status: 'ok', detail: `ssh ${buildSshTarget(server)} ok` });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({ check: 'transport', status: 'fail', code: 'E_REMOTE_TRANSPORT', detail: `cannot reach ${server.name}: ${message.split('\n')[0]}` });
    return [...checks, skipped('node'), skipped('receiver'), skipped('manifest')];
  }

  const configured = typeof server.node_bin === 'string' && server.node_bin.trim() !== '' ? server.node_bin.trim() : 'node';
  try {
    const { stdout } = await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), '--version']));
    const version = stdout.trim();
    const major = Number(/^v(\d+)\./.exec(version)?.[1] ?? NaN);
    if (Number.isNaN(major)) {
      checks.push({ check: 'node', status: 'fail', code: 'E_RECEIVER_NODE_VERSION', detail: `${configured} reported an invalid version: ${JSON.stringify(version.slice(0, 80))}` });
    } else if (major < 18) {
      checks.push({ check: 'node', status: 'fail', code: 'E_RECEIVER_NODE_TOO_OLD', detail: `${configured} is ${version}; the receiver needs Node.js 18 or newer` });
    } else {
      checks.push({ check: 'node', status: 'ok', detail: `${configured} ${version}` });
    }
  } catch (error) {
    if (isTransportFailure(error)) {
      checks.push({ check: 'node', status: 'fail', code: 'E_REMOTE_TRANSPORT', detail: `cannot reach ${server.name}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}` });
    } else {
      const candidates = await listRemoteNodeCandidates(server, runtime);
      checks.push({
        check: 'node',
        status: 'fail',
        code: 'E_RECEIVER_NODE_NOT_FOUND',
        detail: `${configured} does not run on ${server.name}; ${nodeBinRemedy(server, candidates)}`,
        node_candidates: candidates,
        commands: candidates.map((path) => `syncskill remote add ${server.name} --node-bin ${singleQuote(path)}`)
      });
    }
  }

  const receiverCurrent = !(await receiverNeedsUpdate(server, runtime));
  checks.push(receiverCurrent
    ? { check: 'receiver', status: 'ok', detail: `${remoteReceiver(server)} matches this CLI` }
    : { check: 'receiver', status: 'warn', detail: `${remoteReceiver(server)} is missing or differs from this CLI; \`syncskill remote upgrade ${server.name}\` replaces it without pushing skills`, commands: [`syncskill remote upgrade ${server.name}`] });

  const manifestPath = quoteRemotePath(`${remoteRoot(server)}/manifest.json`);
  try {
    const { stdout } = await runtime.exec('ssh', buildSshArgs(server, ['sh', '-lc', shellQuote(`if [ -f ${manifestPath} ]; then cat ${manifestPath}; else printf __SYNCSKILL_NO_MANIFEST__; fi`)]));
    if (stdout.trim() === '__SYNCSKILL_NO_MANIFEST__') {
      checks.push({ check: 'manifest', status: 'ok', detail: 'no remote manifest yet; the first push writes one' });
    } else {
      let version: unknown;
      try {
        version = (JSON.parse(stdout) as { version?: unknown }).version;
      } catch {
        version = undefined;
        checks.push({ check: 'manifest', status: 'fail', code: 'E_RECEIVER_INVALID_OUTPUT', detail: `${remoteRoot(server)}/manifest.json is not valid JSON` });
      }
      if (checks.at(-1)?.check !== 'manifest') {
        checks.push(isLegacyManifestVersion(version)
          ? { check: 'manifest', status: 'fail', code: 'E_REMOTE_MANIFEST_LEGACY', detail: `remote manifest is version ${String(version)}; run \`syncskill refresh ${server.name} --remote\` to rebuild it from the remote disk` }
          : { check: 'manifest', status: 'ok', detail: 'remote manifest version 1' });
      }
    }
  } catch (error) {
    checks.push({
      check: 'manifest',
      status: 'fail',
      code: isTransportFailure(error) ? 'E_REMOTE_TRANSPORT' : 'E_RECEIVER_FAILED',
      detail: `cannot read ${remoteRoot(server)}/manifest.json: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
    });
  }
  return checks;
}

export async function probeServerAccess(
  server: ConfiguredServer,
  runtime: TransportRuntime = createTransportRuntime()
): Promise<ServerProbeResult[]> {
  try {
    await runtime.exec('ssh', buildSshArgs(server, ['true']));
  } catch (error) {
    return [
      {
        check: 'transport',
        ok: false,
        detail: error instanceof Error ? error.message : String(error)
      }
    ];
  }

  try {
    await deployReceiver(server, runtime, null);
  } catch (error) {
    return [
      { check: 'transport', ok: true, detail: 'ssh ok' },
      {
        check: 'receiver',
        ok: false,
        detail: error instanceof Error ? error.message : String(error)
      }
    ];
  }

  try {
    await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'manifest']));
  } catch (error) {
    return [
      { check: 'transport', ok: true, detail: 'ssh ok' },
      { check: 'receiver', ok: true, detail: 'receiver ok' },
      {
        check: 'manifest',
        ok: false,
        detail: error instanceof Error ? error.message : String(error)
      }
    ];
  }

  try {
    const result = await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'probe-access']));
    const parsed = JSON.parse(result.stdout || '{}') as { checks?: ServerProbeResult[] };

    return [
      { check: 'transport', ok: true, detail: 'ssh ok' },
      { check: 'receiver', ok: true, detail: 'receiver ok' },
      ...(parsed.checks ?? [])
    ];
  } catch (error) {
    return [
      { check: 'transport', ok: true, detail: 'ssh ok' },
      { check: 'receiver', ok: true, detail: 'receiver ok' },
      {
        check: 'probe',
        ok: false,
        detail: error instanceof Error ? error.message : String(error)
      }
    ];
  }
}

/**
 * Orca #644 (spec 2026-12-08-push-round-trips-design.md M1): the receiver's md5 from a remote's stdout. The merged prepare
 * call prints `SYNCSKILL_MD5 <hash>  <path>` so a profile line before it cannot pass for the hash; the plain `md5sum`
 * call (previews, `remote check`) names the file on its line. No 32-hex word means "unknown", and callers treat that as
 * "needs update".
 */
export function parseReceiverMd5(stdout: string): string | null {
  const sentinel = /^SYNCSKILL_MD5 ([0-9a-f]{32})(?:\s|$)/m.exec(stdout);
  if (sentinel) return sentinel[1]!;
  if (/^SYNCSKILL_MD5\b/m.test(stdout)) return null;
  // A bare hash line is also read: a `md5sum` that prints only the digest (local-remote-truth.test.ts's shim) answered so before.
  const plain = /^([0-9a-f]{32})(?:\s.*sync_receiver\.mjs)?\s*$/m.exec(stdout);
  return plain ? plain[1]! : null;
}

function receiverMd5Command(server: ConfiguredServer): string {
  const path = quoteRemotePath(remoteReceiver(server));
  return `if [ ! -L ${path} ] && [ -f ${path} ]; then md5sum ${path}; fi`;
}

export async function receiverNeedsUpdate(server: ConfiguredServer, runtime: TransportRuntime, options: { throwOnTransport?: boolean } = {}): Promise<boolean> {
  const receiverContent = await readFile(new URL('../receiver/sync_receiver.mjs', import.meta.url), 'utf8');
  const localHash = createHash('md5').update(receiverContent).digest('hex');

  try {
    const result = await runtime.exec('ssh', buildSshArgs(server, ['sh', '-c', shellQuote(receiverMd5Command(server))]));
    return localHash !== parseReceiverMd5(result.stdout);
  } catch (error) {
    // #620: a read-only preview must not report "receiver outdated" for a host it could not reach.
    if (options.throwOnTransport === true && isTransportFailure(error)) {
      throw new Error(`E_REMOTE_TRANSPORT: cannot reach ${server.name}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`, { cause: error });
    }
    // Remote file doesn't exist or md5sum failed
    return true;
  }
}

/**
 * Installs this CLI's receiver when the remote one differs, then writes `receiverConfig` to receiver_config.json.
 * `null` keeps the remote receiver_config.json as it is. No default: a bare `{ remote_agents }` replaced the per-skill
 * `links` a push wrote (#522, #554), so only a caller about to apply links passes a config. Read-only commands never
 * call this (they write nothing on the remote). Returns whether the receiver was replaced.
 */
/**
 * Orca #644 (2026-12-08): one command checks (and if need be installs) a server's receiver once. A push called this twice
 * -- before its scan and again before applying links -- paying a `mkdir` and an `md5sum` round trip each time, and on a
 * host without `md5sum` a full re-upload each time. Keyed by the runtime object, which one command creates and drops, so
 * a later command (or `remote upgrade`, which makes its own runtime) always checks afresh.
 */
const verifiedReceivers = new WeakMap<TransportRuntime, Set<string>>();
const receiverKey = (server: ConfiguredServer): string =>
  JSON.stringify([server.name, server.user ?? null, server.host, server.port ?? null, remoteRoot(server)]);

export async function deployReceiver(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  receiverConfig: ReceiverConfigPayload | null
): Promise<boolean> {
  const verified = verifiedReceivers.get(runtime) ?? new Set<string>();
  verifiedReceivers.set(runtime, verified);
  if (verified.has(receiverKey(server))) {
    if (receiverConfig !== null) await writeReceiverConfig(server, runtime, receiverConfig);
    return false;
  }
  // Issue 422: a non-default `remote_repo` may not exist yet. Create it (and `skills/`) before
  // bootstrap, otherwise bootstrap only provisions `~/.syncskill` and the receiver write dies
  // with a bare `No such file or directory`.
  const root = remoteRoot(server);
  const receiver = await readFile(new URL('../receiver/sync_receiver.mjs', import.meta.url), 'utf8');
  const localHash = createHash('md5').update(receiver).digest('hex');
  // Keep preparation on one non-login shell call so PATH and the digest's stdout are unaffected by login profiles.
  const prepare = `mkdir -p ${quoteRemotePath(root)} ${quoteRemotePath(remoteSkillsDir(server))} && { printf 'SYNCSKILL_MD5 '; ${receiverMd5Command(server)} 2>/dev/null || true; }`;
  let prepared: string;
  try {
    prepared = (await runtime.exec('ssh', buildSshArgs(server, ['sh', '-c', shellQuote(prepare)]))).stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A transport failure is not a writability fact. Exit 255 is ssh's own failure (unreachable
    // host, refused key); naming the root would send the operator to the wrong place.
    if (isTransportFailure(error)) {
      throw new Error(`E_REMOTE_TRANSPORT: cannot reach ${server.name} to prepare ${root}: ${message}`);
    }
    throw new Error(
      `E_REMOTE_ROOT: cannot create ${root} on ${server.name}: ${message}. ` +
        `Create the directory on the remote host, or choose a writable --remote-repo.`
    );
  }

  const needsUpdate = parseReceiverMd5(prepared) !== localHash;

  if (needsUpdate) {
    const bootstrap = await readFile(new URL('../receiver/bootstrap_remote.sh', import.meta.url), 'utf8');

    // Issue 422: the bootstrap script takes the root as its first argument instead of assuming
    // `$HOME/.syncskill`, so it checks write access on the root that is actually in use.
    const bootstrapArgs = [
      'env',
      `SYNCSKILL_NODE_BIN=${remoteNode(server)}`,
      'sh', '-s', '--', quoteRemotePath(root)
    ];
    try {
      await runtime.exec('ssh', buildSshArgs(server, bootstrapArgs), { stdin: bootstrap });
    } catch (error) {
      // The bootstrap names a remote Node problem on stderr; surface that code instead of "ssh exited with code N".
      const stderr = String((error as { stderr?: unknown }).stderr ?? '');
      const refusal = /^(E_RECEIVER_[A-Z_]+): (.*)$/m.exec(stderr);
      if (refusal?.[1] === 'E_RECEIVER_NODE_NOT_FOUND') {
        throw await nodeNotFound(server, runtime, refusal[2]!.replace(/; set servers\.<name>\.node_bin.*$/, ''), error);
      }
      if (refusal) {
        throw new Error(`${refusal[1]}: ${server.name}: ${refusal[2]}`, { cause: error });
      }
      throw error;
    }
    await publishRemoteFile(server, runtime, remoteReceiver(server), receiver);
  }

  verified.add(receiverKey(server));
  if (receiverConfig !== null) await writeReceiverConfig(server, runtime, receiverConfig);
  return needsUpdate;
}

// Keep the program on one shell line and pass all deployment-specific values as arguments.
const PUBLISH_REMOTE_FILE = `
  const fs = require('node:fs/promises');
  const { randomUUID } = require('node:crypto');
  const [target, length] = process.argv.slice(1);
  const expected = Number(length);
  if (!Number.isSafeInteger(expected) || expected < 0 || String(expected) !== length) {
    throw new Error('Invalid upload length');
  }
  async function targetMode() {
    const live = await fs.lstat(target).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (live && !live.isFile()) throw new Error('Refusing to publish to non-regular file: ' + target);
    return live ? live.mode & 0o777 : 0o600;
  }
  async function publish() {
    await targetMode();
    const temp = target + '.upload-' + randomUUID();
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      let remaining = expected;
      for await (const chunk of process.stdin) {
        if (chunk.length > remaining) throw new Error('Input exceeds announced upload length');
        await handle.writeFile(chunk);
        remaining -= chunk.length;
      }
      if (remaining !== 0 || !process.stdin.readableEnded) throw new Error('Input ended before announced upload length');
      await handle.chmod(await targetMode());
      await handle.close();
      await fs.rename(temp, target);
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
  }
  publish().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
`.trim().replace(/\n\s*/g, ' ');

async function publishRemoteFile(server: ConfiguredServer, runtime: TransportRuntime, path: string, content: string): Promise<void> {
  await runtime.exec('ssh', buildSshArgs(server, [
    remoteNode(server), '--input-type=commonjs', '-e', shellQuote(PUBLISH_REMOTE_FILE), '--', quoteRemotePath(path), String(Buffer.byteLength(content))
  ]), { stdin: content });
}

async function writeReceiverConfig(server: ConfiguredServer, runtime: TransportRuntime, receiverConfig: ReceiverConfigPayload): Promise<void> {
  await publishRemoteFile(server, runtime, remoteConfigPath(server), `${JSON.stringify(receiverConfig, null, 2)}\n`);
}

export async function applyRemoteLinks(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  receiverConfig: ReceiverConfigPayload = { remote_agents: server.remote_agents },
  options: { preserveRemoteSkills?: boolean } = {}
): Promise<void> {
  await deployReceiver(server, runtime, receiverConfig);
  // Do not fall back: an older receiver swapped in after deployment can delete skills in its legacy `apply`.
  const result = await askReceiver(server, runtime, 'apply-links-only', options.preserveRemoteSkills ? ['--preserve-remote-skills'] : []);
  if (result?.links_applied !== true) {
    throw new Error(`E_RECEIVER_INVALID_OUTPUT: ${server.name}'s receiver did not acknowledge link-only apply; run \`syncskill remote upgrade ${server.name}\` before retrying`);
  }
}

/**
 * Orca #644 (spec 2026-12-08-push-round-trips-design.md M3): the end of a push -- manifest, receiver_config.json, links --
 * in one receiver call instead of `write-manifest`, a `cat >` and `apply-links-only`. The manifest travels as
 * `serializeManifest`'s text (so transient fields are stripped as before) and the config as the text `cat` used to write.
 * No fallback and no `deployReceiver` here: the receiver was verified earlier in this command, and one swapped in since
 * answers `Unsupported receiver command` (E_RECEIVER_UNSUPPORTED), as `applyRemoteLinks` does for `apply-links-only`.
 */
export async function finishPush(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  manifest: ServerManifest,
  receiverConfig: ReceiverConfigPayload,
  options: { preserveRemoteSkills?: boolean } = {}
): Promise<void> {
  const result = await askReceiver(server, runtime, 'finish-push', [], JSON.stringify({
    manifest: serializeManifest(manifest),
    receiver_config: `${JSON.stringify(receiverConfig, null, 2)}\n`,
    preserve_remote_skills: options.preserveRemoteSkills === true
  }));
  if (result?.links_applied !== true) {
    throw new Error(`E_RECEIVER_INVALID_OUTPUT: ${server.name}'s receiver did not acknowledge finish-push; run \`syncskill remote upgrade ${server.name}\` before retrying`);
  }
}

/** A missing skills directory (first push to a server) is an empty list; anything else means the
 * remote could not be read, and callers must not treat "could not read" as "nothing is there".
 * Tester #456: only `ls`'s own report about the skills directory counts (BSD `ls: <dir>: No such …`,
 * GNU `ls: cannot access '<dir>': No such …`); ssh's "Identity file … No such file or directory"
 * warning is not it. */
function isAbsentSkillsDir(error: unknown, server: ConfiguredServer): boolean {
  if (isTransportFailure(error)) return false;
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr !== '' ? stderr : error instanceof Error ? error.message : String(error);
  const tail = remoteSkillsDir(server).replace(/^~\//, '');
  return [...text.matchAll(/(?:^|: )ls: (?:cannot access )?'?([^'\n]*?)'?: No such file or directory/gm)]
    .some((match) => (match[1] ?? '').replace(/\/+$/, '').endsWith(tail));
}

export async function listRemoteSkills(server: ConfiguredServer, runtime: TransportRuntime): Promise<string[]> {
  try {
    const result = await runtime.exec('ssh', buildSshArgs(server, ['ls', quoteRemotePath(remoteSkillsDir(server))]));
    return result.stdout
      .trim()
      .split('\n')
      .filter(name => name.length > 0)
      .sort();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Tester #456: this used to be `return []` for every failure, so an unreachable host looked like
    // an empty remote and a push reported `deleted_skills: []` with exit 0 even under --dry-run.
    if (isAbsentSkillsDir(error, server)) {
      return [];
    }
    throw new Error(`E_REMOTE_TRANSPORT: cannot list the skills on ${server.name}: ${message}`);
  }
}

export async function deleteRemoteSkills(
  server: ConfiguredServer,
  skills: string[],
  runtime: TransportRuntime
): Promise<void> {
  if (skills.length === 0) {
    return;
  }

  for (const skill of skills) {
    if (!SAFE_SKILL_NAME.test(skill)) {
      throw new Error(`Invalid skill name: ${skill}`);
    }
  }

  // The receiver removes them: a tree that holds `.git` is set aside there, not deleted (spec 2026-12-23 rule 3).
  await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'remove-skills', ...skills.map(quoteRemotePath)]));
}

export interface RemoteTakeoverAction {
  agent: string;
  path: string;
  action: 'takeover';
  remote_type: 'directory' | 'file' | 'other';
}

export interface RemoteTakeoverSkip {
  agent: string;
  path: string;
  reason: 'not present' | 'already symlink';
}

export interface RemoteTakeoverResult {
  server: string;
  skill: string;
  takeovers: RemoteTakeoverAction[];
  skipped: RemoteTakeoverSkip[];
}

export interface RemoteTakeoverOptions {
  agent?: string;
  dryRun?: boolean;
  runtime?: TransportRuntime;
}

function createTransportError(code: 'E_USAGE' | 'E_AGENT_NOT_CONFIGURED' | 'E_TAKEOVER_FAILED', message: string): Error {
  return new Error(`${code}: ${message}`);
}

function joinRemotePath(basePath: string, skill: string): string {
  return `${basePath.replace(/\/+$/, '')}/${skill}`;
}

function escapeDoubleQuoted(value: string): string {
  // `$` matters as much as the quote characters: inside double quotes the remote shell would
  // expand `$HOME` or `$(...)`, so a literal path must escape it too (issue 421).
  return value.replace(/[\\"`$]/g, '\\$&');
}

function quoteRemotePath(path: string): string {
  if (path === '~') {
    return '"$HOME"';
  }
  if (path.startsWith('~/')) {
    return `"$HOME/${escapeDoubleQuoted(path.slice(2))}"`;
  }

  return `"${escapeDoubleQuoted(path)}"`;
}

async function inspectRemotePath(
  server: ConfiguredServer,
  remotePath: string,
  runtime: TransportRuntime
): Promise<'missing' | 'symlink' | 'directory' | 'file' | 'other'> {
  const quotedPath = quoteRemotePath(remotePath);
  const result = await runtime.exec('ssh', buildSshArgs(server, [
    'sh',
    '-lc',
    shellQuote(`if [ -L ${quotedPath} ]; then printf symlink; elif [ -d ${quotedPath} ]; then printf directory; elif [ -f ${quotedPath} ]; then printf file; elif [ -e ${quotedPath} ]; then printf other; else printf missing; fi`)
  ]));

  const type = result.stdout.trim();
  if (type === 'missing' || type === 'symlink' || type === 'directory' || type === 'file' || type === 'other') {
    return type;
  }

  return 'other';
}

export async function takeOverRemoteSkill(
  server: ConfiguredServer,
  skill: string,
  options: RemoteTakeoverOptions = {}
): Promise<RemoteTakeoverResult> {
  if (!SAFE_SKILL_NAME.test(skill)) {
    throw createTransportError('E_USAGE', `Invalid skill name: ${skill}`);
  }

  const runtime = options.runtime ?? createTransportRuntime();
  const remoteAgents = server.remote_agents ?? {};
  if (options.agent && !(options.agent in remoteAgents)) {
    throw createTransportError('E_AGENT_NOT_CONFIGURED', `Remote agent not configured: ${options.agent}`);
  }

  const selectedAgents = options.agent
    ? [[options.agent, remoteAgents[options.agent]]]
    : Object.entries(remoteAgents).sort(([left], [right]) => left.localeCompare(right));

  if (selectedAgents.length === 0) {
    throw createTransportError('E_USAGE', `No remote agents configured for ${server.name}`);
  }

  try {
    const remoteSkillType = await inspectRemotePath(server, `${remoteSkillsDir(server)}/${skill}`, runtime);
    if (remoteSkillType === 'missing') {
      throw createTransportError('E_USAGE', `Remote skill not found: ${skill}. Push it first: \`syncskill push ${server.name}\``);
    }

    const result: RemoteTakeoverResult = {
      server: server.name,
      skill,
      takeovers: [],
      skipped: []
    };

    for (const [agent, agentPath] of selectedAgents) {
      const remotePath = joinRemotePath(agentPath, skill);
      const remoteType = await inspectRemotePath(server, remotePath, runtime);

      if (remoteType === 'missing') {
        result.skipped.push({ agent, path: remotePath, reason: 'not present' });
        continue;
      }

      if (remoteType === 'symlink') {
        result.skipped.push({ agent, path: remotePath, reason: 'already symlink' });
        continue;
      }

      result.takeovers.push({
        agent,
        path: remotePath,
        action: 'takeover',
        remote_type: remoteType
      });

      if (options.dryRun) {
        continue;
      }

      await runtime.exec('ssh', buildSshArgs(server, [
        'sh',
        '-lc',
        shellQuote(`rm -rf ${quoteRemotePath(remotePath)} && ln -s ${quoteRemotePath(`${remoteSkillsDir(server)}/${skill}`)} ${quoteRemotePath(remotePath)}`)
      ]));
    }

    return result;
  } catch (error) {
    if (error instanceof Error && /^E_[A-Z_]+:/.test(error.message)) {
      throw error;
    }

    throw createTransportError(
      'E_TAKEOVER_FAILED',
      `Failed to take over ${skill} on ${server.name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export async function pushManifest(server: ConfiguredServer, manifest: ServerManifest, runtime: TransportRuntime): Promise<void> {
  await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'write-manifest']), {
    stdin: serializeManifest(manifest)
  });
}

export interface RemoteStagingEntry {
  skill: string;
  name: string;
  path: string;
  age_ms: number;
  bytes: number;
}

export interface RemoteStagingPruneResult {
  applied: boolean;
  pruned: RemoteStagingEntry[];
  skipped: RemoteStagingEntry[];
}

/**
 * Tester #522: a receiver older than `receiverCommand` answers the ssh call with an error ("Unsupported receiver
 * command: …", the mjs's own refusal) or, on some versions, with human usage text. Both used to reach `JSON.parse`
 * as raw text, so `syncskill prune` on the oldest server died with a SyntaxError and a Node stack. Every maintenance
 * ask goes through this one reader so the refusal names the server, the command and the upgrade the same way.
 */
async function askReceiver(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  receiverCommand: string,
  extraArgs: string[] = [],
  stdin?: string
): Promise<Record<string, unknown>> {
  const remoteArgs = [remoteNode(server), quoteRemotePath(remoteReceiver(server)), receiverCommand, ...extraArgs];
  let stdout: string;
  try {
    ({ stdout } = await runtime.exec('ssh', buildSshArgs(server, remoteArgs), stdin === undefined ? {} : { stdin }));
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
    const text = `${stderr} ${error instanceof Error ? error.message : String(error)}`;
    // #522: every receiver version says "Unsupported receiver command"; a usage line is a receiver that is not this CLI's.
    if (/unsupported receiver command|^\s*usage:/im.test(text)) {
      throw new Error(
        `E_RECEIVER_UNSUPPORTED: ${server.name}'s receiver does not know \`${receiverCommand}\`; ` +
        `upgrade it with \`syncskill remote upgrade ${server.name}\` (installs the current receiver, pushes no skills), then run this again`, { cause: error });
    }
    if (isTransportFailure(error)) {
      throw new Error(`E_REMOTE_TRANSPORT: cannot reach ${server.name} to run \`${receiverCommand}\`: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    // #626: the receiver is current (so bootstrap did not run) but its node is gone, e.g. nvm removed that version.
    if ((error as { code?: unknown }).code === 127) {
      throw await nodeNotFound(server, runtime, `the remote shell could not run node for \`${receiverCommand}\``, error);
    }
    // Node prints an uncaught throw as `file:line`, the source line, a caret, then `Error: <message>`; name the message.
    const lines = (stderr === '' ? (error instanceof Error ? error.message : String(error)) : stderr).split('\n').map((line) => line.trim()).filter(Boolean);
    const said = (lines.find((line) => /^(?:[A-Za-z]*Error|E_[A-Z_]+)\b/.test(line)) ?? lines[0] ?? 'no output').slice(0, 300);
    throw new Error(
      `E_RECEIVER_FAILED: ${server.name}'s receiver failed \`${receiverCommand}\`: ${said}. ` +
      `If the receiver is older than this CLI, upgrade it with \`syncskill remote upgrade ${server.name}\` (pushes no skills), then run this again`, { cause: error });
  }
  try {
    return (stdout.trim() === '' ? {} : JSON.parse(stdout)) as Record<string, unknown>;
  } catch {
    const preview = stdout.trim().slice(0, 120);
    throw new Error(
      `E_RECEIVER_INVALID_OUTPUT: ${server.name}'s receiver answered \`${receiverCommand}\` with something that is not JSON ` +
      `(${JSON.stringify(preview)}); the receiver is probably older than this CLI — upgrade it with \`syncskill remote upgrade ${server.name}\`, then run this again`);
  }
}

/** Issue #426: list, and with `apply` delete, staging trees an interrupted push left on the remote. */
export async function pruneRemoteStaging(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  options: { apply?: boolean; olderThanMs?: number } = {}
): Promise<RemoteStagingPruneResult> {
  const extraArgs: string[] = [];
  if (options.apply) extraArgs.push('--apply');
  if (typeof options.olderThanMs === 'number') {
    extraArgs.push('--older-than-ms', String(Math.max(0, Math.floor(options.olderThanMs))));
  }
  const parsed = (await askReceiver(server, runtime, 'prune-staging', extraArgs)) as Partial<RemoteStagingPruneResult>;

  return {
    applied: parsed.applied === true,
    pruned: Array.isArray(parsed.pruned) ? parsed.pruned : [],
    skipped: Array.isArray(parsed.skipped) ? parsed.skipped : []
  };
}

export interface RemoteBackupRecoverResult {
  applied: boolean;
  recovered: Array<{ skill: string; from: string; to: string }>;
  skipped: Array<{ skill: string; reason: 'live-present' | 'ambiguous'; backups: string[] }>;
}

/**
 * Issue #426 follow-up: a crash between the two renames of a swap leaves `.<skill>.backup-*` as the only copy and no
 * live tree. The receiver puts such a backup back; this asks it to (reporting only unless `apply`) and returns the answer.
 */
export async function recoverRemoteBackups(
  server: ConfiguredServer,
  runtime: TransportRuntime,
  options: { apply?: boolean } = {}
): Promise<RemoteBackupRecoverResult> {
  const extraArgs = options.apply ? ['--apply'] : [];
  const parsed = (await askReceiver(server, runtime, 'recover-backup', extraArgs)) as Partial<RemoteBackupRecoverResult>;

  return {
    applied: parsed.applied === true,
    recovered: Array.isArray(parsed.recovered) ? parsed.recovered : [],
    skipped: Array.isArray(parsed.skipped) ? parsed.skipped : []
  };
}

export async function pushSkillDirectory(
  server: ConfiguredServer,
  sourceDir: string,
  skill: string,
  runtime: TransportRuntime
): Promise<void> {
  // Issue 421 review: the rsync fallback passes the name as a remote shell word. A local
  // directory called `a;id` would execute `id` remotely, and "my skill" would shift argv.
  if (!SAFE_SKILL_NAME.test(skill)) throw new Error(`Invalid skill name: ${skill}`);
  // Issue #425: never rsync into the live directory. Transfer into a hidden sibling, then ask the receiver for an
  // atomic rename; an interrupted transfer leaves the old tree in place and a half tree is never read as truth.
  const staging = `${remoteSkillsDir(server)}/.${skill}.staging-${randomUUID()}`;
  try {
    await runtime.exec(
      'rsync',
      buildRsyncArgs(server, `${sourceDir}/`, `${buildSshTarget(server)}:${quoteRemotePath(`${staging}/`)}`, { delete: true }),
      {}
    );
  } catch (error) {
    if (!shouldFallbackFromRsync(error)) {
      // Issue #426: a partial transfer must not leave a staging tree behind.
      await discardRemoteStaging(server, staging, runtime);
      const detail = (error as { message?: unknown } | null)?.message;
      const message = typeof detail === 'string' ? detail : String(error);
      throw new Error(`E_REMOTE_TRANSPORT: cannot send ${skill} to ${server.name}: ${message}`, { cause: error });
    }

    await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'import-skill', quoteRemotePath(skill)]), {
      stdin: JSON.stringify(await collectSkillData(sourceDir))
    });
    return;
  }

  // rsync's own failure may fall back; a failed promote is the receiver's answer and propagates as-is.
  try {
    await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'promote-skill', quoteRemotePath(skill), quoteRemotePath(staging)]), {});
  } catch (error) {
    // Issue #426: the receiver cleans up when it ran and failed; this covers an ssh-level failure
    // where the receiver never saw the promote. Best-effort, so the original error still propagates.
    await discardRemoteStaging(server, staging, runtime);
    throw error;
  }
}

export interface SkillTransfer {
  skill: string;
  sourceDir: string;
}

export interface SkillTransferResult {
  pushed: string[];
  /** A source that stopped being a directory before its per-skill turn (#623: skipped by name, not a failure). */
  vanished: string[];
  failed: Array<{ skill: string; error: unknown }>;
}

/**
 * Orca #644 (spec docs/superpowers/specs/2026-12-08-batched-skill-transfer-design.md): every skill whose local directory
 * is named after it travels in ONE rsync into a batch root and is promoted by ONE receiver call, instead of an rsync and
 * a promote (a remote Node start) per skill. Anything the batch cannot settle -- an rsync failure, an older receiver, a
 * lost promote answer -- falls back to `pushSkillDirectory` per skill, so a failure stays the failing skill's (#623) and
 * no staging tree is left (#426). Results are in transfer order.
 */
export async function pushSkillDirectories(
  server: ConfiguredServer,
  transfers: readonly SkillTransfer[],
  runtime: TransportRuntime
): Promise<SkillTransferResult> {
  const outcome = new Map<string, { ok: true } | { ok: false; error: unknown } | { ok: 'vanished' }>();
  const one = async ({ skill, sourceDir }: SkillTransfer): Promise<void> => {
    if (!(await stat(sourceDir).then((entry) => entry.isDirectory(), () => false))) {
      outcome.set(skill, { ok: 'vanished' });
      return;
    }
    try {
      await pushSkillDirectory(server, sourceDir, skill, runtime);
      outcome.set(skill, { ok: true });
    } catch (error) {
      outcome.set(skill, { ok: false, error });
    }
  };
  // Only a real directory named after its skill joins the batch: today's per-skill rsync sends `<dir>/`, which follows a
  // symlinked root, while a batch source (no trailing slash) would send the link itself (independent review C1).
  const batch: SkillTransfer[] = [];
  for (const transfer of transfers) {
    const dir = transfer.sourceDir.replace(/\/+$/, '');
    const real = await lstat(dir).then((entry) => entry.isDirectory(), () => false);
    if (real && SAFE_SKILL_NAME.test(transfer.skill) && basename(dir) === transfer.skill) batch.push(transfer);
  }
  const single = transfers.filter((transfer) => !batch.includes(transfer));
  if (batch.length < 2) single.unshift(...batch.splice(0));
  if (batch.length > 0) {
    const root = `${remoteSkillsDir(server)}/..batch.staging-${randomUUID()}`;
    let promotedAnswer: { promoted: string[]; failed: Array<{ skill: string; message: string }> } | 'lost' | null = null;
    try {
      await runtime.exec('rsync', buildRsyncArgs(server, batch.map(({ sourceDir }) => sourceDir.replace(/\/+$/, '')), `${buildSshTarget(server)}:${quoteRemotePath(`${root}/`)}`, { delete: true }), {});
      try {
        const answer = await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'promote-skills', quoteRemotePath(root)]), {
          stdin: JSON.stringify(batch.map(({ skill }) => skill))
        });
        promotedAnswer = parsePromoteAnswer(answer.stdout) ?? 'lost';
      } catch {
        // An older receiver ("Unsupported receiver command") or a lost answer. The batch root is NOT removed from here: a
        // receiver still running could be renaming out of it, and an rm racing that rename is how a half tree goes live
        // (#425). A live receiver removes it in its own `finally`; a dead one leaves it to `prune` (24 h, #426). Every skill
        // then goes the per-skill way; one the receiver did promote is sent again, identical bytes.
        promotedAnswer = 'lost';
      }
    } catch {
      // rsync failed for the batch (or is missing): the per-skill path isolates the failing skill or falls back itself.
    }
    if (promotedAnswer === null || promotedAnswer === 'lost') {
      if (promotedAnswer === null) await discardRemoteStaging(server, root, runtime);
      single.push(...batch);
    } else {
      for (const skill of promotedAnswer.promoted) outcome.set(skill, { ok: true });
      for (const { skill, message } of promotedAnswer.failed) {
        outcome.set(skill, { ok: false, error: new Error(`E_REMOTE_TRANSPORT: cannot promote ${skill} on ${server.name}: ${message}`) });
      }
      for (const transfer of batch) if (!outcome.has(transfer.skill)) single.push(transfer);
    }
  }
  for (const transfer of single) await one(transfer);
  const pushed: string[] = [];
  const vanished: string[] = [];
  const failed: SkillTransferResult['failed'] = [];
  for (const { skill } of transfers) {
    const result = outcome.get(skill);
    if (result?.ok === true) pushed.push(skill);
    else if (result?.ok === 'vanished') vanished.push(skill);
    else if (result !== undefined) failed.push({ skill, error: result.error });
  }
  return { pushed, vanished, failed };
}

function parsePromoteAnswer(stdout: string): { promoted: string[]; failed: Array<{ skill: string; message: string }> } | null {
  try {
    const parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as { promoted?: unknown; failed?: unknown };
    if (!Array.isArray(parsed.promoted) || !Array.isArray(parsed.failed)) return null;
    if (!parsed.promoted.every((skill) => typeof skill === 'string')) return null;
    const failed = parsed.failed.filter((row): row is { skill: string; message: string } =>
      typeof row === 'object' && row !== null && typeof (row as { skill?: unknown }).skill === 'string' && typeof (row as { message?: unknown }).message === 'string');
    return failed.length === parsed.failed.length ? { promoted: parsed.promoted as string[], failed } : null;
  } catch {
    return null;
  }
}

/** Issue #426: best-effort; a cleanup failure must never mask the transfer error it follows. */
async function discardRemoteStaging(server: ConfiguredServer, staging: string, runtime: TransportRuntime): Promise<void> {
  try {
    await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'remove-staging', quoteRemotePath(staging)]));
  } catch {
    printText(`W_STAGING_LEFTOVER: ${staging} on ${server.name} (cleanup failed)`, 'warn');
  }
}

function shouldFallbackFromRsync(error: unknown): boolean {
  if (!(error instanceof Error)) return false;

  const { code, errno, stderr } = error as Error & { code?: string | number; errno?: number; stderr?: string };
  if (code === 'ENOENT' || code === 'EACCES' || errno === -2 || errno === -13) return true;

  return /^(?:[^\n]*sh[^:\n]*: (?:(?:line )?[0-9]+: )?)?rsync: (?:command )?not found\s*$/m.test(stderr || error.message);
}

function resolveSkillDestination(targetDir: string, relativePath: string): string {
  if (isAbsolute(relativePath)) {
    throw new Error(`Refusing to write exported file outside target directory: ${relativePath}`);
  }

  const destination = resolve(targetDir, relativePath);
  if (isOutsideDirectory(targetDir, destination)) {
    throw new Error(`Refusing to write exported file outside target directory: ${relativePath}`);
  }

  return destination;
}

function isOutsideDirectory(baseDir: string, targetPath: string): boolean {
  const relativePath = relative(baseDir, targetPath);
  return relativePath === '..' || relativePath.startsWith('../') || relativePath.startsWith('..\\');
}

function validateSymlinkTarget(targetDir: string, linkPath: string, target: string): void {
  if (isAbsolute(target)) {
    throw new Error(`Refusing to create symlink with absolute target: ${target}`);
  }
  const linkDir = dirname(resolve(targetDir, linkPath));
  const resolvedTarget = resolve(linkDir, target);
  if (isOutsideDirectory(targetDir, resolvedTarget)) {
    throw new Error(`Refusing to create symlink that escapes skill directory: ${target}`);
  }
}

/** Answers where the replaced tree was kept because it held `.git`, or null. */
export async function pullSkillDirectory(
  server: ConfiguredServer,
  skill: string,
  targetDir: string,
  runtime: TransportRuntime
): Promise<string | null> {
  if (!SAFE_SKILL_NAME.test(skill)) throw new Error(`Invalid skill name: ${skill}`);
  try {
    await mkdir(dirname(targetDir), { recursive: true });
    await runtime.exec(
      'rsync',
      // Issue 407: pull must reproduce the remote tree, deletions included; without --delete the
      // files removed remotely stayed behind and the next reconcile reported local-changed/conflict.
      buildRsyncArgs(server, `${buildSshTarget(server)}:${quoteRemotePath(`${remoteSkillsDir(server)}/${skill}/`)}`, `${targetDir}/`, { delete: true }),
      {}
    );
    return null;
  } catch (error) {
    if (!shouldFallbackFromRsync(error)) {
      throw error;
    }

    const exported = await runtime.exec('ssh', buildSshArgs(server, [remoteNode(server), quoteRemotePath(remoteReceiver(server)), 'export-skill', quoteRemotePath(skill)]), {});
    const data = JSON.parse(exported.stdout || '{}') as SkillData | Record<string, string>;

    // Distinguish a clean export from an old receiver returning an unverified payload, before replacing any skill.
    const files = 'files' in data ? data.files : data;
    const symlinks = 'symlinks' in data ? data.symlinks : {};
    if ([...Object.keys(files), ...Object.keys(symlinks)].some((path) => path.split('/').some(isGitMetadata))) {
      throw new Error(`E_REMOTE_TRANSPORT: ${skill} has Git metadata, not a clean remote skill`);
    }
    // Built beside the target and renamed in, so a payload that is refused half way leaves the old tree live.
    const staged = join(dirname(targetDir), `.pull.staging-${randomUUID()}`);
    try {
      await mkdir(staged, { recursive: true });
      for (const [relativePath, base64] of Object.entries(files)) {
        const destination = resolveSkillDestination(staged, relativePath);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, Buffer.from(base64, 'base64'));
      }

      for (const [relativePath, target] of Object.entries(symlinks)) {
        const destination = resolveSkillDestination(staged, relativePath);
        validateSymlinkTarget(staged, relativePath, target);
        await mkdir(dirname(destination), { recursive: true });
        await symlink(target, destination);
      }
      const kept = await discardSkillTree(targetDir, skill);
      await rename(staged, targetDir);
      return kept;
    } finally {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export interface PullTransfer {
  skill: string;
  targetDir: string;
}

export interface PullTransferResult {
  pulled: string[];
  /** Replaced copies that held `.git`, and where they are now (spec 2026-12-23 rule 3). */
  kept: Array<{ skill: string; path: string }>;
  failed: Array<{ skill: string; error: unknown }>;
}

/**
 * Orca #644 R10-E (spec docs/superpowers/specs/2026-12-10-pull-batching-design.md): every skill whose target is a real
 * directory named after it under one skills root travels in ONE rsync into a local staging root and is promoted by a
 * local rename, instead of an rsync per skill. A batch rsync failure, or a promote that cannot rename, falls back to
 * `pullSkillDirectory` per skill, so a failure stays the failing skill's (#623) and no staging tree is left (#426).
 */
export async function pullSkillDirectories(
  server: ConfiguredServer,
  transfers: readonly PullTransfer[],
  runtime: TransportRuntime
): Promise<PullTransferResult> {
  const outcome = new Map<string, { ok: true } | { ok: false; error: unknown }>();
  const kept: PullTransferResult['kept'] = [];
  const keep = (skill: string, path: string | null): void => { if (path !== null) kept.push({ skill, path }); };
  const one = async ({ skill, targetDir }: PullTransfer): Promise<void> => {
    try {
      keep(skill, await pullSkillDirectory(server, skill, targetDir, runtime));
      outcome.set(skill, { ok: true });
    } catch (error) {
      outcome.set(skill, { ok: false, error });
    }
  };
  const batch: PullTransfer[] = [];
  const single: PullTransfer[] = [];
  for (const transfer of transfers) {
    const dir = transfer.targetDir.replace(/\/+$/, '');
    const parent = dirname(dir);
    // Only a real directory named after its skill, with every batched skill under the same parent, can be staged and
    // renamed in one place; anything else goes the per-skill way.
    if (SAFE_SKILL_NAME.test(transfer.skill) && basename(dir) === transfer.skill && (batch.length === 0 || dirname(batch[0].targetDir.replace(/\/+$/, '')) === parent)) batch.push(transfer);
    else single.push(transfer);
  }
  // One skill alone is cheaper in place, but in place rsync cannot set aside a tree that holds `.git`.
  if (batch.length === 1 && !await holdsGitMetadata(batch[0].targetDir)) single.unshift(...batch.splice(0));
  if (batch.length > 0) {
    const root = join(dirname(batch[0].targetDir.replace(/\/+$/, '')), `.pull.staging-${randomUUID()}`);
    try {
      await mkdir(root, { recursive: true });
      // No trailing slash on the sources: rsync creates `<root>/<skill>` for each, which the promote then renames.
      const sources = batch.map(({ skill }) => `${buildSshTarget(server)}:${quoteRemotePath(`${remoteSkillsDir(server)}/${skill}`)}`);
      await runtime.exec('rsync', buildRsyncArgs(server, sources, `${root}/`, { delete: true }), {});
      // Promote locally: replace the target with the staged tree, the way the receiver promotes a pushed batch. A
      // failure here is per skill: the staged copy is removed if it is still there, and the per-skill path runs.
      for (const { skill, targetDir } of batch) {
        const staged = join(root, skill);
        try {
          keep(skill, await discardSkillTree(targetDir, skill));
          await mkdir(dirname(targetDir), { recursive: true });
          await rename(staged, targetDir);
          outcome.set(skill, { ok: true });
        } catch {
          await rm(staged, { recursive: true, force: true }).catch(() => undefined);
          if (!outcome.has(skill)) single.push({ skill, targetDir });
        }
      }
    } catch {
      // A batch rsync failure (or a missing rsync): the per-skill path isolates the failing skill or falls back itself.
      single.push(...batch.filter(({ skill }) => !outcome.has(skill)));
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  for (const transfer of single) await one(transfer);
  const pulled: string[] = [];
  const failed: PullTransferResult['failed'] = [];
  for (const { skill } of transfers) {
    const result = outcome.get(skill);
    if (result?.ok === true) pulled.push(skill);
    else if (result !== undefined) failed.push({ skill, error: result.error });
  }
  return { pulled, kept, failed };
}

interface SkillData {
  files: Record<string, string>;
  symlinks: Record<string, string>;
}

async function collectSkillData(skillDir: string, currentDir = skillDir): Promise<SkillData> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files: Record<string, string> = {};
  const symlinks: Record<string, string> = {};

  for (const entry of entries) {
    if (isGitMetadata(entry.name)) continue;
    if (!isRepresentableGitEntry(entry.name, currentDir === skillDir)) throw new Error('JSON skill payload contains an unsupported filename');
    const fullPath = join(currentDir, entry.name);
    const relativePath = relative(skillDir, fullPath).replaceAll('\\', '/');

    if (entry.isSymbolicLink()) {
      const target = await readlink(fullPath);
      symlinks[relativePath] = target;
      continue;
    }

    if (entry.isDirectory()) {
      const nested = await collectSkillData(skillDir, fullPath);
      Object.assign(files, nested.files);
      Object.assign(symlinks, nested.symlinks);
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    files[relativePath] = (await readFile(fullPath)).toString('base64');
  }

  return { files, symlinks };
}
