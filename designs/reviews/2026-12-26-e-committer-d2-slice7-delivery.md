# D2 第三片第七刀交付：停止完成观察的对象绑定

基底为 `origin/main@3a53d87f5`，范围只覆盖 `completeAcceptedStopReceipt`。普通控制回执、移交、汇报和派工映射未改。

## 实施

完成观察现在先在受管账本写事务内核对 request、session、device、workspace、execution mode、turn 这组对象身份，再经 `transitionAuthority` 取得一次性结算许可，最后提交 SQL 更新并走既有提交后读投影。没有匹配行时只提交空事务，已完成或设备不符的回执保持原状态。对象身份和完成观察写集绑定在同一许可主题中。

## 真实入口验证

`native-control-evidence.test.ts` 与 `control-receipt-transaction-shapes.test.ts` 使用真实 ledger 和 native completion 入口，覆盖正确设备、错误设备、错误轮次、并行回执和已拒绝回执。联合套件 14,247/14,247 通过。根级 `pnpm typecheck`、oxfmt 和架构门禁通过。

本片仍约剩 1–2 个预备序列刀位，主要是未迁移的普通控制回执旁路和附件关联写口。它们与本片的 stop completion 物理写集不相交。

## #1247 修轮：六维身份变异护栏

审查指出原常跑套件只覆盖了完成观察的正向对象查询，未把六个身份维度逐项变异成常跑断言。新增真实 native completion 入口回归，分别改变 requestId、sessionId、deviceId、workspaceId、executionMode 和 turnId。每个变体都保持其余身份正确并拒绝完成观察，原回执保持 `completed=false`。

逐项移除对应约束的变异结果均转红，六维均有敏感锚点。PR 远端 Desktop 2/2 已取日志，失败为 3 条 `antigravity-shared-worker-host.test.ts`。两条是 ACP request outcome unknown，另一条是同工作区健康第二次发送返回 `accepted=false`。日志没有 `Invalid ACP JSON value`，因此该失败属于共享宿主运行时/时序真红，不能归为 #1243 的旧 JSON 噪声。现有主线通过的对照不能替代本次 PR 的失败归因，需按 AGY host 集成路径另行修复或重跑确认。
