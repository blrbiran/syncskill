# syncskill

`syncskill` is a CLI for organizing AI agent skills in a local `~/.syncskill/` repository, linking them into agent-specific skill directories, and reconciling local state with remote servers.

v2 adds JSONL output, non-interactive execution, and plan/apply workflows for agent-friendly automation.

## Features

- **Multi-agent support**: Manage skills across Claude, Hermes, Qoder, and other AI agents
- **Source management**: Import skills from git repositories, HTTP archives, or local directories with `install`; maintain them with `source list`, top-level `update`, and `source remove`
- **Declarative linking**: Manage skill links with `link set`, `link add`, `link remove`, `link clear`, and `link build`
- **Agent automation**: Stream JSONL events, disable prompts, or split install planning from execution with `--json`, `--no-interactive`, `--plan`, `--apply`, and `--resolutions`
- **Remote sync**: Push and pull skills to/from remote servers via SSH/rsync, with optional `--timeout` control
- **Conflict resolution**: Three-way merge with manual or automatic resolution
- **Cross-platform**: Works on macOS, Linux, and Windows

## Install from source

```bash
npm install
npm run build
npm link
syncskill --help
```

Or run the built entrypoint directly:

```bash
node dist/index.js --help
```

## Quick Start

```bash
# Initialize the local repository
syncskill init

# Show status dashboard
syncskill

# Install the syncskill skill (for AI agents)
syncskill install self

# Preview built-in or external install plans first
syncskill --plan install self
syncskill --plan install https://github.com/org/skills-repo

# Show install help when no target is provided
syncskill install
# Apply a saved install plan (provide resolutions when required)
syncskill --apply /tmp/install.plan.json --resolutions /tmp/install.resolutions.json install https://github.com/org/skills-repo

# Link skills to agent directories
syncskill link                    # Open matrix editor
syncskill link add my-skill claude
syncskill link set my-skill claude cursor
syncskill link build              # Reconcile configured links and clean stale symlinks
syncskill unlink my-skill         # Alias for `syncskill link clear my-skill`
```

The shared local target `agents` maps to `~/.agents/skills/`.
Default local linking may use `agents` plus detected `private_agents`, so output can look like `Linked to: agents, claude`.
You can remove only the shared link with `syncskill link remove welcome agents`.

```bash
# Remove only the shared local link
syncskill link remove welcome agents
```

## Commands Overview

### Installation & Setup

| Command | Description |
|---------|-------------|
| `syncskill init` | Initialize `~/.syncskill/` directory structure |
| `syncskill install` / `i` | Show install help with no target; use `install self` for the built-in skill or `install <url-or-path>` for external sources |
| `syncskill install self` | Install built-in syncskill skill |
| `syncskill config` | Open interactive configuration menu |
| `syncskill config show` | Print current JSON configuration |
| `syncskill config set <key> <value>` | Set a configuration value in `config.json`; a path the config does not have (a typo such as `servers.alpha.skill.include`, or an unknown server) is refused with `E_USAGE_CONFIG_KEY` (exit 2) and nothing is written |
| `syncskill scan [--migrate-unmanaged] [--dry-run]` | Scan for new skills, optionally migrate unmanaged skills |

### Skill Linking

| Command | Description |
|---------|-------------|
| `syncskill link` | Open matrix editor for skill-to-agent links |
| `syncskill link edit <skill>` | Open single-skill editor |
| `syncskill link set <skill> <agents...>` | Replace a skill's linked agents declaratively |
| `syncskill link add <skill> <agent>` | Add one agent link for a skill |
| `syncskill link remove <skill> <agent>` | Remove one agent link for a skill |
| `syncskill link clear <skill>` | Remove all links for a skill |
| `syncskill link build` | Reconcile all configured links (auto-cleans stale symlinks) |
| `syncskill link list` / `ls` | Show realized link status |
| `syncskill link list -v` | Show realized link status with verbose text |
| `syncskill unlink <skill>` | Alias for `syncskill link clear <skill>` |

### Profiles & Injection

| Command | Description |
|---------|-------------|
| `syncskill profile set <name> <skills...>` | Define or replace a named skill profile |
| `syncskill profile ls [name]` | List profiles, or show one profile's skills |
| `syncskill profile rm <name>` | Remove a profile |
| `syncskill inject --profile <name> --target <dir>` | Copy a profile's skills into `<dir>` as a snapshot with a lock file (use `--skills a,b` instead of `--profile` for an ad-hoc list) |

`inject` copies a snapshot of the selected skills into `<dir>` (symlinks are dereferenced), refuses a target that is already occupied (exit 7), and writes `syncskill-lock.json` in the target recording each skill's source, `resolved_commit` and `content_md5`. It never touches agent skill directories or `config.links`. Unsafe skill names, unknown profiles, and invalid selector combinations exit 2.

### Source Management

| Command | Description |
|---------|-------------|
| `syncskill source list` / `ls` | List configured sources |
| `syncskill update [name\|--all] [--force] [--dry-run]` | Refresh source content |
| `syncskill source remove <name>` | Remove a source (interactive) |
| `syncskill install <url-or-path> [--path <dir>] [--type <type>]` | Install and register a source from git, HTTP archive, local directory, or archive file; `--path` selects the repo-relative skills subdirectory inside the source checkout, `--skill-subdir` is an alias for `--path`, and `--type` overrides source detection |

In v2, `source add`, `source update`, and `source restore` were removed. Use `install` to add new sources and top-level `update` to refresh them.
Repeated installs from the same git or HTTP source reuse the existing source entry. If you later install another subdirectory from that source, syncskill expands the recorded `path` as needed and keeps out-of-scope skills in `config.sources[*].ignore[]` instead of creating duplicate source records. If the requested skills are already present, syncskill reports them as already installed instead of treating the install as a silent no-op.

### Reconciliation

| Command | Description |
|---------|-------------|
| `syncskill status [--remote]` | Show sync status for all tracked servers (`--remote`: read each server's disk, read-only, instead of the cache) |
| `syncskill diff <server>` | Show pending changes for one server |
| `syncskill resolve <skill>` | Resolve a conflict |
| `syncskill restore <skill> [--server <server>\|--all-servers\|--dry-run]` | Restore the latest pre-pull backup, write a pre-restore snapshot, and mark tracked manifests as conflict |
| `syncskill refresh [server\|--all] [--local\|--remote]` | Refresh manifest state; no flags also print status |

### Remote Management

| Command | Description |
|---------|-------------|
| `syncskill remote` | Open skill → remote sync matrix editor |
| `syncskill remote add <name> [--host <host>] [--user <user> --port <port> --identity-file <path> --remote-repo <path> --node-bin <path>]` | Add a configured remote endpoint, or amend an existing one (`--host` is required only for a new remote; fields not given are kept) |
| `syncskill remote rm <name>` | Remove a configured remote endpoint |
| `syncskill remote list` / `ls` | List configured remotes |
| `syncskill remote show <name>` | Show the local receiver backup for one remote |
| `syncskill remote check <name>` | Check a remote without changing it: ssh reachability, `node_bin` runs and is Node.js 18+, the remote receiver matches this CLI (md5), the remote manifest version. Exit 5 when ssh fails, 8 when node or the manifest is unusable (spec §11.3); a stale receiver is only a warning |
| `syncskill remote upgrade <name>` | Install this CLI's receiver on the remote without pushing any skill; the remote `receiver_config.json` (agents and links) is kept. Use it when `prune`, `remote check` or a `--remote` preview says the receiver is older than this CLI |
| `syncskill remote include list/add/rm <server> [skills...]` | Edit `servers.<server>.skills.include`, the skills a remote carries. `add` warns `include-not-local` for a name with no local content (it is still added); removing the last name leaves `[]`, which means "carries no skills" and deletes nothing |
| `syncskill remote agent ls/add/rm ...` | Inspect or edit remote agent paths in the local receiver backup |
| `syncskill remote link ls/add/rm ...` | Inspect or edit remote skill links in the local receiver backup |
| `syncskill remote takeover <server> <skill>` | Replace remote directories with syncskill-managed symlinks |

To change the connection for an existing remote, use `syncskill remote add <name> --host <host>`. It changes only the options you supply, keeping the skill scope (`skills.include`) and agent mappings.

Use `syncskill remote rm <name>` followed by `syncskill remote add <name> --host <host>` only to intentionally reset the endpoint's configuration. Removing the entry drops its configured skill scope and agent settings. Before pushing, restore the intended scope and agent mappings, verify them with `syncskill remote include list <name>` and `syncskill remote agent ls <name>`, then review `syncskill push <name> --dry-run`. Add `--remote` to check the remote disk instead of the local cache.

When remote Node.js is installed by nvm, fnm, or volta and is missing from the non-interactive SSH `PATH`, set `node_bin` to its path on the remote host: absolute, or `~/…` for the remote home. Quote it in single quotes so your local shell does not expand `~` or `$HOME` to the local home. The same binary is checked during bootstrap and runs the receiver:

```bash
syncskill remote add alpha --host alpha.example.com --node-bin '~/.nvm/versions/node/v22.23.4/bin/node'
```

A `node_bin` pinned to an nvm version path stops working when nvm removes that version. `syncskill remote check alpha` finds this without a push and without writing to the server. When a push, pull or check finds `node_bin` missing (`E_RECEIVER_NODE_NOT_FOUND`, exit 8), it lists the node binaries that do exist on the server (under `~/.nvm/versions/node/*`, `~/.volta/bin`, fnm's `node-versions`, and the login `PATH`) with a ready `syncskill remote add <server> --node-bin '<path>'` for each; `remote add` on an existing remote changes only the fields given.

### Remote Sync

| Command | Description |
|---------|-------------|
| `syncskill push [server\|--all] [--timeout <seconds>]` | Push local changes to servers |
| `syncskill pull [server\|--all] [--timeout <seconds>] [--cross-server-policy <policy>] [--on-conflict <policy>] [--on-remote-deletion <policy>]` | Pull remote changes from servers |
| `syncskill sync [server\|--all] [--timeout <seconds>] [--cross-server-policy <policy>] [--on-conflict <policy>] [--on-remote-deletion <policy>]` | Full sync (pull then push) |
| `syncskill prune [server\|--all] [--apply] [--older-than <hours>]` | List (or with `--apply`, delete) staging trees an interrupted push left on the remote; defaults to a 24-hour dry run |

A push to a server with no remote agents copies the skills but links them into no agent; it warns `no-remote-agents` (in text and in `--json` `data.warnings`). Declare an agent with `syncskill remote agent add <server> <name> <path>`. On such a server, `syncskill refresh <server> --remote` checks which of `~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills` (and the remote-home form of each local agent path in `config.agents`) exist there and prints a ready `remote agent add` command for each (`--json`: an `info` event with `data.suggested_agents`). It never adds them itself.

What push and pull treat as "the local skill" and "the remote skill":

- **Local**: a managed directory under `~/.syncskill/skills/<name>`, or else the skill a configured source provides (the same lookup `link build` uses). A skill whose content lives in `sources.<s>.path` is hashed and pushed from there; it is never planned as a deletion. A recorded skill with no content anywhere shows as `missing-local` in `status`, and only that state can become a remote deletion. While any source cannot be read, push deletes nothing on that server (`local-presence-unverifiable`); a name a source ignores is kept (`source-ignored-kept`).
- **Remote**: `push`, `pull` and `sync` hash `<remote_repo>/skills/<name>` on the remote disk in the same command (one `scan-skills` call); the remote `manifest.json` is only the baseline. A direct edit on the server is pulled, and an edit on both sides is a conflict. An entry there that is not a real directory is `remote_presence: unverifiable`: kept, never pulled, deleted or replaced. If the scan finds no skills while a manifest lists some, the command stops with `E_REMOTE_SCAN_EMPTY` (exit 8).
- **`--dry-run` and `status`** send no SSH; their remote state is the cache, said in `--json` `data.remote_state: {"source": "cache", "as_of": …}`, in one line of the plan, and (for text `status`) one `<server>: remote state from cache (as of …)` line per server on stderr.
- **`--remote` on `status` and on `push`/`pull`/`sync --dry-run`** reads each server's disk once, read-only (one `md5sum` of the receiver and one `scan-skills`; no receiver deploy, no write), so the preview sees a direct edit on the server the way the real run will (`remote_state.source: "remote"`). If the read fails, or the server's receiver is missing or older than this CLI, the preview falls back to the cache and says why (`remote_state.fallback: {code, reason}`), and the command exits with that code's exit code (5 for ssh, 8 for the receiver) after printing the cached plan. A legacy or empty remote stops the preview with the same error the real run would give. `--remote` without `--dry-run` on push/pull/sync is a usage error (a real run already reads the disk), and so is `status --remote --no-refresh`.
- **Pull never writes into a source directory**: writes, deletions and keep-remote resolutions for a source-backed skill are skipped with `pull-source-backed` (counted as skipped, so a single-server pull exits 6).
- **Push is per skill**: a directory that vanished after planning is skipped (`local-skill-vanished`); one skill's transfer failure is named in `data.failed` and the rest are still sent; the command then exits 5.

#### SSH connection sharing

One push makes a dozen or more ssh connections (each remote step, and rsync's own). syncskill shares one connection per server through OpenSSH multiplexing: every `ssh` it runs, and rsync's `-e` ssh, gets `-o ControlMaster=auto -o ControlPath=/tmp/syncskill-<uid>/%C -o ControlPersist=60s`. A push then handshakes once — faster, and OpenSSH 10.1+ prints its post-quantum key-exchange warning once instead of on every connection. The shared connection closes 60 seconds after its last use.

- The socket directory is created with mode `0700`. If it exists but is not yours, is a symlink, or is open to other users, syncskill does not use it or change it, and connects without sharing. `SYNCSKILL_SSH_CONTROL_DIR` moves it. A directory whose socket path would exceed the 104-byte Unix socket limit also turns sharing off.
- These command-line options take precedence over `ControlMaster`/`ControlPath`/`ControlPersist` in `~/.ssh/config`. To leave those to your ssh config (or if sharing causes trouble), turn it off with `syncskill config set ssh_defaults.multiplex false` or `SYNCSKILL_SSH_MULTIPLEX=0`.
- Not used on Windows.

### Diagnostics

| Command | Description |
|---------|-------------|
| `syncskill doctor` | Diagnose config issues |
| `syncskill doctor --fix` | Interactive repair |
| `syncskill doctor --fix -y` | Auto-repair all auto-fixable issues |

If multiple configured agents resolve to the same underlying skills directory, `syncskill doctor` warns instead of assuming they are independent.
`syncskill doctor --fix` does not auto-remove duplicate-directory agent mappings.

### Troubleshooting

- **OpenSSH 10.x prints a post-quantum key-exchange warning on every push.** Connection sharing (above) cuts it to one per push. To silence it for one host, add `WarnWeakCrypto no-pq-kex` under that `Host` in `~/.ssh/config` (option documented in `man ssh_config` for OpenSSH 10.x; checked against OpenSSH_10.3p1). It only hides the warning: the connection still does not use a post-quantum key exchange.

### Global Options

- `--json` - Stream JSON Lines for command output
- `--no-interactive` - Disable interactive prompts and TUI flows
- `--no-refresh` - Skip automatic manifest refresh (`status` and every `--dry-run` refresh in memory only and never write the stored manifests); `status --json --no-refresh` marks the envelope and every row `unrefreshed: true`
- `-y, --yes` - Skip confirmation prompts
- `--yes-destructive` - Allow destructive actions in non-interactive mode
- `--dry-run` - Preview changes without executing; nothing under `~/.syncskill` is written (manifests, history, receiver backups)
- `SYNCSKILL_STRICT=1` - Treat partial skip results as exit code 6
- `SYNCSKILL_PULL_BACKUP=0|1` - Disable or force local pre-pull backups for `pull` / `sync`

### Reading JSONL output

Commands such as `refresh`, `status`, `push`, `pull`, and `sync` write one JSON object per stdout line. Parse each line independently. Warnings and errors can appear before the single final `result` event. Its `ok` is true when the command exits 0. On failure, read the error events or the details in the result's `summary`.

Capture stderr separately to keep diagnostics available while parsing stdout. Save the command's exit status before running the parser.

```sh
syncskill --json push lab --dry-run >events.jsonl 2>diagnostics.log
rc=$?
jq -c 'select(.type == "result")' events.jsonl
printf 'syncskill exit code %s\n' "$rc"
```

Use `refresh --remote <server>` when you want reconciliation to rescan the real remote skill tree and update `~/.syncskill/receivers/<server>.json` without pulling remote skill contents into the local repository.
Use `pull` when you want to copy remote skill contents into the local repository.
Use `--on-remote-deletion` on `pull` / `sync` when you need to choose how remote deletions affect local skills.
Use `config.pull_backup` or `SYNCSKILL_PULL_BACKUP` to control local pre-pull backups; `--no-pull-backup` is no longer a public CLI flag.
Use `remote show <name>` to inspect the local receiver backup (`updated_at`, `remote_agents`, `links`) for one remote.
Use `config show` or inspect `~/.syncskill/config.json` when you need the configured transport fields such as `host`, `user`, `port`, `identity_file`, and optional `remote_repo`.
For v2 migrations: `server probe` was removed; use `remote list`, `config show`, and sync/refresh commands to validate remote configuration.

## Configuration Notes

- Runtime config is stored in `~/.syncskill/config.json`.
- Older `config.yaml` references in previous docs/examples should be treated as `config.json` in v2.
- External sources are installed with `install` and refreshed with top-level `update`; the deprecated `source add`, `source update`, and `source restore` command forms were removed from the v2 command surface.

## Verification

```bash
npm run build
npm test
```

`npm test` first typechecks `src/` and `tests/` (`npm run typecheck`, `tsconfig.json`); a type error fails the run.
The integration tests run the compiled CLI (`dist/index.js`). Every `vitest run` (`npm test` or `npx vitest run …`)
first rebuilds `dist/` when it was not built from the current `src/`, `skills/` and build config
(`tests/setup/build-dist.ts`, stamp `dist/.build-inputs.json`), so a test never checks a stale build; a failing build
stops the run with its output.

## Docs

- [Usage Guide](docs/usage-guide.md) - CLI commands and workflows
- [Configuration Guide](docs/config-guide.md) - config.json reference
- [Design Guide](docs/design-guide.md) - Architecture and module responsibilities
