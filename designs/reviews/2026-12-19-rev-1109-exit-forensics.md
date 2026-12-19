# #1109 退出结算 forensic 复核

## 结论

这个测试要锁住的核心不变量是：**真实 ACP 子进程被杀且其进程组已经得到正面退出证明后，同一租约必须结清为 `retired`，登录占用必须释放，随后同一 owner 才能以新 epoch 建立替代连接。** 该不变量与 fail-closed 安全契约可以同时满足。不能满足的是“只收到子进程 `exit` 事件就立即结清”，因为 macOS 上 detached 进程组的其他后代仍可能存在。

## 测试逐行语义

`apps/desktop/test/acp-native-launch.test.ts` 的用例首先用真实 `spawnVerifiedAcp` 启动一个本地 Node ACP 替身，仍使用真实进程组、SQLite 租约和登录锁。第一次连接后，它断言 `hasClients()` 为真，然后对根进程调用 `SIGKILL`，等待根 `exit` 事件。此时测试要求宿主继续等待，直到 SQLite 行变为 `retired` 且登录 gate 没有客户端。接着它发放第二次签名许可，连接同一 owner，要求 epoch 加一并能发送新 prompt。最后检查一条完整阶段诊断链。

因此它要求的是“组退出确证后的自动结算”，不是“exit 事件后的即时结算”。测试没有要求杀邻居，也没有要求在组仍存活时释放锁。

## 实现对应关系

- ACP 的 `afterExit` 路径在 `antigravity-acp.ts:416–425` 收到 child close 后调用 `confirmGroupExit`。Unix 下它以 `process.kill(-pid, 0)` 观察整个进程组，`ESRCH` 才调用 afterExit。macOS 共享组还允许短暂 `EPERM`，并继续探测。
- 共享宿主在 `shared-process-host.ts:103–114` 将 `afterExit` 绑定到 `lifecycle.onExit`。这一步是必要的，避免把 child close 当作组已退出。
- 共享 owner 在 `shared-process.ts:707–765` 的 `settleExit` 里写退役、释放登录锁和文件锁。若退役写失败或身份核验失败，保持 `uncertain` 并重试。
- 当前剩余风险是 `confirmGroupExit` 的成功回调与租约读取之间仍有时序窗口。若期间租约/锁身份变化，`settleExit` 必须失败并保持保护，而不能为满足测试强行退役。

## 失败证据

GitHub CI run `50451816240` 的 macOS job 明确显示：30 个文件中 1803 项只有 `test/acp-native-launch.test.ts` 这一项失败，失败发生在 `shared-process.ts:953` 的替代连接 `owner.connect`，不是子进程启动或初次握手失败。该 job 同时通过了 `antigravity-shared-process.test.ts` 的 37 项、登录锁测试 48 项及进程树测试 9 项。说明失败集中在真实 Node 子进程退出后的替代连接时序。

同一 run 的格式失败是独立问题。`oxfmt --check` 只报告 `packages/backend/src/agents/antigravity/shared-process.ts`，其余构建、类型检查和桌面两个 shard 均通过。该文件在本 PR 中新增了生命周期字段、回调和阶段诊断，格式化没有改变语义。

本地完整 macOS 文件集也复现了同一失败，定向 shared-process 合成夹具则通过。合成夹具直接控制 `groupGone/inspect`，不能覆盖真实 macOS 的 child close、组退出探测和替代 spawn 之间的调度顺序。这是环境时序差异的证据，但不是把失败归为环境的理由，因为真实测试验证的正是这条平台边界。

## 判定

1. **测试不变量合理。** 若组已被 `confirmGroupExit` 证实不存在，释放租约和登录锁是安全的，且可以支持替代连接。
2. **fail-closed 仍必须优先。** 组未证实退出、租约身份变化、文件锁身份变化或退役写失败时，必须保持 active/uncertain 并拒绝替代连接。不能修改断言去接受 active，也不能把 `exit` 事件直接视作组退出。
3. **可同时满足。** 正确实现应让 `afterExit` 只在组退出证实后进入一次性结算，结算在同一持锁上下文中重新核验租约和锁身份，成功后才释放登录锁。该提交的 `afterExit` 接线已经朝此方向修正，但 macOS 真实替代连接仍需继续定位，当前不能宣布已解决。

## 小项

- CI 格式腿红仅为 `shared-process.ts` 的 oxfmt 格式问题。
- 之前 CI 中 Desktop 2/2 和 macOS 的失败不是测试全量覆盖不足，当前 head 的最新 run 中两个 desktop shard 已通过，macOS 只剩该真实退出替代连接用例。
