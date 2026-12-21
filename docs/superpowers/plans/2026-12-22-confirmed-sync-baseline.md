# Confirmed Sync Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record the exact synchronized version only after evidence, and bind a person's conflict selection to what they actually selected.

**Architecture:** Capture explicit observation per endpoint and skill, make one decision bound to baseline and destination, validate and receive contents with correlated evidence, and constrain final manifest publication to that evidence. Reuse batch transport, inspect before deciding, and keep ambiguous failure visible for a later fresh observation.

**Tech Stack:** TypeScript, Node ESM receiver, shell/rsync/SSH with isolated fake transport, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-confirmed-sync-baseline-design.md`, Batch 2 + independent review disposition. Prerequisite: diagnostics milestone from the same spec. None of the following gates may claim cross-receiver compatibility from a stub alone.

## Global Constraints

2026-12-22 feedback continuation. No bulk cleanup or update of historical baselines. No live remote calls or user configuration/state writes in tests. Keep v1 content digest, allowed names/paths/links and restore/cleanup policies. No extra SSH on steady unchanged path and no added request per item. Preserve already confirmed siblings; always keep original source/destination on failed verification. An unproven write/receipt is not a success and cannot refresh the baseline. Changes to old receiver paths must fail closed under negotiation, not by auto-upgrading unapproved hosts. Ship only after integrated gates of all tasks; intermediates are qualification, not a writable product mode.

## Review Focus

Configured name re-used at another endpoint; stale local/remote value after prompt; same winner but changed loser; hidden rollback original after crash; timed-out in-flight remote effect, loss or malformed response, finish error, competing local resolution/restore. No fallback after possible promotion.

### Task 1: Freeze and validate observations and choices

**Files:** `src/core/{manifest,conflict,sync_engine,transport}.ts`, `src/config/config.ts`, tests `tests/integration/local-remote-truth.test.ts` and receiver scope/choice focused files. Keep existing command `resolve <skill> [--local|--remote|--diff]`.

- [ ] RED before implementation: current `applyResolution` re-records `C` before transport; new choice leaves base `A` unchanged, matches digest B/destination C/end point/restore state, expires explicitly when any observed identity changes, and opposite verb changes neither. Legacy bare null, unavailable scope, same server name new endpoint, changed cross-server loser and same-name non-own dict keys must fail closed.
- [ ] Introduce scoped current vs cached observations and exact local-only pending decision. Scope matches effective receiver endpoint and canonical root before considering old cache. Type visibility of no/default scan. Derive with same pure resolver per item across manual/automatic/cross-server paths. Keep existing persisted layout readable, separate authorization evidence and comparison baseline; do not turn on `resolve` effectful changes without Task 3.
- [ ] Unit and fake transport tests; after review keep this on isolated feature branch if no effect path yet.

### Task 2: Guard promotion/deletion and report exact effects

**Files:** `src/core/{transport,sync_engine}.ts`, `src/receiver/sync_receiver.mjs`, `src/utils/backup.ts`, fake transport, local real receiver tests including call budgets.

- [ ] RED: before-effect stale source/target, different content, directory `.git` and bad link/path/marker, legacy receiver after fresh scan, before/after-rename failure with recoverable original, backup failure, deletion failure, timeout that would otherwise start later mutations. Include positive unchanged truly removed and clean sibling success. Use isolated real receiver and all used single/batch/JSON transports.
- [ ] Define matched guarded versions of scan and promotion/import/delete/finish based on their existing batch exchanges. One validation of staged content/routing and immediately rechecked destination. Implement scoped receipt/reject/uncertain outcomes with stable request identity and no evidence after malformed association. Preserve original protected backups and recognize interrupted swaps in scans. Phase cancellation forbids starting another mutation; only already-fired request can remain uncertain. Keep usual no-extra-SSH counter assertions.
- [ ] Focused tests + qualified guards in both push and pull; no product writer integration until Task 3 tests.

### Task 3: Only confirmed effects change the manifest

**Files:** `src/core/{sync_engine,manifest,conflict}.ts`, refresh/actual CLI summaries; device-loss and compatibility fake endpoint fixtures.

- [ ] RED: partial result reports completed, failed, skipped, uncertain separately; finish refusal leaves uncommitted base, missing receipt does not use planned checksum, no unguarded fallback, another local restore cannot be lost, guards survive re-run. Equality with fresh same content can converge after a lost reply; changed content must never be disguised by baseline movement. Old valid new unguarded mix fails closed while read preview remains possible.
- [ ] Publish one local known-evidence transition with CAS of current base/choice/restore. Keep finish receipt and content effects separate, do not run unsafe follow-on operations on unverified items. Do not report a known physically promoted result as globally committed after finish failure. Keep user protection advice action-specific.
- [ ] Run regressions, mutations in clone, default build and full project unit/integration milestone gate, independent whole-branch review, then actual post-merge check. Record unproved live deployment separately. Never merge a choice or receipt writer whose transport path still bypasses the required check.
