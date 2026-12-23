# #1190 终审前变异见证重测记录

基准头：`97dd12f0eaff366e9be8a836f5f24a4d28933ea5`。原记录中的 30 条见证均来自 transition-authority 重构前的头，不能直接把旧 `measuredHead` 解释成当前头的测试结果。本记录按当前整合树逐条处理。

## 结果

29 条变异在当前树以原变异配方或等价变体重放，变异测试均失败，说明常跑断言仍能捕获该变异。唯一不可适用项是 `queue.prepare`，因为旧的 serial-dispatch revision 分支已被唯一许可入口结构性移除，旧替换锚点在当前源文件中为零个。该项以 `report-transition-authority.test.ts` 的对象绑定许可消费测试作为替代见证。

| ID | 当前处理 | 见证 | 备注 |
|---|---|---|---|
| private.admit | 重测 | admit-root / caught | 当前队列入队适配器 |
| private.migration | 重测 | migration-atomic / caught | 迁移根与 custody 原子性 |
| private.settle | 重测 | private-settlement-edition / caught | 结算指纹 |
| private.renumber | 重测 | dispatch-predecessor-commitment / caught | 换号前驱承诺 |
| queue.admit | 重测 | admit-root / caught | 入队 |
| queue.publish | 重测 | actual-dispatch-mark / caught | 发布标记 |
| queue.prepare | 不可适用 | object-bound permit consumption | 旧独立 revision 分支已移除 |
| queue.edit | 重测 | edit-chain / caught | 编辑版本链 |
| queue.reorder | 重测 | edit-chain / caught | 重排版本链 |
| queue.dispatch | 重测 | actual-dispatch-mark / caught | 派送 |
| queue.settle | 重测 | private-settlement-edition / caught | 结算 |
| queue.withdraw | 重测 | withdrawal / caught | 单向撤回 |
| queue.clean-attachments | 重测 | legacy-withdrawal / caught | 附件 custody |
| queue.legacy-withdrawal | 重测 | legacy-withdrawal / caught | 旧撤回反证 |
| queue.resume | 重测 | no-legacy-rotation-on-activation / caught | 恢复不自动换号 |
| queue.release-permit | 重测 | private-settlement-edition / caught | 许可释放 |
| queue.restore-report | 重测 | report-resurrect-accepted-update / caught | 报告恢复 |
| queue.refusal-without-claim | 重测 | private-refusal-unlinked / caught | 无认领拒绝 |
| migration.cut | 重测 | migration-atomic / caught | migration cut |
| migration.publish | 重测 | migration-atomic / caught | migration publish |
| migration.prepare | 重测 | migration-unowned-original / caught | 原主身份 |
| migration.settle | 重测 | private-settlement-edition / caught | migration settle |
| agy.resume-cold | 重测 | agy-cold-generation / caught | 冷恢复代次 |
| agy.history-reattach | 重测 | agy-history-source / caught | 历史来源 |
| agy.settings-write | 重测 | settings-first-only-source / caught | 设置写入来源 |
| report.transfer-withdraw | 重测 | R10 / caught | 报告撤回 |
| report.transfer-clear-marker | 重测 | report-first-clear-marker / caught | 清标记 |
| report.transfer-clear-body | 重测 | report-first-settle-write / caught | 清正文 |
| report.transfer-commit-attempted | 重测 | s10-late-held-attempted-verify / caught | 已尝试交接 |
| report.transfer-commit-queued | 重测 | s10-late-held-enumerated / caught | 已枚举交接 |

## 机器证据

- 变异批次命令：`python3 /tmp/run-current-mutations.py`。
- 输出目录：`/tmp/current-mut-s504odmu`。
- 29 条可适用变异的运行结果均为 `exit=1`，即目标断言在变异后失败。`queue.prepare` 在构造阶段报告 `anchor occurrences=0`，与结构移除一致。
- 当前常跑证据审计：`node apps/desktop/scripts/audit-evidence-consumers.mjs`，通过 `66 consumer boundaries, 132 anchor references, 119 distinct anchors, 288 queue transitions, 24 frozen report transitions, 125 private transition cases`。
- 变异状态已写入 `apps/desktop/test/fixtures/evidence-consumer-mutation-status.mjs`，审计输出保留原始见证、当前状态和不可适用原因，未伪造旧 `measuredHead`。
