# Configuration Guide

`syncskill` stores its runtime state under `~/.syncskill/` by default. The main configuration file is `~/.syncskill/config.json`.

## Runtime paths

Pass `--sync-dir <absolute-directory>` or set `SYNCSKILL_DIR` to relocate the runtime directory. The flag takes precedence. The CLI also uses `<sync-dir>/.agent-home` to resolve local `~`-relative agent directories, including `.agents/skills/`. Configured agent paths that resolve outside the relocated runtime directory are refused.

For compatibility, `--config <path>` and `SYNCSKILL_CONFIG` accept paths named `config.json` or `config.yaml` and use their parent directory as the runtime root. Other filenames, or a config path and sync directory pointing to different roots, are refused with `E_USAGE_CONFIG_PATH` (exit `2`). Syncskill reads legacy YAML when JSON is absent and migrates it to `config.json` on the next config write.

## Environment variables

| Variable | Effect |
| --- | --- |
| `SYNCSKILL_DIR` | Relocate the runtime directory and local agent home. |
| `SYNCSKILL_CONFIG` | Set the compatibility config path described above. |
| `SYNCSKILL_JSON=1` | Enable JSONL output. |
| `SYNCSKILL_NO_INTERACTIVE=1` | Disable interactive prompts. |
| `SYNCSKILL_STRICT=1` | Treat supported partial skip results as exit code `6`. |
| `SYNCSKILL_PULL_BACKUP=0` or `1` | Disable or force [pre-pull backups](#pull_backup). |
| `SYNCSKILL_SSH_CONTROL_DIR` | Set the [SSH control socket directory](#ssh_defaults). |
| `SYNCSKILL_SSH_MULTIPLEX=0` | Disable Syncskill's [SSH connection sharing](#ssh_defaults). |

Use the [automation guide](automation.md) for plan/apply examples, JSONL output, and exit codes.

## Directory Structure

Default layout:

```
~/.syncskill/
├── config.json                    # User configuration
├── skills/                        # Manually managed skills
├── .sources/                      # Internal source state and materialized checkouts
├── manifests/                     # Per-server sync state (JSON per server)
│   └── <server>.json
├── receivers/                     # Per-server receiver backups discovered from remote scans
│   └── <server>.json
├── manifest_history.json          # Hash change history
├── skills-registry.json           # Skill registry metadata
├── .backups/                      # Sidecar backups from update/pull/sync/restore protection
│   ├── sources/
│   │   └── <source-name>/pre-update/
│   └── skills/
│       └── <skill-name>/
│           ├── pre-pull/
│           └── pre-restore/
├── replaced/                      # Replaced or removed skill copies that held .git (never auto-cleaned)
└── .tmp/                          # Temporary files (auto-cleaned)
```

With `--sync-dir` or `SYNCSKILL_DIR`, this structure lives under the override directory alongside `.agent-home` if local agent directories have been created there.

Backup notes:

- `~/.syncskill/.backups/sources/<source-name>/pre-update/` stores the previous materialized source contents before a forced top-level `update --force` overwrite.
- `~/.syncskill/.backups/skills/<skill-name>/pre-pull/` stores the latest local skill snapshot before `pull` or `sync` overwrites that skill locally. This is enabled by default, can be disabled via `config.pull_backup: false` or `SYNCSKILL_PULL_BACKUP=0`, and can be forced with `SYNCSKILL_PULL_BACKUP=1`.
- `~/.syncskill/.backups/skills/<skill-name>/pre-restore/` stores the current local skill state immediately before `restore <skill>` replays the latest pre-pull backup.

## Configuration Shape

Inspect the runtime config with `syncskill config show`. Use `syncskill config set <key> <value>` to edit it and `syncskill config set --show-paths` to list accepted paths. An unknown path such as `servers.alpha.skill.include`, or a path under an unconfigured server, fails with `E_USAGE_CONFIG_KEY` (exit `2`) without writing the config.

The config model includes these top-level keys:

- `version` - Configuration schema version
- `conflict_resolution` - Default conflict resolution strategy
- `agents` - Local agent directory mappings
- `private_agents` - Agents that need dedicated links instead of the shared `~/.agents/skills/` target
- `links` - Skill to agent link mappings
- `servers` - Remote server configurations
- `sources` - External skill sources
- `profiles` - Named skill sets for injection
- `pull_backup` - Local pre-pull backups
- `ssh_defaults` - Shared SSH connection settings

`config.sources[*].path` stores the relative source-root subdirectory currently managed for that source.

## Example

The top-level config object includes keys such as `version`, `conflict_resolution`, `agents`, `private_agents`, `links`, `servers`, and `sources`.

```json
{
  "version": 1,
  "conflict_resolution": "manual",
  "agents": {
    "claude": "/Users/alice/.claude/skills",
    "qoder": "/Users/alice/.qoder/skills"
  },
  "links": {
    "welcome": ["*"],
    "release-checklist": ["claude", "qoder"]
  },
  "servers": {
    "alpha": {
      "host": "alpha.example.com",
      "user": "alice",
      "port": 22,
      "identity_file": "/Users/alice/.ssh/id_ed25519",
      "remote_agents": {
        "claude": "/home/alice/.claude/skills",
        "qoder": "/home/alice/.qoder/skills"
      }
    }
  },
  "sources": {
    "internal-playbooks": {
      "type": "git",
      "url": "https://github.com/org/internal-playbooks.git",
      "path": "skills",
      "branch": "main"
    },
    "local-experiments": {
      "type": "local",
      "url": "/Users/alice/dev/local-skills",
      "path": "."
    }
  }
}
```

## Fields

### `version`

Configuration schema version. The current implementation uses `version: 1`.

### `conflict_resolution`

Default reconciliation policy for manifest conflicts.

Supported values:

- `manual` - Keep conflicts unresolved until you inspect them with `status`, `diff`, and `resolve`
- `keep-local` - Auto-resolve conflicts in favor of the local skill tree during sync operations
- `keep-remote` - Auto-resolve conflicts in favor of the remote server state during sync operations

### `agents`

Maps local agent names to their skill directories. `syncskill init` auto-detects known agent directories under your home by default. With a runtime override, the same paths are relative to `<sync-dir>/.agent-home`.

- `claude` -> `~/.claude/skills`
- `agents` -> `~/.agents/skills`
- `cursor` -> `~/.cursor/skills`
- `windsurf` -> `~/.windsurf/skills`
- `codex` -> `~/.codex/skills`
- `gemini` -> `~/.gemini/skills`
- `antigravity` -> `~/.gemini/antigravity/skills`
- `kiro` -> `~/.kiro/skills`
- `augment` -> `~/.augment/skills`
- `amp` -> `~/.config/agents/skills`
- `cline` -> `~/.cline/skills`
- `opencode` -> `~/.config/opencode/skills`
- `qwen` -> `~/.qwen/skills`
- `openclaw` -> `~/.openclaw/skills`
- `hermes` -> `~/.hermes/skills`
- `qoder` -> `~/.qoder/skills`
- `aone_copilot` -> `~/.aone_copilot/skills`

Example:

```json
{
  "agents": {
    "claude": "/Users/alice/.claude/skills",
    "qoder": "/Users/alice/.qoder/skills"
  }
}
```

### `private_agents`

Lists agents that do not read from the shared `~/.agents/skills/` directory and therefore need individual links into their own skill homes.

The special target name `agents` means the shared `~/.agents/skills/` directory. `private_agents` lists agents that still need dedicated per-agent links in addition to the shared target because they do not read that shared directory. `link list` marks private agents with `*` (for example, `claude*`).
`private_agents` lists agents that still need dedicated per-agent links in addition to the shared target.
Unlike named entries under `config.agents`, `"agents"` does not need its own `config.agents.agents` mapping.

These agents do not read the shared `~/.agents/skills/` directory. You need to create separate links under each agent's own skills directory, and `link list` marks private agents with `*` (for example, `claude*`).

Default value:

```json
{
  "private_agents": [
    "claude",
    "codex",
    "gemini",
    "cursor",
    "kiro",
    "augment",
    "cline",
    "hermes"
  ]
}
```

This field uses full override semantics. If you set `private_agents` in `config.json`, your list replaces the built-in defaults instead of merging with them.

### `links`

Maps each managed skill name to one or more target agents. `syncskill link` edits this configured target matrix, and `syncskill link` / `link edit` show configured intent rather than current filesystem state. `syncskill link list` / `link ls` separately reports the realized on-disk state under each agent directory.

Use `["*"]` to link a skill to all configured agents.

Example:

```json
{
  "links": {
    "welcome": ["*"],
    "release-checklist": ["claude", "qoder"]
  }
}
```

When saving via the matrix editor, if a skill is linked to all agents, it is automatically saved as `["*"]` rather than listing all agent names.
A skill can target the shared directory, one or more named agents, or both. For example, `"welcome": ["agents", "claude"]` links the skill into the shared directory and also into Claude's private skills directory.

#### Config vs Actual Symlinks

The `links` field records desired assignments. Link commands such as `link set` and `link remove` also apply the change to the relevant skill when they run. If you edit `config.json` directly or need to reconcile all configured links, run `link build`.

```bash
# Reconcile all links
syncskill link build
```

The `link build` command performs reconciliation:

1. **Creates missing links** — symlinks defined in config but not present on disk
2. **Removes stale links** — symlinks on disk that are no longer in config

If two entries under `config.agents` resolve to the same canonical directory, `syncskill doctor` reports `AGENT_PATH_DUPLICATE`.
This warning means the paths are aliases of the same underlying skills directory, not that either path is missing.
`syncskill doctor --fix` does not automatically remove duplicate-directory agent mappings.
Resolving them requires manual judgment because `links.*` may still intentionally reference one of the aliased agent names.

Stale link removal requires confirmation by default. Use flags to control this:

```bash
# Preview what would change without making changes
syncskill link build --dry-run

# Auto-confirm stale link removal
syncskill link build -y
```

Example workflow:

```bash
# After editing links in config.json, preview the reconciliation
syncskill link build --dry-run
# Output: Would remove stale link: /Users/alice/.qoder/skills/my-skill

# Apply the change
syncskill link build
# Prompts: Remove stale link /Users/alice/.qoder/skills/my-skill? [y/N]
```

### `profiles`

Maps profile names to arrays of skill names. Use `syncskill profile set <name> <skills...>` to define a profile and `syncskill inject --profile <name> --target <dir>` to copy its skills into a project. See [profiles and injection](usage-guide.md#profiles-and-injection).

### `pull_backup`

Set `pull_backup` to `false` to disable the local snapshot normally saved before `pull` or `sync` overwrites a managed skill. `SYNCSKILL_PULL_BACKUP=0` disables the backup, and `SYNCSKILL_PULL_BACKUP=1` forces it. Backups live under `.backups/skills/<skill>/pre-pull/` in the runtime directory.

### `ssh_defaults`

Set `port` or `identity_file` to provide defaults for servers that omit those fields. Set `multiplex` to `false` with `syncskill config set ssh_defaults.multiplex false`, or set `SYNCSKILL_SSH_MULTIPLEX=0`, to leave multiplexing settings to OpenSSH. Syncskill does not use its multiplexing options on Windows.

On supported platforms, Syncskill defaults to `/tmp/syncskill-<uid>/%C` for the control socket path and sets a `ControlPersist` of 60 seconds. Use `SYNCSKILL_SSH_CONTROL_DIR` to change the directory. Syncskill creates the socket directory with mode `0700`. It falls back to separate connections if the directory is a symlink, is owned by another user, permits access by other users, or would cause the socket path to exceed the 104-byte limit.

### `servers`

Defines named remote sync targets used by `diff`, `push`, `pull`, `sync`, `remote add/rm/list`, and `refresh --remote`.

Each server entry supports:

| Field | Required | Description |
|-------|----------|-------------|
| `host` | Yes | Hostname or IP address |
| `user` | No | SSH username (defaults to current user) |
| `port` | No | SSH port (defaults to 22) |
| `identity_file` | No | Path to SSH private key |
| `remote_repo` | No | Remote syncskill repository path |
| `node_bin` | No | Remote Node.js executable used for bootstrap checks and receiver commands; set its absolute path when nvm, fnm, or volta keeps Node off the non-interactive SSH `PATH` (Node.js 18+) |
| `remote_agents` | No | Agent directory mappings on the remote server |
| `skills.include` | No | Skills that should be active on this server when using the remote matrix editor |

Example:

```json
{
  "servers": {
    "alpha": {
      "host": "alpha.example.com",
      "user": "alice",
      "port": 22,
      "identity_file": "~/.ssh/id_ed25519",
      "remote_repo": "/srv/syncskill",
      "node_bin": "/home/alice/.nvm/versions/node/v22.23.4/bin/node",
      "remote_agents": {
        "claude": "/home/alice/.claude/skills",
        "qoder": "/home/alice/.qoder/skills"
      }
    }
  }
}
```

If remote Node.js is installed through nvm, fnm, or volta and is not on the non-interactive SSH `PATH`, set its remote path (absolute, or `~/…` for the remote home; single quotes keep the local shell from expanding it) with `syncskill remote add alpha --node-bin '~/.nvm/versions/node/v22.23.4/bin/node'`. Bootstrap validates this same Node.js 18+ executable that later runs the receiver. `syncskill remote check alpha` checks it (and ssh, the receiver version and the remote manifest version) without writing to the server; when `node_bin` is missing, push/pull/check list the node binaries found on the server with a ready `remote add alpha --node-bin '<path>'` command.

Remote lifecycle notes:

- `config show` or direct inspection of `~/.syncskill/config.json` is the source of truth for configured transport fields such as `host`, optional `user`, optional `port`, optional `identity_file`, optional `remote_repo`, configured `remote_agents`, and optional per-server `skills.include`
- `refresh --remote <server>` scans the configured `remote_agents` roots and updates `~/.syncskill/receivers/<server>.json` from the real remote skill directories
- With no remote agents declared, `refresh --remote <server>` checks which of `~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills` and the local `config.agents` paths under your home (as `~/...`) exist on the remote, and prints one `syncskill remote agent add <server> <name> '<path>'` per directory found; it adopts none of them
- `remote show <name>` prints the local receiver backup for one remote (`version`, `server`, `updated_at`, `remote_agents`, `links`)
- The remote matrix editor (`syncskill remote` / `syncskill config remote`) updates `config.json` intent first; when a receiver backup already exists, the next `push` seeds any missing `backup.links[skill]` entries for included skills without overriding explicit per-server backup state
- If a configured remote agent root path does not exist, `refresh --remote` fails instead of treating the remote skill tree as empty
- `servers.<name>.skills.include` is edited with `syncskill remote include add|rm|list <name> [skills...]` (`config set servers.<name>.skills.include '["a","b"]'` also works; `config set` refuses a path the config does not have with `E_USAGE_CONFIG_KEY`). It names skills by name; each must resolve locally to a managed `skills/<name>` directory or to a skill a configured source provides. `doctor` warns `INCLUDE_NOT_VISIBLE` (a warning, never an error) for names that resolve nowhere: push will not send them. Add their source, restore them under `skills/`, or remove them from the list

### `sources`

Defines external skill sources that can materialize content into the local sync repository.

In v2, new sources are added with `syncskill install <url-or-path>`. The old `source add`, `source update`, and `source restore` commands were removed; use top-level `update` to refresh sources.

Supported source types:

| Type | Description |
|------|-------------|
| `local` | Local filesystem directory |
| `git` | Git repository materialized under `~/.syncskill/.sources/<name>/checkout/` |
| `http` | HTTP archive (`.tar.gz`, `.tgz`, `.tar.bz2`, `.tar.xz`, `.zip`) |

Each source entry includes:

| Field | Required | Description |
|-------|----------|-------------|
| `type` | Yes | Source type (`local`, `git`, `http`) |
| `url` | Varies | Remote URL (required for git/http) |
| `path` | Yes | Relative subdirectory containing skills (use `.` for the source root) |
| `branch` | No | Git branch or tag (git sources only) |
| `ignore` | No | List of skill names to ignore |
| `archive_path` | No | Original archive file path (local archives only) |

The `path` field specifies where skills are located within the materialized source root:
- For git/http sources: a repo-relative subdirectory within the checkout (for example `skills`, `examples/skills`, or `.` for the checkout root)
- For local sources: a relative subdirectory within the local source root pointed to by `url` (for example `skills` or `.`)

Example:

```json
{
  "sources": {
    "vendor-docs": {
      "type": "git",
      "url": "https://github.com/org/vendor-docs.git",
      "path": "skills",
      "branch": "stable"
    },
    "repo-root": {
      "type": "git",
      "url": "https://github.com/org/skill-repo.git",
      "path": ".",
      "branch": "main"
    },
    "local-dev": {
      "type": "local",
      "url": "~/dev/skills",
      "path": "."
    },
    "archive-skills": {
      "type": "local",
      "url": "~/.syncskill/.sources/archive-skills/checkout",
      "path": ".",
      "archive_path": "~/Downloads/my-skills.tar.gz"
    }
  }
}
```

## Skills Registry

The current v2 `skills-registry.json` stores only HTTP dirty-detection baselines. Ignored state lives in `config.sources[*].ignore[]`, and active skill ownership is derived from config plus the materialized filesystem state:

```json
{
  "version": 2,
  "http_baselines": {
    "vendor-skill": {
      "hash": "abc123def456",
      "source": "vendor-docs"
    }
  }
}
```

## Manifest Format (3-field model)

Each server manifest (`~/.syncskill/manifests/<server>.json`) tracks sync state:

```json
{
  "version": 1,
  "server": "server-name",
  "updated_at": "2026-05-15T00:00:00Z",
  "skills": {
    "skill-name": {
      "local_hash": "abc123...",
      "remote_hash": "def456...",
      "recorded_hash": "abc123...",
      "direction": "conflict",
      "status": "conflict",
      "forced_conflict": true
    }
  }
}
```

**3-field model explanation:**
- `local_hash`: Current local file hash (recomputed on each refresh)
- `remote_hash`: Last known remote hash (fetched from remote manifest)
- `recorded_hash`: Baseline hash from last sync point (set after push/pull completes)
- `forced_conflict`: Optional sticky flag persisted only when `true`; used by `restore <skill>` so the manifest stays in `conflict` until a follow-up resolution clears it

The `recorded_hash` serves as a 3-way merge base:
- `local_hash ≠ recorded_hash` → Local changed since last sync
- `remote_hash ≠ recorded_hash` → Remote changed since last sync
- Both differ → Conflict

This design handles external operations (like `git checkout`) correctly: even if local files are reverted, `recorded_hash` remains unchanged, so the system detects the local change.

See the [automation guide](automation.md#exit-codes) for process exit codes.

## Install from Source

To install from source during local development:

```bash
npm ci
npm run build
npm link
syncskill --help
```

You can also run the built entrypoint directly:

```bash
node dist/index.js --help
```
