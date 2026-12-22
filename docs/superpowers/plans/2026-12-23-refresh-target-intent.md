# Refresh target intent implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Explicit SyncSkill refresh validates its selected targets from one config snapshot before scanning, writing manifests/history, refreshing receiver backup or contacting SSH; unknown or unconfigured names fail with the existing remote-not-found error.

**Architecture:** Keep read-only manifest previews separate from explicit refresh intent. Resolve configured names inside the existing refresh API and CLI branch. Do not infer targets from arbitrary files in the manifest directory or mutate historical/shared sets for status. Existing valid remote refresh keeps its receiver backup update after all target validation.

**Tech Stack:** TypeScript, Commander CLI, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-refresh-target-intent-design.md`, including 独立复审后的范围 (2026-12-23).

## Global Constraints

- Only configured names are explicit refresh targets; status and diff can still observe historical canonical manifests.
- No receiver backup/manifest/history/remote side effect on invalid names.
- Keep configured valid local/remote/all behavior; no change to `push/pull/sync` policy or baseline migration.
- Avoid loading/rewriting legacy `<server>.legacy-v<N>.json` backups as server names.

## Review Focus

- `refresh 99 --remote` and no-flag fail before a local write.
- Unknown targets refuse even if another configured server could be scanned.
- Configured remote refresh still saves the receiver backup only after the successful remote read.
- Historical canonical manifest is readable in status/diff but not a new refresh write target.
- Old manifest-version backups are excluded from tracked canonical names.

### Task 1: Validate explicit targets and keep backup behavior

**Files:**
- Modify: `src/refresh.ts` (`refreshStoredManifests`, target resolution), `src/index.ts` refresh/diff actions as required.
- Test: `tests/unit/refresh.test.ts`, `tests/integration/reconciliation-cli.test.ts` and/or a focused branch test using the existing fixtures.

**Interfaces:**
- Consumes: existing `loadConfig`, `getConfiguredServer`, manifest save/load and transport helpers.
- Produces: same `refresh` CLI/result shape for valid targets; unknown explicit name uses `E_REMOTE_NOT_FOUND` with `Remote not found: <name>`. No schema/wire change.

- [ ] **Step 1: Add unit tests with isolated HOME/sync roots for target selection and state checks.** Assert no files created for unknown explicit `refresh ... --local`, `--remote`, or default mode; configured target keeps its existing scan. Assert a canonical historical unconfigured manifest is excluded from explicit refresh but remains usable by read-only preview logic; exclude a `.legacy-vN.json` retention file and do not overwrite it. Capture output and failure.
- [ ] **Step 2: Add/keep an end-to-end CLI-focused test** for `refresh unknown --json` error code and nonzero status, and an existing configured refresh path; use `createProgram`/the repo's process harness so Commander and `preAction` are exercised. Validate no manifest/history/backup/transport call. Check the success path updates the configured receiver backup once where existing tests require.
- [ ] **Step 3: Implement early plan validation.** Before any local hash computation, saved local state, set-aside legacy file or remote operation, resolve the explicit target plus available configured names; refuse invalid explicit names. Resolve all selected targets before processing the first one. Do not call `loadServerManifest` on a refused or missing name. Do not treat an archive as a server. Do not write through `saveServerManifest` until the target is validated.
- [ ] **Step 4: Implement boundary handling.** Use the existing structured error code (`E_REMOTE_NOT_FOUND`) through Commander handlers rather than an uncaught generic exception. Keep read-only status/diff manifest preview unaffected; when a genuine historical canonical file exists, status/diff can show cached data without creating/writing. Skip irrelevant backup files in canonical enumeration.
- [ ] **Step 5: Run focused unit and integration tests with isolated `TMPDIR` and fake transport.** Run `npm run build`; capture exact stdout/exit to logs and read in full. Validate no local state or calls when refused and existing valid behavior when accepted.
- [ ] **Step 6: Independent task review against the spec and reviewed scope.** Address issues; commit only feature/test changes. Add OpenWolf local notes separately if repository conventions require them (do not accidentally commit local memory/buglog). Run the required affected/full test gate before local fast-forward. Do not push until the session completion condition is met.
