# AGY submitted intent snapshot 侦察结论

日期：2026-12-29  
范围：Antigravity 生产 prompt 提交链、unknown-preservation 接线、#1266 SessionReader 绑定范围  
性质：只读侦察，不修改产品代码

## 结论

AGY 生产链**没有**持久化的 `submitted_intent_snapshot`。

现有实现持久化了命令认领、请求指纹、阶段、设备、运行代、工作区、物理库和部分租约/原生身份证据，也会在 unknown 后写入未知状态标记。这些事实足以做请求归属和 fail-closed 判断，不能还原本次提交前冻结的正文、附件引用、历史引用或完整发送选项。

这不是“已有快照但 AGY 没接线”的单纯接线问题。unknown 规范要求的快照载体在 AGY 现有账本中不存在。当前状态是规格的 unknown 标记、读侧拒写和投影部分已经实施，`submitted_intent_snapshot` 这一核心保全对象尚未实施。

## 1. AGY 提交链逐点取证

### 1.1 普通 managed prompt

真实控制入口在 `packages/backend/src/agents/antigravity/session-provider.ts`。

- `#executeControl` 先回放请求，再准备目标，随后在 `:1211` 调用 `claimAntigravityControl(this.host, request, fingerprint, record)`。
- 生产写前边界在 `:1263-1278` 的 `beforeDispatch`。这里复核绑定、设备/物理来源和运行代，调用 `observeFinalSendRoot`，然后将命令置为 dispatched。
- prompt 内容在 `:1302-1306` 由 `prepareAcpPrompt(this.host, request, queued)` 读取 `request.input` 或 `request.text`，并在 `:1308-1333` 传入 `record.runner.send`。这一段没有向 ledger、独立表或文件写入正文快照。
- `send` 的 ACP 回调只把 `requestId`、accepted promise、队列引用和 terminal 回调交给 runner，位置在 `:1316-1332`。它没有带持久化正文的快照句柄。

认领适配器在 `packages/backend/src/agents/antigravity/control-command.ts:91-117` 构造的 evidence 只有：

- operation
- workspaceId
- runtimeBootId
- expectedRevision
- turnId
- approvalId 的 nativeRequestId
- executionMode
- AGY lease/native identity
- serial queue 标记及可选 `historyInputHash`

这里没有 `text`、附件内容、附件版本集合或历史引用集合。`historyInputHash` 是摘要，不能替代原始意图快照。

### 1.2 创会 prompt

创会链同样没有快照，只保存创会请求和首写身份。

- `session-provider.ts:364` 调用 `claimAntigravityCreate`。
- `create-first-write.ts:68-89` 将 synthetic claim 写入 `managed_commands`。初始 evidence 只有 operation、workspaceId、runtimeBootId、executionMode 和 claimedAt。
- `session-provider.ts:476-500` 将 `request.prompt` 交给 runner。首写回调只做 `observeCreateRoot`、`claim.dispatch(record)` 和 terminal 记录，没有保存 prompt 正文。
- `create-first-write.ts:193-252` 在首写后把 nativeId、AGY lease 和 `cliDatabaseIdentity` 合并进 evidence。
- `create-first-write.ts:288-366` 将 claim 更新为 resolved，并在同一事务写 `managed_session_origins`。该正本包含真实 session/native/device/workspace/runtime/CLI identity/request fingerprint/claim 关联，位置 `:350-364`。它是创会身份正本，不是正文快照。

创会结果构造在 `create-first-write.ts:45-62`，包含 accepted、completed、requestId、deviceId、workspaceId、requestFingerprint、runtimeBootId、executionMode 和 controlOutcome，可选 extra。没有正文、附件或历史引用字段。

### 1.3 terminal 观察和结算

`packages/backend/src/agents/antigravity/prompt-terminal.ts:33-185` 的 `recordAntigravityPromptTerminal`：

- 读取 claim evidence 和当前 managed binding/lease
- 在 `:138-167` 更新同一 `managed_commands` 行的 `agyPromptTerminal` 与 `cliDatabaseIdentity`
- 只写 terminal 的 rpcId、outcome、at

它不会写入原始 prompt，也不会创建提交意图快照。

## 2. 实际持久化位置和缺口

### 2.1 `managed_commands`

`packages/backend/src/managed-ledger.ts:161-176` 创建/迁移的命令表包含 request_id、session_id、fingerprint、phase、result、evidence、device_id、claim_version 和 prune_after。`claimManagedCommand` 在 `:695-736` 事务内登记 claim，但 evidence 是身份和阶段证据容器，不是正文快照。

`unknown-preservation-spec` 对当前表的核对也明确写出：

- `designs/architecture/2026-12-27-unknown-preservation-spec.md:263-271` 将 `managed_commands` 定义为一次 claim、一个最终 result 和一份 evidence JSON。
- 同一段明确指出 `result/evidence` 是“当前结果/当前证据”，不是追加式回执日志。
- `:284` 指出完整正文 draft 不在 `worker_dispatches` 或 `managed_commands` 的稳定字段中，需要新的持久化字段/记录或另一个已授权正文存储。

因此 ledger 里存在请求身份和摘要，不存在不可变提交正文。

### 2.2 其他候选存储

- `managed_session_origins` 由 `managed-ledger.ts:150-164` 创建，保存创会身份和物理来源，不保存正文。
- `managed_events` 只有 session 级 sequence、event_id 和 event JSON，规格 `unknown-preservation-spec.md:265,288,300` 明确指出没有 requestId 外键、fragment kind、来源和保留语义，不能当作 submitted snapshot。
- `worker_dispatches` 只有派工归属、`body_start`、`body_fingerprint`、状态和拒因。规格 `unknown-preservation-spec.md:266,284` 明确指出没有完整正文和附件引用。
- AGY 物理 conversation DB 的 steps 可以在后续读侧提供 native history，但它没有在提交前保存的 AgentKib intent 载荷，也没有天然的 requestId 绑定。原生正文存在不能证明本次 request 已写入或完成。
- ACP attachment 入口 `packages/backend/src/acp-prompt-attachments.ts:139-167` 校验输入和文件引用，`prepareAcpPrompt` 在发送前读取它们，但这段链没有将正文、附件 id/version、引用集合冻结到持久 ledger。

## 3. unknown-preservation 在 AGY 车道的接线状态

### 已实施的部分

1. `packages/backend/src/orchestration/worker-unknown-preservation.ts:45-76` 的 `preserveWorkerUnknown` 读取已有 `managed_commands.result`，写回 accepted=false、completed=false、controlOutcome=unknown、reason、unknownSince 和 `workerUnknownPreserved=true`。它保留已有 result 字段，不创建正文快照。
2. `:181-226` 的 `reconcileWorkerUnknownStates` 在重启后从 worker_dispatches、managed_commands、managed_bindings、lease 和 managed_events 推导 `preservationState`、`unknownSince`、`observationSequence`。它只重导状态，不生成 intent snapshot。
3. AGY live 读链 `packages/backend/src/agents/antigravity/antigravity-live-read.ts:23-52` 只检查 `managedSessionHasUnknownCommands` 并将状态交给 `antigravityLiveState`。
4. `packages/backend/src/agents/antigravity/control-capabilities.ts:32-45` 对 unknown 返回 `status: outcome-unknown`、`preservationState: unknown-unproven`、`recheckAvailable: true`、`explicitNewIntentAvailable: true`、`sendEnabled:false`、`stopEnabled:false`。这实现了读侧禁写和显式新意图门禁，但没有补造快照。
5. #1266 的桥接记录 `designs/reviews/2026-12-27-c-1266-unknown-preservation-bridge.md:7-12,29,39-41` 明确把当前交付边界限定为 unknown marker、requestId、unknownSince 和重启派生状态。完整 draft/attachment envelope 只在 `managed_commands.result` 已有对应字段时投影，生产写侧尚未产生完整 envelope。

### 未实施的部分

`unknown-preservation-spec` 要求的第 7 节链路是：

- `:182` worker_send 入口冻结正文、附件引用、工作区、目标和发送作用域
- `:183-185` 写入 request/dispatch facts，native frame、receipt 与 settlement 只消费同链证据
- unknown 时保留原稿、原号并返回 preservationRef

AGY 现有生产链只实现了 request claim/evidence 和 unknown result 标记，没有执行“冻结正文、附件引用、选项和发送作用域”的持久化步骤。架构规格本身的字段盘点还将 `submitted_intent_snapshot` 归类为需报批/需存储扩展，见 `unknown-preservation-spec.md:277-291,298-302`。

所以分流结论是：**规格的状态标记和读侧保护已接入 AGY，submitted intent snapshot 这条保全事实没有接入，因为当前产品没有该持久载体。** 0.42.0 面对的是施工问题，后续才是证明/验收补证问题。

## 4. 与 #1266 SessionReader 的绑定范围对照

### #1266 绑定的是投影消费，不是提交写入

`packages/session-ui/src/conversation/sessions/session-reader.tsx:740-785` 的真实绑定逻辑是：

1. 从当前 `selected` 会话的 send outcomes 收集 `currentSendRequestIds`。
2. 只在 AGY ACP provider 且 supportTier 未知或 shallow 时，从历史 page 的 `worker_dispatch` 中筛选 `direction=sent`、`operation=send`、`status=unknown` 且带 preservationState 的派工卡。
3. 用 dispatch.requestId 与当前会话的 send requestId 精确匹配。没有当前 requestId 时，仅允许唯一一个候选。
4. 将匹配的 dispatch 或 live projection 交给 `toUnknownPreservationProjection`，位置 `session-reader.tsx:776-785`。

这条绑定范围回答的是“当前 SessionReader 是否展示某个已存在的 unknown 投影”。它不创建 `managed_commands` 行，不冻结正文，也不证明 dispatch 卡的内容来自 AGY 提交入口。

### #1266 已记录的 AGY 缺口

`designs/reviews/2026-12-27-rev-1266.md:17-41` 已明确：

- AGY live read 只检查 unknown 并返回通用 `outcome-unknown`
- live 返回没有 preservationState、draftProjection、来源或原始 requestId
- SessionReader 的回退投影只能贴 `unknown-unproven` 标签
- `session-reader.tsx` 还可能使用当前 message/historyReferences，不能把它们当作原始提交稿

因此 #1266 的 SessionReader 绑定不能反向证明 submitted intent snapshot 存在。它的输入契约是“已有 worker_dispatch/live preservation projection”，而 AGY 当前写侧只产生 unknown marker 和 request/时间事实。

## 5. 发布分流结论

| 问题 | 事实结论 |
| --- | --- |
| AGY 是否有 submitted intent snapshot | 没有。没有 ledger 列、独立表或 AGY 物理文件承载不可变正文/附件/选项快照 |
| 已有的持久事实 | managed_commands claim/result/evidence、request fingerprint、身份/lease/物理库证据、unknownSince/preservationState |
| unknown-preservation 是否完全未实施 | 不是。unknown 标记、重启重导、AGY live fail-closed 和 #1266 只读投影已经实施 |
| unknown-preservation 是否已完成 AGY 快照接线 | 没有。写前冻结原始意图的环节缺失，投影只能消费已有字段 |
| #1266 SessionReader 覆盖范围 | 按 selected session + requestId 消费 worker_dispatch/live projection。它不覆盖 AGY prompt 提交和持久快照写入 |
| 0.42.0 分流 | 施工问题优先。需要先批准并实现最小持久快照/等价存储，再补 proof 证据。不能把 request fingerprint、原生 steps 或当前输入框当快照 |

## 6. 关键证据索引

- 普通 AGY claim/dispatch/send：`packages/backend/src/agents/antigravity/session-provider.ts:1189-1334`
- AGY control claim 字段：`packages/backend/src/agents/antigravity/control-command.ts:91-117`
- AGY create claim 与首写：`packages/backend/src/agents/antigravity/create-first-write.ts:68-154,193-252`
- AGY create settlement/origin：`packages/backend/src/agents/antigravity/create-first-write.ts:288-366`
- prompt terminal 仅写 terminal evidence：`packages/backend/src/agents/antigravity/prompt-terminal.ts:33-185`
- managed_commands schema/claim：`packages/backend/src/managed-ledger.ts:150-176,695-736`
- unknown 记录与重启重导：`packages/backend/src/orchestration/worker-unknown-preservation.ts:45-76,181-226`
- AGY live unknown：`packages/backend/src/agents/antigravity/antigravity-live-read.ts:23-52`
- AGY unknown capability projection：`packages/backend/src/agents/antigravity/control-capabilities.ts:32-45`
- #1266 SessionReader 绑定：`packages/session-ui/src/conversation/sessions/session-reader.tsx:740-805`
- #1266 已知写侧边界：`designs/reviews/2026-12-27-c-1266-unknown-preservation-bridge.md:7-12,29,39-41`
- unknown 规范持久化盘点：`designs/architecture/2026-12-27-unknown-preservation-spec.md:178-208,260-302`
