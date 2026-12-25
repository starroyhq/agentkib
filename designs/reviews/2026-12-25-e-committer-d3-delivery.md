# D2 第三片首刀交付：串行受管回执的持有权复核

基线为 #1230 当前头 `93169b573`。本片只处理普通 `managed_commands` 入口与串行队列物理保护域的接缝，不接入 lead-transfer 主动作、汇报审查写、worker-dispatch mapping 或卡片摘要投影。

## 变更

- `prepareManagedCommandInTransaction` 继续记录原始受理证据。串行队列的物理归属由后续写点从持久化队列状态重查，不靠 API 名称或内存观察标记。
- 串行 claim observation 会把 `serialQueueBound` 写入同一受理证据，供脱离 provider 调用栈的后续写点识别实际保护域。
- 带串行标记但找不到物理根时 fail-closed。未带标记的 Devin、DSH、AGY 普通回执继续走兼容路径。
- `dispatchManagedCommandInTransaction` 在 `prepared` 进入 `dispatched` 前调用 `assertPersistedScheduledControlOwnership`。只有 `send`、受管串行 execution mode 且仍有串行队列根时，才需要在同一会话、同一请求号、同一设备下找到唯一队列项。缺项、重复根或身份不一致均拒绝。
- `finishManagedCommand` 对尚未发出的 `prepared` 回执应用同一复核。已经进入 `dispatched` 的回执保留结算能力，因为此时原生写已经可能发生，结算是在保全结果，不重新授权发送。
- 普通独立回执、无串行队列根的历史回执不触发这条串行保护，保持原有回放语义。

## 真实入口见证

`apps/desktop/test/serial-queue-commit-binding.test.ts` 新增真实账本路径测试。它验证保留中的真实队列项可以派发和结算，移除队列项后同一 prepared 请求在派发或结算前被拒绝，且没有原生写。现有真实 provider fixture 继续覆盖提交成功、COMMIT 失败保留票和一次性票消费。

修轮追加无根、无标记、错归属三组独立断言，删除对应保护条件时各自转红。

## #1237 修轮

- 带 `serialQueueBound` 但没有物理队列根：拒绝派发
- 不带该标记的普通 Devin、DSH、AGY 回执：不进入串行归属闸
- 带标记但队列项请求号或设备不匹配：拒绝派发

三种变异分别移除根拒绝、标记分流和错归属比较后均转红。真实串行绑定套件现为 20/20。
设备专门反向见证使用正确 requestId、仅替换 deviceId，拒绝原因保持统一的 `request-id-reused-with-different-input` 安全分类。删除 deviceId 比较后该用例转红，证明它到达了设备归属比较点。

本片局限在 D2 受保护根与通用回执的物理归属接缝。D3 的卡片摘要仍未获得主动作或派送许可，生产写端总切换仍受 D4 总验约束。

## 验证

- `pnpm --filter @agentkib/desktop exec vitest run test/serial-queue-commit-binding.test.ts --reporter=dot`：20/20
- 相邻回归：`serial-session-queue.test.ts`、`control-receipt-transaction-shapes.test.ts`、`managed-ledger-io.test.ts`：通过
- `pnpm typecheck`：backend、desktop、web 通过
- `oxfmt`：改动文件通过
- `git diff --check`：通过
