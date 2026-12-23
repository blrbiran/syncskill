# Git Metadata Is Not Skill Content — Implementation Plan

**Spec:** `docs/superpowers/specs/2026-12-23-git-metadata-invisible-design.md`. Base `12f4d84`, branch
`fix/git-metadata-boundary`, Orca session of 2026-12-23. Replaces the display half of
`2026-12-22-managed-contamination-diagnostics.md`: there is no finding to display once `.git` changes nothing.

1. **One definition.** `src/utils/skill-tree.ts` owns what Git metadata is, whether a tree holds it, whether a tree has
   content, and how syncskill drops a tree. `hashSkillDirectory` skips `.git`; the receiver keeps its own copy of the two
   rules because it is deployed as one file.
2. **Remove the finding chain.** `managedFindings`, its warnings and fields, and the deferral of remote links go from
   `local-skills`, `conflict`, `refresh`, `sync_engine`, `config-doctor` and `index`.
3. **Set aside instead of delete.** Every place that replaces or removes an installed tree calls `discardSkillTree`: pull
   (batch, single, JSON), pull deletion, `update`, stale source skills, symlink re-creation, restore; on the server the swap
   and the new `remove-skills` command. The JSON pull builds beside the target first.
4. **Copies leave it out.** `inject` and the linker's copy fallback filter `.git`.
5. **Tests.** New `tests/integration/git-metadata.test.ts` for acceptance 1–5; cases that used a remote `.git` to make a
   skill unreadable use an entry that is not a directory (one keeps an unreadable directory); cases of the removed finding go.
6. **Gate.** `npm run build && npm test`; each new branch is disabled once in a `git clone --local` copy and must go red.
