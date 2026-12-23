# syncskill

Syncskill is a CLI for managing AI agent skills. Keep a skill in one place, link it into the agent directories that need it, or copy a selected set of skills into a project with a lock file. You can also sync skills between machines over SSH.

## Who it's for

Use Syncskill if you maintain skills across multiple agent directories, such as those used by Claude Code, Codex, or Hermes. The CLI runs on its own. If you use Orca, it can call Syncskill to give each run its own skill snapshot.

## For agents and automation

Start with the [Automation guide](docs/automation.md): use `--no-interactive`, parse the JSONL that `--json` writes, and
check the exit code as well as the final result. Review `--plan install` output before applying the saved plan with
`--apply`. The [isolated plan → snapshot example](docs/automation.md#plan-and-apply) verifies the copied bundled skill
and its lock file under a temporary root, without linking into your usual agent directories or connecting over SSH.

## Install from source

Use Node.js 22.13+ in the 22.x LTS line, or Node.js 24 LTS. With Git and npm installed, run:

```bash
git clone https://github.com/blrbiran/syncskill.git
cd syncskill
npm ci
npm run build
node dist/index.js --help
```

## Create your first skill snapshot

From the checkout, try the bundled `syncskill` skill. The example needs no external skill source or SSH connection. `--sync-dir` keeps Syncskill state in the temporary `store` directory and resolves local agent homes under `store/.agent-home`.

```bash
work=$(mktemp -d "${TMPDIR:-/tmp}/syncskill-demo.XXXXXXXX")
node dist/index.js init --skip-scan --skip-self --sync-dir "$work/store"
node dist/index.js install self --sync-dir "$work/store"
node dist/index.js inject --skills syncskill --target "$work/snapshot" --sync-dir "$work/store"
ls -l "$work/snapshot/syncskill/SKILL.md" "$work/snapshot/syncskill-lock.json"
cat "$work/snapshot/syncskill-lock.json"
```

`SKILL.md` is a copy of the bundled skill. The lock file identifies the skill by name and records its content hash. The bundled skill's `source` and `resolved_commit` are both `null`.

## Choose a mode

| Mode | Use it when |
| --- | --- |
| [Local links](docs/usage-guide.md#scanning-and-linking) | Several agents on one machine should use the same skill files. Changes to the linked files are visible to each agent. |
| [Reproducible snapshots](docs/usage-guide.md#profiles-and-injection) | A project or run needs its own copy of a skill set. The lock records content hashes and Git revisions when available. |
| [Optional SSH sync](docs/usage-guide.md#remote-lifecycle-workflow) | You want to push or pull skills between machines, preview changes, and resolve conflicts. |

## Docs

- [Usage guide](docs/usage-guide.md) covers local workflows, source installs, and remote sync.
- [Configuration guide](docs/config-guide.md) covers `config.json`, paths, and environment variables.
- [Automation guide](docs/automation.md) covers plan and apply, JSONL output, and exit codes.
- [Design guide](docs/design-guide.md) describes the architecture and sync protocol.
