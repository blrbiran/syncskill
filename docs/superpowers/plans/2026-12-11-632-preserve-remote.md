# Preserve a Remote Edit (#632) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A present, observed remote edit is not deleted or silently reclassified when the local copy is absent.

**Architecture:** Refuse an unsatisfiable keep-local choice before writing its baseline; independently protect an observed remote edit during cleanup planning; share the live listing between online preview and execution.

**Tech Stack:** TypeScript, Commander, Vitest, the existing isolated real-receiver/fake-transport fixture.

**Spec:** `docs/superpowers/specs/2026-12-11-632-preserve-remote-design.md` including the review disposition.

## Global Constraints

No manifest, wire, approval policy or lock change. Keep valid retained/approved cleanup, untracked remote semantics, and preflight refusals. No real SSH, install, user HOME or paid tools. Tests use a short TMPDIR; mutations only in disposable ordinary clones. Task commit precedes plan commit under AGENTS.md; independent code review before main.

## Review Focus

Cached local hash despite absent content; both manual resolve paths; CLI policy overriding config; per-skill preservation despite mixed batch; include exclusion and live/cache set disagreement. Cases below independently exercise each cut.

### Task 1 — Preserve conflict and remote edit

**Files:** `src/core/conflict.ts` (explicit refusal), `src/index.ts` (actual local resolve before mutating), `src/core/sync_engine.ts` (automatic per-row choice, report and scan), `src/core/push-plan.ts` (pre-policy observation guard), `tests/integration/keep-local-no-content-632.test.ts` (CLI behavior), positive fixture in `tests/integration/reconciliation-cli.test.ts` if needed. Existing branch `fix/data-safety-632-554-636` has a relevant fixture in `07098da`; never transplant its product code before RED and never resurrect removed ConflictMarker exports.

- [x] Add real CLI criteria with temp sync/HOME/remote roots: seed `s1` and `s2`, change only remote `s1`, move both local trees aside. `keep-local` leaves `s1` in `conflicts`, old `recorded_hash`, and remote tree+manifest bytes for `s1`; the explicit authorized cleanup removes unchanged `s2`. Plain/skip with authorization preserves `s1` regardless of policy, including when excluded from a nonempty include list. Test automatic CFG default and explicit overrides (abort short-circuits); add a direct cross-server preferred-local controlled witness if the entry cannot be exercised with CLI.
- [x] Add manual stale-cache case: create a real tracked conflict with non-null cached local hash, remove local, `--no-refresh resolve s1 --local` returns nonzero and leaves all stored baselines; `resolve --remote` plus pull recovers. Cover `--local --diff` via shared helper; preserve existing positive assertions with actual local content fixture. Add online `push --dry-run --remote` checking one live-only, unchanged valid orphan plus a cached-only absent row (one is planned, the other is not), and a truly offline cache-only arm. No real endpoints. Run `TMPDIR=/tmp ./node_modules/.bin/vitest run tests/integration/keep-local-no-content-632.test.ts --maxWorkers=2`; observe behavioral RED not an import/fixture error.
- [x] In `conflict.ts` reject `applyResolution(..., 'local', ...)` with null local hash. In the `resolve` action in `index.ts`, factor one pre-write guard for both paths, re-observing the named skill through `resolveLocalSkills(homeDir, false)` and actual local file/read check where needed, independent of refresh. Refuse before writing to any server when there is no usable source. Preserve normal stored manifest semantics otherwise. In the engine, both policy loops skip no-content keep-local, retain the conflict, and surface concise actionable context in push/pull results.
- [x] Capture prior-recorded vs pre-policy observed remote hashes in `pushToServer`. Pass a single `preserveObservedEdit(skill): boolean` predicate into `planPush`, or a precomputed set for the same contract; it applies only to cleanup candidates, with named warning. Use `updated.remoteListing` and `updated.remoteUnreadable` for successful live previews and real runs; keep cached fallback and its provenance. Do not use the post-policy baseline as evidence. Keep scoped behavior across include exclusions.
- [x] Run the targeted RED commands on final code (0), explicit `npm run build` (0), and `TMPDIR=/tmp npm test -- --maxWorkers=3` (0, read complete logs). For the four independent behaviors (automatic, manual, cleanup, online scope), disconnect the owning check in disposable clones and observe the corresponding verdict fail; do not modify the candidate for mutation. Inspect diff and report precise commands, exact base, test exits and selected counts. Keep review evidence bounded and privately redirected. Do not merge or push as implementation seat.

#### As built

- Product and tests: `6d69630f8700aa413e20ba3dd82125b2cd19cc9a` (reviewed tree `94082628288b99c04c0fb32fcf331db0d34cf58b`, session `48287286`).
- `src/core/local-skills.ts` shares the regular-target read check across manual and automatic keep-local, including cross-server preferred-local. The full CLI fixture covers the empty-directory refusal and the existing `SKILL.md` relative-link behavior. `tests/unit/conflict.test.ts` covers the null-hash refusal directly; `tests/unit/local-presence.test.ts` supplies the new planner predicate in its fixtures.
- The established noninteractive cleanup approval is `-y` plus `--yes-destructive`. The independent cleanup guard preserves observed edits even when outside a nonempty include list.
- On the reviewed product tree, `TMPDIR=/tmp npm run build` exited 0. The scoped Vitest run of `keep-local-no-content-632.test.ts`, `reconciliation-cli.test.ts`, and `conflict.test.ts` with `--maxWorkers=2` passed 63 tests. `TMPDIR=/tmp npm test -- --maxWorkers=3` exited 0 with 1210 tests across 102 files. Mutations were checked in ordinary disposable clones. Merge and deployment are outside this task.
