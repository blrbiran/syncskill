# Usage Guide

## First Run

Initialize the local repository, inspect the generated configuration, use the local dashboard, scan for managed skills, and link them into configured agent directories.

```bash
syncskill init
syncskill
syncskill config show
syncskill scan
syncskill link build
```

After `init`, local state lives under `~/.syncskill/` by default. To try the CLI in isolation, follow the [first snapshot walkthrough](../README.md#create-your-first-skill-snapshot).

Pass an absolute path to `--sync-dir` or set `SYNCSKILL_DIR` to relocate the runtime directory. Local agent paths relative to `~` resolve under `<sync-dir>/.agent-home`, including the shared target at `<sync-dir>/.agent-home/.agents/skills/`. The CLI refuses configured agent paths that resolve outside the relocated runtime directory. See [runtime paths](config-guide.md#runtime-paths) for the `--config` compatibility alias.

For scripts that need to preview or approve installs before writing, see [plan and apply](automation.md#plan-and-apply).

### Init Options

| Option | Description |
|--------|-------------|
| `--skip-scan` | Skip migrating skills from detected agent directories |
| `--skip-self` | Skip installing the syncskill skill |
| `-y, --yes` | Accept all defaults without prompting |

## Local Workflow

Use the local workflow when curating skills on one machine.

### Scanning and Linking

```bash
# Scan for new skills in sources and ~/.syncskill/skills/
syncskill scan

# Scan and migrate unmanaged skills from agent directories
syncskill scan --migrate-unmanaged

# Preview scan results without making changes
syncskill scan --dry-run

# Show link status
syncskill link list
syncskill link ls
syncskill link list -v    # verbose text output

# Open the full matrix editor
syncskill link edit

# Open the single-skill editor
syncskill link edit welcome

# Set the full agent list for a skill (replaces existing links)
syncskill link set welcome claude cursor

# Append one agent link
syncskill link add welcome claude

# Remove one agent link
syncskill link remove welcome claude

# Clear all links for a skill
syncskill link clear welcome
syncskill unlink welcome

# Apply all configured links
syncskill link build

# Preview link changes without applying
syncskill link build --dry-run
syncskill link set welcome claude cursor --dry-run
syncskill unlink welcome --dry-run

# Auto-confirm stale link removal
syncskill link build -y
```

Use `link edit` for interactive workflows and `link set` / `link add` / `link remove` / `link clear` for explicit non-interactive updates.

`unlink <skill>` is an alias for `link clear <skill>`.

`link set` is idempotent and replaces the full configured agent list for the skill. `link add` and `link remove` make incremental changes.

All link commands also support the global `--no-interactive` flag when you want commands to fail instead of prompting.

```bash
# Safe for automation
syncskill --no-interactive link build
syncskill --json link list
```

When you use `--json`, `link list` returns machine-readable realized status output instead of the symbol matrix.

`syncskill link` edits the configured skill → agent assignment matrix. `syncskill link list` / `link ls` shows the realized on-disk state for every managed local skill × configured agent cell, including realized shared links under `~/.agents/skills/`.

Link subcommands:

| Command | Description |
|--------|-------------|
| `link list` | Show realized on-disk link status for all managed skills |
| `link edit [skill]` | Open the interactive matrix editor |
| `link set <skill> <agents...>` | Replace the configured agents for one skill |
| `link add <skill> <agents...>` | Add configured agents for one skill |
| `link remove <skill> <agents...>` | Remove configured agents for one skill |
| `link clear <skill>` | Remove all configured agents for one skill |
| `link build` | Reconcile configured links into agent directories |
| `unlink <skill>` | Alias for `link clear <skill>` |

Link command options:

| Option | Applies to | Description |
|--------|------------|-------------|
| `-y, --yes` | `link set`, `link add`, `link clear`, `link build`, `unlink` | Auto-confirm prompts when the command is otherwise allowed; `link clear` / `unlink` still require `--yes-destructive` in non-interactive mode |
| `--dry-run` | `link set`, `link add`, `link remove`, `link clear`, `link build`, `unlink` | Preview what would change |
| `-v, --verbose` | `link list` | Show text status instead of symbols |
| `--no-interactive` | global | Disable prompts for automation |
| `--json` | global | Emit JSONL instead of text, on every command |

Note: `link edit` requires an interactive terminal. If you pass `--no-interactive`, use `link set`, `link add`, or `link remove` instead.

### Stale Link Reconciliation

The `link` workflow automatically detects and offers to remove stale links. Stale links occur when:

- You remove a skill from an agent in `link edit`
- You clear a skill's links but symlinks remain from a previous session
- Configuration changes leave orphaned symlinks in agent directories or under the shared `~/.agents/skills/` target

When applying link changes, syncskill checks for symlinks that point to managed skills but are no longer in the current configuration:

```bash
$ syncskill link add my-skill claude

✓ Linked my-skill to: agents, claude

Remove my-skill from hermes, qoder? (no longer in config) [Y/n] y
✓ Removed
```

With the default runtime paths, the shared `agents` target maps to `~/.agents/skills/`. New installs can link there when the directory already exists, as well as to detected private agents. If the skill is linked to `agents` and `claude`, `syncskill link remove welcome agents` removes just the shared link for `welcome`.

For batch operations:

```bash
$ syncskill link build

✓ Linked 5 skills

Links to remove (no longer in config):
  my-repo:
    skill-a: hermes, qoder
    skill-b: qoder
  manual:
    local-tool: hermes

Remove 4 links? [Y/n] y
✓ Removed 4 links
```

Link reconciliation options:

| Option | Description |
|--------|-------------|
| `-y, --yes` | Auto-confirm stale link removal |
| `--dry-run` | Preview what would be linked and removed |

`syncskill link build` deduplicates materialized agent directories by canonical `realpath` before removing stale links.
If `claude` and `codex` resolve to the same underlying directory, syncskill treats that directory as one cleanup domain and will not remove a still-valid managed link only because one alias is no longer targeted.

Link status symbols:

| Symbol | Status | Meaning |
|--------|--------|---------|
| `✓` | linked | Symlink is working |
| `⚠` | copied | Fallback to copy (needs attention) |
| `-` | unconfigured | This skill is not configured for that agent |
| `·` | missing | Configured for that agent, but no on-disk entry exists |
| `✗` | broken | Symlink target missing |

### Managing Sources

```bash
# List configured sources
syncskill source list
syncskill source ls

# Update all configured sources
syncskill update --all

# Update a specific source
syncskill update vendor-docs

# Skip confirmations (dirty sources are still skipped unless --force)
syncskill update --all -y

# Force update after backup
syncskill update --all --force

# Preview source updates without changing anything
syncskill update --all --dry-run

# Remove a source (interactive)
syncskill source remove vendor-docs

# Remove with force (skip confirmation)
syncskill source remove vendor-docs --force
```

Source update options:

| Option | Description |
|--------|-------------|
| `[name]` | Update specific source (interactive selection if omitted) |
| `--all` | Update all updatable sources |
| `-y, --yes` | Skip confirmations (skips dirty sources unless `--force`) |
| `--force` | Force update dirty sources (backs up modified skills first) |
| `--dry-run` | Preview dirty detection and pending updates without changing files |

**Dirty source handling**: When a source has local modifications (`git status` shows changes, or HTTP source hash differs from last update), the update is skipped by default. Use `--force` to overwrite after an automatic git stash or sidecar backup under `~/.syncskill/.backups/sources/<source>/pre-update/`.

`source add`, `source update`, and `source restore` were removed in v2. Install new sources with `syncskill install <url-or-path>`, then use `source list`, top-level `update`, and `source remove` to maintain them.

### Installing Skills

```bash
# Show install help
syncskill install

# Install the syncskill skill itself
syncskill install self

# Install from a GitHub URL
syncskill install https://github.com/org/skills-repo
syncskill i https://github.com/org/skills-repo

# Install with options
syncskill install https://github.com/org/repo --name my-skills --branch main

# Install without prompts
syncskill install https://github.com/org/repo -y
```

Install options:

| Option | Description |
|--------|-------------|
| `--name <name>` | Source name |
| `--path <path>` | Repo-relative subdirectory within the source checkout containing skills (use `.` for repo root) |
| `--skill-subdir <dir>` | Alias for `--path` |
| `--type <type>` | Force source type detection (`git`, `http`, `local`) |
| `--branch <branch>` | Git branch or tag |
| `-y, --yes` | Skip confirmation prompts |

`syncskill install` with no target shows help. Use `install self` for the built-in skill or `install <url-or-path>` for external sources.
Repeated installs from the same git or HTTP source reuse the existing source entry. If the new request widens the scope, syncskill expands the recorded `path` and writes unrelated skills to `config.sources[*].ignore[]` instead of creating duplicate source records. If the requested skills are already present, syncskill reports them as already installed instead of treating the install as a silent no-op.

To preview or hand off either kind of install, see [plan and apply](automation.md#plan-and-apply).

### Profiles and Injection

```bash
syncskill profile set review alpha beta
syncskill profile ls review
syncskill profile rm review
syncskill inject --profile review --target ./out
syncskill inject --skills alpha,beta --target ./out-ad-hoc
```

`inject` copies a snapshot of the selected skills into `<dir>` (symlinks are dereferenced), refuses a target that is already occupied (exit 7), and writes `syncskill-lock.json` in the target recording each skill's name, source, `resolved_commit`, and `content_md5`. For the bundled skill, `source` and `resolved_commit` are `null`. It never touches agent skill directories or `config.links`. Unsafe skill names, unknown profiles, and invalid selector combinations exit 2.

### Typical Loop

1. Add or edit a skill under `~/.syncskill/skills/`
2. Run `syncskill scan` to register newly discovered skills
3. Run `syncskill link build` or `syncskill link set <skill> <agents...>` to publish links into agent directories
4. Use `syncskill install`, `syncskill source list`, and `syncskill update` to manage external sources

## Reconciliation Workflow

Use reconciliation commands to understand drift between local state, recorded manifest state, and remote servers.

```bash
# Show status for all tracked servers
syncskill status

# Show pending changes for one server
syncskill diff alpha

# Resolve a conflict interactively
syncskill resolve welcome

# Resolve keeping local version
syncskill resolve welcome --local

# Resolve keeping remote version
syncskill resolve welcome --remote

# Show diff before resolving
syncskill resolve welcome --diff
syncskill resolve welcome --local --diff

# Refresh both local and remote manifest state, then show status
syncskill refresh alpha

# Restore the latest pre-pull backup for one skill
syncskill restore welcome

# Only mark one tracked server manifest as conflict after restore
syncskill restore welcome --server beta

# Preview restore without changing files or manifests
syncskill restore welcome --dry-run
```

`restore <skill>` replays the latest `~/.syncskill/.backups/skills/<skill>/pre-pull/` snapshot into the local skill directory, saves the current local state first under `~/.syncskill/.backups/skills/<skill>/pre-restore/`, and marks tracked manifests as conflict so you can review and resolve the restored state explicitly.

Recommended flow:

1. Run `syncskill status` to see all tracked server rows (read-only: it refreshes local state in memory and writes nothing)
2. Run `syncskill diff alpha` to focus on one server
3. If a skill is in conflict, run `syncskill resolve <skill>` (interactive or with `--local`/`--remote`)
4. If you need to roll back the last pull/sync overwrite locally, run `syncskill restore <skill>` and then review the resulting conflict state
5. Run `syncskill refresh alpha` when you want to refresh manifest state before reviewing again

## Remote Lifecycle Workflow

Remote sync uses OpenSSH and rsync, with Node.js 18 or newer on the remote host. Use the lifecycle commands to configure servers and inspect their local receiver backups.

```bash
# List configured remotes
syncskill remote list

# Refresh remote manifest + receiver backup without pulling content
syncskill refresh --remote alpha

# Show the local receiver backup for one remote
syncskill remote show alpha

# Check ssh, node_bin, the receiver and the remote manifest version without changing the server
syncskill remote check alpha
```

Recommended flow:

1. Run `syncskill remote list` to see configured remote targets
2. Run `syncskill config show` or inspect `~/.syncskill/config.json` to review transport fields such as `host`, `user`, `port`, `identity_file`, and optional `remote_repo`
3. Run `syncskill refresh --remote alpha` when you want reconciliation to rescan the remote skill tree and update `~/.syncskill/receivers/alpha.json`. On a new server with no remote agents it prints a `syncskill remote agent add alpha <name> '<path>'` command for each usual skill directory it finds there; run the ones you want
4. Run `syncskill remote show alpha` to inspect the resulting local receiver backup (`updated_at`, `remote_agents`, `links`)
5. Use `syncskill remote` / `syncskill config remote` to edit skill → server intent in the matrix UI when needed; this updates `config.json` and the next `push` seeds missing per-server backup links for included skills.
6. Run `syncskill pull alpha` when you want to materialize remote skill contents locally.

A push to a server with no configured remote agents copies skills without creating agent links and warns `no-remote-agents`. See [JSONL output](automation.md#reading-jsonl-output) for scripted discovery of remote agents.

If you need to validate connectivity, use your normal SSH command path first, then run `refresh`, `pull`, or `push` from syncskill.

```bash
ssh -i ~/.ssh/id_ed25519 user@example.com
syncskill refresh --remote alpha
```

### Remote commands

| Command | Description |
|---------|-------------|
| `syncskill remote` | Open skill → remote sync matrix editor |
| `syncskill remote add <name> [--host <host>] [--user <user> --port <port> --identity-file <path> --remote-repo <path> --node-bin <path>]` | Add a configured remote endpoint, or amend an existing one (`--host` is required only for a new remote; fields not given are kept) |
| `syncskill remote rm <name>` | Remove a configured remote endpoint |
| `syncskill remote list` / `syncskill remote ls` | List configured remotes |
| `syncskill remote show <name>` | Show the local receiver backup for one remote |
| `syncskill remote check <name>` | Check a remote without changing it: ssh reachability, `node_bin` runs and is Node.js 18+, the remote receiver matches this CLI (md5), the remote manifest version. Exit 5 when ssh fails, 8 when node or the manifest is unusable ([exit codes](automation.md#exit-codes)); a stale receiver is only a warning |
| `syncskill remote upgrade <name>` | Install this CLI's receiver on the remote without pushing any skill; the remote `receiver_config.json` (agents and links) is kept. Use it when `prune`, `remote check` or a `--remote` preview says the receiver is older than this CLI |
| `syncskill remote include list <server>` / `syncskill remote include add\|rm <server> <skills...>` | Edit `servers.<server>.skills.include`, the skills a remote carries. `add` warns `include-not-local` for a name with no local content (it is still added); removing the last name leaves `[]`, which means "carries no skills" and deletes nothing |
| `syncskill remote agent ls <server>` / `syncskill remote agent add <server> <name> <path>` / `syncskill remote agent rm <server> <name>` | Inspect or edit remote agent paths in the local receiver backup |
| `syncskill remote link ls <server>` / `syncskill remote link add <server> <skill> <agent>` / `syncskill remote link rm <server> <skill> [agent]` | Inspect or edit remote skill links in the local receiver backup |
| `syncskill remote takeover <server> <skill>` | Replace remote directories with syncskill-managed symlinks |

To change the connection for an existing remote, use `syncskill remote add <name> --host <host>`. It changes only the options you supply, keeping the skill scope (`skills.include`) and agent mappings.

Use `syncskill remote rm <name>` followed by `syncskill remote add <name> --host <host>` only to intentionally reset the endpoint's configuration. Removing the entry drops its configured skill scope and agent settings. Before pushing, restore the intended scope and agent mappings, verify them with `syncskill remote include list <name>` and `syncskill remote agent ls <name>`, then review `syncskill push <name> --dry-run`. Add `--remote` to check the remote disk instead of the local cache.

When remote Node.js is installed by nvm, fnm, or volta and is missing from the non-interactive SSH `PATH`, set `node_bin` to its path on the remote host: absolute, or `~/…` for the remote home. Quote it in single quotes so your local shell does not expand `~` or `$HOME` to the local home. The same binary is checked during bootstrap and runs the receiver:

```bash
syncskill remote add alpha --host alpha.example.com --node-bin '~/.nvm/versions/node/v22.23.4/bin/node'
```

A `node_bin` pinned to an nvm version path stops working when nvm removes that version. `syncskill remote check alpha` finds this without a push and without writing to the server. When a push, pull or check finds `node_bin` missing (`E_RECEIVER_NODE_NOT_FOUND`, exit 8), it lists the node binaries that do exist on the server (under `~/.nvm/versions/node/*`, `~/.volta/bin`, fnm's `node-versions`, and the login `PATH`) with a ready `syncskill remote add <server> --node-bin '<path>'` for each; `remote add` on an existing remote changes only the fields given.

## Remote Sync Workflow

Use sync commands once servers are configured.

```bash
# Push to a specific server
syncskill push alpha

# Push to all servers
syncskill push --all

# Pull from a specific server
syncskill pull alpha

# Pull from all servers
syncskill pull --all

# Full sync (pull then push) for all servers
syncskill sync --all

# Preview changes without executing
syncskill push --dry-run
syncskill pull --dry-run
syncskill sync --dry-run

# Set SSH operation timeout in seconds
syncskill push alpha --timeout 60
syncskill pull alpha --timeout 60
syncskill sync --all --timeout 60
```

Remote sync options:

| Option | Commands | Description |
|--------|----------|-------------|
| `--timeout <seconds>` | `push`, `pull`, `sync` | Override the default SSH/rsync timeout |
| `--cross-server-policy <policy>` | `pull`, `sync` | Resolve cross-server conflicts with `first-wins`, `last-wins`, `abort`, `prompt`, or `server:<name>` |
| `--on-conflict <policy>` | `push`, `pull`, `sync` | Resolve per-server conflicts with `keep-local`, `keep-remote`, `skip`, or `abort` |
| `--on-remote-deletion <policy>` | `pull`, `sync` | Handle remote deletions with `keep-local`, `delete`, or `prompt` |

Use `--timeout` when a remote server is slow to respond or you want the command to fail faster than the system SSH defaults. Use `--on-remote-deletion` when you need to choose how remote deletions affect local skills.

For unattended remote cleanup during `push` or `sync`, pass both `-y` (or `--yes`) and `--yes-destructive`. For example, use `syncskill push alpha -y --yes-destructive` after reviewing the deletion candidates with `--dry-run`. Without a terminal, a lone `--yes-destructive` is refused before any sync work. When an ordinary JSON push keeps eligible deletions because cleanup was unconfirmed, `summary.data.warnings` includes `destructive-not-confirmed` with the server and affected skills.

A `--dry-run` preview refreshes local manifest state in memory without writing it to disk. A push preview lists planned transfers and a deletion set covering local deletions and skills outside the server’s configured scope. Text output prints warnings as `warning: <code>: <detail>`. JSON puts them in `summary.data.warnings`.

See [pre-pull backups](config-guide.md#pull_backup) for backup settings and the [automation guide](automation.md#exit-codes) for partial skips and other exit codes.

Example timeout failure:

```text
Operation timed out after 60 seconds.
Check network connectivity or increase --timeout value.
```

```bash
# Retry with a longer timeout
syncskill sync alpha --timeout 120
```

Typical remote flow:

1. Configure servers in `~/.syncskill/config.json`
2. Optionally validate SSH access outside syncskill
3. Run `syncskill refresh --remote alpha` to update remote manifest state
4. Run `syncskill push alpha` to publish local changes
5. Run `syncskill pull alpha` to fetch remote changes
6. Run `syncskill sync --all` for full pull-then-push orchestration

### What push and pull compare

- **Local**: a managed directory under `~/.syncskill/skills/<name>`, or else the skill a configured source provides (the same lookup `link build` uses). A skill whose content lives in `sources.<s>.path` is hashed and pushed from there; it is never planned as a deletion. A recorded skill with no content anywhere shows as `missing-local` in `status`, and only that state can become a remote deletion. While any source cannot be read, push deletes nothing on that server (`local-presence-unverifiable`); a name a source ignores is kept (`source-ignored-kept`).
- **Remote**: `push`, `pull` and `sync` hash `<remote_repo>/skills/<name>` on the remote disk. The remote `manifest.json` provides the comparison baseline. A remote-only edit is eligible for pull. Diverging edits on both sides produce a conflict. An entry there that is not a real directory is `remote_presence: unverifiable`: kept, never pulled, deleted or replaced. If the scan finds no skills while a manifest lists some, the command stops with `E_REMOTE_SCAN_EMPTY` (exit 8).
- **Pull** writes to verified managed directories under `~/.syncskill/skills/`. A skill read from a cached Git checkout
  can be pulled into a managed copy while the checkout stays intact. A skill linked directly to a local source stays
  where it is, and pull skips it with `pull-source-backed`. If a remote deletion would expose a Git checkout copy,
  pull keeps the managed copy and reports `pull-git-checkout-kept`.
- **`.git` is not skill content**: a `.git` file or directory inside a skill copy, at any depth, is left out of hashes, comparisons and transfers. When syncskill replaces or removes a copy that holds one, it moves the whole old directory to `~/.syncskill/replaced/<skill>-<time>-<id>` (under `<remote_repo>/replaced/` on a server), because it may hold commits that exist nowhere else. A pull names the path with `git-metadata-kept`. Nothing cleans that directory: delete a copy when you no longer need it.
- **Push failures**: a directory that disappears after planning is skipped (`local-skill-vanished`). Transfer failures are reported by skill in `summary.data.failed` and the command exits 5.

### Cached and live remote state

```bash
syncskill status --remote
syncskill push alpha --dry-run --remote
syncskill pull alpha --dry-run --remote
syncskill sync alpha --dry-run --remote
```

- **`status` and sync previews without `--remote`** use the local cache and make no SSH connection. The source and timestamp appear in JSON as `summary.data.remote_state: {"source": "cache", "as_of": …}`, in one line of the plan, and (for text `status`) one `<server>: remote state from cache (as of …)` line per server on stderr.
- **`--remote` on `status` and on `push`/`pull`/`sync --dry-run`** reads from the remote disk without deploying the receiver or writing to the server, so the preview sees a direct edit on the server the way the real run will (`remote_state.source: "remote"`). If the read fails, or the server's receiver is missing or older than this CLI, the preview falls back to the cache and says why (`remote_state.fallback: {code, reason}`), and the command exits 5 for SSH failures or 8 for receiver failures after printing the cached plan. A legacy or empty remote stops the preview with the same error the real run would give. `--remote` without `--dry-run` on push/pull/sync is a usage error (a real run already reads the disk), and so is `status --remote --no-refresh`.

### SSH connection sharing

Syncskill reuses an OpenSSH connection per server for SSH and rsync when multiplexing is enabled. The connection stays open for 60 seconds after its last use. The CLI stores the control socket in a private directory and falls back to separate connections if it cannot safely use that directory. See [SSH defaults](config-guide.md#ssh_defaults) for settings and how to let `~/.ssh/config` control multiplexing.

When each SSH connection produces the OpenSSH 10.x warning about key exchange without post-quantum protection, reusing the connection reduces duplicate warnings. To suppress that warning for a host, add `WarnWeakCrypto no-pq-kex` in the host's `~/.ssh/config` block. This changes warning output only.

### Stale staging cleanup

A push transfers into a hidden `.<skill>.staging-*` directory and asks the receiver to swap it in atomically. An interrupted push cleans its staging tree up; if the remote process died first, an orphan can survive. `prune` lists those orphans and, with `--apply`, deletes them. Live skill directories are never candidates.

```bash
# List orphan staging trees older than 24 hours (dry run)
syncskill prune alpha

# Delete them
syncskill prune alpha --apply

# Look at older-than-one-week orphans on every server
syncskill prune --all --older-than 168

# Machine-readable
syncskill prune --all --json
```

`--older-than` is in hours and defaults to 24, so a push that is still running is never touched. A corrupt remote `manifest.json` is reported as `manifest-invalid`; the receiver keeps the previous parseable manifest at `manifest.json.bak` and the error names that file.

## Configuration

```bash
# Open interactive config menu
syncskill config

# Show current config
syncskill config show

# Set a config value
syncskill config set conflict_resolution keep-local

# Show all config paths
syncskill config set --show-paths

# Edit skill -> agent links (matrix editor)
syncskill link edit

# Edit skill -> remote sync mapping (matrix editor)
syncskill remote
syncskill config remote

# Add or inspect configured remotes
syncskill remote add alpha --host alpha.example.com --user alice --remote-repo /srv/syncskill
# Set the remote Node.js binary when nvm, fnm, or volta keeps it off non-interactive SSH PATH
syncskill remote add alpha --node-bin '~/.nvm/versions/node/v22.23.4/bin/node'
# Amend one field; every field not named here is kept (--host is only required for a new remote)
syncskill remote add alpha --port 2222
syncskill remote list
syncskill remote show alpha
```

The [configuration guide](config-guide.md#fields) describes each field and how `config set` handles unknown paths. `syncskill remote` and `syncskill config remote` open the same remote matrix editor.

## Diagnostics

```bash
# Check config for issues
syncskill doctor

# Interactive repair
syncskill doctor --fix

# Auto-repair all fixable issues
syncskill doctor --fix -y

```

The doctor command checks for:
- Invalid agent paths
- Skills in links that don't exist
- Agents in links that aren't configured
- Invalid source paths
- Stale or corrupt skills-registry.json entries

`syncskill doctor --fix` leaves `AGENT_PATH_DUPLICATE` warnings for manual resolution.

## Global Options

| Option | Description |
|--------|-------------|
| `--json` | Output JSONL events instead of human-readable text, on every command; never prompts |
| `--no-interactive` | Disable interactive prompts and fail if input is required |
| `--plan` | Print a plan without executing it |
| `--apply <path>` | Execute a previously generated plan file |
| `--resolutions <path>` | Provide a resolutions file for unresolved plan items |
| `--no-refresh` | Skip automatic manifest refresh before commands |
| `--sync-dir <path>` | Relocate the runtime directory and local agent home |
| `--config <path>` | Compatibility alias for `--sync-dir` when the filename is `config.json` or `config.yaml` |
| `-y, --yes` | Skip confirmation prompts |
| `--yes-destructive` | Allow destructive actions in non-interactive mode |
| `--dry-run` | Preview changes without executing (only on commands that declare it; elsewhere refused with `E_USAGE_GLOBAL_FLAG`) |
| `--force` | Skip confirmation prompts (only on commands that declare it) |
| `--quiet` | Not supported: use `--json` or redirect stdout |

See [environment variables](config-guide.md#environment-variables) for defaults and [automation](automation.md) for JSONL examples and exit codes.

## Install from Source

```bash
npm ci
npm run build
npm link
syncskill --help
```

Or run the built entrypoint directly:

```bash
node dist/index.js --help
```

## Verification

Default required gate:

```bash
npm run test
npm run build
```

Additional suites:

```bash
npm run test:integration
npm run test:e2e
npm run test:e2e:network
```

Built CLI sanity:

```bash
node dist/index.js --help
```
