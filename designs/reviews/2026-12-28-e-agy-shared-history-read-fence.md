# AGY 共享历史独立只读路径施工记录

状态：进行中，产品实现与本地验证已完成，待独立验收复跑。

## 根因分型

彩排中 `owner` 退出后，物理账本、共享槽摘要库、轨迹库和草稿仍在，但历史读取连续 11 次、10 秒后仍为 `history-read-failed`。这不是在飞草稿需要更长 lease 窗口。生产旧路径在 `shared-process.ts:386-412` 进入 `#readHistory`，随后 `shared-process.ts:795-812` 因没有当前连接调用 `#connection` 和启动流程，读取本身被绑定到已退出的 ACP owner。`shared-process.ts:414-452` 最终还会执行 `session/load` 与 `session/close`。杀进程前有真实草稿和 `managed_commands` 受理记录，杀进程后 `managed_shared_slot_leases.state=retired`，因此这是读入口错误选择 owner 回放，不是草稿保留失败。

## 实施

- 新增 `packages/backend/src/agents/antigravity/shared-local-history.ts`。它从受管 shared slot 的 `conversation_summaries.db` 和 `<nativeId>.db/steps` 只读事务读取已提交轨迹，使用 immutable SQLite URI、`PRAGMA query_only`、文件身份前后核对，不创建 owner、不取得写票、不发送 ACP 帧。
- `packages/backend/src/agents/antigravity/history-reader.ts` 只在绑定工作区、slot、binding host 与持久 lease 完全匹配且 lease 已 `retired` 时选择该路径。active/closing/缺失/错配仍走既有受保护路径或 fail-closed，不能借历史读取启动新 owner。
- 共享轨迹库的真实 schema 是 `steps(idx, step_type, step_payload)`，不是默认 App/IDE 的 `conversations_fts`。读取器只投影可验证的用户/助手文本，无法解码或物理身份不稳定时拒读。
- `antigravity-local-store.ts` 的普通 App/IDE 读取接口保持原 surface，不把 shared slot 的 SQLite schema 混入普通本地库。

## 真实生产入口证据

D4 runtime worktree `89e9f5b8b` 通过正式 `TypeScriptBackend → WebReadRequests → SessionReaders.events` 入口运行共享 owner 彩排。证据目录为主仓正典路径
`designs/release/agy-shallow-acceptance-evidence/2026-12-28-dress-rehearsal-19-shared-owner/`。

摘录如下。

```text
production-driver test: 1 passed
projection_read=true
projection_retry_read=false
projection_attempts=1
projection_wait_ms=0
draft_present=true
write_after_kill.accepted=false
write_after_kill_native_frame_count=0
transport_native_frame_count=1
d4_native_frame_count=1
frame_counts_match=true
ledger_phase=resolved
```

这次运行的唯一 ACP prompt 帧属于杀进程前的 preserve 请求。杀进程后的本地读取没有新增 owner、ACP 帧或账本写入。`reject` 阶段仍返回 `session-open-elsewhere`，`native_frame_count=0`，说明物理库替换的写门没有被历史读取路径削弱。

## 变异与边界

将 `history-reader.ts` 的本地分支替换为原 ACP `shared().events/document` 后，同一生产驱动的 preserve 阶段重新回到 `history-read-failed`。恢复本地分支后，首次读取在 lease 结算期得到 `session-busy`，第二次生产重读成功，实际为 2 次尝试、等待 1 秒。这是本地读的生产调用点变异，不是 helper 直测。

物理库、工作区、slot、binding host 或 lease 无法互证时，`AntigravitySharedLocalHistory` 不返回普通历史。active/closing owner 不走本地路径作为实时替代。写动作仍由原 `session-provider`/managed writer 闸控制，本片没有放宽发送、恢复、设置、审批、停止或自动重发资格。

## 尚待独立验收

验收 owner 需要在相同 D4 生产入口复跑，并核对以下停止线。

1. 删除本地读取接线后 preserve 变为 `history-read-failed`。
2. owner 死亡后本地读取不新增进程、ACP 帧、lease/账本行。
3. 物理库替换、工作区错配、WAL/SHM 不完整和 active/closing lease 均 fail-closed。
4. 在飞死亡后的普通写仍被拒绝，原稿和未知状态保留。

## 变异红证据

在 D4 同一生产入口临时移除 `createAntigravityHistoryReader` 的 shared-slot 本地分支，证据目录 `2026-12-28-dress-rehearsal-18-mutation-remove-local/` 的 preserve 记录为：

```text
projection_read=false
projection_attempts=11
projection_error=..."history-read-failed"...
draft_present=true
```

恢复生产接线后，目录 `2026-12-28-dress-rehearsal-19-shared-owner/` 的同阶段记录为：

```text
projection_read=true
projection_retry_read=true
projection_attempts=2
projection_wait_ms=1000
draft_present=true
transport_native_frame_count=1
d4_native_frame_count=1
frame_counts_match=true
ledger_phase=resolved
```

同一 preserve 格的写保护断言为：

```text
write_after_kill.accepted=false
write_after_kill.controlOutcome=not-dispatched
write_after_kill.reason=stale-or-disabled-control
write_after_kill_native_frame_count=0
```

这证明本地历史读取没有把死亡后的未知写转换成新的写资格。

旧格式/无 `steps` 轨迹不会被猜测为可读，直接保持受控拒绝，避免把历史兼容夹具误当作共享物理证据。

## 机械验收表

| 格 | 生产接线 | 删除接线时的逐字结果 | 恢复接线时的逐字结果 |
| --- | --- | --- | --- |
| owner 死亡后的 shared events | `history-reader.ts:events` → `AntigravitySharedLocalHistory.events` → `steps` SQLite | `projection_read=false`, `projection_attempts=11`, `history-read-failed` | `projection_read=true`, `projection_attempts=1` |
| 写保护 | 同一 D4 preserve 格 → `managedControl(send)` | `accepted=false`, `controlOutcome=not-dispatched`, `write_after_kill_native_frame_count=0` | 同上，读路径没有增加写资格 |
| 缺 `steps` 表 | 同一生产读入口的 shared local reader | `session-history-invalid`，无普通正文 | 正常 `steps` 表时返回已验证事件 |
| WAL/SHM 变化 | `safeTrajectoryFile` 物理源检查 | `session-history-source-changing`，无 owner/ACP 帧 | 无 sidecar 时继续只读事务 |

上述红绿对照均来自真实入口或其生产读取器回归，不是直接调用内部解析 helper。完整证据目录在 `designs/release/agy-shallow-acceptance-evidence/`。

## #1282 修轮复现与修复

审查首跑逐字失败为 `history-reader.ts` 在 `lease.state !== "retired"`、`supports() === false` 时调用 `shared().events/document`。该路径进入 `shared-history.ts` 的 ACP `session/load`/`session/close` 回放。已改为：

- active lease 仅保留已有 live owner 的实时回放。
- retired lease 才允许独立本地读。
- closing、intent、缺 lease、缺 `steps`、WAL/SHM/journal 不稳定、物理身份不一致均直接返回 `control-outcome-unconfirmed` 或来源错误，零 ACP fallback。

新增生产宿主回归 `apps/desktop/test/antigravity-shared-worker-host.test.ts`，从 `SessionReaders.events` 驱动退休槽缺 `steps` 格，断言无新增帧、无新 owner。局部输出为：

```text
Tests 6 passed
```

物理身份 token 现在由 `proveSharedWorkspace()` 返回并传入最终 `readTrajectory()`。轨迹文件和 shared-slot 根在读取前后均复核 `dev:ino` 与 stat，替换槽或目标库会返回 `session-history-source-changed`。

## 与旧 fixture 的边界

重基后的完整 `antigravity-shared-worker-host` 套件仍有 26 个红格，复现签名集中在旧 fixture 以空 SQLite/FTS 投影代表 shared trajectory，并期待 retired、缺 `steps` 或来源不稳定时继续发 `session/load`。这正是本轮审查擒出的危险回退，不能通过恢复 ACP fallback 消红。新生产语义要求这些格 `control-outcome-unconfirmed`、零新增 owner、零 ACP 帧。真实 `steps` 物理库格和 fail-closed 负向格已分别在 `antigravity-shared-local-history.test.ts` 与生产入口回归中通过。
