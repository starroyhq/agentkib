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

## 片 4 复验交付

以 `f3ea172cdc20cabccdec982907f9cb9fe3f51794` 为本轮产品测量头。上段是原轮记录。当前 `queue.prepare` 的见证来自真实队列准备和派送，用正向同号实派与错对象、错请求号、错设备、错修订、错运行代、重复消费及当前所有者变化作对照。分别移除实际派发入口的对象比对和有效期比对，两个目标用例各从一项通过翻为一项失败。报告许可测试仍单独覆盖报告域。

- 写口反查从产品源码取数。登记表包含 217 个实际位置，其中 135 个绑定许可，82 个为事务内草稿或独立只读投影。落盘由持久化提交器按对象和版本消费许可。旧动作字符串通行口标记为已删除。反查缺新写口、登记残留、同一写口重复、许可锚消失都会失败。扫描范围是登记的字段、提交器及 SQL 形状，独立验收仍需核对现有调用的事实来源。
- `f3ea172cd` 修复桌面分片的 DSH 原生代次与宿主存储代次混用，并为 Claude 的旧夹具补齐真实运行代次和回执事务。DSH 双向见证使用同一请求号先以错误的宿主代次申请，再以真实的 DSH 代次提交。第一次零队列变动、零原生写入，第二次成功。
- 本产品头后续只更新见证元数据。本轮重放因产品文件改动而失效的九项见证，命中实际断言。配方、产品测量头和原始断言分别登记在 `evidence-consumer-mutation-status.mjs`。两个准备票变异的原始记录为 `ak1190-ticket-evidence-kfq4g8fh/{binding,expiry}-{baseline,mutated}.json`。
