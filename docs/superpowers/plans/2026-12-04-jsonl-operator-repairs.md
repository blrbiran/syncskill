# JSONL and push confirmation repairs

Session `c151418a`, based on `5aa0c43` in `fix/jsonl-operator-c151418a`.

1. Add integration regressions for remote refresh, conflict and transport exit statuses, terminal failure details, config warning routing, and push cleanup confirmation. Use temporary homes and local transport fixtures. Capture the failing assertions before changing production code.
2. Restore the existing JSONL contract in `syncskill-design.md` §11.2. Finalize the result from the command exit status, keep the command summary and diagnostic events, and ensure refresh emits its final result. Document line-by-line stdout parsing and separate stderr capture. Preserve help, version, and the install plan format.
3. Keep `-y` and `--yes-destructive` independent for unattended push cleanup. In a non-TTY, reject a lone destructive flag before preflight or transport and show the missing flag. Verify the flag combinations and retain the preview and apply checks for approved deletions. Align help and usage guidance.
4. Run the named regressions, `npm test`, and `npm run build` with isolated fixtures. Record log paths and exit statuses, review the diff locally, and commit the JSONL and confirmation repairs separately if practical. Leave integration of the branch to its owner.
