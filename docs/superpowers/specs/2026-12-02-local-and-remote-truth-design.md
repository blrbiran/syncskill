# Local and Remote Truth

Status: design for tester issues #619, #620, #621, #623, #626 (ledger `orca_archived_files/issue-20261023.md`); 2026-12-02. Author: Claude agent (Opus 5.5), worktree `.claude/worktrees/truth-spec`, branch `docs/local-remote-truth-spec`, based on syncskill `5b74b15`. No code was changed, no SSH was run, `~/.syncskill` was not read. Every file:line below was read at `5b74b15` (`sed -n`/`grep -n` on the file named); re-measure before quoting.

## 1. Problem

The sync engine has two "truths" and reads neither correctly.

**Local truth** is `buildLocalSkillHashes()` (`src/core/manifest.ts:74-82`), which lists only real directories under `${syncDir}/skills/` (`listLocalSkillNames`, `:10-27`). A plain local source (`sources.<s>.type=local` without `archive_path`) never materializes into `skills/` (`src/source.ts:1414`), while the linker (`resolveConfiguredSkillSourceDir`, `src/linker.ts:261-295`) and doctor (`discoverExistingSkills`, `src/config/config-doctor.ts:40-53`) both honour it. A migrated skill whose content lives in `sources.*.path` therefore reads `local_hash=null`. With `remote_hash == recorded_hash`, `classifySkillDelta(null, X, X)` is `push/local-changed` (`src/core/conflict.ts:42-44`); `isLocalDeletion` (`src/core/sync_engine.ts:1374-1376`) makes it a deletion in the dry run (`:648`), and `orphansForCleanup` (`:1290-1309`) admits it because `recorded_hash` is non-null (#472's guard only covers `recorded_hash=null`). The tester's real config plans to delete 23 remote skills (#621).

**Remote truth** is the remote `manifest.json`, a snapshot the receiver writes only during `apply` (`src/receiver/sync_receiver.mjs:690-700`). `fetchRemoteState` (`sync_engine.ts:1021-1024`) never hashes remote files, so a direct remote edit is invisible: `pull` reports `pulled:0`, and a later `push` of a local edit silently overwrites what should be a conflict (#620). The only path that does hash, `refresh --remote`, calls `scan-skills`, which counts `entry.isDirectory()` in the agent dirs (`sync_receiver.mjs:483`) while `apply` puts symlinks there (`:648`); the result is `remote_hashes:{}`, which `rebuildRemoteManifestFromHashes` (`manifest.ts:208-234`, full set at `:213`) treats as the complete remote, and `refreshRemoteManifestFromServer` (`src/core/transport.ts:294-335`) writes the empty manifest to the remote, then `src/refresh.ts:93` writes it locally. Exit 0, no warning; our own `no-remote-agents` warning (`sync_engine.ts:569-573`) tells users to run it (#619).

**Manifest version.** Neither `fetchRemoteManifest` (`transport.ts:703-711`, plain spread) nor `loadServerManifest` (`manifest.ts:104-139`, `normalizeSkillState` at `:380-397` maps unknown shapes to all-null) checks `version`. The tester's server 1 holds a legacy `version:2` manifest (`skills.<n>.hash`, no `remote_hash`).

**Inferred, not executed (verify in a fixture before relying on it):** with that v2 manifest a real `push 1` reads `remote_hash=undefined` for every skill; the filter at `sync_engine.ts:1008` (`!== null`) keeps `undefined`, `applyRemoteSnapshot` (`manifest.ts:182-205`, `?? null`) turns it into `null`. The 23 skills become `classify(null, null, X)` = `skip/in-sync`, so they never reach `pushSkillDirectory` and #623's transport error does not fire; `orphansForCleanup` still returns them (local null, recorded non-null), `cleanupEnsureAllowed` (`:1068-1085`) sees a baseline and does not block, so `--yes-destructive` (or "y" at the prompt) deletes them. The 24 on-disk skills become `classify(X, null, X)` = `pull/remote-changed`, i.e. "deleted remotely". The live hazard is therefore not only behind #623.

**#623.** The real run pushes `finalPushedSkills` unsplit (`sync_engine.ts:671`); the dry run splits it (`:648`). The local-deletion filter at `:630` applies only when include is `unset`. A missing directory reaches `pushSkillDirectory` → rsync stat failure → `E_REMOTE_TRANSPORT` (`transport.ts:830-841`) → exit 5, later skills not pushed, `failed` empty. Fixing only this would make the real run reach `:683`/`:710` and delete the 23. "Create the dir so the plan matches" would `rsync --delete` an empty tree over the remote.

**#626.** `diagnoseConfig` (`config-doctor.ts:399-440`) checks no `servers.*`. `node_bin` is a remote path; it cannot be checked locally. `probeServer` (`src/core/server.ts:260`) is reachable only from the config UI (`src/config/config-ui.ts:306`). Old receivers are already replaced by md5 (`transport.ts:427-479`). `LINK_DANGLING` already names the target and the fix (`config-doctor.ts:380-384`).

## 2. Human rulings (fixed; not reopened here)

R1. Fix order: #621 before #623; deletion must never become reachable for source-backed skills.
R2. Dry run stays SSH-free (#555, `ad35bed`, on `main`); its output says remote state comes from cache. Non-read-only commands recompute remote hashes from disk; the manifest is only the baseline (`recorded_hash`).
R3. Hash the canonical `${remoteRoot}/skills/*` copies, not agent dirs. An empty scan never overwrites a non-empty manifest. A non-v1 manifest is `E_REMOTE_MANIFEST_LEGACY` (exit 8) with a hint to rebuild via `refresh <server> --remote`. No automatic v2→v1 hash migration.
R4. The engine recognises configured local sources through the same discovery as doctor; when sources cannot be fully read, no deletion is authorised (#486); "missing on disk but found in a source" is not a deletion; truly missing gets an explicit `missing-local` state. `--no-refresh` keeps reading stored state, marked unrefreshed.
R5. Real run and dry run share one deletion/push split; stat the source before `pushSkillDirectory`; missing ⇒ skip with a named warning and continue. In the local-source scenario the push deletion set is empty.
R6. Doctor gains an include-vs-engine-visible check as a WARNING (an error would trip the preflight gate at `src/index.ts:1597-1601` and block recovery commands). `remote probe <server>` is optional, decided by cost (§5.6).
R7. Exit codes follow spec §11.3; new codes must slot into that table (another branch is remapping existing codes).

**Consequences for the issue criteria (R2/R4 win over the ledger text, Rule 7):** #620 criteria 2-3 ask that `status` and `--dry-run` see a direct remote edit; under R2 they cannot without SSH. They become: after `refresh <server> --remote` (or any non-read-only command) `status` shows `remote-changed`, and every read-only output carries `remote_state.source="cache"` with its timestamp. #621 criterion 1 asks `--no-refresh` not to say `in-sync`; under R4 it shows the stored row with `unrefreshed: true`. #626 criterion 1 (`node_bin` in doctor) moves to `remote probe`; criterion 3 is met by the engine's version check (§5.3), since md5 already redeploys old receivers.

## 3. Open design point (a): where a source-backed skill is hashed and pushed from

**A1 — Resolve in place.** One resolver returns, per skill name, the managed dir `skills/<n>` if it is a real directory, else the absolute path from a readable local source; hash and rsync read that path. Same order as `resolveConfiguredSkillSourceDir` (linker) and the same discovery as doctor. No copies; edits in the source repo are seen at once.
**A2 — Materialize into `skills/`.** `update`/migration copies source skills into `skills/`; the engine keeps reading only `skills/`. One location, engine unchanged; but a second copy that goes stale the moment the user edits the source, a migration step every existing user must run, and a new "which copy wins" question when they diverge.
**A3 — Symlink `skills/<n>` → source path.** Cheap, but `listLocalSkillNames` filters `isDirectory()` (symlinks invisible: exactly the #619 bug class), and every writer into `skills/` (pull, restore) would write through into the user's repo without saying so.

**Recommendation: A1.** It is the rule the linker and doctor already apply, so the engine stops being the one component with a different answer (the root of #621). No new on-disk state, no migration copy.

**Strongest counter-argument.** A1 makes the engine read, and potentially write, outside `${syncDir}`: `pull` of a source-backed skill would overwrite files in the user's own source repo, and a source root that is itself a git checkout could push `.git/`. A2 keeps every write inside the sync dir. *Answer:* A1 is adopted for reading and pushing only. Pull into a source-backed path is not done in this round: such a skill is `skipped` with `pull-source-backed` (§5.4), which is reversible and loses nothing (the remote copy stays). Hash and transfer must use the identical file set (§6 I7), so the `.git/` case is decided by one exclusion list shared by both, not by two code paths. If the human later wants pull to write into sources, that is a separate decision (§9 Q1).

## 4. Open design point (b): how remote truth is obtained

**B1 — Redefine `scan-skills`.** It already returns `{manifest, remote_hashes}`, exactly the shape the engine needs. Change it to hash real directories in `${remoteRoot}/skills/` (skip dot entries: `.<n>.staging-*`, `transport.ts:828`) and return `manifest_version`; `fetchRemoteState` calls `scan-skills` instead of `manifest`. Zero extra SSH calls for push/pull/sync (one call replaced), and `refresh --remote` drops its separate `manifest` call (`transport.ts:301`). Only caller today is `refreshRemoteManifestFromServer` (`grep -rn scan-skills src`); the receiver is redeployed whenever its md5 differs, so controller and receiver never disagree on the verb's meaning.
**B2 — New verb `hash-skills`, keep `scan-skills`.** Same work, no semantic change to an existing verb; but two verbs where one is wrong by construction (agent dirs hold symlinks), plus one extra SSH call per command (R2 budgets one, via #538 reuse).
**B3 — Fold hashes into `manifest`.** Zero extra calls, but `manifest` is also used by `probeServerAccess` (`transport.ts:392`) and its output is the baseline; mixing live hashes into it blurs exactly the baseline/truth line R2 draws.

**Recommendation: B1.**

**Strongest counter-argument.** Hashing every remote skill on every push/pull reads all remote bytes each time; with large skill trees on a slow disk this is a cost the manifest snapshot avoided, and redefining a verb in place makes an old-controller/new-receiver mix (e.g. two syncskill versions on two laptops sharing one server) silently disagree. *Answer:* the second case already exists for every verb and is resolved by the md5 redeploy on each command (`deployReceiver`, `transport.ts:441-479`), which runs before `scan-skills`; the receiver on disk is always the caller's. The cost is bounded by skill size (KB–MB) and buys the property R2 requires; if it ever matters, an mtime cache inside the receiver can be added without changing the protocol.

## 5. Design

### 5.1 One local resolver (R4, A1)

New `resolveLocalSkills(homeDir, config): { skills: Map<name, {path, origin: 'managed' | 'source:<s>'}>, unreadableSources: string[] }` in `src/core/manifest.ts` (or a small sibling module), built from `listLocalSkillNames` plus `discoverActiveSourceSkillNamesWithFailures` (`src/source.ts:2579`) extended to return `absolutePath` (it already has it via `DiscoveredSkill`, `:318-341`). Managed dir wins over source (linker order). Two sources providing the same name ⇒ the name goes to `unreadableSources`-equivalent `ambiguous` and is treated as unverifiable. Callers: `prepareManifest` (`sync_engine.ts:971`), `refreshLocalManifest`, `status`, doctor's new check. `buildLocalSkillHashes` hashes `resolved.path`.

Per-skill local presence, derived once:
- `present` — resolved; `local_hash` = hash of that path.
- `missing` — not resolved and `unreadableSources` is empty.
- `unverifiable` — not resolved and ≥1 source unreadable or ambiguous.

### 5.2 Manifest status

Add `ManifestStatus` value `missing-local` (`manifest.ts:42`): `local_hash=null`, `recorded_hash≠null`, presence `missing` or `unverifiable`, with field `local_presence: 'missing' | 'unverifiable'`. Direction `skip`. `classifySkillDelta` stays pure; `reconcileManifest` applies `missing-local` before it, so `classify(null, X, X)` is never reached for a recorded skill without local content. `normalizeSkillState` accepts the new status. `status` and `diff` print it; `status --json` adds `local_presence`.

`--no-refresh` (`refresh.ts:49-55`): rows are stored state; every row and the JSON envelope carry `unrefreshed: true`. No semantic change otherwise.

### 5.3 Remote truth (R2, R3, B1)

Receiver `scan-skills` output: `{ manifest_version, manifest, remote_hashes, unreadable: [names] }`. It lists non-dot entries of `${remoteRoot}/skills/`; real directories are hashed; any other entry type (symlink, file) is named in `unreadable` and gets no hash. Agent dirs are no longer read; the "Missing remote skill root" throw in `scan-skills` (`sync_receiver.mjs:476-481`) goes away with them (`scan-agents` keeps its own, `:512`).

Controller, for every non-read-only command (`push`, `pull`, `sync`, `refresh --remote`), after `deployReceiver`:
1. If `manifest_version` is present and ≠ 1 and the command is not `refresh --remote` ⇒ `E_REMOTE_MANIFEST_LEGACY`, exit 8, nothing written locally or remotely. Hint: `syncskill refresh <server> --remote` rebuilds the manifest from the remote disk.
2. If `remote_hashes` is empty and either the remote manifest (v1) or the local `manifests/<server>.json` has ≥1 skill with non-null `remote_hash` ⇒ `E_REMOTE_SCAN_EMPTY`, exit 8, nothing written. Hint names the remote `skills/` path and both manifests' skill counts.
3. `remote_hash[n]` = `remote_hashes[n]` if present; `null` if the skill dir is absent; names in `unreadable` keep their previous value and are marked `remote_presence: 'unverifiable'` (never a remote deletion, never pulled).
4. `recorded_hash` comes from the local manifest only (baseline). The remote manifest contributes nothing to classification.

`refresh --remote` rebuilds the full set from `remote_hashes` (now correct by construction), keeps local `recorded_hash`, and accepts a legacy manifest as input (that is its job under R3). Before the receiver's `write-manifest` replaces a non-v1 file, it copies it once to `manifest.legacy-v<N>.json` (never overwritten if it exists); the ordinary `.bak` (`sync_receiver.mjs:164-188`) is overwritten on the next write and is not enough.

`loadServerManifest`: a local file whose `version` is present and ≠ 1 is not silently normalized to all-null; it raises the same `E_REMOTE_MANIFEST_LEGACY` code with `side: "local"` and hint `refresh <server> --remote`. (One code, two sides; no third code.)

Read-only commands (`status`, `diff`, every `--dry-run`): unchanged SSH-free path (`prepareManifest(readOnly)`, `sync_engine.ts:981-983`). Output adds `remote_state: { source: "cache", as_of: <manifest.updated_at> }` in JSON and one human line `remote state from cache (as of …); run without --dry-run or \`refresh <server> --remote\` to read the remote disk`.

### 5.4 One push plan (R5)

New pure `planPush(manifest, presence, included, includeState, remoteSkills, options) → { content[], deletions[], skipped[], warnings[] }`, called by both the dry-run branch (`sync_engine.ts:637-660`) and the real run (`:665-715`). The dry run renders it; the real run executes it. The `preserveRemoteSkills` filter (`:630`) and the dry-run-only `manifestDeletions` (`:648`) fold into it.

- `content`: direction `push`, presence `present`.
- `deletions`: local deletions with presence `missing` (never `unverifiable`, never a source-backed `present`) ∪ `orphansForCleanup` with `localSkillSet` built from presence `present` (not `local_hash !== null`), so a source-backed skill is never an orphan. Still gated by the existing approval (`cleanupEnsureAllowed`, prompt, `--yes-destructive`).
- `skipped` with warning:
  - `local-presence-unverifiable` — presence `unverifiable`; detail names the unreadable sources.
  - `pull-source-backed` — (pull plan only) a source-backed skill whose remote changed; content left as is (§3).
  - `included-not-local` — unchanged (#472).

Executor: before each `pushSkillDirectory`, `stat(resolved.path)`; missing (raced since planning) ⇒ add to `skipped` with `local-skill-missing`, continue. A transport error on one skill is recorded in `failed[]` with its code and the loop continues; the command exits 5 if `failed` is non-empty (spec §11.3 "at least one target" rule is per server, not per skill; per-skill failure is a failure). Deletions run after all content pushes.

### 5.5 Doctor (R6)

New warning `INCLUDE_NOT_VISIBLE` in `diagnoseConfig`: for each `servers.<n>.skills.include` list, names that `resolveLocalSkills` does not resolve. One item per server, listing names (capped at 20 + count). Severity warning (never error: R6). Suggestion: `materialize them, add their source, or remove them from servers.<n>.skills.include; push will skip them`. If any source is unreadable, the message says the list may be incomplete. Doctor does not check `node_bin` (remote path).

### 5.6 `remote probe <server>` (R6, decided: include)

Cost: one commander subcommand that wraps the existing `probeServer` (`server.ts:260`) plus a `manifest-version` line from `scan-skills` and `--json`. ~40 lines, no new transport. Benefit: the only place a wrong `servers.<n>.node_bin` (#626) or a legacy remote manifest is reported before a push. It deploys/updates the receiver (as the config-UI "test" already does); help text and JSON (`receiver_updated: bool`) say so. Exit: 0 all checks ok; 5 transport; 8 receiver, node, or manifest version.

## 6. Data-safety invariants

I1. No skill whose local presence is `present` (managed or source) or `unverifiable` is ever in a push deletion set, dry run or real.
I2. Dry run and real run derive `deleted`/`pushed`/`skipped` from the same `planPush` output for the same inputs.
I3. An empty remote scan never replaces a non-empty manifest, remote or local (R3); absence of evidence is not a deletion grant (#449/#480 family).
I4. A non-v1 manifest is never interpreted; only `refresh --remote` may replace it, and the original survives as `manifest.legacy-v<N>.json`.
I5. `remote_hash` used for classification in non-read-only commands comes from the remote disk in the same command; the remote manifest is never a source of `remote_hash`.
I6. An entry that cannot be read on either side (unreadable source, non-directory remote entry) is neither deleted nor overwritten.
I7. For a given skill path, the file set hashed equals the file set transferred (shared exclusion list; today: symlinks skipped by hash, `collectFileEntries` `manifest.ts:434-464`; rsync must match).
I8. Read-only commands send no SSH (R2, unchanged).

## 7. Exit and error codes (slot into §11.3/§11.4)

| Code | Severity | Exit | When |
|---|---|---|---|
| `E_REMOTE_MANIFEST_LEGACY` | error | 8 | remote or local manifest `version` ≠ 1 outside `refresh --remote`; `side: remote|local` |
| `E_REMOTE_SCAN_EMPTY` | error | 8 | `scan-skills` returned no hashes while a manifest lists remote skills |
| `local-presence-unverifiable` | warning | — | push/pull plan: skill not resolved and a source is unreadable/ambiguous |
| `local-skill-missing` | warning | — | executor: resolved path vanished between plan and push |
| `pull-source-backed` | warning | — | pull plan: remote changed a source-backed skill; not written |
| `INCLUDE_NOT_VISIBLE` | warning | — | doctor: include names not visible to the engine |

Both new `E_*` codes map to `ExitCode.REMOTE_INCONSISTENT` in `errorCodeToExitCode` (`src/cli/exit-codes.ts:33-60`); if the in-flight remap branch renames that constant, they follow it. Lowercase push warnings match the existing `included-not-local` / `no-remote-agents` convention (Rule 11). New manifest status `missing-local` and fields `local_presence`, `remote_presence`, `unrefreshed`, `remote_state` are additive to §11.6.2/§11.6.15.

## 8. Migration of existing state

The tester's machine: local `manifests/1.json` with 32 entries, 28 of them not under `skills/` (23 with `recorded_hash` non-null, 5 null), content for 28 in `sources.*.path`; remote server 1 with a `version:2` manifest and 32 real skill dirs.

1. **Step 0 lands first** (version guard, §5.3 point 1). Until it lands, any real `push 1`/`pull 1` reads the v2 manifest as "every `remote_hash` null" (§1, inferred). This is a small, separable change and does not conflict with R1.
2. After the full change, the first `push 1`/`pull 1` stops with `E_REMOTE_MANIFEST_LEGACY` and the hint. Nothing written.
3. The user runs `syncskill refresh 1 --remote`: receiver hashes the 32 real dirs; the manifest is rebuilt with those `remote_hash`es, local `recorded_hash` kept; the v2 file is kept as `manifest.legacy-v2.json`.
4. The next command resolves the 28 through their sources (`present`). For each: `local == remote` ⇒ `in-sync` (whatever `recorded_hash` says; `classifySkillDelta` checks equality first, `conflict.ts:28-30`), and the baseline is re-recorded on the next successful push/pull. `local ≠ remote` with both ≠ recorded ⇒ `conflict`, never an automatic overwrite. If the old tool's hash algorithm differs from today's, this is where it shows: as conflicts, not deletions. No hash migration (R3).
5. Skills whose source is unreadable stay `missing-local / unverifiable`, skipped with a warning; nothing deleted.
6. Doctor reports `INCLUDE_NOT_VISIBLE` only for names that are truly nowhere.

No automatic rewrite of the user's `config.json`, manifests, or `skills/`.

## 9. Open questions for the human

Q1 (crosses a boundary). Should `pull` ever write a remote change into a source-backed skill's directory (the user's own source repo, outside `${syncDir}`)? This design skips it with `pull-source-backed` (reversible, nothing lost). Writing there would need its own backup rule; evenly balanced between "round trip works" and "syncskill never writes into user repos".

Q2 (irreversible on the tester's real remote). Step 3 of §8 rewrites server 1's `manifest.json`. The design keeps `manifest.legacy-v2.json`; confirm that a human, not an agent, runs that first `refresh 1 --remote` on the real server.

## 10. Test plan and acceptance criteria

All fixtures are in temp dirs via `--sync-dir` and the fake runtime (`tests/helpers/fake-ssh.ts`); the receiver is executed locally with `node src/receiver/sync_receiver.mjs` against a temp root, as `tests/integration/transport.test.ts:765` already does. No criterion touches `~/.syncskill` or real SSH. New tests live in `tests/integration/local-remote-truth.test.ts` (engine/CLI) and `tests/unit/local-presence.test.ts` (resolver, `planPush`). Each criterion is one command; exit 0 = pass. Each names the mutation that must turn it red; the implementer runs that mutation in a `git clone --local` copy and records the red run.

| # | Command (exit 0 = pass) | What it asserts | Mutation that must turn it red |
|---|---|---|---|
| C1 | `npx vitest run tests/integration/transport.test.ts -t "scan-skills hashes canonical skills dir"` | receiver root with `skills/demo-a` real dir and `agents/claude/demo-a` symlink ⇒ `remote_hashes` has `demo-a`; `.demo-a.staging-x` not listed | restore `entries.filter(e => e.isDirectory())` over the agent dir |
| C2 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "refresh --remote keeps the skill set"` | after push, `refresh --remote` leaves remote + local manifest key sets equal, `updated_at` advances | make `scan-skills` return `{}` again **and** delete the empty-scan guard |
| C3 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "empty scan is refused"` | `remote_hashes={}` with non-empty manifest ⇒ exit 8, `E_REMOTE_SCAN_EMPTY`, both manifests byte-identical | delete the guard in §5.3 point 2 |
| C4 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "legacy remote manifest stops push"` | v2 remote manifest ⇒ `push` exits 8 `E_REMOTE_MANIFEST_LEGACY`, fake runtime shows no `rsync`, no `write-manifest`, no `rm` | remove the version check |
| C5 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "refresh rebuilds legacy and keeps original"` | `refresh --remote` over v2 ⇒ v1 manifest with disk hashes, `manifest.legacy-v2.json` byte-equal to the original | drop the legacy copy in `write-manifest` |
| C6 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "direct remote edit is pulled"` | push, edit remote `skills/p/SKILL.md`, `pull --json` ⇒ `pulled:1`, local content = remote | make `fetchRemoteState` read `remote_hash` from the manifest again |
| C7 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "remote edit plus local edit is a conflict"` | both sides edited ⇒ `push` reports conflict, remote file unchanged | same as C6 |
| C8 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "dry run says cache and sends no ssh"` | `push --dry-run --json` has `remote_state.source=="cache"`, fake runtime `calls.length===0` | remove `remote_state` from the plan, or route dry run through `fetchRemoteState` |
| C9 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "source-backed skills are not deleted"` | fixture of §8: 3 skills only in a local source, recorded non-null, remote has them ⇒ `push --dry-run` and `push --yes-destructive` both `deleted: []`, fake runtime has no `rm` | make `planPush` build `localSkillSet` from `local_hash !== null` instead of presence |
| C10 | `npx vitest run tests/unit/local-presence.test.ts -t "unreadable source authorises no deletion"` | source path missing ⇒ presence `unverifiable`, `planPush.deletions` empty, warning `local-presence-unverifiable` | treat `unverifiable` as `missing` |
| C11 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "dry run and real run agree on deletions"` | managed `demo-b` removed ⇒ dry-run `deleted` == real-run `deleted` == `[demo-b]`; remote `skills/demo-b` and its agent symlinks gone; `demo-a` untouched | restore the real run's loop over the unsplit `finalPushedSkills` |
| C12 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "vanished dir is skipped not fatal"` | dir removed between plan and push (runtime hook) ⇒ `skipped` has it with `local-skill-missing`, later skills pushed, exit 0 | remove the `stat` before `pushSkillDirectory` |
| C13 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "status and push agree on missing-local"` | truly missing recorded skill ⇒ `status --json` status `missing-local`, `push --dry-run` lists it under `deleted`, not under `pushed` | drop `missing-local` from `reconcileManifest` (falls back to `local-changed`) |
| C14 | `npx vitest run tests/integration/local-remote-truth.test.ts -t "no-refresh marks rows unrefreshed"` | `status --no-refresh --json` rows carry `unrefreshed:true` | remove the marker |
| C15 | `npx vitest run tests/unit/config-doctor.test.ts -t "INCLUDE_NOT_VISIBLE"` | include name nowhere ⇒ one warning naming it; a source-backed name is not reported; doctor exit 0 | make the check use `listLocalSkillNames` only (source-backed name then reported), or raise it to error (exit ≠ 0) |
| C16 | `npx vitest run tests/integration/server-cli.test.ts -t "remote probe"` | fake runtime: ssh ok + receiver ok + v2 manifest ⇒ exit 8, JSON names `manifest-version` | drop the manifest-version check |
| C17 | `npm run build && npx tsc --noEmit` | builds | — |
| C18 | `npm test` (per AGENTS.md: unit + integration) | no regressions in `push-deletion-visibility`, `sync-engine`, `remote-refresh`, `read-only-commands` | — |

Rule 9 note: C1, C2 and C6 each assert on a value produced by the code under test after the call; none reads back a value the test itself wrote before the call. C2 needs both halves of its mutation because C3's guard would otherwise keep it green; C3 measures the guard alone.

## 11. Delivery order

1. Version guard (§5.3 point 1, local + remote) + C4. Smallest change that removes the inferred live hazard.
2. #621: resolver, presence, `missing-local`, `planPush` deletion rules, doctor `INCLUDE_NOT_VISIBLE` (C9, C10, C13, C14, C15).
3. #623: shared plan in both branches, `stat` before push, per-skill `failed[]` (C11, C12).
4. #619/#620: `scan-skills` redefinition, empty-scan guard, `fetchRemoteState` via `scan-skills`, legacy copy, dry-run `remote_state` (C1-C3, C5-C8).
5. `remote probe` (C16). Spec §11.3/§11.4/§11.6 rows and CHANGELOG with each step.
