# Managed Contamination Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user with a legacy polluted managed skill can identify the exact affected copy and preserve it before repair.

**Architecture:** The existing resolver supplies transient structured findings; diagnostic and status consumers project those same facts. The read-only and transfer/baseline boundaries stay unchanged. This is Batch 1, not a guarded sync writer implementation.

**Tech Stack:** TypeScript, Node.js, Vitest, isolated fake source/SSH fixture.

**Spec:** `docs/superpowers/specs/2026-12-22-confirmed-sync-baseline-design.md`, Batch 1 and independent review disposition.

## Global Constraints

2026-12-22 feedback continuation, base `93f204a`. No deletion, auto-repair or historical baseline reclassification; no receiver/manifest migration; no real user/SSH data. One scan fact, stable reason `managed-git-metadata`, actual managed path. Keep old #629 fallback and clean siblings. Do not claim source ownership from matching skill name. Preserve unverified vs missing.

## Review Focus

Untracked uppercase .GIT, nested gitfile, link or unreadable directory; absent server/include; healthy sibling works; a polluted same-name checkout cannot take over; read-only `diff` and standalone `resolve --diff` save nothing or initiate SSH by default.

### Task 1: Surface common managed findings across actual entries

**Files:** `src/core/local-skills.ts` (finding source), `src/core/skill-content.ts` or existing content walk (use actual module path), `src/refresh.ts`, `src/core/conflict.ts`, `src/core/sync_engine.ts`, `src/config/config-doctor.ts`, `src/index.ts` (existing serializers and preAction only), and tests under `tests/integration` for these entrypoints.

**Interface:** `ResolvedLocalSkills.managedFindings` readonly map keyed by exact skill name with discriminated reason/name/managed path, transient only. Positive reason `managed-git-metadata`; keep prior `unverifiable` for unreadable trees with no positive proof. Existing store hash/manifest remain unchanged. Named diagnostic and safe preservation hint reused by projections. Default preview never reads remote by implication.

- [ ] First add real isolated fixture assertions named `shows managed Git metadata without servers or an include`, `diff retains a blocked untracked skill beside a healthy skill`, `a blocked managed skill is never replaced by its checkout or removed`, `readonly diff and resolve-diff leave local state alone`. Cover scanner evidence with nested uppercase/link/markerless, unreadable-only negative control, true Git source unaffected and remote-unreadable simultaneous block. Capture old red and positive healthy sibling.
- [ ] Expose typed finding from the scanner without changing classification decisions. Reuse source discovery and a diagnostic-mode managed walk (no hashing clean files merely to diagnose). Carry relevant finding-only rows through status, diff, refusal/warning outcomes for supported transfer/pull/cleanup scope; skip the blocked skill, not the batch. `doctor` can show the finding on its own and does not fix it. Ensure explicit read-only preAction paths are genuinely read-only. Prompt to preserve and inspect the named local tree; no instruction to blindly re-materialize.
- [ ] Run targeted tests, `npm run build`, `npm test` (unit/integration), and required mutation proof in an isolated clone. Verify no output failure concealed and no native skip promoted to pass. Review diff then commit `fix(sync): report protected managed copies with Git metadata (#758)`. No push from implementer.

**Separate milestone:** do not deliver the receipt work by overloading this diagnostic. Append its implementation plan only after mapping endpoint identity, staging/rollback, acknowledgements and baseline CAS through the actual transport variants; guard user choice until receipts end-to-end are qualified.
