# D2 第三片第三刀交付：移交事务迁移派工卡归属

基线为 `origin/main@1d446b418`，本片只补齐 `lead-transfer` 主事务内的
`worker_dispatches.lead_id` 迁移。#1238 已负责队列项与派工卡的入队对象绑定，本片不重复该逻辑。

## 边界

- `moveLeadChildren` 在迁移其他 lead 子表前，若存在 `worker_dispatches` 表，只把
  `lead_id=previous.sessionId` 的卡迁到 `next.sessionId`。
- 迁移仍在既有 lead-transfer 事务中完成，失败时与主控、任务、回执一起回滚。
- 其他 lead 的卡不受影响，卡的 request/device/worker/workspace/status 不改。
- 旧账本没有派工投影表时跳过该步骤，保持既有兼容移交路径。
- 未改汇报审查写、队列项映射、卡片展示投影、普通派工或非移交入口。

## 真实入口与边界回归

`apps/desktop/test/orchestration-lead-transfer.test.ts` 通过真实
`LeadRegistry.transfer` 入口覆盖：

- 同 lead 的卡（包括不同设备）随移交迁移
- 其他 lead 的卡保持原归属
- 主线完整移交回归保持通过

缺表兼容由既有移交套件覆盖。临时删除 `worker_dispatches` 表存在性分支时，缺表移交
回归转红，证明兼容边界敏感。把更新条件改成无 lead 条件时，foreign-lead 反向见证转红。

## 验证

- `orchestration-lead-transfer.test.ts`：75/75
- `worker-dispatch-history-projection.test.ts`：20/20
- backend typecheck 通过
- 相关文件 oxfmt 通过
- compat registry 新增旧账本缺派工表的兼容登记
- 变异：移除 `WHERE lead_id=?` 时 foreign-lead 断言转红；移除派工表存在性保护时缺表移交断言转红。

## #1239 修轮

迁移夹具已改为真实 `WorkerDispatchLedger.registerTask(...).remember()` 入口，不再手工
建 `worker_dispatches` 表或直接插入卡片。主卡和 foreign-lead 反向见证均由 Ledger 建卡，
再在迁移前仅改变设备字段构造错配。原 75/75 移交回归与 20/20 卡片投影回归保持通过，
绑定和 lead 过滤的双变异仍转红。
