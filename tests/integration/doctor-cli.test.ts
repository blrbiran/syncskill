// tests/integration/doctor-cli.test.ts
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, readlink, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const execFileAsync = promisify(execFile);

describe('syncskill doctor', () => {
  const testDir = join(tmpdir(), `doctor-cli-test-${Date.now()}`);
  const homeDir = join(testDir, 'home');
  const syncDir = join(homeDir, '.syncskill');
  const skillsDir = join(syncDir, 'skills');
  const configFile = join(syncDir, 'config.json');
  const cliPath = join(process.cwd(), 'dist', 'index.js');

  beforeEach(async () => {
    await mkdir(skillsDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  async function runDoctor(args: string[] = []): Promise<{ stdout: string; stderr: string; code: number }> {
    try {
      const result = await execFileAsync('node', [cliPath, 'doctor', ...args], {
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }
      });
      return { stdout: result.stdout, stderr: result.stderr, code: 0 };
    } catch (error: unknown) {
      const execError = error as { stdout: string; stderr: string; code: number };
      return { stdout: execError.stdout || '', stderr: execError.stderr || '', code: execError.code || 1 };
    }
  }

  it('reports healthy config', async () => {
    const agentDir = join(homeDir, '.claude', 'skills');
    await mkdir(agentDir, { recursive: true });

    const config = {
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: agentDir },
      links: {},
      servers: {},
      sources: {}
    };
    await writeFile(configFile, JSON.stringify(config, null, 2));

    // Create empty skills registry for healthy state
    const registryFile = join(syncDir, 'skills-registry.json');
    await writeFile(registryFile, JSON.stringify({ version: 1, skills: {} }));

    const { stdout, code } = await runDoctor();

    expect(code).toBe(0);
    expect(stdout).toContain('No issues found');
  });

  it('emits one documented result line under --json (#491)', async () => {
    const agentDir = join(homeDir, '.claude', 'skills');
    await mkdir(agentDir, { recursive: true });

    await writeFile(configFile, JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: agentDir },
      links: {},
      servers: {},
      sources: {}
    }));

    const { stdout, code } = await runDoctor(['--json']);

    expect(code).toBe(0);
    const lines = stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]) as { type: string; command: string; ok: boolean; summary: Record<string, unknown> };
    expect(event.type).toBe('result');
    expect(event.command).toBe('doctor');
    expect(event.ok).toBe(true);
    expect(event.summary).toEqual({ errors: [], warnings: [], fixed: [], skipped: [] });
    expect(event.summary).not.toHaveProperty('agents');
    expect(event.summary).not.toHaveProperty('sources');
  });

  it('keeps the exit status when --json finds an error (#491)', async () => {
    await writeFile(configFile, JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: join(homeDir, 'nonexistent') },
      links: {},
      servers: {},
      sources: {}
    }));

    const { stdout, code } = await runDoctor(['--json']);

    // Spec §11.3: doctor finding an error-level problem without --fix is the config exit code.
    expect(code).toBe(3);
    const lines = stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]) as { ok: boolean; summary: { errors: Array<{ code: string }> } };
    expect(event.ok).toBe(false);
    expect(event.summary.errors[0].code).toBe('NO_VALID_AGENTS');
  });

  it('exits with the config exit code when doctor finds errors in text mode', async () => {
    await writeFile(configFile, JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: { claude: join(homeDir, 'nonexistent') },
      links: {}, servers: {}, sources: {}
    }));

    const { stdout, code } = await runDoctor();

    expect(code).toBe(3);
    expect(stdout).toContain('✗ Error');
  });

  it('exits with the config exit code when the config it diagnoses is corrupt', async () => {
    await writeFile(configFile, '{"version":1,"agents":{');

    const { stderr, code } = await runDoctor();

    expect(code).toBe(3);
    expect(stderr).toContain('E_CONFIG_CORRUPT');
  });

  it('keeps a dangling managed link while a source is unreadable (#486)', async () => {
    const agentDir = join(homeDir, '.claude', 'skills');
    await mkdir(agentDir, { recursive: true });
    const source = join(testDir, 'offline');
    const target = join(source, 'demo');
    const link = join(agentDir, 'demo');
    await symlink(target, link, 'dir');
    await writeFile(configFile, JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: { claude: agentDir },
      links: { demo: ['claude'] }, servers: {}, sources: { offline: { type: 'local', path: source } }
    }));
    for (let pass = 0; pass < 2; pass++) {
      const report = await runDoctor(['--fix', '--yes']);
      expect(report.stdout).toContain('offline');
      expect(await readlink(link)).toBe(target);
      const saved = JSON.parse(await readFile(configFile, 'utf8'));
      expect(saved.links).toEqual({ demo: ['claude'] });
      expect(saved.sources).toHaveProperty('offline');
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    { mode: 0o000, label: 'neither listable nor traversable' },
    { mode: 0o111, label: 'traversable but not listable' },
    { mode: 0o444, label: 'listable but not traversable' },
    { mode: undefined, label: 'a symlink to an unavailable directory' }
  ])(
    'preserves managed links when the skills directory is $label (#486)',
    async ({ mode }) => {
      const agentDir = join(homeDir, '.claude', 'skills');
      const target = join(skillsDir, 'demo');
      const link = join(agentDir, 'demo');
      await mkdir(agentDir, { recursive: true });
      if (mode === undefined) {
        await rmdir(skillsDir);
        await symlink(join(testDir, 'offline'), skillsDir, 'dir');
      } else {
        await mkdir(target);
        await writeFile(join(target, 'SKILL.md'), '# demo');
        await chmod(skillsDir, mode);
      }
      await symlink(target, link, 'dir');
      const before = JSON.stringify({
        version: 1, conflict_resolution: 'manual', agents: { claude: agentDir },
        links: { demo: ['claude'] }, servers: {}, sources: {}
      });
      await writeFile(configFile, before);

      try {
        const report = await runDoctor(['--fix', '--yes']);
        expect(report.code, report.stderr).toBe(0);
        await expect(readFile(configFile, 'utf8')).resolves.toBe(before);
        await expect(readlink(link)).resolves.toBe(target);
        expect(report.stdout).toContain(`${skillsDir} could not be read`);

        const diagnosis = await runDoctor(['--json']);
        expect(diagnosis.code, diagnosis.stderr).toBe(3);
        expect(JSON.parse(diagnosis.stdout)).toMatchObject({
          summary: { errors: [{ code: 'MANAGED_SKILLS_UNREADABLE', path: skillsDir }], warnings: [] }
        });
      } finally {
        if (mode !== undefined) await chmod(skillsDir, 0o755);
      }
    }
  );

  it.skipIf(process.platform === 'win32')('repairs a dangling link when the managed skills directory is absent (#486)', async () => {
    const agentDir = join(homeDir, '.claude', 'skills');
    const link = join(agentDir, 'demo');
    await mkdir(agentDir, { recursive: true });
    await rmdir(skillsDir);
    await symlink(join(skillsDir, 'demo'), link, 'dir');
    await writeFile(configFile, JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: { claude: agentDir },
      links: { demo: ['claude'] }, servers: {}, sources: {}
    }));

    const report = await runDoctor(['--fix', '--yes']);
    expect(report.code, report.stderr).toBe(0);
    await expect(readlink(link)).rejects.toHaveProperty('code', 'ENOENT');
    expect(JSON.parse(await readFile(configFile, 'utf8')).links).toEqual({});
  });

  it('reports missing skill warning', async () => {
    const agentDir = join(homeDir, '.claude', 'skills');
    await mkdir(agentDir, { recursive: true });

    const config = {
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: agentDir },
      links: { 'missing-skill': ['claude'] },
      servers: {},
      sources: {}
    };
    await writeFile(configFile, JSON.stringify(config, null, 2));

    const { stdout, code } = await runDoctor();

    expect(code).toBe(0);
    expect(stdout).toContain('Warning');
    expect(stdout).toContain('missing-skill');
  });

  it('keeps an unverified skill link under doctor --fix -y (#486)', async () => {
    const { createProgram } = await import('../../src/index.js');
    const agentDir = join(homeDir, '.claude', 'skills');
    await mkdir(agentDir, { recursive: true });
    await writeFile(configFile, JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: agentDir },
      links: { 'src-skill': ['claude'] },
      servers: {},
      sources: { bad: { type: 'local', path: 'nope' } }
    }));

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'doctor', '--fix', '-y']);

    const repaired = JSON.parse(await readFile(configFile, 'utf8'));
    expect(repaired.links['src-skill']).toEqual(['claude']);
  });

  it('keeps an existing unmanaged agent link under doctor --fix -y (#486)', async () => {
    const { createProgram } = await import('../../src/index.js');
    const agentDir = join(homeDir, '.claude', 'skills');
    const externalSkill = join(testDir, 'external-skill');
    await mkdir(agentDir, { recursive: true });
    await mkdir(externalSkill, { recursive: true });
    await writeFile(join(externalSkill, 'SKILL.md'), '# external skill');
    await symlink(externalSkill, join(agentDir, 'src-skill'));
    await writeFile(configFile, JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: agentDir },
      links: { 'src-skill': ['claude'] },
      servers: {},
      sources: {}
    }));

    await createProgram(homeDir).parseAsync(['node', 'syncskill', 'doctor', '--fix', '-y']);

    const repaired = JSON.parse(await readFile(configFile, 'utf8'));
    expect(repaired.links['src-skill']).toEqual(['claude']);
    await expect(readFile(join(agentDir, 'src-skill', 'SKILL.md'), 'utf8')).resolves.toBe('# external skill');
  });

  it('rejects removed rebuild-registry flag', async () => {
    const { stderr, code } = await runDoctor(['--rebuild-registry']);

    expect(code).not.toBe(0);
    expect(stderr).toContain("unknown option '--rebuild-registry'");
  });

  it('does not treat duplicate agent directories as auto-fixable under --fix -y', async () => {
    const claudeDir = join(homeDir, '.claude', 'skills');
    const codexRoot = join(homeDir, '.codex');
    const codexDir = join(codexRoot, 'skills');
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexRoot, { recursive: true });
    await symlink(claudeDir, codexDir);

    const config = {
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: claudeDir, codex: codexDir },
      links: {},
      servers: {},
      sources: {}
    };
    await writeFile(configFile, JSON.stringify(config, null, 2));

    const before = await readFile(configFile, 'utf8');
    const { stdout, code } = await runDoctor(['--fix', '-y']);
    const after = await readFile(configFile, 'utf8');

    expect(code).toBe(0);
    expect(stdout).toContain('Found 0 auto-fixable issues');
    expect(stdout).toContain('Remaining manual issues:');
    expect(stdout).toContain('agents.codex');
    expect(stdout).toContain('same underlying directory');
    expect(stdout).toContain('No auto-fixable issues were applied.');
    expect(stdout).not.toContain('✓ Fixed agents.codex');
    expect(after).toBe(before);
  });

  it('removes hidden non-skill link entries under --fix -y', async () => {
    const claudeDir = join(homeDir, '.claude', 'skills');
    await mkdir(join(claudeDir, '.curator_backups'), { recursive: true });
    await mkdir(join(skillsDir, '.curator_backups'), { recursive: true });
    await mkdir(join(skillsDir, 'real-skill'), { recursive: true });
    await writeFile(join(skillsDir, 'real-skill', 'SKILL.md'), '# real');

    const config = {
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: claudeDir },
      links: { '.curator_backups': ['claude'], 'real-skill': ['claude'] },
      servers: {},
      sources: {}
    };
    await writeFile(configFile, JSON.stringify(config, null, 2));

    const { stdout, code } = await runDoctor(['--fix', '-y']);
    const after = JSON.parse(await readFile(configFile, 'utf8')) as { links: Record<string, string[]> };

    expect(code).toBe(0);
    expect(stdout).toContain('✓ Fixed links..curator_backups');
    expect(after.links).toEqual({ 'real-skill': ['claude'] });
  });

  describe('auto-check integration', () => {
    it('warns when running link with config issues', async () => {
      const agentDir = join(homeDir, '.claude', 'skills');
      await mkdir(agentDir, { recursive: true });

      const config = {
        version: 1,
        conflict_resolution: 'manual',
        agents: { claude: agentDir },
        links: { 'missing-skill': ['claude'] },
        servers: {},
        sources: {}
      };
      await writeFile(configFile, JSON.stringify(config, null, 2));

      const { stderr } = await execFileAsync('node', [cliPath, 'link', 'list'], {
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }
      });
      expect(stderr).toContain('Config has');
      expect(stderr).toContain('syncskill doctor');
    });

    it('blocks when no valid agents', async () => {
      const config = {
        version: 1,
        conflict_resolution: 'manual',
        agents: { claude: join(homeDir, 'nonexistent') },
        links: {},
        servers: {},
        sources: {}
      };
      await writeFile(configFile, JSON.stringify(config, null, 2));

      try {
        await execFileAsync('node', [cliPath, 'link', 'build'], {
          env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }
        });
        expect.fail('Should have thrown');
      } catch (e: unknown) {
        const err = e as { code?: number; stderr?: string };
        expect(err.code).not.toBe(0);
        expect(err.stderr).toContain('doctor --fix');
      }
    });
  });

  it('keeps recovery commands usable while blocking writes for a dangling link (#533)', async () => {
    const agentDir = join(homeDir, '.claude', 'skills');
    await mkdir(agentDir, { recursive: true });
    // #626: a dangling link into syncskill's own store is the one that blocks; a foreign one is a warning (test below).
    await symlink(join(skillsDir, 'demo'), join(agentDir, 'demo'));
    await mkdir(join(syncDir, 'manifests'), { recursive: true });
    await writeFile(configFile, JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: agentDir },
      links: { demo: ['claude'] },
      servers: { lab: { host: 'lab.example.invalid', remote_agents: { claude: '~/.claude/skills' }, skills: { include: ['demo'] } } },
      sources: {}
    }));
    await writeFile(join(syncDir, 'manifests', 'lab.json'), JSON.stringify({
      version: 1,
      server: 'lab',
      updated_at: '2026-11-28T00:00:00.000Z',
      skills: { demo: { local_hash: null, remote_hash: 'abc', recorded_hash: null, direction: 'pull', status: 'remote-changed' } }
    }));

    const runCli = async (args: string[], extraEnv: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number }> => {
      try {
        const result = await execFileAsync(process.execPath, [cliPath, ...args], {
          env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ...extraEnv }
        });
        return { stdout: result.stdout, stderr: result.stderr, code: 0 };
      } catch (error: unknown) {
        const execError = error as { stdout: string; stderr: string; code: number };
        return { stdout: execError.stdout || '', stderr: execError.stderr || '', code: execError.code || 1 };
      }
    };

    const jsonStatus = await runCli(['--json', 'status']);
    expect(jsonStatus.code).toBe(0);
    const statusEvents = jsonStatus.stdout.trim().split('\n').map((line) => JSON.parse(line));
    expect(statusEvents).toMatchObject([{ type: 'warning', code: 'W_CONFIG_ISSUES' }, { type: 'result', ok: true }]);

    for (const args of [['scan'], ['scan', '--dry-run'], ['update']]) {
      const result = await runCli(args);
      expect(result.code, args.join(' ')).toBe(0);
    }

    const jsonLinks = await runCli(['--json', 'link', 'list']);
    expect(jsonLinks.code).toBe(0);
    const linkEvents = jsonLinks.stdout.trim().split('\n').map((line) => JSON.parse(line));
    expect(linkEvents).toMatchObject([{ type: 'warning', code: 'W_CONFIG_ISSUES' }, { type: 'result', ok: true }]);

    const textStatus = await runCli(['status']);
    expect(textStatus.code).toBe(0);
    expect(textStatus.stdout.trim()).not.toBe('');
    expect(textStatus.stdout).toContain('demo\tlab');

    const push = await runCli(['push', 'lab']);
    expect(push.code).toBe(3);
    expect(push.stderr).toContain('doctor --fix');

    // #533/#626: a refused command under --json used to print 0 bytes; it now answers the error envelope.
    const jsonPush = await runCli(['--json', 'push', 'lab']);
    expect(jsonPush.code).toBe(3);
    const events = jsonPush.stdout.trim().split('\n').map((line) => JSON.parse(line) as { type: string; ok?: boolean; code?: string; message?: string });
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: false, summary: { error: 'E_CONFIG_UNHEALTHY' } });
    expect(events.find((event) => event.type === 'error')).toMatchObject({ code: 'E_CONFIG_UNHEALTHY', message: expect.stringContaining('agents.claude/demo') });

    // Read-only remote commands are not writes: they run on an unhealthy config.
    const include = await runCli(['--json', 'remote', 'include', 'list', 'lab']);
    expect(include.code).toBe(0);
    expect(JSON.parse(include.stdout.trim().split('\n').at(-1)!)).toMatchObject({ type: 'result', ok: true });
    // remote check gets past the gate to its own (fake, unreachable) ssh: exit 5, not the config's exit 3.
    const bin = join(testDir, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'ssh'), '#!/bin/sh\necho "ssh: connect to host lab.example.invalid port 22: Connection refused" >&2\nexit 255\n');
    await chmod(join(bin, 'ssh'), 0o755);
    const check = await runCli(['--json', 'remote', 'check', 'lab'], { PATH: `${bin}:/usr/bin:/bin` });
    expect(check.code).toBe(5);
    expect(check.stdout).toContain('"E_REMOTE_TRANSPORT"');
    expect(check.stdout).not.toContain('E_CONFIG_UNHEALTHY');
  }, 60_000);

  // #626 criterion 2 / #533 residual: the tester's ~/.claude/skills held links into deleted test sync dirs
  // (/tmp/ss-del.*). syncskill never made them, yet they stopped push/link with exit 3, and doctor showed neither the
  // target nor how to clean up.
  it('does not block on a dangling link syncskill did not make, and doctor names its target and the rm (#626)', async () => {
    const agentDir = join(homeDir, '.claude', 'skills');
    await mkdir(agentDir, { recursive: true });
    await mkdir(join(skillsDir, 'demo'), { recursive: true });
    await writeFile(join(skillsDir, 'demo', 'SKILL.md'), '# demo\n');
    const leftover = join(testDir, 'ss-del.qeAOZm', 'skills', 'demo');
    await symlink(leftover, join(agentDir, 'demo'));
    await writeFile(configFile, JSON.stringify({
      version: 1, conflict_resolution: 'manual', agents: { claude: agentDir }, links: { demo: ['claude'] }, servers: {}, sources: {}
    }));

    const doctor = await runDoctor();
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain(`${join(agentDir, 'demo')} points at ${leftover}, which does not exist`);
    expect(doctor.stdout).toContain('syncskill did not create this link');
    expect(doctor.stdout).toContain(`Fix: rm ${join(agentDir, 'demo')}`);

    // profile set is a config write behind the preflight gate, and touches no link.
    let profile: { code: number; stdout: string };
    try {
      const result = await execFileAsync('node', [cliPath, '--json', 'profile', 'set', 'p1', 'demo'], { env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir } });
      profile = { code: 0, stdout: result.stdout };
    } catch (error: unknown) {
      const execError = error as { stdout: string; code: number };
      profile = { code: execError.code || 1, stdout: execError.stdout || '' };
    }
    expect(profile.code, profile.stdout).toBe(0);
    expect(JSON.parse(await readFile(configFile, 'utf8')).profiles).toEqual({ p1: ['demo'] });

    // doctor --fix never deletes a link it did not make.
    const fix = await runDoctor(['--fix', '--yes']);
    expect(fix.code).toBe(0);
    expect(await readlink(join(agentDir, 'demo'))).toBe(leftover);
  }, 30_000);

  it.each([
    [['link', 'set', 'demo', 'claude']],
    [['link', 'add', 'demo', 'claude']]
  ])('blocks %j before writing when config diagnosis cannot proceed', async (args) => {
    const invalidAgentDir = join(homeDir, 'missing-agent', 'skills');
    await writeFile(configFile, JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { claude: invalidAgentDir },
      links: {},
      servers: {},
      sources: {}
    }));
    const before = await readFile(configFile, 'utf8');

    let code = 0;
    let stderr = '';
    try {
      await execFileAsync('node', [cliPath, ...args], {
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }
      });
    } catch (error: unknown) {
      const execError = error as { stderr?: string; code?: number };
      code = execError.code ?? 1;
      stderr = execError.stderr ?? '';
    }

    expect(code).toBe(3);
    expect(stderr).toContain('doctor --fix');
    await expect(readFile(configFile, 'utf8')).resolves.toBe(before);
  });
});
