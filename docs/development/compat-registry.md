# 兼容代码登记表

新增兼容、旧版适配或兜底分支时，在同一个 PR 登记代码位置、保留原因、支持版本和可核验的删除条件。一个分支一条。发版时核对到期条目，删除分支后同步移除登记。已有基线随触及的代码逐步补录。

在手机 App 发布到 TestFlight 前，手机端以 0.35.0 及以上主机为兼容范围。只为更早主机服务的分支标为可删，并在删除前核对 0.35.0 的契约。远程 Web 有外部用户，Web 与主机之间的现有兼容照常保留。桌面旧数据格式的迁移保留至 0.38.0（含），移除前核对从受支持版本升级的数据。

## Tracked branches

CI 读取下表。每条记录写在一行，前两列用反引号包裹仓库相对路径和源码中对应的标识符或注释片段。注释片段须包含用于识别分支的文字，例如 `legacy`、`compat` 或 `fallback`。单元格内避免使用竖线。

| 代码位置 | 标识符或注释片段 | 保留原因 | 支持版本 | 删除条件 |
| --- | --- | --- | --- | --- |
| `packages/runtime-protocol/src/session-catalog.ts` | `Compatibility: Absent scan hints keep the existing incomplete notice.` | 目录既有 `incompleteSources` 条目可增 `progressOnly: true`，仅影响可用目录的提示。旧客户端忽略该键，仍按旧规则保留目录行。旧宿主、真实失败和无范围截断均不提供该提示证据。 | 未提供该字段的受支持宿主，含 0.37.7；仍受支持的旧桌面、Web 和手机客户端。 | 受支持宿主均提供扫描覆盖提示后，重核无范围截断与缺键夹具，再评估旧宿主分支。 |
| `packages/backend/src/orchestration-registry.ts` | `Compatibility: An old host applied its default limit as a hard pause.` | 升级后解除默认 25 轮留下的自动暂停，自设上限与人工暂停仍保留。新记录的轮次提醒、职责送达与最后派活信息是可选 JSON 键，旧宿主仍可读取。 | 0.37.6 及更早宿主写出的委派记录。 | 按 U45 保留至 0.38.0（含），且受支持的升级、回退来源都不会再留下默认轮次暂停。 |
| `packages/backend/src/orchestration-registry.ts` | `Compatibility: Older hosts preserve the optional continuation claim in the lane JSON.` | `lane.continuationClaim` 是可选 JSON 键，与原任务表的续发来源在同一事务中查重并写入。旧记录缺键可读，0.37.6 读取和写回通道时保留该键，账本结构不变。 | 0.37.6 及更早宿主共用的委派记录和托管账本。 | 按 U45 保留至 0.38.0（含），再核对受支持的升级、降级及数据保留范围。 |
| `packages/backend/src/report-delivery.ts` | `Compatibility: Older hosts ignore the optional delivery deadline and send the batch immediately.` | 常规汇报的可选 `notBefore` 在既有待投递项里。降级时旧宿主会立即发送已有批次，保留批次 ID 和原去重键。 | 支持协作闭环的宿主降级到不识别汇报窗口的版本。 | 支持范围内的宿主均理解可选期限后移除说明。 |
| `packages/backend/src/orchestration-registry.ts` | `legacyUnconfirmedReports` | 来源离队后，无分段的未尝试批次按原报告 ID 记录 `retained` 和路由阶段的授权变化原因，原文留在本机，主控收到无原文说明。结果未确认的留档由确认阶段的记录区分；正文数组与记录无法逐项对齐，对外展示和移交只用结清记录。 | 0.35.0 起可写入仅有正文和来源通道的批次，含从不支持分段的宿主升级或回退后留下的账本。 | 按 U45 至少保留至 0.38.0（含），且已确认受支持的升级和回退来源不再留下无分段批次或未确认汇报。 |
| `packages/backend/src/orchestration/deleted-leads.ts` | `Compatibility: Older delete receipts have no lead generation and cannot prove which role ended.` | 删除回执的 `evidence.projectAgentLeadCreatedAt` 是可选字段，记录删除认领时的主控设置时间。自动补做释放要求字段与当前主控匹配，且有明确成功的删除回执。旧回执仍可重放，缺字段时保留主控。旧宿主忽略新字段。 | 0.37.7 及以前宿主写出的托管删除回执。 | 按 U45 保留至 0.38.0（含），再核对仍可重放的历史回执。 |
| `packages/backend/src/orchestration/deleted-leads.ts` | `Compatibility: Successful Codex deletes can omit the control outcome.` | 同会话、请求号和主控代次的已结删除回执明确标记 `accepted`、`completed`、`deleted` 时，容许省略 `controlOutcome`。显式未知、未派发或空值不成立。 | 省略 `controlOutcome` 的 Codex 托管删除成功回执，以及 Claude 确认删除同一会话时顺带结清的早期未确认删除回执。 | 写入方均显式保存删除结果，且支持的升级范围已无可能待补释放的省略字段回执。 |
| `packages/backend/src/orchestration/deleted-leads.ts` | `Compatibility: A host that has not stored any user todos can recover the lead without this table.` | 确认删除并补做释放时，同一事务标记待办来源已删。待办表尚未创建时照常释放主控。 | P13 之前的账本，以及尚未写入待办的新账本。 | 所有受支持账本均在补释放之前建好待办表后移除。 |
| `packages/backend/src/worker-review/state.ts` | `Compatibility: A quota hold can predate its persisted start time.` | 旧协作闭环已暂挂但缺计时锚点时，沿用最近推进时间。新记录只加可选 JSON 键。降级宿主可读，会按当时的结束和超时规则处理活跃闭环。 | 0.37.9 之前已支持协作闭环的宿主所写台账。 | 支持范围内留下的暂挂记录均已写明开始时间后移除旧锚点读法。 |
| `packages/web-client/src/task-summary.ts` | `Compatibility: Older hosts omit user todos.` | 缺字段表示宿主没有待办功能，空数组和 0 表示已启用但无待处理条目。旧客户端继续读取原六组。 | 0.37.8 及以前宿主，以及尚不识别独立待办分组的旧客户端。 | 旧宿主不再受支持且确认所有客户端都能接受独立分组后，再评估是否可改成必填。 |
| `packages/backend/src/orchestration/user-todo-store.ts` | `Compatibility: A ledger written by an older host might not have the user todo table.` | 主机账本没有待办表时读空，第一次写入再建表。旧宿主忽略新表。 | 0.37.8 及以前宿主创建的账本。 | 打开账本时保证建表且升级、回退往返已验证。 |
| `packages/backend/src/orchestration/user-todo-service.ts` | `Compatibility: Older blocking todos have no notice marker.` | 编辑无标记的旧阻塞待办时保存已提醒状态，避免降为普通、重启、再升为阻塞时重复提醒。标记仅用于宿主提醒去重。 | 写入阻塞待办时未记录 `blockingNoticeIssued` 的 P13 宿主所留账本。 | 按 U45 至少保留至 0.38.0（含），并核实受支持的升级和回退路径已无缺标记的旧阻塞条目。 |
| `packages/backend/src/agents/antigravity/antigravity-history.ts` | `A fallback starts a local snapshot. Keep its cursor bound to that source.` | ACP 历史不可读时，旧 ACP 会话 ID 仍可打开同工作区的 App／IDE 本地历史，旧游标保持原来源。 | 保存了原始 ACP 会话 ID 的索引及本地 App／IDE 记录。 | 受支持版本均采用统一会话键，且分页保存了读源和归属后，移除此跨来源兼容。 |
| `packages/backend/src/agents/devin/devin-role-login.ts` | `Legacy builds before the shared ACP daemon accepted plain` | 旧 Devin 沿用 `devin acp`，新版明确使用独立进程。 | Devin 3000.14 和 3000.15 | 最低受支持的 Devin 提供显式独立进程模式时移除。 |
| `apps/desktop/src/core/query-client.ts` | `fallbackQueryClient` | 保留在主应用 QueryClientProvider 外独立渲染的桌面入口所用的共享查询客户端。 | 仍可独立挂载的桌面入口及其夹具。 | 确认所有入口均由 QueryClientProvider 包裹后移除。 |
| `apps/desktop/electron/main/web/disabled-session-providers.ts` | `Compatibility: Older runtimes have no provider policy request.` | 保留旧运行时的启动能力投影。临时读失败期间保留最近一次策略。 | 共享运行时尚未支持 `agents.providerPolicy` 的构建。 | 所有仍受支持的运行时都支持读取策略后移除旧方法兼容，保留暂时失败时的已读策略。 |
| `packages/backend/src/sessions/provider-policy-work.ts` | `Matches structured attribution, with the old generated envelope as a conservative fallback.` | 停用 Provider 时保留早期汇报的原批次。缺少结构化来源时按生成标题辨认对应 Provider。 | 旧桌面汇报记录至 0.38.0（含） | 确认保留的待发汇报都带结构化来源后移除。 |
| `packages/backend/src/sessions/provider-policy-work.ts` | `legacyUnconfirmedReports` | 隔离激活前尝试过的退出汇报。没有可核对的报告 ID 时保留未确认文本。 | 0.37.4 及更早的退出汇报 | 支持的升级来源均带持久报告 ID 后移除。 |
| `apps/desktop/test/orchestration.test.ts` | `legacyUnconfirmedReports` | 校验激活暂停时保留可能已投递的旧汇报，以及已核实未派发的汇报可以显式恢复。 | 0.37.4 及更早的汇报 | 旧汇报迁移移除后，删除对应回归。 |
| `packages/backend/src/sessions/managed-receipt-retention.ts` | `Legacy acknowledgements can omit the outcome field and carry only the accepted boolean.` | 旧回执未带 `controlOutcome` 时，按明确的 `accepted` 或 `reconciled` 字段判断是否已结清，使旧回执也能裁剪载荷并保留重放结论。 | 桌面旧数据迁移至 0.38.0（含） | 受支持的升级起点均写入 `controlOutcome`，且已检查旧存量的保留期和裁剪结果。 |
| `packages/backend/src/sessions/managed-receipt-retention.ts` | `Compatibility: triggers assign receipt deadlines for older writers.` | 回退后的旧版可照常结清回执，由 SQLite 触发器补写 `prune_after`；迁移前缺少可靠结清时间的存量从清理器首次检查起计时。 | 桌面升级及回退至 0.38.0（含） | 所有受支持的写入方自行保存期限，且回退往返和存量夹具确认不再依赖触发器或首次检查补期限。 |
| `apps/desktop/test/user-todo-routes.test.ts` | `legacyCodex` | 待办 LAN 授权夹具使用现行路由上下文，覆盖汇总、档案和写入。 | 仍包含旧 Codex 入口标记的路由上下文。 | 移除路由字段时同步删除夹具字段。 |
| `apps/desktop/test/user-todo-routes.test.ts` | `legacyOperation` | 待办 LAN 写路由夹具按通用入口构造 POST 上下文。 | 仍包含旧 Codex 操作标记的 POST 上下文。 | 移除路由字段时同步删除夹具字段。 |
| `apps/desktop/test/antigravity-permission-catalog.test.ts` | `legacyCodex` | 按宿主现行的 Provider 设置入口核对原生档位校验和完全访问门槛。 | 共存的旧 Codex 路由与 Provider 路由 | 删除旧路由标记时更新夹具。 |
| `packages/backend/src/agents/claude/claude-host-state.ts` | `Legacy queue readers accept this optional field on version 1 records.` | `editedByDeviceId` 仅在编辑后写入，v1 旧行照常读取；旧版忽略该字段。原排队方继续用于撤回、汇报和原凭据核对。 | 桌面旧数据读写至 0.38.0（含） | 受支持的回退目标均识别该字段，且用含缺字段旧行的往返夹具验证后，移除旧读端兼容登记。 |
| `packages/backend/src/agents/claude/claude-goal-usage.ts` | `Legacy terminal usage was already included in tokensUsed. Unknown outcomes were not.` | 保留旧宿主状态里已计入预算的轮次，升级时不重复计数。 | 旧数据迁移至 0.38.0（含） | 所有支持的升级起点均写入 `usageAccounted` 且存量数据完成迁移后移除。 |
| `apps/desktop/src/features/mcp/McpManagementPanel.tsx` | `Legacy backends only report the count.` | 旧后台只报告无法读取的服务数量，保留原有汇总状态。带条目身份的回包在各行显示状态和可用操作。 | 能与新桌面连接并返回服务计数的旧本机后台 | 所有仍可连接的后台都返回坏条目身份后，删除旧计数的界面回退。 |
| `packages/backend/src/agents/claude/claude-bridge-reports.ts` | `Compatibility: Older hosts acknowledged a report when taking it over.` | 0.37.2 接管时给待发汇报写过终端回执。交还先保存原批次，再删这些回执，恢复终端可领取。 | 0.37.2 与更新宿主轮流读取同一目录。 | 按 U45 保留至 0.38.0（含），并确认受支持的回退目标和保留记录均不会留下接管回执。 |
| `packages/backend/src/agents/claude/claude-writer-cleanup.ts` | `legacyWriterFence` | 启动时持会话锁给缺少证明或本机旧证明作用域失配的写入围栏补记开机摘要。异机、未知版本和作用域匹配的证明保留。符合核对条件的围栏由后台沿用现有核验。 | 早于 0.37.7 或尚未记录开机标识的 0.37.7 托管记录 | 按 U45 保留至 0.38.0（含），再确认受支持的升级起点都为写入围栏保存了可读证明。 |
| `packages/backend/src/agents/claude/claude-managed-record.ts` | `Compatibility: Older hosts ignore the catalog-only dismissal marker.` | 缺失原生历史的会话可归档目录行。托管记录仅增可选 `catalogDismissed`，保留原请求和执行围栏，原生转录恢复后清除标记。0.37.4 回退仍能解析记录，列表可能再次显示该条。 | 向 0.37.4 回退的磁盘格式与未识别缺失历史原因码的客户端 | 不再支持旧主机后重核落盘格式。客户端只在宿主公布 `features.archive` 时使用既有归档动作。 |
| `packages/backend/src/agents/claude/claude-terminal-return-evidence.ts` | `Compatibility: Released records predating terminalReturn need durable evidence.` | 旧托管记录没有终端接回标记。读取同一会话的持久回执判断交还途径或交还后的终端派发，证据不足时保留已交还。 | v0.37.2 及以前写出的托管记录。 | 按 U45 保留至 0.38.0（含），确认仍支持的升级起点不会留下无标记的交还记录后移除。 |
| `apps/desktop/src/features/sessions/session-view-store.ts` | `Scrub legacy sidebar preferences containing remote record IDs.` | 启动时从会话目录顺序和 Lead 折叠状态中擦除已落盘的远程 ID，保留本机偏好。 | 桌面旧数据升级至 0.38.0（含） | 0.38.0 之后，确认受支持的升级起点不会再留下远程记录，才移除启动时的清理写回。保留持久化时的远程 ID 过滤。 |
| `apps/desktop/electron/main/web/session-scope-rollout.ts` | `Local operator setting shared by both web services. Missing or invalid settings keep legacy reads.` | 主机本机设置控制五条 GET 是否使用后台范围证明。缺少开关或运行时未声明能力，使用原来的逐路核权。已选带声明的路由拒绝后不重试旧路。 | 从 6-1 发版到范围证明迁移完成，以及仍可共享旧 IPC 后台的构建 | 确认所有受支持的后台都声明 `session-scope-proof` 和 `session-scope-http-refusals`，各开关切换后的真包验收通过，且写入切换至少经过一个正式版本，再删除老路和配置。 |
| `packages/backend/src/orchestration/user-todo-request.ts` | `Compatibility: Only a desktop that verifies source links requests candidates.` | 同机 IPC 可显式请求待办来源候选，由桌面按会话详情核权后再回包。旧调用仍按宿主原有的范围过滤，旧宿主忽略候选开关。 | 仍可共享 Runtime 的 P13 新旧桌面和宿主。 | 最低支持的桌面和宿主均支持候选核权，并核过混合版本各待办出口。 |
| `apps/desktop/electron/main/web/session-read-routes.ts` | `Scoped capability compatibility for paired devices with a workspace allowlist.` | 逐项授权设备的 `GET /managed/capabilities` 和 `GET /codex/capabilities` 统一使用原有核权及回包，范围外的已知 Codex 会话仍返回 HTTP 200 和置灰能力。 | 依赖这一回包显示控件的已配对旧 Web 和手机。 | 最低受支持的 Web 和手机版本均能将能力读取的 403 `workspace_not_authorized` 显示为全部置灰后，切到带声明的读取并移除两道结构测试的例外。若逐项授权档位先退役，一并删除。 |
| `apps/desktop/electron/main/web/session-read-routes.ts` | `legacyReadState` | 保留旧已读授权窗口和拒绝形状。已读更新在写入迁移前沿用旧路径。 | 开关关闭或后台未声明范围证明。已读更新也适用。 | 淘汰旧后台且读取、写入迁移通过真包验收后删除。 |
| `apps/desktop/electron/main/web/session-read-routes.ts` | `legacySessionImage` | 保留旧图片读取的授权窗口和拒绝形状。 | 开关关闭或后台未声明范围证明。 | 淘汰旧后台且图片读取迁移通过真包验收后删除。 |
| `apps/desktop/electron/main/web/routes/device.ts` | `legacyReadState` | 保留旧已读授权窗口和拒绝形状。已读更新在写入迁移前沿用旧路径。 | 开关关闭或后台未声明范围证明。已读更新也适用。 | 淘汰旧后台且读取、写入迁移通过真包验收后删除。 |
| `apps/desktop/electron/main/web/routes/session-reads.ts` | `legacySessionImage` | 保留旧图片读取的授权窗口和拒绝形状。 | 开关关闭或后台未声明范围证明。 | 淘汰旧后台且图片读取迁移通过真包验收后删除。 |
| `apps/desktop/electron/main/web/session-read-scope-routes.test.ts` | `approveLegacyBrowser` | 用旧浏览器配对形状核对回包，包含旧手机依赖的空终止流。 | 仍支持连接的旧配对记录和旧手机 | 确认支持范围内的客户端不再依赖旧流握手后移除该夹具。 |
| `apps/desktop/electron/main/web/push-subscription.test.ts` | `approveLegacyBrowser` | 用逐项授权的旧配对夹具核对主控汇报超时推送的工作区范围，新式只读配对仍覆盖全部已登记工作区。 | 仍支持逐项授权的配对凭据。 | 移除逐项授权配对后，用届时的工作区受限配对验证推送。 |
| `packages/runtime-protocol/src/session-message.ts` | `legacyBytes` | 协商缺失或原生有旧预算时执行同一套字节与字符上限。 | 0.37.x 主机和较小消息预算的通道 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/runtime-protocol/src/session-message.ts` | `legacyCharacters` | 协商缺失或原生有旧预算时执行同一套字节与字符上限。 | 0.37.x 主机和较小消息预算的通道 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/runtime-protocol/src/generated/remote-contract.ts` | `legacyBytes` | 让 TS 和 Dart 从同一契约读取旧主机的限制。 | 0.37.x 和早期主机 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/runtime-protocol/src/generated/remote-contract.ts` | `legacyCharacters` | 让 TS 和 Dart 从同一契约读取旧主机的限制。 | 0.37.x 和早期主机 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/claude-bridge-plugin/hooks/message-limits.generated.js` | `legacyBytes` | 为独立安装的 Claude 插件生成较小消息预算。 | 未协商长消息的主机和插件 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/claude-bridge-plugin/hooks/message-limits.generated.js` | `legacyCharacters` | 为独立安装的 Claude 插件生成较小消息预算。 | 未协商长消息的主机和插件 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/claude-bridge-plugin/hooks/message-input.js` | `legacyBytes` | 旧主机或租约未协商长消息时明确拒绝超限命令。 | 未协商长消息的主机和插件 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/claude-bridge-plugin/hooks/message-input.js` | `legacyCharacters` | 旧主机或租约未协商长消息时明确拒绝超限命令。 | 未协商长消息的主机和插件 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `apps/desktop/test/claude-bridge-runtime.test.ts` | `legacyBytes` | 验证未协商的桥接租约仍限制输入。 | 旧 Claude 桥接插件 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/backend/src/agents/claude/claude-bridge.ts` | `legacyBytes` | 旧桥接租约只接受原来的字符和字节预算。 | 未协商长消息的 Claude 插件 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/backend/src/agents/codex/session-provider.ts` | `legacyBytes` | 跟随 Codex App 的原生 IPC 保留原有文本和帧预算。 | 使用 Codex App IPC 的会话 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/backend/src/agents/codex/codex-native-policy.ts` | `Compatibility: Keep the original refusal for older clients.` | 只为可核实的原生 Auto 策略提供桌面单次确认。证据不足时保留原来的拒绝码。 | 无权限细节的 Codex 转录、旧端和配对端 | 当受支持的 Codex 能稳定证明原写入根和原生互斥，再评估简化。 |
| `packages/backend/src/agents/dsh/session-provider.ts` | `legacyBytes` | 新会话首条消息沿用 DSH 插件提供的较小预算。 | 使用现有 DSH 桥接插件的会话 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `packages/backend/src/agents/dsh/dsh-bridge.ts` | `Legacy plugin releases cached side conversations as roots. An absent row may just be offline.` | 插件 0.8.9 起报告原生明确标为侧边对话的会话 ID 与工作目录，宿主据此剔除旧目录缓存中的匹配条目。旧插件报告省略该字段。 | 从插件 0.8.8 或更早升级的目录缓存，以及同一宿主同时连接的新旧插件。 | 最低支持插件版本达到 0.8.9，并且受支持的升级来源都已核实清理旧缓存后移除。 |
| `packages/web-client/src/message-text.ts` | `REMOTE_LEGACY_CODEX` | 在使用旧 Codex 写路由时仍按已确认的主机预算校验请求。 | 使用旧 Codex 写入口的客户端 | 核对受支持的主机、客户端和原生通道已支持扩展预算后移除。 |
| `apps/desktop/electron/main/web/service-route-inventory.test.ts` | `REMOTE_LEGACY_CODEX` | 路由清单逐项覆盖旧 Codex GET 和 POST 别名。 | 仍使用旧 Codex 别名的客户端。 | 移除协议声明中的别名时同步收紧路由清单。 |
| `apps/desktop/electron/main/web/conversation-transport.ts` | `legacyOperation` | 旧 Codex 写路由用路径中的操作决定消息 JSON 预算，避免依据请求体中的别名放宽其他操作。 | 仍支持旧 Codex POST 的托管 Web 构建 | 删除旧 Codex POST 后，消息预算只核对通用入口的操作字段。 |
| `apps/desktop/electron/main/web/service.test.ts` | `approveLegacyBrowser` | 已授权的旧配对夹具用来验证消息路由的普通控制仍沿用原 JSON 预算。 | 支持旧逐项授权配对的主机 | 移除逐项授权配对后，用当前配对流程验证相同边界。 |
| `apps/desktop/test/claude-web-backend-integration.test.ts` | `approveLegacyBrowser` | 使用发送但无会话管理权限的配对夹具，验证终端退出后可随首发接管。 | 支持逐项授权的旧配对凭据 | 移除逐项授权配对后，改用当时的受限权限夹具。 |
| `apps/desktop/electron/main/web/service.test.ts` | `legacyBytes` | 验证宿主尊重会话声明的旧字节预算。 | 支持较小消息预算的原生通道 | 原生通道全部支持扩展预算后，删除旧预算验证。 |
| `apps/desktop/electron/main/web/service.test.ts` | `legacyCharacters` | 验证较小会话预算仍执行旧字符约束。 | 支持较小消息预算的原生通道 | 原生通道全部支持扩展预算后，删除旧预算验证。 |
| `apps/desktop/electron/main/web/local-claude.test.ts` | `legacyBytes` | 核对桌面原生会话在派发前遵守旧字节预算。 | 支持旧原生消息预算的连接 | 连接切换到扩展预算后移除相应用例。 |
| `apps/desktop/electron/main/web/local-claude.test.ts` | `legacyCharacters` | 核对桌面原生会话在派发前遵守旧字符预算。 | 支持旧原生消息预算的连接 | 连接切换到扩展预算后移除相应用例。 |
| `apps/desktop/test/dsh-bridge.test.ts` | `legacyBytes` | 验证纯文本和带附件的正文共用原生字节预算。 | 使用现有 DSH 桥接插件的会话 | DSH 通道支持扩展预算后更新用例。 |
| `apps/desktop/test/dsh-bridge.test.ts` | `legacyCharacters` | 验证纯文本和带附件的正文共用原生字符预算。 | 使用现有 DSH 桥接插件的会话 | DSH 通道支持扩展预算后更新用例。 |
| `packages/runtime-protocol/remote-contract.json` | `Legacy live fields remain available` | `live.state` 是协商后的新增字段。旧宿主、客户端及未接线的 Provider 继续使用既有实时状态和能力字段。 | 未声明或未识别 v1 的受支持桌面、配对 Web 和手机，以及未迁移的 Provider | 所有受支持的宿主、Provider 和客户端均已迁移，并核对已载入的 Web、手机及冷启动后，再移除旧字段的读取适配。 |
| `packages/runtime-protocol/src/session-state-negotiation.ts` | `Hosts outside the negotiated version still use the legacy session fields.` | 未协商版本或未在覆盖表内的 Provider 保留既有字段。已覆盖 Provider 的状态校验失败时，写入保持停用。 | 仍受支持的旧宿主、未接线 Provider，以及使用不同状态版本的客户端 | 确认全部受支持的版本组合均能在同一 Provider 上协商完整状态，且已核对混合 Provider 和快照丢失的路径后，再移除旧字段的读取分支。 |
| `packages/runtime-protocol/src/session-state-negotiation.ts` | `Claude managed reconciliation on the legacy live snapshot and state patches.` | 在旧实时消息的共享类型中声明可选的 `reconciliation`。旧宿主没有此字段时，客户端仍可读取其他实时字段。 | 未协商完整 v1 状态的受支持桌面、已载入的配对 Web 和手机 | 下列旧快照和增量的投影均已移除，受支持客户端仅从协商后的状态读取核对结论后，删除可选声明。 |
| `packages/backend/src/agents/claude/claude-managed-read.ts` | `Compatibility: Project Claude reconciliation on the legacy live snapshot.` | 在 `#live` 快照提供可重读的核对阶段和失败原因，核对结论清除时返回 `null`。 | 未协商完整 v1 状态的受支持桌面、已载入的配对 Web 和手机 | 主机公告 Claude 的完整状态，所有受支持客户端都从协商后的快照读取核对结论。复验冷开、重载和重启后重新读取，再删除独立的快照字段。 |
| `packages/backend/src/agents/claude/claude-managed-read.ts` | `Compatibility: Project Claude reconciliation on legacy live state patches.` | 把同一核对结论带入旧实时增量及用于重连的状态缓存。显式 `null` 可清除旧端显示的核对阶段。 | 未协商完整 v1 状态的受支持桌面、已载入的配对 Web 和手机 | 所有受支持客户端都能从协商后的增量和重连快照接收核对开始、失败和清除，不再读取独立的 `reconciliation` 后，删除旧增量字段。 |
| `packages/backend/src/agents/claude/claude-reconciliation-state.ts` | `Compatibility: Project Claude recovery in the legacy capability fields.` | 保留 `features.reconcile` 的可用性和原因，按各自条件投影 `features["end-process"]` 和 `features["recovery-fork"]`，供旧端读取恢复操作。同一台 Mac 尚处于记录围栏的那次开机且缺进程树证明时，另带可选 `features["writer-cleanup-restart"]`。该键用于提示重启宿主，旧客户端忽略。 | 未协商完整 v1 状态的受支持桌面、已载入的配对 Web 和手机 | 所有受支持客户端都改用 v1 的 `recoveries` 和对应 `controls`，且 v1 能表达「需重启」。复验各设备授权下单项、双项、禁用和需重启的组合后，再删除旧能力的映射。 |
| `apps/desktop/electron/main/web/local-desktop.ts` | `Legacy abandonment only drops receipt observation; the command ID remains consumed.` | 已经打开的旧客户端可以停止观察旧回执。该操作不释放写入归属，也不允许重新派发原请求。 | 仍发送旧停止核对操作的桌面和配对 Web 客户端 | 最早受支持客户端已使用自动结清，不再调用旧操作后移除。 |
| `packages/backend/src/orchestration-tool-results.ts` | `legacyPanelStopReason` | 停止 Worker 时，原生运行器已不可用仍使用旧 RPC `detail: project-agent-failed`，具体原因由 `reason: session-runner-unavailable` 返回。 | 仍读取旧 RPC 主码的项目 Agent 面板客户端，包括 0.36.4 | 所有受支持的面板已读取 `reason`，并核对旧主码的任何依赖已移除后，删除映射。 |
| `packages/backend/src/local-runtime-service.ts` | `compatibleClients` | 同版本桌面在共享后台上协作。替换版本只可在最后一台旧桌面离开后，通过本机版本协商、在同一连接确认退出预览。仍支持旧桌面按原来的方式离开。 | 当前所有本机共享后台 | 共享后台的跨版本交接协议淘汰后移除该分支。 |
| `apps/desktop/electron/main/quit-work-preview.ts` | `The catalog fallback can warn about work.` | 旧后台不提供退出预检时，从目录读取仍在运行的任务供用户确认。目录只用于提醒，续跑票据来自当前后台核验。 | 仍可连接未实现 `quitWork.prepare` 的同机后台版本 | 最早受支持后台均实现预检后，用空任务、读失败和旧后台夹具核对，再移除旧版 RPC 分支。 |
| `apps/desktop/electron/main/runtime-router.ts` | `Legacy shared backends reject catalog caller metadata.` | 共享后台未声明 `catalog-read-caller` 时省略调用方标签，保留原目录和授权参数。 | 未声明该能力的受支持共享后台，包括 0.37.1 | 所有受支持的共享后台都能读取调用方标签，且混合版本及重连测试确认后，移除兼容分支。 |
| `apps/desktop/electron/main/local-runtime-transport.ts` | `Compatibility: Hosts without replacementQuit only support waiting for the lease.` | 缺少替换确认能力时等待旧宿主释放租约。 | 尚未声明 `replacementQuit: 1` 的共享宿主。 | 最旧受支持的共享宿主也声明此能力，且已复验无窗口启动、用户取消和跨版本接替后移除。 |
| `apps/desktop/test/read-state-claude-history.test.ts` | `legacyReport` | 核对旧桥接插件以 `isMeta` 写入的汇报仍有独立原生轮次，且已读只能使用当前记录的回复。 | 可读取含旧桥接汇报的 Claude Code 记录的宿主 | 确认所有受支持的历史和导入来源均不再含这一形状后，移除配套识别和测试。 |
| `apps/desktop/electron/main/application-data-dir.ts` | `migrateLegacyDataDirectory` | 正式桌面应用首次启动时将旧数据目录迁到当前目录，保留用户配置和历史。 | 桌面至 0.38.0（含） | 0.38.0 之后，确认支持的升级起点已使用新目录，旧数据迁移已完成。 |
| `packages/backend/src/store-migrations.ts` | `normalizeLegacyWorkspaceTimestamps` | 把旧 SQLite 工作区和来源记录的时间字段转成当前时间格式。 | 桌面至 0.38.0（含） | 0.38.0 之后，确认支持的升级起点已完成 schema 10 的时间转换，并保留当前格式的建库流程。 |
| `packages/backend/src/session-store.ts` | `Legacy Antigravity ACP index failure` | 已有目录状态可能把 ACP 停用写成读取失败。首次重新索引前隐藏该原因，保留其他原因和缓存。 | 桌面旧数据升级至 0.38.0（含），以及仍受支持的旧库恢复 | 0.38.0 之后，在所有受支持的升级和恢复路径中先持久清理目录状态里的 `antigravity-acp-disabled`，包括从未刷新过的工作区。用旧库夹具核对单独停用与混合错误，确认其他原因、上次成功时间和缓存完整保留后删除读时分支。 |
| `packages/backend/src/agents/claude/claude-bridge.ts` | `#migrateLegacyBindings` | 在旧开发版不再占用绑定登记时，将可迁移的 Claude 终端绑定移入共享后台。 | 桌面至 0.38.0（含） | 0.38.0 之后，确认受支持的升级起点不再留下需要迁移的绑定或待核对请求。 |
| `packages/runtime-protocol/src/claude-update-summary.ts` | `Legacy history clients receive the underlying page without the optional summaries.` | 旧客户端继续收到省略摘要的历史页，原游标可继续使用。 | 早于可见摘要能力的桌面、Web、手机和对端 | 最低支持客户端都能展示摘要且不再调用旧本机事件 RPC 后移除。 |
| `packages/runtime-protocol/src/claude-update-summary.ts` | `Legacy streams retain the original cursor even for an omitted summary row.` | 旧客户端省略快照摘要，流续接仍使用连续的序号和原游标。 | 早于可见摘要能力的桌面、Web 和手机 | 最低支持客户端都能展示摘要并核对历史和实时快照一致后移除。 |
| `packages/backend/src/agents/claude/claude-bridge-plugin-reload.ts` | `Compatibility: An older lease can only copy the native command.` | 原地重载只发给声明 `reload-plugins` 的当前租约，旧插件只提供复制命令。新版插件连接旧宿主时不依赖重载字段。 | 协议 1，0.5.23 及更早插件、新版插件配未声明能力的宿主。 | 所有受支持的协议 1 组合都支持闲时原地重载后核对移除。 |
| `packages/backend/src/agents/claude/claude-bridge-refusal.ts` | `Legacy managed refusal` | 未声明 `terminal-lease-refusals` 时保留原错误和 0.5.16 已显示的 `session-already-managed`，更早插件忽略可选原因。 | 协议 1，仍运行的桥接插件 0.4.0 至 0.5.16 | 最早受支持插件均会在认证的配对和重连请求中声明该能力后核对移除。 |
| `packages/backend/src/agents/claude/claude-bridge.ts` | `Compatibility: Tools-only leases use the existing lead-tools poll.` | 核实前台的现有绑定重连仍返回协议 1 租约，通过原有 `lead-tools` 轮询交工具和汇报。正常交还后沿用同一租约。旧宿主仍须先核实写入清理，未协商详细拒因的插件继续收到通用管理拒因。 | 协议 1，插件 0.5.23 配新旧宿主 | 桥改用独立的主控能力协商后，再评估能否退出本条兼容行为。 |
| `packages/claude-bridge-plugin/hooks/connection-discovery.js` | `Compatibility: Older hosts do not mark managed processes.` | 托管子进程用本地环境标记停用插件桥接，终端及未设置标记的旧宿主沿用原行为。旧插件忽略标记，宿主在装租约前仍检查认领连接。 | 协议 1，0.4.0 至 0.5.21 插件配新宿主，0.5.22 及以后插件配未设置标记的旧宿主 | 全部受支持宿主和插件均支持托管子进程隔离，且端到端测试覆盖认领断开时，再评估移除旧组合夹具。租约装入前的连接校验继续保留。 |
| `packages/claude-bridge-plugin/hooks/connection-discovery.js` | `Compatibility: A missing credential can use v1 automatic pairing.` | 凭据确认缺失时，新插件沿用既有 v1 自动配对及宿主已有的授权和撤销检查。重新连接成功后才替换插件保存的凭据路径。 | 0.5.22 及以上插件配仍受支持的协议 1 宿主 | v1 自动配对退出支持，且替代流程验证缺失凭据、用户主动断开与并发恢复后，移除旧流程和测试。 |
| `packages/backend/src/agents/claude/claude-bridge-lead-tools.ts` | `Compatibility: A terminal lease can only call the optional tools it declared.` | 每个租约按插件声明提供设置、审查和公告工具。缺少声明时沿用较小的工具集合，注册确认范围按实际下发的工具。 | 协议 1，0.5.22 及更早插件配支持审查或公告的宿主。 | 所有受支持的插件均能声明对应能力，且旧租约和混合版本用例已处理。 |
| `packages/claude-bridge-plugin/hooks/native-input-receipts.js` | `Compatibility: Older hosts bind report display when the turn is acknowledged.` | 首帧登记只在双方协商 `lead-report-first-frame` 后启用，其他组合沿用轮次启动后的报告回执和展示绑定。 | 协议 1，0.5.25 及更早插件配新宿主，0.5.26 配旧宿主 | 所有受支持组合都能在原生追加前登记展示身份后，复验首次显示和送达回执再移除。 |
| `packages/claude-bridge-plugin/hooks/lead-tools.js` | `Compatibility: Only claim optional tools advertised by the host.` | 插件仅在宿主声明相应能力时认领可选工具。0.5.25 通过 `lead-user-todo` / `leadUserTodo` 双向协商 `worker_usertodo`。 | 0.5.23 及更新插件配仍受支持的协议 1 宿主。 | 所有受支持的宿主和插件都理解相应字段，并通过混合版本回归。 |
| `packages/backend/src/agents/claude/claude-host-state.ts` | `Compatibility: Older Claude queues have no Worker review claim.` | 托管队列版本仍为 1。新入队的闭环消息保留可选的原始认领，用于编辑后核权与归属。旧队列沿用原有授权，旧宿主可读队列记录，其调度器没有新的闭环核权，可能在闭环取消后多派一次。若旧宿主改写队列时丢掉认领，再升级后该项按普通手动队列项处理，结果不归回原闭环，原闭环等待到期。 | 0.37.6 宿主与新宿主写入的版本 1 队列。 | 不再支持早于闭环核权的后台后，可回顾存量队列形状。 |
| `apps/desktop/test/claude-reconcile.test.ts` | `legacyOrMissing` | 旧回执缺少种类证据时，仅在启动结清以前保护接管和交还。账本读取失败仍阻挡写入。 | 保存过无种类证据回执的桌面至 0.38.0（含） | 生命期内的旧回执均已核对或明确退役后，可移除专门的旧数据形状夹具。读取失败仍需保留阻挡。 |
| `packages/backend/src/agents/claude/claude-bridge-refusal.ts` | `claudeBridgePluginCompatibility` | 保留终端桥既有版本与能力核验。它拒绝不兼容的配对，并允许韧性诊断使用旧版本。 | 协议 1，插件 0.4.0 及以后 | 拒绝诊断和承认版本的规则都改用协商的能力、对应旧版用例通过后核对移除。 |
| `packages/backend/src/agents/claude/claude-bridge-refusal.ts` | `claudeBridgeCompatibility` | 在已安装但版本不同的终端插件上，继续校验并报告 Claude Code 版本和原生能力。 | 协议 1，最低支持的 Claude Code 2.1.301 | 不再为旧原生 API 提供检测后，核对失败码和兼容范围再移除。 |
| `packages/backend/src/agents/claude/claude-bridge-refusal.ts` | `compatibilityStatus` | 将终端连接的 CLI 版本诊断投影为已验证或未验证，行为沿用原桥接实现。 | 协议 1，最低支持的 Claude Code 2.1.301 | 版本诊断统一改为按原生能力协商，并核对旧插件连线用例后移除。 |
| `packages/claude-bridge-plugin/hooks/register.js` | `Host compatibility` | 宿主未声明从原生记录读取历史时，快照仍带消息和工具预览。 | 0.5.13 及以上插件连接仍受支持的旧宿主 | 所有受支持宿主均声明 `terminal-transcript-history` 后删除快照预览读取。 |
| `apps/desktop/electron/main/web/claude-dispatch.ts` | `Same-version legacy runtimes` | 同版本的旧后台拒绝终端显示字段时，使用原请求取得会话状态。 | 同版本连接至 0.36.2 的早期后台构建 | 所有可共享的后台构建均接受终端显示字段后移除。 |
| `apps/desktop/electron/main/web/claude-dispatch.ts` | `Legacy runtime snapshots omit sendAdmission` | 主机只转发当前 runtime 在准入快照里生成的发送证明。没有证明的旧组合继续要求修订号相等。 | 尚未输出发送证明的共享 runtime 和未转发证明的旧主机 | 所有受支持的共享 runtime 和主机均转发该证明，并通过新旧组合和跨进程竞态测试后移除旧路径。 |
| `apps/desktop/electron/main/web/claude-dispatch.ts` | `assertLegacySendPreflight` | 仅支持语义准入的托管 Claude 运行时接收用户所见修订号，语义拒绝保留旧 HTTP 主码并附登记原因。 | 旧宿主与共享运行时缺能力时保留原发前检查，旧客户端照常读取主码。 | 所有受支持的宿主和运行时都支持语义准入、旧端与新端场景验证通过后，移除旧托管发送预检。                                                                                                                                          |
| `apps/desktop/electron/main/web/routes/controls.ts` | `assertLegacySendPreflight` | 发送请求交给对应的宿主准入。 | 未公告语义准入的运行时继续由 HTTP 预检。 | 受支持运行时均公告发送准入 v1 后清理。                                                                                                                                                                                          |
| `packages/session-ui/src/session-control.ts` | `Compatibility: Preserve the client preflight when the host does not admit the send.` | 桌面和 Web 在托管 Claude 宿主尚未公告发送准入时，保留发前读、等待控制核对和原有重试规则。 | 未声明 `sendAdmissionVersion` 的宿主或运行时。 | 所有受支持的宿主和运行时均公告 v1，且共享夹具的旧宿主对照退役后，只删除托管 Claude 的旧分支。 |
| `apps/desktop/electron/main/web/local-desktop.ts` | `Legacy v1 runtimes wait inside a single request.` | 共享后台未声明分段准入时，桌面和 Web 保留一次运行时请求，不发送分段字段。 | 不支持 `claude-send-admission-phases` 的同机共享后台。 | 所有受支持共享后台均声明分段准入后移除。 |
| `apps/desktop/electron/main/web/scope-runtime.ts` | `Legacy fallback for backends without a runtime boot ID or registry RPCs.` | 旧后台握手省略 `boot` 时，沿用实时工作区查询进行授权核验。已协商登记副本的连接断开时清空副本，重连后重新读取登记。 | 仍可共享本机 IPC 协议 17、版本标识相同且握手省略 `boot` 的旧后台构建。正式版 0.37.0 起提供登记接口。 | 确认所有仍可共享的后台构建在握手中返回 `boot` 并提供 `scope.registry` 和 `scope.version`，核对旧后台退出后接手和断线重连，再移除回退。 |
| `apps/desktop/electron/main/web/scope-registry-routes.test.ts` | `legacyRuntime` | 模拟握手省略 `boot`，验证文件回包使用实时工作区查询，并在末次设备核验后同步返回。 | 与 `scope-runtime.ts` 的无 `boot` 回退范围一致。 | 随无 `boot` 回退删除旧后台用例，保留工作区展示路由的出口核验用例。 |
| `apps/desktop/electron/main/web/catalog-stream.ts` | `Legacy catalog patch v1` | `catalogPatch=1` 仍接收能表示的字段补丁，新增、移除、改名和归档等 v2 更新降级为整目录失效，供旧客户端重读。 | 仍受支持的 `catalogPatch=1` 客户端，包括已载入的旧 Web 页面 | 确认受支持的 Web、桌面和手机客户端均已停止请求 v1 补丁。核对 v2 仍收到行更新，未请求补丁的客户端仍收到整目录失效，再移除此 v1 专用降级。 |
| `packages/runtime-protocol/src/conversation-tools.ts` | `Legacy tool preview wire IDs` | 终端 Claude 工具预览仅用原生 ID 的前缀形式发送和撤销，避免旧 Web 把已落盘的工具当成预览覆盖或删除。 | 会话流协议 v2 的客户端，包括已载入的旧 Web 页面 | 仅在受支持客户端均升级到区分预览与原生行的替代协议后移除，核对两个到达顺序和有界快照中的撤销。 |
| `packages/runtime-protocol/src/conversation-block-identity.ts` | `Legacy block reconciliation` | 会话合并器为缺少 `block_identity` 的旧主机或旧转录保留原生 ID、轮次覆盖和有界分页对账。 | 会话流协议 v2 的旧主机及支持读取的无块位置原生转录 | 所有支持的主机和原生历史来源都能提供等效的身份或撤回证据后，复验带旧游标的分页和重连再移除。 |
| `packages/runtime-protocol/src/session-state-negotiation.ts` | `Legacy aggregate text` | 托管流继续发送聚合 `streamText`、原有增量偏移和删除标记，已加载的旧页面仍能显示和清理预览。新客户端连接未声明 `blockIdentityProjection` 的旧主机时也使用原聚合入口。 | 会话流协议 v2 中不识别正文块身份的 Web、桌面和手机 | 所有最低受支持客户端均识别逐块投影的声明后，核对进行中、撤回、重连和结束快照再移除托管聚合。终端预览按自身能力保留。 |
| `packages/backend/src/conversation-read-state.ts` | `Legacy clients require a current version` | 证明暂缺时返回 `version: null`，让旧客户端按原有规则等待，证明恢复后可自动确认。显式标记仍可使用 `manualVersion`。 | 仍受支持但忽略 `canAcknowledge` 的 Flutter 客户端（已核对 `0296c874`）和 Web 页面（包括 0.36.3） | 确认所有仍受支持的手机、桌面和已载入的 Web 客户端均识别 `canAcknowledge`，并验证证明暂缺时不提交、恢复后只提交一次，再移除空 `version` 的兼容分支。 |
| `packages/backend/src/agents/claude/claude-terminal-display.ts` | `Native completion fallback` | 终端还在送达结束事件时，以已观察到的原生轮次完成恢复界面状态，保留终端的写入权限和回执。 | 支持桥接的 Claude Code 原生记录 | 已验证所有支持的终端插件在慢历史读取期间仍可及时送达结束和状态事件后核对移除。 |
| `apps/desktop/test/claude-bridge.test.ts` | `CLAUDE_BRIDGE_COMPATIBILITY` | 验证主机只对当前连接中声明支持的终端插件公开 Worker 设置工具。 | 声明该功能的主机及支持连接的插件 | 终端桥不再需要逐连接协商 Worker 设置工具后移除对应夹具。 |
| `packages/claude-bridge-plugin/tests/bridge.test.ts` | `CLAUDE_BRIDGE_COMPATIBILITY` | 验证新插件连接未声明 Worker 设置工具的主机时保留原工具集合。 | 0.5.10 插件与仍支持连接的主机 | 最低受支持的主机均提供 Worker 设置工具后移除对应夹具。 |
| `packages/backend/src/agents/claude/claude-bridge.ts` | `Legacy lead readiness` | 旧终端插件只声明能注册工具，未确认当前工具清单已注册。保留角色资格和派工能力，就绪状态返回未知。 | 仍支持连接且不发送工具注册回执的 Claude 插件 | 核对最低受支持的插件会在每次桥接租约上发送注册回执后移除未知分支。 |
| `packages/backend/src/agents/claude/claude-bridge-worker-starts.ts` | `#legacyQueueStart` | 终端未发送任务请求号时，仅将 AgentKib 发起的新一轮与同一轮的快照里唯一正在派发、且可对应原命令的排队任务关联。证据不足时保留标题。 | 私有协议 1，能发送来源字段但未携带任务请求号的 0.5.0 至 0.5.18 桥接插件 | 最低受支持插件都能为队列轮次发送原任务请求号后删除。 |
| `packages/claude-bridge-plugin/hooks/register.js` | `Legacy host poll shape` | 旧主机未声明 `lead-tools-registration` 时保持原轮询字段。 | 仍支持连接且未声明工具注册回执的主机 | 核对最低受支持主机会协商并处理注册回执后移除降级。 |
| `packages/backend/src/agents/claude/claude-question-history.ts` | `nativeAnswerFallback` | 结构化答案缺失时，用完整的 Claude 原生结果文本和同 ID 的原始题目恢复问答。 | AgentKib 支持读取的 Claude Code 会话记录 | 确认所有受支持的原生记录及导入来源都保存结构化答案后移除。 |
| `packages/backend/src/control-receipt.ts` | `legacyPrepared` | 旧控制日志的 prepared 记录缺少设备或操作元数据时，仍提供未派发的凭据，供客户端核对请求。 | 桌面至 0.38.0（含） | 0.38.0 之后，确认升级后的日志已处理旧记录，并核对远端消费者再移除回执形状。 |
| `packages/session-ui/src/session-control-receipts.ts` | `isLegacyPreparedReceipt` | 旧宿主的 prepared 回执可在缺少运行代或修订值时结算设置请求，已接受的设置回执仍须与原请求和会话匹配。 | 仍支持会返回上述旧控制回执的宿主 | 宿主移除旧回执形状并核对远端消费者后，删除设置核对中的例外。 |
| `apps/web/src/features/sessions/claude-parity.test.tsx` | `legacySettingsReceipt` | 真实 Web 客户端用简单的 accepted 回执检验设置读回，随后按最新且同一控制范围的实时版本发送。 | 仍支持设置回执缺少 next-turn 修订的宿主 | 旧设置回执结束支持后移除这一夹具和对应测试分支。 |
| `packages/session-ui/src/conversation/sessions/pending-controls.ts` | `Compatibility with pending attempts recorded without a card identity.` | 浏览器待核对记录可选存入原生请求 ID 和轮次，旧记录缺少这两项时照常核对传输 UUID。旧客户端可继续读相同存储，忽略新增字段。 | 现有 Web 标签页和使用 v1 待核对记录的桌面 | 待所有客户端均支持逐卡绑定，且旧记录不再留存后，重新核对读回和重载路径。 |
| `packages/backend/src/local-runtime-trace.ts` | `legacy timing-only request rows` | 旧诊断行只有耗时，仍可读取并计为 `unclassified`。 | 尚可从 0.36.2 及以前版本升级的桌面 | 确认支持的升级起点均已写入结果字段，且旧诊断文件不再需要导出。 |
| `packages/backend/src/local-runtime-request-result.ts` | `rpcIncompatibleProtocol` | 将版本不匹配的既有握手错误记录为固定原因。其他方法报告同一 RPC 数值时不推断版本不匹配。 | 仍使用此握手错误的本机后台 | 停止用此 RPC 数值报告握手版本不匹配后移除对应诊断分支。 |
| `packages/backend/src/runtime-methods.ts` | `rpcIncompatibleProtocol` | 握手在版本不匹配时返回现有的 RPC 错误及预期版本。 | 本机 IPC 握手 | 握手协议换代且两端均停止使用这一错误后移除。 |
| `apps/desktop/electron/main/web/conversation-transport.ts` | `REMOTE_LEGACY_CODEX` | 对仍受支持的 Codex 旧 POST 判断控制请求，并让追踪只记录登记过的操作。 | 仍使用旧 POST 的托管 Web 构建 | 核对受支持客户端全部迁到通用入口，删除旧 POST 时同步移除该分支。 |
| `apps/desktop/electron/main/web/conversation-transport.ts` | `The remaining legacy POSTs are control requests` | 旧 Codex 写操作继续使用控制回执和预检，旧 `inspect` 仍是只读。 | 仍使用旧 POST 的托管 Web 构建 | 删除保留的 Codex 旧 POST 后移除该分支。 |
| `apps/desktop/electron/main/web/conversation-transport.ts` | `A compatibility projection` | 工作区已不可访问时返回空的禁用实时状态，旧客户端可继续按原有形状读取。 | 仍使用旧式逐项工作区授权的远程客户端 | 核对所有支持的远程客户端都能将工作区拒绝与设备撤销区分处理后，改为直接拒绝。 |
| `apps/desktop/electron/main/web/conversation-transport.ts` | `Older mobile compatibility` | 在详情流发出空的不可用通知，避免旧手机将工作区范围变化误认成设备撤销。 | 将详情流握手 403 当作设备撤销的手机构建 | 最低支持的手机构建能区分工作区拒绝和设备撤销后，核对重新连接和目录刷新再移除。 |
| `apps/desktop/test/managed-session-catalog.test.ts` | `approveLegacyBrowser` | 使用旧逐项配对夹具核对普通 Codex 已授权详情在全量目录读取失败时仍可读。 | 仍可使用逐项授权的旧配对凭据 | 移除逐项授权的配对凭据后，把整目录失败用例迁到当前配对夹具。 |
| `packages/backend/src/agents/codex/session-provider.ts` | `legacyUpgradeProof` | 旧版退出时可能只保存了超长轮次已中断的检查点。对待续跑的升级记录，用原生中断标记重新核对，防止升级后漏跑。 | 从 0.36.1 及以前升级，桌面保留至 0.38.0（含） | 0.38.0 后，确认受支持的升级起点会保存超长轮次的退出指纹。 |
| `packages/backend/src/agents/codex/desktop-follower.ts` | `Codex desktop IPC compatibility: a failed probe only delays passive reconnects.` | 跟随端点不可达时保留既有等待队列。非阻塞写锁探测只核实忙闲，跟随端点失败和探测退避都不能证明持锁者。活跃的跟随连接仍要核对原生线程和对端。 | macOS 上仍在使用的无跟随监听版本，已核实 26.1120.50957（30866） | 确认所有受支持版本恢复了可核验的跟随控制，或旧跟随通道完全被具有同等归属校验的替代方案取代后删除。 |
| `apps/desktop/test/codex-large-history.test.ts` | `legacy` | 用 Codex 的 `event_msg.user_message` 夹具核对直接的 `client_id`，避免与分页存储形状混淆。 | 仍可读取两种 Codex rollout 存储形状的版本 | 原生历史读取停止支持 `event_msg.user_message` 后移除对应夹具。 |
| `packages/backend/src/agents/claude/claude-writer-cleanup.ts` | `Compatibility: Older records have no proof` | 没有进程树证明的旧锁，以及已知版本的本机证明与当前记录不匹配的旧锁，在首次观察时记录新的系统启动标记。后续核实同一台 Mac 已重新启动、会话归属和账本均安全时解除锁。旧宿主可读取可选证据，仍按自己的规则核对进程树；未知证据版本继续保留锁。 | 从 0.37.5 等旧版升级或向旧版回退，共用本机数据目录 | 已不再支持留下无证据锁的升级起点，且保留的记录均已处理后，删除首次观察的兼容分支。 |
| `packages/backend/src/agents/claude/claude-reconcile.ts` | `legacyForegroundResult` | 此前收到原生结果时，前台工具尚未结算会留下协议终止快照。核实写入者已退出后自动恢复会话，原回执仅凭同轮原生证据结算。 | 从 0.37.1 及以前升级的托管 Claude 会话，保留至 0.38.0（含） | 0.38.0 以后，确认所有受支持的升级起点均已处理这类快照。 |
| `packages/backend/src/agents/claude/claude-schedule-recovery.ts` | `Compatibility: Migrate pauses written by older schedulers.` | 读取旧调度器写入的系统暂停。确定未派发时恢复其位置，未知退役时改为等用户恢复的队列暂停。 | 从 0.37.1 及以前升级，保留至 0.38.0（含） | 受支持的升级起点已使用新的队列结清规则且存量原因可迁移后移除。 |
| `packages/backend/src/agents/claude/claude-managed-read.ts` | `Compatibility: Accept manual reconciliation for older clients.` | v1 不发布核对控件。旧客户端仍可调用原操作，沿用设备、原请求及写入归属校验。 | 保留仍提供手动核对的桌面、配对 Web 和手机版本 | 受支持的客户端均已改用自动结清，确认无客户依赖该操作后移除。 |
| `packages/backend/src/agents/claude/claude-input-delivery.ts` | `Compatibility: Check older terminal plugins using the marked input hash.` | 未协商终端消息 UUID 时，仅在已核验的派发后范围内按确切输入摘要确认送达。缺少正证据继续保留未知。 | 仍在使用旧桥接插件或启动时还没取得消息 UUID 的终端会话 | 支持范围内的桥接版本均返回可核验 UUID 且旧回执处理完毕后，核对可移除的兜底。 |
| `packages/backend/src/agents/claude/claude-input-delivery.ts` | `Compatibility: Recognize a bridge steer written as a user row with plugin metadata.` | 旧 Claude Code 存储桥接插话时使用带插件归属的用户行。只接受当前会话的 AgentKib 桥插话。 | 支持的旧终端记录，包括已验证的 Claude Code 2.1.311 | 受支持的转录均已使用新输入形状，已处理相应旧回执后移除。 |
| `packages/backend/src/agents/claude/claude-bridge.ts` | `#legacyUnresolved` | 旧目录导入的在途回执无法在当前账本核对。终端回执自动结清仍保留原有阻塞。 | 仍可导入旧目录的桌面，保留至 0.38.0（含） | 停止导入旧目录并处理无法核验的存量记录后移除。 |
| `packages/backend/src/orchestration-worker-restart-recovery.ts` | `Compatibility: Bind old Devin stop receipts to the exact restart reservation.` | 旧 Devin 重启的回执以停止操作入账。仅按同一设备、会话和请求号关联重启登记。缺少原写入进程证据的回执保留待核验。 | 从 0.37.1 及以前升级的主机，保留至 0.38.0（含） | 受支持的升级起点都记录重启操作和原写入进程证据，且已处理旧登记后移除。 |
| `packages/backend/src/agents/claude/claude-steering-receipts.ts` | `Recover the legacy receipt` | 为只记录主轮 UUID 的旧插话回执重建完成证据。只凭已接受的回执和原生回复的父链确认。 | 从 0.36.5 及以前升级的桌面数据，保留至 0.38.0（含） | 0.38.0 之后，确认受支持的升级起点已持久化各插话的完成证据，或不再需要回填旧记录。 |
| `packages/backend/src/agents/claude/claude-steering-receipts.ts` | `A legacy fork cutoff` | 旧快照仅有主轮 UUID 时，保留由原生父链和已接受插话证明的分叉锚点。 | 从 0.36.5 及以前升级的桌面数据，保留至 0.38.0（含） | 0.38.0 之后，确认受支持的旧数据已包含等价的分叉证据，或升级起点已不产生这种快照。 |
| `packages/backend/src/agents/claude/claude-schedule-recovery.ts` | `Compatibility: An older host cleared the pause without knowing the new stop flags.` | 首次读取旧版系统暂停队列时，已有且满 24 小时或时间不可信的用户输入暂缓。沿用版本 1 的暂停状态，0.37.2 忽略新增标记。旧版用户恢复后，新版清除残留的暂停标记。 | 可升级自或降级至 0.37.2 的桌面 | 按 U45 保留至 0.38.0（含），确认受支持的升级起点已完成旧队列迁移且不再降级到会忽略暂停标记的版本后移除。 |
| `packages/backend/src/agents/claude/claude-terminal-handback.ts` | `legacy` | `terminalReportReplay` 识别旧交接中工作项 ID 和请求 ID 相同的已导入汇报。托管内核对设备，跨路由核对会话和后台生成的汇报 ID，防止再次入队。 | 桌面至 0.38.0（含） | 0.38.0 之后，用受支持的升级起点核对 `terminalReportImports` 已能识别仍可能重放的汇报，重试不会重复入队。 |
| `packages/backend/src/agents/claude/claude-schedule-recovery.ts` | `retireLegacyArchive` | 将旧版归档状态迁移为暂停，保留队列和目标。 | 桌面至 0.38.0（含） | 核对受支持的升级起点均已迁移后移除。 |
| `packages/backend/src/orchestration-registry.ts` | `Compatibility: Recover task sources from titles recorded by older hosts.` | 旧版派工只保存待用的标题。收到原生轮次开始时，用原请求 ID 回填任务来源，保留原有标题更新。 | 从 0.37.2 及以前升级的桌面，保留至 0.38.0（含） | 受支持的升级起点都已写入任务来源，且旧版待用标题已结清后移除回填。 |
| `packages/backend/src/orchestration-turn-sources.ts` | `Compatibility: Older ledgers may lack the worker task table until the first write.` | 旧库在首次写入前可能缺任务来源表。只读查询返回无新增来源，原有待用标题仍可读。 | 从 0.37.2 及以前升级的桌面，保留至 0.38.0（含） | 受支持的升级起点或数据库初始化均已创建新表，验证冷读和升级后移除。 |
| `packages/backend/src/orchestration-service.ts` | `Compatibility: Use receipt time when a bridge completion has no native timestamp.` | 没有可用的原生完成时刻时用宿主接收时刻，跳过迟到补读。 | 协议 1，缺少原生完成时刻的事件与旧桥接插件。 | 支持范围内的桥接均提供可用原生时刻，且旧事件已处理。 |
| `packages/backend/src/agents/claude/claude-worker-turns.ts` | `Compatibility: Terminal completions without a shared native ID are paired provisionally.` | 缺少可核验原生输入回执的终端轮次，可在同一次扫描中按时间一对一配对。只有回执或共享原生标识可以持久化为别名。 | 协议 1，未带原生输入 UUID 回执的桥接插件和历史终端轮次。 | 支持范围内的桥接均提供持久原生轮次身份，且旧记录已处理。 |
| `packages/backend/src/agents/claude/claude-worker-turns.ts` | `Compatibility: Recover a managed SDK end when its terminal result was lost.` | 托管 Claude 缺少实时终态和原生 `turn_duration` 时，从原始输入 UUID、主线最终回复和成功的 Stop 摘要补报。已有终态优先。 | 受支持的托管 Claude SDK CLI 版本及 0.37.8 起可读的本地转录 | 支持范围内的 SDK CLI 与存量转录均能提供可核验的持久终态，并用断开流式回执的夹具复验裁决和汇报后移除。 |
| `packages/backend/src/orchestration-report-keys.ts` | `Import legacy report keys` | 将近期轮次键和编排记录里可核实的汇报键导入持久去重表，防止升级后把已汇报的轮次当成新轮次。 | 支持从 0.37.0 及以前版本升级的桌面数据，保留至 0.38.0（含） | 0.38.0 以后，核对所有受支持的升级起点及留存的项目都已导入去重键，再删除旧记录的导入和读时识别。 |
| `apps/desktop/electron/main/web/service.ts` | `Legacy hosted clients check this` | `GET /info` 的 `protocolVersion: 1` 供旧版托管 Web 在鉴权前探测主机。早期客户端只接受 `1`，现网托管构建接受 `1` 或 `2`，仍要求该字段。会话协议由 `conversationProtocolVersion` 协商。 | 保留仍支持的托管 Web 构建和已加载的旧页面 | 确认所有受支持的托管 Web 构建仅用新字段完成探测和协商。用候选主机验证配对、历史读取和回执查询，再下一版移除旧字段。 |
| `apps/desktop/electron/main/push/policy.ts` | `legacyVersion` | 未显式请求版本 2 的客户端继续收到 `pushPolicyVersion: 1`。旧手机和桌面设置面板用精确版本判断，仍能读取和局部更新原有字段。 | 仍受支持的只接受通知策略版本 1 的客户端 | 核对支持范围内的客户端均能读取版本 2，并验证旧式局部更新保留 Worker 结果设置后，移除版本 1 降级。 |
| `apps/desktop/electron/main/push/policy.ts` | `Preserve the legacy disk shape` | 原 `notification-policy.json` 始终写严格的 v1 形状。Worker 结果缺失或损坏时关闭。电脑总开关沿用 `notification-desktop.json` 的 v1 布尔形状，新版仅在文件缺失时默认开启，损坏时关闭。自动请求另写 `notification-desktop-permission-requested`，旧版忽略此标记，缺少开关文件时仍默认关闭。降级后原有的手机总开关、分类、离席设置及安静时段照常读写。 | 支持降级至严格解析 v1 策略的旧桌面，含 0.36.4 和 0.36.5 | 确认所有受支持的降级目标均能读取新合并格式，且受支持的升级路径已无须读取分文件数据后，才合并存储并移除旧文件适配。 |
| `apps/desktop/electron/main/push/policy.test.ts` | `legacyStoredPolicy` | 用冻结的 0.36.4 严格读取规则验证开启 Worker 结果后可降级读取及编辑原策略，再升级仍保留开关。 | 与策略磁盘 v1 保持兼容的桌面版本 | 移除策略磁盘兼容后同步移除冻结的读取器和降级断言。 |
| `packages/runtime-protocol/src/generated/remote-contract.ts` | `legacyVersion` | 由契约生成通知策略版本 1 的线值，供新宿主响应旧客户端。 | 仍受支持的只接受通知策略版本 1 的客户端 | 移除版本 1 降级时从契约删去此字段并重新生成 TS 和 Dart。 |
| `packages/runtime-protocol/test/remote-contract.test.ts` | `legacyVersion` | 验证版本 1 探测响应与生成契约一致。 | 仍受支持的只接受通知策略版本 1 的客户端 | 移除版本 1 降级时删除相应断言。 |
| `packages/runtime-protocol/test/remote-contract.test.ts` | `legacy` | 用共享夹具验证旧客户端提交策略时可以省略新字段。 | 仍受支持的省略 Worker 结果设置的客户端 | 移除旧客户端兼容后同步调整夹具和断言。 |
| `packages/web-client/src/index.ts` | `legacyVersion` | 访问能力类型接受版本 1，保留旧宿主上的原有策略面板。 | 仍受支持的只公布通知策略版本 1 的宿主 | 所有受支持宿主均能协商版本 2 后缩小响应类型。 |
| `apps/desktop/electron/main/web/service.ts` | `legacyCodex` | 托管 Web 0.8.0 读取 `GET /codex/capabilities`、`/codex/queue`、`/codex/session-settings`、`/codex/goals`、`/codex/context-options`。当前 Web 仍使用队列、目标和上下文资源的旧读路径。 | 保留仍使用这些路径的托管 Web 构建，现网构建为 `91c3fb5f` | 逐条确认受支持的客户端已改用 `/managed/capabilities`、`/managed/queue`、`/managed/settings`、`/managed/goals`、`/managed/resources`。通过托管网页一起验证跨源预检、原有设备权限、Codex 队列可见范围和响应字段，再删除对应别名。 |
| `apps/desktop/electron/main/web/routes/session-reads.ts` | `legacyCodex` | 托管 Web 0.8.0 读取 `GET /codex/capabilities`、`/codex/queue`、`/codex/session-settings`、`/codex/goals`、`/codex/context-options`。当前 Web 仍使用队列、目标和上下文资源的旧读路径。 | 保留仍使用这些路径的托管 Web 构建，现网构建为 `91c3fb5f` | 逐条确认受支持的客户端已改用 `/managed/capabilities`、`/managed/queue`、`/managed/settings`、`/managed/goals`、`/managed/resources`。通过托管网页一起验证跨源预检、原有设备权限、Codex 队列可见范围和响应字段，再删除对应别名。 |
| `apps/desktop/electron/main/web/service.ts` | `legacyOperation` | 托管 Web 0.8.0 的 Codex 界面使用 `POST /codex/{inspect,resume,steer,queue-add,queue-update,queue-delete,queue-reorder,queue-start,rename,archive,unarchive,fork,settings,goal-set,goal-pause,goal-resume,goal-clear}`。当前 Web 在局域网仍用 `queue-delete` 删除等待写锁的消息。保留现有传输和授权限制。 | 保留仍使用这些路径的托管 Web 构建，现网构建为 `91c3fb5f` | 逐条确认受支持的远程客户端迁到通用入口。对局域网单独验证队列删除的原有授权、跨源预检、请求去重和回执，再删除对应别名。 |
| `apps/desktop/electron/main/web/routes/controls.ts` | `legacyOperation` | 托管 Web 0.8.0 的 Codex 界面使用 `POST /codex/{inspect,resume,steer,queue-add,queue-update,queue-delete,queue-reorder,queue-start,rename,archive,unarchive,fork,settings,goal-set,goal-pause,goal-resume,goal-clear}`。当前 Web 在局域网仍用 `queue-delete` 删除等待写锁的消息。保留现有传输和授权限制。 | 保留仍使用这些路径的托管 Web 构建，现网构建为 `91c3fb5f` | 逐条确认受支持的远程客户端迁到通用入口。对局域网单独验证队列删除的原有授权、跨源预检、请求去重和回执，再删除对应别名。 |
| `apps/desktop/electron/main/web/routes/controls.ts` | `legacyCodex` | 旧 Codex POST 继续按旧入口的资格和操作集合准入。 | 仍发送旧 Codex POST 的客户端。 | 同步移除旧 Codex POST 别名和准入分支。 |
| `apps/desktop/electron/main/web/session-actions.ts` | `REMOTE_LEGACY_CODEX` | 普通托管操作和旧 Codex POST 各用原有的操作集合。 | 仍发送旧 Codex POST 的客户端。 | 同步移除旧 Codex POST 别名和操作集合。 |
| `apps/desktop/electron/main/web/session-actions.ts` | `legacyCodex` | 将旧 Codex 入口的来源标记保留到请求准入和队列处理。 | 仍使用旧 Codex 别名的客户端。 | 同步移除旧 Codex 别名及其队列判断。 |
| `apps/desktop/electron/main/web/service-types.ts` | `legacyCodex` | 路由与托管准入上下文保留旧 Codex 入口的来源。 | 仍使用旧 Codex 别名的客户端。 | 同步移除旧 Codex 别名与来源标记。 |
| `apps/desktop/electron/main/web/service-types.ts` | `legacyOperation` | POST 上下文保留旧 Codex 地址隐含的操作名。 | 仍发送旧 Codex POST 的客户端。 | 同步移除旧 Codex POST 别名。 |
| `apps/desktop/electron/main/web/service-types.ts` | `incompatibleProtocol` | 共用会话协议门禁拒绝缺失或不匹配的协议头。 | 没有当前会话协议标记的请求。 | 更新会话协议协商时核对。 |
| `apps/desktop/electron/main/web/local-desktop.ts` | `incompatibleProtocol` | 桌面运行时没有会话流时保留原协议错误。 | 没有会话流的桌面运行时。 | 所有支持的运行时均声明和提供会话流后移除。 |
| `apps/desktop/electron/main/web/routes/streams.ts` | `incompatibleProtocol` | 流读取保留原协议版本核验和错误。 | 没有当前会话流协议标记的请求。 | 更新会话流协议协商时核对。 |
| `apps/desktop/electron/main/web/routes/streams.ts` | `Large task snapshots remain readable independently of the legacy directory size.` | 任务概览使用独立预算，目录仍使用原回复预算。 | 使用目录或任务概览的客户端。 | 目录与任务概览迁出共用入口时核对。 |
| `apps/desktop/electron/main/web/session-projection.ts` | `fallback` | 设置展示读取不同运行时给出的键名。 | 使用两种键名之一的运行时。 | 所有受支持运行时统一设置字段后移除别名。 |
| `packages/runtime-protocol/src/peer-payload.ts` | `legacyCatalogAgents037` | 对端未声明可解析的 Agent 时，只发 0.37 能读的目录行，避免新增来源导致整份目录解析失败。 | 仍受支持且未声明目录能力的桌面对端，含 0.37 | 所有受支持的控制端均为目录请求声明 Agent 清单，且经混合版本测试确认无需无声明格式后移除。 |
| `apps/desktop/electron/main/runtime-router.ts` | `Legacy shared backends reject new keys in the host envelope.` | 共享后台未声明目录展示或归属证明能力时，移除各自的主机标记，保留原目录请求。主机与旧后台配合时，远程读仍逐次发出。 | 未声明相应能力的受支持共享后台 | 所有受支持的共享后台都能读取两个标记并经混合版本回归确认后移除。 |
| `packages/runtime-protocol/src/peer-payload.ts` | `legacyEventKinds037` | 对端未声明可解析的事件时，只发 0.37 能读的历史行，保留原分页游标。 | 仍受支持且未声明历史能力的桌面对端，含 0.37 | 所有受支持的控制端均为历史请求声明事件清单，且经混合版本分页测试确认无需无声明格式后移除。 |
| `packages/backend/src/remote-tls.ts` | `LEGACY_HISTORY_ERROR_CODES` | 已配对电脑的 TLS v1 历史失败保留旧 `error`，细分原因通过可选的 `reason` 传递。 | 支持 TLS v1 的新旧桌面，含 0.36.4 及更早客户端 | 新的桌面协议主版本直接登记细分错误，且所有支持的对端都已迁出 TLS v1 后，移除旧线码和配对映射。 |
| `packages/backend/src/remote-tls.ts` | `A legacy listener rejects the unknown begin operation` | 把旧共享端拒绝 `pair-begin` 的两个线码投影为「需要更新」。已配对读取与撤销继续使用原有线码。 | 仍支持与 0.37 及更早的共享端继续使用已有授权 | 所有支持的共享端都认识 `pair-begin` 后删除旧拒绝映射。 |
| `packages/backend/src/remote-agent.ts` | `Reject legacy pairing without affecting the stored grant.` | 明确拒绝旧桌面的新配对请求，沿用现有证书授权和已配对操作。 | 仍支持与使用旧 `pair` 的桌面交换 TLS v1 帧 | 不再需要识别只会旧配对的桌面后移除专用拒绝分支，继续拒绝未知操作。 |
| `apps/desktop/test/remote-peer-pairing-tls.test.ts` | `legacyFailure` | 通过 TLS 回环验证旧共享端拒绝新配对的两个线码。 | 仍支持与 0.37 及更早的共享端继续使用已有授权 | 移除旧拒绝映射时同步移除这两组兼容用例。 |
| `apps/desktop/test/remote-tls-native.test.ts` | `readLegacyPeerFrame` | 用 TLS v1 原始响应帧核对旧桌面消费的历史和目录错误字段。 | 仍需和 TLS v1 旧客户端互通的版本 | 不再支持 TLS v1 旧客户端时，随宿主的旧线码映射移除此夹具。 |
| `packages/backend/src/remote-agent.ts` | `legacyCatalogResponse` | 对未声明 `ifCatalogVersion` 的目录请求保留完整的无版本回包。 | 不发送 `ifCatalogVersion` 的桌面对端，含 0.37 | 所有受支持的控制端均发送版本协商字段，且混合版本验收通过后移除此分支。 |
| `apps/desktop/test/remote-read-state.test.ts` | `legacyReply` | 未协商目录版本时保留原目录形状，并由 0.37 控制端解析器验证。 | 不发送 `ifCatalogVersion` 的桌面对端，含 0.37 | 全部受支持的控制端均发送版本协商字段，混合版本验收通过后移除此夹具。 |
| `packages/backend/src/remote-agent.ts` | `Legacy announcements omitted the listener IP.` | 对没标明监听地址的 mDNS 公告按原有方式选取第一个私网 A 记录。发现信息不改变 TLS 设备证书核验。 | 省略 `listenIp` 的受支持共享端，含旧版 0.37 桌面 | 所有受支持的共享端均发布监听地址，并在混合版本验收中确认无需回退后移除旧选择。 |
| `apps/desktop/src/features/remote/RemoteConnectionPanel.tsx` | `Legacy backends omit local.listening.` | 旧后台省略 `local.listening` 时，用共享开关推断是否在监听。 | 仍可通过本地 IPC 连接、且省略该字段的后台，含旧版 0.37 后台 | 所有仍可连接的后台均返回该布尔值，且混合版本验证开关、绑定失败与恢复的状态一致后，移除此分支。 |
| `packages/ui/src/button.tsx` | `legacyClasses` | 从桌面基础按钮迁入共用组件包时保留既有 className 语义标记映射（`ghost`/`reject`/`icon-button` 等）。 | 仍通过 className 传递旧按钮标记的桌面页面 | 核对所有桌面调用方全部改用显式 `variant` 与 `size` prop 后，连同 `button.test.tsx` 中的旧标记用例一并移除。 |
| `packages/ui/src/button.tsx` | `legacyVariant` | 同上，按既有优先级将旧按钮 className 标记映射到按钮 `variant`。 | 仍通过 className 传递旧按钮标记的桌面页面 | 所有桌面调用方迁至显式 `variant` prop 后移除。 |
| `packages/ui/src/button.tsx` | `legacySize` | 同上，将 `icon-button`/`icon-danger` 旧 className 标记映射到按钮 `size="icon"`。 | 仍通过 className 传递旧按钮标记的桌面页面 | 所有桌面调用方迁至显式 `size` prop 后移除。 |
| `packages/web-client/src/conversation-event.ts` | `Compatibility: Older hosts omit input correlation.` | 历史 `clientUserMessageId` 和回执 `nativeMessageId` 均可选。旧客户端忽略；字段缺失时没有跨 UUID 的证据，旧插件也可省略原生消息 ID。显式空值结束预览等待并保留原回执的派发结果。 | 0.37.3 及较早宿主，未声明 `input-message-ids` 的桥接插件，及读取既有事件与回执形状的受支持客户端 | 所有受支持的宿主和桥接插件都能表达原生消息对应关系，并且混合版本验收通过后，才可删除旧端对字段缺失的处理。 |


## 已停发的错误码

| 契约位置 | 错误码 | 保留原因 | 支持版本 | 删除条件 |
| --- | --- | --- | --- | --- |
| `packages/runtime-protocol/remote-contract.json` 的 `managedSessionLimit` | `managed-session-limit` | 让客户端识别旧主机的 Codex 托管会话限额。 | 仍受支持的 0.36.0 及较早主机 | 确认所有受支持的主机和客户端均已跨过移除并发限额的版本，旧回执也无需再解析该值。 |
| `packages/runtime-protocol/remote-contract.json` 的 `liveSessionLimit` | `live-session-limit` | 让客户端识别旧主机的 Antigravity 和 Devin 运行会话限额。 | 仍受支持的 0.36.0 及较早主机 | 确认所有受支持的主机和客户端均已跨过移除并发限额的版本，旧回执也无需再解析该值。 |

## 项目 Agent 的兼容错误字段

| 契约位置 | 原线码 | 保留原因 | 支持版本 | 删除条件 |
| --- | --- | --- | --- | --- |
| `packages/runtime-protocol/remote-contract.json` 的 `leadRequiresManagedClaude` | `lead-requires-managed-claude` | 旧调用方读取 HTTP `error` 和 RPC `detail`。新调用方读取同一拒绝上可选的 `reason`。 | 仍受支持的 0.36.2 及更早客户端 | 所有受支持客户端已读取具体原因。 |
| `packages/runtime-protocol/remote-contract.json` 的 `workerUnavailable` | `worker-unavailable` | 旧调用方仍能识别旧的冲突响应。新原因区分已移出、终端断连、不可控和探测失败。 | 仍受支持的 0.36.2 及更早客户端 | 所有受支持客户端已读取具体原因，旧主机的回执也无需解析该值。 |

## 手机端待清理分支

手机实现位于独立的 `agentkib-flutter` 仓库。下表登记手机端分支的保留期限。主机仍会返回的兼容响应随主机条目核对，例如 `legacy-prepared` 仍用于上面登记的旧桌面控制日志。

| 代码位置 | 保留原因 | 支持版本 | 删除条件 |
| --- | --- | --- | --- |
| [client.dart 的限流等待](https://github.com/starroyhq/agentkib-flutter/blob/4a7eb09925ab602ddea60300b1fd2296e2c97bb0/packages/agentkib_client/lib/src/client.dart#L4430-L4441) | 老主机用尽请求配额后可能省略 `Retry-After`，手机用固定窗口等待。 | 0.35.0 以前的主机 | **可删。** 在 0.35.0 上核对 `rate_limited` 带 `Retry-After`，保留对代理或临时网络异常的安全退避。 |
| [conversation_menu.dart 的旧主机菜单回退](https://github.com/starroyhq/agentkib-flutter/blob/4a7eb09925ab602ddea60300b1fd2296e2c97bb0/lib/conversations/conversation_menu.dart#L88-L100) | 会话目录省略 `projectAgent` 时，手机允许进入项目 Agent 页再向主机核对。 | 0.35.0 以前的主机 | **可删。** 核对 0.35.0 会话目录给受支持和不受支持的会话都提供能力声明，由手机按声明决定入口。 |

## V1 interrupted-work records

AgentKib 0.37.6 can write an optional `nativeQueueCount` to `quit-work.json` for DSH work interrupted during an update. It is a manual entry that opens the session. The entry contains a count and no native turn proof or message body. Older versions ignore the count and cannot resume the entry. If 0.37.5 rewrites it, it becomes an ordinary manual entry with no matching turn in the native log after upgrading again.
