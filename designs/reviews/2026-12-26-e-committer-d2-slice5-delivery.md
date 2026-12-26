# D2 第三片第五刀交付：未知派工不生成卡片摘要

基线为 `origin/main@446995203`。本片只处理 `worker-dispatch-projection` 的提交后摘要投影，
不改派工登记、队列项映射、移交归属或汇报证明。

## 边界

`worker_dispatches.status='unknown'` 表示主动作尚未得到可确认终态。投影层现在不为该状态
生成 `worker_dispatch` 卡片，原始工具结果仍按既有脱敏逻辑展示。`queued`、`sent` 和
`not-dispatched` 仍按原契约投影。卡片不能增权，未知不会改变主动作或触发通知。

## 真实 Ledger 回归

`worker-dispatch-history-projection.test.ts` 通过真实 `WorkerDispatchLedger.registerTask`、
`initial(controlOutcome=unknown)` 和历史投影入口构造未知派工，断言无卡片且结果保留
“Outcome unconfirmed”脱敏文本。相关派工证明、移交和队列回归合计 181/181 通过。

临时恢复 `unknown` 卡片分支时，该回归转红，证明边界敏感。

## 验证

- worker-dispatch-history-projection、worker-dispatch-proof、serial-queue-delegation-evidence、
  orchestration-lead-transfer：181/181
- backend typecheck 通过
- oxfmt 通过
- 架构门禁通过
