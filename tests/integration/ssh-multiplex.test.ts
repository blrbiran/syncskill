import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTempDirs } from '../helpers/temp-dir.js';
import { getConfiguredServer, type SyncSkillConfig } from '../../src/config/config.js';
import { controlDir, controlPathFits, createTransportRuntime, listRemoteSkills, pushSkillDirectory } from '../../src/core/transport.js';

/**
 * Issue 538: OpenSSH >= 10.1 prints a post-quantum warning on every handshake, and one push opens a dozen ssh
 * connections (each `ssh` call, and rsync's own `-e` ssh). A server resolved from config now shares one master per
 * server: every ssh argv and rsync's `-e` carry ControlMaster=auto, a short ControlPath and ControlPersist. These run
 * the real runtime against a fake `ssh` and `rsync` on PATH that record their argv (no network, no real ssh).
 */
const RECORDER = `#!/bin/sh
{ printf '%s\\n' "$(basename "$0")"; for arg in "$@"; do printf '%s\\n' "$arg"; done; printf '%s\\n' '--end--'; } >> "$FAKE_ARGV_LOG"
case "$*" in
  *" ls "*) printf 'alpha\\n' ;;
esac
exit 0
`;

const MUX_KEYS = ['ControlMaster=', 'ControlPath=', 'ControlPersist='];

function config(sshDefaults?: Record<string, unknown>): SyncSkillConfig {
  return {
    version: 1, conflict_resolution: 'manual', agents: {}, links: {}, profiles: {}, private_agents: [], sources: {},
    servers: { lab: { host: 'lab.example.invalid', remote_agents: {} } },
    ...(sshDefaults === undefined ? {} : { ssh_defaults: sshDefaults })
  } as SyncSkillConfig;
}

describe('ssh connection multiplexing (#538)', () => {
  const tempDirs = useTempDirs();
  const saved = { ...process.env };
  let log = '';
  let localSkill = '';
  let shortRoot = '';

  beforeEach(async () => {
    const bin = await mkdtemp(join(tmpdir(), 'syncskill-mux-bin-'));
    // A socket directory under $TMPDIR is too long on macOS, so the test's own goes under /tmp.
    shortRoot = await mkdtemp('/tmp/ss-mux-');
    tempDirs.push(bin, shortRoot);
    for (const name of ['ssh', 'rsync']) {
      await writeFile(join(bin, name), RECORDER, 'utf8');
      await chmod(join(bin, name), 0o755);
    }
    log = join(bin, 'argv.log');
    localSkill = join(bin, 'alpha');
    await mkdir(localSkill);
    await writeFile(join(localSkill, 'SKILL.md'), '# alpha\n', 'utf8');
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    process.env.FAKE_ARGV_LOG = log;
    process.env.SYNCSKILL_SSH_CONTROL_DIR = join(shortRoot, 'm');
    delete process.env.SYNCSKILL_SSH_MULTIPLEX;
  });

  afterEach(() => {
    for (const key of ['PATH', 'FAKE_ARGV_LOG', 'SYNCSKILL_SSH_CONTROL_DIR', 'SYNCSKILL_SSH_MULTIPLEX']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  /** Runs one plain ssh call and one rsync transfer; returns each recorded argv. */
  async function transportArgv(cfg: SyncSkillConfig): Promise<{ ssh: string[]; rsyncRsh: string }> {
    const server = getConfiguredServer(cfg, 'lab');
    const runtime = createTransportRuntime();
    await listRemoteSkills(server, runtime);
    await pushSkillDirectory(server, localSkill, 'alpha', runtime);
    const calls = (await readFile(log, 'utf8')).split('--end--\n').filter((chunk) => chunk !== '').map((chunk) => chunk.trimEnd().split('\n'));
    const ssh = calls.find((call) => call[0] === 'ssh' && call.includes('ls'))!.slice(1);
    const rsync = calls.find((call) => call[0] === 'rsync')!.slice(1);
    return { ssh, rsyncRsh: rsync[rsync.indexOf('-e') + 1]! };
  }

  const muxOf = (argv: string[]) => argv.filter((word) => MUX_KEYS.some((key) => word.startsWith(key)));

  it('passes ControlMaster, a short ControlPath and ControlPersist to ssh and to rsync -e', async () => {
    const dir = join(shortRoot, 'm');
    const { ssh, rsyncRsh } = await transportArgv(config());
    const expected = ['ControlMaster=auto', `ControlPath=${dir}/%C`, 'ControlPersist=60s'];

    // mutation: drop multiplexOptions from sshOptions -> neither argv carries them, red
    expect(muxOf(ssh)).toEqual(expected);
    for (const option of expected) expect(ssh[ssh.indexOf(option) - 1]).toBe('-o');
    // the options come before the target host, where ssh reads options
    expect(ssh.indexOf(`ControlPath=${dir}/%C`)).toBeLessThan(ssh.indexOf('lab.example.invalid'));
    expect(rsyncRsh).toContain(`-o ControlMaster=auto -o ControlPath=${dir}/%C -o ControlPersist=60s`);

    // the socket directory is created private (0700) and is ours
    // mutation: mkdirSync without mode 0o700 -> umask leaves 0755, the dir is refused, no options, red above
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it('keeps the socket path inside the macOS 104-byte bound, and turns off when the directory is too long', async () => {
    // default directory, without creating it: /tmp/syncskill-<uid>
    delete process.env.SYNCSKILL_SSH_CONTROL_DIR;
    expect(controlDir()).toBe(`/tmp/syncskill-${process.getuid!()}`);
    expect(controlPathFits(controlDir())).toBe(true);

    // dir + "/" + 40-hex %C + ssh's 17-byte bind suffix must be <= 103 bytes: 45 is the longest directory that fits
    const fits = join(shortRoot, 'x'.repeat(45 - shortRoot.length - 1));
    const tooLong = `${fits}y`;
    expect(Buffer.byteLength(fits)).toBe(45);
    expect(controlPathFits(fits)).toBe(true);
    // mutation: controlPathFits always true -> the 46-byte directory is used, red
    expect(controlPathFits(tooLong)).toBe(false);

    process.env.SYNCSKILL_SSH_CONTROL_DIR = tooLong;
    const { ssh, rsyncRsh } = await transportArgv(config());
    expect(muxOf(ssh)).toEqual([]);
    expect(rsyncRsh).not.toContain('Control');
  });

  it.each([
    ['ssh_defaults.multiplex: false', { multiplex: false }, undefined],
    ['SYNCSKILL_SSH_MULTIPLEX=0', undefined, '0'],
    ['SYNCSKILL_SSH_MULTIPLEX=off', { multiplex: true }, 'off']
  ])('%s turns multiplexing off', async (_label, sshDefaults, env) => {
    if (env !== undefined) process.env.SYNCSKILL_SSH_MULTIPLEX = env;
    // mutation: ignore ssh_defaults.multiplex / the env opt-out in getConfiguredServer -> options still passed, red
    const { ssh, rsyncRsh } = await transportArgv(config(sshDefaults));
    expect(muxOf(ssh)).toEqual([]);
    expect(rsyncRsh).not.toContain('Control');
    expect(ssh).toContain('BatchMode=yes');
  });

  it('does not use, or chmod, a socket directory other users can open', async () => {
    const dir = join(shortRoot, 'open');
    await mkdir(dir);
    await chmod(dir, 0o755);
    process.env.SYNCSKILL_SSH_CONTROL_DIR = dir;

    // mutation: drop the `(mode & 0o077) === 0` check -> a world-readable socket directory is used, red
    const { ssh } = await transportArgv(config());
    expect(muxOf(ssh)).toEqual([]);
    expect((await stat(dir)).mode & 0o777).toBe(0o755);
  });
});
