// tests/integration/doctor-cli.test.ts
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, readlink, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const promptState = vi.hoisted(() => ({ message: '' }));
vi.mock('@inquirer/prompts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inquirer/prompts')>();
  return { ...actual, confirm: async (options: { message: string }) => { promptState.message = options.message; return false; } };
});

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

  async function runDoctor(args: string[] = [], globalArgs: string[] = [], overrides: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number }> {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    delete env.SYNCSKILL_DIR;
    delete env.SYNCSKILL_CONFIG;
    try {
      const result = await execFileAsync(process.execPath, [cliPath, ...globalArgs, 'doctor', ...args], { env: { ...env, ...overrides } });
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
    expect(stdout).not.toContain('remote check');
  });

  it('renders unsafe doctor and preflight diagnostics only at the human output boundary', async () => {
    const unsafe = 'store\n\u001b\u007f\u0085\u202e\u2028\u{E0001}';
    const syncDir = join(testDir, unsafe);
    const skillsDir = join(syncDir, 'skills');
    const goodAgent = join(syncDir, 'agent');
    const badAgent = `agent-${unsafe}`;
    const badPath = join(syncDir, `missing-${unsafe}`);
    const escaped = String.raw`store\u000a\u001b\u007f\u0085\u202e\u2028\udb40\udc01`;
    const escapedAgent = `agent-store\\u000a\\u001b\\u007f\\u0085\\u202e\\u2028\\udb40\\udc01`;
    const bin = join(testDir, 'unsafe-output-bin');
    const sshSentinel = join(testDir, 'unsafe-output-ssh');
    await mkdir(goodAgent, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(skillsDir, 'not a directory', { mode: 0o600 });
    const configText = JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { valid: goodAgent, [badAgent]: badPath },
      links: {},
      servers: { alpha: { host: 'alpha.example.invalid' } },
      sources: {}
    });
    await writeFile(join(syncDir, 'config.json'), configText);
    await writeFile(join(bin, 'ssh'), '#!/bin/sh\nprintf called >> "$SSH_SENTINEL"\nexit 255\n', { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PATH: `${bin}:/usr/bin:/bin`, SSH_SENTINEL: sshSentinel };
    delete env.SYNCSKILL_DIR;
    delete env.SYNCSKILL_CONFIG;
    const run = async (args: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
      try {
        const result = await execFileAsync(process.execPath, [cliPath, '--sync-dir', syncDir, ...args], { env });
        return { stdout: result.stdout, stderr: result.stderr, code: 0 };
      } catch (error: unknown) {
        const execError = error as { stdout?: string; stderr?: string; code?: number };
        return { stdout: execError.stdout ?? '', stderr: execError.stderr ?? '', code: execError.code ?? 1 };
      }
    };

    const textDoctor = await run(['doctor']);
    const jsonDoctor = await run(['--json', 'doctor']);
    const fix = await run(['doctor', '--fix', '--dry-run', '--yes']);
    const textPush = await run(['push', 'alpha']);
    const jsonPush = await run(['--json', 'push', 'alpha']);
    const linkWrites = await Promise.all([
      run(['link', 'set', 'demo', 'valid']),
      run(['--json', 'link', 'set', 'demo', 'valid']),
      run(['link', 'add', 'demo', 'valid']),
      run(['--json', 'link', 'add', 'demo', 'valid'])
    ]);
    const jsonEvents = (result: { stdout: string }) => result.stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const doctorResult = jsonEvents(jsonDoctor).at(-1)! as { summary: { errors: Array<{ code: string; path: string; message: string }> } };
    const detail = 'could not be read; skill presence and on-disk links cannot be verified';
    const structuredFailures = [jsonPush, linkWrites[1]!, linkWrites[3]!].map((result) => jsonEvents(result).find((event) => event.type === 'error') as { code: string; message: string; suggestion?: string });

    expect([textDoctor.code, jsonDoctor.code, fix.code, textPush.code, jsonPush.code, ...linkWrites.map(({ code }) => code)]).toEqual([3, 3, 0, 3, 3, 3, 3, 3, 3]);
    const escapedSkillsDir = join(testDir, escaped, 'skills');
    const commands = ['push', 'link set', 'link add'];
    for (const [index, textFailure] of [textPush, linkWrites[0]!, linkWrites[2]!].entries()) {
      expect.soft(textFailure.stderr, commands[index]).toContain(`\`${commands[index]}\` did not run: the config has 1 error: ${escapedSkillsDir}: ${escapedSkillsDir} ${detail}`);
      expect.soft(textFailure.stderr, commands[index]).not.toContain(unsafe);
      expect.soft(structuredFailures[index], commands[index]).toMatchObject({
        code: 'E_CONFIG_UNHEALTHY',
        message: `\`${commands[index]}\` did not run: the config has 1 error: ${skillsDir}: ${skillsDir} ${detail}`
      });
      expect.soft(structuredFailures[index], commands[index]).not.toHaveProperty('suggestion');
    }
    expect(textDoctor.stdout).toContain(`Error: ${escapedSkillsDir}`);
    expect(textDoctor.stdout).toContain(`Warning: agents.${escapedAgent}`);
    expect(textDoctor.stdout).not.toContain(unsafe);
    expect(fix.stdout).toContain(`✓ Fixed agents.${escapedAgent}`);
    expect(fix.stdout).toContain(`⚠ ${escapedSkillsDir}`);
    expect(fix.stdout).not.toContain('Doctor did not check remotes');
    expect(doctorResult.summary.errors).toContainEqual(expect.objectContaining({
      code: 'MANAGED_SKILLS_UNREADABLE', path: skillsDir,
      message: `${skillsDir} ${detail}`
    }));
    expect(await readFile(join(syncDir, 'config.json'), 'utf8')).toBe(configText);
    await expect(readFile(sshSentinel)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses the diagnostic renderer for interactive repair confirmation and skipped paths', async () => {
    const unsafe = 'agent\n\u001b\u007f\u0085\u202e\u2028\u{E0001}';
    const escaped = String.raw`agent\u000a\u001b\u007f\u0085\u202e\u2028\udb40\udc01`;
    const agentDir = join(homeDir, 'valid-agent');
    await mkdir(agentDir, { recursive: true });
    const configText = JSON.stringify({
      version: 1,
      conflict_resolution: 'manual',
      agents: { valid: agentDir, [unsafe]: join(homeDir, 'missing-agent') },
      links: {},
      servers: {},
      sources: {}
    });
    await writeFile(configFile, configText);
    promptState.message = '';
    const configModule = await import('../../src/config/config.js');
    const originalIsTTY = process.stdout.isTTY;
    const envKeys = ['SYNCSKILL_DIR', 'SYNCSKILL_CONFIG', 'SYNCSKILL_JSON', 'SYNCSKILL_NO_INTERACTIVE', 'HOME', 'USERPROFILE'] as const;
    const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    let text = '';
    for (const key of envKeys) delete process.env[key];
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, writable: true });
    try {
      const { createProgram } = await import('../../src/index.js');
      await createProgram(homeDir).parseAsync(['node', 'syncskill', 'doctor', '--fix'], { from: 'node' });
      text = output.mock.calls.flat().join('\n');
    } finally {
      configModule.setSyncDirOverride(undefined);
      configModule.setAgentContainmentBoundary(undefined);
      for (const key of envKeys) {
        const value = originalEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      output.mockRestore();
      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, writable: true });
    }
    expect(promptState.message).toBe(`Remove "${escaped}" from agents?`);
    expect(text).toContain(`⊘ Skipped agents.${escaped}`);
    expect(text).not.toContain(unsafe);
    expect(await readFile(configFile, 'utf8')).toBe(configText);
  });

  it('guides remote checks in the selected config without running them or changing JSON, config, or repair behavior', async () => {
    const relocated = join(testDir, 'relocated');
    const relocatedConfig = join(relocated, 'config.json');
    const bin = join(testDir, 'bin');
    const sentinel = join(testDir, 'ssh-invoked');
    await mkdir(relocated);
    await mkdir(bin);
    await writeFile(join(bin, 'ssh'), '#!/bin/sh\nprintf called >> "$SSH_SENTINEL"\nexit 255\n', { mode: 0o755 });
    const args = ['--config', relocatedConfig];
    const env = { PATH: `${bin}:/usr/bin:/bin`, SSH_SENTINEL: sentinel };
    const config = { version: 1, agents: {}, links: {}, sources: {} };
    await writeFile(relocatedConfig, JSON.stringify({ ...config, servers: { alpha: { host: 'alpha.example.invalid' } } }));
    const healthy = await runDoctor([], args, env);
    expect(healthy.code).toBe(0);
    expect(healthy.stdout).toContain('No issues found');
    expect(healthy.stdout).toMatch(/Doctor did not check remotes.*syncskill remote check.*same config selection/);
    const dryRun = await runDoctor(['--dry-run'], args, env);
    expect(dryRun.stdout).toContain('Doctor did not check remotes');

    const name = 'a\n\u001b\u007f\u0085"\\\u202e\u2028\u{E0001}';
    const rawPath = `servers.${name}.skills.include`;
    const escapedPath = String.raw`servers.a\u000a\u001b\u007f\u0085"\\u202e\u2028\udb40\udc01.skills.include`;
    const bytes = JSON.stringify({ ...config, servers: { [name]: { host: 'alpha.example.invalid', skills: { include: [name] } } } });
    await writeFile(relocatedConfig, bytes);
    const warning = await runDoctor([], args, env);
    const fixed = await runDoctor(['--fix', '--yes'], args, env);
    const json = await runDoctor(['--json'], args, env);
    expect([warning.code, fixed.code, json.code]).toEqual([0, 0, 0]);
    expect(warning.stdout).toContain(`Warning: ${escapedPath}`);
    expect(warning.stdout).toContain('Doctor did not check remotes');
    expect(fixed.stdout).toContain(`⚠ ${escapedPath}`);
    expect(fixed.stdout).not.toContain('remote check');
    for (const output of [warning.stdout, fixed.stdout]) {
      expect(output).not.toMatch(/[\u001b\u007f\u0085\u202e\u2028\u{E0001}]/u);
      expect(output).not.toContain(rawPath);
    }
    expect(json.stdout.trim().split('\n').map((line) => JSON.parse(line))).toEqual([expect.objectContaining({
      type: 'result', command: 'doctor', ok: true,
      // #626: a control-bearing include entry is rejected at the include boundary (raw in JSON), not resolved as missing.
      summary: { errors: [], warnings: [expect.objectContaining({
        path: rawPath, code: 'SKILL_NAME_EXCLUDED', severity: 'warning',
        message: expect.stringContaining(`Include entry "${name}" is not a valid skill name`)
      })], fixed: [], skipped: [] }
    })]);
    expect(json.stdout).not.toContain('remote check');
    expect(await readFile(relocatedConfig, 'utf8')).toBe(bytes);

    await writeFile(relocatedConfig, JSON.stringify({ ...config, agents: { claude: join(relocated, 'agent'), invalid: join(relocated, 'missing') }, servers: { bad: null, invalid: {} } }));
    const invalid = await runDoctor([], args, env);
    expect(invalid.stdout).not.toContain('remote check');
    expect(invalid.code).toBe(3);

    await mkdir(join(relocated, 'agent'));
    await writeFile(relocatedConfig, JSON.stringify({ ...JSON.parse(bytes), agents: { claude: join(relocated, 'agent'), invalid: join(relocated, 'missing') } }));
    const withOtherFixes = await runDoctor(['--fix', '--dry-run', '--yes'], args, env);
    expect(withOtherFixes.stdout).toContain('Manual issues requiring user attention');
    expect(withOtherFixes.stdout).toContain(`⚠ ${escapedPath}`);
    expect(withOtherFixes.stdout).not.toContain('Doctor did not check remotes');
    await expect(readFile(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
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
