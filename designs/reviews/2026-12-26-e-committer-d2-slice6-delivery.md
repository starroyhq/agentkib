# D2 第三片第六刀交付：受理回执终态不可被迟到完成覆盖

基线为 `origin/main@446995203`。本片只收紧 `finishManagedCommand` 的普通 ledger 入口。

## 边界

当 `managed_commands` 已是 `resolved`，迟到的 `finishManagedCommand` 直接保持原回执和
终态，不再重新授权或覆盖 result。`prepared`/`dispatched` 仍可按原路径完成，未知结果
仍保持原 fail-closed 语义。未改队列对象票、移交、汇报或卡片投影。

## 真实 Ledger 回归

`managed-ledger-io.test.ts` 通过真实 `claimManagedCommand` + `finishManagedCommand` 入口，
先成功结清，再用迟到拒绝回执重放，断言数据库 result 保持首次成功回执。相关 ledger、
串行队列、移交和卡片投影回归合计 1011/1011 通过。

移除 `resolved` 早退保护时，迟到覆盖回归转红。

## 验证

- 相关回归 1011/1011
- backend typecheck 通过
- managed-ledger 保持 1500 行预算
- oxfmt、架构门禁通过

## 预备序列余量

按预备文档粗数，仍约剩 2–3 个独立写口刀位，主要是 control-receipts 和 queue evidence
旁路，需继续按物理保护域拆分。
