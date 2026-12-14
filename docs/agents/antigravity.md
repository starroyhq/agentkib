# Antigravity 接入与会话能力

Antigravity 不能直接复用 Gemini CLI 的会话适配器。两者共享 `GEMINI.md`、`.agents/skills` 和 MCP 配置约定，但会话存储、控制协议和可验证能力不同。AgentKib 将配置资产适配与会话协议适配分开实现。

## 在 AgentKib 中使用 CLI 会话

macOS 上安装并登录官方 Antigravity CLI 后，在 AgentKib 选择工作区并发送首条消息以新建会话。新会话写入 AgentKib 的共享槽，Antigravity App 可以保持打开。指派时在主控会话的项目 Agent 面板选择该会话。需要继续旧 CLI 默认库会话时，先退出 Antigravity App、IDE 和外部 `agy`。

一个共享进程最多同时运行两个轮次，其余轮次进入队列。「重启 Worker」在原槽按原 ID 接回该会话。显式删除会撤下目标会话的目录行并保留退役记录。AGY 1.5.27 未声明 `session/delete`，原生文件仍留在槽内。

新建会话时，如果两个轮次都在等审批，AgentKib 会先提示忙，不创建新会话。其他情况下，首条消息等待执行名额的时间最多为 10 秒。超时后消息保留为草稿，不会自动补发。请先处理待审批项，等一个轮次结束后再查看会话列表。若新会话已出现，请在该会话中发送，避免重复新建。

共享槽里的轮次可以运行超过五分钟。宿主收到该轮新的回复、推理文本或工具进展时会重新计时。工具运行期间，输出快照中的非空白文本量超过此前最高值也算进展。重复上报相同内容不会重新计时。连续五分钟没有进展时，原生任务可能仍在运行。若显示结果未知，重新打开会话可以查看本轮的首条输入和最近的内容，不能据此认定任务已停止或重复派工。

等待审批时，该轮仍占用一个执行名额，等待用户的时间不计入原生响应限时。发送后暂时读不到历史时，留在会话页收到审批请求也会自动核验一次。核验通过后可直接审批或停止当前轮次。重新打开会话时也可先处理审批，历史记录在该轮结束后再加载。最后一项审批答复送出后，宿主重新开始计时。连接确实中断时，旧审批不会自动重发。

App／IDE 会话、同时存在于 CLI 与 App／IDE 存储中的会话，以及 Windows／Linux 上的本机历史仅供浏览。Antigravity 暂不可担任项目 Agent。App 和 IDE 的本地历史也可以用于预览和交接到支持的目标。

桌面「设置 → Agent 与集成 → Agent」可停用 Antigravity。重新启用后请检查暂停的队列，再手动恢复需要继续的工作。管理员可以通过 `AGENTKIB_ENABLE_ANTIGRAVITY_ACP=0` 仅关闭 ACP，保留本地历史。

### 工具权限和文件读取

新建会话时可在「工具权限」里选档，已有会话可在两轮之间调整。自动档需要完全访问权限。实测 agy 1.5.27 的 ACP 新会话没有沿用终端设置文件中的 `agentMode`。

macOS 上，共享进程使用系统登录用户的主目录初始化命令沙盒，认证目录和会话库仍由宿主分别指定。若旧进程报 `$HOME is not defined`，请在各轮结束后更新并重启 AgentKib。「重启 Worker」只接回单个会话，可能继续沿用旧进程。自动档下，CLI 仍会根据权限规则决定是否请求审批。

收到 CLI 的 `read_file` 请求时，审批卡显示核对过的文件路径。有审批权限的用户可以允许一次或拒绝。即使文件在工作区内（例如 `.git/HEAD`），AgentKib 也不会自动放行。路径或参数无法核对时，用户可以停止本轮。共享槽会话无法在 Antigravity App 里处理审批。

## 当前适配基线

| 组件                   | 已验证版本 | 用途                                                                                 |
| ---------------------- | ---------- | ------------------------------------------------------------------------------------ |
| Antigravity CLI        | 1.5.14、1.5.27 | 1.5.14 验证默认库。1.5.27 验证共享槽、会话级关闭及接回。 |
| Antigravity ACP server | 1.1.1      | 旧版独立服务，仅用于读取历史（列出和加载会话）                      |
| ACP protocol           | v1         | `session/list`、`session/load`、`session/resume`、`session/prompt`、`session/cancel` |

macOS 的 ACP 默认可用。启动和版本探测都会核对实际可执行文件的 Apple Developer ID 签名、Google Team ID 及本机架构。`AGENTKIB_ANTIGRAVITY_ACP_BIN` 只提供查找路径。Windows 和 Linux 继续通过本地记录浏览。

共享槽使用同一认证目录的一把宿主互斥锁。接回前核对槽、原生会话、登记的工作区和数据库身份，直接调用 `session/resume`。显式读取历史使用同槽的 `session/load`。外部 CLI 或无法核验的进程仍会阻止写入。默认库沿用原有进程检查和历史来源。

关闭单个会话或会话 Provider 时，共享进程可继续服务其他会话。空闲回收或宿主关闭才会主动结束共享进程。共享进程自行退出时也会结算租约，锁在进程组确认退出且退役落盘后释放。

上下文占用仅接收原生 `usage_update.used` 与 `size`，缺失或无效时保持未知。连接声明可选的 ACP v1 `session.compaction` 扩展；收到压缩通知时按原生 `compactionId` 保存有界生命周期、摘要块及 nullable patch，首次接收位置保持不变，历史允许从终态开始。未知状态不能确认压缩结束；压缩结束也不能确认当前轮次结束。压缩期间禁用新发送，保留停止及有效原生审批；没有这些通知时只依赖原有运行状态锁。扩展处理与离线测试通过不证明已安装服务器实际会上报它们。

压缩期间的合法用量报告保留为待确认候选，包括连续压缩或模型切换后开始的压缩。压缩结束后仍显示“用量待更新”；只有普通请求或输出边界之后的新原生报告才能恢复当前占用比例，结束通知本身不会使候选报告变为当前值。

每次新建 ACP runner 都分配当前 Backend 内递增的用量报告代次。重连后的报告编号可以重新从 1 开始；桌面和 Remote 持续订阅时，也能按代次撤销旧实例报告并接受新报告。模型切换、压缩和同一连接内的状态更新保留该代次。

## 本机 App / IDE 只读浏览

会话目录独立发现 `~/.gemini/antigravity`（App）与 `~/.gemini/antigravity-ide`（IDE），不要求安装 ACP。只读打开 `conversation_summaries.db`，或读取 `agyhub_summaries_proto.pb` 的已核验摘要字段；只将有可信工作区、原生 ID 与对应历史文件的条目加入项目。迁移到两个目录的同 ID、同工作区会话择更新时间较新的来源，时间相同时优先使用 App，只显示一份。缺少摘要、无法证明工作区的孤立 `.pb` 不猜测归属。

桌面、Web 和手机通过有界的后台 Worker 串行读取本地 SQLite 搜索索引和 protobuf 摘要。搜索和导入预览也用同一份本地历史。本地历史读取直接走文件。已有索引中仍能核验本地归属的会话继续列出。

带本机引用或有 App／IDE 会话文件的会话，从 SQLite 搜索索引尾部按页读取可见正文，App 退出后也使用此来源。按原生 step 和 UTF-8 字节偏移恢复文字顺序。运行中的数据库使用 SQLite 只读事务，已关闭的 WAL 库读取时不会创建辅助文件。分页游标绑定读取来源，原有 ACP 游标仍经 ACP 翻页。本机游标也绑定数据库和 WAL 的版本。索引只覆盖部分正文时显示部分历史，缺少可读正文时只显示可核验的元数据。

已有会话 ID 会与同一工作区中可核验的本地记录关联。可读的部分历史沿用导入预览、脱敏、损失确认和回读验证流程。

验证入口：`antigravity-local-store.test.ts`、`antigravity-local-runtime.test.ts`、`antigravity-history.test.ts`、`antigravity-local-readonly.test.ts`、`antigravity-modern-acp.test.ts`、`antigravity-runtime-scope.test.ts` 和 `antigravity-continuation.test.ts`，位于 `apps/desktop/test`。使用隔离目录、合成 SQLite/Protobuf、只读 HTTP fixture 与合成 ACP 子进程，不依赖用户凭据或模型调用。

## 已实现范围

- 发现 `agy` CLI 和 Antigravity 桌面应用。
- 读取全局 `~/.gemini/GEMINI.md`、`~/.gemini/antigravity-cli/settings.json`、`~/.gemini/antigravity-cli/skills`、`~/.gemini/antigravity-cli/rules`、`~/.gemini/config/skills` 和 `~/.gemini/config/mcp_config.json`。资产目录同时扫描 CLI 暂存插件 `~/.gemini/antigravity-cli/plugins/*` 与全局插件 `~/.gemini/config/plugins/*`。
- 读取和生成项目 `AGENTS.md`、`GEMINI.md`、`.agents/skills` 与 `.agents/mcp_config.json`；规则扫描支持 `.agents/rules` 和兼容路径 `.agent/rules`，同名时以新路径为准。有效上下文只纳入可确认常驻的工作区/全局规则；Manual、Model Decision、Glob 及未知激活模式保留为资产并显示预览警告。远程 MCP 使用 `serverUrl`，并保留未知 JSON 字段。
- 仅有 `GEMINI.md` 的项目若将其规则提升为共享规则，生成 `AGENTS.md` 的同次变更也会清理 `GEMINI.md` 中的重复内容，即使尚未启用 Antigravity；无法确定旧专用规则与编辑后的规则如何合并时，预览会要求先协调原文。
- 加载项目根 `.agents/plugins/*`、全局 `~/.gemini/config/plugins/*` 以及 CLI 暂存目录 `~/.gemini/antigravity-cli/plugins/*` 中通过 `plugin.json` 校验的插件规则。CLI 插件按官方自动发现语义默认启用，并尊重已验证的配置覆盖和 manifest 默认禁用值；无法解析的显式状态会失败关闭并告警。名称冲突或带有无法可靠解释的 `rules.json` 时同样排除并告警。
- 原生 MCP 迁移会保留无法转换的配置：带静态 OAuth 客户端配置或显式 SSE 传输的服务不会标为可自动迁移；未声明传输的远程服务仍需通过迁移前连接探测。

## CLI 写入保护

发送前宿主会核对 App／IDE 进程和 CLI 空闲时的文件身份。已登记的 CLI 子进程须有完整的同路径进程链。进程检查依赖启动名，无法识别改名的外部 `agy` 副本。空闲记录有变化时先重新加载再发送。每次加载均按 AgentKib 记录恢复模型和权限档位，加载和主动改设置均核对 CLI 回读值。运行器也会保存 CLI 自己报告的权限档位变化，供下次加载使用。

## ACP 历史记录

以下记录描述早期 ACP 实现。当前写入范围见本页开头。CLI 1.5.14 的历史验收见 [`qa/antigravity-cli-2026-11-23.md`](../../qa/antigravity-cli-2026-11-23.md)。

- **安装引导**：Antigravity App 不包含 CLI。“设置 › 工具与更新”提供官方安装命令供复制（macOS/Linux `curl -fsSL https://antigravity.google/cli/install.sh | bash`，Windows 为对应的 PowerShell 命令），AgentKib 不替用户执行远程脚本。CLI 装在 `~/.local/bin/agy` 也能被发现。
- **与 App 共用会话**：`agy acp` 的 `session/list` 列出的就是 Antigravity App 的会话。实测 ACP 列出了 App 库里 40 条会话中的 38 条。相同会话只显示一份，ACP 确认可控制时优先使用该来源，只在 App/IDE 本地存储里的条目仍然只读（“请在 Antigravity 中继续”）。
- **受控 Agent**：Antigravity 加入 `MANAGED_AGENTS`。新建会话时在所选工作区 `session/new`，按选择设置模型、推理档位和模式后发出第一条消息。宿主在一个不发消息的临时会话中读取原生默认值和权限档位，再逐个切换模型，按各自的 `thought_level` 列出推理强度。未核实的档位不展示。创建时宿主还会按目标模型的最新回包核对强度。不支持时返回 `unsupported-effort`，不发送首条消息。
- **设置**：使用原生会话 `configOptions` 的权限档位、名称和当前值。权限改动在两轮之间调用 `session/set_config_option`。新会话直接继承原生默认；续接只恢复 AgentKib 保存的推理档位（`thought_level`），模式和模型沿用原生会话。仅完全访问设备能选择自动执行或语义未核实的档位。受限设备新建时，首条消息也须以已核实的交互档位启动。
- **审批**：CLI 的工具参数与旧服务不同（命令为 `CommandLine`，编辑为 `Path`、`Target`、`Replacement` 加上差异），AgentKib 先映射到既有的核对规则：命令显示命令行，编辑以差异显示。对于能完整展示工具名和参数的具名 MCP 请求，也可在会话中审批。参数被脱敏、缺失或无法核对时不可审批。只提供 CLI 给出的“允许一次”和“拒绝”。 若权限帧只给出 MCP 工具名，项目 Agent 的同名工具也走这套逐次审批。代批在原生写出前再次核对委派范围。
- **项目 Agent 协议夹具**：测试验证 `agentkib_workers` 只匹配回环端点实际登记的完整工具名。ACP 停用期间，界面上的负责人和 Worker 操作保持置灰。
- **失败原因**：一轮没能运行或完成时，会话保持可用，输入框上方说明原因：额度或速率限制（`antigravity-usage-limited`）、未登录（`antigravity-login-required`，在终端运行一次 `agy` 登录）或其他失败（`antigravity-run-failed`）。
- **附件与运行中发送**：空闲 ACP 会话按原生协商支持图片和文件。普通文件使用 Markdown 链接，并按协商提供资源内容或链接。内嵌内容合计上限 600 KiB。运行中的消息仍按队列在一轮结束后发送，队列与新建会话的首条消息接收文字。

## 官方接口尚未提供的能力

ACP v1 的 `session/new` 没有导入外部历史的参数。Antigravity CLI 1.2.7 也没有把任意外部 transcript 创建为目标原生会话的稳定命令。因此 Codex/Claude Code → Antigravity 的原生历史导入保持 `native-history-import-unsupported`，不会降级后仍标记为原生导入。

旧版独立 ACP server 使用自己的会话存储（新版 CLI 的 `agy acp` 与 App 共用会话，见上文）。尚无公开稳定接口证明它可以完整列出或控制 Antigravity Desktop/IDE 与 `agy` CLI 已有的全部会话。ACP 来源只索引服务端返回的会话。服务端还须支持 `session/load` 才能读取正文，否则仅展示元数据。未安装可选 ACP server 时，ACP 来源为空，本机 App/IDE 的只读来源仍可使用；不会把 ACP 能力扩大解释为对现有 Desktop/IDE 或 CLI 会话的控制。

## 升级后恢复队列和汇报

升级时，激活前遗留的 Antigravity 队列先暂停。请在会话中核对后点「恢复」。可能已派发的旧项留待核对。升级和额度重置都不会自动重发这些项。

等待恢复的 Antigravity 汇报计入项目 Agent 面板。请在该面板恢复委派，继续投递已核实未派发的汇报。没有归属证据的旧汇报按原有规则投递。

## AgentKib 里删除已绑定会话

删除只对已有宿主绑定、仍属于原工作区的默认库会话开放。会话有运行轮次、待审操作、排队或未确认回执时，先结清再删除。删除会关闭 AgentKib 持有的会话进程，撤掉 AgentKib 的会话记录，并保留原生默认库里的会话。重启和刷新不会补回已删除的会话。

## 源码与验收

[Antigravity 会话 Provider](../../packages/backend/src/agents/antigravity/session-provider.ts)发布控制能力和可用状态。[历史读取](../../packages/backend/src/agents/antigravity/history-reader.ts)处理本机 App／IDE 与 ACP 记录。已有待发消息仍保存在 AgentKib 的[串行会话队列](../../packages/backend/src/sessions/serial-session-queue.ts)。

[会话基线](../../apps/desktop/test/session-baseline/antigravity.test.ts)覆盖 ACP 会话的发送、停止、审批和排队，以及未核实的控制保持不可用。[CLI 控制测试](../../apps/desktop/test/antigravity-cli-control.test.ts)覆盖首轮设置、轮次之间修改选项、项目 Agent 工具审批以及有明确原因的轮次失败。 [A3 合成验收](../../apps/desktop/test/antigravity-a3.test.ts)覆盖主控工具接线、撤权和重复审批、停止、队列、重启回执与汇报。

完整验收定义、八个跨 Agent 方向、A01–A14 场景和证据要求见 [`qa/ANTIGRAVITY-ACCEPTANCE.md`](../../qa/ANTIGRAVITY-ACCEPTANCE.md)。其中 A05 是整体放行条件：只要 Codex/Claude Code → Antigravity 仍不能创建可重启、可继续的 Antigravity 原生历史，完整支持就不能验收通过。


受管共享进程最多同时执行两轮。新建携带首条消息时，宿主先占一个名额。两个名额已占用时，本次会话未创建、消息未发送，原请求回执记录 `antigravity-capacity-busy / not-dispatched`。用户可以等任务结束后重新提交。名额可以被待批或结果待确认的轮次占着。重放同号只返回原结果。
