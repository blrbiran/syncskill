# Git 来源的同步内容与写入归属（#629 / #626）

2026-12-12 · Orca 的 issue 反馈会话 · SyncSkill 基线 `96d2441`

## 问题与取舍

已有 `type: git` checkout 能被 source discovery 发现，但同步随后用 local-only 的 linker resolver 丢掉它的路径，误记为 `ignored`。checkout-only 的技能因此没有本地 hash，能引发伪冲突、include 误报。普通 Git 安装已有托管副本的情形不受这个根因影响。

- **不扩大 linker resolver。** 该办法把可读路径误作 agent 链接及 pull 的写入路径，并保留重复扫描。也不通过预先 materialize 全部 Git 技能解决：只读命令会有写入副作用，可能占用既有路径。
- **选同步读取路径与托管写入路径分权。** 复用 source discovery 返回的真实条目（包括根技能与嵌套技能），不从名字重拼 checkout 路径。Git checkout 是只读 fallback，现有真实托管副本优先；保留 direct local source、已有归属和 ignore 约定。只读 status/preview/doctor 不下载、不建托管副本。不重做 #626 的远端 Node、receiver 或多服务器诊断。

## 合同

1. 供同步使用的 origin 区分托管副本、直连 local source 与 Git fallback。保持已有 local resolution/ownership 优先能力，绝不在已指名但无法解析的 owner 上猜另一个 source。不确定（扫描失败、owner/发现冲突，或 Git 选中路径不能安全读取）的来源不给 hash，并复用不确定来源的保留机制；真 ignore 依旧是用户意图，不冒充故障。完全可扫描且未找到才是缺失。优先把原扫描结果直接供 Git fallback 使用，不按技能再走一遍 repo。避免改持久 manifest schema。
2. Git fallback 的 hash 和 push 是同一技能内容视图：任何 `.git` 元数据不计入、不传输（根 checkout 本身可能是技能）。普通、合法的技能内容与已支持的 symlink 语义保留，不沿链接递归；不得跟随选中 root 到与已发现的 checkout 无关处。可选做法：统一 hash 和 rsync / JSON fallback 三处过滤，或只对必须过滤的 Git 内容在**真正 push**时生成私有、有界于本操作的干净副本以复用既有传输；首选后者除非实验显示另有更小且一致的做法。清理只属于本操作的 staging。不得把 `.git`、Git 凭据或源码历史带入夹具以外的网络请求。
3. `pull`、`keep-remote` 与本地 pre-pull backup 共用一个写目标判定。Git fallback 可以收到远端内容，但写目标只能是受管的 `skills/<name>`，不得用 registry 的 checkout 路径；一旦有真实托管副本，之后正常以它为准。已有直连 local source 继续拒绝写、删。Git fallback 的远端删除不当作删除 checkout，保留并具名告知。无效名字、被非实体目录占用的目标（含符号链接）、真实路径指回该 checkout 的托管根，都不执行。无外部并发修改的前提下核目标身份，执行前复核；本改动不承诺跨进程事务或 TOCTOU 围栏。已有 #632/未证缺失/双方冲突的保护不放宽。
4. #626 只收同源诊断：include/doctor 跟随同步是否确有可读内容，用已有不完整来源提示指出源名。空托管目录不冒充有效技能，也不把它当作可以自动删除远端的证据。保留有意删除已同步技能的旧授权规则。不新增修改真实配置或远端安装的测试入口。

## 可执行证据

- 单个 fixture 的 Git source 带嵌套技能和根技能，只有 checkout：status/preview 出现正确状态，push 传输的确切投影与 hash 一致、不含 `.git`；真实本地和远端同时改动仍 conflict。用假 transport 或隔离 loopback，不连真实远端。检查缺 owner 与不可读来源不会授权清理，真实 ignore 仍有其原诊断。
- 同一 Git 技能收到远端改动时，pull 只写入 `skills/<name>`，保存前后 checkout 文件、原 Git 元数据，随后托管副本生效；真实已有托管副本的 pre-pull backup 仍写对。旧 direct local 源的拒绝夹具不变。覆盖危险目标与 checkout-only 删除，不把「没有尝试」当作正向传输见证。
- 同一 checkout-only 技能被 include 时 doctor 不再报缺失；真正缺失、忽略和不可读仍按策略区分，doctor 不写文件。新增判据先红；最终候选运行 `npm test`（unit + integration）和 `npm run build`，短隔离 HOME/TMPDIR。任何变异只在候选副本。

## 独立设计评审处置

1. **保留可用的 Git fallback 身份，即使读取优先用托管副本。** 对仍有 Git fallback 的名字，pull 远端删除时具名跳过并保留策略前的 baseline；否则删托管副本会重新暴露 checkout，在下轮把旧内容当新技能推回。这不改变普通 managed-only 删除。
2. **写目标不采用 registry 路径。** 判定基于持有的本地身份、安装根、有效技能名与 `lstat` 的 missing/real-directory/occupied 三种结果。真实托管父根与 checkout 不得双向重叠；不存在的目标从已核父根派生，再在执行前检查一次。保留 registry 的直连 local 拒绝，不拿旧 state 重拼 Git 路径。pull 预览和执行都用相同筛选；备份、读入和删除只用同一经批准的目标。
3. **只读来源优先级。** 可读的托管副本优先。已有 owner 时只从该源选；它显式 ignore 就不猜其他同名源。没有 owner 时沿用首个非忽略、可解析的直连 local；否则只接受一个明确的 Git 条目。未解析、重复、坏托管占位和不完整扫描都不能授权清理；将可定位的异常附于来源诊断。确认缺失才走旧的明确删除流程。两源同时候选且无 owner 时不拿配置迭代顺序挑 Git。
4. **传输投影。** 缓存的 Git root 配置必须先证为该 checkout 内部。Git fallback 的哈希滤掉任意深度名为 `.git` 的 Git 元数据（包括 gitfile）；真正 push 时在私有 staging 内用同一过滤规则、`verbatimSymlinks` 复制，核普通文件 hash 与选定 hash 后才用已有批量／单项／JSON 传输。复用既有的文件散列格式（既有格式不绑定链接文本）；由判据另外核链接字面值。不承诺修复历史已托管复制品，不扩大普通技能文件投影。传输稳定性只在未受外部并发篡改的隔离树内承诺。

补充验收：两次 pull（第一次不得备份 checkout，第二次应备份真实托管副本），远端删除保留 sentinel，验证随后普通 push 不复活；同一 Git root 在假 rsync 成功和 JSON fallback 两条臂都观察远端实盘及重新扫描结果，不只看清单。
