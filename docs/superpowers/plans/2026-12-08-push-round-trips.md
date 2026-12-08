# Plan: push round trips 9 → 5 (Orca #644)

Spec: `docs/superpowers/specs/2026-12-08-push-round-trips-design.md` (reviewed; §6 disposition). Branch
`perf/644-push-round-trips`. Each task: failing criterion first, then the change, then its mutant shown red in a
`git clone --local` copy (never in this worktree), then `npm test` for the touched area.

1. **Shared md5 parser + M1 prepare.** `src/core/transport.ts`: a `parseReceiverMd5(stdout)` (sentinel first, else the
   first 32-hex word on a line naming `sync_receiver.mjs`); `receiverNeedsUpdate` uses it; `deployReceiver` replaces its
   `mkdir` call and the `receiverNeedsUpdate` call with one `sh -c` prepare (spec M1). Rewrite the ordered mock tests that
   encode two calls by intent (spec criterion 6). Criteria: spec 4.2. Mutants: no-hash ⇒ current; first-word parse.
2. **M2.** `fetchRemoteState` returns the scan's listing (`sort(keys(remote_hashes) ∪ unreadable)`); `prepareManifest`'s
   result carries it for non-dry runs; push's safety net and cleanup view use it; `listRemoteSkills` is no longer called
   from push. Criteria: spec 4.3. Mutant: drop `∪ unreadable`.
3. **M3.** Receiver `finish-push` (spec M3); `transport.ts` `finishPush(server, runtime, manifest, receiverConfig,
   {preserveRemoteSkills})` sending `{manifest: serializeManifest(m), receiver_config: <exact cat text>, preserve_remote_skills}`
   via `askReceiver`, checking `links_applied`; push calls it instead of `pushManifest` + `applyRemoteLinks`.
   `tests/helpers/local-remote.ts` `remoteWrites` counts ` finish-push`. Criteria: spec 4.4, 4.5. Mutants: plain
   `JSON.stringify` manifest; aborted push still calls finish-push.
4. **Counts.** `tests/integration/batched-push.test.ts` (or a sibling) asserts the ordered `ssh`/`rsync` lines for a
   current and a fresh receiver (spec 4.1). Mutants: keep `ls`; keep the separate md5sum; keep `write-manifest`.
5. **Measure.** Fake-remote bench `docs/research/2026-12-08-batched-push-bench.mts` and the Orca real-SSH bench
   (`Orca/docs/research/2026-12-08-syncskill-real-ssh-push.mjs`), before/after; numbers into the commit message.
