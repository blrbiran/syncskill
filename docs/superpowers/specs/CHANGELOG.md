# Syncskill Spec — Version Changelog

> 从 `syncskill-design.md` 归档的历史增量变更公告。Spec 主体始终反映当前最新规范；本文件保留变更原因和决策上下文。

---

## v2.7.12（2026-12-23 — 分支 `fix/1223-json-output`，基于 `d0ff322`；issue #788/#789/#794）

- **`--json` 下 stdout 只有 JSONL（用户可见）**：过去每个命令各自判断 `--json`，`doctor --fix`、`link set/add/remove/clear`、`unlink`、`init`、`remote rm`、`config set --show-paths`、dashboard 等打印人类文本或什么都不打印。现在人类文本统一经 `Output.text`，JSON 模式下不写 stdout；每个结束的命令恰有一个 `result` 事件（事件 schema 不变）。文本模式输出不变。
- **`--json <命令> --help` 在任意层级、两种 flag 顺序下都是自省 JSON（用户可见）**，单行输出；`SYNCSKILL_JSON=1` 同样生效。
- **`config set` 缺参数为 `E_USAGE`、exit 2（两种模式，用户可见）**；过去是 `E_UNEXPECTED`、exit 1。
- **`doctor --json` 配置加载失败与 `status` 同码**（`E_UNEXPECTED` / `E_CONFIG_CORRUPT`）；`--fix` 的 `summary.fixed` / `skipped` 为处理过的路径，`dry_run` 标明是否预览。
- **`--json` 从不弹提示（用户可见）**：需要人选择的命令以 `E_NEEDS_INPUT`（exit 4）拒绝，附着终端时也一样；过去非 TTY 的 `--json link` 打印帮助并 exit 0，`--json source remove <name>` 会把提示画到 stdout。
- **`--json --plan install` 的计划在 `result.summary.data`**；`--apply` 接受该 JSONL 文件，也接受原来的单文档计划。
- 判据：`tests/integration/json-output-walk.test.ts`（遍历全部已注册命令）、`tests/unit/cli-output.test.ts`（`src/` 中除 `Output` 外没有 console 写入）。

---

## v2.7.11（2026-12-23 — Orca 会话，分支 `fix/git-metadata-boundary`；设计 `2026-12-23-git-metadata-invisible-design.md`）

- **`.git` 不是 skill 内容（Orca #758/#629，用户可见）**：已安装副本或远端副本里的 `.git`（任意大小写、任意层级）在哈希、比较、复制、传输中一律忽略。过去这样的副本会被标成 `local-unverifiable` / `remote-unverifiable`，整台服务器的链接发布也因此暂停；现在内容相同就是 `in-sync`，内容不同就照常 push/pull/冲突。去掉了 `managed-git-metadata`、`remote-links-deferred` 两个警告、`remote_links_deferred` 与 `local_finding` 字段。
- **被替换的旧目录若含 `.git`，整体移到 `<sync root>/replaced/<skill>-<时间>-<id>`（用户可见）**：push（远端侧）、pull、远端/本地删除、`update`、`restore` 都一样，pull 另给 `git-metadata-kept` 警告并带路径。里面可能有未推送的提交，syncskill 不删它，也不自动清理。
- **远端 skill 的删除改由 receiver 执行（`remove-skills`）**，不再直接 `ssh rm -rf`；单个读不了的远端目录只标自己 `remote-unverifiable`，不再让整次扫描失败。pull 的 JSON 回退先写到旁边再换入，中途失败时旧目录不变。
- **已安装但不可用的目录（有内容、没有可读的 `SKILL.md`）不会被同名 checkout 顶替**；只含 `.git` 或 `.DS_Store` 的目录按空目录处理。
- 判据：`tests/integration/git-metadata.test.ts`，以及 `source-update-force`、`backup`、`profile-inject-cli` 中新增的断言。

---

## v2.7.10（2026-12-02 — Orca 会话 `9dc99821`，分支 `fix/remote-onboarding-and-preview`）

- **README 故障排查（#538）**：OpenSSH 10.x 每次连接打印的后量子密钥交换警告可在 `~/.ssh/config` 的对应 `Host` 下用 `WarnWeakCrypto no-pq-kex` 关掉（按本机 `man ssh_config`，OpenSSH_10.3p1 核对）；只是不再提示，连接本身不变。
- **receiver 失败不再是 `E_UNEXPECTED`（#522 残留，用户可见）**：receiver 打印 usage 行并非 0 退出时报 `E_RECEIVER_UNSUPPORTED`（exit 8，提示用 `syncskill push <server>` 升级 receiver）；其余非 0 退出报新码 `E_RECEIVER_FAILED`（exit 8），message 带服务器名、子命令与 receiver 的错误行（从 Node 未捕获异常的输出里取 `Error: …` 那一行）。`refresh --remote` 用的 `scan-agents` 输出不是 JSON 时报 `E_RECEIVER_INVALID_OUTPUT`，不再是 `SyntaxError`。判据：`tests/integration/transport.test.ts`（#522 一组）、`tests/integration/cli-error-exit.test.ts`。
- **新服务器链接不到任何 agent，提示指错方向（#561/#554，用户可见）**：`refresh <server> --remote` 过去在没有 `remote_agents` 的服务器上什么都发现不了（`scan-agents` 只扫已声明的 agent），而 push 的 `no-remote-agents` 警告和 README 让人去跑它。现在该警告先给 `syncskill remote agent add <server> <name> <path>`；`refresh --remote` 在服务器无 agent 时检查远端 `~/.claude/skills`、`~/.codex/skills`、`~/.agents/skills` 与本地 `config.agents` 中 home 下的路径，存在的逐个打印可直接复制的 `remote agent add` 命令（`--json` 为 `info` 事件的 `data.suggested_agents`），**不自动采纳**。判据：`tests/integration/remote-onboarding.test.ts`、`tests/integration/push-result-surfaces.test.ts`（warning 文本改写）。
- **`syncskill remote check <server>`（#626，新命令）**：只读检查 ssh 可达、`node_bin` 能运行且 ≥ 18、远端 receiver 与本 CLI 的 md5 是否一致、远端 manifest 版本；不部署 receiver、不写远端。`--json` 的 `data.checks[]`；退出码按 §11.3：ssh 失败 5，node 或 manifest 不可用 8，receiver 过期只是 warning（exit 0）。**`node_bin` 失效**（如 nvm 升级删了旧版本）时，push/pull/refresh 与 check 报 `E_RECEIVER_NODE_NOT_FOUND`（exit 8）并列出远端实际存在的 node（nvm/volta/fnm/登录 PATH），每个附一条可直接运行的 `syncskill remote add <server> --node-bin '<path>'`；过去 receiver 已是当前版本时同一情形是 receiver 调用 127 退出、落到通用错误。判据：`tests/integration/remote-onboarding.test.ts`（#626 一组）。
- **预览能看见服务器上的直接修改（#620，用户可见）**：人裁预览默认仍零 SSH。文本 `status` 现在也在 stderr 打出每台服务器 `remote state from cache (as of …)`（JSON 早有 `remote_state`）。`status` 与 `push/pull/sync --dry-run` 新增 `--remote`：只读地 `md5sum` receiver 并发一次 `scan-skills`（不部署、不写），结果标 `remote_state.source: "remote"`；读失败或 receiver 缺失/过旧时回落缓存并写明 `remote_state.fallback {code, reason}`，计划照常输出后以该码退出（ssh 5，receiver 8）。`--remote` 不带 `--dry-run`（push/pull/sync）或与 `--no-refresh` 同用（status）是用法错误（exit 2）。判据：`tests/integration/remote-onboarding.test.ts`（#620 一组）。
- **`syncskill remote include list|add|rm <server> [skills...]`（新命令）**：一等地编辑 `servers.<server>.skills.include`；`add` 对本地没有内容的名字给 `include-not-local` 警告（仍加入），不安全的名字与不存在的服务器被拒（exit 2），删到空时留下 `[]` 并说明其含义。**`config set` 拒绝未知路径（用户可见）**：过去 `config set servers.alpha.skill.include …` 这类拼错的路径会静默新建一个没人读的键；现在路径必须是本工具读取的键（或文件里已有的键），否则 `E_USAGE_CONFIG_KEY`（exit 2）且不写任何东西。判据：`tests/integration/remote-onboarding.test.ts`（skills.include 一组）。

---

## v2.7.9（2026-12-02 — Orca 会话 `3fed6364`，分支 `feat/local-remote-truth-2`；设计 `2026-12-02-local-and-remote-truth-design.md` 步骤 2–4）

- **source 里的技能是本地真相（#621，用户可见）**：引擎按 linker 的同一查找（`resolveLinkedSkillSourcePath`）解析本地技能，内容在 `sources.<s>.path` 的技能从那里哈希、推送，不再被当成 `local_hash=null` 而计划删除。已记录但哪里都没有内容的技能显示为 `missing-local`（`status`/`diff`），这是唯一能变成远端删除的本地状态；任一 source 读不了时该服务器本次一个都不删（`local-presence-unverifiable`）；source 忽略的名字保留（`source-ignored-kept`）。`status --json` 每行带 `local_presence`；`--no-refresh` 下信封与每行带 `unrefreshed: true`。
- **pull 不写 source 目录（R8）**：source-backed 技能的写入、删除、keep-remote 解决一律跳过并警告 `pull-source-backed`；计入 skipped，单服务器 pull 因此 exit 6。
- **两边相同时重记 baseline**：push/pull/sync 遇到 local == remote 而 `recorded_hash` 过期时改记为当前值；只读命令和 `refresh --remote` 不重记。
- **dry run 与真跑共用一个计划（#623）**：`planPush` 同时供两边；真跑推送前 stat 每个路径，计划后消失的跳过（`local-skill-vanished`，不影响退出码）；单个技能传输失败记入 `data.failed`（`skill`/`code`/`message`），其余继续，结束时 exit 5（push 与 sync）。过去第一个失败就以错误事件结束整次运行。
- **push/pull/sync 从远端磁盘读远端哈希（#620）**：一次 `scan-skills` 取代 `manifest`；版本保护与空扫描保护（`E_REMOTE_SCAN_EMPTY`）对每个非只读命令生效——**远端一个技能都没有而 manifest 记着远端技能时，push/pull/sync 也停在 exit 8**，确认后用 `refresh <server> --remote --accept-empty`。远端 `skills/` 下不是真目录的条目标 `remote_presence: unverifiable`（持久化，`status` 可见），不拉、不删、不被 push 覆盖（`remote-unverifiable`），receiver 的 `apply` 也不再删它。
- **只读输出标明缓存**：`push/pull/sync --dry-run` 与 `status --json` 带 `data.remote_state: {source: "cache", as_of}`，dry run 另打印一行说明；仍不发 SSH。
- **doctor `INCLUDE_NOT_VISIBLE`**：`servers.<n>.skills.include` 中本地解析不到的名字给一条 warning（永不为 error）。
- **修复**：真实 runtime 的 stdin 路径没有 `error` 监听，子进程未读 stdin 就退出时抛未捕获的 EPIPE；现在按退出码判定。
- 判据：`tests/integration/local-remote-truth.test.ts`、`tests/unit/local-presence.test.ts`、`tests/unit/config-doctor.test.ts`；按设计改写的旧测试见 Correction 3 步骤 2–4。

---

## v2.7.8（2026-12-02 — Orca 会话 `3fed6364`，分支 `feat/local-remote-truth`；设计 `2026-12-02-local-and-remote-truth-design.md`）

- **共用一台服务器的所有机器必须一起升级（用户可见）**：每台机器的 push/pull/refresh 都会用 md5 检查把远端 receiver 换成自己的版本。新旧版本混用时 receiver 来回切换，旧版 `refresh --remote` 会装回旧的 `scan-skills`，且没有空扫描保护。
- **`refresh --remote` 不再把 manifest 刷成空的**（#619）：receiver `scan-skills` 改为哈希 `<remote_repo>/skills/<name>` 的真目录（过去数 agent 目录里的真目录，而 `apply` 放在那里的是 symlink，结果是 `{}`，被当成完整远端写回两边）。`recorded_hash` 改取本地 manifest，行按正常规则分类（过去一律 `pull`）。
- **空扫描被拒绝**：远端 `skills/` 为空而 manifest 记着远端技能时，`refresh --remote` 以 `E_REMOTE_SCAN_EMPTY`（exit 8）停止，什么都不写。确认远端确实被清空时用 `refresh <server> --remote --accept-empty`（旧 manifest 留作 `.bak`）；push/pull/sync 带 `--accept-empty` 是用法错误（`E_USAGE_ACCEPT_EMPTY`，exit 2）。
- **旧版 manifest 不再被当作 v1 解读**：远端 `manifest.json` 的 `version` ≠ 1 时 push/pull/sync 以 `E_REMOTE_MANIFEST_LEGACY`（exit 8）停止；本地 `manifests/<s>.json` 版本 ≠ 1 时除 `refresh --remote` 外所有命令以 `E_LOCAL_MANIFEST_LEGACY`（exit 3）停止。由人运行 `syncskill refresh <server> --remote` 从远端磁盘重建；原文件保留为 `manifest.legacy-v<N>.json`（远端）/ `manifests/<s>.legacy-v<N>.json`（本地），已存在的副本永不覆盖。修复前在 main 上复现（C0）：v2 远端 manifest 下 `push -y --yes-destructive` 删掉了两个本地缺失的已记录技能，随后的 `apply` 又删掉了第三个。
- 判据：`tests/integration/local-remote-truth.test.ts`（真实 receiver 经假 ssh/rsync 跑在临时目录里，见 `tests/helpers/local-remote.ts`）与 `tests/integration/transport.test.ts`；旧的「scan-skills 读 agent 目录」两条与「refresh 远端优先」一条测试按设计改写。

---

## v2.7.7（2026-12-02 — Orca 会话 `3fed6364`）

- **退出码按 spec §11.3 对齐（用户可见，脚本需注意）**：下列错误过去一律 exit 1，依赖 `rc == 1` 判断它们的脚本需要改。
  - exit **3**：`E_CONFIG_CORRUPT`、`E_MANIFEST_HISTORY_CORRUPT`、`E_AGENT_PATH_ESCAPE`、`E_SKILL_PATH_ESCAPE`、`E_SKILL_PATH_INVALID`；`doctor`（无 `--fix`）发现 error 级问题；`doctor` 读不了 config 时按其错误码退出；`push/pull/sync` 时 `No servers configured`。
  - exit **7**：`E_UNRESOLVED`。
  - exit **8**：`E_RECEIVER_NODE_TOO_OLD` / `E_RECEIVER_NODE_NOT_FOUND` / `E_RECEIVER_NODE_VERSION`、`E_RECEIVER_UNSUPPORTED`、`E_RECEIVER_INVALID_OUTPUT`、`E_REMOTE_ROOT`。远端 bootstrap 报的 `E_RECEIVER_NODE_*` 过去被包成 `E_UNEXPECTED`，现在以原码和服务器名上报。
  - exit **2**：`source remove <name>` 找不到 source 时报 `E_SOURCE_NOT_FOUND`（`--json` 下有 error 事件与 `result ok:false`），过去是无码的 exit 1。
  - 仍为 exit 1：`E_UNEXPECTED`、`E_RESTORE_FAILED`。
- 映射改为表（`ERROR_EXIT_CODES`）；新增 `tests/unit/error-codes-core-stability.test.ts`：src 里出现的每个 `E_*` 码必须有归类，并锁定 §11.5.1 core 码的退出码。spec 的更正见 `syncskill-design.md` Correction 2。
- `docs/design-guide.md`、`docs/config-guide.md` 的退出码表过去写的是另一套（4 = 权限、5 = 冲突、7 = 网络、8 = 用户取消），已按 §11.3 重写。

---

## v2.7.6（2026-11-24 — Orca 会话 `221948a1`，测试者 #456 #457）

- **`remote add <name>` 对已存在的名字改为合并**（#457）：基线是 `config.servers[name]` 的现有记录，只有本次显式给出的 flag 会覆盖；`--host` 只在新建时必传（缺失 → `E_USAGE` exit 2）。旧实现按本次 flag **重建**，未重复的字段全部丢失 —— 实测一次 `remote add srv --host h1` 丢掉 `user`/`port`/`remote_repo`/`node_bin`/`connect_timeout_ms`/**`skills.include`**，而 `skills.include` 是 `includeStateOf` 里唯一能收窄 orphan 集的东西，等于悄悄改写了下一次 `--yes-destructive` 的删除授权范围。输出改为 `Added remote "x"` / `Updated remote "x" (merge): <changed fields>`，`--json` 的 summary 带 `op`/`mode`/`changed_fields`/`server`。
  - 未加 `--replace` 与 `--node-bin`：清除字段仍靠 `remote rm` + 重新 add 或手改 config.json；`transport.ts` 中承诺 `--node-bin` 的注释已改成指向 `servers.<name>.node_bin`（该 flag 从未存在）。
- **远端列不出技能时 push 失败，而不是报“远端为空”**（#456）：`listRemoteSkills` 过去 `catch { return [] }`，ssh 抖动时 `--dry-run` 与 `--yes-destructive` 都得到 `deleted_skills: []`、exit 0；现在只有 `ls` 明确回 `No such file or directory`（首次 push）才是 `[]`，其余失败一律抛 `E_REMOTE_TRANSPORT`。`push` 在写任何东西之前列出远端，失败即中止且不执行 `rm`；`E_REMOTE_TRANSPORT` 映射到 `ExitCode.NETWORK_ERROR = 5`，`handleSyncCommandError` 输出结构化错误而不是堆栈。
- 判据：`tests/unit/transport.test.ts`（三态）、`tests/integration/push-deletion-visibility.test.ts`（dry-run/授权/目录不存在）、`tests/integration/server-cli.test.ts`（合并、`--host` 规则、文本/JSON 输出、push 退出码）、`tests/unit/exit-codes.test.ts`。每个分支都用“还原修复 → 判据变红”验证过。

---

## v2.7.5（2026-11-24 — Orca 会话 `221948a1`，测试者 #449）

`push` 会 `ssh … rm -rf` 删远端技能目录，而三个只读面都看不见：`--dry-run` 在计算 orphan 之前就 return（打 `(no changes)`）、`PushResult` 没有删除字段（`PullResult` 有 `deleted_skills`）、没有 `--plan` 预警。

- `pushSetOf` 改成 `includeStateOf` 三态：`unset`（回落到 link 矩阵）/ `empty`（该 server 不带技能，**不构成删除授权**）/ `list`。`include: []` 旧语义是「每个远端技能都成 orphan」，授权后 `rm -rf` 全部；只有手改配置或一次编辑器往返才能产生（UI 在未选任何技能时是 unset）。**决策：按三态**，`include: []` 时不删、带 `no-skills-configured` 告警。
- `orphansForCleanup` 是 dry-run 与真清理共用的**唯一**计算，计划不再可能和实际不一致。
- `PushResult` 增 `deleted_skills?: string[]` 与 `warnings?: string[]`；成功与 dry-run 两个返回都填；`--json` 的 summary 报 `deleted` 计数与删除行，`changes[]` 增加 `op: 'delete'`；人读摘要打印 dry-run 将删的技能。
- 判据 `tests/integration/push-deletion-visibility.test.ts`（3 条，fake transport）：dry-run 列出将删的 orphan 且不删；授权后报出实际删除；`include: []` 不删并告警。两个变异（dry-run 不报、`[]` 退回空 Set）各自打红自己那条。

未做：`--plan` 的独立预警码（`--dry-run --json` 已能读到同一份 `deleted_skills`，是否还要一个离线近似留给下一轮）。

---

## v2.7.4（2026-06-02 — 草案，待 user 批准 + 实施）

v2.7.3 落地后第四轮 audit 的实施版本。基于 critic（Opus）三角度审查（必要性 / 合理性 / AI agent CLI 一等公民）的 14 项 + 一项 API 稳定性承诺机制（A5）。

**决议依据**：[`decisions-2026-06-02-spec-cleanup-round4.md`](./decisions-2026-06-02-spec-cleanup-round4.md) — 14 项 + A5 完整讨论 + 选项对比 + 决议。

**实施计划**：[`../plans/2026-06-02-v2.7.4-implementation.md`](../plans/2026-06-02-v2.7.4-implementation.md) — 7 个 PR（含 PR 5a/5b/5c 三个 BREAKING 拆分 + PR 6 reconcile 内核抽取）。

### ⚠️ BREAKING CHANGES（PR 5 集中公告）

本版本首次包含直接 breaking changes（项目无生产用户，user 确认 C2 无需 deprecation 窗口）：

1. **`-y` 在破坏性 verb 下不再默认执行**（议题 2.1）：v2.7 起 `-y` 在 `unlink` / `link clear` / `remote takeover` 下默认执行；v2.7.4 起 **`-y` 永远 = safe default**（abort + hint）。破坏性操作必须显式 `--yes-destructive`。
   - 旧：`syncskill -y unlink foo` → 删除 link
   - 新：`syncskill -y unlink foo` → abort + exit 2 + hint
   - 迁移：`syncskill --yes-destructive unlink foo`
2. **`server` 命令族重命名为 `remote`**（议题 2.3）：原 `server` 管 SSH 凭据（add/rm/ls），`remote` 管 receiver 备份矩阵（show/takeover）。两词混用造成混淆。v2.7.4 起统一到 `remote`，无 `server` alias。
   - 旧：`syncskill server add prod ...` / `server ls`
   - 新：`syncskill remote add prod ...` / `remote ls`
   - 配置文件 `config.yaml` 顶层字段 `servers:` 保留（不破坏既有配置）。
   - **错误码同步 rename**：`E_SERVER_NOT_FOUND` → `E_REMOTE_NOT_FOUND`（属 extended 层，分层契约允许 rename；避免 "verb 叫 remote、错误码叫 server" 内伤）。Agent 若旧 routing 依赖此 code 需更新。
3. **`install` 无参数交互菜单删除**（议题 1.5）：v2.7.x 在 TTY 下 `install` 无参数会进入 self/url/cancel 菜单。v2.7.4 起 `install` 无参数永远打印 help。first-run 引导挪到 `init` 命令尾巴。
   - 旧：`syncskill install` (TTY) → 进菜单
   - 新：`syncskill install` → 打印 help
   - 迁移：`syncskill init` 末尾会询问 self-install。

### 用户可见变化

- **API 稳定性分层承诺**（议题 A5 + 1.1，**方案 C 双集模型**）：错误码不再做"全表 API"硬承诺。Core 拆为两个独立集合：
  - **Core Errors 8 条**（ERROR_CODES entry，`stability: "core"` lint 锁死永不删）：`E_USAGE` / `E_NEEDS_INPUT` / `E_UNRESOLVED` / `E_NETWORK` / `E_RECEIVER_NODE_TOO_OLD` / `W_MANIFEST_MISSING` / `W_TAKEOVER_NEEDED` / `I_FORCE_PROMPT_HINT`
  - **Core Meta 3 个 envelope 顶层版本字段**（各自 schema 测试管）：`plan.version` / `manifest.version` / `data_schema_version`（v2.7.4 新增）
  - **Extended 37 条**（剩余 ERROR_CODES，可演化但需 CHANGELOG）
  - registry entry 加 `stability: "core" \| "extended"` 字段（Core Meta 不在 ERROR_CODES 表内，无需此标）。
  - 详见 spec **§11.5.1 Core Errors + §11.5.2 Core Meta** 新章节。
- **`result` 事件加 `data_schema_version: 1` 顶层字段**（议题 3.4）：与 plan/manifest 已有的 version 字段哲学一致。agent 现在可以一行检查 `result.data_schema_version === 1` 判断 schema 兼容性。spec §11.6.0 新增版本承诺段。
- **`push` / `sync` 在 baseline 缺失时强制 prompt**（议题 2.4，**P0 安全**）：原来 push/sync 在 manifest 缺失时仅 emit warning + 继续执行，rsync `--delete` 可能抹除远端原有但本地未 link 的 skill。v2.7.4 起 plan 阶段 emit 新 unresolved kind `no-baseline`（**core** kind） + `W_NO_BASELINE_RISK` warning（extended），列出"将被删除"的远端条目。execute 阶段非 `-y` 强制 prompt；`-y` 走 safe default abort；`--yes-destructive` 才能强 push。
- **`status --json` 每 skill 加 hash 三元组**（议题 3.2）：JSON 输出每 skill 项加 `local_hash` / `remote_hash` / `baseline_hash`（nullable hex，extended 层）。agent 现在不必二次调 `diff` 即可判断 delta。plain-text 输出不变（人类无需 hash）。

### 架构不变量收口

- **`TIER1_COMMANDS` Set 重命名为 `PLAN_COMMANDS`**（议题 1.2）：原 "Tier 1 / Tier 2" 术语只在 spec 内部使用，agent 实际通过 `plan_schema !== null` 判断。v2.7.4 删术语；Set 改名；spec §3.0.B.3 重写为「凡 `plan_schema !== null` 即两阶段命令」。顺手修 `src/index.ts:188-194` 注释与代码不一致（link build 是 Tier 2 不是 Tier 1）。
- **`--force` info hint ast-grep lint**（议题 2.2）：v2.7.1 项 5 option D 把 force-hint heuristic 删了，架构不变量靠 callsite `if (!ctx.flags.force)` 守卫。v2.7.4 新增 `tests/force-callsite-lint.test.ts` 用 ast-grep 扫 `src/` 下所有 `promptConfirm` / `promptSelect` 调用，强制要求静态可见的 force guard。
- **spec markdown JSON code-fence lint**（议题 3.1）：round-2/3 两次因 spec §11.6 示例落后被 critic 抓出来（plan_ref 字段缺位）。v2.7.4 新增 `tests/spec-json-examples.test.ts`，解析 spec 所有 ```` ```json ```` code-fence，对 §11.6.x 段的 changes[] 示例断言 plan_ref 字段存在；对所有 result 示例断言 data_schema_version 字段存在。
- **receiver `protected:` 信号统一为 `W_TAKEOVER_NEEDED:` prefix**（议题 3.5）：`src/receiver/sync_receiver.mjs:152` 原 emit `protected: <agent>/<skill> ...` 到 stderr；v2.7.4 改为 `W_TAKEOVER_NEEDED: ...` prefix，与 controller 侧 warning code 对齐。controller `classifySyncError` 双 prefix sniff（兼容旧 receiver）。

### Spec 内部对齐

- **§11.5 "API Stability Tiers" 新章节**（A5，双集模型）：§11.5.1 Core Errors 8 条表 + §11.5.2 Core Meta 3 字段表 + 各自治理规则（升级 core 的标准）。
- **§3.0.B.3 Tier 术语清理**（议题 1.2）：删 "Tier 1 / Tier 2"，改述 plan_schema 判定。
- **§3.0.2 `-y` 例外段删除**（议题 2.1）：`-y` 永远 = safe default。
- **§11.6.0 schema 版本承诺段**（议题 3.4）：声明 `data_schema_version: 1` 在 v2.8 前不变；破坏性变更必 bump。
- **111 处版本注脚剥离**（议题 1.3）：grep 命中 111 行 `(v2.X)` / `(audit-Y)` 注脚；删纯描述性、保留 15-20 处可反查 decisions/CHANGELOG 的 anchor。

### 测试

859 → ≥ 890 passed。新增：
- `tests/error-codes-core-stability.test.ts` — A5 core 集 lint（11 条不可删 + stability 字段完整）
- `tests/spec-json-examples.test.ts` — spec markdown JSON 示例 lint
- `tests/force-callsite-lint.test.ts` — `--force` callsite ast-grep lint
- `tests/result-schema-version.test.ts` — 所有 result 事件含 `data_schema_version`
- `tests/receiver-takeover-prefix.test.ts` — 新旧 receiver prefix 双识别
- `tests/e2e/no-baseline-block.test.ts` — baseline 缺失三模式（`-y` / 交互 / `--yes-destructive`）

### 兼容性

- **三个 BREAKING**：见上方 BREAKING CHANGES 段；user 确认无生产用户，可直接 break。
- **API additive**：core 集分层、`data_schema_version`、status hash 三元组、`W_NO_BASELINE_RISK` 警告码 —— 全部 additive，旧 agent 不读新字段无影响。
- **配置文件不破坏**：`config.yaml` 顶层 `servers:` 字段保留（仅 CLI 文字面统一 "remote"）。

### 内部重构

- **议题 1.4 reconcile 内核抽取**（PR 6，含在 v2.7.4）：抽 `reconcileEngine({ source, scope, intent })` 公共内核，6 命令（`init` / `install` / `scan` / `update` / `link build` / `refresh`）变薄包装。CLI 表面零变化 —— 现有所有测试零修改即通过。新增 `tests/core/reconcile-engine.test.ts` 覆盖内核单测。

### Decline

- **议题 3.3 `--machine` 总开关**：决议 decline（C1 人类优先 + `--json` 已够 agent 用）。如未来 agent 反馈需要单 flag，可考虑让 `--json` 隐含 `--no-interactive` 或加 env `SYNCSKILL_MACHINE=1`。

---

## v2.7.3（2026-06-02）

v2.7.2 round-2 落地后第三轮 audit（spec ↔ code ↔ docs ↔ skill 全面对账）的小幅收口。本轮聚焦：(1) 一处 spec 内部矛盾修订；(2) 一个 `install` flag 注册补齐（spec 长期描述但 commander 漏注册）；(3) docs / repo hygiene。

**决议依据**：[`decisions-2026-06-02-spec-cleanup-round3.md`](./decisions-2026-06-02-spec-cleanup-round3.md) — 6 议题完整讨论 + 选项对比 + 决议。

**用户可见变化**：

- **`install --type git|http|local` flag 现已可用**（議題 R1）：spec §3.5 长期描述此 flag 作为 `detectSourceInput` 推断不出时的 escape hatch（如裸 `https://example.com/x` 既可能是 git 也可能是 archive），错误消息也提示 "Use --type to specify"。但 commander 没注册该 flag，传入会报 `unknown option '--type'`。本版本注册 flag、加 git/http/local 值域校验（非法值 → `E_USAGE` exit 2），并把值传给 buildInstallPlan 的 forceType 字段。新增 2 个 UT + 2 个 IT 覆盖。
- **`docs/temp/handover-circular-deps.md` 删除**（議題 R2）：2026-05-20 的 circular-deps 修复 handover 文档，工作早已完成（v2.5+ 拆分），引用的 plan 文件也都不存在。本版本删除整个 `docs/temp/` 目录 + lint:md script 移除对应 `--ignore docs/temp` 旧参数。
- **`docs/release-summary.md` 重写**（議題 R3）：之前包含内部 alibaba-inc.com URL（fork artifact）+ 与 README/usage-guide 大量重复 + 含已 stale 的 "5 态枚举" 文字。本版本重写为 release-cycle 归档，记录 v2.4 - v2.7.3 各版本关键变化，无敏感 URL，无重复的 install/usage 内容。
- **`docs/README.md` broken link 修复**（議題 R4）：删除指向不存在的 `issue.md` 链接，替换为指向新版 release-summary 的入口。

**Spec 内部对齐**：

- **§3.7 manifest status 枚举 6→7 态文字同步**（議題 S1）：line 1256 长期声明 "6 态枚举"（in-sync / local-changed / remote-changed / remote-deleted / conflict / new），但同节 line 1304/1313/1314 + 代码 + 全部下游 docs/SKILL.md 都已是 7 态（多 `local-deleted`）。这是 v2.3 audit-4 G3 引入 `local-deleted` + `push-delete` 时漏改的文字。本版本同步 line 1256 为 7 态，明确引用 audit-2 S1（remote-deleted）+ audit-4 G3（local-deleted）。零代码影响——代码 / 测试 / 下游 docs 早已全部走 7 态。

**内部清理**：

- **删除已完成的 v2.7 implementation plan**（議題 R5）：`docs/superpowers/plans/2026-06-01-v2.7-implementation.md`（66 KB，untracked）记录的 9 项 v2.7 spec items 已 100% 落地（v2.7.0 / v2.7.1 / v2.7.2 三轮）。决议已固化在 `decisions-*.md` 系列，不需要 plan 长期归档。整个 `docs/superpowers/plans/` 目录一并删除。

**测试**：855 → 859 passed（+2 UT install --type 契约 + 2 IT install --type CLI 接受）。lint 全绿。

**兼容性**：

- 全部 additive 或纯 hygiene 改动，无任何 breaking change；
- `install --type` 是新功能（spec 长期描述但实现缺失，本版本补齐），不影响既有 install 调用；
- spec 6→7 文字修订零行为影响（代码与下游早已走 7 态）；
- doc 删除/重写不影响任何代码路径。

---

## v2.7.2（2026-06-02）

v2.7.1 ratify 后第二轮 spec/code 对账审计的收口版。本轮聚焦：(1) error code 注册表统一为单一权威源 + 自动化不变量保证；(2) 死代码清理；(3) 5 个共享 helper 抽取消除重复模式；(4) 多处 spec 文字与代码对齐。**全部为 additive 或纯内部重构，无用户可见 API 变化**。

**决议依据**：[`decisions-2026-06-02-spec-cleanup-round2.md`](./decisions-2026-06-02-spec-cleanup-round2.md) — 12 议题（A1 / A2+A3 Plan P / A4 / B1-B3 / C1 / D1-D5 / P6）完整讨论 + 选项对比 + 决议。

**用户可见变化**（极小）：

- **`--cross-server-policy` flag 描述更精确**（议题 A4）：commander option help 旧文本 "...or `<server-name>`" 误导用户（v2.7.1 已下线裸 server 名），现改为 "...or `server:<name>` (v2.7.1: bare server names are rejected — use the server: prefix)"。仅影响 `--help` / `--help --json` 输出。
- **`update` 命令对 local source 错误码改为 `E_USAGE` exit 2**（Plan P P4）：之前 emit 未注册的 `E_SOURCE_NOT_UPDATABLE` exit 1；现统一到 spec §11.4 已有的 `E_USAGE`（语义更准确：跑 update 在 local source 上是用法错误，不是失败模式）。
- **3 个 spec-only 死 code 删除**（P6）：`E_CONFLICT`（与 `E_UNRESOLVED` 完全重叠，从未单独 emit）、`E_SOURCE_DIRTY`（spec 设计的 `--strict` 升级路径从未 wire-up）、`W_PULL_BACKUP_SKIPPED`（v2.4 设计但代码从未 emit）。从 registry + spec §11.4 表 + tests 同步移除。无脚本会受影响（它们从未 emit）。

**内部变化**（用户无感）：

- **`executeLinkBuildPlan` 死函数删除**（议题 A1-β）：v2.5 link build 降为 Tier 2 后该 executor 失去 caller，但函数体保留至今。本轮删除 ~85 LOC + 7 个未用 import。
- **Plan P — 单一 canonical error code 注册表**（议题 A2+A3）：
  - 13 个真实 emit 但未注册的 code 全部入 ERROR_CODES（3 个 E + 10 个 W）+ spec §11.4 表同步补齐；
  - 新增 `tests/error-codes-coverage.test.ts` 架构不变量：grep src/ 任何 `code: "[EWI]_..."` 字面量，断言每个都在 ERROR_CODES 中；
  - 同议题 5（force-hint）的设计哲学延伸：用测试不变量替代脆弱的"约定遵守"。
- **5 个 helper 抽取**（D1-D5）：
  - `emitNeedsInput(ctx, opts)`（plan.ts）— 替换 3 处 "flat-key resolution + exit 4" 模式。
  - `findActionId(plan, predicate)`（plan.ts）— 替换 4 处 `plan.actions.find(...)?.id` 内联查询。
  - `emitError(ctx, code, message, opts?)`（json-output.ts）— 替换 7 处 "if (json) emit error else console.error + exitCode" Pattern A 分支。
  - `finalizeSyncCommand(ctx, command, acc, ok, ...)`（sync-helpers.ts）— 替换 push/pull/sync 3 处近重复的 "result emit + skip exit code" 收尾。
  - `expandLinkAgentNames(targets, config): string[]`（linker.ts）— 替换 4 处 `expandLinkTargets(...).map(t => t.agent)` 链。
- **Spec 文本对齐**：
  - §3.0.5 收紧 `--strict` 适用范围："仅作用于 update / push / pull / sync 4 命令；install 的 partial skip 多源于用户决策"（C1）。
  - §11.4 `E_BACKUP_NOT_FOUND` 描述删 "v2.6 sidecar 兼容路径" 残留（v2.7.1 已下线）。
  - §11.6.15 push/pull/sync 示例的 `changes[]` 项补 `plan_ref` 字段（与 §11.6.0 mandate 一致）。
  - §11.8 删 `W_PULL_BACKUP_CREATED` 孤儿声明（代码从未 emit）。

**测试**：854/854 unit + integration + e2e passing；新增 14 个 helper 单测 + 1 个 error-code 覆盖率 lint 测试。

**兼容性**：

- spec/registry 删除的 3 个 code 从未被代码 emit → 删除对实际用户脚本零影响；
- helper 抽取均为内部 refactor，CLI 表面无变化；
- 唯一面向用户的差异是 `update` 命令对 local source 的 exit code 从 1 改为 2（更准确的 usage-error 分类）—— 但脚本若简单判断 "exit !== 0" 仍能识别失败。

---

## v2.7.1（2026-06-02）

v2.7 ratify 后的 spec/code 收口版。v2.7 spec 是 spec-only 增量（9 项 design-review），v2.7.1 把代码追到 spec 一致 + 清理 v2.6 兼容包袱（用户确认 v2.6 无生产用户）+ 把 spec 内部 5 项不一致定稿。

**决议依据**：[`decisions-2026-06-01-spec-cleanup.md`](./decisions-2026-06-01-spec-cleanup.md) — 5 议题完整讨论 + 选项对比 + 决议。

**用户可见变化**：

- **`legacy` sidecar 兼容路径完全下线**（议题 2/3）：v2.6 sidecar `<skill>.syncskill-pre-pull-backup/` / `<source>.syncskill-pre-update-backup/` 等不再被 restore / update 兼容读。`backup-paths.ts` 的 `legacyXxxPath` helper、`PULL_BACKUP_SUFFIX` 常量、相关测试 case 一并删除。`restore` 找不到 v2 路径 → `E_BACKUP_NOT_FOUND` exit 3（无 fallback）。
- **`--cross-server-policy` 裸 server 名完全下线**（议题 4）：v2.6/v2.7 接受过 `--cross-server-policy=prod` 形式（v2.7 标 deprecation + info hint）；v2.7.1 起一律报 `E_SERVER_NOT_FOUND` exit 2，hint 引导用户写 `server:prod`。`I_CROSS_SERVER_BARE_NAME_DEPRECATED` info code 一并删除。
- **plan_ref 落地到所有 Tier 1 命令**（议题 1 B）：v2.7 spec §11.6.0 要求每个 result 变更项必带 `plan_ref`，但代码只在 push/pull/sync 实现了。v2.7.1 补齐 install (§11.6.6) / update (§11.6.7) / source remove (§11.6.8) / link build (§11.6.10)。install / source remove 同时把 result schema 重构为 §11.6.x 合规的对象列表（之前是裸 count）。
- **`--force` hint 改为架构不变量**（议题 5 option D）：`maybeEmitForceHint(ctx)` 删 `promptCode` 参数 + 删 `includes("DIRTY")` heuristic。spec §3.0.3 加 "架构不变量" 段：dirty-related prompt callsite 必须被 `if (!ctx.flags.force)` 守卫；hint 在 --force 下任何 prompt 真正触发时无条件 emit。

**兼容性**：所有改动属于 additive（plan_ref）或 internal API 简化；唯一两个外部用户可见的"break"是议题 2/4 的兼容路径删除，用户确认 v2.6 无生产用户，可接受。

**错误码 / info code 删除**：

- `I_CROSS_SERVER_BARE_NAME_DEPRECATED` —— 不再产生（裸名直接 E_SERVER_NOT_FOUND）

**测试**：798/798 unit + integration passing；38/38 e2e passing；新增 8 个 plan_ref 回归测试 + force-hint 测试套件重写。

---

## v2（2026-05-21）

flag 语义统一 + plan-then-execute 全局协议奠基。

- §3.0 / §3.0.B：新增 flag 语义统一定义 + plan-then-execute 全局协议
- §3.1：合并 `install`/`source add`、`update`/`source update`、`unlink`/`link clear`；删除 `server probe`、`refresh --status`；`scan --migrate-unmanaged` flag 命名
- §3.5：`install` 内化 source add 逻辑
- §3.6：明确 link 双轨设计（人类用 edit/add/remove/clear，AI agent 用 set + build）；`link apply` 重命名 `link build`
- §3.8：删除 `update-history.json` / `source restore` / `~/.syncskill/backups/`；dirty 默认 abort + hint
- §3.8（registry）：skills-registry.json v2 schema 瘦身到 ignored 元信息 + http baselines
- §10：registry 诊断 4 码合并为 1 码（REGISTRY_CORRUPT）；删 `--rebuild-registry`
- §11.6：补齐 10 个命令的 data schema；明确 plan/result 可追溯、data.changes 强制约定
- §11.8–11.11：新增环境变量表、stdout/stderr 契约、CLI self-introspection、JSON-only config（自动迁移）

---

## v2.1（2026-05-22）

- §3.0.B.6：新增 "`--apply` 与命令名规则"——plan 文件含 `command` 时命令名可省，显式指定必须与之一致，否则 `E_PLAN_COMMAND_MISMATCH` + exit 2
- §3.1：`install --self` flag 列表更新为 `install self`（保留位置关键字）；旧 flag 进入最终 deprecation 周期，曾计划发 `W_DEPRECATED_SELF_FLAG`（**已撤回**：v2.2 末改为由 commander 直接报 `unknown option` exit 1）
- §3.5：`install --self` → `install self` 重命名，新增"`self` 保留位置关键字"说明；本地 `./self` 用显式路径
- §3.9：跨服 cross-server-policy 表格的 "(`-y` 默认)" 移除；`-y` safe default 改为 `abort`（与 §3.0.5"`-y` 不暗示 first-wins"对齐）
- §11.6.6：标题更名 `install` / `install --self` → `install` / `install self`
- §11.11：YAML→JSON 自动迁移从"首次写时触发"改为"`loadConfig()` 读到 YAML 时**立即**迁移并写盘"；`--config <path>` 的 `.json` 校验明确拒绝非 .json 扩展名

---

## v2.2（2026-05-23）

- §3.0.5 / §11.3：新增 `--strict` / `SYNCSKILL_STRICT` 让 partial-skip 升级为 exit 6
- §3.0.B.3：`link build` 从 Tier 2 升级到 Tier 1，正式提供 `--plan` / `--apply` 等两阶段调用（v2.5 又降回 Tier 2）
- §3.5：`install self` 在执行前若 cwd 存在 `./self/` 目录则打印 warning `W_INSTALL_SELF_AMBIGUOUS`
- §3.5 / §3.6 / §3.8：补全所有 prompt 站点的 `default under -y` 标注
- §11.4：错误码表补 `E_PLAN_COMMAND_MISMATCH` (exit 2) / `E_CONFIG_FORMAT_UNSUPPORTED` (exit 2) / `E_CONFIG_NOT_FOUND` (exit 3) / 警告码 `W_INSTALL_SELF_AMBIGUOUS` / `W_SOURCE_DIRTY`
- §11.8：新增 `SYNCSKILL_STRICT` 环境变量（等价 `--strict`）

---

## v2.3（2026-05-25）

> 状态：v2.3（v2.2 基础上：远端 receiver 本地备份模型 + per-server `links` 矩阵 + `remote` 命令族 + `remote-takeover` unresolved + `--on-takeover` flag + receiver `apply --takeover` 参数）

### v2.3 audit-1（2026-05-25 同日）

删除 `remote init`（refresh 单命令处理首次 + 增量）；删除 `remote diff`（暂不实现）；push/sync auto-synthesize backup 不再 fail-fast；plan 阶段允许常数级网络元数据查询（含 SSH），G4 takeover preflight 进 plan；refresh 降为非 Tier 命令；§3.13 补 receiver apply 输出契约。

### v2.3 audit-2（2026-05-26）

S1 `remote-deletion` 完整接入 plan→executor（compareManifests 新增 `delete` action 区分远端删除 vs 首推；pullFromServer 接受 `deleteResolutions`；pushToServer 不再 silent re-push）；S2 `remote` 命令族支持 `--json` 输出（实现 §11.6.16 契约）；S3 `link build` 的 `link-cleanup` kind 统一；S4 push plan 不再产 `kind: "conflict"`，与 pull/sync 共用 `content-conflict`（options 因命令而异）；S5 `refresh <server>` 标注幂等；S6 push 端 takeover 跳过提示改为 actionable 措辞。

### v2.3 audit-3（2026-05-26 同日）

**A** auto-synthesize backup 改为 scan-based — push 触发自动合成时先 SSH `scan-agents` 拉真实远端布局，按 symlink→已激活 / 真目录→`[]` 自动分类；SSH 失败直接 abort + `E_RECEIVER_SCAN_FAILED`（不软回退）。**B** refresh 措辞订正：spec 不再宣称"等价 dry-run"——refresh 始终写盘，"幂等"指"不覆盖手动设的条目"。**C** `--on-conflict` 正式三命令共享（push/pull/sync），但 push 取值限 `push|skip|abort`。**D** `--cross-server-policy` 正式对 `pull --all` 生效。**E** `E_BACKUP_EXISTS` 与 `E_REMOTE_NOT_INITIALIZED` 退出码映射均删除。**F** §2 目录树删除已不存在的 `src/source/history.ts` 占位项。**G** `buildSyncPlan` 加 takeover preflight。

### v2.3 audit-4（2026-05-26 同日）

**A1** §2 目录树刷新到当前 src/ 实际布局。**B1** §3.0.B.4 约束 2 明文化 `skill-selection` 例外。**C2** §3.0.B.2 明文化 `options[]` 与 `abort` 关系。**D2** §3.9 明文化 takeover 是 skill-level 粒度。**E2** §3.3 修订 `remote` 命令族 backup 创建语义：只读命令不落盘。**G3** §3.7 新增 case 7b（`push-delete` / `local-deletion`）+ `--on-local-deletion` flag。**H1** §3.0.B.2 新增 `source-merge` unresolved kind。

全部已落地并配套测试。

---

## v2.4（2026-05-27）

修复 first-time conflict 数据丢失路径 + 引入 pull sidecar backup + restore 命令。

**背景**：v2.3 及之前版本存在数据丢失路径——`recordedHash = null` 时 `pullFromServer` 把 `action === "conflict"` 一律塞进 `toPull` 直接 rsync——本地修改被静默覆盖。

**修复三维度**：
- **B1**: Pull sidecar backup（所有 pull 写盘路径）— `cpSync` 写盘前先备份，`--no-pull-backup` / `SYNCSKILL_PULL_BACKUP=0` / `config.pull_backup: false` 关闭
- **C1-C5**: `SyncDecisionSink.conflicts` 字段 + `applySyncResolutions` 写 sink + `pullFromServer.conflictResolutions` 消费 + `pushToServer` plan-resolutions 优先 + sync/push/pull 接线
- **C6**: `loadManifest` 损坏 JSON → rename `.bak` + `W_MANIFEST_CORRUPT`
- **R1**: `restore <skill>` 命令（从 sidecar backup 回滚）
- **E1/E2/E3**: UX 文案改进（dry-run conflict 措辞、status no-baseline 警告、pull backup 路径提示）

---

## v2.4.1（2026-05-27）

放宽 receiver Node 版本下限到 18（controller 仍 20+）。

**动机**：receiver 实际只用 `fs.cpSync`（Node 16.7+），其余 API 全部 Node 14+ 稳定。降到 18 覆盖 Debian 12 / RHEL 9 / Ubuntu 22.04 默认 Node。

---

## v2.5（2026-05-27）

Spec 清理与重构规划。

- **S1**: 增量公告归档到本文件，spec 顶部留摘要
- **S2**: UnresolvedKind 重命名（6 rename / 4 keep）
- **S4**: 合并 `remote refresh` 到 `refresh <server>`
- **S6**: restore `--server`/`--all-servers` 互斥
- **S7**: 加 receiver 无独立版本说明
- **S8**: `link build` 降 Tier 2

---

## v2.6（2026-05-29）

基于设计评审的 7 项变更（B/C/D/G/H/I/K），核心是 takeover 协议简化 + source merge 重设计，附带 flag 统一与死代码清理。spec 领先代码实现后回填。

**用户可见变更**：

- **B — `--on-conflict` 值域统一**：所有命令（push/pull/sync）统一接受 `keep-local|keep-remote|skip|abort`。push 下语义映射 `keep-local`=强制推送、`keep-remote`=skip。移除原 push 专属的 `push|skip|abort` 受限词表与 per-command 校验分支。
- **C — Takeover 改为独立命令**：移除 `--on-takeover` / `--takeover` flag、receiver `apply --takeover` 参数、`remote-takeover` unresolved kind、resolutions `takeover` 节、takeover 决议链（`resolveTakeoverDecisions` / `buildTakeoverWhitelist`）。push/sync 遇远端非 symlink 真目录恒 skip + 发 `W_TAKEOVER_NEEDED` warning（保留 `detectTakeoverNeeds` 预检）。新增独立命令 `remote takeover <server> <skill> [--agent <a>]`（§3.18），直接 SSH `stat` + `rm -rf` + `ln -s`。
- **D — Source merge 重设计**：对已有 source 的 `install` 永不弹 prompt（source 已受信）。统一原则——用户意图 scope 内 skill 全激活（un-ignore 之前忽略的 + 新发现直接 link），scope 外跨区域 skill auto-ignore。Case 1（new ⊂ existing）/ Case 2（new ⊃ existing，含 Identity）/ Case 3（互不包含→expand 共同父目录 + 跨区域 auto-ignore）。移除 `source-merge` unresolved 与 `mergeStrategy` 参数。
- **G — `--plan-file` 移除**：用 `--plan` + shell 重定向替代。
- **H — `--cross-server-policy` 接受 server 名**：除 `first-wins|last-wins|abort|prompt` 外可直接传 server 名指定获胜方；未知名 → `E_SERVER_NOT_FOUND` exit 2。
- **I — `sync` 顺序文档化**：spec 已注明 `pull → refresh → push`。
- **K — per-server result**：push/pull/sync result 新增 `servers[]`，多 server best-effort，每 server 独立 ok/error/计数（§11.6.15）。

**内部清理（2-2）**：移除 `registry.ignored` 机制——ignore 唯一真相源是 `config.sources[].ignore[]`，`skills-registry.json` 仅保留 `http_baselines`。删除 `IgnoredEntry` / `isIgnored` / `addIgnore` / `removeIgnore`；v1→v2 迁移只迁 http_baselines，旧 ignore 条目丢弃（工具未广发，可接受）。

**错误码新增**：`E_TAKEOVER_FAILED` (exit 5)、`E_REMOTE_NOT_INITIALIZED` (exit 3)、`W_TAKEOVER_NEEDED`。

**StructuredResolutions**：从 7 节缩到 5 节（移除 `source_merge` / `takeover`）。

全部已落地并配套测试（792 tests pass，含 e2e）；文档（README / 4 docs / SKILL.md）同步更新。

---

## v2.7（2026-05-30）

基于设计评审的 9 项 spec-only 变更,核心是消除 spec 内部不一致(`-y` 三人格)、增强 plan/result 可追溯、统一 sidecar 备份目录、提升 CLI 对 AI agent 的可机读性。**v2.7 是 spec-only 升版,代码改造后续单独跟进**。

**v2.7 决策对应 v2.6→v2.7 评审 9 项(B 选项即"维持/最低破坏"的细化方案)**：

- **项 1 — §3.0.2 破坏性 verb 规则**(消除"`-y` 例外"措辞)：增设规则——破坏性 verb(`link clear` / `unlink` / `remote takeover`)的 documented default-under-y = 执行;非破坏命令的 default-under-y = 保守。`-y` 行为不再有"个别例外",而是规则的一致应用。§3.6 `link clear` 说明重写为引用此规则;§3.0.5 与 §3.0.2 不再冲突。**零行为变更**——只是把已有行为从"例外"重新表述为"规则"。
- **项 2 — plan `actions[].id` + result `plan_ref`**：plan 的每个 action 加单 plan 内稳定唯一的 `id`(`a1`/`a2`…);result 的每个变更项必带 `plan_ref` 回指 action id(多对一时用 `plan_refs[]` 数组,无对应 plan 项的 result 项可省略)。agent 用一次 Map 即可对账 plan↔result,无需语义猜测。§3.0.B.2 schema + §11.6.0 强制约定同步更新。**纯新增字段,完全向后兼容**。
- **项 3 — 统一 sidecar 备份目录**：三套 sidecar (pre-pull / pre-update / pre-restore)从散落 skill/source 旁迁到 `~/.syncskill/.backups/` 命名空间:
  - `~/.syncskill/.backups/skills/<skill>/pre-pull/`(原 `<skill_path>.syncskill-pre-pull-backup/`)
  - `~/.syncskill/.backups/skills/<skill>/pre-restore/`(原 `<skill_path>.syncskill-pre-restore-backup/`)
  - `~/.syncskill/.backups/sources/<source>/pre-update/`(原 `<source-path>.syncskill-pre-update-backup/`)
  消除被同步目录污染、命名不一致问题。restore 同时读主路径 + v2.6 兼容路径一版,下版本移除。`result.summary.data.backups[].backup_path` 字段值变更(agent 读字段,不硬编码路径,无破坏)。
- **项 4 — plan flag `-` = stdin (5→3)**：`--apply <path|->` / `--resolutions <path|->`,`-` 按 Unix 惯例表示 stdin。`--apply-stdin` / `--resolutions-stdin` 降级为 alias,在 `result.summary.deprecations` 列出,下个大版本移除。§3.0.B.6 AI workflow 示例与 §3.5 install plan 引用同步更新。
- **项 5 — link 子命令 `audience` / `prefer` 自省**：`syncskill --help --json` 每个命令条目新增 `audience: "human" | "agent" | "both"`(默认 `"both"`)+ `prefer: string | null` 字段。link 子命令据 §3.1/§3.6 双轨设计填充:`link edit/add/remove/clear/unlink` → `audience: "human"` + `prefer: "link set"`;`link set/build/list` → `audience: "agent"`。agent 自省阶段可直接过滤 `audience !== "human"` 得到"安全候选集",遇 human 命令按 `prefer` 重定向。**纯新增字段,兼容**。
- **项 6 — cross-server-policy `server:<name>` 前缀**：`--cross-server-policy=server:prod` 替代 v2.6 引入的裸 `--cross-server-policy=prod`,消除"server 名碰巧叫 `abort`/`first-wins` 时的静默碰撞"。裸名仍接受但发 `info` 提示迁移,下个大版本移除。`E_SERVER_NOT_FOUND` 行为不变。§3.9 flag 表 + policy 语义表同步更新。
- **项 7 — `unresolved[].resolve_phase` 字段**：unresolved 加 `resolve_phase: "plan" | "execute"`,显式标注该决议项能在哪个阶段解决。`"plan"`(默认)= plan 阶段可枚举完整 candidates,可用 `--resolutions` 一次性提供;`"execute"` = candidates 只能 execute 阶段枚举,含此项的 plan **不能盲 apply**。目前唯一的 `"execute"` 项是 install 的 `skill-selection`(git source skill 列表只有 clone 后才能枚举);§3.0.B.4 约束 2 的"唯一例外"措辞退役,改为正规化契约,agent 据字段机读判断而非硬编码"install 特例"。**纯新增字段,兼容**。
- **项 8 — `--force` 非 dirty 场景提示**：维持 §3.0.3 force/yes 正交设计(agent 需独立控制"绕 dirty"与"跳确认")。新增约定:当 `--force` 在非 dirty 场景传入、命令仍弹其它 prompt 时,输出一次性 `info` hint `\`--force\` only bypasses dirty protection; use \`-y\` to auto-confirm prompts`。纠偏人类肌肉记忆,不改变行为。
- **项 9 — exit 6 文档引导 + cross-server 标 advanced**:§11.3 加 AI agent 解读建议——exit code 仅作粗筛,精确判断必须读 `result.data.skipped[]` / `data.servers[]` / `data.failed[]`;不要靠 `exit === 0` 推断"全部成功"。§3.9 cross-server-policy 章节加 advanced/低频标注,引导 agent 常规 sync 流程不必主动指定此 flag,仅在 plan 的 `unresolved[].kind === "cross-server-conflict"` 出现时再读。**纯文档,无行为变更**。

**v2.7 影响面**:

- **零代码改动**(spec-only)——代码层面的实现跟进作为后续单独任务。
- **兼容性**:9 项均无破坏性行为变更——项 1/8/9 是文档/规则重述,项 2/5/7 是纯新增字段,项 3/4/6 提供旧路径/旧 flag/旧值的一版兼容期 + deprecation 提示。
- **预计代码改造工作量**(后续任务参考):项 1 ≈ 调整 prompt-utils + 文案;项 2 ≈ plan/result 模型扩字段 + 全部命令 result 组装回填 `plan_ref`(中);项 3 ≈ pull-backup/restore/utils.backup 路径常量集中 + restore 兼容读旧路径(中);项 4 ≈ commander flag 解析 + alias(小);项 5 ≈ --help --json 渲染加字段(小);项 6 ≈ cross-server-policy 解析加前缀分支(小);项 7 ≈ plan 模型加字段 + install discover 标记(小);项 8 ≈ guardPrompt 加 hint 分支(小);项 9 ≈ 纯文档(无)。
