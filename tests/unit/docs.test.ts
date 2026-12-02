import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('ship-readiness docs', () => {
  // #518: node_bin names a path on the remote host. An example the local shell expands (`"$HOME/…"`, a bare `~/…`)
  // stores the local home, which the remote does not have.
  it.each(['README.md', 'docs/usage-guide.md', 'docs/config-guide.md'])('%s never shows a --node-bin the local shell expands', async (file) => {
    const text = await readFile(join(rootDir, file), 'utf8');
    const values = [...text.matchAll(/--node-bin\s+(\S+)/g)].map((match) => match[1]!).filter((value) => !value.startsWith('<'));

    expect(values.length).toBeGreaterThan(0);
    for (const value of values) expect(value).toMatch(/^(?:'[^'$]*'|\/[^$~'"`]*)[`.]*$/);
  });

  it.each(['Verification', 'Docs'])('README has exactly one %s section', async (heading) => {
    const readme = await readFile(join(rootDir, 'README.md'), 'utf8');
    const headings = readme.split(/\r?\n/).filter((line) => line.trimEnd() === `## ${heading}`);

    expect(headings).toHaveLength(1);
  });

  it('top-level docs exist and link the expected entrypoints', async () => {
    const [readme, docsReadme, configGuide, usageGuide, designGuide, skillDoc] = await Promise.all([
      readFile(join(rootDir, 'README.md'), 'utf8'),
      readFile(join(rootDir, 'docs', 'README.md'), 'utf8'),
      readFile(join(rootDir, 'docs', 'config-guide.md'), 'utf8'),
      readFile(join(rootDir, 'docs', 'usage-guide.md'), 'utf8'),
      readFile(join(rootDir, 'docs', 'design-guide.md'), 'utf8'),
      readFile(join(rootDir, 'skills', 'syncskill', 'SKILL.md'), 'utf8')
    ]);

    expect(readme).toContain('# syncskill');
    expect(readme).toContain('## Install from source');
    expect(readme).toContain('npm link');
    expect(readme).toContain('syncskill --help');
    expect(readme).toContain('node dist/index.js --help');
    expect(readme).toContain('docs/config-guide.md');
    expect(readme).toContain('docs/usage-guide.md');
    expect(readme).toContain('docs/design-guide.md');
    expect(readme).toContain('syncskill init');
    expect(readme).toContain('push');
    expect(readme).toContain('pull');
    expect(readme).toContain('sync');
    expect(readme).toContain('remote list');
    expect(readme).toContain('refresh --remote <server>');
    expect(readme).toContain('--json');
    expect(readme).toContain('--no-interactive');
    expect(readme).toContain('--yes-destructive');
    expect(readme).toContain('Show install help with no target');
    expect(readme).toContain('--remote-repo');
    expect(readme).toContain('--node-bin <path>');
    expect(readme).toContain('node_bin');
    expect(readme).toContain('nvm, fnm, or volta');
    expect(readme).toContain('optional `remote_repo`');
    expect(readme).toContain('SYNCSKILL_STRICT=1');
    expect(readme).toContain('SYNCSKILL_PULL_BACKUP');
    expect(readme).toContain('--on-remote-deletion');
    expect(readme).toContain('link set');
    expect(readme).toContain('link build');
    expect(readme).toContain('syncskill install <url-or-path> [--path <dir>] [--type <type>]');
    expect(readme).toContain('repo-relative skills subdirectory inside the source checkout');
    expect(readme).toContain('`--skill-subdir` is an alias for `--path`');
    expect(readme).toContain('Repeated installs from the same git or HTTP source reuse the existing source entry');
    expect(readme).toContain('syncskill restore <skill>');
    expect(readme).toContain('latest pre-pull backup');
    expect(readme).toContain('pre-restore snapshot');
    expect(readme).toContain('The shared local target `agents` maps to `~/.agents/skills/`.');
    expect(readme).toContain('Default local linking may use `agents` plus detected `private_agents`, so output can look like `Linked to: agents, claude`.');
    expect(readme).toContain('syncskill link remove welcome agents');
    expect(readme).toContain('If multiple configured agents resolve to the same underlying skills directory, `syncskill doctor` warns instead of assuming they are independent.');
    expect(readme).toContain('`syncskill doctor --fix` does not auto-remove duplicate-directory agent mappings.');
    expect(readme).toContain('Auto-repair all auto-fixable issues');
    expect(readme).toContain('syncskill inject --profile');
    expect(readme).toContain('syncskill profile set');

    expect(docsReadme).toContain('syncskill link build');
    expect(docsReadme).toContain('remove stale symlinks');
    expect(docsReadme).toContain('Remote Lifecycle Workflow');
    expect(docsReadme).toContain('receivers/<server>.json');
    expect(docsReadme).toContain('syncskill install` with no target shows help');
    expect(docsReadme).toContain('already-installed reporting');
    expect(docsReadme).toContain('--on-remote-deletion');
    expect(docsReadme).toContain('SYNCSKILL_PULL_BACKUP');
    expect(docsReadme).toContain('restore <skill>');
    expect(docsReadme).toContain('pre-restore');
    expect(docsReadme).toContain('The shared local target `agents` resolves to `~/.agents/skills/` and appears in realized link status output');
    expect(docsReadme).toContain('Duplicate underlying agent directories are warned by `syncskill doctor` and are not auto-fixed.');

    expect(configGuide).toContain('# Configuration Guide');
    expect(configGuide).toContain('version');
    expect(configGuide).toContain('conflict_resolution');
    expect(configGuide).toContain('agents');
    expect(configGuide).toContain('links');
    expect(configGuide).toContain('servers');
    expect(configGuide).toContain('sources');
    expect(configGuide).toContain('config.json');
    expect(configGuide).toContain('receivers/');
    expect(configGuide).toContain('remote show <name>');
    expect(configGuide).toContain('refresh --remote <server>');
    expect(configGuide).toContain('remote_agents');
    expect(configGuide).toContain('remote_repo');
    expect(configGuide).toContain('node_bin');
    expect(configGuide).toContain('non-interactive SSH `PATH`');
    expect(configGuide).toContain("--node-bin '~/.nvm/versions/node/v22.23.4/bin/node'");
    expect(configGuide).toContain('http_baselines');
    expect(configGuide).not.toContain('"ignored": {');
    expect(configGuide).toContain('config.sources[*].ignore[]');
    expect(configGuide).toContain('`config.sources[*].path` stores the relative source-root subdirectory currently managed for that source.');
    expect(configGuide).toContain('SYNCSKILL_STRICT');
    expect(configGuide).toContain('SYNCSKILL_PULL_BACKUP');
    expect(configGuide).toContain('relative subdirectory within the local source root pointed to by `url`');
    expect(configGuide).toContain('"url": "~/dev/skills"');
    expect(configGuide).not.toContain('"path": "/Users/alice/dev/skills"');
    expect(configGuide).toContain('npm link');
    expect(configGuide).toContain('pre-restore');
    expect(configGuide).toContain('forced_conflict');
    expect(configGuide).toContain('The special target name `agents` means the shared `~/.agents/skills/` directory.');
    expect(configGuide).toContain('Unlike named entries under `config.agents`, `"agents"` does not need its own `config.agents.agents` mapping.');
    expect(configGuide).toContain('`private_agents` lists agents that still need dedicated per-agent links in addition to the shared target.');
    expect(configGuide).toContain('For example, `"welcome": ["agents", "claude"]` links the skill into the shared directory and also into Claude\'s private skills directory.');
    expect(configGuide).toContain('If two entries under `config.agents` resolve to the same canonical directory, `syncskill doctor` reports `AGENT_PATH_DUPLICATE`.');
    expect(configGuide).toContain('`syncskill doctor --fix` does not automatically remove duplicate-directory agent mappings.');

    expect(usageGuide).toContain('# Usage Guide');
    expect(usageGuide).toContain('syncskill init');
    expect(usageGuide).toContain('syncskill status');
    expect(usageGuide).toContain('syncskill diff alpha');
    expect(usageGuide).toContain('syncskill refresh alpha');
    expect(usageGuide).toContain('syncskill remote list');
    expect(usageGuide).toContain('syncskill remote show alpha');
    expect(usageGuide).toContain("--node-bin '~/.nvm/versions/node/v22.23.4/bin/node'");
    expect(usageGuide).toContain('syncskill refresh --remote alpha');
    expect(usageGuide).not.toContain('refresh --status');
    expect(usageGuide).not.toContain('refresh --remote --status');
    expect(usageGuide).toContain('npm link');
    expect(usageGuide).toContain('syncskill sync --all');
    expect(usageGuide).toContain('node dist/index.js --help');
    expect(usageGuide).toContain('--json');
    expect(usageGuide).toContain('--no-interactive');
    expect(usageGuide).toContain('--yes-destructive');
    expect(usageGuide).toContain('optional `remote_repo`');
    expect(usageGuide).toContain('syncskill install` with no target shows help');
    expect(usageGuide).toContain('SYNCSKILL_STRICT');
    expect(usageGuide).toContain('SYNCSKILL_PULL_BACKUP');
    expect(usageGuide).toContain('--on-remote-deletion');
    expect(usageGuide).toContain('link set');
    expect(usageGuide).toContain('link build');
    expect(usageGuide).toContain('Repo-relative subdirectory within the source checkout containing skills');
    expect(usageGuide).toContain('Repeated installs from the same git or HTTP source reuse the existing source entry');
    expect(usageGuide).toContain('If the requested skills are already present, syncskill reports them as already installed instead of treating the install as a silent no-op.');
    expect(usageGuide).toContain('--type <type>');
    expect(usageGuide).toContain('syncskill restore welcome');
    expect(usageGuide).toContain('pre-restore');
    expect(usageGuide).toContain('`syncskill link build` deduplicates materialized agent directories by canonical `realpath` before removing stale links.');
    expect(usageGuide).toContain('`syncskill doctor --fix` leaves `AGENT_PATH_DUPLICATE` warnings for manual resolution.');
    expect(usageGuide).toContain('syncskill inject --profile');
    expect(usageGuide).toContain('syncskill profile set');

    expect(skillDoc).toContain('repo-relative subdirectory containing skills');
    expect(skillDoc).toContain('install <url-or-path> [--name] [--path <dir>] [--branch] [--type <type>] [-y]');
    expect(skillDoc).toContain('Show install help with no target');
    expect(skillDoc).toContain('--type');
    expect(skillDoc).toContain('--remote-repo');
    expect(skillDoc).toContain('--yes-destructive');
    expect(skillDoc).toContain('--on-remote-deletion');
    expect(skillDoc).toContain('SYNCSKILL_STRICT=1');
    expect(skillDoc).toContain('SYNCSKILL_PULL_BACKUP');
    expect(skillDoc).toContain('restore <skill> [--server <server>|--all-servers|--dry-run]');
    expect(skillDoc).toContain('If requested skills already exist locally, syncskill reports them as already installed.');
    expect(skillDoc).toContain('`agents` is a valid local target name for the shared `~/.agents/skills/` directory.');
    expect(skillDoc).toContain('Use `link remove <skill> agents` to drop only the shared link.');
    expect(skillDoc).toContain('If multiple configured agents resolve to the same underlying directory, syncskill warns with `AGENT_PATH_DUPLICATE` and does not auto-fix it.');
    expect(skillDoc).toContain('Do not assume every configured agent skills path is a distinct physical directory.');

    expect(designGuide).toContain('# Design Guide');
    expect(designGuide).toContain('src/index.ts');
    expect(designGuide).toContain('src/config/config.ts');
    expect(designGuide).toContain('src/repo.ts');
    expect(designGuide).toContain('src/core/manifest.ts');
    expect(designGuide).toContain('src/core/conflict.ts');
    expect(designGuide).toContain('receivers/<server>.json');
    expect(designGuide).toContain('http_baselines');
    expect(designGuide).toContain('src/source.ts');
    expect(designGuide).toContain('Repeated installs from the same source widen or reuse the recorded source path instead of creating duplicate source entries.');
    expect(designGuide).toContain('src/core/transport.ts');
    expect(designGuide).toContain('src/core/sync_engine.ts');
    expect(designGuide).toContain('SYNCSKILL_STRICT');
    expect(designGuide).toContain('SYNCSKILL_PULL_BACKUP');
    expect(designGuide).toContain('pre-restore');
    expect(designGuide).toContain('forced_conflict');
    expect(designGuide).toContain('Stale link cleanup groups materialized agent directories by canonical `realpath` before deciding which managed links are stale.');
    expect(designGuide).toContain('Duplicate-directory diagnostics only inspect explicit `config.agents` entries, not the synthetic shared target `agents`.');
  });
});
