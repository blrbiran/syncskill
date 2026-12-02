# Local and Remote Truth

Status: design for tester issues #619, #620, #621, #623, #626 (ledger `orca_archived_files/issue-20261023.md`); 2026-12-02. Author: Claude agent (Opus 5.5), worktree `.claude/worktrees/truth-spec`, branch `docs/local-remote-truth-spec`, based on syncskill `5b74b15`. Revised once after independent review (see "Revision 1" at the end). No code was changed, no SSH was run, `~/.syncskill` was not read. Every file:line below was read at `5b74b15` (`sed -n`/`grep -n` on the file named); re-measure before quoting.

## 1. Problem

The sync engine has two "truths" and reads neither correctly.

**Local truth** is `buildLocalSkillHashes()` (`src/core/manifest.ts:74-82`), which lists only real directories under `${syncDir}/skills/` (`listLocalSkillNames`, `:10-27`). A plain local source (`sources.<s>.type=local` without `archive_path`) never materializes into `skills/` (`src/source.ts:1414`). The linker (`resolveConfiguredSkillSourceDir`, `src/linker.ts:261-295`, via `resolveLinkedSkillSourcePath`, `src/source.ts:1621-1656`), doctor (`discoverExistingSkills`, `src/config/config-doctor.ts:40-53`) and the pull registry (`buildSkillsRegistry`, `src/source.ts:1661-1700`) all treat it as a skill. So a migrated skill whose content lives in `sources.*.path` reads `local_hash=null`. With `remote_hash == recorded_hash`, `classifySkillDelta(null, X, X)` gives `push/local-changed` (`src/core/conflict.ts:42-44`). `isLocalDeletion` (`src/core/sync_engine.ts:1374-1376`) then makes it a deletion in the dry run (`:648`), and `orphansForCleanup` (`:1290-1309`) admits it because `recorded_hash` is non-null (#472's guard only covers `recorded_hash=null`). The tester's real config plans to delete 23 remote skills (#621).

**Remote truth** is the remote `manifest.json`, a snapshot the receiver writes only during `apply` (`src/receiver/sync_receiver.mjs:690-700`). `fetchRemoteState` (`sync_engine.ts:1021-1024`) never hashes remote files. A direct remote edit is therefore invisible: `pull` reports `pulled:0`, and a later `push` of a local edit silently overwrites what should be a conflict (#620). The only path that does hash is `refresh --remote`. It calls `scan-skills`, which counts `entry.isDirectory()` in the agent dirs (`sync_receiver.mjs:483`), while `apply` puts symlinks there (`:648`). The result is `remote_hashes:{}`, which `rebuildRemoteManifestFromHashes` (`manifest.ts:208-234`, full set at `:213`) treats as the complete remote. `refreshRemoteManifestFromServer` (`src/core/transport.ts:294-335`) writes the empty manifest to the remote, then `src/refresh.ts:93` writes it locally. Exit 0, no warning, and our own `no-remote-agents` warning (`sync_engine.ts:569-573`) tells users to run it (#619).

**Manifest version.** `fetchRemoteManifest` (`transport.ts:703-711`) does a plain spread and does not check `version`. `loadServerManifest` (`manifest.ts:104-139`) does not check it either; `normalizeSkillState` (`:380-397`) maps any unknown shape to all-null. The tester's server 1 holds a legacy `version:2` manifest (`skills.<n>.hash`, no `remote_hash`).

**Inferred, not executed (to be reproduced red on `main` first, §10 C0):** with that v2 manifest, a real `push 1` reads `remote_hash=undefined` for every skill. The filter at `sync_engine.ts:1008` (`!== null`) keeps `undefined`, and `applyRemoteSnapshot` (`manifest.ts:182-205`, `?? null`) turns it into `null`.
- The 23 recorded-but-absent skills become `classify(null, null, X)` = `skip/in-sync`. They never reach `pushSkillDirectory`, so #623's transport error does not fire. `orphansForCleanup` still returns them (local null, recorded non-null), and `cleanupEnsureAllowed` (`:1068-1085`) sees a baseline and does not block. They are deleted when `cleanupShouldDelete` holds, i.e. `-y --yes-destructive` (`:1117-1119`), or when the user answers yes at the interactive prompt (`:1125-1127`). Under `--json`/`--no-interactive`, `--yes-destructive` without `-y` skips cleanup (`:1121-1123`).
- The 4 of the 32 manifest entries that are on disk become `classify(X, null, X)` = `pull/remote-changed`, i.e. "deleted remotely" (`isRemoteDeletionState`, `:1133-1135`). `pull 1 --on-deletion delete` would `rm` them at their registry path (`:869-873`).
The live hazard is therefore not only behind #623. The version guard (§5.3) blocks both paths.

**#623.** The real run pushes `finalPushedSkills` unsplit (`sync_engine.ts:671`); the dry run splits it (`:648`). The local-deletion filter at `:630` applies only when include is `unset`. A missing directory reaches `pushSkillDirectory`, rsync fails to stat it, and `E_REMOTE_TRANSPORT` (`transport.ts:830-841`) ends the run with exit 5: later skills are not pushed and `failed` is empty. Fixing only this would make the real run reach `:683`/`:710` and delete the 23. Creating the dir so the plan matches would `rsync --delete` an empty tree over the remote.

**Pull already writes into user source repos.** `pull` writes and `rm`s at `registry.skills[skill].path` (`sync_engine.ts:861-873`). For a local source, that path is `join(getMaterializedRootPath(...), skill)`, which is the user's own directory (`source.ts:1682-1700`, `:2641-2644`). Today the 28 source-backed skills escape this only because their `local_hash` is null. Once A1 (§3) makes them visible, every pull action would reach the user's repo unless it is gated (§5.4).

**#626.** `diagnoseConfig` (`config-doctor.ts:399-440`) checks no `servers.*`. `node_bin` is a remote path, so it cannot be checked locally. `probeServer` (`src/core/server.ts:260`) is reachable only from the config UI (`src/config/config-ui.ts:306`). Old receivers are already replaced by md5 (`transport.ts:427-479`). `LINK_DANGLING` already names the target and the fix (`config-doctor.ts:380-384`).

## 2. Human rulings (fixed; not reopened here)

R1. Fix order: #621 before #623; deletion must never become reachable for source-backed skills.
R2. Dry run stays SSH-free (#555, `ad35bed`, on `main`); its output says remote state comes from cache. Non-read-only commands recompute remote hashes from disk; the manifest is only the baseline (`recorded_hash`).
R3. Hash the canonical `${remoteRoot}/skills/*` copies, not agent dirs. An empty scan never overwrites a non-empty manifest. A non-v1 remote manifest is `E_REMOTE_MANIFEST_LEGACY` (exit 8) with a hint to rebuild via `refresh <server> --remote`. No automatic v2→v1 hash migration.
R4. The engine recognises configured local sources through the same discovery as the linker/doctor. When sources cannot be fully read, no deletion is authorised (#486). "Missing on disk but found in a source" is not a deletion. Truly missing gets an explicit `missing-local` state. `--no-refresh` keeps reading stored state, marked unrefreshed.
R5. Real run and dry run share one deletion/push split. Stat the source before `pushSkillDirectory`; if it is missing, skip with a named warning and continue. In the local-source scenario the push deletion set is empty.
R6. Doctor gains an include-vs-engine-visible check as a WARNING. An error would trip the preflight gate (`src/index.ts:1597-1601`) and block recovery commands.
R7. Exit codes follow spec §11.3; new codes must slot into that table (another branch is remapping existing codes).
R8 (controller, 2026-12-02, Q1). Pull never touches a source-backed path. Writes, deletions and keep-remote conflict resolutions are all skipped with a warning. Writing into user repos would later need an explicit opt-in switch.
R9 (controller, 2026-12-02, Q2). On a real server, the first `refresh --remote` is run by a human, in the order of §8.
R10 (controller, 2026-12-02). `remote probe` moves to a separate PR (§12). The `.git` exclusion promise is dropped; current behaviour is recorded and the exclusion is a follow-up. There is no `ambiguous` state; the linker's resolver is reused.

**Consequences for the issue criteria (rulings win over the ledger text, Rule 7):**
- #620 criteria 2-3: after `refresh <server> --remote` (or any non-read-only command), `status` shows `remote-changed`. Every read-only output carries `remote_state.source="cache"`.
- #621 criterion 1: `--no-refresh` shows the stored row with `unrefreshed: true`.
- #626 criterion 1 (`node_bin`) moves to the `remote probe` follow-up.
- #626 criterion 3 is met by the engine's version check, since md5 already redeploys old receivers.

## 3. Open design point (a): where a source-backed skill is hashed and pushed from

**A1: resolve in place.** Per skill name, use the managed dir `skills/<n>` if it is a real directory. Otherwise use `resolveLinkedSkillSourcePath` (ownership table first, then the first config source that has it and does not ignore it; `source.ts:1634-1651`). Hash and rsync read that path. This is the linker's exact rule. There are no copies, and edits in the source repo are seen at once.
**A2: materialize into `skills/`.** `update` or migration copies source skills into `skills/`, and the engine keeps reading only `skills/`. One location, engine unchanged. But it creates a second copy that goes stale the moment the user edits the source, adds a migration step for every existing user, and raises a new "which copy wins" question.
**A3: symlink `skills/<n>` to the source path.** `listLocalSkillNames` filters `isDirectory()`, so symlinks are invisible (the #619 bug class), and every writer into `skills/` would write through into the user's repo silently.

**Recommendation: A1.** It is the rule the linker, doctor and pull registry already apply, so the engine stops being the one component with a different answer, which is the root of #621.

**Strongest counter-argument.** A1 makes these skills visible to the engine, and the existing pull path already writes and deletes at the registry path, which for local sources is the user's repo (§1). A2 would confine every write to `${syncDir}`. *Answer:* the exposure is not created by A1, because pull already targets those paths today. A1 only removes the accident (`local_hash=null`) that hides them. R8 closes it explicitly: every pull action on a source-backed skill is skipped with `pull-source-backed` (§5.4), with a criterion whose mutation narrows the gate (C20).

## 4. Open design point (b): how remote truth is obtained

**B1: redefine `scan-skills`.** It already returns `{manifest, remote_hashes}`, the shape the engine needs. Change it to hash real directories in `${remoteRoot}/skills/` (skipping dot entries such as `.<n>.staging-*`, `transport.ts:828`) and to return `manifest_version`; `fetchRemoteState` then calls `scan-skills` instead of `manifest`. That adds zero SSH calls for push/pull/sync (one call is replaced), and `refresh --remote` drops its separate `manifest` call (`transport.ts:301`). Its only caller today is `refreshRemoteManifestFromServer`.
**B2: new verb `hash-skills`, keep `scan-skills`.** Same work, no semantic change to an existing verb. But it leaves two verbs, one wrong by construction, plus one extra SSH call per command.
**B3: fold hashes into `manifest`.** Zero extra calls. But `manifest` is also used by `probeServerAccess` (`transport.ts:392`) as the baseline, and mixing live hashes in blurs the baseline/truth line R2 draws.

**Recommendation: B1.**

**Strongest counter-argument.** Two costs:
- Hashing every remote skill on every push/pull reads all remote bytes each time.
- Redefining a verb in place breaks mixed fleets. When two machines with different syncskill versions share one server, each command's md5 check redeploys its own receiver, so the receiver flips back and forth. An old controller's `refresh --remote` reinstalls the old `scan-skills` and has no empty-scan guard.

*Answer:* the cost is bounded by skill size (KB–MB). The mixed-fleet hazard exists for any receiver change and cannot be fixed from the new side. The CHANGELOG states that every machine syncing to a server must be upgraded together (§11, step 1). The new controller is safe either way because its guards run after its own redeploy.

## 5. Design

### 5.1 One local resolver (R4, A1, R10)

New `resolveLocalSkills(homeDir, config) → { skills: Map<name, {path, origin: 'managed' | 'source:<s>'}>, ignored: Set<name>, sourcesComplete: boolean }`.
- The managed dirs come from `listLocalSkillNames`; every other name comes from `resolveLinkedSkillSourcePath` (the linker's own function, reused, not reimplemented).
- `sourcesComplete` is `discoverActiveSourceSkillNamesWithFailures(...).unreadable.length === 0` (`source.ts:2579`).
- `ignored` collects names a readable source lists but ignores.
- Callers: `prepareManifest` (`sync_engine.ts:971`), `refreshLocalManifest`, `status`, doctor's new check.
- `buildLocalSkillHashes` hashes `resolved.path`.

Per-skill local presence:
- `present`: resolved, with `local_hash` = hash of that path.
- `missing`: not resolved, `sourcesComplete`, and not in `ignored`.
- `ignored`: not resolved and in `ignored`. Never a deletion; warning `source-ignored-kept` when the name has a `recorded_hash`.

When `sourcesComplete` is false, absence cannot be proven for any skill on that machine; §5.4 handles it at server level.

### 5.2 Manifest status

- Add `ManifestStatus` value `missing-local` (`manifest.ts:42`): `local_hash=null`, `recorded_hash≠null`, presence `missing`, direction `skip`. `reconcileManifest` applies it before `classifySkillDelta`, so `classify(null, X, X)` is never reached for a recorded skill without local content. `normalizeSkillState` accepts it, `status`/`diff` print it, and `status --json` adds `local_presence`.
- **Baseline re-record.** When a non-read-only command persists a row with `local_hash === remote_hash ≠ null` and `recorded_hash` differs, it sets `recorded_hash = local_hash`. Without this, a migrated skill whose two sides match but whose baseline is stale would stay `in-sync` forever, and its first one-sided edit would be judged a conflict. Read-only commands do not re-record.
- `--no-refresh` (`refresh.ts:49-55`): rows are stored state; every row and the JSON envelope carry `unrefreshed: true`.

### 5.3 Remote truth (R2, R3, B1)

**Receiver.** `scan-skills` output is `{ manifest_version, manifest, remote_hashes, unreadable: [names] }`. It lists the non-dot entries of `${remoteRoot}/skills/` and hashes the real directories. Any other entry type is named in `unreadable` and gets no hash. Agent dirs are no longer read. The `scan-skills` copy of the "Missing remote skill root" throw (`sync_receiver.mjs:476-481`) goes away; `scan-agents` keeps its own (`:512`). The existing test `tests/integration/transport.test.ts:765` ("hashes configured remote agent roots") encodes the old semantics and is changed on purpose (C1); C18 does not count it as a regression.

**Controller.** These steps run after `deployReceiver`, so the remote receiver file may already have been rewritten by the md5 redeploy; that is the only remote write allowed before a guard. They apply to every non-read-only command (`push`, `pull`, `sync`, `refresh --remote`):
1. **Legacy remote.** If `manifest_version` is present and ≠ 1, and the command is not `refresh --remote`, stop with `E_REMOTE_MANIFEST_LEGACY` (exit 8). Nothing else is written. Hint: `syncskill refresh <server> --remote` rebuilds the manifest from the remote disk (a human runs it on a real server, §8).
2. **Empty scan.** If `remote_hashes` is empty while the remote manifest (when v1) or the local `manifests/<server>.json` has ≥1 skill with a non-null `remote_hash`, stop with `E_REMOTE_SCAN_EMPTY` (exit 8). Nothing else is written. The hint names the remote `skills/` path and both manifests' skill counts, and gives the only exit: if the remote really was emptied, run `syncskill refresh <server> --remote --accept-empty`. That writes empty manifests on both sides, and both old files are kept (`.bak` remote, `manifests/<s>.json.bak` local, existing `writeJsonAtomic` behaviour). `--accept-empty` is accepted only by `refresh --remote`.
3. **Remote hash.** `remote_hash[n]` is `remote_hashes[n]` if present and `null` if the skill dir is absent. Names in `unreadable` keep their previous value and get `remote_presence: 'unverifiable'`. They are never a remote deletion, never pulled, and never offered to orphan cleanup: `listRemoteSkills` (`transport.ts:513`) results are filtered against `unreadable` before `orphansForCleanup`.
4. **Baseline.** `recorded_hash` comes from the local manifest only.

**`refresh --remote` rebuild.**
- Accepts a legacy remote manifest as input.
- Takes the full skill set from `remote_hashes`.
- Takes `recorded_hash` from the **local** manifest. Today the remote wins (`transport.ts:321`, `remoteState?.recorded_hash ?? localState…`); that order is reversed.
- Classifies every row through `reconcileManifest` instead of hard-coding `direction: 'pull'` (`manifest.ts:228`).
- Before the receiver's `write-manifest` replaces a non-v1 file, it copies it once to `manifest.legacy-v<N>.json`. An existing file of that name is never overwritten. The ordinary `.bak` (`sync_receiver.mjs:164-188`) is overwritten on the next write.

**Local legacy manifest.**
- Every command except `refresh --remote`: a local `manifests/<s>.json` whose `version` is present and ≠ 1 raises `E_LOCAL_MANIFEST_LEGACY` (exit 3, local state; hint `refresh <server> --remote`).
- `refresh --remote` (`refresh.ts:76-82` reads it first) instead copies it once to `manifests/<s>.legacy-v<N>.json` (never overwritten) and rebuilds from an empty baseline (`recorded_hash=null` everywhere). An empty baseline authorises no deletion (orphans need `recorded_hash`), and equal sides are `in-sync` and then re-recorded (§5.2).

**Read-only commands** (`status`, `diff`, every `--dry-run`) keep the SSH-free path (`prepareManifest(readOnly)`, `sync_engine.ts:981-983`). JSON gains `remote_state: { source: "cache", as_of: <manifest.updated_at> }`, plus one human line: `remote state from cache (as of …); run without --dry-run or \`refresh <server> --remote\` to read the remote disk`.

### 5.4 One push plan, one pull gate (R5, R8)

**`planPush`.** New pure function `planPush(manifest, presence, sourcesComplete, included, includeState, remoteSkills, remoteUnreadable, options) → { content[], deletions[], skipped[], warnings[] }`. Both the dry-run branch (`sync_engine.ts:637-660`) and the real run (`:665-715`) call it; the dry run renders it and the real run executes it. The `preserveRemoteSkills` filter (`:630`) and the dry-run-only `manifestDeletions` (`:648`) fold into it.
- `content`: direction `push`, presence `present`.
- `deletions`: when `sourcesComplete` is false, `[]` for the whole server, with one `local-presence-unverifiable` warning naming the unreadable sources (R4, literally). Otherwise it is the local deletions with presence `missing`, plus `orphansForCleanup` results. The orphan step builds `localSkillSet` from presence `present`, excludes `ignored` names and `remoteUnreadable`, and keeps the #472 rule. Deletions stay gated by the existing approval (`cleanupEnsureAllowed`; prompt or `-y --yes-destructive`).
- `skipped` with warnings `source-ignored-kept` and `included-not-local` (unchanged).

**Executor.** Before each `pushSkillDirectory`, it runs `stat(resolved.path)`. If the path vanished since planning, the skill goes to `skipped` with `local-skill-vanished` and the loop continues. A transport error on one skill is recorded in `failed[]` with its code, and the loop continues. Deletions run after all content pushes. The command exits 5 if `failed` is non-empty.

**Pull gate.** For any skill whose resolved origin is `source:<s>`, every pull-side local mutation is skipped with `pull-source-backed`. That covers content writes (`:861-866`), local deletions (`:869-873`, including `--on-deletion delete`), and conflict resolutions that take the remote side (`--on-conflict=keep-remote`, `resolve --keep-remote`, `preferLocal` aside). The skill stays in its current state; nothing in the user's repo changes. An explicit opt-in switch is left to a later design (R8).

### 5.5 Doctor (R6)

New warning `INCLUDE_NOT_VISIBLE` in `diagnoseConfig`:
- For each `servers.<n>.skills.include` list, it names the entries `resolveLocalSkills` does not resolve, with one item per server (names capped at 20, plus a count).
- Severity is warning, never error.
- Suggestion: `add their source, restore them under skills/, or remove them from servers.<n>.skills.include; push will not send them`.
- When `sourcesComplete` is false, the message says the list may be incomplete.
- Doctor does not check `node_bin`, which is a remote path.

## 6. Data-safety invariants

I1. No skill whose local presence is `present` or `ignored` is ever in a push deletion set, in the dry run or the real run. No deletion of any kind happens on a machine where `sourcesComplete` is false.
I2. Dry run and real run derive `deleted`, `pushed` and `skipped` from the same `planPush` output for the same inputs.
I3. An empty remote scan never replaces a non-empty manifest, remote or local, except through the explicit `refresh --remote --accept-empty` (#449/#480 family).
I4. A non-v1 manifest, remote or local, is never interpreted. Only `refresh --remote` may replace it, and the original survives as `*.legacy-v<N>.json`, never overwritten.
I5. In non-read-only commands, the `remote_hash` used for classification comes from the remote disk in the same command, never from the remote manifest.
I6. A remote entry that is not a real directory is neither deleted, nor pulled, nor counted as absent.
I7. Pull never writes, deletes or resolves-to-remote at a source-backed path (R8).
I8. Read-only commands send no SSH (R2, unchanged).

Current behaviour, recorded rather than promised (R10): the hash skips symlinks (`manifest.ts:441`, `sync_receiver.mjs:58`), while `rsync -az` transfers them (`transport.ts:259-261`). Neither side has an exclusion list, so a source root that is a git checkout would push `.git/`. Changing either side changes hashes, which amounts to a hash migration and conflicts with R3. Follow-up, §12.

## 7. Exit and error codes (slot into §11.3/§11.4)

| Code | Severity | Exit | Meaning |
|---|---|---|---|
| `E_REMOTE_MANIFEST_LEGACY` | error | 8 | remote `manifest.json` `version` ≠ 1, outside `refresh --remote` (R3 names it) |
| `E_LOCAL_MANIFEST_LEGACY` | error | 3 | local `manifests/<s>.json` `version` ≠ 1, outside `refresh --remote` |
| `E_REMOTE_SCAN_EMPTY` | error | 8 | scan found no skills while a manifest lists remote skills; exit is `refresh --remote --accept-empty` |
| `missing-local` (status) | — | — | recorded skill with no content anywhere, all sources readable: **the only local state that can become a deletion** |
| `included-not-local` | warning | — | existing (#472): include names a skill with no content and no baseline; kept |
| `local-presence-unverifiable` | warning | — | a source is unreadable: this server's deletion set is forced empty |
| `source-ignored-kept` | warning | — | a recorded skill is ignored by its source: not deleted |
| `local-skill-vanished` | warning | — | executor: resolved path disappeared between plan and push |
| `pull-source-backed` | warning | — | pull left a source-backed skill untouched |
| `INCLUDE_NOT_VISIBLE` | warning (doctor) | — | include names not visible to the engine |

`E_REMOTE_MANIFEST_LEGACY` and `E_REMOTE_SCAN_EMPTY` map to `ExitCode.REMOTE_INCONSISTENT`, and `E_LOCAL_MANIFEST_LEGACY` maps to `ExitCode.CONFIG_ERROR`, in `errorCodeToExitCode` (`src/cli/exit-codes.ts:33-60`). If the in-flight remap renames those constants, these codes follow them. A skill is in at most one of `missing-local`, `included-not-local` and `deleted`-with-reason-other-than-`missing-local` (C24). The new fields `local_presence`, `remote_presence`, `unrefreshed` and `remote_state` are additive to §11.6.2/§11.6.15.

## 8. Migration of existing state

The tester's machine has a local `manifests/1.json` with 32 entries, 28 of them not under `skills/` (23 with non-null `recorded_hash`, 5 null). Content for the 28 lives in `sources.*.path`. Remote server 1 has a `version:2` manifest and 32 real skill dirs.

1. **After step 1 of §11 lands**, any `push 1`/`pull 1` stops with `E_REMOTE_MANIFEST_LEGACY` after the receiver redeploy (§5.3). The receiver file on server 1 is replaced by the md5 check; no manifest, skill or link changes.
2. **A human runs `syncskill refresh 1 --remote`** (R9), in this order:
   a. `syncskill push 1 --dry-run --json` and `syncskill pull 1 --dry-run --json`: read-only; record the plans as the "before" picture.
   b. `syncskill refresh 1 --remote`: rebuilds server 1's manifest from its 32 dirs; `manifest.legacy-v2.json` is kept on the remote.
   c. `syncskill status 1 --json`: check that no row is `missing-local` except skills truly gone, and no `remote_presence: unverifiable`.
   d. `syncskill push 1 --dry-run --json`: `deleted` must be empty unless the human recognises each name; only then run a real `push`/`pull`.
3. In the first non-read-only command after that, the 28 resolve through their sources (`present`). `local == remote` gives `in-sync` (`conflict.ts:28-30`) and the baseline is re-recorded (§5.2). `local ≠ remote`, with both ≠ recorded, gives `conflict`, never an automatic overwrite. If the old tool's hash algorithm differs from today's, it shows up here as conflicts, not deletions. No hash migration (R3).
4. If any source is unreadable, that machine deletes nothing (`local-presence-unverifiable`).
5. Doctor reports `INCLUDE_NOT_VISIBLE` only for names that are truly nowhere.

Nothing rewrites the user's `config.json`, `skills/` or source repos automatically.

## 9. Open questions for the human

None remain from round 1: Q1 is answered by R8 and Q2 by R9. The opt-in switch for pull into source repos (R8) and the hash/transfer exclusion list (§6) are follow-ups (§12), each needing its own decision.

## 10. Test plan and acceptance criteria

All fixtures use temp dirs via `--sync-dir` and the fake runtime (`tests/helpers/fake-ssh.ts`). The receiver runs locally with `node src/receiver/sync_receiver.mjs` against a temp root, as `tests/integration/transport.test.ts:765` already does. No criterion touches `~/.syncskill` or real SSH. New tests live in `tests/integration/local-remote-truth.test.ts` (abbreviated **LRT** below: `npx vitest run tests/integration/local-remote-truth.test.ts -t "<name>"`) and `tests/unit/local-presence.test.ts` (**LP**, same form). Each criterion is one command, and exit 0 means pass. The implementer runs each named mutation in a `git clone --local` copy and records the red run (Orca Rule 9).

| # | Command (exit 0 = pass) | Asserts | Mutation that must turn it red |
|---|---|---|---|
| C0 | on `main`, before any fix: LRT `"legacy remote manifest stops push"` | fixture: v2 remote manifest, 2 skills recorded and absent locally, `push -y --yes-destructive --json`: **expected red on `main`** (fake runtime records `rm` of both). Record the red run; after step 1 the same test is C4 | — (this is the reproduction of §1's inference) |
| C1 | `npx vitest run tests/integration/transport.test.ts -t "scan-skills hashes canonical skills dir"` | `remote_agents: {}`; `skills/solo` real dir linked into no agent: `remote_hashes` has `solo`; `.solo.staging-x` is absent from it | hash the agent dirs and count symlinks (issue #619 option A); `solo` is then missing |
| C2 | LRT `"refresh --remote keeps the skill set"` | after push, `refresh --remote` leaves remote and local manifest key sets equal, and `updated_at` advances | revert `scan-skills` to agent dirs **and** delete the empty-scan guard |
| C3 | LRT `"empty scan is refused"` | `remote_hashes={}` with a non-empty manifest: exit 8, `E_REMOTE_SCAN_EMPTY`, both manifests byte-identical | delete the guard (§5.3 step 2) |
| C3b | LRT `"accept-empty is the only way through"` | same fixture, `refresh --remote --accept-empty`: empty manifests, `.bak`s present; `push --accept-empty` is a usage error (exit 2) | accept the flag on `push`, or drop the backup |
| C4 | LRT `"legacy remote manifest stops push"` | v2 remote: `push -y --yes-destructive` exits 8, `E_REMOTE_MANIFEST_LEGACY`; fake runtime shows no `rsync`, `write-manifest`, `apply` or `rm` (the receiver redeploy is allowed) | remove the version check |
| C4b | LRT `"legacy remote manifest stops pull delete"` | v2 remote, a local skill on disk with recorded hash: `pull --on-deletion delete -y` exits 8 and the local dir still exists | remove the version check from the pull path only |
| C5 | LRT `"refresh rebuilds legacy and keeps original"` | `refresh --remote` over v2: v1 manifest with disk hashes; `manifest.legacy-v2.json` byte-equal to the original | drop the legacy copy |
| C5b | LRT `"legacy copy is never overwritten"` | `manifest.legacy-v2.json` already exists with different bytes: unchanged after refresh | write the copy unconditionally |
| C5c | LRT `"local legacy manifest"` | local `manifests/s.json` with `version:2`: `status`/`push` exit 3 `E_LOCAL_MANIFEST_LEGACY`; `refresh --remote` writes `s.legacy-v2.json` and a v1 manifest with all `recorded_hash` null | let `loadServerManifest` normalize v2 silently again |
| C5d | LRT `"refresh keeps the local baseline and classifies"` | local `recorded_hash=A`, remote manifest `recorded_hash=B`, disk = A on both sides: after refresh, `recorded_hash==A` and the row is `skip/in-sync`, not `pull` | restore remote-first `recorded_hash` (`transport.ts:321`), or the hard-coded `direction:'pull'` (`manifest.ts:228`) |
| C6 | LRT `"direct remote edit is pulled"` | push, edit remote `skills/p/SKILL.md`, then `pull --json`: `pulled:1` and local content equals remote | make `fetchRemoteState` take `remote_hash` from the manifest again |
| C7 | LRT `"remote edit plus local edit is a conflict"` | both sides edited: `push` reports a conflict; remote file unchanged | same as C6 |
| C8 | LRT `"dry run says cache and sends no ssh"` | `push --dry-run --json` has `remote_state.source=="cache"`; fake runtime `calls.length===0` | remove `remote_state`, or route the dry run through `fetchRemoteState` |
| C9 | LRT `"source-backed skills are not deleted"` | §8 fixture: 3 skills only in a local source, recorded non-null, present remotely: `push --dry-run` and `push -y --yes-destructive` both give `deleted: []`; no `rm` call | make the resolver use `listLocalSkillNames` only (ignore sources), or make `planPush` ignore presence |
| C10 | LP `"unreadable source authorises no deletion"` | one source path missing, plus one truly missing recorded skill and one remote orphan: `planPush.deletions` is `[]` with one `local-presence-unverifiable` | compute `deletions` per skill instead of forcing `[]` server-wide |
| C10b | LP `"ignored skill is not deleted"` | recorded skill ignored by a readable source: not in `deletions`; `source-ignored-kept` | drop the `ignored` exclusion |
| C11 | LRT `"dry run and real run agree on deletions"` | managed `demo-b` removed: dry-run `deleted` == real-run (`-y --yes-destructive`) `deleted` == `[demo-b]`; `pushed` lacks `demo-b`; no `rsync` names `demo-b`; warnings lack `local-skill-vanished`; remote `skills/demo-b` and its symlinks gone; `demo-a` untouched | restore the real run's loop over the unsplit `finalPushedSkills` |
| C12 | LRT `"vanished dir is skipped not fatal"` | dir removed between plan and push (runtime hook): `skipped` has it with `local-skill-vanished`, later skills are pushed, exit 0 | remove the `stat` before `pushSkillDirectory` |
| C12b | LRT `"one transport failure does not stop the rest"` | fake rsync fails for `a` only: `failed` has `a` with its code, `b` is pushed, exit 5 | rethrow on the first failure |
| C13 | LRT `"status and push agree on missing-local"` | truly missing recorded skill: `status --json` status `missing-local`; `push --dry-run` lists it in `deleted`, not `pushed` | drop `missing-local` from `reconcileManifest` |
| C14 | LRT `"no-refresh marks rows unrefreshed"` | `status --no-refresh --json` rows carry `unrefreshed:true` | remove the marker |
| C15 | `npx vitest run tests/unit/config-doctor.test.ts -t "INCLUDE_NOT_VISIBLE"` | include name found nowhere: one warning naming it; a source-backed name is not reported; doctor exit 0 | use `listLocalSkillNames` only, or raise to error |
| C19 | LRT `"remote non-directory entry is not absent"` | remote `skills/x` is a symlink, recorded locally: `remote_presence: unverifiable`; not pulled-as-deleted; not in orphan `deleted` | drop the `unreadable` filter before `orphansForCleanup` |
| C20 | LRT `"pull never touches a source-backed path"` | source-backed `s` with (i) remote content change, (ii) remote deletion plus `--on-deletion delete`, (iii) conflict plus `--on-conflict=keep-remote`: source dir byte-identical in all three; `pull-source-backed` ×3 | apply the gate only to `remote-changed` content writes |
| C21 | LRT `"in-sync rerecords a stale baseline"` | local == remote == A, recorded = B: after a real `pull` the row has `recorded_hash==A`; a later local-only edit is `local-changed`, not `conflict` | remove the re-record |
| C22 | LRT `"read-only commands do not rerecord"` | same fixture: `status` and `push --dry-run` leave `manifests/*.json` byte-identical | re-record in read-only paths |
| C24 | LRT `"one skill one reason"` | fixture with each of `missing-local`, `included-not-local` and an orphan: no skill appears both in a warning's detail and in `deleted` except `missing-local` and orphan rows | let `included-not-local` names fall through to `deleted` |
| C17 | `npm run build && npx tsc --noEmit` | builds | — |
| C18 | `npm test` | unit + integration green; the only intentionally changed old test is `transport.test.ts:765` | — |

Rule 9 notes: C1, C2, C5d and C6 assert values produced by the code under test after the call. C2 needs both halves of its mutation because C3's guard would otherwise keep it green; C3 measures the guard alone. C11 asserts the absence of `local-skill-vanished` and of an rsync for `demo-b`, so C12's skip cannot make it pass by accident.

## 11. Delivery order

1. **Make refresh safe and block legacy.** Version guards (remote and local), empty-scan guard plus `--accept-empty`, the `scan-skills` canonical-dir change (receiver only; still used only by refresh), refresh baseline/classification fixes, legacy copies. CHANGELOG: all machines sharing a server must upgrade together. Criteria: C0 (red on main), C1-C5d, C3b. After this step, the `refresh --remote` hint is correct, because refresh no longer empties manifests.
2. **#621.** Resolver, presence, `missing-local`, baseline re-record, `planPush` deletion rules, pull gate, doctor `INCLUDE_NOT_VISIBLE`. Criteria: C9, C10, C10b, C13-C15, C20-C22, C24.
3. **#623.** Shared plan in both branches, `stat` before push, per-skill `failed[]`. Criteria: C11, C12, C12b.
4. **#620.** `fetchRemoteState` via `scan-skills`, `remote_presence`, dry-run `remote_state`. Criteria: C6-C8, C19.
Each step updates spec §11.3/§11.4/§11.6 and the CHANGELOG, and runs C17 and C18.

## 12. Follow-ups (out of this spec)

- `remote probe <server>`: wraps `probeServer` (`server.ts:260`) and reports `node_bin` (#626) and the manifest version. Separate PR (R10). It deploys the receiver as a side effect, which must be stated.
- Opt-in switch for pull into source-backed paths (R8).
- A shared exclusion list for hash and transfer (`.git/`, symlink policy). This is a hash change, so it needs its own migration decision (§6).

## Revision 1 — independent review (2026-12-02)

Review verdict: approve with changes. Controller rulings R8-R10 were added to §2. Each finding and how it was handled:

- §1 trigger/omissions: **adopted.** Deletion needs `-y --yes-destructive` or an interactive yes (`sync_engine.ts:1117-1127`, re-read). Added the `pull --on-deletion delete` path (`:869-873`, `:1133-1135`). Corrected "24" to "4 of 32 on disk". C9 and C11 now use `-y`, and C0 reproduces the inference red on `main`.
- Blocker 1 (pull writes into user repos): **adopted.** Re-read `sync_engine.ts:861-873` and `source.ts:1682-1700`. Added the §1 paragraph, the §5.4 pull gate covering writes, deletes and keep-remote (R8), I7, and C20 with the mutation "gate only `remote-changed`". Rewrote §3's counter-argument; the old wording ("only A1 writes outside syncDir") was wrong.
- Blocker 2 (unverifiable skills reach deletion): **adopted.** When `sourcesComplete` is false, the whole server's deletion set is `[]` (R4 literally); C10 now includes an orphan and a missing skill.
- Blocker 3 (C9 vacuous): **adopted.** C9 uses `push -y --yes-destructive`; the mutation is now "resolver ignores sources / `planPush` ignores presence".
- 4 (hint before B1 still empties): **adopted, second option.** The empty-scan guard and the `scan-skills` canonical-dir change move into step 1 with the version guard, so the hint is safe from the first release.
- 5 (local legacy dead end): **adopted.** `E_LOCAL_MANIFEST_LEGACY` (exit 3) applies outside refresh; `refresh --remote` backs up to `manifests/<s>.legacy-vN.json` and rebuilds from an empty baseline; C5c.
- 6 (refresh baseline source and direction): **adopted.** Local-first `recorded_hash`, classification through `reconcileManifest`; C5d.
- 7 (empty-scan dead end): **adopted.** Added `refresh --remote --accept-empty` (refresh only; backups kept); C3b.
- 8 (linker order, ignored): **adopted.** `resolveLinkedSkillSourcePath` is reused and the `ambiguous` state removed (R10). Ignored names are never deleted (`source-ignored-kept`); C10b.
- 9 (I7 unbacked): **adopted.** The promise is removed; current behaviour is recorded in §6 and the exclusion list is a follow-up.
- 10 (C1 not discriminating): **adopted.** The fixture has `remote_agents: {}` and an unlinked skill; the mutation is issue option A. `transport.test.ts:765` is named as an intentional change.
- 11 (C11 green after C12): **adopted.** Extra negative assertions and `-y`.
- 12 (missing criteria): **adopted.** Added C5c (local legacy), C19 (remote non-dir, not orphaned), C12b (`failed[]` + exit 5), C24 (#621 criterion 2), C5b (legacy copy kept), C0 (red on main).
- 13 (mixed versions): **adopted as documentation.** Recorded in §4 and as a CHANGELOG requirement in step 1. It cannot be fixed from the new side; an old controller has no guard.
- 14 (nit: "nothing written"): **adopted.** The receiver redeploy is named as the one allowed remote write; C4 permits it explicitly.
- 15 (nit: names): **partly adopted.** `E_REMOTE_MANIFEST_LEGACY` keeps the name the human ruled (R3) but now covers the remote side only; the local side gets its own `E_LOCAL_MANIFEST_LEGACY` (exit 3, local state), so no code is misnamed. Warnings: `local-skill-missing` is renamed `local-skill-vanished`, and §7 states what each of `missing-local`, `included-not-local` and `local-skill-vanished` covers.
- 16 (nit: stale baseline): **adopted.** In-sync rows re-record `recorded_hash` in non-read-only commands; C21 and C22.
- Controller: `remote probe` is moved to §12 (R10), and Q1/Q2 are resolved into R8/R9; §9 is empty.
