# Pull batching: one rsync for N skills

Orca #644 R10-E · 2026-12-10 · SyncSkill. Follows `2026-12-08-batched-skill-transfer-design.md` (push) and
`2026-12-08-push-round-trips-design.md` (round trips).

## 1. What is measured

A pull of N changed skills starts **N rsync processes**, one per skill (`pullSkillDirectory` called in a loop in
`pullFromServerWork`). Pushing has batched since 2026-12-08: N skills travel in one rsync and one `promote-skills`.

Criterion `tests/integration/batched-pull.test.ts` counts the client-side rsync calls (`rsync -az`, the same counter the
push criterion uses; the fake remote also logs rsync's server side, which is why "rsync lines" reads 6 before and 2
after): **N=3 pulls 3 client rsyncs before this change**.

## 2. Design

`pullSkillDirectories(server, transfers, runtime)`:
- Batch every transfer whose target is a real directory named after its skill and whose siblings share one parent
  (the ordinary `<skillsRoot>/<name>` shape). rsync the N remote skill directories into a local
  `<skillsRoot>/.pull.staging-<uuid>/` in **one** call (no trailing slash on the sources, so rsync creates
  `<staging>/<skill>` for each), then promote each by a local `rename` and remove the staging root.
- Anything outside that shape (a symlinked root, a different parent, an unsafe name, fewer than 2) goes the per-skill
  path unchanged.
- Any batch failure — rsync missing or failed, or a promote that cannot rename — falls back to `pullSkillDirectory`
  per skill, so a failure stays the failing skill's (#623) and a missing rsync keeps #407's `export-skill` fallback.
- The staging root is removed in `finally` in every case (#426: nothing left behind).

The rsync `--delete` flag stays (pull reproduces the remote tree, issue 407).

## 3. Criteria

1. **One rsync.** Three changed skills pull with `rsync -az` ×1 and all three land as real trees (criterion seen red
   at 3 before the change; after, 1).
2. The full SyncSkill suite (`npm test`: typecheck + 99 files / 1,185 tests at this commit) is green, so push batching,
   per-skill fallback, deletions and conflicts are unchanged.

## 4. What this buys

The per-skill term leaves the pull: an N-skill pull opens one rsync instead of N, so `N` no longer multiplies the
process and connection cost of a pull. It does not change the bytes transferred (O(changed files), as before), and the
pull still reads the manifest/scan once per server.

## 5. Limits

- The batch is one rsync of N sources to one destination; rsync still walks each source, so per-skill *file* work is
  unchanged — the saving is process/connection setup only.
- A target outside the shared-parent shape goes per skill (correct, slower); this is not measured in production yet.
- Real-sshd timing is not re-measured here (the 2026-12-08 bench measured push); the counted criterion is the oracle.
