# Diagnose an absolute Git source path

Issues #626 and #629. An older configuration can put the absolute path of a Git checkout in `sources.<name>.path`.
SyncSkill expects a subdirectory relative to its own cached checkout, so the source becomes unreadable and its skills
cannot sync. A generic unreadable-source warning gives the user no way to distinguish this from a missing checkout.

Record a specific cause for the rejected absolute path in the same source scanner that already refuses it. Evaluate
this path syntax even when the cache directory is missing. In `doctor`, render one named warning for this source with
`sources.<name>.path`, the configured path, and the expected checkout root. Explain that `.` selects the whole checkout
and that a subdirectory is relative to the checkout. Keep the unreadable-source identity for repair and deletion
guards. Do not rewrite the configuration or infer that an arbitrary absolute path is disposable. Preserve generic
unreadable-source diagnostics for unrelated failures and allow the existing legacy absolute `local` source format.

Tests use a temporary checkout and a local skill fixture. With the same Git source configured as an absolute path,
assert the warning, skipped/unverifiable sync behavior, and preservation by repair. Correct the path in the fixture and
assert the skill is now visible to the shared scanner and to a local dry-run. Existing remote Node/receiver checking
and remote installation behavior are outside this change.

## Independent review disposition

Compute the cause from the normalized Git path before filesystem resolution, then retain the original checkout
identity probe. An unreadable checkout can still have a real path that pull must use to reject unsafe destinations.
Keep the expected checkout root distinct from that observed identity. Preserve the same scan's unreadable source names
in repair guards. The specific diagnostic replaces that source's general warning and has its own non-auto-fix code.
Render configured strings on one line with escaped control characters. Prove that a protected checkout alias remains
protected, and that a missing ordinary checkout still gives the generic warning.
