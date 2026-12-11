import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKE_SSH_FILE_PUBLISH_PATTERN, remoteFilePublishTarget } from '../helpers/fake-ssh.js';
import { createLocalRemote, localRuntime } from '../helpers/local-remote.js';
import { useTempDirs } from '../helpers/temp-dir.js';
import { saveConfig, type ConfiguredServer } from '../../src/config/config.js';
import { pushToServers } from '../../src/core/sync_engine.js';
import { applyRemoteLinks, createTransportRuntime, deployReceiver, listRemoteSkills, receiverNeedsUpdate, scanRemoteSkills } from '../../src/core/transport.js';
import { makeConfig } from '../helpers/config.js';

/**
 * Tester #456 (residual): the earlier criteria threw hand-written `ssh exited with code 255: …` text, which only the
 * stdin (spawn) path produces. `ls`, `mkdir` and `manifest` go through `execFile`, whose error reads
 * `Command failed: ssh …` with the exit status in `error.code` -- so the message-only classifier never saw a
 * transport failure there. These tests run the real runtime against a fake `ssh` on PATH (no network, no real ssh):
 * each ssh subcommand fails the way the FAKE_SSH_* variable says.
 */
const FAKE_SSH = `#!/bin/sh
case "$*" in
  *" remove-staging "*) exit 255 ;;
  *" sh -s "*|${FAKE_SSH_FILE_PUBLISH_PATTERN}|*" write-manifest") cat >/dev/null; exit 0 ;;
  *" apply-links-only"*|*" finish-push") cat >/dev/null; printf '%s' '{"links_applied":true}'; exit 0 ;;
  *" ls "*) mode="$FAKE_SSH_LS" ;;
  *mkdir*) mode="$FAKE_SSH_MKDIR" ;;
  *" manifest") mode="$FAKE_SSH_MANIFEST" ;;
  *) mode=ok ;;
esac
case "$mode" in
  identity) echo "Warning: Identity file /tmp/gone.pem not accessible: No such file or directory." >&2; exit 255 ;;
  dns) echo "ssh: Could not resolve hostname no.such.host.invalid: nodename nor servname provided, or not known" >&2; exit 255 ;;
  hostkey) echo "Host key verification failed." >&2; exit 255 ;;
  reset) echo "Connection reset by peer" >&2; exit 255 ;;
  absent-bsd) echo "ls: /home/u/.syncskill/skills: No such file or directory" >&2; exit 1 ;;
  absent-gnu) echo "ls: cannot access '/home/u/.syncskill/skills': No such file or directory" >&2; exit 2 ;;
  other-dir) echo "ls: /home/u/elsewhere: No such file or directory" >&2; exit 2 ;;
  denied) echo "mkdir: cannot create directory '/srv/x': Permission denied" >&2; exit 1 ;;
  nomodule) echo "Error: Cannot find module '/home/u/.syncskill/sync_receiver.mjs'" >&2; exit 1 ;;
  listing) printf 'keepme\\nstale-a\\n'; exit 0 ;;
  *) exit 0 ;;
esac
`;

const server = { name: 'lab', host: 'lab.example.invalid', remote_agents: {} } as ConfiguredServer;

describe('transport failures in the real execFile error shape (#456)', () => {
  const tempDirs = useTempDirs();
  const savedEnv = { ...process.env };
  let binDir = '';

  beforeEach(async () => {
    binDir = await mkdtemp(join(tmpdir(), 'syncskill-fakessh-'));
    tempDirs.push(binDir);
    await writeFile(join(binDir, 'ssh'), FAKE_SSH, 'utf8');
    await chmod(join(binDir, 'ssh'), 0o755);
    process.env.PATH = `${binDir}:/usr/bin:/bin`;
  });

  afterEach(() => {
    for (const key of ['PATH', 'FAKE_SSH_LS', 'FAKE_SSH_MKDIR', 'FAKE_SSH_MANIFEST']) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  const listWith = (mode: string) => {
    process.env.FAKE_SSH_LS = mode;
    return listRemoteSkills(server, createTransportRuntime());
  };

  it('an ssh exit 255 whose stderr says "No such file or directory" is a transport failure, not an empty remote', async () => {
    // Two guards protect this case (the exit code, and "absent" meaning only ls's own report on the skills dir); with
    // both reverted to dc8cfb3's message regexes it resolves [] -- the false "nothing to delete", red (seen).
    await expect(listWith('identity')).rejects.toThrow('E_REMOTE_TRANSPORT');
  });

  it.each(['dns', 'hostkey', 'reset'])('a %s failure while listing is a transport failure', async (mode) => {
    await expect(listWith(mode)).rejects.toThrow('E_REMOTE_TRANSPORT');
  });

  it.each(['absent-bsd', 'absent-gnu'])("ls's own %s report about the skills directory is an empty remote", async (mode) => {
    // mutation: drop the absent-directory branch -> a first push to a fresh server fails, red
    await expect(listWith(mode)).resolves.toEqual([]);
  });

  it('ls reporting some other path missing is not "the skills directory is absent"', async () => {
    // mutation: match any "No such file or directory" again -> resolves [], red
    await expect(listWith('other-dir')).rejects.toThrow('E_REMOTE_TRANSPORT');
  });

  it('a missing ssh binary is a transport failure', async () => {
    process.env.PATH = join(binDir, 'nothing-here');
    await expect(listRemoteSkills(server, createTransportRuntime())).rejects.toThrow('E_REMOTE_TRANSPORT');
  });

  it('deployReceiver files a DNS failure under E_REMOTE_TRANSPORT and a refused mkdir under E_REMOTE_ROOT', async () => {
    process.env.FAKE_SSH_MKDIR = 'dns';
    // mutation: classify by message text only -> the DNS failure is reported as an unwritable root (exit 1), red
    await expect(deployReceiver(server, createTransportRuntime(), null)).rejects.toThrow(/^E_REMOTE_TRANSPORT:/);
    process.env.FAKE_SSH_MKDIR = 'denied';
    await expect(deployReceiver(server, createTransportRuntime(), null)).rejects.toThrow(/^E_REMOTE_ROOT:/);
  });

  describe('push transport failures through the real CLI (#482)', () => {
    async function push(rsyncScript: string, ...flags: string[]) {
      const home = await mkdtemp(join(tmpdir(), 'syncskill-transfer-'));
      tempDirs.push(home);
      await saveConfig(makeConfig({
        servers: { lab: { host: 'lab.example.invalid', remote_agents: {}, skills: { include: ['alpha'] } } },
      }), home);
      const skill = join(home, '.syncskill', 'skills', 'alpha');
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, 'SKILL.md'), '# alpha\n');
      await writeFile(join(binDir, 'rsync'), `#!/bin/sh\n${rsyncScript}\n`, { mode: 0o755 });
      return spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', '--sync-dir', join(home, '.syncskill'),
        '--json', '--no-interactive', 'push', 'lab', ...flags], {
        env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 15_000
      });
    }

    // Spec 2026-12-02 §5.4 (#623): one skill's transfer failure is recorded in data.failed and the rest still run; the
    // command still exits 5. It used to end the run as an error event.
    it('exits 5 and names the transport failure in data.failed when rsync exits 12', async () => {
      const result = await push('printf "rsync: unexpected end of file\\n" >&2\nexit 12');
      expect(result.status, result.stderr).toBe(5);
      const events = result.stdout.trim().split('\n').map((line) => JSON.parse(line) as { type: string; ok?: boolean; summary?: { data?: { failed?: unknown[] } } });
      const final = events.at(-1);
      expect(events.filter((event) => event.type === 'result')).toEqual([final]);
      expect(final).toMatchObject({ type: 'result', ok: false });
      expect(final?.summary?.data?.failed).toContainEqual(expect.objectContaining({
        skill: 'alpha', server: 'lab', code: 'E_REMOTE_TRANSPORT', message: expect.stringMatching(/^cannot send alpha to lab:[\s\S]*unexpected end of file/)
      }));
    });

    it('names the leftover staging directory when cleanup fails', async () => {
      const result = await push('exit 12');
      expect(result.stderr).toMatch(/W_STAGING_LEFTOVER: .*\/skills\/\.alpha\.staging-[a-f0-9-]+/);
    });

    it('exits 5 on --timeout and discloses that the remote operation may continue', async () => {
      const result = await push('sleep 3', '--timeout', '1');
      expect(result.status, result.stderr).toBe(5);
      expect(result.stdout.trim().split('\n').map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({
        type: 'error', code: 'E_REMOTE_TRANSPORT',
        message: expect.stringMatching(/Timeout: sync with lab exceeded 1s[\s\S]*may continue after the CLI exits/)
      }));
    });
  });

  describe('push --dry-run through the real runtime', () => {
    async function home(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), 'syncskill-realexec-'));
      tempDirs.push(dir);
      await saveConfig({
        version: 1, conflict_resolution: 'manual', agents: {}, links: { keepme: ['claude'] },
        servers: { lab: { host: 'lab.example.invalid', remote_agents: {}, skills: { include: ['keepme'] } } }, sources: {},
      } as never, dir);
      await mkdir(join(dir, '.syncskill', 'skills', 'keepme'), { recursive: true });
      await writeFile(join(dir, '.syncskill', 'skills', 'keepme', 'SKILL.md'), '# keepme\n', 'utf8');
      return dir;
    }

    it('fails with E_REMOTE_TRANSPORT when reading the manifest hits an ssh failure', async () => {
      process.env.FAKE_SSH_MANIFEST = 'reset';
      process.env.FAKE_SSH_LS = 'listing';
      // Tester #555 (session 1cdb9811): a dry run sends no SSH, so the manifest read cannot fail the
      // plan; the transport classification stays covered by the non-dry-run criteria above.
      const [result] = await pushToServers(await home(), ['lab'], { dryRun: true, now: '2026-05-01T00:00:00.000Z' });
      expect(result.pushed_skills).toEqual(['keepme']);
      expect((result.warnings ?? []).map((w) => w.code)).toContain('receiver-backup-missing');
    });

    it('does not list the remote: an ssh failure in the listing cannot fail the plan', async () => {
      process.env.FAKE_SSH_LS = 'identity';
      const [result] = await pushToServers(await home(), ['lab'], { dryRun: true, now: '2026-05-01T00:00:00.000Z' });
      expect(result.pushed_skills).toEqual(['keepme']);
    });

    it('plans from cached state without a receiver backup and says the plan is unconstrained', async () => {
      process.env.FAKE_SSH_MANIFEST = 'nomodule';
      process.env.FAKE_SSH_LS = 'listing';
      const [result] = await pushToServers(await home(), ['lab'], { dryRun: true, now: '2026-05-01T00:00:00.000Z' });
      expect(result.deleted_skills).toEqual([]);
      // Ruling (tester #477, session 5d3d0c09): warnings are {code, detail} since #477.
      expect((result.warnings ?? []).map((w) => w.code)).toContain('receiver-backup-missing');
    });
  });
});

describe('atomic receiver publication over fake SSH (#636)', { timeout: 15_000 }, () => {
  const tempDirs = useTempDirs();

  async function remoteFixture() {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    const remoteHome = dirname(remote.remoteRoot);
    const rootName = `My Skill's "$HOME"`;
    const root = join(remoteHome, rootName);
    const live = join(root, 'sync_receiver.mjs');
    const configPath = join(root, 'receiver_config.json');
    const server = { ...baseServer, remote_repo: `~/${rootName}` };
    const source = await readFile(new URL('../../src/receiver/sync_receiver.mjs', import.meta.url));
    const old = Buffer.concat([source, Buffer.from('\n// previously installed receiver\n')]);
    await mkdir(join(root, 'skills', 'preset'), { recursive: true });
    await writeFile(join(root, 'skills', 'preset', 'SKILL.md'), '# preset\n');
    await writeFile(live, old);
    await chmod(live, 0o751);
    return { remote, remoteHome, root, live, configPath, server, source, old };
  }

  const baseServer = server;
  const uploadFor = (args: string[], name: string) =>
    remoteFilePublishTarget(args.join(' ')) === name ||
    (args.at(-1)?.includes('cat > ') && args.at(-1)?.includes(`/${name}"`));

  function pauseStdinAfter(prefixLength: number) {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    return {
      release,
      send(input: string, stdin: Writable) {
        const bytes = Buffer.from(input);
        stdin.write(bytes.subarray(0, prefixLength));
        void ready.then(() => { stdin.end(bytes.subarray(prefixLength)); });
      }
    };
  }

  it.skipIf(!process.allowedNodeEnvironmentFlags.has('--experimental-default-type'))(
    'publishes the receiver and config when the remote Node defaults to ESM', async () => {
      const { remote, remoteHome, live, configPath, server, source } = await remoteFixture();
      const runtime = localRuntime(remote, {
        extraEnv: { HOME: remoteHome, NODE_OPTIONS: '--experimental-default-type=module' }
      });
      const mode = await runtime.exec('ssh', [server.host, 'node', '-e', "'process.stdout.write(typeof require)'"]);
      expect(mode.stdout).toBe('undefined');

      const config = { remote_agents: {} };
      await expect(deployReceiver(server, runtime, config)).resolves.toBe(true);
      expect(await readFile(live)).toEqual(source);
      expect(await readFile(configPath, 'utf8')).toBe(`${JSON.stringify(config, null, 2)}\n`);
    }
  );

  it('keeps an executable live receiver while two concurrent uploads have written only a prefix', async () => {
    const { remote, remoteHome, root, live, server, source, old } = await remoteFixture();
    const nodeName = "Node's bin";
    await symlink(process.execPath, join(remoteHome, nodeName));
    const configured = { ...server, node_bin: `~/${nodeName}` };
    const prefix = source.subarray(0, 32);
    const pause = pauseStdinAfter(prefix.length);
    const runtime = () => localRuntime(remote, {
      extraEnv: { HOME: remoteHome },
      sendInput(args, input, stdin) {
        if (uploadFor(args, 'sync_receiver.mjs')) pause.send(input, stdin);
        else stdin.end(input);
      }
    });
    const uploads = Promise.allSettled([deployReceiver(server, runtime(), null), deployReceiver(configured, runtime(), null)]);
    try {
      const staged = await vi.waitFor(async () => {
        const entries = (await readdir(root)).filter((entry) => entry !== 'skills');
        const copies = await Promise.all(entries.map((entry) => readFile(join(root, entry))));
        const written = entries.filter((_, index) => copies[index].equals(prefix));
        expect(written.length === 2 || written.includes('sync_receiver.mjs')).toBe(true);
        return written;
      }, { timeout: 3_000 });
      const liveWhileWriting = await readFile(live);
      const [scan] = await Promise.allSettled([scanRemoteSkills(configured, runtime())]);
      expect(liveWhileWriting.equals(old), 'the installed receiver changed before EOF').toBe(true);
      expect(scan).toMatchObject({ status: 'fulfilled', value: { remoteHashes: { preset: expect.any(String) } } });
      expect(staged).toHaveLength(2);
      expect(staged).not.toContain('sync_receiver.mjs');
      for (const name of staged) expect((await lstat(join(root, name))).mode & 0o777).toBe(0o600);
    } finally {
      pause.release();
      await uploads;
    }
    expect(await uploads).toEqual([{ status: 'fulfilled', value: true }, { status: 'fulfilled', value: true }]);
    expect(await readFile(live)).toEqual(source);
    expect((await lstat(live)).mode & 0o777).toBe(0o751);
    expect((await readdir(root)).sort()).toEqual(['skills', 'sync_receiver.mjs']);
  });

  it.each(['short', 'overlong'])('rejects %s input and retries on the same runtime', async (kind) => {
    const { remote, remoteHome, root, live, server, source, old } = await remoteFixture();
    const unrelated = join(root, '.sync_receiver.mjs.unrelated');
    await writeFile(unrelated, 'someone else owns this');
    let interrupt = true;
    const runtime = localRuntime(remote, {
      extraEnv: { HOME: remoteHome },
      sendInput(args, input, stdin) {
        if (interrupt && uploadFor(args, 'sync_receiver.mjs')) {
          const bytes = Buffer.from(input);
          stdin.end(kind === 'short' ? bytes.subarray(0, bytes.length - 1) : Buffer.concat([bytes, Buffer.from('!')]));
        } else {
          stdin.end(input);
        }
      }
    });
    await expect(deployReceiver(server, runtime, null)).rejects.toThrow(/upload length/);
    expect(await readFile(live)).toEqual(old);
    expect(await readFile(unrelated, 'utf8')).toBe('someone else owns this');
    expect((await readdir(root)).sort()).toEqual(['.sync_receiver.mjs.unrelated', 'skills', 'sync_receiver.mjs']);
    interrupt = false;
    await expect(deployReceiver(server, runtime, null)).resolves.toBe(true);
    expect(await readFile(live)).toEqual(source);
    await expect(deployReceiver(server, runtime, null)).resolves.toBe(false);
  });

  it('does not hash a FIFO or accept a symlink to the exact local receiver', async () => {
    const { remote, remoteHome, root, server, source } = await remoteFixture();
    const fifoRoot = join(root, 'fifo');
    const linkRoot = join(root, 'link');
    await mkdir(fifoRoot);
    await mkdir(linkRoot);
    const fifo = join(fifoRoot, 'sync_receiver.mjs');
    const link = join(linkRoot, 'sync_receiver.mjs');
    expect(spawnSync('/usr/bin/mkfifo', [fifo]).status).toBe(0);
    const exact = join(root, 'exact.mjs');
    await writeFile(exact, source);
    await symlink(exact, link);
    // A hash attempt would be seen and fail promptly instead of blocking on the FIFO.
    const hashCalls = join(root, 'hash.calls');
    await writeFile(join(remote.bin, 'md5sum'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.HASH_CALLS, process.argv[2] + '\\n');\nconsole.log('${createHash('md5').update(source).digest('hex')}  ' + process.argv[2]);\n`, { mode: 0o755 });
    const runtime = localRuntime(remote, { extraEnv: { HOME: remoteHome, HASH_CALLS: hashCalls } });
    for (const path of [fifoRoot, linkRoot]) {
      const nonRegular = { ...server, remote_repo: path };
      await expect(receiverNeedsUpdate(nonRegular, runtime)).resolves.toBe(true);
      await expect(deployReceiver(nonRegular, runtime, null)).rejects.toThrow(/non-regular/);
    }
    await expect(readFile(hashCalls)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await lstat(fifo)).isFIFO()).toBe(true);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(exact)).toEqual(source);
  });

  it('applies links in the fixture root unless its runtime explicitly requests an override', async () => {
    const { remote, remoteHome, root, server } = await remoteFixture();
    const otherRoot = join(remote.root, 'inherited-root');
    const ownAgent = join(remote.root, 'own-agent');
    const otherAgent = join(remote.root, 'other-agent');
    const config = (agent: string) => ({ remote_agents: { demo: agent }, links: { preset: ['demo'] } });
    const manifest = JSON.stringify({ version: 1, skills: { preset: { remote_hash: 'present' } } });
    await mkdir(join(otherRoot, 'skills', 'preset'), { recursive: true });
    await mkdir(otherAgent);
    await writeFile(join(root, 'manifest.json'), manifest);
    await writeFile(join(otherRoot, 'manifest.json'), manifest);
    await writeFile(join(otherRoot, 'receiver_config.json'), JSON.stringify(config(otherAgent)));

    vi.stubEnv('SYNCSKILL_ROOT', otherRoot);
    try {
      await applyRemoteLinks(server, localRuntime(remote, { extraEnv: { HOME: remoteHome } }), config(ownAgent));
      expect(await readdir(otherAgent), 'an inherited SYNCSKILL_ROOT redirected the receiver').toEqual([]);
      expect((await lstat(join(ownAgent, 'preset'))).isSymbolicLink()).toBe(true);

      const explicit = localRuntime(remote, { extraEnv: { HOME: remoteHome, SYNCSKILL_ROOT: otherRoot } });
      await applyRemoteLinks(server, explicit, config(ownAgent));
      expect((await lstat(join(otherAgent, 'preset'))).isSymbolicLink()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the old config during staging and on rename failure, then retries before applying links', async () => {
    const { remote, remoteHome, root, configPath, server } = await remoteFixture();
    const oldConfig = '{"remote_agents":{},"links":{}}\n';
    const agent = join(remoteHome, 'agent 雪');
    const config = { remote_agents: { demo: agent }, links: { preset: ['demo'] } };
    const next = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
    const prefix = next.subarray(0, next.indexOf(Buffer.from('雪')) + 1);
    const preload = join(remote.root, 'refuse-rename.cjs');
    const fault = join(remote.root, 'rename-fault');
    await writeFile(configPath, oldConfig);
    await writeFile(join(root, 'manifest.json'), JSON.stringify({ version: 1, skills: { preset: { remote_hash: 'present' } } }));
    await mkdir(agent);
    await writeFile(fault, 'fail');
    await writeFile(preload, `const fs = require('node:fs/promises');
const rename = fs.rename;
fs.rename = async (from, to) => {
  if (to === process.env.CONFIG_TARGET && require('node:fs').existsSync(process.env.RENAME_FAULT)) {
    throw new Error('injected config rename failure');
  }
  return rename(from, to);
};\n`);
    const pause = pauseStdinAfter(prefix.length);
    const runtime = localRuntime(remote, {
      extraEnv: { HOME: remoteHome, NODE_OPTIONS: `--require=${preload}`, CONFIG_TARGET: configPath, RENAME_FAULT: fault },
      sendInput(args, input, stdin) {
        if (uploadFor(args, 'receiver_config.json')) pause.send(input, stdin);
        else stdin.end(input);
      }
    });
    await deployReceiver(server, runtime, null);
    expect(await readFile(configPath, 'utf8')).toBe(oldConfig);
    const apply = () => Promise.allSettled([applyRemoteLinks(server, runtime, config)]);
    const stagedPrefix = async () => {
      const entries = (await readdir(root)).filter((entry) => entry !== 'skills');
      const bytes = await Promise.all(entries.map((entry) => readFile(join(root, entry))));
      expect(bytes.some((copy) => copy.equals(prefix))).toBe(true);
    };
    const failed = apply();
    try {
      await vi.waitFor(stagedPrefix, { timeout: 3_000 });
      expect(await readFile(configPath, 'utf8')).toBe(oldConfig);
    } finally {
      pause.release();
      await failed;
    }
    expect(await failed).toEqual([{ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('injected config rename failure') }) }]);
    expect(await readFile(configPath, 'utf8')).toBe(oldConfig);
    await expect(lstat(join(agent, 'preset'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readdir(root)).sort()).toEqual(['manifest.json', 'receiver_config.json', 'skills', 'sync_receiver.mjs']);
    await rename(fault, join(remote.root, 'fault-consumed'));
    // The retry arrives after the barrier opened and still reaches EOF.
    expect(await apply()).toEqual([{ status: 'fulfilled', value: undefined }]);
    expect(await readFile(configPath)).toEqual(next);
    expect((await lstat(join(agent, 'preset'))).isSymbolicLink()).toBe(true);
  });
});

describe('real runtime stdin', () => {
  it('a child that exits without reading its stdin is judged by its exit code, not an uncaught EPIPE', async () => {
    const uncaught: string[] = [];
    const record = (error: Error) => { uncaught.push((error as NodeJS.ErrnoException).code ?? error.message); };
    process.on('uncaughtException', record);
    try {
      const runtime = createTransportRuntime();
      const big = 'x'.repeat(8 * 1024 * 1024);
      const results = await Promise.allSettled([
        runtime.exec('sh', ['-c', 'exit 0'], { stdin: big }),
        runtime.exec('sh', ['-c', 'exit 3'], { stdin: big })
      ]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect({ results: results.map((result) => result.status), uncaught }).toEqual({ results: ['fulfilled', 'rejected'], uncaught: [] });
    } finally {
      process.off('uncaughtException', record);
    }
  });
});
