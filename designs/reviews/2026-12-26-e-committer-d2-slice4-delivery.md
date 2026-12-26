# D2 第三片第四刀交付：汇报请求证明的成员身份边界

基线为 `origin/main@1d446b418`。本片只收紧 `worker_report_messages` 的请求证明绑定，
不改变汇报主动作、移交主动作、队列项映射或卡片投影。

## 边界

`bindWorkerReportMessageInTransaction` 现在要求证明 ID 非空、报告成员 ID 非空且互不重复。
原有成员必须逐项存在于当前 lead 的 `worker_report_deliveries` 后才写入证明。普通无结构汇报
仍可使用空成员的 request proof，兼容既有路径保持不变。拒绝发生在任何 `INSERT` 前，
因此不会留下半成品 `worker_report_messages`。

## 真实入口回归

`worker-report-ledger.test.ts` 使用真实 `rememberWorkerReport` + `bindWorkerReportMessage`
入口覆盖空证明 ID、空成员 ID、重复成员 ID，三类均返回 false 且数据库无对应证明行。
汇报移交投影、串行队列、派工卡和移交主动作回归合计 1049/1049 通过。

变异验证：移除重复成员检查或证明 ID 检查时，相应拒绝用例转红。未改变普通 request proof
的空成员兼容分支。

## 验证

- `worker-report-ledger.test.ts`、`worker-report-transfer-projection.test.ts`、
  `orchestration-lead-transfer.test.ts`、`serial-session-queue.test.ts`、
  `serial-queue-delegation-evidence.test.ts`：1049/1049
- backend typecheck 通过
- oxfmt 通过
- 架构门禁通过
