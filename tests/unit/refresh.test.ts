import { access, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTempDirs } from '../helpers/temp-dir.js';

import { createDefaultConfig, saveConfig } from '../../src/config/config.js';
import { getSyncPaths } from '../../src/config/config.js';
import { createEmptyManifest, hashSkillDirectory, saveServerManifest } from '../../src/core/manifest.js';
import { loadReceiverBackupIfExists } from '../../src/core/server.js';
import {
  autoRefreshManifests,
  formatDiffLines,
  formatStatusLines,
  listTrackedServers,
  loadTrackedManifests,
  refreshStoredManifests,
  shouldRefreshLocal,
  shouldRefreshRemote
} from '../../src/refresh.js';
import { rebuildRemoteManifestFromHashes } from '../../src/core/manifest.js';
import * as transportModule from '../../src/core/transport.js';
import { makeConfig } from '../helpers/config.js';

describe('refresh orchestration', () => {
  const tempDirs = useTempDirs();

  afterEach(async () => {
    vi.restoreAllMocks();
  });

  it('listTrackedServers returns the sorted union of configured and stored server names', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

    await saveConfig(
      makeConfig({
        servers: {
          beta: {},
          alpha: {}
        }
      }),
      homeDir
    );

    const { manifestsDir } = getSyncPaths(homeDir);
    await mkdir(manifestsDir, { recursive: true });
    await saveServerManifest(homeDir, createEmptyManifest('charlie'));
    await writeFile(join(manifestsDir, 'alpha.json'), '{}\n', 'utf8');
    await writeFile(join(manifestsDir, 'renamed.json'), '{"server":"charlie"}\n', 'utf8');
    await writeFile(join(manifestsDir, 'charlie.legacy-v2.json'), '{"server":"charlie.legacy-v2"}\n', 'utf8');
    await writeFile(join(manifestsDir, 'charlie.json.bak'), '{"server":"charlie"}\n', 'utf8');

    await expect(listTrackedServers(homeDir)).resolves.toEqual(['alpha', 'beta', 'charlie']);
  });

  it.each([
    ['local', { local: true }],
    ['remote', { remote: true }],
    ['both', { all: true }],
  ] as const)('refuses an unknown %s refresh before touching local state or transport', async (_mode, flags) => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-target-'));
    tempDirs.push(homeDir);
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.com' } } }), homeDir);
    const { syncDir } = getSyncPaths(homeDir);
    const before = await readdir(syncDir);
    const runtime = vi.spyOn(transportModule, 'createTransportRuntime').mockImplementation(() => {
      throw new Error('unexpected transport');
    });

    await expect.soft(refreshStoredManifests(homeDir, { server: 'unknown', ...flags })).rejects.toThrow(
      'E_REMOTE_NOT_FOUND: Remote not found: unknown'
    );
    expect(await readdir(syncDir)).toEqual(before);
    expect(runtime).not.toHaveBeenCalled();
  });

  it.each(['2', '2-beta'])('does not refresh a v%s archive even if its filename matches a configured key', async (version) => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-archive-'));
    tempDirs.push(homeDir);
    const archiveServer = `alpha.legacy-v${version}`;
    await saveConfig(makeConfig({ servers: { [archiveServer]: { host: 'archive.example.invalid' } } }), homeDir);
    const { manifestsDir, historyFile } = getSyncPaths(homeDir);
    await mkdir(manifestsDir, { recursive: true });
    const path = join(manifestsDir, `${archiveServer}.json`);
    const original = '{"version":2,"server":"alpha","skills":{}}\n';
    await writeFile(path, original);

    await expect.soft(refreshStoredManifests(homeDir, { server: archiveServer, local: true })).rejects.toThrow(
      `E_REMOTE_NOT_FOUND: Remote not found: ${archiveServer}`
    );
    await expect.soft(refreshStoredManifests(homeDir, { local: true })).resolves.toEqual([]);
    await expect.soft(listTrackedServers(homeDir)).resolves.toEqual([]);
    expect(await readFile(path, 'utf8')).toBe(original);
    await expect(access(historyFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps legitimate configured names that merely contain legacy-v as servers', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-legacy-name-'));
    tempDirs.push(homeDir);
    await saveConfig(makeConfig({ servers: {
      'prod.legacy-vault': { host: 'legacy.example.com' },
      'x.legacy-v': { host: 'x.example.com' }
    } }), homeDir);
    const { skillsDir, manifestsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');

    await expect.soft(listTrackedServers(homeDir)).resolves.toEqual(['prod.legacy-vault', 'x.legacy-v']);
    const batch = await refreshStoredManifests(homeDir, { local: true, now: '2026-05-02T00:00:00.000Z' });
    expect.soft(batch.map((manifest) => manifest.server)).toEqual(['prod.legacy-vault', 'x.legacy-v']);
    const explicit = await refreshStoredManifests(homeDir, { server: 'prod.legacy-vault', local: true, now: '2026-05-03T00:00:00.000Z' });
    expect.soft(explicit.map((manifest) => manifest.server)).toEqual(['prod.legacy-vault']);
    expect.soft(explicit[0]?.updated_at).toBe('2026-05-03T00:00:00.000Z');
    for (const name of ['prod.legacy-vault', 'x.legacy-v']) {
      expect.soft(JSON.parse(await readFile(join(manifestsDir, `${name}.json`), 'utf8'))).toMatchObject({ version: 1, server: name });
    }
  });

  it.each([
    ['config', {}, 'Server config is invalid: beta'],
    ['manifest', { host: 'beta.example.com' }, 'manifest-invalid:'],
  ] as const)('validates the entire batch before handling a legacy manifest when a later %s is invalid', async (_failure, beta, message) => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-batch-'));
    tempDirs.push(homeDir);
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.com' }, beta } }), homeDir);
    const { manifestsDir, historyFile, skillsDir } = getSyncPaths(homeDir);
    await mkdir(manifestsDir, { recursive: true });
    const original = '{"version":2,"server":"alpha","skills":{}}\n';
    await writeFile(join(manifestsDir, 'alpha.json'), original);
    await writeFile(join(manifestsDir, 'beta.json'), '{');
    const runtime = vi.spyOn(transportModule, 'createTransportRuntime').mockImplementation(() => {
      throw new Error('unexpected transport');
    });

    await expect.soft(refreshStoredManifests(homeDir, { all: true })).rejects.toThrow(message);
    expect.soft((await readdir(manifestsDir)).sort()).toEqual(['alpha.json', 'beta.json']);
    expect.soft(await readFile(join(manifestsDir, 'alpha.json'), 'utf8')).toBe(original);
    await expect.soft(access(skillsDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect.soft(access(historyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(runtime).not.toHaveBeenCalled();
  });

  it('keeps canonical historical manifests for read-only preview while refusing every explicit refresh mode', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-preview-'));
    tempDirs.push(homeDir);
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.com' } } }), homeDir);
    const { manifestsDir, historyFile, skillsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');
    const localHash = await hashSkillDirectory(join(skillsDir, 'welcome'));
    await saveServerManifest(homeDir, {
      version: 1, server: 'retired', updated_at: '2026-05-01T00:00:00.000Z',
      skills: { welcome: {
        local_hash: '11111111111111111111111111111111', remote_hash: '22222222222222222222222222222222',
        recorded_hash: '11111111111111111111111111111111', direction: 'pull', status: 'remote-changed'
      } }
    });
    const legacy = '{"version":2,"server":"retired","skills":{}}\n';
    await writeFile(join(manifestsDir, 'retired.legacy-v2.json'), legacy, 'utf8');
    const storedBefore = await readFile(join(manifestsDir, 'retired.json'), 'utf8');

    for (const flags of [{ local: true }, { remote: true }, { all: true }]) {
      await expect.soft(refreshStoredManifests(homeDir, { server: 'retired', ...flags })).rejects.toThrow(
        'E_REMOTE_NOT_FOUND: Remote not found: retired'
      );
    }
    expect(await readFile(join(manifestsDir, 'retired.json'), 'utf8')).toBe(storedBefore);
    expect(await readFile(join(manifestsDir, 'retired.legacy-v2.json'), 'utf8')).toBe(legacy);

    await autoRefreshManifests(homeDir, true, { readOnly: true });
    const [preview] = await loadTrackedManifests(homeDir, 'retired');
    expect(preview?.skills.welcome?.local_hash).toBe(localHash);
    expect(await readdir(manifestsDir).then((names) => names.sort())).toEqual(['retired.json', 'retired.legacy-v2.json']);
    expect(await readFile(join(manifestsDir, 'retired.json'), 'utf8')).toBe(storedBefore);
    expect(await readFile(join(manifestsDir, 'retired.legacy-v2.json'), 'utf8')).toBe(legacy);
    await expect(access(historyFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refreshStoredManifests recomputes local hashes only for configured servers by default', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

    await saveConfig(
      makeConfig({
        servers: {
          beta: {},
          alpha: {}
        }
      }),
      homeDir
    );

    const { skillsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');

    const historical = createEmptyManifest('retired', '2026-05-01T00:00:00.000Z');
    await saveServerManifest(homeDir, historical);
    const updatedAt = '2026-05-01T12:00:00.000Z';
    const manifests = await refreshStoredManifests(homeDir, { now: updatedAt });

    expect(manifests.map((manifest) => manifest.server)).toEqual(['alpha', 'beta']);
    expect(manifests.every((manifest) => manifest.updated_at === updatedAt)).toBe(true);
    expect(manifests.map((manifest) => manifest.skills.welcome.local_hash)).toEqual([expect.any(String), expect.any(String)]);

    const manifestFiles = (await readdir(getSyncPaths(homeDir).manifestsDir)).sort();
    // Ruling: #489 keeps one backup beside each refreshed manifest.
    expect(manifestFiles).toEqual(['alpha.json', 'alpha.json.bak', 'beta.json', 'beta.json.bak', 'retired.json']);
    expect(JSON.parse(await readFile(join(getSyncPaths(homeDir).manifestsDir, 'retired.json'), 'utf8'))).toEqual(historical);
  });

  it('refreshStoredManifests selects only configured servers for a no-name remote refresh', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-batch-remote-'));
    tempDirs.push(homeDir);
    await saveConfig(makeConfig({ servers: { alpha: { host: 'alpha.example.com', remote_agents: {} } } }), homeDir);
    const historical = createEmptyManifest('retired', '2026-05-01T00:00:00.000Z');
    await saveServerManifest(homeDir, historical);
    const remote = vi.spyOn(transportModule, 'refreshRemoteManifestFromServer').mockResolvedValue({
      version: 1, server: 'alpha', updated_at: '2026-05-02T00:00:00.000Z', skills: {}
    });
    const scan = vi.spyOn(transportModule, 'scanRemoteAgents');

    const manifests = await refreshStoredManifests(homeDir, { remote: true, now: '2026-05-02T00:00:00.000Z' });

    expect(manifests.map((manifest) => manifest.server)).toEqual(['alpha']);
    expect(remote.mock.calls.map(([server]) => server.name)).toEqual(['alpha']);
    expect(scan).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(join(getSyncPaths(homeDir).manifestsDir, 'retired.json'), 'utf8'))).toEqual(historical);
  });

  it('autoRefreshManifests warns instead of throwing when refresh fails', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

    await saveConfig(
      makeConfig({
        servers: {
          alpha: {}
        }
      }),
      homeDir
    );

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mkdir(getSyncPaths(homeDir).manifestsDir, { recursive: true });
    await writeFile(join(getSyncPaths(homeDir).manifestsDir, 'alpha.json'), '{broken-json\n', 'utf8');

    await expect(autoRefreshManifests(homeDir, true)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('WARNING: auto refresh failed:'));
  });

  it('loadTrackedManifests loads reconciled historical manifests for read-only observation but rejects never-known names', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

    await saveConfig(
      makeConfig({
        servers: {
          beta: {}
        }
      }),
      homeDir
    );

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: '11111111111111111111111111111111',
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'push',
          status: 'new'
        }
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {}
    });

    const manifests = await loadTrackedManifests(homeDir);

    expect(manifests).toEqual([
      expect.objectContaining({
        server: 'alpha',
        skills: {
          welcome: expect.objectContaining({ direction: 'skip', status: 'in-sync' })
        }
      }),
      expect.objectContaining({ server: 'beta', skills: {} })
    ]);
    await expect(loadTrackedManifests(homeDir, 'never-known')).rejects.toThrow(
      'E_REMOTE_NOT_FOUND: Remote not found: never-known'
    );
    await expect(loadTrackedManifests(homeDir, 'alpha')).resolves.toEqual([manifests[0]]);
  });

  it('loadTrackedManifests excludes index-mismatched manifests and legacy copies from read-only history', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);
    await saveConfig(makeConfig(), homeDir);
    const { manifestsDir } = getSyncPaths(homeDir);
    await mkdir(manifestsDir, { recursive: true });
    const legacy = '{"version":2,"server":"retired","skills":{}}\n';
    await writeFile(join(manifestsDir, 'retired.json'), '{"version":1,"server":"other","skills":{}}\n');
    await writeFile(join(manifestsDir, 'retired.legacy-v2.json'), legacy);
    await writeFile(join(manifestsDir, 'retired.json.bak'), '{"version":1,"server":"retired","skills":{}}\n');

    await expect(loadTrackedManifests(homeDir)).resolves.toEqual([]);
    await expect(loadTrackedManifests(homeDir, 'retired')).rejects.toThrow(
      'E_REMOTE_NOT_FOUND: Remote not found: retired'
    );
    expect(await readFile(join(manifestsDir, 'retired.legacy-v2.json'), 'utf8')).toBe(legacy);
  });

  it('loadTrackedManifests reads a canonical historical manifest for read-only preview exactly as stored', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);
    await saveConfig(makeConfig(), homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: '11111111111111111111111111111111',
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'push',
          status: 'new'
        }
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {}
    });

    const manifests = await loadTrackedManifests(homeDir);

    expect(manifests).toEqual([
      {
        version: 1,
        server: 'alpha',
        updated_at: '2026-05-01T00:00:00.000Z',
        skills: {
          welcome: {
            local_hash: '11111111111111111111111111111111',
            remote_hash: '11111111111111111111111111111111',
            recorded_hash: '11111111111111111111111111111111',
            direction: 'skip',
            status: 'in-sync'
          }
        }
      },
      {
        version: 1,
        server: 'beta',
        updated_at: '2026-05-02T00:00:00.000Z',
        skills: {}
      }
    ]);
  });

  it('loadTrackedManifests loads reconciled manifests for a selected server', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: '11111111111111111111111111111111',
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'push',
          status: 'new'
        }
      }
    });

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'beta',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {}
    });

    const manifests = await loadTrackedManifests(homeDir, 'alpha');

    expect(manifests).toEqual([
      {
        version: 1,
        server: 'alpha',
        updated_at: '2026-05-01T00:00:00.000Z',
        skills: {
          welcome: {
            local_hash: '11111111111111111111111111111111',
            remote_hash: '11111111111111111111111111111111',
            recorded_hash: '11111111111111111111111111111111',
            direction: 'skip',
            status: 'in-sync'
          }
        }
      }
    ]);
  });

  it('refreshStoredManifests rewrites stored manifests on remote-only refresh', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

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

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: '11111111111111111111111111111111',
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'push',
          status: 'new'
        }
      }
    });

    vi.spyOn(transportModule, 'refreshRemoteManifestFromServer').mockResolvedValue({
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-03T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: '11111111111111111111111111111111',
          remote_hash: '22222222222222222222222222222222',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'pull',
          status: 'remote-changed'
        }
      }
    });

    const manifests = await refreshStoredManifests(homeDir, {
      local: false,
      remote: true,
      now: '2026-05-03T00:00:00.000Z'
    });

    expect(manifests).toEqual([
      {
        version: 1,
        server: 'alpha',
        updated_at: '2026-05-03T00:00:00.000Z',
        skills: {
          welcome: {
            local_hash: '11111111111111111111111111111111',
            remote_hash: '22222222222222222222222222222222',
            recorded_hash: '11111111111111111111111111111111',
            direction: 'pull',
            status: 'remote-changed'
          }
        }
      }
    ]);

    await expect(loadTrackedManifests(homeDir, 'alpha')).resolves.toEqual(manifests);
  });

  it('refreshStoredManifests defaults to local refresh when both flags are explicitly false', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

    await saveConfig(
      makeConfig({
        servers: {
          alpha: {}
        }
      }),
      homeDir
    );

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: null,
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'pull',
          status: 'remote-changed'
        }
      }
    });

    const { skillsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');

    const updatedAt = '2026-05-05T00:00:00.000Z';
    const manifests = await refreshStoredManifests(homeDir, {
      local: false,
      remote: false,
      now: updatedAt
    });

    expect(manifests).toEqual([
      {
        version: 1,
        server: 'alpha',
        updated_at: updatedAt,
        skills: {
          welcome: {
            local_hash: expect.any(String),
            remote_hash: '11111111111111111111111111111111',
            recorded_hash: '11111111111111111111111111111111',
            direction: 'push',
            status: 'local-changed',
            local_presence: 'present'
          }
        }
      }
    ]);
    expect(manifests[0]?.skills.welcome.local_hash).not.toBeNull();
  });

  it('refreshStoredManifests targets a single server when requested', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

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

    const updatedAt = '2026-05-04T00:00:00.000Z';
    const manifests = await refreshStoredManifests(homeDir, { server: 'beta', now: updatedAt });

    expect(manifests.map((manifest) => manifest.server)).toEqual(['beta']);
    expect(manifests[0]?.updated_at).toBe(updatedAt);
    await expect(loadTrackedManifests(homeDir)).resolves.toEqual([
      {
        version: 1,
        server: 'alpha',
        updated_at: expect.any(String),
        skills: {}
      },
      {
        version: 1,
        server: 'beta',
        updated_at: updatedAt,
        skills: {
          welcome: {
            local_hash: expect.any(String),
            remote_hash: null,
            recorded_hash: null,
            direction: 'push',
            status: 'new'
          }
        }
      }
    ]);
  });

  it('autoRefreshManifests does nothing when disabled', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);
    await saveConfig(createDefaultConfig(), homeDir);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(autoRefreshManifests(homeDir, false)).resolves.toBeUndefined();
    await expect(listTrackedServers(homeDir)).resolves.toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('interprets local and remote refresh options consistently', () => {
    expect(shouldRefreshLocal({ local: true })).toBe(true);
    expect(shouldRefreshLocal({ remote: true })).toBe(false);
    expect(shouldRefreshLocal({ local: false, remote: false })).toBe(true);
    expect(shouldRefreshLocal({})).toBe(true);

    expect(shouldRefreshRemote({})).toBe(false);
    expect(shouldRefreshRemote({ local: true })).toBe(false);
    expect(shouldRefreshRemote({ remote: true })).toBe(true);
    expect(shouldRefreshRemote({ local: true, remote: true })).toBe(true);
  });

  it('interprets all option as both local and remote refresh', () => {
    expect(shouldRefreshLocal({ all: true })).toBe(true);
    expect(shouldRefreshRemote({ all: true })).toBe(true);
    expect(shouldRefreshLocal({ all: true, local: false })).toBe(true);
    expect(shouldRefreshRemote({ all: true, remote: false })).toBe(true);
  });

  it('refreshes both local and remote when all option is true', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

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

    const { skillsDir } = getSyncPaths(homeDir);
    await mkdir(join(skillsDir, 'welcome'), { recursive: true });
    await writeFile(join(skillsDir, 'welcome', 'SKILL.md'), '# welcome\n', 'utf8');

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: null,
          remote_hash: '11111111111111111111111111111111',
          recorded_hash: '11111111111111111111111111111111',
          direction: 'pull',
          status: 'new'
        }
      }
    });

    vi.spyOn(transportModule, 'refreshRemoteManifestFromServer').mockImplementation(
      async (_server, _runtime, manifest, updatedAt) => ({
        ...manifest,
        updated_at: updatedAt,
        skills: {
          ...manifest.skills,
          welcome: {
            ...manifest.skills.welcome,
            remote_hash: '22222222222222222222222222222222'
          }
        }
      })
    );

    const updatedAt = '2026-05-05T00:00:00.000Z';
    const manifests = await refreshStoredManifests(homeDir, {
      all: true,
      now: updatedAt
    });

    expect(manifests).toHaveLength(1);
    expect(manifests[0]?.skills.welcome.local_hash).not.toBeNull();
    expect(manifests[0]?.skills.welcome.remote_hash).toBe('22222222222222222222222222222222');
    expect(transportModule.refreshRemoteManifestFromServer).toHaveBeenCalled();
  });

  // Spec 2026-12-02 §5.3 (C5d): rows are classified like any other instead of forced to `pull`; `docs` has no local
  // content and a remote that moved past its baseline, which is a conflict, not a pull.
  it('rebuildRemoteManifestFromHashes uses real remote hashes as source of truth', () => {
    const manifest = createEmptyManifest('alpha', '2026-05-01T00:00:00.000Z');
    manifest.skills.docs = {
      local_hash: null,
      remote_hash: 'old-docs',
      recorded_hash: 'old-docs',
      direction: 'skip',
      status: 'in-sync'
    };
    manifest.skills.stale = {
      local_hash: null,
      remote_hash: 'stale-hash',
      recorded_hash: 'stale-hash',
      direction: 'skip',
      status: 'in-sync'
    };

    expect(
      rebuildRemoteManifestFromHashes(
        manifest,
        {
          docs: 'new-docs',
          welcome: 'new-welcome'
        },
        [],
        '2026-05-02T00:00:00.000Z'
      )
    ).toEqual({
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        docs: {
          local_hash: null,
          remote_hash: 'new-docs',
          recorded_hash: 'old-docs',
          direction: 'conflict',
          status: 'conflict'
        },
        stale: {
          local_hash: null,
          remote_hash: null,
          recorded_hash: 'stale-hash',
          direction: 'skip',
          status: 'missing-local'
        },
        welcome: {
          local_hash: null,
          remote_hash: 'new-welcome',
          recorded_hash: null,
          direction: 'pull',
          status: 'new'
        }
      }
    });
  });

  it('refreshStoredManifests rewrites a selected remote manifest from real remote hashes', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'syncskill-refresh-'));
    tempDirs.push(homeDir);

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

    await saveServerManifest(homeDir, {
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        stale: {
          local_hash: null,
          remote_hash: 'stale-hash',
          recorded_hash: 'stale-hash',
          direction: 'skip',
          status: 'in-sync'
        }
      }
    });

    vi.spyOn(transportModule, 'refreshRemoteManifestFromServer').mockResolvedValue({
      version: 1,
      server: 'alpha',
      updated_at: '2026-05-02T00:00:00.000Z',
      skills: {
        welcome: {
          local_hash: null,
          remote_hash: 'welcome-hash',
          recorded_hash: null,
          direction: 'pull',
          status: 'new'
        }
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

    const manifests = await refreshStoredManifests(homeDir, {
      local: false,
      remote: true,
      server: 'alpha'
    });

    expect(manifests).toEqual([
      {
        version: 1,
        server: 'alpha',
        updated_at: '2026-05-02T00:00:00.000Z',
        skills: {
          welcome: {
            local_hash: null,
            remote_hash: 'welcome-hash',
            recorded_hash: null,
            direction: 'pull',
            status: 'new'
          }
        }
      }
    ]);
    await expect(loadTrackedManifests(homeDir, 'alpha')).resolves.toEqual(manifests);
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
    await expect(loadReceiverBackupIfExists(homeDir, 'alpha')).resolves.toEqual(
      expect.objectContaining({
        updated_at: expect.any(String)
      })
    );
  });

  it('formats status and diff lines from reconciled manifest data', () => {
    const manifest = {
      version: 1 as const,
      server: 'alpha',
      updated_at: '2026-05-01T00:00:00.000Z',
      skills: {
        same: {
          local_hash: '111',
          remote_hash: '111',
          recorded_hash: '111',
          direction: 'skip' as const,
          status: 'in-sync' as const
        },
        pushy: {
          local_hash: '222',
          remote_hash: '111',
          recorded_hash: '111',
          direction: 'push' as const,
          status: 'local-changed' as const
        },
        pully: {
          local_hash: null,
          remote_hash: '333',
          recorded_hash: null,
          direction: 'pull' as const,
          status: 'new' as const
        }
      }
    };

    expect(formatStatusLines([manifest])).toEqual([
      'pully\talpha\tpull\tnew',
      'pushy\talpha\tpush\tlocal-changed',
      'same\talpha\tskip\tin-sync'
    ]);

    expect(formatDiffLines(manifest)).toEqual([
      'pully\tpull\t-\t333\t-',
      'pushy\tpush\t222\t111\t111'
    ]);
  });
});
