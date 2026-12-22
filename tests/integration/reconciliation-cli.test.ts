import { access, mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDirs } from '../helpers/temp-dir.js';

const { mockCheckbox, mockConfirm, mockSelect } = vi.hoisted(() => ({
  mockCheckbox: vi.fn(),
  mockConfirm: vi.fn(),
  mockSelect: vi.fn(),
}));

vi.mock('@inquirer/prompts', async () => {
  const actual = await vi.importActual<typeof import('@inquirer/prompts')>('@inquirer/prompts');
  return {
    ...actual,
    checkbox: mockCheckbox,
    confirm: mockConfirm,
    select: mockSelect,
  };
});

import { createDefaultConfig, loadConfig, saveConfig } from '../../src/config/config.js';
import { getSyncPaths } from '../../src/config/config.js';
import { hashSkillDirectory, loadServerManifest, saveServerManifest } from '../../src/core/manifest.js';
import { loadReceiverBackupIfExists } from '../../src/core/server.js';
import * as serverModule from '../../src/core/server.js';
import * as refreshModule from '../../src/refresh.js';
import * as transportModule from '../../src/core/transport.js';
import { ExitCode } from '../../src/cli/exit-codes.js';
import { createProgram } from '../../src/index.js';
import { getPullBackupDir } from '../../src/utils/backup.js';
import { makeConfig } from '../helpers/config.js';
import { makeHome, skillState, writeLocalSkill } from '../helpers/sync-fixtures.js';

describe('reconciliation CLI', () => {
  const tempDirs = useTempDirs();

  beforeEach(() => {
    mockCheckbox.mockReset();
    mockConfirm.mockReset();
    mockSelect.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
  });

  it('status prints one row per skill and server', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(createDefaultConfig(), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        deploy: skillState(null, '333', null, 'pull', 'new')
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        docs: skillState(null, '111', '111', 'push', 'new'),
        welcome: skillState('222', '111', '111', 'push', 'local-changed')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'status'], { from: 'node' });

    expect(consoleLog.mock.calls).toEqual([
      ['docs\talpha\tskip\tmissing-local'],
      ['welcome\talpha\tskip\tmissing-local'],
      ['deploy\tbeta\tpull\tnew']
    ]);
  });

  it('status --json emits result event with hash triplet fields', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.com' }, beta: { host: 'beta.example.com' } } }), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        deploy: skillState(null, '333', null, 'pull', 'new')
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        docs: skillState(null, '111', '111', 'push', 'new'),
        welcome: skillState('222', '111', '111', 'push', 'local-changed')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'status'], { from: 'node' });

    expect(consoleLog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(consoleLog.mock.calls[0][0]))).toEqual({
      type: 'result',
      command: 'status',
      ok: true,
      data_schema_version: 1,
      summary: {
        data: {
          // Spec 2026-12-02 §5.3: status is read-only; its remote state is the cache, as of the oldest manifest.
          remote_state: { source: 'cache', as_of: '2026-05-01T00:00:00.000Z' },
          servers: [
            {
              server: 'alpha',
              skills: [
                {
                  name: 'docs',
                  status: 'missing-local',
                  action: 'skip',
                  local_hash: null,
                  remote_hash: '111',
                  baseline_hash: '111',
                  recorded_hash: '111',
                  local_presence: 'missing'
                },
                {
                  name: 'welcome',
                  status: 'missing-local',
                  action: 'skip',
                  local_hash: null,
                  remote_hash: '111',
                  baseline_hash: '111',
                  recorded_hash: '111',
                  local_presence: 'missing'
                }
              ]
            },
            {
              server: 'beta',
              skills: [
                {
                  name: 'deploy',
                  status: 'new',
                  action: 'pull',
                  local_hash: null,
                  remote_hash: '333',
                  baseline_hash: null,
                  recorded_hash: null,
                  local_presence: 'missing'
                }
              ]
            }
          ]
        }
      }
    });
  });

  it('restore replaces the skill from pre-pull backup and keeps manifests in conflict before refresh', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(createDefaultConfig(), homeDir);

    const syncPaths = getSyncPaths(homeDir);
    const skillDir = join(syncPaths.skillsDir, 'welcome');
    const backupDir = getPullBackupDir(homeDir, 'welcome');
    const preRestoreDir = join(syncPaths.backupsDir, 'skills', 'welcome', 'pre-restore');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# current\n', 'utf8');
    await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, 'SKILL.md'), '# backup\n', 'utf8');

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-06-04T00:00:00.000Z',
      skills: {
        welcome: skillState('11111111111111111111111111111111', '11111111111111111111111111111111', '11111111111111111111111111111111', 'skip', 'in-sync')
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-06-04T00:00:00.000Z',
      skills: {}
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'restore', 'welcome'], { from: 'node' });

    await expect(readFile(join(skillDir, 'SKILL.md'), 'utf8')).resolves.toBe('# backup\n');
    await expect(readFile(join(preRestoreDir, 'SKILL.md'), 'utf8')).resolves.toBe('# current\n');
    await expect(access(backupDir)).rejects.toThrow();
    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          direction: 'conflict',
          status: 'conflict',
          forced_conflict: true
        }
      }
    });

    consoleLog.mockClear();
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'status'], { from: 'node' });

    expect(consoleLog.mock.calls).toEqual([
      ['welcome\talpha\tconflict\tconflict']
    ]);
  });

  it('restore --dry-run previews changes without modifying files or manifests', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(createDefaultConfig(), homeDir);

    const syncPaths = getSyncPaths(homeDir);
    const skillDir = join(syncPaths.skillsDir, 'welcome');
    const backupDir = getPullBackupDir(homeDir, 'welcome');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# current\n', 'utf8');
    await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, 'SKILL.md'), '# backup\n', 'utf8');

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-06-04T00:00:00.000Z',
      skills: {
        welcome: skillState('11111111111111111111111111111111', '11111111111111111111111111111111', '11111111111111111111111111111111', 'skip', 'in-sync')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'restore', 'welcome', '--dry-run'], { from: 'node' });

    await expect(readFile(join(skillDir, 'SKILL.md'), 'utf8')).resolves.toBe('# current\n');
    await expect(readFile(join(backupDir, 'SKILL.md'), 'utf8')).resolves.toBe('# backup\n');
    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          direction: 'skip',
          status: 'in-sync'
        }
      }
    });

    expect(consoleLog.mock.calls.map((call) => call[0])).toContain(
      `[dry-run] Would restore welcome from ${backupDir}; would mark conflict in: alpha`
    );
  });

  it('restore --server only marks the selected manifest as conflict', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(createDefaultConfig(), homeDir);

    const syncPaths = getSyncPaths(homeDir);
    const skillDir = join(syncPaths.skillsDir, 'welcome');
    const backupDir = getPullBackupDir(homeDir, 'welcome');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# current\n', 'utf8');
    await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, 'SKILL.md'), '# backup\n', 'utf8');

    const trackedState = {
      local_hash: '11111111111111111111111111111111',
      remote_hash: '11111111111111111111111111111111',
      recorded_hash: '11111111111111111111111111111111',
      direction: 'skip' as const,
      status: 'in-sync' as const
    };

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-06-04T00:00:00.000Z',
      skills: {
        welcome: trackedState
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-06-04T00:00:00.000Z',
      skills: {
        welcome: trackedState
      }
    });

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'restore', 'welcome', '--server', 'beta'], { from: 'node' });

    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          direction: 'skip',
          status: 'in-sync'
        }
      }
    });
    await expect(loadServerManifest(homeDir, 'beta')).resolves.toMatchObject({
      skills: {
        welcome: {
          direction: 'conflict',
          status: 'conflict',
          forced_conflict: true
        }
      }
    });
  });

  it('refresh --local [server] updates manifests without printing status rows', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');

    await saveConfig(
      makeConfig({
        servers: {
          alpha: {},
          beta: {}
        }
      }),
      homeDir
    );

    const { skillsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: skillState(null, '11111111111111111111111111111111', '11111111111111111111111111111111', 'pull', 'remote-changed')
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        welcome: skillState(null, null, null, 'push', 'new')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'refresh', '--local', 'alpha'], {
      from: 'node'
    });

    expect(consoleLog).not.toHaveBeenCalled();
    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          local_hash: expect.any(String),
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'push',
          status: 'local-changed'
        }
      }
    });
  });

  it('refresh [server] prints refreshed status rows by default', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');

    await saveConfig(
      makeConfig({
        servers: {
          alpha: {
            host: 'alpha.example.com',
            remote_agents: {
              claude: '/srv/skills'
            }
          }
        }
      }),
      homeDir
    );

    vi.spyOn(transportModule, 'refreshRemoteManifestFromServer').mockResolvedValue({
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        welcome: skillState(null, 'remote-hash', null, 'pull', 'new')
      }
    });
    vi.spyOn(transportModule, 'scanRemoteAgents').mockResolvedValue({
      discovered_agents: [
        {
          name: 'claude',
          path: '/srv/skills',
          symlinked_skills: ['welcome'],
          directory_skills: []
        }
      ],
      remote_only_skills: []
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'refresh', 'alpha'], {
      from: 'node'
    });

    expect(consoleLog.mock.calls).toEqual([['welcome\talpha\tpull\tnew']]);
    await expect(loadReceiverBackupIfExists(homeDir, 'alpha')).resolves.toMatchObject({
      version: 1,
      server: 'alpha',
      remote_agents: {
        claude: '/srv/skills'
      },
      links: {
        welcome: ['claude']
      }
    });
  });

  it('refresh --remote [server] updates receiver backup without printing status rows', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');

    await saveConfig(
      makeConfig({
        servers: {
          alpha: {
            host: 'alpha.example.com',
            remote_agents: {
              claude: '/srv/skills'
            }
          }
        }
      }),
      homeDir
    );

    vi.spyOn(transportModule, 'refreshRemoteManifestFromServer').mockResolvedValue({
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        welcome: skillState(null, 'remote-hash', null, 'pull', 'new')
      }
    });
    vi.spyOn(transportModule, 'scanRemoteAgents').mockResolvedValue({
      discovered_agents: [
        {
          name: 'claude',
          path: '/srv/skills',
          symlinked_skills: ['welcome'],
          directory_skills: ['manual']
        }
      ],
      remote_only_skills: ['detached']
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'refresh', '--remote', 'alpha'], {
      from: 'node'
    });

    expect(consoleLog).not.toHaveBeenCalled();
    await expect(loadReceiverBackupIfExists(homeDir, 'alpha')).resolves.toMatchObject({
      version: 1,
      server: 'alpha',
      remote_agents: {
        claude: '/srv/skills'
      },
      links: {
        detached: [],
        manual: [],
        welcome: ['claude']
      }
    });
  });

  // Ruling (tester #474, session 5d3d0c09): status is read-only -- its auto-refresh is computed in memory (the row
  // below is still the refreshed one) and the stored manifest is no longer rewritten.
  it('status auto-refresh reports the refreshed state without persisting it, and --no-refresh changes nothing either', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');

    await saveConfig(
      makeConfig({
        servers: {
          alpha: {}
        }
      }),
      homeDir
    );

    const { skillsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');

    const staleManifest = {
      version: 1 as const,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: null,
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'pull' as const,
          status: 'remote-changed' as const
        }
      }
    };

    await saveServerManifest(homeDir, staleManifest);

    const firstConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'status'], { from: 'node' });

    expect(firstConsoleLog.mock.calls).toEqual([['welcome\talpha\tpush\tlocal-changed']]);
    // Ruling (tester #474, session 5d3d0c09): was "the stored manifest now carries the refreshed local_hash/updated_at".
    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toEqual(staleManifest);

    firstConsoleLog.mockRestore();
    await saveServerManifest(homeDir, staleManifest);

    const secondConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'status'], { from: 'node' });

    expect(secondConsoleLog.mock.calls).toEqual([['welcome\talpha\tskip\tmissing-local']]);
    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toEqual(staleManifest);
  });

  it('preAction skips auto-refresh for init, config, config show, config set, refresh, and install', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');

    await saveConfig(
      makeConfig(),
      homeDir
    );

    const autoRefreshSpy = vi.spyOn(refreshModule, 'autoRefreshManifests');

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'config', 'show'], { from: 'node' });
    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'config', 'set', 'conflict_resolution', 'manual'], {
      from: 'node'
    });
    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'refresh'], { from: 'node' });
    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'init', '--skip-scan'], { from: 'node' });

    expect(autoRefreshSpy).not.toHaveBeenCalled();
  });

  it('diff <server> prints only pending rows for one server', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(createDefaultConfig(), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        docs: skillState(null, '111', '111', 'push', 'new'),
        welcome: skillState('222', '111', '111', 'push', 'local-changed'),
        remote: skillState(null, '333', null, 'pull', 'new')
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        ignored: skillState('444', '555', '555', 'push', 'local-changed')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'diff', 'alpha'], { from: 'node' });

    expect(consoleLog.mock.calls).toEqual([
      ['docs\tskip\t-\t111\t111'],
      ['remote\tpull\t-\t333\t-'],
      ['welcome\tskip\t-\t111\t111']
    ]);
  });

  it.each([
    { mode: '--local', args: ['--local'] },
    { mode: '--remote', args: ['--remote'] },
    { mode: 'default', args: [] },
  ])('refresh unknown $mode --json refuses before manifest, history, backup or transport work', async ({ args }) => {
    const homeDir = await makeHome(tempDirs, 'syncskill-refresh-unknown-');
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.invalid', remote_agents: {} } } }), homeDir);
    const { manifestsDir, historyFile, syncDir } = getSyncPaths(homeDir);
    const remoteSpy = vi.spyOn(transportModule, 'refreshRemoteManifestFromServer');
    const runtimeSpy = vi.spyOn(transportModule, 'createTransportRuntime');
    const scanSpy = vi.spyOn(transportModule, 'scanRemoteAgents');
    const backupSpy = vi.spyOn(serverModule, 'saveReceiverBackup');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exit = vi.fn((code: number) => { throw new Error(`CLI exit ${code}`); });

    await expect(createProgram(homeDir, exit).parseAsync(['node', 'syncskill', '--json', 'refresh', 'unknown', ...args], { from: 'node' }))
      .rejects.toThrow(`CLI exit ${ExitCode.USAGE_ERROR}`);
    const events = consoleLog.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'E_REMOTE_NOT_FOUND', message: 'Remote not found: unknown' }),
      expect.objectContaining({ type: 'result', command: 'refresh', ok: false, summary: expect.objectContaining({
        error: 'E_REMOTE_NOT_FOUND', message: 'Remote not found: unknown'
      }) })
    ]);
    await expect(access(manifestsDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(historyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(join(syncDir, 'receivers'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(remoteSpy).not.toHaveBeenCalled();
    expect(runtimeSpy).not.toHaveBeenCalled();
    expect(scanSpy).not.toHaveBeenCalled();
    expect(backupSpy).not.toHaveBeenCalled();
  });

  it('refresh a configured target still updates the receiver backup after a successful remote read', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-refresh-configured-');
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.invalid', remote_agents: { claude: '/srv/skills' } } } }), homeDir);
    const remote = vi.spyOn(transportModule, 'refreshRemoteManifestFromServer').mockResolvedValue({
      version: 1, server: 'alpha', updated_at: '2026-05-02T00:00:00.000Z',
      skills: { welcome: skillState(null, '222', null, 'pull', 'new') }
    });
    const scan = vi.spyOn(transportModule, 'scanRemoteAgents').mockResolvedValue({
      discovered_agents: [{ name: 'claude', path: '/srv/skills', symlinked_skills: ['welcome'], directory_skills: [] }],
      remote_only_skills: []
    });
    const backupSpy = vi.spyOn(serverModule, 'saveReceiverBackup');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'refresh', '--remote', 'alpha'], { from: 'node' });

    expect(JSON.parse(String(consoleLog.mock.calls[0]?.[0]))).toMatchObject({
      type: 'result', command: 'refresh', ok: true,
      summary: { data: { servers: [{ server: 'alpha', skills: [{ name: 'welcome', status: 'new' }] }] } }
    });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(backupSpy).toHaveBeenCalledTimes(1);
    await expect(loadReceiverBackupIfExists(homeDir, 'alpha')).resolves.toMatchObject({
      server: 'alpha', remote_agents: { claude: '/srv/skills' }, links: { welcome: ['claude'] }
    });
  });

  it('refresh unknown in default mode does not scan a configured sibling', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-refresh-sibling-');
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.invalid', remote_agents: {} } } }), homeDir);
    const { manifestsDir, historyFile } = getSyncPaths(homeDir);
    const autoRefreshSpy = vi.spyOn(refreshModule, 'autoRefreshManifests');
    const remoteSpy = vi.spyOn(transportModule, 'refreshRemoteManifestFromServer');
    const exit = vi.fn((code: number) => { throw new Error(`CLI exit ${code}`); });

    await expect(createProgram(homeDir, exit).parseAsync(['node', 'syncskill', 'refresh', 'unknown'], { from: 'node' }))
      .rejects.toThrow(`CLI exit ${ExitCode.USAGE_ERROR}`);

    expect(autoRefreshSpy).not.toHaveBeenCalled();
    await expect(access(join(manifestsDir, 'alpha.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(historyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(remoteSpy).not.toHaveBeenCalled();
  });

  it('status and diff show a historical canonical manifest without rewriting it; diff refuses a never-known name', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-refresh-history-');
    await saveConfig(makeConfig({ servers: {} }), homeDir);
    const { manifestsDir } = getSyncPaths(homeDir);
    await mkdir(manifestsDir, { recursive: true });
    const historical = JSON.stringify({
      version: 1, server: 'retired', updated_at: '2026-05-01T00:00:00.000Z',
      skills: { welcome: skillState('111', '222', '111', 'pull', 'remote-changed') }
    }, null, 2) + '\n';
    await writeFile(join(manifestsDir, 'retired.json'), historical, 'utf8');
    const legacy = '{"version":2,"server":"retired","skills":{}}\n';
    await writeFile(join(manifestsDir, 'retired.legacy-v2.json'), legacy, 'utf8');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', '--no-refresh', 'diff', 'retired'], { from: 'node' });
    expect(consoleLog.mock.calls).toHaveLength(1);
    expect(JSON.parse(String(consoleLog.mock.calls[0]?.[0]))).toMatchObject({
      type: 'result', ok: true,
      summary: { data: { unrefreshed: true, remote_state: { source: 'cache', as_of: '2026-05-01T00:00:00.000Z', historical: true }, servers: [{ server: 'retired', skills: [expect.objectContaining({
        name: 'welcome', status: 'remote-changed', action: 'pull', remote_hash: '222'
      })] }] } }
    });
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', '--no-refresh', 'status'], { from: 'node' });
    expect(JSON.parse(String(consoleLog.mock.calls[1]?.[0]))).toMatchObject({
      type: 'result', command: 'status', ok: true,
      summary: { data: { remote_state: { source: 'cache', as_of: '2026-05-01T00:00:00.000Z', historical: true }, servers: [expect.objectContaining({ server: 'retired' })] } }
    });
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'diff', 'retired'], { from: 'node' });
    expect(consoleError.mock.calls.map(([line]) => String(line)).join('\n')).toContain('historical/cached');
    expect(await readFile(join(manifestsDir, 'retired.json'), 'utf8')).toBe(historical);
    expect(await readFile(join(manifestsDir, 'retired.legacy-v2.json'), 'utf8')).toBe(legacy);
    const exit = vi.fn((code: number) => { throw new Error(`CLI exit ${code}`); });
    await expect(createProgram(homeDir, exit).parseAsync(
      ['node', 'syncskill', '--json', '--no-refresh', 'diff', 'never-known'], { from: 'node' }
    )).rejects.toThrow(`CLI exit ${ExitCode.USAGE_ERROR}`);
    const events = consoleLog.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('{')).slice(2).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'E_REMOTE_NOT_FOUND', message: 'Remote not found: never-known' }),
      expect.objectContaining({ type: 'result', command: 'diff', ok: false, summary: expect.objectContaining({
        error: 'E_REMOTE_NOT_FOUND', message: 'Remote not found: never-known'
      }) })
    ]);
    await expect(access(join(manifestsDir, 'never-known.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    consoleError.mockClear();
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'status'], { from: 'node' });
    const statusNote = consoleError.mock.calls.map(([line]) => String(line)).join('\n');
    expect(statusNote).toContain('historical/cached');
    expect(statusNote).toContain('not configured');
    expect(statusNote).not.toContain('refresh retired --remote');

    const localHash = await hashSkillDirectory(await writeLocalSkill(homeDir, 'welcome', '# edited locally\n'));
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'diff', 'retired'], { from: 'node' });
    const refreshed = consoleLog.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('{')).at(-1)!;
    expect(JSON.parse(refreshed)).toMatchObject({
      type: 'result', command: 'diff', ok: true,
      summary: { data: { remote_state: { source: 'cache', as_of: '2026-05-01T00:00:00.000Z', historical: true }, servers: [{ server: 'retired', skills: [expect.objectContaining({
        name: 'welcome', local_hash: localHash, remote_hash: '222'
      })] }] } }
    });
    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--json', 'status'], { from: 'node' });
    const statusPreview = JSON.parse(String(consoleLog.mock.lastCall?.[0]));
    expect(statusPreview).toMatchObject({
      type: 'result', command: 'status', ok: true,
      summary: { data: { remote_state: { source: 'cache', as_of: '2026-05-01T00:00:00.000Z', historical: true }, servers: [{ server: 'retired', skills: [expect.objectContaining({
        name: 'welcome', local_hash: localHash, remote_hash: '222'
      })] }] } }
    });
    expect((await readdir(manifestsDir)).sort()).toEqual(['retired.json', 'retired.legacy-v2.json']);
    expect(await readFile(join(manifestsDir, 'retired.json'), 'utf8')).toBe(historical);
    expect(await readFile(join(manifestsDir, 'retired.legacy-v2.json'), 'utf8')).toBe(legacy);
  });

  it('refuses an explicit CLI refresh of a historical unconfigured target without writes', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-refresh-history-refused-');
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.invalid' } } }), homeDir);
    const { manifestsDir, syncDir } = getSyncPaths(homeDir);
    await mkdir(manifestsDir, { recursive: true });
    const historical = JSON.stringify({
      version: 1, server: 'retired', updated_at: '2026-05-01T00:00:00.000Z',
      skills: { welcome: skillState('111', '222', '111', 'pull', 'remote-changed') }
    }, null, 2) + '\n';
    await writeFile(join(manifestsDir, 'retired.json'), historical, 'utf8');
    const legacy = '{"version":2,"server":"retired","skills":{}}\n';
    await writeFile(join(manifestsDir, 'retired.legacy-v2.json'), legacy, 'utf8');
    const before = (await readdir(syncDir, { recursive: true })).sort();
    const runtime = vi.spyOn(transportModule, 'createTransportRuntime').mockImplementation(() => {
      throw new Error('unexpected transport');
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exit = vi.fn((code: number) => { throw new Error(`CLI exit ${code}`); });

    await expect(createProgram(homeDir, exit).parseAsync(
      ['node', 'syncskill', '--json', 'refresh', 'retired', '--local'], { from: 'node' }
    )).rejects.toThrow(`CLI exit ${ExitCode.USAGE_ERROR}`);

    const events = consoleLog.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'E_REMOTE_NOT_FOUND', message: 'Remote not found: retired' }),
      expect.objectContaining({ type: 'result', command: 'refresh', ok: false, summary: expect.objectContaining({
        error: 'E_REMOTE_NOT_FOUND', message: 'Remote not found: retired'
      }) })
    ]);
    expect((await readdir(syncDir, { recursive: true })).sort()).toEqual(before);
    expect(await readFile(join(manifestsDir, 'retired.json'), 'utf8')).toBe(historical);
    expect(await readFile(join(manifestsDir, 'retired.legacy-v2.json'), 'utf8')).toBe(legacy);
    expect(runtime).not.toHaveBeenCalled();
  });


  it('resolve <skill> --local/--remote resolves only tracked conflicts across servers', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(createDefaultConfig(), homeDir);
    const localHash = await hashSkillDirectory(await writeLocalSkill(homeDir, 'welcome', '# local welcome\n'));

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: skillState('local-alpha', 'remote-alpha', 'base-alpha', 'conflict', 'conflict'),
        docs: skillState('docs', 'docs', 'docs', 'skip', 'in-sync')
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        welcome: skillState(null, 'same', 'same', 'skip', 'in-sync'),
        deploy: skillState(null, 'deploy-remote', 'deploy-base', 'conflict', 'conflict')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'resolve', 'welcome', '--local'], {
      from: 'node'
    });

    expect(consoleLog.mock.calls).toEqual([['welcome\talpha\tpush\tlocal-changed']]);

    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          local_hash: localHash,
          remote_hash: 'remote-alpha',
          recorded_hash: 'remote-alpha',
          direction: 'push',
          status: 'local-changed'
        }
      }
    });

    await expect(loadServerManifest(homeDir, 'beta')).resolves.toMatchObject({
      skills: {
        welcome: {
          local_hash: localHash,
          remote_hash: 'same',
          recorded_hash: 'same',
          direction: 'push',
          status: 'local-changed'
        },
        deploy: {
          local_hash: null,
          remote_hash: 'deploy-remote',
          recorded_hash: 'deploy-base',
          direction: 'conflict',
          status: 'conflict'
        }
      }
    });
  });

  it('resolve <skill> --local/--remote reconciles stale derived fields before resolving a real conflict', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-reconciliation-cli-');
    await saveConfig(createDefaultConfig(), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: skillState('local-alpha', 'remote-alpha', 'base-alpha', 'skip', 'in-sync')
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        welcome: skillState('same', 'same', 'same', 'skip', 'in-sync')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'resolve', 'welcome', '--remote'], {
      from: 'node'
    });

    expect(consoleLog.mock.calls).toEqual([['welcome\talpha\tpull\tnew']]);

    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          local_hash: null,
          remote_hash: 'remote-alpha',
          recorded_hash: null,
          direction: 'pull',
          status: 'new'
        }
      }
    });

    await expect(loadServerManifest(homeDir, 'beta')).resolves.toMatchObject({
      skills: {
        welcome: {
          local_hash: null,
          remote_hash: 'same',
          recorded_hash: 'same',
          direction: 'skip',
          status: 'missing-local'
        }
      }
    });
  });

  it('resolve <skill> --local resolves conflict with local version', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-local-');
    await saveConfig(createDefaultConfig(), homeDir);
    const localHash = await hashSkillDirectory(await writeLocalSkill(homeDir, 'welcome', '# local welcome\n'));

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: skillState('local-alpha', 'remote-alpha', 'base-alpha', 'conflict', 'conflict')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'resolve', 'welcome', '--local'], {
      from: 'node'
    });

    expect(consoleLog.mock.calls).toEqual([['welcome\talpha\tpush\tlocal-changed']]);

    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          local_hash: localHash,
          remote_hash: 'remote-alpha',
          recorded_hash: 'remote-alpha',
          direction: 'push',
          status: 'local-changed'
        }
      }
    });
  });

  it('resolve <skill> --remote resolves conflict with remote version', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-remote-');
    await saveConfig(createDefaultConfig(), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        deploy: skillState('local-beta', 'remote-beta', 'base-beta', 'conflict', 'conflict')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'resolve', 'deploy', '--remote'], {
      from: 'node'
    });

    expect(consoleLog.mock.calls).toEqual([['deploy\tbeta\tpull\tnew']]);

    await expect(loadServerManifest(homeDir, 'beta')).resolves.toMatchObject({
      skills: {
        deploy: {
          local_hash: null,
          remote_hash: 'remote-beta',
          recorded_hash: null,
          direction: 'pull',
          status: 'new'
        }
      }
    });
  });

  it('resolve <skill> rejects both --local and --remote together', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-both-');
    await saveConfig(createDefaultConfig(), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: skillState('local-alpha', 'remote-alpha', 'base-alpha', 'conflict', 'conflict')
      }
    });

    await expect(
      createProgram(homeDir).parseAsync(['node', 'syncskill', 'resolve', 'welcome', '--local', '--remote'], {
        from: 'node'
      })
    ).rejects.toThrow('Cannot specify both --local and --remote');
  });

  it('resolve <skill> --diff shows hash differences for conflict', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-diff-');
    await saveConfig(createDefaultConfig(), homeDir);

    // Create a real conflict: local and remote both differ from recorded
    // local_hash != remote_hash != recorded_hash
    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: skillState('abc123', 'def456', 'base789', 'conflict', 'conflict')
      }
    });

    // Create local skill directory so local_hash gets recalculated
    const { skillsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome conflict version\n', 'utf8');

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'resolve', 'welcome', '--diff'], {
      from: 'node'
    });

    // Uses stored hashes from manifest (--no-refresh skips auto-refresh)
    expect(consoleLog.mock.calls).toEqual([['welcome\talpha\tlocal:abc123\tremote:def456\tbase:base789']]);
  });

  it('resolve <skill> --diff handles null local hash', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-diff-null-');
    await saveConfig(createDefaultConfig(), homeDir);

    // A conflict where local is deleted but remote and recorded differ
    // This happens when: local=null, remote changed from recorded
    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        deploy: skillState(null, 'remote-new', 'base-old', 'conflict', 'conflict')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'resolve', 'deploy', '--diff'], {
      from: 'node'
    });

    expect(consoleLog.mock.calls).toEqual([['deploy\tbeta\tlocal:-\tremote:remote-new\tbase:base-old']]);
  });

  it('resolve <skill> --local --diff shows diff then resolves with local', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-diff-local-');
    await saveConfig(createDefaultConfig(), homeDir);
    await writeLocalSkill(homeDir, 'welcome', '# local welcome\n');

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: skillState('local-abc', 'remote-def', 'base-xyz', 'conflict', 'conflict')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'resolve', 'welcome', '--local', '--diff'], {
      from: 'node'
    });

    // Should show diff first, then resolve
    expect(consoleLog.mock.calls).toEqual([
      ['welcome\talpha\tlocal:local-abc\tremote:remote-def\tbase:base-xyz'],
      ['welcome\talpha\tpush\tlocal-changed']
    ]);

    await expect(loadServerManifest(homeDir, 'alpha')).resolves.toMatchObject({
      skills: {
        welcome: {
          direction: 'push',
          status: 'local-changed'
        }
      }
    });
  });

  it('resolve rechecks the local file after showing the diff and prompting', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-diff-prompt-');
    await saveConfig(createDefaultConfig(), homeDir);
    const skillDir = await writeLocalSkill(homeDir, 'welcome', '# local welcome\n');
    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: { welcome: skillState('local-abc', 'remote-def', 'base-xyz', 'conflict', 'conflict') }
    });
    const path = join(getSyncPaths(homeDir).manifestsDir, 'alpha.json');
    const before = await readFile(path, 'utf8');
    mockSelect.mockResolvedValueOnce('diff').mockImplementationOnce(async () => {
      await rm(join(skillDir, 'SKILL.md'));
      return 'local';
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exit = vi.fn((code: number) => { throw new Error(`CLI exit ${code}`); });

    await expect(createProgram(homeDir, exit).parseAsync(['--no-refresh', 'resolve', 'welcome'], { from: 'user' }))
      .rejects.toThrow(`CLI exit ${ExitCode.CONFLICT_UNRESOLVED}`);
    expect(consoleLog.mock.calls).toEqual([['welcome\talpha\tlocal:local-abc\tremote:remote-def\tbase:base-xyz']]);
    await expect(readFile(path, 'utf8')).resolves.toBe(before);
  });

  it('resolve <skill> --remote --diff shows diff then resolves with remote', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-resolve-diff-remote-');
    await saveConfig(createDefaultConfig(), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        deploy: skillState('local-123', 'remote-456', 'base-789', 'conflict', 'conflict')
      }
    });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', '--no-refresh', 'resolve', 'deploy', '--remote', '--diff'], {
      from: 'node'
    });

    // Should show diff first, then resolve
    expect(consoleLog.mock.calls).toEqual([
      ['deploy\tbeta\tlocal:local-123\tremote:remote-456\tbase:base-789'],
      ['deploy\tbeta\tpull\tremote-changed']
    ]);

    await expect(loadServerManifest(homeDir, 'beta')).resolves.toMatchObject({
      skills: {
        deploy: {
          direction: 'pull',
          status: 'remote-changed'
        }
      }
    });
  });

  it('link edit <skill> requires an interactive terminal', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-editor-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');
    await mkdir(claudeDir, { recursive: true });
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');

    await saveConfig(
      {
        ...createDefaultConfig(homeDir, {
          claude: claudeDir
        }),
        private_agents: [],
        links: {
          'my-skill': ['claude']
        }
      },
      homeDir
    );

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exitMock = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
    const originalIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: false, writable: true });

    try {
      await expect(
        createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'edit', 'my-skill'], { from: 'node' })
      ).rejects.toThrow(`process.exit:${ExitCode.NEEDS_INPUT}`);
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, writable: true });
    }

    expect(consoleError).toHaveBeenCalledWith('✗ `link edit` requires an interactive terminal');
    expect(consoleError).toHaveBeenCalledWith('  Use `syncskill link set <skill> <agent>...`, `syncskill link add <skill> <agent>...`, or `syncskill link clear <skill>` instead.');
    expect(exitMock).toHaveBeenCalledWith(ExitCode.NEEDS_INPUT);
  });

  it('link edit <skill> opens single-skill editor and reconciles selected agents', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-editor-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const cursorDir = join(homeDir, '.cursor', 'skills');
    const hermesDir = join(homeDir, '.hermes', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');

    await saveConfig(
      {
        ...createDefaultConfig(homeDir, {
          claude: claudeDir,
          cursor: cursorDir,
          hermes: hermesDir
        }),
        private_agents: [],
        links: {
          'my-skill': ['claude', 'hermes']
        }
      },
      homeDir
    );

    await mkdir(claudeDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await mkdir(hermesDir, { recursive: true });
    await symlink(skillDir, join(claudeDir, 'my-skill'));
    await symlink(skillDir, join(hermesDir, 'my-skill'));

    mockCheckbox.mockResolvedValue(['claude', 'cursor']);
    mockConfirm.mockResolvedValue(true);

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const originalIsTTY = process.stdout.isTTY;
    const originalStdinIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, writable: true });
    Object.defineProperty(process.stdin, 'isTTY', { value: true, writable: true });

    try {
      await createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'edit', 'my-skill'], { from: 'node' });
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, writable: true });
      Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinIsTTY, writable: true });
    }

    expect(mockCheckbox).toHaveBeenCalledWith({
      message: 'my-skill is currently linked to:\n',
      choices: [
        { name: 'claude', value: 'claude', checked: true },
        { name: 'cursor', value: 'cursor', checked: false },
        { name: 'hermes', value: 'hermes', checked: true }
      ]
    });
    await expect(loadConfig(homeDir)).resolves.toMatchObject({
      links: {
        'my-skill': ['claude', 'cursor']
      }
    });
    await expect(readlink(join(claudeDir, 'my-skill'))).resolves.toBe(skillDir);
    await expect(readlink(join(cursorDir, 'my-skill'))).resolves.toBe(skillDir);
    await expect(readlink(join(hermesDir, 'my-skill'))).rejects.toThrow();
    expect(consoleLog).toHaveBeenCalledWith('✓ Updated my-skill: linked to cursor, unlinked from hermes');
  });

  it('link edit <skill> offers the shared agents target when ~/.agents/skills exists', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-editor-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');
    await mkdir(join(homeDir, '.agents', 'skills'), { recursive: true });
    await mkdir(claudeDir, { recursive: true });

    await saveConfig(
      {
        ...createDefaultConfig(homeDir, { claude: claudeDir }),
        private_agents: [],
        links: { 'my-skill': ['claude'] }
      },
      homeDir
    );

    mockCheckbox.mockResolvedValue(['claude']);
    mockConfirm.mockResolvedValue(true);

    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const originalIsTTY = process.stdout.isTTY;
    const originalStdinIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, writable: true });
    Object.defineProperty(process.stdin, 'isTTY', { value: true, writable: true });

    try {
      await createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'edit', 'my-skill'], { from: 'node' });
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, writable: true });
      Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinIsTTY, writable: true });
    }

    expect(mockCheckbox).toHaveBeenCalledWith({
      message: 'my-skill is currently linked to:\n',
      choices: [
        { name: 'agents', value: 'agents', checked: false },
        { name: 'claude', value: 'claude', checked: true }
      ]
    });
  });

  it('link edit <skill> keeps offering an already-linked shared agents target', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-editor-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');
    await mkdir(claudeDir, { recursive: true });

    // Linked to the shared target even though ~/.agents/skills is gone:
    // hiding the choice here would silently drop the link on save.
    await saveConfig(
      {
        ...createDefaultConfig(homeDir, { claude: claudeDir }),
        private_agents: [],
        links: { 'my-skill': ['agents', 'claude'] }
      },
      homeDir
    );

    mockCheckbox.mockResolvedValue(['agents', 'claude']);
    mockConfirm.mockResolvedValue(true);

    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const originalIsTTY = process.stdout.isTTY;
    const originalStdinIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, writable: true });
    Object.defineProperty(process.stdin, 'isTTY', { value: true, writable: true });

    try {
      await createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'edit', 'my-skill'], { from: 'node' });
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, writable: true });
      Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinIsTTY, writable: true });
    }

    expect(mockCheckbox).toHaveBeenCalledWith({
      message: 'my-skill is currently linked to:\n',
      choices: [
        { name: 'agents', value: 'agents', checked: true },
        { name: 'claude', value: 'claude', checked: true }
      ]
    });
    await expect(loadConfig(homeDir)).resolves.toMatchObject({
      links: { 'my-skill': ['agents', 'claude'] }
    });
  });

  it.each(['set', 'add'] as const)('link %s refuses stale cleanup before writes, including manifest refresh (#514)', async (verb) => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-preflight-');
    const claudeDir = join(homeDir, '.claude', 'skills');
    const cursorDir = join(homeDir, '.cursor', 'skills');
    const hermesDir = join(homeDir, '.hermes', 'skills');
    const skillDir = await writeLocalSkill(homeDir, 'demo', '# demo\n');
    await mkdir(claudeDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await mkdir(hermesDir, { recursive: true });
    await saveConfig({
      ...createDefaultConfig(homeDir, { claude: claudeDir, cursor: cursorDir, hermes: hermesDir }),
      private_agents: [],
      links: { demo: ['claude'] }
    }, homeDir);
    const claudeLink = join(claudeDir, 'demo');
    const oldLink = verb === 'set' ? claudeLink : join(hermesDir, 'demo');
    const cursorLink = join(cursorDir, 'demo');
    await symlink(skillDir, claudeLink);
    if (verb === 'add') await symlink(skillDir, oldLink);
    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        demo: { local_hash: 'old-hash', remote_hash: null, recorded_hash: null, direction: 'skip', status: 'new' }
      }
    });
    const paths = getSyncPaths(homeDir);
    const configBefore = await readFile(paths.configFile, 'utf8');
    const manifestPath = join(paths.manifestsDir, 'alpha.json');
    const manifestBefore = await readFile(manifestPath, 'utf8');
    const historyPath = paths.historyFile;
    const exitMock = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
    const command = ['node', 'syncskill', '--no-interactive', 'link', verb, 'demo', 'cursor'];

    await expect(createProgram(homeDir).parseAsync(command, { from: 'node' })).rejects.toThrow(`process.exit:${ExitCode.NEEDS_INPUT}`);
    expect(exitMock).toHaveBeenCalledWith(ExitCode.NEEDS_INPUT);
    expect(await readFile(paths.configFile, 'utf8')).toBe(configBefore);
    expect(await readFile(manifestPath, 'utf8')).toBe(manifestBefore);
    await expect(access(historyPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readlink(oldLink)).resolves.toBe(skillDir);
    await expect(access(cursorLink)).rejects.toMatchObject({ code: 'ENOENT' });

    await createProgram(homeDir).parseAsync([...command, '-y'], { from: 'node' });
    const targets = verb === 'set' ? ['cursor'] : ['claude', 'cursor'];
    await expect(loadConfig(homeDir)).resolves.toMatchObject({ links: { demo: targets } });
    await expect(readlink(cursorLink)).resolves.toBe(skillDir);
    await expect(access(oldLink)).rejects.toMatchObject({ code: 'ENOENT' });
    if (verb === 'add') await expect(readlink(claudeLink)).resolves.toBe(skillDir);
  });

  it('link add uses proposed targets so an existing link being added is not treated as stale (#514)', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-add-preflight-');
    const claudeDir = join(homeDir, '.claude', 'skills');
    const cursorDir = join(homeDir, '.cursor', 'skills');
    const skillDir = await writeLocalSkill(homeDir, 'demo', '# demo\n');
    await mkdir(claudeDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await saveConfig({
      ...createDefaultConfig(homeDir, { claude: claudeDir, cursor: cursorDir }),
      private_agents: [],
      links: { demo: ['claude'] }
    }, homeDir);
    const claudeLink = join(claudeDir, 'demo');
    const cursorLink = join(cursorDir, 'demo');
    await symlink(skillDir, claudeLink);
    await symlink(skillDir, cursorLink);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'add', 'demo', 'cursor'], { from: 'node' });

    await expect(loadConfig(homeDir)).resolves.toMatchObject({ links: { demo: ['claude', 'cursor'] } });
    await expect(readlink(claudeLink)).resolves.toBe(skillDir);
    await expect(readlink(cursorLink)).resolves.toBe(skillDir);
  });

  it('link set treats constructor as a normal skill name during stale-link preflight (#514)', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-constructor-preflight-');
    const claudeDir = join(homeDir, '.claude', 'skills');
    const cursorDir = join(homeDir, '.cursor', 'skills');
    const skillDir = await writeLocalSkill(homeDir, 'constructor', '# constructor\n');
    await mkdir(claudeDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await saveConfig({
      ...createDefaultConfig(homeDir, { claude: claudeDir, cursor: cursorDir }),
      private_agents: [],
      links: { constructor: ['claude'] }
    }, homeDir);
    const oldLink = join(claudeDir, 'constructor');
    await symlink(skillDir, oldLink);
    const exitMock = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit:${code}`);
    }) as never);

    await expect(createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'set', 'constructor', 'cursor'], { from: 'node' }))
      .rejects.toThrow(`process.exit:${ExitCode.NEEDS_INPUT}`);
    expect(exitMock).toHaveBeenCalledWith(ExitCode.NEEDS_INPUT);
    await expect(readlink(oldLink)).resolves.toBe(skillDir);
    await expect(access(join(cursorDir, 'constructor'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('link add <skill> <agent>... appends multiple agents and creates symlinks', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-append-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const cursorDir = join(homeDir, '.cursor', 'skills');
    const hermesDir = join(homeDir, '.hermes', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');

    await saveConfig(
      {
        ...createDefaultConfig(homeDir, {
          claude: claudeDir,
          cursor: cursorDir,
          hermes: hermesDir
        }),
        private_agents: [],
        links: {
          'my-skill': ['claude']
        }
      },
      homeDir
    );

    await mkdir(claudeDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await mkdir(hermesDir, { recursive: true });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'add', 'my-skill', 'cursor', 'hermes'], { from: 'node' });

    await expect(loadConfig(homeDir)).resolves.toMatchObject({
      links: {
        'my-skill': ['claude', 'cursor', 'hermes']
      }
    });
    await expect(readlink(join(cursorDir, 'my-skill'))).resolves.toBe(skillDir);
    await expect(readlink(join(hermesDir, 'my-skill'))).resolves.toBe(skillDir);
    expect(consoleLog).toHaveBeenCalledWith('✓ Linked my-skill to: claude, cursor, hermes');
  });

  it('link add <skill> <agent>... rejects unknown agents', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-append-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');

    await saveConfig(
      {
        ...createDefaultConfig(homeDir, {
          claude: claudeDir,
          hermes: join(homeDir, '.hermes', 'skills')
        }),
        private_agents: [],
        links: {
          'my-skill': ['claude']
        }
      },
      homeDir
    );

    await mkdir(claudeDir, { recursive: true });
    await mkdir(join(homeDir, '.hermes', 'skills'), { recursive: true });

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exitMock = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit:${code}`);
    }) as never);

    await expect(
      createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'add', 'my-skill', 'cursor', 'unknown'], { from: 'node' })
    ).rejects.toThrow(`process.exit:${ExitCode.USAGE_ERROR}`);

    expect(consoleError).toHaveBeenCalledWith("✗ Agent 'cursor' not configured");
    expect(exitMock).toHaveBeenCalledWith(ExitCode.USAGE_ERROR);
    await expect(loadConfig(homeDir)).resolves.toMatchObject({
      links: {
        'my-skill': ['claude']
      }
    });
  });

  it('link remove <skill> <agent>... removes multiple agents', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-remove-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const cursorDir = join(homeDir, '.cursor', 'skills');
    const hermesDir = join(homeDir, '.hermes', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');
    await mkdir(claudeDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await mkdir(hermesDir, { recursive: true });
    await symlink(skillDir, join(claudeDir, 'my-skill'));
    await symlink(skillDir, join(cursorDir, 'my-skill'));
    await symlink(skillDir, join(hermesDir, 'my-skill'));

    await saveConfig(
      {
        ...createDefaultConfig(homeDir, {
          claude: claudeDir,
          cursor: cursorDir,
          hermes: hermesDir
        }),
        private_agents: [],
        links: {
          'my-skill': ['claude', 'cursor', 'hermes']
        }
      },
      homeDir
    );

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'remove', 'my-skill', 'cursor', 'hermes'], { from: 'node' });

    await expect(loadConfig(homeDir)).resolves.toMatchObject({
      links: {
        'my-skill': ['claude']
      }
    });
    await expect(readlink(join(claudeDir, 'my-skill'))).resolves.toBe(skillDir);
    await expect(access(join(cursorDir, 'my-skill'))).rejects.toThrow();
    await expect(access(join(hermesDir, 'my-skill'))).rejects.toThrow();
    expect(consoleLog).toHaveBeenCalledWith('✓ Removed cursor, hermes from my-skill');
  });

  it('link set <skill> * sets wildcard links and links all configured agents', async () => {
    const homeDir = await makeHome(tempDirs, 'syncskill-link-apply-');

    const claudeDir = join(homeDir, '.claude', 'skills');
    const cursorDir = join(homeDir, '.cursor', 'skills');
    const hermesDir = join(homeDir, '.hermes', 'skills');
    const skillDir = join(homeDir, '.syncskill', 'skills', 'my-skill');

    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# my-skill\n', 'utf8');

    await saveConfig(
      {
        ...createDefaultConfig(homeDir, {
          claude: claudeDir,
          cursor: cursorDir,
          hermes: hermesDir
        }),
        private_agents: [],
        links: {
          'my-skill': ['claude']
        }
      },
      homeDir
    );

    await mkdir(claudeDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await mkdir(hermesDir, { recursive: true });

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'link', 'set', 'my-skill', '*'], { from: 'node' });

    await expect(loadConfig(homeDir)).resolves.toMatchObject({
      links: {
        'my-skill': ['*']
      }
    });
    await expect(readlink(join(claudeDir, 'my-skill'))).resolves.toBe(skillDir);
    await expect(readlink(join(cursorDir, 'my-skill'))).resolves.toBe(skillDir);
    await expect(readlink(join(hermesDir, 'my-skill'))).resolves.toBe(skillDir);
    expect(consoleLog).toHaveBeenCalledWith('✓ Linked my-skill to: claude, cursor, hermes');
  });
});
