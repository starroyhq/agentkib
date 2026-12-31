# 远程协议与版本兼容

[远程契约](../../packages/runtime-protocol/remote-contract.json)登记主机与客户端共享的协议版本、能力键、错误码及路由。修改协议时先改契约，再从仓库根目录运行以下命令生成 TypeScript 和 Dart。CI 会检查两份生成物，并用[共享响应样例](../../packages/runtime-protocol/test/fixtures/remote-contract.json)验证契约。

```sh
pnpm install --frozen-lockfile
node packages/runtime-protocol/scripts/generate-remote-contract.mjs
node packages/runtime-protocol/scripts/generate-remote-contract.mjs --dart-output /path/to/remote_protocol.g.dart
```

## 协商规则

- **协议主版本**决定数据形状和操作语义。破坏现有客户端的变更需要新主版本，并为仍受支持的客户端保留旧入口。当前 HTTP 路由使用 `/api/web/v1`，本机运行时握手使用版本 17，会话流及控制请求使用版本 2。
- **最低版本**记录各协议仍支持的下界。当前本机运行时握手和会话控制都要求双方的版本一致。主机探测分开处理，旧托管 Web 可以从 `GET /info` 读到 `protocolVersion: 1`，会话协商读取 `conversationProtocolVersion`。
- **能力标志**用来启用单项功能。客户端应先确认主版本，再读取 `/access` 的能力及版本，例如 `readStateVersion`、`pendingInteractions.version` 和 `taskSummaryVersion`。字段缺失时按该能力不可用处理。设备权限仍由主机检查。

会话目录行的 `projectAgent` 和会话详情的 `capabilities.provider.projectAgent` 都是宿主按自身平台生效后的值，客户端直接使用宿主返回的能力。

人工停止随带的宿主队列暂停由会话能力 `features["stop-pauses-queue"].available` 声明。只在值为 `true` 时收起独立的手动暂停入口。恢复入口要求提供方在 `capabilities.provider.queue.actions` 登记 `resume`，且现有 `features["queue-resume"].available` 为 `true`。显示主按钮 ▶ 还须确认会话已空闲、队列已暂停。能力缺席、为 `false` 或暂时无法读取时，保留现有入口和判断。支持的宿主在人工停止派发时同步暂停有待发项的宿主队列，使用 `cancelled`，已有更强的暂停原因时沿用原原因。恢复沿用 `queue-resume`。旧客户端仍可调用 `queue-pause`。原生待发队列继续遵循原生行为。 [共享样例](../../packages/runtime-protocol/test/fixtures/queue-pause-on-person-stop.json)

已配对的 `/codex/queue` 和 `/managed/queue` 在宿主明确给出暂停原因时，返回可选的顶层 `reason`。它随同一次队列读取的 `sessionId`、`paused`、`requiresResume` 交付，只携带已知的暂停语义。旧宿主缺少此字段时，客户端需要从同一个会话的调度快照核实原因；原因仍缺失时只能重新核验。

Codex 的宿主待发队列在运行器回收或宿主重启后仍可读取和恢复。交还有待发项的托管会话会获得 `host-queue-pending` 和 `not-dispatched`，先处理待发项再发新请求。

路由声明中的 `lan` 表示该方法允许通过局域网跨源预检，实际请求仍受鉴权、授权及传输限制。`control` 表示使用控制协议及回执。IPC 和 WebSocket 各自有更窄的放行规则。

D16 二期全会话提纲和 D17 摘要共用一份历史投影。宿主仅在实现接通后通过各自的 `/access` 能力开放。 [会话提纲与摘要契约](history-projection.md)

## 错误与回执

HTTP 失败携带固定错误码。控制请求可附带 `controlOutcome`，以区分明确未派发和结果未知。IPC 可能通过 JSON-RPC 错误、结果中的拒绝字段或传输错误传递。客户端按固定码处理，本地化提示独立于错误码。

每个 HTTP 错误在契约里有一个基准状态。已有调用点的状态不同，使用具名例外保留原响应。例如 `capability_unavailable` 的基准是 409，路由拒绝、处理器缺失和服务不可用仍分别返回 403、404 和 503。

错误码只在契约的 `errors` 中登记。主机会话控制的拒绝出口使用生成的 `REMOTE_ERROR_CODES` 或 `REMOTE_ERROR_CONTRACT`，以 `RemoteErrorCode` 约束原因。对外只传固定码，原生异常原文不作为新原因传出。

每个错误条目的 `retry` 描述恢复条件。它是生成到 TS 和 Dart 的契约元数据，HTTP 和 IPC 响应形状不因此改变。

| 值 | 含义 |
| --- | --- |
| `never` | 终态，重试无效 |
| `after-refresh` | 当前状态已旧，先重读状态，旧操作不自动重放 |
| `after-backoff` | 暂时不可用，按退避和服务端等待时间恢复 |
| `after-user-action` | 先改变权限、策略、输入、配置、登录或安装等条件 |
| `reconcile-only` | 只核对原请求，不重发 |
| `unclassified` | 未核实的旧码，系统不自动重试，界面保持现有行为 |

**结果阶段优先于 `retry`。** 结果未知时只核对原请求，即使原因码通常可重试。只有幂等读取可由系统限次自动重试。写操作需证明未派发，再由用户发起。旧客户端看到新原因时保留原有阶段和响应形状。

托管 Claude 的会话核对在确认旧进程已退出且没有在途输入后，可以解除旧回执对新操作的阻塞。原回执仍是 `unknown`，并可在 `ack.recovery` 返回 `orphaned-claude-command`。客户端据此结束对该回执的自动核对，不重发原请求。会话返回 `reconciled: true` 后，客户端重新读取发送和设置能力。旧客户端仍可按原有回执形状读取结果。

「核对中」「结果未确认」属于发送端的本地回执状态。只有发出原请求的客户端可以显示，且只显示在能用该请求 ID 识别的用户消息旁。历史记录、其他设备、委派和 Worker 汇报不共享这个状态。旧宿主无法提供消息归属证据时，客户端继续核对原回执，不给历史消息添加状态。旧宿主仍可能以整份实时状态发布核对变化，连接此类主机时仍可能短暂看见过期的运行控制。

失败响应可以附带登记过的 `reason`。契约里的 `http.reasonFor` 指明这个原因所配对的旧 `error`；桌面桥和 Web API 通过 `ApiError.reason` 读取。主机运行时读取到达时限时，响应为 504、`error=outcome_unknown`、`reason=runtime_read_timeout`。历史索引到达时限时，响应为 408、`error=history_request_cancelled`、`reason=history_read_timeout`。切换界面中止历史读取时，响应只有 `history_request_cancelled`。新的客户端先判断 `controlOutcome`，再按 `reason` 或 `error` 选择恢复条件。

受保护的队列与能力读取有一条扩展规则。宿主可为明确拒绝附带结构化读取凭证，公开响应的 `error` 和状态仍按已有语义分类。拒因与公开码不同时，`reason` 保留宿主验证过的不透明原码。客户端以公开状态和 `error` 判断失效，对未登记的 `reason` 使用通用提示。异常文本、路径及来源标识不属于此扩展。能力仍可用正常响应表达当前功能不可用，相关 `available` 为 `false`，原因沿用同一来源拒因。

审批或回答已失效时，宿主继续返回 HTTP 409 和 `interaction_expired`。只有 Provider 明确报告这项已在别处处理，或宿主已接受同会话、同轮次、同等待项的另一份决定，才附带 `interaction-handled-elsewhere`。通用失效仍沿用现有原因。客户端可刷新等待项状态，原决定不自动重发。旧客户端沿用 `interaction_expired` 的处理，旧宿主省略新原因。共享样例见 [interaction-refusals.json](../../packages/runtime-protocol/test/fixtures/interaction-refusals.json)。

会话历史 `GET /events` 保留 500 `request_failed`，可在 `reason` 提供该读取的固定原因。原生会话正忙时可附 `session-busy`，让客户端保留当前历史并提示稍后重读。短暂读取争用使用已有的 409 `operation_busy`，分页游标陈旧仍使用 409 `stale_cursor`。TLS v1 仍使用 `request-failed`，可附相同的读取原因。 若同一会话的转录路径已切换，保留原来的 500 `request_failed`，附 `TRANSCRIPT_CURSOR_STALE` 供新客户端从最新页重读。普通无效游标仍用 `TRANSCRIPT_CURSOR_INVALID`，文件暂缺时可刷新后重新解析来源。历史请求上的 `antigravity-acp-disabled` 表示该记录没有可用的本地历史，目录来源健康仍按本地读取结果判断。DSH 可在成功读出的历史页中通过 `warnings` 标明插件离线或缓存内容；核实的空页不会附这类告警。

CI 把错误条目与基准提交逐项对比。只有内容未变且仍未分类的既有条目可以保留 `unclassified`，因此它的总数只能减少。新增或修改的条目需要已核实的恢复条件，已分类条目不能改回 `unclassified`。

### 发送可入队

获授权设备在 `/access` 读到 `sendQueueVersion: 1` 后，可在 `send` 携带 `allowQueue: true`。桌面和 Web 每次发送都按该标志声明能力。具备能力的运行时按会话状态决定直接派发或原子地追加队尾。字段缺失则照常发送。无法确认运行时支持时，宿主省略能力标志，并沿用现有发送路径。

`queue-add` 也接受 `allowQueue: true`。第一阶段 Web 主机在转交运行时前丢弃该字段，操作沿用原有回执。两条路由都只接受字面值 `true` 或省略该字段。

直接发送仍可返回原有回执。只有带有效 `queuedSubmission` 的 `status: "queued"` 回执表示宿主已收下待发项，客户端结束发送预览并刷新待发队列。查原请求时，外层仍是 `status: "accepted"`，已排队回执在 `ack` 内。普通回执按原有发送路径结清。同一原请求号重放返回原回执，`allowQueue` 不参与输入指纹。结果未知时只核对原请求。

### 已发送视频附件

会话历史可以为可读视频附上短期 `mediaId`。新客户端用当前会话 ID 和该引用请求认证 `GET /session-media`。图片继续使用独立的 `imageId` 和 `/session-images`。缺少视频引用或无法取件时显示文件卡。

HTTP 无 `Range` 时返回完整二进制和 200。合法单范围返回 206、`Content-Range`、`Content-Length`、`Content-Type` 和 `Accept-Ranges: bytes`。多范围和越界返回 416 `session-media-range-invalid`。局域网允许此 GET 的 Range 预检并暴露范围响应头。桌面桥用范围参数请求同一认证路由，响应体经 Electron 结构化克隆传递字节。

当前播放器一次取完整附件范围再创建本地 Blob URL。大小沿用上传单文件的 25 MiB 上限。宿主每次取件先按会话核对附件清单和物理身份，再校验整文件 SHA-256，成功后才交出所请求的字节。引用过期、会话不同或文件已变化需重读历史。

### Devin 和 Antigravity 的 ACP 待发附件

从 0.39.3 起，已有会话在运行中可按当前 ACP 连接声明的能力上传下一轮附件。此时 `features.send.available` 仍可为 `false`。这项协商仅适用于 Devin 和 Antigravity 的宿主串行队列。Codex、Claude Code 和 DeepSeek Harness 沿用各自的队列规则。

同一会话的 `features.attachments` 和 `features["queue-add"]` 分别声明可上传和可排队的类型。带附件排队要求两项都为 `available: true`，且草稿中的每个附件都符合两项的 `attachmentKinds`（`{ image: boolean, files: boolean }`）。

- `image: true` 支持 PNG、JPEG、WebP 和 GIF。仅支持图片时，含其他文件的草稿不能排队。
- `files: true` 支持文件，也允许把图片作为文件发送。
- 缺少 `features["queue-add"].attachmentKinds` 时，ACP 队列仍只收文字。上传成功或已协商 `sendQueueVersion: 1` 都不能代替这项声明。旧客户端可以忽略新增声明，空闲直发沿用原规则。

桌面与共享 Runtime 通过独立的 `acp-queued-attachments-v1` 协商。桌面在内部能力查询中声明 `queueAttachmentVersion: 1`，Runtime 仅在收到声明后返回排队附件类型。旧壳没有固定原请求的能力，两种入口均不能凭 `allowQueue` 或纯文字握手排入未固定的文件。手机、配对 Web 沿用原动作字段。

显式 `queue-add` 和已协商的 `send`（`allowQueue: true`）都沿用 `attachmentIds`，可只带附件。宿主核对设备权限和附件归属，派发时重新核对附件和原生能力。任一附件不可用时，整条消息不派发，不能只发正文。待发项沿用 `hasAttachments: true` 和 `actions`，未派发的附件项可用 `queue-delete` 撤回，不能用 `queue-update` 编辑。队列预览不返回附件 ID 或本机路径。见[共享样例](../../packages/runtime-protocol/test/fixtures/acp-queue-attachments.json)。

### Antigravity 队列归档

`GET /managed/queue` 可在 Antigravity 队列项上返回 `archived: true`。归档项保留原队项号和正文预览，使用现有的 `status: "unknown"`。归档项不参与派送、重排、编辑、重试或引导。`actions.delete.available: true` 表示当前已认证的查看设备可以通过 `queue-delete` 作废该项。宿主在提交时再次核对设备和归档原件。作废后列表移除此项，宿主保留原始记录。旧客户端可忽略归档标志，继续按现有状态与动作声明处理。预览仍省略本机路径和设备标识。

### 点击发送时的工作区和会话绑定

只有宿主、桥和实际运行时都能在受理及最终写入时核对发送范围，且对应执行路径通过验收，宿主才在 `/access` 返回 `sendScopeVersion: 1`。当前会话获授权且能提供有效绑定时，`Live.sendScope` 携带 `workspaceId`、`runtimeBootId` 和 `bindingId`。三项均为不透明的非空字符串，每项最多 256 个 Unicode 码点，不接受其他键。运行时启动号与 `/access` 的启动号分别核对。

`send` 和 `queue-add` 可以用 `expectedSendScope` 回送点击时取到的原始三项。客户端在保存设置、上传附件或读取引用之前取值。自动补交至多一次，只能在原请求确定未派发且原范围仍有效时进行。首笔和补交使用相同的范围，补交可用新请求号和轮次修订。缺少版本公告或有效快照时仍可手动发送。已带范围的请求失败后，只允许保留原条件核对原请求或由用户再次确认。

旧客户端省略这些字段，手动发送沿用既有受理和回执。新版条件参与同号请求的输入核对，旧请求的指纹格式保持原样。目标或绑定变化使用已有的 `409 stale_state` 和 `binding-changed`，运行时代变化用 `runtime-restarted`。只在确定未写入时返回 `not-dispatched`，结果未知时继续核对原请求号。`sendQueueVersion` 和 Claude 的 `expectedQueueAppendScope` 仍分别适用。手机生成协议可解析样例，客户端在验收后才启用补交。

### 流重连和限流

SSE 握手继续使用原 HTTP 状态和错误码。Web 客户端以 `ApiError.retryAfterMs` 提供响应中的 `Retry-After`，支持秒数和 HTTP 日期。普通 API 的 429 也提供该字段，调用仍只发送一次。

已建立的 SSE 可以在 `unavailable` 事件中附可选的固定 `reason`。旧主机的空载荷按 `stream_unavailable` 处理。读端停止消费后，主机释放已阻塞的连接。能送达的终止通知不推进游标，重连从客户端实际应用的最后一个游标继续读。授权结束停止重连，暂时故障的连续重连有次数上限并遵守服务端等待时间。

流读取超时按 `runtime_read_timeout` 退避。握手时使用既有的 504 双码，建连后用终止事件携带原因。详情流握手收到缺少撤权证据的 401 时限时读取 `/access`。确认仍获授权时继续退避，沿用该流的重连次数和游标。核对结果不明确时停止自动重连并保留会话视图。

主机的 HTTP 错误、SSE 终止以及终止追踪都使用生成的 `RemoteErrorCode` 类型。类型检查拒绝直接传入未登记的码。原生读取失败先映射为固定原因，未识别的流故障使用 `stream_unavailable`，诊断只记录固定结果与阶段。

## 终端会话预览

Claude 终端的详情实时状态可附 `transcriptTurnId`，表示本次连接已核实的原生输入 UUID。用它把流式文字预览与原生历史对齐，保留尚未落盘的后缀。`null` 清除关联，写操作继续使用 `turnId`。工具预览在会话流上继续使用 `claude-follower-tool:<原生工具调用 ID>`，由现有的 `removedItemIds` 撤销。客户端可以将标有 `ephemeral` 的预览和同一原生调用合并显示，保留已落盘的记录。撤销预览时只删除前缀 ID，不删除原生 ID 或轮次。

已指派的 Claude Worker 在桌面打开后，如果自动接管被拒，详情实时状态可带 `terminalHandover.automaticReason`。Worker 工具和项目 Agent 面板的 Worker 可用性也读取同一原因。`claude-terminal-handover-not-resumed` 表示手动交还后尚未核实新的终端进程，`claude-terminal-handover-resume-unconfirmed` 表示旧交还记录的账本缺少足以核实终端已接回的证据。其他已知原因沿用现有码。手动接管仍按 `terminalHandover.available` 和 `terminalHandover.reason` 判定。旧客户端可忽略新增字段，Worker 写操作拒绝仍返回 `controlOutcome: "not-dispatched"`。

## 托管会话正文块

`live.blockIdentityProjection: true` 可出现在详情实时状态或会话流。支持该字段的客户端在 `executionMode: "claude-managed"` 时显示逐块预览，省略聚合的 `streamText`。字段缺失时沿用原来的聚合预览。主机继续在会话流协议 v2 提供 `streamText` 和现有的行 ID、增量偏移与删除标记。配对协议的最低版本维持不变，仍受支持的旧 Web、桌面和手机可忽略新增字段。

历史事件、快照行、`item-upsert` 和 `text-delta` 可带 `block_identity`。对象由当前运行时的转录代别名、这一代内的消息别名、从零开始的内容块位置和块种类组成。同一身份的原生行替换预览，已确认的行以原生历史为准。缺字段时沿用旧对账；实时预览的显式 `null` 表示证据不足，识别此字段的客户端撤回对应预览。 [共享样例](../../packages/runtime-protocol/test/fixtures/conversation-block-identity.json)

Codex 托管会话也用 `block_identity` 对齐已核验的原生用户消息和助手回复。身份作用域由本次宿主运行中的托管会话和原生线程绑定确定，逐条核对轮次、消息类型和原生条目 ID。传输行 ID 仍可沿用原生偏移。映射淘汰后，支持该身份的读者按同一条消息合并，保留已加载的历史和分页游标；仅按行 ID 对账的旧读者沿用原行为。

历史页可选的 `block_source_scope` 是有界读取核验过的主转录代别名，格式与 `block_identity.scope` 一致。空页和缺逐块身份的旧记录仍可携带这个字段。追加内容沿用当前值，转录替换后换值。客户端用首页的证据撤下旧代实时覆盖，并拒绝在途的旧代分页。较旧主机没有该字段，客户端沿用逐行取证。

Claude 的原生用户行可带 `clientUserMessageId`（原请求 UUID），历史事件仍以自己的 `id` 标识。设备绑定的发送或插话回执可带 `ack.nativeMessageId`（插件确认的原生行 UUID）。成功派发的托管命令或技能、以及已退役而未能核验的请求，会分别在即时回执或查询回执中返回 `nativeMessageId: null`，供客户端撤下该请求的乐观预览。`null` 只结束预览接手，原派发结果保持原义；普通在途回执和旧主机可省略字段。客户端不可通过正文或时间替换预览。 [共享样例](../../packages/runtime-protocol/test/fixtures/conversation-input-correlation.json)

出自已核验历史页的流快照在 `snapshot.payload.blockSourceScope` 携带相同代别名，包括没有事件的快照。原生行和轮次的删除标记只对同代历史生效。终端工具和实时预览保留原有删除标记，旧版客户端仍可按原有协议处理。

## Claude Code 中途摘要

支持渲染 Claude Code「summary」的客户端在会话历史 `/events`、子会话历史 `/subagent/events` 和详情 `/stream` 上声明 `claudeUpdates=1`。桌面 IPC 订阅使用第四个参数 `true`，历史使用同一查询参数。对端 TLS 历史在既有 `accepts.eventKinds` 中追加 `claude-update-summary`，并保留 `agent-message`。切换能力时重新读取历史、建立新订阅。

已落盘的可见摘要是 `kind: "agent-message"`、`message_phase: "commentary"`、`claude_update_summary: true` 的独立行。旧客户端未声明能力时省略这些行，沿用原游标。若某条摘要独立作为流事件发出，旧客户端收到同序号的空失效帧。新客户端接旧宿主时，字段可缺席。摘要使用已完成的原生记录，终端流与托管流上的思考增量不提供正文。 [共享样例](../../packages/runtime-protocol/test/fixtures/claude-visible-updates.json)

## 项目 Agent 委派的暂停恢复

配对 `/access` 的可选 `projectAgentResumeGuardVersion: 1` 表示桌面桥和当前运行时都支持有条件恢复。`lead-status` 在支持时附 `resumeGuardVersion: 1`。获准操作、且宿主能核实当前暂停时，`lead.resumeGuard` 附 `version: 1`、`pauseId` 和不透明的 `context`。客户端在呈现恢复入口时绑定原字段，点击后的重读只用于撤销已经失效的入口。

`POST /managed/project-agent` 接受独立的 `resume-if-paused`（解除手动暂停）和 `reauthorize-if-paused`（明确重新授权），必带 `sessionId`、`expectedPauseId` 和 `expectedContext`。两个动作分别映射至桌面 IPC 和运行时的 `lead-resume-if-paused`、`lead-reauthorize-if-paused`。暂停凭据须原样回传，失配返回 HTTP 409 `stale_state` 或 IPC 的 `result.error = stale_state`。只有宿主提交的 `resumeOutcome: "applied"` 表示恢复成功，之后重新读取状态。响应未知时只读回，重新提交需要重新呈现并由用户确认。

两个受保护动作都经 `session.request` 的宿主信封发送。恢复涉及项目 Agent 与完整的委派成员集，因此使用多目标操作，单会话 scope 无法表达它。旧 RPC 入口拒绝这两个新操作。桌面桥缺少正式入口时省略协商字段。

配对客户端须同时识别 `/access.projectAgentResumeGuardVersion` 和状态响应的 `resumeGuardVersion` 才能使用凭证。任一声明缺失或版本不支持时，仍可读取暂停状态并提示升级。请求受保护操作失败后，禁止回落无凭据的 `resume`。受支持的旧客户端继续用既有 `resume` 入口。取消旧入口须由主控单独批准，并同步通知仍调用该入口的配对客户端。

## 配对设备指派 Worker

通过 `GET /api/web/v1/access` 的可选字段 `projectAgentAssignmentVersion: 1` 启用指派入口。配对设备按现有目录授权读取工作区。指派需要完整访问以及 `device.send`、`device.manage`、`device.advancedControl` 和 `device.settings`。项目 Agent 已委派审批时还需要 `device.approve`。

| 操作     | 请求                                                                                                                           | 响应                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 查看候选 | `GET /api/web/v1/managed/project-agent?operation=lead-assignment-options&sessionId=…`，会话 ID 为项目 Agent 候选               | `capable`、`remaining`、可选 `reason`、`eligibility` 与 `candidates` |
| 指派     | `POST /api/web/v1/managed/project-agent`，JSON 为 `{ "operation": "lead-assign-workers", "sessionId": "…", "workers": ["…"] }` | 项目 Agent 状态 `lead`、`capable` 与 `eligibility`，及 `controlOutcome: "accepted"` |

主机从获准读取的同项目会话中提取候选。每条候选有 `sessionId` 和 `reason`（可选时为 `null`），已指派给当前项目 Agent 时带 `assigned: true`，有 Provider 判断时带 `eligibility`。`eligibility` 里的 `availability` 包含 `available` 和不可用时的原因，`executionSide` 描述执行端。Worker 的 `actions` 给出各动作当前是否可用或尚无执行证据，项目 Agent 的 `toolsReady` 表示当前运行器的工具登记状态。提交时使用候选中的会话 ID，最多提交 10 个且不重复。`remaining` 为 0 或没有写权限时不能提交。

远端候选可带宿主目录中的 `agent`。主机按 `/access` 的 `disabledSessionProviders` 过滤值为 `session-unavailable` 的 Agent。旧宿主可以省略 `agent`，旧客户端可以忽略这个字段，无需协商新版本。

### 主控移交

宿主准备好移交时，可在项目 Agent 能力中声明 `lead-transfer`，并为当前主控投影可选的 `transferRevision`。请求在 `POST /api/web/v1/managed/project-agent` 使用 `operation: "lead-transfer"`，携带源会话、目标会话、请求号和用户确认时的主控代次。换键与成功回执在同一账本事务内写入。断线后先查同号回执。旧宿主省略能力和修订字段，协议版本沿用原值。

失败响应的 `error` 和可选 `reason` 均使用已登记的代码。新指派 POST 按现有控制请求发送 `X-AgentKib-Protocol`，并可加 `?operation=lead-assign-workers` 以便早期拒绝也返回结果阶段。`controlOutcome: "not-dispatched"` 表示确认未登记。若是 `"unknown"` 或没有收到可信回执，只重新读项目 Agent 状态核对这批 Worker 的归属，勿自动重发。原来的 `GET /api/web/v1/managed/project-agent?sessionId=…` 继续返回项目 Agent 状态。 [共享样例](../../packages/runtime-protocol/test/fixtures/remote-contract.json)

## Worker 入准重试时间

项目 Agent 概览里的 `lead.workers[].admissionRetryAt` 可选，使用 Unix epoch 毫秒。它表示宿主下次可能自动复核该工位的最早时刻。只读请求和管理操作返回的概览若携带重试时间，同一回应里的 `hostNow` 与所有工位截止时间使用同一次宿主时钟采样。客户端以收到该概览的单调时间为起点递减。缺少任一时间字段或截止时间已过时，隐藏重试提示。此值仅供展示，不授予派工或接回资格。宿主重启后重新观测，不保留上一次重试时间。旧客户端可忽略此字段。

## 继续 Worker 的上一件任务

项目 Agent 概览里的 `lead.workers[].continuation` 是可选能力。字段缺失时隐藏入口，`null` 时置灰。有值时把 `turnId`、`runtimeBootId`、Worker 会话 ID 和新的 UUID 一起提交给既有的 `POST /api/web/v1/managed/project-agent`，操作名为 `continue-worker`。可选 `locale` 决定这条「继续」的语言。桌面使用对应的 `lead-worker-continue` 主机操作。

回包带同一个 `requestId` 和 `controlOutcome`。结果未知时，通过 Worker 会话的发送回执核对这个请求号。宿主会复核用户权限、指派、运行代及上一轮，并在正常发送路径派发。旧宿主的概览不带该能力，旧客户端可忽略它。

`lead.autoTurnWarning` 可选，包含 `reason: "auto-turn-milestone"`、`turns` 和提醒 `id`。客户端按 `id` 去重。默认里程碑不进入暂停状态。实际自动轮次过快时使用暂停原因 `auto-turn-runaway`。旧客户端仍可按现有的 `paused` 渲染暂停。


Claude 托管 Worker 的实时 `schedule.workerQueueRequiresResume` 说明宿主是否需要用户处理才能接收新的排队派工。字段缺失时客户端沿用旧宿主的暂停显示。可自动恢复的暂停仍可接收派工，等待原有调度条件成立后发送。需要用户处理时，宿主在入队事务里返回 `controlOutcome: "not-dispatched"` 与 `reason: "worker-queue-paused"`。人可以保留和编辑自己的排队内容。原生已收到或仍在核对的请求沿用原回执。

## 给用户的待办

支持待办的宿主在任务汇总的 `taskSummary` 下附带 `userTodos`。缺字段时隐藏入口，空列表表示功能可用。现有六个 `groups` 原样解析。待办列表含 `open` 和 `chosen`，`count` 只包括未暂缓的 `open` 条目。来源导航 ID 仅在设备有对应读取权限时提供。

配对 Web 用 `POST /api/web/v1/user-todo` 提交 `choose / close / reopen / defer`，每次带条目 `id`、`revision` 和新的 UUID `requestId`。选择提交 `optionId` 或自定义 `text`，暂不决定用 `defer` 的 `on`。返回当前条目时，以 `delivery.state` 分辨持久受理、明确未派发和结果未知。版本过期回 `todo-changed`，另一设备已选回 `todo-already-resolved`。结果未知时用原请求号核对。

`todo-changed` 和 `todo-already-resolved` 在 HTTP 上返回 409，响应为 `{ accepted: false, error, reason, todo? }`。`error` 和 `reason` 同值。有权读取当前条目时可用 `todo` 刷新内容，再由用户确认。IPC 结果用 `reason`，成功结果只使用 `accepted` 和可选的 `todo`。

已结档案用 `GET /api/web/v1/user-todo`，带 `workspaceId`，可传 `kind`、`number`、`limit` 和上一页的 `nextCursor`（请求参数 `cursor`）。设备仅能读取已获授权的条目。[共享样例](../../packages/runtime-protocol/test/fixtures/user-todos.json)

## 会话活动

详情实时状态可带 `live.activities`。同一父会话内，同一个活动只占一个 `id`。主机归并实时观察和原生历史。状态补丁带此字段时整组替换，`[]` 清空，省略时保留当前组。完整快照省略此字段时，可以只用同一父会话中可用的旧 `live.subagents` 目录。只呈现目录已有的状态，有 `readable: true` 才提供该子代理的历史入口。旧目录可保留已报告的时序，客户端不从历史猜测终态。显式 `[]` 即便同时带了旧目录也保持为空。有 `activities` 时不把旧目录拼进去。旧宿主也可能发同形状的 `activities`，字段存在不保证主机已归并历史或补齐标题。

宿主数组分两类：

- 进行中（`starting`、`running`、`waiting-input`、`waiting-approval`）在前；
- 其他（`completed`、`failed`、`stopped`、`unknown`）在后。

同类内按活动时间倒序。活动时间取 `endedAt`，没有时取 `startedAt`。

时间只用可核验的原生记录，不得用最后更新时间、观察时间或读取时间代替。没有可核验时间的活动排在本类最后；时间相同的保持宿主顺序。客户端不按时间重排。

子代理的 `title` 依次取派发描述、子代理类型、截断后的首句。都不可用时传空字符串，由客户端显示本地化的「子代理」。后台命令取命令首段。继续沿用已登记的 `kind` 和 `status`。`unknown` 表示证据不足，活动面板不显示状态词。完成或失败需有对应的终态证据，派发工具返回不等于后台子代理结束。时间戳不可核实则省略，旧宿主的 `null` 同样视为缺少时间。

桌面、Web 和手机按同一规则展示活动面板。产物来自原有产物接口，有产物时先展示「输出内容」。随后在「子代理」区域先展示 `subagent`，再展示 `background-task` 和 `terminal`。后两种共用一个顺序。客户端只做稳定分组，各组保持主机数组的相对顺序。共享样例中的 `panelOrder` 是分组后的预期活动 ID，仅用于验证展示顺序。

`childId` 只在该子代理记录可读时给出，客户端以有无 `childId` 决定是否提供历史入口。它不必等于活动 `id`。

同一次宿主启动内，一个活动从出现到结束只用一个 `id`：实时与历史之间、转录写入前后都不变。

宿主重启后，同样的原生证据得出同样的 `id`。只有缺少调用 ID 的兜底情形，允许重启后变化一次。

终端跟随的 `id` 只在一次绑定内稳定，不带 `childId`。

选中项的 `id` 消失时，客户端关闭对应视图，不按名称或时间猜测对应关系。

`actions.stop.available` 表示该项当前可请求停止，执行时仍由主机核权。终端事件沿用既有形状，产物继续走原有的产物读取接口。会话协议版本、旧子代理接口和活动字段形状均沿用原值。 [Claude Code、Codex 与 DeepSeek Harness 样例](../../packages/runtime-protocol/test/fixtures/session-activities.json)

## Worker 汇报事件

`ConversationEvent.worker_reports` 是投递账本提供的可选字段。`reportId` 标识整次投递，`parts` 保存其中各条汇报，`omittedDetails` 表示合批时有内容超过投递上限。每条汇报包含 Worker 会话与名称、Agent、事件种类、实际发生时间和是否需要用户处理。用时以毫秒计，`reply` 是 Worker 的 Markdown 回复，`waitingItems` 提供等待事项的结构化预览。

可选的 `eventId` 标识单条汇报，与合批和投递路径无关。`workerTurnId` 保存已核验的轮次标识，`taskRequestIds` 保存该轮次已确认启动或插入的派工请求。用户直接在 Worker 会话里发送的消息可以没有派工请求。客户端忽略未识别的可选字段，旧汇报允许省略这些字段。

客户端根据 `kind`、`outcome`、`reasonCode` 和对应数据生成界面文案。模型使用原会话事件的 `content`，卡片使用结构化字段。`worker_reports` 缺失时按普通会话消息显示。各事件类型、合批和普通消息见[共享样例](../../packages/runtime-protocol/test/fixtures/worker-reports.json)。

## Worker 派活事件

`ConversationEvent.worker_dispatch` 是宿主派活投影的可选字段，沿用现有会话条目读取和刷新。旧客户端忽略新增字段。旧宿主、普通消息和没有派活证据的历史条目可以省略该字段，客户端继续显示原消息或工具行。

主控侧的 `tool-summary` 只从已记录的 `worker_send` 投影 `direction: "sent"`。状态取宿主最新记载，值为 `sent`、`queued`、`not-dispatched` 或 `unknown`，可选 `reason` 带宿主原因码。Worker 侧的 `user-message` 可投影 `direction: "received"`。只有收到的派活可以有 `source: "host-forwarded"` 或 `bodyStart`。后者是原消息 `content` 中的 UTF-16 正文起点，缺省表示没有需要截开的前缀。

`dispatchId` 标识同一次宿主派活。对方会话可读时才带 `peer.sessionId`，宿主已确认对应消息时可同时带 `peer.messageId`。仅有 `label` 或 `role` 的条目没有跳转入口。[共享样例](../../packages/runtime-protocol/test/fixtures/worker-dispatches.json)

## 旧客户端

[现网托管 Web 构建](https://remote.agentkib.com/build-info.json)仍依赖 `/info` 的探测字段、五个 Codex 旧读路径及部分旧控制路径。保留范围和逐条删除条件见[兼容代码登记表](../development/compat-registry.md)。

手机 App 上 TestFlight 前，只要求兼容 0.35.0 及更新主机。五个仅当前手机客户端调用的旧 POST 别名已移除，分别是 `delete`、`compact`、`terminals-clean`、`usage-limit-cancel` 和 `usage-limit-continue`。手机改用 `POST /managed/action`，在原请求体上带 `agent: "codex"` 和对应的 `operation`。仍发送旧路径的手机开发包会收到 404。

## 电脑间配对

目录行的 `pinned`、`pinningAvailable` 只在这条读取路径能写置顶时出现：`pinningAvailable` 为 `true` 表示可用，`false` 表示暂时不可用。不带这两个字段，表示这一行在这条路径上没有置顶。电脑间配对的目录行不带这两个字段（对端协议没有置顶写入），接收端收到也会丢掉。主机自己的目录里，子代理、辅助、执行类和已归档的行也不带；旧主机会在这些行上带 `false`。

已授权的电脑继续使用 TLS 1.3、帧版本 1 和原设备证书。新配对在同一个 TLS 帧版本上增加两个操作。

1. 发起端生成 32 个随机字节，发送 `pair-begin` 和 `commitment`。承诺是原始随机字节的 SHA-256，以小写十六进制编码。共享端只保留当前配对码的一组挑战，并返回自己生成的 32 字节随机数 `nonce`。每个成功开始计入五次上限。
2. 发起端用第一步的共享端证书指纹固定第二次连接，发送 `pair-finish`。请求带发起端随机数 `nonce`、共享端随机数 `challenge`、八位 `code` 和设备 `name`。共享端核对同一发起端证书、当前挑战、承诺、配对码和期限。成功后消耗配对码，返回待批准请求的 `id`、共享端 `name` 与 `expires_at`。
3. 两端各自计算六位校验数字。SHA-256 的输入依次是领域标记 `agentkib-peer-pairing-v2` 和一个零字节、发起端和共享端的证书 SHA-256 字节、发起端和共享端的随机字节。摘要的前八字节按大端无符号整数取模 1,000,000，补足六位。用户在两端比对数字后，由共享端批准。发起端仍用 `pair-status` 查询决定。

双方均需支持这两个操作才能新配对。旧 `pair` 直接被拒。新发起端在 `pair-begin` 收到旧式的 `revoked` 或 `request-failed` 时返回 `REMOTE_PAIRING_UPDATE_REQUIRED`。协议没有旧流程回退。新失败以固定代码区分校验不符、次数耗尽、过期和配对码错误。共享端本地状态可用 `pairing_reason` 读取次数耗尽和过期。

本机 IPC 在两轮交换期间可从 `status.outgoing_pairing` 按地址读到 `phase: "waiting-for-peer"`。交换完成后，发起端的 `pair` 回包带 `phase: "compare-digits"`、共享电脑名、校验数字和截止时间，原 `status: "pending"` 表示仍待批准。共享端通过 `status.pending[]` 读取同一个比对阶段。发起端到达批准期限时，连接状态为 `expired`，原因是 `REMOTE_PAIRING_TIMED_OUT`。共享端提前更换配对码导致原申请失效时，连接状态仍为 `expired`，原因是 `REMOTE_PAIRING_INVALID`。

## Devin 会话管理（U301）

会话能力沿用 `features.rename` 和 `features.delete`。客户端按会话读取能力，未登记的操作隐藏，明确返回 `available: false` 的操作置灰。下例表示该会话可以改名，当前 CLI 未声明删除能力。

```json
{
  "executionMode": "devin-print",
  "features": {
    "rename": { "available": true },
    "delete": { "available": false, "reason": "unsupported-operation" }
  }
}
```

改名提交现有的 `name`，删除仍走现有删除确认和权限检查。宿主重新核对工作区和会话锁。成功删除返回 `deleted: true`。原生响应丢失时，宿主只读核对会话库，证据不足时返回 `controlOutcome: "unknown"`。

### Devin 恢复命令

桌面本机会话的「复制恢复命令」沿用 `GET /managed/resume-command?sessionId=<会话 ID>`，经桌面 IPC 请求。宿主检查会话和工作区归属，只生成命令文本。客户端收到 `available: true` 后使用 `command`。配对设备请求 Devin 的恢复命令仍返回 `403 workspace_not_authorized`。

```json
{
  "available": true,
  "command": "cd -- '/fixture/project' && DEVIN_SESSIONS_DIR='/fixture/sessions' '/fixture/bin/devin' --resume 'brisk-otter'",
  "shell": "posix",
  "runOn": "host"
}
```
