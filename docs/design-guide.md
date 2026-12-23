# Design Guide

## Architecture Overview

The system is split so each layer has one primary concern:

| Layer | Module | Responsibility |
|-------|--------|----------------|
| CLI | `src/index.ts` | Command parsing, option handling, user-facing descriptions |
| Config | `src/config/config.ts`, `src/config/config-ui.ts` | Config loading, saving, validation, interactive editing |
| Config Doctor | `src/config/config-doctor.ts` | Configuration diagnosis and repair |
| Matrix Editor | `src/config/matrix-editor.ts` | 2D matrix editor component |
| Repository | `src/repo.ts` | Local repository initialization under `~/.syncskill/` |
| Linking | `src/linker.ts` | Symlink management with three-level fallback |
| Manifest | `src/core/manifest.ts` | Skill hashing, manifest persistence, history tracking |
| Conflict | `src/core/conflict.ts` | Delta classification, status/diff derivation, resolution |
| Sources | `src/source.ts` | External source management (git/http/local) |
| Transport | `src/core/transport.ts` | SSH/rsync primitives, receiver deployment |
| Sync | `src/core/sync_engine.ts` | Push/pull/sync orchestration across servers |
| Registry | `src/core/skills-registry.ts` | Unified skills registry (v2: http_baselines only) |
| Archive | `src/utils/archive.ts` | Archive format detection and extraction |
| Backup | `src/utils/backup.ts` | Sidecar backup for source updates, pre-pull protection, and restore snapshots |
| CLI Output | `src/cli/output.ts` | JSONL event system for AI agent integration |
| CLI Env | `src/cli/env.ts` | Environment variable handling |
| Exit Codes | `src/cli/exit-codes.ts` | Structured exit codes |
| Plan | `src/cli/plan.ts` | Plan-then-execute protocol types |

## Module Boundaries

### `src/index.ts`

Owns CLI registration, command parsing, option handling, and human-facing command descriptions. Wires subcommands to implementation modules without owning storage or transport details.

### `src/config/config.ts`

Owns config path helpers, config loading and saving, default config generation, validation, dotted-path updates, and server lookup helpers.

### `src/config/config-ui.ts`

Owns interactive TUI for config editing using `@inquirer/prompts` and `@inquirer/core`. Implements:

- Main configuration menu (agents, links, servers, sources, remote, conflict_resolution)
- Matrix editor for skill-to-agent and skill-to-server mappings
- Server management with SSH config parsing

### `src/config/config-doctor.ts`

Owns configuration diagnosis and repair. Checks for invalid agents, missing skills in links, stale registry entries, and provides interactive repair via `syncskill doctor --fix`.

### `src/config/matrix-editor.ts`

Implements the two-dimensional matrix editor component using `@inquirer/core` createPrompt:

| Key | Function |
|-----|----------|
| `↑/↓` | Navigate rows |
| `←/→` | Navigate columns |
| `Space` | Toggle cell |
| `Tab` | Toggle and move to next column |
| `r` | Toggle entire row |
| `c` | Toggle entire column |
| `/` | Search skill name |
| `g/G` | Jump to first/last row |
| `Page Up/Down` or `n/p` | Paginate |
| `Enter` | Save and exit |
| `Escape` | Return to previous menu |

### `src/repo.ts`

Owns local repository initialization under `~/.syncskill/`, initial config bootstrapping, copying the example config, and first-run migration of detected local skills.

### `src/linker.ts`

Owns symlink creation with three-level fallback:

1. `fs.symlink()` - Standard symlink
2. `fs.symlink(target, link, 'junction')` - Windows junction
3. `fs.cp(source, target, { recursive: true })` - Copy with warning

Also owns status checking, unlinking, skill discovery scanning, and **stale link reconciliation**.

#### Reconcile Architecture

The `reconcileStaleLinks()` function cleans up orphaned symlinks after configuration changes. It returns a `ReconcileResult`:

```typescript
interface ReconcileResult {
  removed: string[];   // paths successfully cleaned up
  skipped: string[];   // paths skipped (not syncskill managed)
  errors: string[];    // paths that failed to remove
}
```

**Cleanup Rules:**

| Condition | Action | Rationale |
|-----------|--------|-----------|
| Real directory (not symlink) | Skip | User-managed content, never touch |
| Symlink pointing outside `~/.syncskill/` | Skip | Not syncskill-managed |
| Symlink to skill no longer in config | Remove | Source was removed entirely |
| Symlink to skill, but agent not in targets | Remove | Agent removed from skill's link targets |
| Valid symlink matching current config | Keep | Still active |

**Safety Guarantees:**

Stale link cleanup groups materialized agent directories by canonical `realpath` before deciding which managed links are stale. This prevents one logical agent alias from deleting a valid managed symlink from another alias that resolves to the same underlying directory. Duplicate-directory diagnostics only inspect explicit `config.agents` entries, not the synthetic shared target `agents`.

1. **Only touches syncskill-managed symlinks** - A symlink is considered "managed" only if it points to a path under `~/.syncskill/skills/`. External symlinks are never modified.

2. **Never deletes real directories** - Uses `lstatSync()` to distinguish symlinks from directories. Real directories are always skipped, even if they have the same name as a skill.

3. **Graceful error handling** - If removal fails (permissions, locked file), the path is added to `errors[]` and processing continues. No partial failures cause full abort.

**Staleness Detection:**

A symlink becomes "stale" when:
- The skill it points to was removed from config (source deleted)
- The link target directory (including the shared `~/.agents/skills/` target) is no longer in the skill's configured targets
- The source containing the skill was removed via `syncskill source remove`

The shared local target `agents` resolves directly to `~/.agents/skills/` and is treated as a first-class target in local materialization, realized-status display, and stale-link cleanup flows. Named local agents still come from `config.agents`, while `private_agents` identifies agents that require dedicated per-agent links instead of relying only on the shared directory.

**Integration Points:**

| Command | Reconcile Behavior |
|---------|-------------------|
| `syncskill link` | Calls `reconcileStaleLinks()` after creating new links |
| `syncskill source remove` | Option 3 ("remove source + clean links") reuses reconcile logic |
| `syncskill doctor --fix` | Can trigger reconcile for detected stale links |

### `src/core/manifest.ts`

Owns local skill hashing (MD5, compatible with Python/Hermes), manifest persistence, manifest history persistence, and helpers that update recorded local and remote hashes.

Hash algorithm:
- Traverse skill directory with sorted file list
- For each file: `md5.update(relativePath_utf8 + fileContent)`
- Ignore directories and symlinks (uses `lstatSync`)
- Returns 32-character hex digest

### `src/core/conflict.ts`

Owns manifest delta classification, status and diff row derivation, and explicit conflict resolution logic.

Delta classification:
- local = recorded, remote = recorded -> skip
- local != recorded, remote = recorded -> push
- local = recorded, remote != recorded -> pull
- local != recorded, remote != recorded -> conflict
- new skill -> new/push

### `src/source.ts`

Owns configured source definitions, source materialization, source state tracking, and ownership checks for skills imported from local, git, or http sources.

Git and HTTP sources materialize internal checkouts under `~/.syncskill/.sources/<name>/checkout/`, while local directories are used in place and local archives are extracted into the same internal checkout layout. Repeated installs from the same source widen or reuse the recorded source path instead of creating duplicate source entries.

Git sources: Auto-detect default branch via `git ls-remote --symref`, then `git clone --single-branch --depth 1`.

### `src/core/skills-registry.ts`

Owns skills registry metadata, including tracked skill entries and HTTP baseline state used by sync flows.

### `src/core/transport.ts`

Owns SSH and rsync transport primitives, remote receiver deployment, remote manifest exchange, and receiver fallback coordination.

rsync behavior:
- **Push**: Uses `rsync -az --delete` to ensure remote matches local exactly
- **Pull**: Uses `rsync -az` (NO `--delete`) to protect local unmanaged files

Symlink handling:
- rsync: `-a` preserves symlinks
- scp fallback: JSON format `{files, symlinks}` with security validation

### `src/core/sync_engine.ts`

Owns push, pull, and sync orchestration across configured servers. Combines config loading, manifest preparation, conflict policy application, transport operations, and manifest persistence.

### `src/utils/archive.ts`

Owns archive format detection and extraction. Supports `.tar.gz`, `.tgz`, `.tar.bz2`, `.tar.xz`, `.zip`. Uses `compressing` npm package with CLI fallback for formats not supported by the library.

### `src/utils/backup.ts`

Owns sidecar backup helpers for dirty source updates, pre-pull skill protection, and restore snapshots. Dirty source backups live under the centralized sidecar root `~/.syncskill/.backups/`, including `sources/<source>/pre-update/` for forced source updates, `skills/<skill>/pre-pull/` for pull/sync overwrite protection, and `skills/<skill>/pre-restore/` for the snapshot captured immediately before `restore <skill>` replays a backup.

### `src/receiver/`

Remote-side scripts deployed to `~/.syncskill/` on remote servers:

- `bootstrap_remote.sh` - Creates directory structure, ensures Node availability
- `sync_receiver.mjs` - Zero-dependency ESM script that applies synced skills and manages remote symlinks

## State Model

Local state lives under `~/.syncskill/`:

| Path | Purpose |
|------|---------|
| `config.json` | User configuration |
| `skills/` | Manually managed skills |
| `.sources/` | Internal source state and materialized checkouts |
| `manifests/<server>.json` | Per-server reconciliation snapshots |
| `receivers/<server>.json` | Per-server receiver backups (`remote_agents`, `links`, `updated_at`) |
| `manifest_history.json` | Hash change audit trail |
| `skills-registry.json` | HTTP dirty-detection baselines (`http_baselines`) |
| `replaced/` | Whole skill trees that held `.git` when syncskill replaced or removed them (also on the server) |
| `.backups/` | Sidecar backups for forced source updates, pre-pull protection, and pre-restore snapshots |

### `.backups/`

When a dirty source is overwritten during top-level `update --force`, syncskill writes HTTP source backups to `~/.syncskill/.backups/sources/<source>/pre-update/`. Pull and sync flows also write skill backups to `~/.syncskill/.backups/skills/<skill>/pre-pull/` before overwriting local content. `restore <skill>` then snapshots the current local skill tree into `~/.syncskill/.backups/skills/<skill>/pre-restore/`, restores the latest pre-pull snapshot into place, and relies on a sticky manifest flag to keep reconciliation in `conflict` until the user resolves it. Recovery is path-based rather than driven by `update-history.json` or a `source restore` command.

Remote synchronization exchanges skill trees plus manifest state, while `receivers/<server>.json` preserves the locally cached remote receiver topology (`remote_agents`, `links`) that refresh and remote commands operate on. The remote matrix editor writes global/per-server intent into `config.json`; when a receiver backup already exists, `push` seeds any missing included skills from `config.links` into that backup before writing `receiver_config.json`, without overriding explicit per-server backup entries. Manifest entries may also persist `forced_conflict: true` when restore intentionally keeps a reconciled hash set in explicit conflict.

## Sync Protocol

```
Phase 1: PREPARE & COMPARE
  ├─ Calculate local manifest (MD5 hash)
  ├─ Fetch remote manifest.json
  ├─ Compare hashes -> delta
  └─ Detect conflicts

Phase 2: TRANSPORT (rsync)
  ├─ Check remote receiver -> deploy if missing
  ├─ rsync -avz push changes -> remote ~/.syncskill/skills/
  └─ Fallback to Node file-by-file transfer if no rsync

Phase 3: RECONCILE (remote receiver)
  ├─ SSH exec "node ~/.syncskill/sync_receiver.mjs apply-links-only"
  ├─ Create/update agent directory symlinks
  ├─ Update both manifests
  └─ Fetch final manifest for confirmation
```

## Push Flow

The push operation follows these steps:

1. **Receiver deployment** (hash-based): Compare local `sync_receiver.mjs` MD5 hash with remote. Only redeploy if hash differs or file missing.
2. **Push receiver config**: Build `receiver_config.json` from the local receiver backup; when a backup already exists, seed any missing included skills from `config.links` before pushing so remote matrix edits in `config.json` are not silently dropped.
3. **Compute local hashes**: Calculate MD5 for each local skill: a managed `skills/<name>` directory, or else the path a configured source provides (`resolveLocalSkills`, the linker's lookup). Each skill gets a local presence: `present`, `missing` (every source readable, content nowhere) or `ignored`.
4. **Read the remote disk**: one receiver `scan-skills` call hashes `<remote_repo>/skills/<name>` (real directories only; other entries are `unverifiable` and keep their last hash). A legacy manifest (`E_REMOTE_MANIFEST_LEGACY`) or an empty scan while a manifest lists remote skills (`E_REMOTE_SCAN_EMPTY`) stops here, before any write. The manifest supplies only the baseline (`recorded_hash`). `--dry-run` skips this and uses the cached `remote_hash` (`remote_state.source = "cache"`).
5. **Compute delta**: Compare using 3-field model (local_hash, remote_hash, recorded_hash).
6. **Detect conflicts**: Mark skills where both local and remote changed.
7. **Warn about remote changes**: Print warning for skills with direction=pull. No implicit pull.
8. **Safety net** (--no-refresh only): Verify remote skills directory. Force push for skills marked "skip" but missing remotely.
9. **Plan** (`planPush`, shared by `--dry-run` and the real run): content = push rows that are present; deletions = remote skills not in local config, including `missing-local` rows, and none at all when a source is unreadable. Ignored and unverifiable names are kept.
10. **Push skills**: stat each resolved path, then rsync it. A vanished path is skipped (`local-skill-vanished`); a failed transfer goes to `failed[]` and the loop continues (exit 5 at the end).
11. **Remote cleanup**: delete the planned deletions after all content. Prompt for confirmation before deletion (unless -y/--yes with --yes-destructive).
12. **Update manifest**: Set `remote_hash=local_hash, recorded_hash=local_hash` for pushed skills; a row whose two sides are equal re-records a stale baseline.
13. **Push manifest**: Send updated manifest to remote.
14. **Apply links**: Execute `sync_receiver.mjs apply-links-only` to reconcile agent symlinks without changing skill directories or the manifest. An older receiver that does not implement this command is refused; the controller does not fall back to legacy `apply`.

Pull runs the same steps 1-5. It never writes, deletes or resolves toward the remote at a source-backed path (`pull-source-backed`); the row keeps its state.

## Cross-Platform Strategy

| Scenario | Strategy |
|----------|----------|
| Path handling | `node:path` auto-adapts `/` and `\` |
| Compression | `compressing` npm package (tar.gz/zip) -> CLI fallback (bz2/xz) |
| HTTP download | `fetch()` (Node 18+ native) |
| File sync | rsync preferred, Node fs fallback |
| SSH | `child_process.exec('ssh')` |
| Git | `child_process.exec('git')` |
| Symlinks | `fs.symlink()` -> junction -> `fs.cp()` |

## v2 CLI Architecture

### JSONL Event System

Commands output structured JSONL events when `--json` flag is set or `SYNCSKILL_JSON=1`. Each line is a JSON object with a `type` field.

`Output` is the only writer to stdout. Human text goes through `Output.text` (or `printText`), which drops stdout text in JSON mode, so a command prints its text and sets its result summary without asking which mode it is in. `Output.finish` emits the one `result` event. A prompt is allowed only when `canPrompt()` or `isNoInteractive()` says so; both refuse under `--json`.

| Event Type | Purpose | Key Fields |
|------------|---------|------------|
| `progress` | Operation progress | `message`, `current`, `total` |
| `info` | Informational message | `message` |
| `change` | File/skill modification | `op`, `entity`, `name`, `path` |
| `warning` | Non-fatal warning | `message` |
| `error` | Error details | `code`, `message`, `hint` |
| `prompt` | Interactive prompt (AI agents) | `kind`, `question`, `options` |
| `result` | Final operation result | `success`, `exit_code`, `summary` |

### Exit Codes

Source of truth: spec §11.3 and `ERROR_EXIT_CODES` in `src/cli/exit-codes.ts`.

| Code | Constant (`ExitCode.*`) | Meaning | Error codes |
|------|-------------------------|---------|-------------|
| 0 | `SUCCESS` | Success | — |
| 1 | `GENERAL_ERROR` | Unclassified runtime error | `E_UNEXPECTED`, `E_RESTORE_FAILED`, any unlisted code |
| 2 | `USAGE_ERROR` | Usage error | `E_USAGE*`, `E_AGENT_NOT_CONFIGURED`, `E_SKILL_NOT_FOUND`, `E_PROFILE_NOT_FOUND`, `E_SOURCE_NOT_FOUND`, `E_REMOTE_NOT_FOUND` |
| 3 | `CONFIG_ERROR` | Config error; `doctor` found an error without `--fix` | `E_CONFIG_NOT_FOUND`, `E_CONFIG_CORRUPT`, `E_MANIFEST_HISTORY_CORRUPT`, `E_AGENT_PATH_ESCAPE`, `E_SKILL_PATH_ESCAPE`, `E_SKILL_PATH_INVALID`, `E_REGISTRY_CORRUPT`, `E_REMOTE_NOT_INITIALIZED`, `E_BACKUP_NOT_FOUND`; no servers configured |
| 4 | `NEEDS_INPUT` | Needs input under `--no-interactive` or `--json` | `E_NEEDS_INPUT` |
| 5 | `NETWORK_ERROR` | Network/SSH error, timeout | `E_REMOTE_TRANSPORT`, `E_NETWORK`, `E_TIMEOUT`, `E_TAKEOVER_FAILED` |
| 6 | `DIRTY_SKIP` | Dirty/safety protection skipped the operation | `E_SOURCE_DIRTY` |
| 7 | `CONFLICT_UNRESOLVED` | Unresolved conflict | `E_UNRESOLVED`, `E_CONFLICT`, `E_TARGET_OCCUPIED` |
| 8 | `REMOTE_INCONSISTENT` | Remote inconsistent: receiver or remote root unusable | `E_RECEIVER_NODE_TOO_OLD`, `E_RECEIVER_NODE_NOT_FOUND`, `E_RECEIVER_NODE_VERSION`, `E_RECEIVER_UNSUPPORTED`, `E_RECEIVER_INVALID_OUTPUT`, `E_RECEIVER_FAILED`, `E_RECEIVER_DEPLOY`, `E_REMOTE_ROOT` |

### Environment Variables

| Variable | Purpose |
|----------|---------|
| `SYNCSKILL_DIR` | Override `~/.syncskill` directory |
| `SYNCSKILL_CONFIG` | Override config file path |
| `SYNCSKILL_JSON` | Enable JSON mode (`1`, `true`, `yes`) |
| `SYNCSKILL_NO_INTERACTIVE` | Disable interactive prompts |
| `SYNCSKILL_STRICT` | Exit with code 6 on partial skip results when set to `1` |
| `SYNCSKILL_PULL_BACKUP` | Disable (`0`) or force (`1`) local pre-pull backups for `pull` / `sync` |

### Plan-then-Execute Protocol

Commands that modify state support a plan-then-execute workflow:

1. **Plan phase**: `--plan` outputs a JSON plan without executing
2. **Resolution phase**: For unresolved items, provide `--resolutions <file>`
3. **Execute phase**: `--apply <plan.json>` executes a pre-generated plan

```typescript
interface Plan {
  version: 1;
  command: string;
  generated_at: string;
  actions: PlanAction[];
  unresolved: UnresolvedItem[];
  warnings: string[];
}
```

This enables AI agents to preview changes, generate plans, and execute with pre-provided resolutions.

### Registry v2 Schema

The skills registry v2 stores only deviation data:

```typescript
interface SkillsRegistryV2 {
  version: 2;
  http_baselines: Record<string, HttpBaseline>;
}
```

- `http_baselines`: Hash baselines for HTTP sources (dirty detection)
- ignored state lives in `config.sources[*].ignore[]`, not in the registry

Active skills are derived from filesystem state, not stored in registry.
