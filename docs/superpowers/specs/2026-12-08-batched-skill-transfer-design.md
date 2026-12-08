# Batched skill transfer: one rsync and one promote per push, not two per skill

Orca #644 route C, SyncSkill row ("9 ssh + 2N per skill"). Written 2026-12-08 by the Orca third-round session
(operator: "按 spec 自己定"; independent review before plan). Governing map:
`Orca/docs/superpowers/specs/2026-12-07-four-repository-refactor-master-design.md` §5, §9.3 F, §9.5.

## 1. What is measured today

`pushSkillDirectory` (`src/core/transport.ts`) runs, for **each** skill in the push plan:

1. `rsync -az --delete <src>/ host:<skills>/.<skill>.staging-<uuid>/` — one local rsync process, one ssh session
   (multiplexed over the ControlMaster when `ssh_multiplex` is on, #538), one remote rsync;
2. `ssh … node sync_receiver.mjs promote-skill <skill> <staging>` — one local ssh process and **one remote Node start**.

So a push of N changed skills costs 2N local process spawns, 2N remote command executions and N remote Node cold
starts (each ~50–150 ms on a typical host), on top of the fixed prelude (mkdir, md5sum, scan-skills, list, write-manifest,
apply-links). The fixed part does not grow with N; the per-skill part is the only term that does.

## 2. Design

**Transfer.** One rsync for every planned skill whose local directory's basename equals its skill name (the normal case:
`~/.syncskill/skills/<skill>`): sources without a trailing slash, destination a single batch root
`<skills>/.batch.staging-<uuid>/`, so each lands at `<batch>/<skill>/`. `--delete` keeps its meaning (the batch root is
new and empty). A skill whose basename differs (a resolved external source) takes today's per-skill path unchanged.

**Promote.** One receiver call `promote-skills <batch>` with the skill names on stdin (JSON array). For each name, in the
given order, the receiver validates the name (`SAFE_SKILL_NAME`), checks `<batch>/<name>` is a real directory and calls the
existing `swapSkillDirectory(name, <batch>/<name>)` (same filesystem: the batch is a direct child of `skills/`). It prints
one JSON line `{"promoted":[…],"failed":[{"skill","message"}]}` and removes the batch root in a `finally`. The batch root
name matches the existing `remove-staging` / `prune-staging` pattern (`^\.[A-Za-z0-9_-]+\.staging-`), so the #426 cleanup
paths cover it with no new rule.

**Failure semantics are per skill, as today (#623).**
- Batch rsync fails with a non-fallback error → discard the batch root (best effort, #426), then run today's per-skill
  path for each skill of the batch. One bad skill still fails alone; the others still go.
- rsync missing (`shouldFallbackFromRsync`) → today's per-skill `import-skill` path for every skill.
- `promote-skills` fails at the transport level, or the receiver answers `Unsupported receiver command` (a receiver older
  than this CLI raced in) → discard the batch root, then the per-skill path for every skill not reported promoted.
- A per-skill failure inside `promote-skills` is that skill's failure, recorded with its message, as today.

**Receiver compatibility.** `fetchRemoteState` deploys this CLI's receiver (md5 compare) before any upload in a non-dry
push, so the new command exists when it is used; the `Unsupported` fallback covers the race only.

## 3. Expected cost

Per push with B batched skills: 2 spawns + 1 remote Node start instead of 2B + B. For B = 30: 60 spawns → 2, 30 Node
starts → 1. The claim is made in **counts** (deterministic, from the recorded `runtime.calls`), not wall-clock: no remote
host is available to this session. A wall-clock number needs a tester's real host and is listed as open.

## 4. Criteria (each seen red by its own mutant)

1. Counts: a push of 3 skills through the recording runtime issues exactly one `rsync` and one `promote-skills`; the same
   push with one skill whose basename differs issues one batch for two and the per-skill pair for the third.
2. Receiver: `promote-skills` against a temporary skills root promotes every listed directory, reports a missing one in
   `failed` without stopping the rest, rejects an unsafe name and a batch path outside `skills/`, and leaves no batch root.
3. Fallbacks: batch rsync failure → per-skill calls for each, one injected failure stays that skill's; `Unsupported`
   answer → per-skill path; transport failure of `promote-skills` → `remove-staging` of the batch then per-skill.
4. Every existing push criterion stays green (the result shape, warnings and manifest finalisation are unchanged).

## 5. Not in this slice

The fixed prelude (≈6–9 remote calls) folded into one receiver session; hash reuse between scan and plan. Both are
constant per push, not per skill.

## 6. As built, after the independent review (same session)

- **Review C1 (symlinked root).** Today's per-skill rsync sends `<dir>/`, which follows a symlinked root; a batch source
  without the slash would send the link. Only a real directory (`lstat`) named after its skill joins the batch; the
  criterion drives `pushSkillDirectories` with a symlinked source and asserts the remote holds files.
- **Review C2 (helpers).** The fake rsync takes several sources and injects a failure by source basename, so #623's
  injection tests exercise the batch; `remoteWrites` matches `promote-skills`.
- **Review I2 (race).** After a lost `promote-skills` answer the controller does **not** remove the batch root: a receiver
  still running may be renaming out of it. A live receiver removes it in its own `finally`; a dead one leaves it to
  `prune-staging`. All skills then go per-skill (identical bytes may be sent twice). On an rsync failure (no receiver ran)
  the root is removed as before.
- **Batch root name** is `..batch.staging-<uuid>` (review M1): no skill name can start with a dot, so it cannot collide with
  a per-skill staging tree; `remove-staging` and `prune-staging` accept it (`prune` labels it `(batch)`).
- **A vanished source** found at its per-skill turn is reported `local-skill-vanished`, not failed (#623).
- **Error code**: a per-skill failure reported inside `promote-skills` surfaces as `E_REMOTE_TRANSPORT` (what a failed
  per-skill promote surfaced as), not a new code.
- **Duplicate names** need no guard: a second promote of a name finds no tree and is reported failed.

Measured (`SYNCSKILL_DIST=<tree>/dist/index.js node --import tsx docs/research/2026-12-08-batched-push-bench.mts`, local fake
remote: real receiver and rsync, ssh replaced by a local shell, load ≈29), p50 of 3:

| N skills | main | batched | rsync calls | ssh calls |
|---:|---:|---:|---|---|
| 1 | 1,128 ms | 1,105 ms | 1 → 1 | 14 → 14 |
| 10 | 1,876 ms | 1,234 ms | 10 → 1 | 23 → 14 |
| 30 | 3,588 ms | 1,274 ms | 30 → 1 | 43 → 14 |

The per-skill increment falls from ≈85 ms to ≈6 ms (≈14×); over a real network every removed ssh exchange also removes a
round trip. What remains is the fixed prelude (14 ssh calls + CLI start ≈1.1 s), the next candidate (§5).
Criteria: `tests/integration/batched-push.test.ts` (5); mutants seen red in a clone: symlinked root joins the batch, no
per-skill fallback after a batch rsync failure, batching disabled, receiver stops at the first failure, receiver keeps
the batch root. `npm test` 1211/1211.

## 7. Follow-up the same day: the receiver is checked once per command

A warm push made the same 14 ssh calls as a first one: `deployReceiver` ran before the scan and again before applying
links, each time a `mkdir` and an `md5sum` round trip (and, on a host without `md5sum` -- macOS before 15, or the test
harness whose PATH lacks `/sbin` -- a bootstrap and a full receiver upload). A per-command memo (keyed by the runtime
object one command creates) skips the second check; `remote upgrade` makes its own runtime and always checks. Measured with
the same bench: ssh calls per push 14 → 10 at N=1 and N=30 (43 → 10 against the pre-batching tree at N=30). Wall-clock
was taken under load ≈80 and is not quoted. Criterion: the batched-push test counts one `md5sum` per push; removing the
memo turns it red. The hash command itself (`md5sum`) is unchanged -- the tests pin it and a portable fallback is a
separate, small change for old macOS remotes.
