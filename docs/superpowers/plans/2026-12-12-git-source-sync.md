# Git-backed skill synchronization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A checkout-only Git skill participates in sync without granting the checkout write authority or exporting Git metadata.

**Architecture:** Resolve synchronization content from one source discovery pass and an explicit ownership decision. Derive pull destinations independently, and project checkout-only push inputs into private staging using the same content rule as hashing.

**Tech Stack:** TypeScript, Node.js filesystem APIs, Vitest, local fake SSH/rsync with the real receiver.

**Spec:** `docs/superpowers/specs/2026-12-12-git-source-sync-design.md`, including the independent review disposition.

## Global Constraints

- No installed CLI, real configs, actual SSH, or user skills. Run with an isolated short HOME/TMPDIR, Node 24 as available in the checkout.
- Do not change linker paths, persistent manifest schema, local-source unlink/pull protections, or #632.
- Every test records genuine RED before product edits, then runs green. Mutations only in a distinct `git clone --local` copy. Keep candidate and worktree clean; no force/removal/push.

## Review Focus

- Git root/nested skill and normal relative link: real file bytes, no `.git` (file or directory), rsync and JSON fallback agree with receiver rescan.
- Duplicate/missing/ignored owners and unreadable Git projection: no guessed replacement, false absence or automatic clean-up; managed valid shadow still wins.
- User-controlled stale registry and symlink occupants: proof the same safe pull target feeds preview, backup, transfer, and deletion, checkout stays unchanged.
- Remote deletion of a managed shadow with live Git fallback: no dropping baseline, no automatic re-upload.
- Existing direct-local pull/cleanup behavior and actual double edits: regression retained in the same suite.

### Task 1: Resolve one read source and authorize one managed write target

**Files:** `src/source.ts` (existing discovery and ownership), `src/core/local-skills.ts` (one source resolution), `src/core/manifest.ts` (Git payload hash filter), `src/core/sync_engine.ts` (transfer and target decisions), `src/config/config-doctor.ts` (same include truth), `tests/integration/local-remote-truth.test.ts`, `tests/unit/config-doctor.test.ts`. Touch transport only if necessary. Keep discovery helper `scanSourceSkills`'s existing return shape; expose a typed detailed scanner to sync, reusing the existing implementation. This task is atomic: enabling Git reads without the pull and push guards would be unsafe.

**Interfaces:** `ResolvedLocalSkills.skills` differentiates `managed`, `source:<name>` (existing local path), and Git fallback origin (typed path/name/checkout). Extend it with enough Git facts to detect a managed shadow and checkout overlap; preserve current public manifest field compatibility. An unresolved source is diagnostically named and takes the existing “absence not proven” cleanup path. Extend `hashSkillDirectory` with an optional Git-metadata filter defaulting off, so existing managed/remote byte rules do not change. The pull runner uses one `Map<string, string>` of checked managed target paths; consumers do not re-derive the paths.

- [ ] Write tests using the existing LocalRemote fixture: actual push of a checkout-only nested skill succeeds and writes `# checkout edit` remotely; root payload `.git` path never arrives, declared relative link still points at its relative target in both transport arms; if both sides changed from the recorded baseline the preview returns conflict, and leaves both sides intact. Check actual byte effects and status, not primarily transport argv. For ownership tests, wrong/missing recorded owner and duplicate checkout candidates must preserve remote, explicitly ignored source must remain ignored, valid managed content must take precedence.
- [ ] Write pull cases: a changed remote skill is written to the real `skills/s` directory despite stale registry path; checkout bytes and metadata remain, the first pull backs up nothing and the second backs up only the managed copy; refused unsafe occupied target via a symlink sends nothing and keeps checked-out bytes; with sentinel remote and `--on-deletion delete`, removing `s` remotely leaves its managed shadow and baseline, then ordinary push does not recreate `s`. Keep the existing direct-local rejection test unchanged.
- [ ] Write doctor case: include `managed`, `checkout-only`, `no-content`, `absent`; warning names `no-content, absent` and not the two readable entries. A missing or incomplete source is named and no fixture bytes are written. Pair with existing cleanup protection witness.
- [ ] Run `vitest run tests/integration/local-remote-truth.test.ts tests/unit/config-doctor.test.ts --maxWorkers=1` on old code with new tests, redirect and read back. Some safety guards may start green; in that case later mutate the matching new guard in a separate clone and see the intended red.
- [ ] Add shared detailed source scan and ownership-aware selection; verify checkout path before discovery and canonical skill path afterward, keep existing local ownership semantics and do not guess missing or duplicate Git identities. Add Git-only content projection and ordinary hash parity check before using the existing push transport. Use matching `.git` filtering for hashing and staging; copy symlinks verbatim, never follow the Git root after it has changed. Preserve per-skill failure/visibility; all staging is owned by this operation and cleaned. Do not start transports for unverified content. Implement checked managed pull target calculation, reuse in preview and all effect consumers; refuse Git-backed remote deletion even with managed shadow and retain the previous row. Point include diagnostic at the same readability decision without writes.
- [ ] Run the targeted tests again; then in a distinct clone remove each of the Git source admission, metadata exclusion, safe target, and deletion guard, each must make its named case red. A green guard without this witness is not enough. Verify working and staged diff bytes return to zero in the clone.
- [ ] Build and run isolated `npm test` with unit and integration on a frozen candidate. Record status, file/skip counts and material limitations. Independently review before integration. Commit product and tests with the approved trailer, and design/plan separately per AGENTS.md; show diffs before commits. No shared main changes by the implementation seat.
