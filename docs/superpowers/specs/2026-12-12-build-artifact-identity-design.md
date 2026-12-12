# SyncSkill build artifact identity

Issue: #687 (owner follow-up, 2026-12-12). Owner ruling: fix the artifact digest now; do not build a release/rollback
subsystem in this change.

## Problem

`npm run build` runs `tsc`, then `node scripts/write-build-info.mjs`, then copies `skills/` and `src/receiver/` into
`dist/`. The digest is therefore computed before four files exist in the final artifact: three receiver files and one
skills file. A clean build records 34 files while the final `dist/` has 38. An incremental build can look consistent
only because the previous copy is still present; the ordering bug is still there.

`tests/setup/build-dist.ts` writes its build stamp (`dist/.build-inputs.json`) after `npm run build` returns. That
mutates the artifact after its digest was recorded, so even a corrected digest stops matching once the tests run.

## Change

1. `package.json` clears the generated `dist` directory before `tsc`, copies skills and receiver assets, then writes
   `build-info.json`. This removes output from deleted sources and the former in-tree test stamp from incremental builds.
2. The test stamp moves to `.cache/syncskill-build/.build-inputs.json` at the checkout root. Two checkouts can share dependencies
   without sharing this stamp. Include the build-info writer among the stamp inputs.
3. `scripts/write-build-info.mjs` keeps its schema and `dirty` semantics. It gains no new mode.

## Criteria

1. After removing `dist` and running `npm run build`, the recorded `files` equals the number of regular files under
   `dist/` excluding `build-info.json`, and an independent recomputation of `treeSha256` (path, byte length, sha256 per
   file, sorted rows, newline-joined, sha256) equals the recorded value.
2. The four files `receiver/bootstrap_remote.sh`, `receiver/sync_receiver.d.mts`, `receiver/sync_receiver.mjs` and
   `skills/syncskill/SKILL.md` are inside the recorded digest.
3. Running the Vitest setup twice does not change `dist/build-info.json` or the tree digest.
4. Regression: `npm test` passes with the same suite selection as before; `--help --json` still reports the same
   `build` shape, and `dirty` keeps its meaning.

Not in this change (owner ruling): `release build/use/rollback` verbs and restored prior builds. The isolated A→B→A
artifact check can be done by copying a built `dist/` aside and comparing its own `build-info.json`, without product
verbs.

## Test anchors

- `tests/integration/build-identity.test.ts`: after the suite's setup build, recorded `files` and a recomputed digest
  match the final `dist/`; the four copied paths are covered; the build script's copy steps precede
  `write-build-info`.
- `tests/unit/build-dist-setup.test.ts`: the stamp path is outside `dist/`; writing it leaves the artifact unchanged.

## Review follow-up

The stamp records both the input digest and the SHA-256 of the build-info bytes from the completed build. Otherwise a
manual build of different inputs can leave a stamp that claims the previous artifact after the inputs are restored.
The named test covers this substitution. Only the root `build-info.json` is excluded from the artifact digest; a
runtime asset with the same basename is covered. A generated directory is cleared at build start, so a failed build
must be rebuilt before the CLI is used again. Build candidates away from a linked CLI that needs to remain usable.
