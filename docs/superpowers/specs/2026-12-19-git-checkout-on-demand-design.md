# Git checkout on demand (#629, round 55)

Date: 2026-12-19. Base: `main` at 4dd1f5f. Status: approved design (human ruling relayed by the Orca session), implemented on `fix/629-lazy-checkout`.

## Problem

On the tester's machine the configured git source `skill-yuque-cli-guide` has no checkout at
`<syncDir>/.sources/<name>/checkout`. Only `~/.syncskill/sources/skill-yuque-cli-guide` exists (with a `SKILL.md`).
syncskill never wrote that directory: since git sources were added (2026-05-01) the clone has always lived in
`.sources/<name>/checkout`, so it is a predecessor tool's copy or a manual one.

Observed: `scanSourceSkillEntries` calls `realpath(getGitCheckoutDir(...))`, which throws, so the scan stays
`unreadable` with no reason attached. `status` shows the skill as `local-unverifiable`, `doctor` says only "Source ...
could not be read", and `push`/`pull` of the skill stop with a conflict (rc=6). Nothing tells the person that the cache
is simply absent or how to get it back. 4dd1f5f fixed a different shape (a legacy absolute `path` value).

## Design

A git source's checkout is a cache derived from its `url` (and the recorded revision). A missing cache is rebuilt on
demand. There is no legacy-layout migration and the old `sources/<name>` directory is never read or changed.

1. **Network commands rebuild it.** `push`, `pull` and `sync` (engine entry points `pushToServers`, `pullFromServers`,
   `syncServers`) first materialize every configured git source whose checkout directory is absent, once per command,
   before any local scan. `sync` does it once, not once per phase. A `--dry-run` writes nothing locally (tester #474),
   so it does not clone; it warns that the checkout is missing and that the real run fetches it.
2. **Which revision.** When the source state records `resolved_commit`, the rebuilt checkout is that commit; otherwise
   (no state, or a null commit) it is the branch head, which is what the first `update` would produce. Reason: the
   source state says "this source is at commit X with these materialized skills and owners". A cache rebuilt at the
   branch head would make that record false and silently advance the person's skills inside a push (the push would
   then upload upstream changes the person never pulled in with `update`). Moving to a newer revision stays the job of
   `syncskill update`, the only command that rewrites the state. If the recorded commit cannot be fetched (rewritten
   history), the partial checkout is removed and the failure is reported with `syncskill update <name>` as the step.
3. **Reuse.** The rebuild is `prepareGitMaterializedRoot` with an optional revision: clone the branch, fetch
   `revision ?? branch`, reset to it. No second clone implementation. Git runs with `GIT_TERMINAL_PROMPT=0` on this
   implicit path so a credential prompt cannot hang an unattended push.
4. **Failures are reported, never swallowed.** A failed clone leaves no checkout, the scan stays unreadable (so nothing
   is deleted on its account, R4), and the command emits a `SOURCE_GIT_CHECKOUT_FAILED` warning event naming the source,
   git's first error line, and the one step: fix access, then `syncskill update <name>` (the next push/pull/sync also
   retries). The warning is an output event emitted at the time of the failure, so it survives a later `E_CONFLICT`.
5. **The scan stays a pure read.** `scanSourceSkillEntries` never touches the network. When the checkout path does not
   exist it returns `issue: { kind: 'checkout-missing', expectedCheckout }` with `unreadable: true`.
6. **doctor names it.** For that issue doctor reports `SOURCE_GIT_CHECKOUT_MISSING` with the one step
   `syncskill update <name>` (or the next push/pull/sync fetches it). If `<syncDir>/sources/<name>` exists, the message
   adds that syncskill does not read it and the person may delete it. doctor stays read-only.
7. `status` stays local and read-only (it uses the cache, and `--remote` reads only the server's disk); it does not clone.
8. `isLegacyGitCheckoutPath` and the 4dd1f5f normalization are unchanged and still live (they handle a config value,
   not a missing directory).

## Invariants

- I1. After a successful non-dry-run push/pull/sync, every configured git source with a relative path has a checkout.
- I2. A rebuilt checkout's HEAD equals the source state's `resolved_commit` when one is recorded.
- I3. `scanSourceSkillEntries`, `doctor`, `status` and any `--dry-run` create nothing under `.sources/`.
- I4. A failed rebuild leaves no checkout directory and produces exactly one warning per source per command.
- I5. `sources/<name>` (old directory) is never read, written or removed.

## Failing observations (before the change)

- F1. Missing checkout + `push`: the skill is `local-unverifiable`, the push ends in a conflict/unverifiable result.
- F2. `doctor --json` reports `SOURCE_UNREADABLE` with "Fix or remove", not the update step.
- F3. A clone failure path does not exist; the person sees only the unverifiable skill.

## Tests (tests/integration/git-checkout-on-demand.test.ts)

Fixture: a temporary bare repo whose `main` has two commits A (`# v1`) then B (`# v2`); source state records
`resolved_commit = A`; the remote server holds `s` at `# v1`; isolated HOME/syncDir via `createLocalRemote`.

- T1 (`push`/`pull`/`sync`, one case each): the checkout is created at commit A, the command exits 0, the remote keeps
  `# v1`, and `status --json` then reports `s` `in-sync` / `present`.
  Mutations: drop the rebuild call from the engine entry → red (no checkout, unverifiable). Fetch the branch instead of
  the recorded revision → red (HEAD is B and `s` is pushed as modified).
- T2 scan is a pure read: `scanSourceSkillEntries` on a missing checkout returns `checkout-missing` + unreadable, and
  `.sources/<name>` does not exist afterwards. Mutation: report a bare unreadable (drop the issue) → red.
- T3 doctor: `SOURCE_GIT_CHECKOUT_MISSING` whose suggestion contains `syncskill update gitrepo`, the leftover old
  directory is named, and no checkout is created; `push --dry-run` also creates none and warns.
  Mutation: doctor falls through to `SOURCE_UNREADABLE` → red. Mutation: dry run materializes → red.
- T4 clone failure: an unreachable url → the push output has a `SOURCE_GIT_CHECKOUT_FAILED` warning naming `gitrepo`
  and `syncskill update gitrepo`, and no checkout directory exists. Mutation: swallow the error without a warning → red.

## Cost

One `lstat` per configured git source per push/pull/sync when the cache exists (the common case). A clone only when the
cache is missing, once per command. No change to scan cost.

## Review (2026-12-19, independent review of f7ee08e; changes in the follow-up commit)

- **Atomic build, safe under concurrency (should-fix 1+2).** The rebuild no longer clones into `checkout` and removes it
  on failure. `cloneGitCheckout` builds in `mkdtemp(.sources/<name>/checkout.build-*)` (clone, then fetch and reset to the
  recorded commit) and renames the result to `checkout`. On failure it removes only its own build directory. If the
  rename finds `checkout` already present, a concurrent command built it and that checkout is kept (both commands
  succeed). An interrupt can now leave only a `checkout.build-*` directory, never a checkout at the wrong commit, so
  I2 holds. `replaceCheckoutDirectory` (archive/http) was not reused: it moves an existing checkout aside, which the
  missing-checkout case never needs, and its rename-back on failure assumes a single writer. `update` does benefit:
  its fresh-clone branch (checkout absent or mismatched remote) now goes through the same staged build, so an
  interrupted first `update` no longer leaves a half clone. Its in-place fetch/reset of an existing checkout is
  unchanged (the dirty-detection and stash flow depend on it).
- **Decisions on residue.** A `checkout.build-*` directory is never adopted and is not deleted by a later rebuild,
  because it may belong to a live concurrent build; it costs disk only and only after an interrupt. An existing
  checkout is the cache `update` owns and is not re-checked out or reported when its HEAD differs from
  `resolved_commit` (that state can no longer come from a rebuild; it comes from manual git or an interrupted `update`,
  which `update` itself repairs).
- **Fetch by sha (should-fix 3).** If `fetch --depth=1 origin <sha>` is refused (protocol v0, servers that do not allow
  unadvertised objects), the build fetches the branch with `--unshallow`, checks `cat-file -e <sha>^{commit}` and resets.
  Only when the commit is still absent does it report `SOURCE_GIT_COMMIT_MISSING` ("the recorded commit ... is no longer
  on the remote", hint: run `syncskill update <name>` to move it to the branch head). Access and network failures keep
  `SOURCE_GIT_CHECKOUT_FAILED` with the "restore access" wording.
- **Tests (should-fix 4).** The fixture now uses a `file://` url (real `--depth` and wire protocol). Added: a push under
  forced protocol v0 (`GIT_CONFIG_*` env) that exercises the fallback; `update` after a rebuild moves HEAD to the branch
  head and rewrites `resolved_commit`; a rejected config refuses before cloning; an interrupted build directory is
  ignored and an existing checkout at another commit is kept; two concurrent in-process rebuilds both succeed and leave
  exactly `checkout` and `state.json`; a failed rebuild leaves no build residue.
- **Nits taken.** `ssh -o BatchMode=yes` when neither `GIT_SSH_COMMAND` nor `GIT_SSH` is set, and a 300 s timeout per git
  call, for the rebuild only. `--` before the url and directory in `clone`, before the url in `ls-remote`, and before
  branch refspecs in `fetch` (not before a sha). The update command in doctor's suggestion and in the warnings comes
  from one helper, `updateSourceCommand`, quoted by #626's `shellWord`. The preflight summary (`W_CONFIG_ISSUES`) of
  push/pull/sync leaves out `SOURCE_GIT_CHECKOUT_MISSING`, so each missing checkout is reported once. The rebuild
  runs after the shared skip list and only when the config may run (a silent `diagnoseConfig`, paid only when some
  checkout is missing); a refused config clones nothing.
