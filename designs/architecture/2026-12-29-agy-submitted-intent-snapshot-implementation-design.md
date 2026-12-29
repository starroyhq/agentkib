# AGY submitted intent snapshot 最小施工设计

日期：2026-12-29  
范围：Antigravity managed prompt 的提交前意图保全与 unknown 三层状态

## 目标

在首次可能进入 ACP 原生写入前，由生产 `AntigravitySessionProvider` 入口冻结不可变 `submitted_intent_snapshot`。快照必须可按 request/session 反查，包含正文、受控输入引用、选项、身份和生产入口时点。它不授予重发或写资格。

## 存储形状

复用 `managed_commands`，新增私有列：

- `submitted_intent_snapshot TEXT NULL`，规范化 JSON，首次 claim 写入后不可更新。创会在原生 session 尚未分配前将 nativeId/物理库字段保留为 null，后续 root witness 只追加到 evidence，不回写快照
- `ledger_row_state TEXT NOT NULL DEFAULT 'prepared'`
- `preservation_state TEXT NOT NULL DEFAULT 'not-applicable'`
- `settlement_state TEXT NOT NULL DEFAULT 'pending'`

不增公开协议，不复制附件正文。附件和历史引用保存受控 id/version/hash 引用，正文保存在快照 JSON 中。现有 `result/evidence` 保持兼容。

## 事务与状态

1. `claimManagedCommand` 在同一 ledger 事务中插入 claim 和快照。重复 request 只读原行，不能覆盖快照。
2. 首次 `beforeDispatch` 前快照已经存在。ACP 帧、receipt 和 settlement 只能引用同一 requestId/fingerprint。
3. dispatch 时 `ledger_row_state=dispatched`。
4. 结算事务同时写三层状态。accepted+completed 为 `resolved/not-applicable/completed`。accepted+completed=false 或 unknown 为 `resolved/unknown-unproven/withheld`。明确拒绝为 `resolved/not-applicable/rejected`。未知永不清稿、重发或释放写资格。
5. 读侧只读三层状态和快照。缺快照或状态冲突为 `unproven`。

## 验收

- 真实 `managedControl(send)` / `sessionProviderCreate` 入口能读回快照正文、引用、选项和身份。
- 同 request replay 不改变快照。
- 删除或移除生产快照写入后，正向快照断言转红。
- accepted+completed=false 的 unknown 具备快照、`preservation_state=unknown-unproven`、`settlement_state=withheld`，且零重发/零清稿/零写票恢复。
- 兼容旧账本缺列时迁移默认值 fail-closed，不从当前输入框补造快照。
