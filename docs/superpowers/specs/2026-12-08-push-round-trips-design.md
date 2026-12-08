# Push round trips: nine ssh calls to five on a current server

Orca #644 route C, SyncSkill row. Written 2026-12-08 by Orca session `67427850` after the first real-SSH measurement of
the batched push (`2026-12-08-batched-skill-transfer-design.md`). Governing map:
`Orca/docs/superpowers/specs/2026-12-07-four-repository-refactor-master-design.md` §5, §9.3 F.

## 1. What is measured (real sshd, not the fake remote)

OrbStack Linux VM (`orca-linux-smoke-20261012`, aarch64, Node 24.21, rsync 3.2.8) reached through its real sshd
(loopback proxy, so this is the low-latency floor, not a WAN figure). Isolated sync dir and HOME on the controller, a
fresh remote root per push. Bench: `Orca/docs/research/2026-12-08-syncskill-real-ssh-push.mjs`; p50 of 3.

| build | multiplex | N=1 | N=10 | N=30 | ssh | rsync |
|---|---|---:|---:|---:|---:|---:|
| `9e3b3f1` (before batching) | on | 561 ms | 1,439 ms | 3,300 ms | 13 / 31 / 71 | 1 / 10 / 30 |
| `9e3b3f1` | off | 1,014 ms | 2,433 ms | 5,778 ms | 13 / 31 / 71 | 1 / 10 / 30 |
| `fdfe1b0` (batched) | on | 659 ms | 583 ms | 599 ms | 11 | 1 |
| `fdfe1b0` | off | 953 ms | 941 ms | 953 ms | 11 | 1 |

Batching made the push flat in N (30 skills: 5.5× with multiplexing, 6.1× without). What is left is a fixed cost of
round trips. The eleven calls of a push to a *fresh* remote (receiver uploaded) are, in order:

1. `sh -lc 'mkdir -p <root> <root>/skills'` (deployReceiver)
2. `md5sum <root>/sync_receiver.mjs` (receiverNeedsUpdate)
3. `env SYNCSKILL_NODE_BIN=… sh -s -- <root>` (bootstrap — only when the receiver differs)
4. `sh -lc 'cat > <root>/sync_receiver.mjs'` (upload — only when the receiver differs)
5. `node sync_receiver.mjs scan-skills`
6. `ls <root>/skills` (listRemoteSkills, the cleanup view)
7. rsync's own ssh (one batch)
8. `node sync_receiver.mjs promote-skills <batch>`
9. `node sync_receiver.mjs write-manifest` (pushManifest)
10. `sh -lc 'cat > <root>/receiver_config.json'` (writeReceiverConfig)
11. `node sync_receiver.mjs apply-links-only`

On a server whose receiver is current (every push after the first), 3 and 4 do not run: **nine** calls, four of them
remote Node starts. With multiplexing each costs roughly a remote process start; without it, a handshake too.

## 2. Design — three merges

**M1. Prepare in one call (1+2 → 1).** One ssh call running `sh -c` (not `-lc`: today's `md5sum` runs as a plain ssh
command with no login profile, and a login shell changes PATH — macOS `path_helper` adds `/sbin` and reorders a stub
directory — and lets a chatty profile print into stdout; review finding 4):
`mkdir -p <root> <skills> && { printf 'SYNCSKILL_MD5 '; md5sum <receiver> 2>/dev/null || true; }`.
Errors map as today's mkdir call does: ssh's 255 / a transport errno → `E_REMOTE_TRANSPORT`, any other non-zero →
`E_REMOTE_ROOT` naming the root (the message now quotes the merged command line). The hash is read by one shared parser,
also used by `receiverNeedsUpdate`: the 32-hex word after the `SYNCSKILL_MD5 ` sentinel (or, for the plain call, the first
32-hex word of a line naming `sync_receiver.mjs`); no such word ⇒ needs update. The per-command memo (`verifiedReceivers`)
is still checked first, so a memo hit issues no call. `receiverNeedsUpdate` (previews, `remote check`) keeps its own call.

**M2. The cleanup view comes from this command's scan (6 → 0).** Every non-dry push scans in this command
(`fetchRemoteState`, `sync_engine.ts` ~1085 — `--no-refresh` included; review finding 1), and a dry run never reaches
the listing. The receiver's `scan-skills` walks the same non-dot names `ls` lists (directories into `remote_hashes`,
anything else — a symlink, a file — into `unreadable`; absent directory `[]` in both), and nothing is written on the
remote between the scan and the listing. So both listings in push — the `--no-refresh` safety net and the cleanup view —
are `sort(keys(remote_hashes) ∪ unreadable)` of that scan, and `listRemoteSkills` leaves push. Differences, both
harmless: a name containing a newline is one name (ls split it); under a concurrent controller the view is a little older
(a later-added entry cannot become an orphan; a later-removed one costs a no-op `rm -rf`).

**M3. Finish in one receiver call (9+10+11 → 1).** New receiver command `finish-push`; stdin one JSON object
`{ "manifest": "<serializeManifest(m) text>", "receiver_config": "<the text today's cat writes>",
"preserve_remote_skills": <bool> }` — the manifest travels as the serialized string so `local_presence` and the other
transient fields are stripped exactly as today (finding 11). The receiver, in today's order: `writeManifestAtomic` of the
parsed manifest text (as `write-manifest`), writes `receiver_config.json` **in place** with `writeFile` (same inode, mode
and symlink behaviour as `cat >`; finding 12), runs `applyLinks(preserve)`, prints `{"links_applied":true}`. A throw stops
the rest. The controller sends it through `askReceiver` and checks the acknowledgement as `applyRemoteLinks` does; it does
not call `deployReceiver` with a config first (that would cost a hidden `cat`, finding 13).
**No fallback** (finding 9): the receiver was verified earlier in this command; a receiver swapped in after that answers
`Unsupported receiver command` and the push fails `E_RECEIVER_UNSUPPORTED` with the `remote upgrade` hint — what today's
`apply-links-only` does in the same race (`applyRemoteLinks`: "Do not fall back"). An old receiver throws before reading
stdin, so it never runs part of it.
Error codes (finding 10): today a failed `write-manifest` surfaces as the raw exec error; through `askReceiver` every
step's failure is `E_RECEIVER_FAILED` with the receiver's message (transport loss `E_REMOTE_TRANSPORT`). `write-manifest`
and `apply-links-only` stay (refresh and the other `applyRemoteLinks` callers use them): an older controller talking to a
newer receiver sees no change.

## 3. Expected cost

Current server: 9 → 5 round trips — on the fake-remote log, 4 `ssh` lines (prepare, scan-skills, promote-skills,
finish-push, in that order) plus 1 `rsync` line; a fresh server 6 `ssh` (+ bootstrap, + receiver upload) plus 1 `rsync`
(finding 7). Remote Node starts 4 → 3. Claimed in counts; the VM bench above is re-run and reported as measured.

## 4. Criteria (each seen red by its own mutant)

1. Counts on the fake remote, by log prefix and in order, for a current and for a fresh receiver (above).
   Mutants: keep the `ls`; keep the separate `md5sum` call; keep `write-manifest` in push.
2. M1: an unwritable root fails `E_REMOTE_ROOT` naming the root; ssh exit 255 fails `E_REMOTE_TRANSPORT`; through a mock
   runtime, a prepare answered with exit 0 and no hash (and one with `md5sum: not found` on stderr) leads to the receiver
   upload (mutant: "no hash ⇒ current"); a prepare whose stdout carries an extra profile line before the sentinel still
   reads as current (mutant: first-word parse).
3. M2: a push whose remote holds orphan skills `a`, `b` deletes exactly `[a, b]`; a `--no-refresh` push whose skip skill's
   remote entry is a regular file does not force-push it (mutant: drop `∪ unreadable` → it is force-pushed), and issues no
   `ls`.
4. M3: after a push, the remote `manifest.json` bytes (no `local_presence`), `receiver_config.json` bytes and agent links
   equal what today's three calls produce on the same fixture (mutant: plain `JSON.stringify` of the manifest); a finish
   whose `applyLinks` throws fails the push with the receiver's message and issues nothing after it; a receiver that
   refuses `finish-push` fails `E_RECEIVER_UNSUPPORTED` and issues no `write-manifest`/`apply-links-only`.
5. `tests/helpers/local-remote.ts` `remoteWrites` counts ` finish-push` as a write (finding 8); the legacy-manifest
   "nothing written" criterion is shown red by the mutant "an aborted push still calls finish-push".
6. Ordered mock tests that encode the two-call prepare (`tests/integration/transport.test.ts`, `sync-engine.test.ts`'s
   md5sum filter) are rewritten to the merged call keeping their intent (md5sum fails ⇒ upload), not re-recorded
   (finding 14). Every other push / pull / remote criterion stays green.

## 5. Not in this slice

Merging the scan into the prepare call (would make a current server four calls) — it entangles the receiver deploy with
the scan's error mapping and is left for a measurement that shows the fifth call matters. Pull and `remote check` are
unchanged.

## 6. Independent review disposition (2026-12-08, same session)

Reviewer: an independent subagent, read-only, on `fdfe1b0`. Verdict "approve with changes"; all fourteen findings taken:
1 (`--no-refresh` scans too → M2 unconditional), 2 (union observable only through the safety net → criterion 3),
3 (equivalence cases → stated in M2), 4 (login shell → `sh -c` + sentinel parser shared), 5 (no-md5sum test through a
mock runtime), 6 (exit 97 dropped), 7 (counts per log prefix), 8 (`remoteWrites` sees `finish-push`), 9 (no fallback),
10 (error codes stated), 11 (manifest as serialized text), 12 (config written in place), 13 (compatibility sentence;
no config through `deployReceiver`), 14 (mock tests rewritten by intent). The sections above are the revised text; this
draft was not published before the revision.

## 7. Correction during implementation (2026-12-08, same session) — the `--no-refresh` safety net retires

The implementer found one existing criterion that cannot hold under M2: `sync-engine.test.ts` "forces push for skip skills
missing remotely when noRefresh=true". Its fixture answers `ls` empty while `scan-skills` holds the skill. In push,
`--no-refresh` did nothing but feed that safety net (`sync_engine.ts`, the only `noRefresh` read in push), and the plan's
manifest is built from the same scan, so a skip skill is by construction present in the scan. With the listing taken
from the scan the net can fire only if the listing drops `unreadable` — i.e. never, on any remote. Before M2 it could
fire only on a remote change between the scan and the `ls` (a race of milliseconds). The net and its two criteria are
removed (dead code; the second criterion asserted the net's absence when `noRefresh` is false). `--no-refresh` keeps its
meaning for the other commands. Consequence for §4.3: the union with `unreadable` exists to match what `ls` listed and has
no observable effect on deletions (push-plan filters unverifiable names) — review finding 2's first option; the M2
`--no-refresh` criterion now guards that no force-push and no `ls` happen, its mutant being a reinstated net that reads
`remote_hashes` only. Also: `parseReceiverMd5` accepts a bare 32-hex line, because an existing fixture's md5sum shim
prints only the digest (the sentinel path is unchanged).
