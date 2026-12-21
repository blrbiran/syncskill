# Skill Content Boundary Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop new Git metadata copies and transfers and keep contaminated existing skills out of automatic reconciliation.

**Architecture:** Filter the on-disk and transfer projection at entry checks. Keep old content hashes where clean; a dirty managed tree or receiver result is unavailable to current automatic reconciliation rather than a new baseline. Retain the existing batched rsync fast path and standalone receiver.

**Tech Stack:** TypeScript, Node 18+ receiver, rsync, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-21-skill-content-boundary-design.md` after independent review.

## Global Constraints

Use local bare Git or a local transport shim only. Do not touch private installs or configured remotes. Metadata names are the whole case-insensitive `.git` at any depth. Preserve ordinary dotfiles, contents and pre-existing safe link text. Do not alter the conflict classifier to force an outcome.

## Review Focus

- First materialization of a root checkout must not contain the Git directory.
- Contaminated managed copies must not fall back to checkout for an automatic write or deletion.
- Every transfer path excludes metadata, including JSON on an old receiver and rsync on macOS.
- A receiver's old contaminated tree is not confirmed missing or a clean hash.
- Reject the unsupported combination; never imply old remote normalization or physical cleanup.

### Task 1: Materialization and payload guard

- [ ] In `tests/integration/git-checkout-on-demand.test.ts`, build a root-skill local bare repo and run `update`, assert installed `SKILL.md` and `.gitignore`, checkout `.git` still present and managed `.git` absent. In `tests/integration/transport.test.ts` assert a forced JSON fallback does not serialize `.GiT`, even under a nested member, and retains ordinary `.gitignore`.
- [ ] Update `src/source.ts`'s single `copySkillDirectory` guard. Add a metadata policy to `src/core/manifest.ts`'s file walk, wire `src/core/local-skills.ts` to mark dirty managed/directories unverifiable and keep its existing Git fallback filtering. Do not unconditionally change raw legacy hash callers.
- [ ] Put the filter into `src/core/transport.ts`'s common rsync argument list (case-insensitive character class, no path anchor) and JSON in/out collectors before data copy. Add parsed relative-entry guard and receiver gate in `src/receiver/sync_receiver.mjs`, keeping the script independently deployable. Both sides discard metadata before reading bytes or reporting a definitive hash. Do not write a simulated promotion into a real server.
- [ ] Focused test commands: `TMPDIR=/tmp npm run build`, `TMPDIR=/tmp node_modules/.bin/vitest run tests/integration/git-checkout-on-demand.test.ts tests/integration/transport.test.ts tests/integration/local-remote-truth.test.ts`; run `TMPDIR=/tmp npm test` and independent review. Use explicit file staging and keep design/plan separate according to project instructions.

### Task 2: Historic compatibility (separate release qualification)

- [ ] Encode and prove classified marker across old receivers, add rollback inventory for all pull modes, and prove historic baseline upgrade on both one-sided revisions. No auto-clean or forced local/remote resolution. Keep this clearly open until independently verified.
