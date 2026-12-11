# Atomic Receiver Files Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make interrupted/concurrent SyncSkill publication leave only complete receiver and configuration files available to readers.

**Architecture:** Keep existing prepare/bootstrap/finish order. A checked stdin upload and the local receiver's `finish-push` both stage in private siblings then rename; neither defines a transaction across files.

**Tech Stack:** TypeScript, ES modules, Node >=18 on the receiver, fake SSH/real subprocess fixtures, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-12-receiver-atomic-files-design.md` including Independent review disposition.

## Global Constraints

No extra SSH calls, wire keys, locks, new dependencies, or changes to link deletion. No real SSH, installs, credentials or user roots in tests. Preserve `null` config, cached install reuse, ordinary mode of existing managed regular file, new file mode 0600. Refuse nonregular targets; no cleanup of other producers' temp names.

## Review Focus

Premature EOF and overrun; remote paths with spaces/quotes/home; compound config with UTF-8 split across chunks; actual reader during publication; retry in same runtime after refusal.

### Task 1: Replace controller-side live truncation

**Files:** `src/core/transport.ts`; `tests/integration/transport.test.ts`, `transport-real-exec.test.ts`, `transport-server-config.test.ts`, `push-round-trips.test.ts` and existing fake-SSH callers that recognize this operation.

**Interface:** Keep `deployReceiver`, `applyRemoteLinks` and `TransportRuntime.exec` APIs. Add private `publishRemoteFile(server: ConfiguredServer, runtime: TransportRuntime, path: string, content: string): Promise<void>` used for both live paths. The shell command calls configured Node with quoted `-e` source, `--`, target and decimal length; it owns one exclusive sibling. Keep probe nonregular-safe.

- [ ] First add real-child fake-SSH test(s) of `deployReceiver`: pause after it consumed partial input; assert old script bytes and scan reported preset skill; release then assert full script equal local bytes. A short input must reject, retain old bytes and allow retry using same runtime. Run to see expected failure on old code. Exercise two uploaders with independent names or a deterministic sibling check.
- [ ] Implement bounded streaming temp write, exact byte check, successful close, rename, own-only cleanup; call it for receiver and transport-side config. Probe only regular non-symlink live receiver. Assert a non-regular target refuses. Existing default Node and configured Node path both work on the same fake SSH.
- [ ] Preserve exact count and read-only criteria after updating fixtures to recognize true publication rather than a shell snippet; keep actual invocation shape under test. Run targeted files with logs.

### Task 2: Atomic config within receiver-side finish

**Files:** `src/receiver/sync_receiver.mjs`; existing receiver recovery/round-trips test area.

**Interface:** `finish-push` input/output unchanged. Manifest, config, links still in order. Use streaming UTF-8 decoding for JSON stdin. Add private config publishing helper (or smallest equivalent inline function).

- [ ] Pin the actual boundary using a subprocess writing temp config then failing rename, no successful reply and no link change, old config and new manifest bytes observable. Then retry successfully and read new config/link state. Do not mutate test globals; inject only via the local process/fixture. Prove UTF-8 across a split stdin write. Run before fix, observe intended RED.
- [ ] Publish config by exclusive same-directory write/close/rename and cleanup only owned temp. Keep failed config from running links; avoid unrelated manifest rewrites.
- [ ] Run targeted tests, `npm run build` and `npm test` in private checkout with existing fake transports; no real SSH. Record exact exit codes/skips. Put named mutants in a separate clone with a byte-equality cleanup receipt, and request independent review before fast-forward. Do not rebuild the linked installed CLI without separate operational approval.
