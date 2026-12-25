# 提交器 D0 · 合入主线入口与复跑基线

2026-12-25 · `d3c03c894` · 主线树 `87baec2943ed38885cf9080066ae803711462edf`。采用[约束规格 rev2](../architecture/2026-12-25-committer-constrained-design.md)与[施工顺序](../architecture/2026-12-25-committer-d-implementation-plan.md)。D0 输出根所有权和现有写者的核验索引。本轮不切换 D 写端。已核 233 旧格、247 组合及 Q24 独立夹具摘要，复跑在独立导出树，只有合成数据。

## 第一关反向入口

共同物理库为 `codex-managed/executions.sqlite`。下表的预定归属从实际生产入口倒查。未列入 D1 首条垂链的写者仍在主线有效，不能把 D1 的单片完成作全库隔离证明。路径相对 `packages/backend/src/`。

| 入口与实际写口 | 权威前像及必须留存 | D 计划边及对照 |
| --- | --- | --- |
| 入队、归一化与激活。 `agents/claude/claude-host-transaction.ts::commitClaudeHostTransaction`、`sessions/queue-store-commit.ts::beginQueueStoreCommit`、`sessions/queue-write-action.ts` | 本次原号、精确新增稳定项、稿件、列序、相应私证与回执。整行修订变化不能证明新增 | D1 个人入队。Q19 分开核有新增、只改修订、后续回调抵消。正常精确新增一次 |
| 队列认领与交权。 `sessions/serial-queue-reservation.ts`、`sessions/serial-queue.ts`、`sessions/queue-schedule-commit.ts`、各 ACP 执行器 | 目标的精确 I/O/D、版本、当前代、所有活着的相斥引用、真实已提交交权。厂商交写在根外 | D2。Q20 在行实写后引入、撤销或保留冲突。最后本地根未确定或厂商写前失权时零帧 |
| 移除工位与审查结束。 `orchestration-registry.ts`、`worker-review/ledger.ts` → `sessions/worker-queue-withdrawal.ts::withdrawWorkerQueue` | 立案时的工位或审查身份、改队、必须写 O 和条件 D。尾记录用 O/P，通知取实际提交的回执，三者独立 | D2。Q24 移除与审查分开跑。D 零行或随后撤销须清整根。无 D 或已证无需改 D 允许只有 O |
| 通用认领、完成与 AGY/Devin 原生回执。 `managed-ledger.ts`、`sessions/control-receipts.ts`、AGY `control-command.ts` / `prompt-terminal.ts`、Devin `devin-management-receipts.ts` | 前像的现有边、拟落实际结果与存活的私证。原生缺行仍可无写退出 | D3。Q21 两种写入顺序与两路通用完成，Q22 分开改回执内号、会话及作用域。D1/D2 组合接入前核同库冲突和旁路 |
| 主控接任、汇报取件、派工归属与卡片。 `orchestration/lead-transfer.ts`、`orchestration/queued-lead-report.ts`、`orchestration/worker-dispatch-ledger.ts` | 原登记是业务关系，卡片是可选投影。回执或撤回须绑定归属，卡片不明则零该卡写和通知 | 编排会签。D2 如存在同键组合，先纳入根所有权。D3 分别核接任保原号原稿、报告、可选失败与独立后项 |
| 读票失效、声明提交、权限根。 `sessions/read-delivery-write.ts`、`managed/transition-write-sink.ts`、`managed/managed-write-epoch.ts` | 真实 SQLite 事务、组与根票、同步读失效、已确认提交后才交付。物理控制语句不是业务授权入口 | D1。Q23 验显式父根、合法子撤销、保存点作根、预编译及批量绕口。原生与队列回读同头 |
| 模式与派生写。 `sessions/managed-receipt-retention.ts`、`orchestration/released-worker-tasks.ts`、附件及队列证据模块 | 模板冻结派生写的目标、条件、计数及执行时规则。旧行缺证、已归档与期限清退分别处理 | D0 登记、D3 核根。受管触发器的引擎时钟用独立执行见证，禁止把回读事实当预言机 |

## 映射与回退断点

1. 已决同义请求只读重放经 `B→L`。原生无原行、汇报替换后无事可做经 `B→R→A`，领域返回保留正常无效果。业务拒绝或结果未知可以有已证本地提交，须 `F→C→K`，与物理归宿未知的 `U` 分开。
2. 同一完整续程按实际步骤单向缩小。撤组必须同时证明准确回退、释放子层、父根有效、原像恢复、票及通知消失。禁止分别为两个局部失败选两条互斥的整体分支。K 内失效确认前禁止发通知或交写。协调未知时保留已提交事实，隔离该读代。
3. 物理未知后复查考虑两个初始后像各自的合法后继。对照独立后根更新、合法撤回或裁剪后同号读取。回退分别停在本地已交权但零帧、原生受理已写但丢答、已结回执，复核实际宿主与厂商旧写者再决定能否继续写。只有保账可证时保持冻结。
4. 工作流现触发队列读交付相关文件，但尚未直接覆盖 `claude-host-transaction.ts`、`queue-store-commit.ts`、`serial-queue-dispatch.ts`、`worker-review/ledger.ts`。D1/D2 变更实际落点后核同头制品触发。旧正式包 H 必须取实售制品确认，主线 SHA 不充当已发布坐标。

## 合入头复跑结果

| 留存组 | 文件及用例 | 合入头结果 |
| --- | --- | --- |
| 旧独立终审 | 12 个 `rev-*.test.ts`，233 项 | 233 符合、0 偏离 |
| 并行结构复验 | 13 个 `zz-inv-*.test.ts`，247 项 | 191 符合、56 偏离 |
| Q24 独立后继 | `r2-follow.test.ts`，7 项 | 5 符合、2 偏离，缺 D 与改 D 两条仍复现 |

与主线预期分布相同，三组见证有交集，不相加作为覆盖量。原始 JSON、夹具摘要检验和构建记录在 `/private/tmp/ak-committer-d0.cYMibw/evidence/`。规格与数学结论继续分开验收，D1 只在隔离环境施工。
