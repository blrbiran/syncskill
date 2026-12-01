import { configDefaults, defineConfig } from 'vitest/config';

// Without a config, `vitest run tests/unit tests/integration` treats its arguments as substring filters and also ran
// every copy under .claude/worktrees/ (155 files instead of 78; Orca test-time analysis 2026-11-24 §1.3).
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '**/.claude/**', '**/.worktrees/**'],
    // Issue #614: the integration tests run dist/index.js; rebuild it first when it is not built from these sources.
    // Issue 538: tests never create or use the real ssh control-socket directory.
    globalSetup: ['./tests/setup/build-dist.ts', './tests/setup/ssh-control-dir.ts'],
  },
});
