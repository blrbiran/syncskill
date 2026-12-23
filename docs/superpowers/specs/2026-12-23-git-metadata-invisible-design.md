# Git metadata is invisible to skill content

2026-12-23 · Orca #758, #629 · base `12f4d84` · supersedes the "contaminated managed copy" parts of
`2026-12-21-skill-content-boundary-design.md` and of the diagnostics added by `1fc12a1`.

## Problem

A managed copy (`~/.syncskill/skills/<name>`) made by an older `syncskill update` holds the checkout's `.git`. Today such
a copy is refused as a whole: it hashes to nothing, its row is `local-unverifiable`, push and pull skip it, and — because
the receiver applies one link matrix — every remote link update on *every* server is deferred, including servers that do
not carry the skill. Nothing but a person rebuilding the directory ends the state, and the advice is long because the
tool cannot say what is wrong with the content: nothing is.

The refusal protects two things: that `.git` never reaches a peer, and that a `.git` holding someone's commits is not
destroyed. Neither needs the content to be unreadable.

## Rule

`.git` (any case, any depth, file, directory or link) is not skill content.

1. **Reading ignores it.** Hashing, scanning and exporting a skill, on this machine and in the receiver, skip it. One
   collector on each side; no option selects another view.
2. **Transferring refuses or omits it.** rsync keeps `--exclude`; the JSON payload omits it; a receiver still refuses a
   staged tree or an import path that holds it, and a pull still refuses an exported payload that names it (an old
   receiver). These checks guard the wire, not the stored copy.
3. **A tree that holds it is never deleted, only set aside.** Where syncskill replaces or removes an installed skill tree by
   itself, a tree holding `.git` is renamed whole to `<sync root>/replaced/<name>-<time>-<id>`; any other tree is removed as
   today. One function on each side. A tree that cannot be searched counts as holding it. The new copy is always clean, so
   one replacement ends the state for good.

   Local: pull (batch, JSON, remote deletion), `update` (replace, dropped upstream), restore from the pull backup.
   Receiver: promote, promote-skills, import-skill, and the orphan removal of a push, which becomes the receiver command
   `remove-skills` instead of `rm -rf` over ssh. The single-skill rsync writes in place and does not touch `.git`; a target
   holding `.git` therefore uses the staged batch route even when it is alone.
   A person's own `skill remove` and `source remove` still delete what they name.

`inject` and the linker's copy fallback skip `.git` too, by rule 1.

## Consequences

- A copy with `.git` is an ordinary skill: `present`, hashed by its payload, pushed, pulled, linked. Running `git status`
  in it changes nothing. The same payload on both sides is `in-sync`, and an in-sync row re-records a baseline that was
  stored from the old `.git`-including hash (existing `rerecordInSync`). A baseline stored from the
  old hash matches neither side, so any difference between the sides, even a one-sided edit, is a `conflict` until a
  person resolves it once; this change does not guess. A policy that resolves conflicts toward the remote sets the local
  tree aside (rule 3), so nothing is lost.
- Removed, because nothing produces them: `managed-git-metadata` (status/diff/doctor/warnings), `local_finding`,
  `remote-links-deferred`, `remote_links_deferred`, and their recovery text. They shipped on 2026-12-22 and are not
  documented in README; the CHANGELOG names the removal.
- `hashSkillDirectory(dir, { requireJsonPaths })` keeps one option: a git checkout's payload must be representable in the
  legacy JSON maps.

## A managed directory that cannot be read

Independent of `.git`, today's resolver substitutes a git checkout for a managed directory that exists but has no
readable `SKILL.md`, unless inspecting it for `.git` happened to fail or succeed. That is an accident of the inspection.
One rule replaces it: **an installed directory that has content, or cannot be listed, is the
local copy.** If it cannot be hashed it is `unverifiable`; no source stands in for it. Content is any entry other than a
directory, `.git` and `.DS_Store` aside; a directory without content is `emptyManaged` and keeps its current recovery. A
managed entry that is a symlink keeps today's source resolution.

Doctor keeps `MANAGED_SKILL_UNVERIFIABLE` for a managed directory whose tree cannot be listed.

The receiver's scan reports a skill directory it cannot read in `unreadable`, like any other unverifiable entry, instead
of failing the whole scan. `unreadable` rows are never pushed, pulled or deleted (existing rule).

## Compatibility

- Receiver: push and `refresh --remote` deploy it (md5 check). `status --remote` does not scan with an outdated receiver;
  it answers from the cache, as now, until one of those runs. An old CLI redeploys its own receiver, so the remote
  half of rule 3 holds once every controller is updated.
- The hash of a tree without `.git` is unchanged on both sides, so no other baseline moves.
- Manifests: no field or version change.

## Not done

No sweep of old `.git` directories or of `replaced/`: they cost disk, and one may be a person's repository. A local set-aside
is reported as the warning `git-metadata-kept` with its path; a remote one is not reported (README names the directory).

## Acceptance

1. A managed copy equal to the remote payload plus `.git`: live `status --remote` is `in-sync`, push re-records a stale
   baseline and publishes links and link configuration; `git status` in it changes no hash. With a stale baseline and one
   edited side: `conflict`, and `keep-remote` leaves the old tree in `replaced/`.
2. Push of a locally edited copy with `.git`, by batch, single and JSON import: the remote gets the payload without `.git`;
   the tree it replaced, if it held one, is in the remote `replaced/`. An authorised orphan removal does the same.
3. Pull of a remote edit over a copy with a root `.git` and a nested `.git` file, by batch, single and JSON, including a
   parent directory that is now a file: payload equals the remote; the old tree is whole in `replaced/`. Remote deletion under
   the `delete` choice: set aside. A failed transfer leaves the old tree live.
4. `update` over an http copy holding `.git`: set aside.
5. An installed directory with content and no readable `SKILL.md`, with a usable checkout: unverifiable, nothing transferred.
   One with only `.git` or `.DS_Store`: as empty.
6. The receiver refuses to promote a staged tree with `.git`; one unreadable skill directory does not hide the others and is
   neither deleted nor pulled.
7. Existing rules that used a remote `.git` as their way to make a remote copy unreadable are exercised with a remote
   entry that is not a directory; their assertions do not change.

## Review record

Independent review 2026-12-23 at `12f4d84`: moving `.git` into the new tree (first draft) could lose it on a failed swap and
had no answer for a changed parent; `update`, restore, injected and linked copies and remote orphan removal were missing;
baseline and old-receiver statements were wrong; `.DS_Store`-only directories would have stopped syncing. All taken; rule 3
was replaced by setting the whole tree aside, which needs no merge.
