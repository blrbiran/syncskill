# Plan: Local and Remote Truth

Spec: `docs/superpowers/specs/2026-12-02-local-and-remote-truth-design.md` (incl. Revision 1; authoritative).
Author: Claude agent (Opus 5.5), worktree `.claude/worktrees/truth-impl`, branch `feat/local-remote-truth`, based on `c0a435b`, 2026-12-02.
No push, no merge, no real ssh, no `~/.syncskill`. The §8 real-server migration is for a person.

## Harness

`tests/helpers/local-remote.ts`: fake `ssh`/`rsync` scripts on `PATH` that drop the host and run the remote command
(or the copy) locally, so the real receiver serves a temp `remote/.syncskill`. Every call is logged to a file
(`readCalls`, `remoteWrites`). `runCli` spawns `dist/index.js --sync-dir <tmp>`; `localRuntime` wraps the same scripts
as a `TransportRuntime` for engine-level tests that need a hook (C12). Criteria live in
`tests/integration/local-remote-truth.test.ts` (LRT) and `tests/unit/local-presence.test.ts` (LP).

## C0 (done before any fix)

`npx vitest run tests/integration/local-remote-truth.test.ts -t "legacy remote manifest stops push"` on unmodified
`c0a435b` sources (only the harness and test file added): **red**, rc=1. Fixture: v2 remote manifest with `keep`,
`gone-a`, `gone-b` on the remote disk; `gone-a`/`gone-b` recorded locally but absent; include names all three;
`--json --yes-destructive push alpha -y`. Received: exit 6, no error code, remote writes
`ssh … rm -rf …/skills/gone-a …/skills/gone-b`, `write-manifest`, `apply`; remote `skills/` afterwards `[]` — the
inferred deletion is real, and worse than inferred: the following `apply` also removed `keep` (its `remote_hash` read as
null, so the receiver's manifest no longer listed it). Log: scratchpad `c0-red.log`.

## Steps (spec §11 order), one or more commits each

1. **Refresh safety + legacy guards** — receiver `scan-skills` hashes `${root}/skills/*` real dirs, returns
   `manifest_version` + `unreadable`; remote version guard in push/pull (`E_REMOTE_MANIFEST_LEGACY`, 8); local version
   guard in `loadServerManifest` (`E_LOCAL_MANIFEST_LEGACY`, 3); empty-scan guard in `refresh --remote`
   (`E_REMOTE_SCAN_EMPTY`, 8) + `--accept-empty` (refresh only); rebuild from local baseline + `reconcileManifest`;
   legacy copies (`manifest.legacy-v<N>.json` remote, `manifests/<s>.legacy-v<N>.json` local, never overwritten);
   exit-code table; CHANGELOG "upgrade together". Criteria: C0→C4, C1, C2, C3, C3b, C4b, C5, C5b, C5c, C5d.
2. **#621** — `resolveLocalSkills` (managed + `resolveLinkedSkillSourcePath`, `sourcesComplete`, `ignored`), presence,
   `missing-local`, baseline re-record (non-read-only only), deletion rules (server-wide `[]` when a source is
   unreadable), pull gate `pull-source-backed`, doctor `INCLUDE_NOT_VISIBLE`, `unrefreshed`. Criteria: C9, C10, C10b,
   C13, C14, C15, C20, C21, C22, C24.
3. **#623** — `planPush` shared by dry run and real run, `stat` before each push (`local-skill-vanished`), per-skill
   `failed[]`, exit 5 when non-empty. Criteria: C11, C12, C12b.
4. **#620** — `fetchRemoteState` via `scan-skills` (remote hash from disk, empty-scan and version guards on every
   non-read-only command), `remote_presence: unverifiable`, `unreadable` filter before orphans, dry-run
   `remote_state: {source:"cache"}`. Criteria: C6, C7, C8, C19.

Each step: spec §11.3/§11.4/§11.6 updated, CHANGELOG, `npm run build` (C17), `npm test` (C18) to a log read back whole.
Each criterion: test first and seen red, then code; its named mutation applied in a `git clone --local` copy under the
scratchpad (`truth-mut-<n>`) and seen red. Results table in the final report.
