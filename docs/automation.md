# Automation Guide

Use Syncskill in scripts and agent workflows with `--no-interactive` and `--json`. See the [configuration guide](config-guide.md#environment-variables) for environment variable equivalents.

## Plan and apply

Use `--plan` with `install` to review what would change. Save the plan for `--apply` when execution follows approval or happens in a separate run.

```bash
plan_dir=$(mktemp -d "${TMPDIR:-/tmp}/syncskill-plan.XXXXXXXX")
syncskill --plan install self > "$plan_dir/install.json"
# After reviewing the plan
syncskill --apply "$plan_dir/install.json" install self
```

Use the same flags with `install <url-or-path>` for external sources. If the plan contains an unresolved skill selection, provide the choices using `--resolutions <path>`. Both `--apply` and `--resolutions` accept `-` to read from stdin.

## Reading JSONL output

Commands such as `refresh`, `status`, `push`, `pull`, and `sync` write one JSON object per stdout line. Parse each line independently. Warnings and errors can appear before the single final `result` event. On these commands, the final result reports `ok: true` when the command exits 0. On failure, read the error events or the details in the result's `summary`.

Capture stderr separately to keep diagnostics available while parsing stdout. Save the command's exit status before running the parser.

```sh
syncskill --json status >events.jsonl 2>diagnostics.log
rc=$?
jq -c 'select(.type == "result")' events.jsonl
printf 'syncskill exit code %s\n' "$rc"
```

With `status --json --no-refresh`, the result data and every status row include `unrefreshed: true`. When `refresh` runs in JSON mode, `summary.data.servers` contains the refreshed rows. It can also emit `info` events with `data.suggested_agents`. For remote previews, see [cached and live remote state](usage-guide.md#cached-and-live-remote-state).

Use `SYNCSKILL_STRICT=1` to have commands that support strict mode return exit code `6` when part of the operation is skipped. For unattended remote cleanup, see the [`-y` and `--yes-destructive` requirements](usage-guide.md#remote-sync-workflow).

## Exit Codes

CLI commands use the following exit codes:

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Unclassified error (for example `E_UNEXPECTED`, `E_RESTORE_FAILED`) |
| `2` | Usage error: bad arguments, or a named skill, source, profile, agent or remote that does not exist |
| `3` | Config error: corrupt config or manifest history, a path outside the sync dir, no servers configured, or `doctor` found an error |
| `4` | Needs input that `--no-interactive` cannot give |
| `5` | Network or SSH error, timeout |
| `6` | Dirty source or safety protection skipped the operation |
| `7` | Unresolved conflict, or the target is already occupied |
| `8` | Remote inconsistent: the remote Node.js is missing or too old, the receiver is outdated, or the remote root cannot be created |

The error code behind each exit code is listed in [design-guide.md](design-guide.md#exit-codes).
