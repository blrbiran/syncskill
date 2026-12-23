# Automation Guide

Use Syncskill in scripts and agent workflows with `--no-interactive` and `--json`. See the [configuration guide](config-guide.md#environment-variables) for environment variable equivalents.

## Plan and apply

Use `--plan` with `install` to review what would change. Save the plan for `--apply` when execution follows approval or
happens in a separate run. Run both commands against the same runtime root.

From a [built source checkout](../README.md#install-from-source), make a fresh store for the bundled skill. The plan is
one JSON document; with `--json` it is the `summary.data` of the result event instead, and `--apply` accepts either
file. Run the next block only if planning succeeds and you approve the plan.

```bash
ss() { env -u SYNCSKILL_CONFIG node dist/index.js --no-interactive --sync-dir "${work:?Create a temporary root first}/store" "$@"; }
work=$(mktemp -d "${TMPDIR:-/tmp}/syncskill-plan.XXXXXXXX") &&
  ss init --skip-scan --skip-self &&
  ss --plan install self > "$work/install.json" &&
  cat "$work/install.json"
```

In the same shell, apply the reviewed plan, then copy the installed skill to a fresh target and verify the output:

```bash
ss --apply "$work/install.json" install self &&
  ss inject --skills syncskill --target "$work/snapshot" &&
  cmp skills/syncskill/SKILL.md "$work/snapshot/syncskill/SKILL.md" &&
  node -e '
    const assert = require("node:assert/strict");
    const { skills } = require(process.argv[1]);
    assert.equal(skills.length, 1);
    const [skill] = skills;
    assert.equal(skill.name, "syncskill");
    assert.match(skill.content_md5, /^[a-f0-9]{32}$/);
    assert.equal(skill.source, null);
    assert.equal(skill.resolved_commit, null);
  ' "$work/snapshot/syncskill-lock.json"
```

Exit `0` confirms the copied `SKILL.md` matches and the lock records the bundled skill with a content digest and no Git
source. No SSH or external skill source is needed. See [profiles and injection](usage-guide.md#profiles-and-injection)
for named skill sets and snapshot rules.

Use the same flags with `install <url-or-path>` for external sources. If the plan contains an unresolved skill selection, provide the choices using `--resolutions <path>`. Both `--apply` and `--resolutions` accept `-` to read from stdin.

## Reading JSONL output

With `--json`, every command writes one JSON object per stdout line and nothing else, on success, refusal and usage errors. Parse each line independently. Other events can appear before the single final `result` event, which reports `ok: true` when the command exits 0. On failure, read the error events or the details in the result's `summary`.

`syncskill --json <command> --help` prints one JSON document describing that command, at any depth and with the two flags in either order. It is not an event, and no `result` follows it. `--version` prints the bare version in both modes.

A command that needs a person, such as `config`, `link edit`, `source remove` without `--force`, or `doctor --fix` without `-y` when something can be fixed, exits 4 with `E_NEEDS_INPUT` under `--json` instead of prompting, even in a terminal.

stderr is not part of the contract. Capture it separately to keep diagnostics available while parsing stdout. Save the command's exit status before running the parser.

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
| `4` | Needs input that `--no-interactive` or `--json` cannot give |
| `5` | Network or SSH error, timeout |
| `6` | Dirty source or safety protection skipped the operation |
| `7` | Unresolved conflict, or the target is already occupied |
| `8` | Remote inconsistent: the remote Node.js is missing or too old, the receiver is outdated, or the remote root cannot be created |

The error code behind each exit code is listed in [design-guide.md](design-guide.md#exit-codes).
