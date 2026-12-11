import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { remoteFilePublishTarget } from '../helpers/fake-ssh.js';
import { useTempDirs } from '../helpers/temp-dir.js';
import { clearCalls, createLocalRemote, readCalls, remoteWrites, runCli, type LocalRemote } from '../helpers/local-remote.js';

/**
 * A push writes receiver_config.json with each skill's `links` (#554). A command that redeployed the receiver with the
 * old default payload replaced it with `{ remote_agents }` -- no links -- so the remote config was wrong until the next
 * push. Read-only commands (remote check, status --remote, --dry-run --remote) wrote to the remote at all. Every write
 * a command sends is counted here from the fake ssh's call log, and the config file is compared byte for byte.
 */
describe('which commands write to the remote receiver', { timeout: 60_000 }, () => {
  const tempDirs = useTempDirs();

  /** Receiver installs and config writes, on top of the content writes `remoteWrites` already names. */
  const writesOf = (calls: string[]) => [
    ...remoteWrites(calls),
    ...calls.filter((call) => /mkdir -p|cat > | sh -s /.test(call) || remoteFilePublishTarget(call) !== undefined)
  ];

  async function pushedRemote(): Promise<{ remote: LocalRemote; configPath: string; pushedConfig: string }> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    // The fake remote's PATH has no md5sum on macOS, so every receiver would look stale; this one answers like GNU's.
    await writeFile(join(remote.bin, 'md5sum'), `#!/bin/sh
exec node -e 'const f=process.argv[1];process.stdout.write(require("crypto").createHash("md5").update(require("fs").readFileSync(f)).digest("hex")+"  "+f+"\\n")' "$1"
`, 'utf8');
    await chmod(join(remote.bin, 'md5sum'), 0o755);
    const agentDir = join(remote.root, 'remote', 'agents', 'claude');
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(remote.syncDir, 'config.json'), JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: {},
      links: { free: ['claude'] },
      servers: {
        alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: agentDir }, skills: { include: ['free'] } }
      },
      sources: {}
    }), 'utf8');
    await mkdir(join(remote.syncDir, 'skills', 'free'), { recursive: true });
    await writeFile(join(remote.syncDir, 'skills', 'free', 'SKILL.md'), '# free\n', 'utf8');

    const push = runCli(remote, ['--json', 'push', 'alpha', '-y']);
    expect(push.status, push.stdout + push.stderr).toBe(0);
    const configPath = join(remote.remoteRoot, 'receiver_config.json');
    const pushedConfig = await readFile(configPath, 'utf8');
    // The push is the one writer of the config, and it writes the links (#554 shape).
    expect(JSON.parse(pushedConfig)).toMatchObject({ remote_agents: { claude: agentDir }, links: { free: expect.any(Array) } });
    return { remote, configPath, pushedConfig };
  }

  const readOnly: Array<[string, string[]]> = [
    ['remote check', ['remote', 'check', 'alpha']],
    ['status --remote', ['status', '--remote']],
    ['push --dry-run --remote', ['push', 'alpha', '--dry-run', '--remote']],
    ['pull --dry-run --remote', ['pull', 'alpha', '--dry-run', '--remote']],
    ['sync --dry-run --remote', ['sync', 'alpha', '--dry-run', '--remote']]
  ];

  it('read-only commands send no write to the remote, with a current receiver', async () => {
    const { remote, configPath, pushedConfig } = await pushedRemote();
    const seen: Record<string, { status: number | null; writes: string[]; read: boolean }> = {};
    for (const [label, args] of readOnly) {
      await clearCalls(remote);
      const run = runCli(remote, ['--json', ...args]);
      const calls = await readCalls(remote);
      seen[label] = { status: run.status, writes: writesOf(calls), read: calls.length > 0 };
    }
    // mutation: make checkServer (remote check) call deployReceiver -> its writes list the mkdir/config write, red
    expect(seen).toEqual(Object.fromEntries(readOnly.map(([label]) => [label, { status: 0, writes: [], read: true }])));
    expect(await readFile(configPath, 'utf8')).toBe(pushedConfig);
  });

  it('read-only commands do not install a stale receiver; they name `remote upgrade` instead', async () => {
    const { remote, configPath, pushedConfig } = await pushedRemote();
    const receiverPath = join(remote.remoteRoot, 'sync_receiver.mjs');
    await writeFile(receiverPath, '// an older receiver\n', 'utf8');
    const seen: Record<string, { writes: string[]; namesUpgrade: boolean }> = {};
    for (const [label, args] of readOnly) {
      await clearCalls(remote);
      const run = runCli(remote, ['--json', ...args]);
      seen[label] = { writes: writesOf(await readCalls(remote)), namesUpgrade: run.stdout.includes('syncskill remote upgrade alpha') };
    }
    // mutation: drop the `syncskill remote upgrade` hint from previewRemoteState's fallback -> namesUpgrade false, red
    expect(seen).toEqual(Object.fromEntries(readOnly.map(([label]) => [label, { writes: [], namesUpgrade: true }])));
    expect(await readFile(receiverPath, 'utf8')).toBe('// an older receiver\n');
    expect(await readFile(configPath, 'utf8')).toBe(pushedConfig);
  });

  it('pull and refresh --remote keep the links a push wrote, even when they reinstall the receiver', async () => {
    const { remote, configPath, pushedConfig } = await pushedRemote();
    const receiverPath = join(remote.remoteRoot, 'sync_receiver.mjs');
    const current = await readFile(receiverPath, 'utf8');
    await writeFile(receiverPath, '// an older receiver\n', 'utf8');

    const pull = runCli(remote, ['--json', 'pull', 'alpha', '-y']);
    const afterPull = await readFile(configPath, 'utf8');
    const reinstalled = await readFile(receiverPath, 'utf8');
    await writeFile(receiverPath, '// an older receiver\n', 'utf8');
    const refresh = runCli(remote, ['--json', 'refresh', 'alpha', '--remote']);

    // mutation: restore deployReceiver's `{ remote_agents }` default (fetchRemoteState / refresh pass nothing) -> the
    // config loses `links` after the pull, red
    expect({
      pull: pull.status,
      refresh: refresh.status,
      reinstalled: reinstalled === current,
      afterPull,
      afterRefresh: await readFile(configPath, 'utf8')
    }).toEqual({ pull: 0, refresh: 0, reinstalled: true, afterPull: pushedConfig, afterRefresh: pushedConfig });
  });
});
