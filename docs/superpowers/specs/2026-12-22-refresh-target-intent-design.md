# Refresh target intent

2026-12-22 · feedback tranche · base `74e1ca4` · #771.

## User-visible rule

A refresh must resolve and validate its target set before local scans, manifest writes, receiver-backup writes or SSH. A misspelled server name must fail clearly and leave no new manifest/history. Refresh without an explicit server targets configured servers; status and diff may still show a stored historical manifest without treating it as a configured remote.

## Approaches

1. Add `getConfiguredServer` immediately before the current remote call. The local manifest has already been written, so the ghost-write remains.
2. Reject every unconfigured name including an existing historic manifest on a local-only refresh. This prevents ghosts but removes a useful local diagnostic operation.
3. **Recommended:** derive an immutable refresh plan from the requested mode and one config snapshot, validate every selected target, then execute it once. Only configured targets can be explicitly refreshed, whether local, remote or both. Unconfigured historical manifests remain available to read-only status/diff but cannot become write targets.

## Plan semantics

- `refresh <configured> --local`: refresh local hashes; no remote contact.
- `refresh <configured> --remote`: contact the configured endpoint; no local rewrite beyond the existing remote flow.
- `refresh <configured>` or `--all`: local and remote, as today.
- `refresh <tracked-but-unconfigured> --local`: update local-side observations for that existing manifest only; never create a new name.
- `refresh <unconfigured> [default|--remote]`: exit with `E_REMOTE_NOT_FOUND` before filesystem or network effects, even if a local part could otherwise run.
- `refresh` without a name and `--all`: select configured servers only. Historical unconfigured manifests stay visible to status/diff as cached records but are not implicit remote targets.
- `diff <unknown>`: no manifest creation; return a named unknown-server error. `diff <tracked-but-unconfigured>` remains a read-only cached comparison and labels that its remote side is historical/cached.

The shared CLI `preAction` must skip automatic refresh for the explicit refresh command; otherwise it can write before the action's validation. The refresh action owns one plan, one local scan, and its selected remote calls. Other command auto-refresh behavior stays unchanged.

## Boundaries

Do not remove old manifests, repair baselines, mutate receiver backups, contact an unknown endpoint or change push/pull/sync target selection. Do not reinterpret a missing stored manifest as an empty remote. Use configured servers for write-capable remote target validation and existing structured output/error conventions. If a selected multi-server batch has a config/load failure, fail the plan before any per-server write.

## Acceptance evidence

Use redirected HOME and receiver roots with a fake transport. Assert unknown `refresh 99 --local`, default and `--remote` variants all fail before local hash scan persistence, manifest/history creation, receiver backup or SSH. A tracked historic name can do local-only refresh but cannot remote refresh; the manifest keeps its server identity and cached remote evidence. No-name refresh contacts only configured servers. Configured servers keep current `local`, `remote`, `all`, `--accept-empty` and JSON behavior. `diff` distinguishes never-known from historical-unconfigured. A mutation that restores auto-refresh before explicit target validation must cause the no-write test to fail.

## 独立复审后的范围（2026-12-23）

明确目标的 `refresh` 已跳过公共 `preAction`，保留这道边界。成功的具名远端 refresh 继续按原约定更新 receiver backup；目标校验失败不得产生这种写入。按配置选取的显式 refresh 与 `status`/`diff` 的只读观察分开。历史未配置目标仍可通过 `diff` 查看，其本地侧可在内存重算，但显式 `refresh <name>` 的三种模式一律只认当前配置，避免为历史数据授予新的写入权。批量 refresh 只选已配置目标。历史 `<name>.legacy-v<N>.json` 是保留副本，不能凭文件名成为历史目标；识别历史目标至少要求规范文件名对应的 manifest 自身 server 身份，归档及备份一律不自动写入或清理。测试同时验证旧副本字节不变、受支持的成功 backup 更新、以及非法目标在已配置兄弟目标存在时也不会触发预写。