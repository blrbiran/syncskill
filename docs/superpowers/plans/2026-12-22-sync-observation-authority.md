# Sync Observation Authority, First Tranche Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. This session uses inline execution and a separate independent product review.

**Goal:** Prevent a known-unreadable remote skill from authorizing synchronization, destructive action, or unchanged-equality baseline updates.

**Architecture:** Preserve the read result separately from the cached manifest projection. Reconciliation makes unreadability a named skip; the engine passes only this phase's scan hashes to the unchanged-baseline writer. Protect affected manual resolutions, pull exceptions and receiver link paths without extending the wire model.

**Tech Stack:** TypeScript/Node, existing Node receiver, Vitest and fake SSH/rsync with the real receiver.

**Spec:** `docs/superpowers/specs/2026-12-22-sync-observation-authority-design.md`, independent-review disposition only. Session `1222-feedback`, base `3c94caf74875f8c3fc7b3a004ca0ec6304cc656a`.

## Global Constraints

V1 persistence and wire shapes; no new network calls; never treat cached values as evidence of unchanged equality; no real remote or real user data; no cleanup of existing `.git`. Physical receipts, conditional transport writes and mixed-receiver redesign are outside this tranche. Do not merge or push. Preserve reviewable diff for the coordinator.

## Review Focus

- Unreadable-only names survive the name union, including without cache.
- The A→B rerecord regression and subsequent C conflict have separate persisted-state checks; healthy B/B still rerecords.
- Empty-local and unreadable-local pull exceptions, conflict policy, cross-server contenders and manual resolve cannot bypass known unreadability.
- A real remote directory marked unreadable is not considered materializable by link finalization; preserve existing links and leave unrelated links on their existing policy.
- Default preview remains offline; an accepted live scan still occurs once at each existing phase and the local manifest is not changed by preview.

## Task 1: Separate fresh equality and known-unreadable decisions

Files: `src/core/manifest.ts`, `src/core/conflict.ts`, `src/core/sync_engine.ts`, `src/core/push-plan.ts`, `src/refresh.ts`, `src/index.ts`; extend `tests/integration/local-remote-truth.test.ts` and relevant unit fixtures as needed.

- [x] Using isolated local/remote skills, add table cases for real `push`, `pull`, and `sync`: base A, local B, cached B, live remote unreadable; assert `recorded_hash` remains A while remote is unreadable. Replace the remote with C, then verify a live conflict and intact local B. Add known-unreadable status/preview, unreadable-only new name, healthy B/B rerecord, no transfer / scan count assertions, and empty-managed pull/manual resolve cases. Expected RED: `recorded_hash` becomes B, live status shows equality or drops the new name, and known-unreadable manual selection is not explicitly refused.
- [x] Run a build of the original product and focused Vitest cases against it. Capture the expected failures before editing product code.
- [x] Extend `prepareManifest`'s internal result with fresh `observedRemoteHashes`; include named unreadable rows without pretending they have a current hash. Require that evidence argument in `rerecordInSync(manifest, observedRemoteHashes)`; require present local, fresh matching remote and no unreadable marker. Use one remote-unverifiable `skip` classification before equality/conflict logic; render the same status in text/JSON and warn/skip in push and pull. Explicitly narrow pull special routes and cross-server contenders to readable remote observations. Manual `resolve` uses cached known-unreadable as refusal, including when a row would previously have counted as conflict. No new reads over SSH.
- [x] Rerun corresponding tests, including existing consumer tests for cache, local presence and #632. Adjust only directly affected old assertions that encode incorrect unreadable behavior.

## Task 2: Protect unreadable rows during refresh and link finalization

Files: `src/receiver/sync_receiver.mjs`, `src/core/manifest.ts`, `src/core/transport.ts` only if required to thread existing accepted-empty context; extend the real-receiver fixture above.

- [x] Add a fixture with a previously linked skill that becomes a contaminated real directory, and an unlinked agent with a configured assignment for that skill. Push must neither remove/recreate the existing link nor manufacture a new one. Verify old behavior RED. If ordinary refresh drops a tracked baseline on current absence, test it separately; preserve the explicit accepted-empty cleanup path and legacy backup controls.
- [x] Reuse the already serialized `remote_presence: 'unverifiable'` marker in `applyLinks` to keep such names outside the materializable set and protected from symlink cleanup, regardless of include policy. Do not alter the wire payload or generic preserve behavior for other names. Preserve ordinary refresh baseline rows only if the accepted-empty path stays explicit and the scoped cases pass.
- [x] Run the focused tests, `npm run build`, `npm test`, and `git diff --check`; record what actually ran, including expected reds and any skipped/unproved cases. Leave changes uncommitted for independent product review.

## Independent product review pass

- [x] Reproduce an initially chosen winner becoming unreadable in its pull, with loser-before-winner and winner-before-loser orderings; the previous code overwrote the loser's copy and baseline. Bind the blocked loser set to this run's winner pull evidence; do not apply loser pull policies to skipped rows or let the loser push, cleanup, or rerecord when the winner was unreadable.
- [x] Reproduce blocked healthy manual resolution and an unreadable untracked `constructor` row missing its null fields. Skip and warn about unreadable manual rows, refuse if none are actionable, and use own-key cache/manifest lookups so inherited members cannot become hashes.
- [x] Observe the four targeted review cases pass after having failed, and run the build and broader focused checks. The complete gate for that candidate passed with account-home probes redirected to a temporary fixture: 104 files, 1342 tests passed, one existing Node-option conditional skip.
- [x] Cover late winner unreadability and a winner that does not materialize the chosen bytes, with both ordering and healthy controls. Bind implicit loser preference to the chosen digest and recheck against the existing scoped observations, without adding calls. Also cover a newly tracked constructor-like local name in `refresh --local`. Observe three failures on the previous candidate and 23 targeted passes with the fix. The final isolated gate passed: 104 files, 1348 tests, one existing Node-option conditional skip.
