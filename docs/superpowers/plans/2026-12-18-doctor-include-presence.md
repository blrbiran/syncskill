# Doctor Include Presence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Explain why an explicit include has no usable local content and show a safe next step.

**Architecture:** Share read-only source scans across doctor inventory, HTTP registry coverage and the existing local resolver. Classify includes through `presenceOf`. Project every diagnostic through one doctor-specific human-text renderer at the output boundary, while keeping existing stored fields, JSON, repairs and sync decisions unchanged.

**Tech Stack:** TypeScript, Node.js, Vitest, Commander.

**Spec:** `docs/superpowers/specs/2026-12-18-doctor-include-presence-design.md`.

## Global Constraints

Preserve existing `DiagnosticItem` values for codes outside this feature; the reworded `INCLUDE_NOT_VISIBLE.message` stores its dynamic values raw. All stored values are raw, including `SOURCE_GIT_PATH_ABSOLUTE.path/message` (spec takeover amendment). All human text uses the renderer, which escapes Cc/Zl/Zp/Cf once; JSON, repair decisions and sync use stored values. Do not change source resolution (#629) or remote cleanup (#632). Never use real config or SSH; use short temporary roots and clear inherited config overrides. Leave main integration to the coordinator.

## Review Focus

- A bad marker for an owned name must not hide its readable sibling or turn another absent name into an unverifiable one.
- Names omitted by the 20-name cap still count and still get the right advice.
- Existing pre-escaped diagnostic fields and absolute Git output must not be double-escaped or change structured values.
- Every text consumer of dynamic diagnostics, including preflight and `doctor --fix`, must use the same renderer; JSON and repair paths must keep original values.
- A relocated invocation must advertise the same config context without running a check, and `doctor --fix --dry-run` must not be mistaken for a read-only diagnostic.

### Task 1: Local diagnosis and discovery

**Files:** `src/source.ts`, `src/core/local-skills.ts`, `src/config/config-doctor.ts`, `tests/unit/config-doctor.test.ts`.

- [ ] Add and run unit cases `diagnoses mixed local-presence reasons without removal advice`, `counts hidden names after the 20-example cap`, `shares source scans with HTTP registry coverage`, `isolates resolver uncertainty from repair source failures`, `uses only active HTTP skills for registry coverage`, and `does not add include work for malformed/empty includes`. For the last case use one readable source and assert one doctor-wide root scan but no include resolver or presence call. Fixtures cover managed/direct/Git `present`, ignored source, owner-scoped invalid marker, corrupt ownership, distinct servers and malformed server/include values. Assert warning code/severity/raw path, source failure list, canProceed, scan roots and per-name call counts.
- [ ] Run `vitest run tests/unit/config-doctor.test.ts`; expected red against old reason grouping, null server access and duplicate source walks.
- [ ] Implement `scanConfiguredSourceSkills(homeDir, sources): Promise<Map<string, SourceSkillScan>>` in `src/source.ts`; let the existing discovery APIs and `resolveLocalSkills(homeDir, create?, config?, scans?)` accept the optional map without changing defaults. Pass one map to doctor inventory, HTTP baseline projection and include resolution. Use `presenceOf` once per distinct include name, one warning/server, count all states, cap sorted non-present examples at 20 and show report-wide incomplete inventory once. Preserve link ownership lookup, source projections and repair behavior.
- [ ] Run `vitest run tests/unit/config-doctor.test.ts`; expected green, one source-root walk each for Git/local/HTTP and one classification per distinct name. Run `npm run build` before Task 2.


### Task 2: Canonical human diagnostic renderer

**Files:** `src/config/config-doctor.ts`, `src/index.ts`, `tests/unit/config-doctor.test.ts`, `tests/integration/doctor-cli.test.ts`.

- [ ] Add and run unit cases for one-line rendering, untouched stored fields and terminal-unsafe shell suggestions. Extend the real absolute Git producer fixture with BMP and supplementary Cf in name/path; verify serialized stored path/message retain their existing escapes and the original Cf characters, while text adds Cf escapes without doubling the older escapes. Exercise representative AGENT_PATH, SKILL, LINK, MANAGED_SKILLS, SOURCE and INCLUDE fields. Run `vitest run tests/unit/config-doctor.test.ts`; expect old unescaped output or broken field provenance to fail.
- [ ] Exercise a hostile managed-store path through both preflight callers (ordinary `push`, target-change `link set`/`link add`), each in text and JSON. Assert escaped text and `E_CONFIG_UNHEALTHY`'s actual JSON `message` with original path/message and no suggestion property. Cover both `doctor --fix` manual-item loops, confirm prompt, Fixed/Skipped output, footer boundaries and untouched SSH sentinel. Assert exact structured values and unchanged config bytes for include-only fix. Run `vitest run tests/integration/doctor-cli.test.ts`; expect old unescaped output or prematurely escaped values to fail.
- [ ] Implement `formatDiagnosticItem(item: DiagnosticItem): { path: string; message: string; suggestion?: string }` in `src/config/config-doctor.ts`. Use field provenance to avoid double escaping legacy pre-escaped fields; retain stored values and use Cf-only rendering for absolute Git diagnostics. Use the result in `formatDiagnosticReport` and every `src/index.ts` doctor/preflight text consumer, passing output mode at both preflight callers. Leave JSON, repair decisions and global `Output` unchanged except for unsafe link suggestions below.
- [ ] RED: Build real owned dangling, unmanaged-target and dangling-unmanaged symlink fixtures. Assert byte-for-byte existing suggestions for safe skill atoms and for an absolute inspected `linkPath`; prove the `rm` argument is the symlink entry, distinct from its readlink target. Assert static `DiagnosticItem.suggestion` with no dynamic command for unsafe skill/path inputs: leading `~`/`~user`, leading `-`, leading `=`, dot segments, whitespace, semicolon, dollar, backtick, quotes, `%`/`@`/comma, controls, Cf, Unicode and trailing slash/fallback path. Verify `doctor --fix` leaves unmanaged symlinks and target contents unchanged; never execute suggestions.
- [ ] GREEN: Construct `link clear <skill>` suggestions only for skill atoms matching `[A-Za-z0-9_][A-Za-z0-9_.-]*`. Construct `rm` only from `link.linkPath` when it is an absolute, non-trailing-slash POSIX path matching `/[A-Za-z0-9_./-]+` and was supplied by `collectLinkStatus` after lstat confirmed a symlink. No fallback `at` and never use `link.target`; for any unsafe/unverified token store static manual-inspection/removal guidance in JSON and text. Preserve the existing command literals byte-for-byte for safe atoms. Do not broaden repair authority or add runtime I/O.
- [ ] Run focused doctor unit/integration suites, `npm run build`, then `npm test`; read full outputs and confirm the expected one integration skip. Request fresh independent review of the full candidate. Commit product/test work, then spec and plan as separate commits; do not merge or push from this worktree.


> Takeover note (2026-12-18): Task 2's whitelist/provenance steps were replaced by the spec's takeover amendment (raw storage, one uniform render escape, `shellWord` quote-or-refuse). Tests were updated to that contract.
