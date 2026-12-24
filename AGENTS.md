# AGENTS.md

Agent collaboration rules for this repository. This file is the single source of the rules for every agent host; `CLAUDE.md` imports it and adds only Claude Code-specific pointers.

## Data safety (mandatory)

**Never run any of the following without the user's explicit confirmation:**

- `rm -rf ~/` or any deletion targeting the home directory
- `rm -rf /` or any root-level deletion
- `rm` with recursive flags (`-r`, `-rf`) combined with wildcards
- `git clean -fd` in a directory with uncommitted work
- `git reset --hard` when it would discard uncommitted changes
- `git checkout -- .` or `git restore .` when it would discard all changes
- Overwriting a file with a `>` redirect without a backup
- `mv` when it could overwrite an existing file

**Before any destructive operation you must:**

1. Stop and ask the user
2. List the exact files/directories affected
3. Suggest creating a backup first
4. Wait for the user's explicit agreement (YES) before running it

**Safe practices:**

- Prefer `rm -i` (interactive) over `rm -rf`
- Prefer `trash` or moving to the trash over permanent deletion
- Use `git stash` before operations that might lose changes
- Preview with `--dry-run` when available
- Back up before bulk operations: `cp -r dir dir.bak`

## Language and communication
- Write user-facing explanations, summaries and review comments in Chinese.
- Keep technical terms, commands and code identifiers in their original form.
- Keep replies concise; lead with the result and the next step.

## Implementation workflow
- For a non-trivial feature or milestone, write a plan doc before implementing.
- Plan docs live in `docs/superpowers/plans/YYYY-MM-DD-<topic>.md`.
- Implement an existing plan task by task with the subagent-driven method by default.
- Switch away from the subagent-driven method only when the user explicitly chooses another way.
- Keep going unless explicitly blocked; do not stop often to wait for confirmation.

## Git workflow
- Commit each independent task separately once it is complete and has passed review.
- If a feature change involves a plan doc, commit the plan doc separately after the feature commit.
- When a milestone is complete, fast-forward the feature branch into `main` directly.
- Clean up the corresponding worktree after merging into `main`.
- Do not run destructive git operations unless the user explicitly asks.

## Code change principles
- Make only the minimal change the current task needs; avoid unrelated refactors.
- Prefer editing existing files; add files or abstractions only when necessary.
- Write no comments by default; add a short one-line comment only when the reason is not obvious.
- Keep implementations safe; do not introduce command injection, path traversal, XSS, SQL injection and the like.

## Verification
- Tests are organized in three layers: `tests/unit`, `tests/integration`, `tests/end2end`.
- Before adding a test, decide which layer it belongs to.
- `unit test` must pass by default.
- Buildable changes must pass `npm run build`.
- `integration test` is not a default per-task gate, but must pass before each milestone merges into `main`.
- `end2end test` is not a default gate.
- Run `end2end test` only when the user explicitly asks, or the current plan / acceptance steps explicitly require it.

## Testing the CLI locally

```bash
npm run build && npm link
syncskills <args>
```

A merge into `main` in the main checkout rebuilds `dist/` by itself (`scripts/githooks/post-merge`, enabled by `npm install`).

## Reporting and wrap-up
- When reporting, state what changed, what was verified and what comes next.
- When a milestone is complete, continue with the merge and worktree cleanup by default.
