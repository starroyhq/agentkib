# Claude Code 桌面与 Web 托管执行

已有终端可以使用独立的[连接终端插件](claude-code-terminal.md)，按最低版本与已验证能力开放，同一会话只保留一个执行者。AgentKib 后台续接与已连接终端自动按实际归属选择，用户不需要勾选交接。两种模式的发送、审批、附件及高级控制能力分别显示，不能互相外推。

桌面与 Web 共用会话界面。主机准入后经 `session.request` 交给 [Claude Code 的 SessionProvider](../../packages/backend/src/agents/claude/session-provider.ts)，托管执行使用本机 Claude CLI 的原生 `stream-json` 协议。原有 HTTP 路径保持兼容，旧的 `claude.managed` 由后端适配。
历史由 [Claude Code 的历史读取器](../../packages/backend/src/agents/claude/history-reader.ts)读取。可以准备新会话，也可以直接发送以续接有可验证 UUID、工作目录及主会话记录的空闲会话。每次启动及回收后重启都检查外部占用，不以用户确认代替内部校验。创建只预留会话身份，不提交模型消息；模型与设置发现可初始化原生 CLI，但不发送用户轮次。

旧会话不再经过独立的接管操作或回执。发送请求内验证原生身份、记录执行信息并按需启动进程，继续使用原发送请求 ID；打开会话和没有运行进程时修改设置都不恢复目标原生会话。设置先保存在宿主，模型目录通过隔离的临时进程读取；首次发送再应用所选设置。权限、操作锁、外部占用和消息回执校验保留，初始化失败不会自动重发。

外部终端占用与本地准备分别判断：没有托管 worker 且身份、工作区和回执已核对时，可以准备附件、文件引用、持续目标草稿，以及暂存模型、强度、权限与计划模式。设置仅写 AgentKib sidecar，不配置或恢复原终端。命令菜单可立即打开已授权的本地功能，原生命令目录则复用同工作区隔离初始化的报告。真正发送仍需已验证终端连接或独占执行环境，不能因为终端显示 idle 就另起同 UUID 的执行者。

未连接的旧会话从已验证日志读取最近主会话的模型和上下文用量。状态读取查看末尾最多 128 KiB，设置和用量查询可查找末尾最多 2 MiB，结果按日志版本缓存。历史模型只用于展示。用量取最近 API 输入、缓存读取与缓存写入之和，压缩后使用新报告。只有同一模型的原生报告给出窗口容量时才显示比例，缺少容量时只显示实际 Token 数。

桌面跨 Agent 会话导入是另一条经过预览、确认和目标回读的流程，详见[互通兼容矩阵](../sessions/interoperability.md)。发送、审批和托管能力由相应会话的能力与设备授权决定。

## 使用与边界

- 打开历史只建立观察。空闲会话直接输入并发送，后台自动启动；已连接终端按可信快照中的实际能力控制，不因连接成功而跳过发送门禁。外部占用且无法连接时显示“正在 Claude Code 中使用”和一行占用提示，保留普通输入框及可编辑草稿，按原能力禁用发送；终端只读观察时也不替换输入框。占用解除后自动恢复发送，分支仍在会话操作菜单，不再提供强制选择面板。断线、权限不足或结果待核对仍阻止控制。
- 后台进程运行时显示“在 AgentKib 中运行”；空闲约 10 分钟（可配置）后安全结束。最后订阅者离开时，等待当前轮次结束后安全回收；再发送时自动重新校验并启动。发现同一会话在外部打开时停止自己的进程，显示冲突提示并暂停后续调度，避免同时写入。
- 没有有效原生用量报告时，上下文用量显示“暂无数据”。这不代表额度耗尽；执行后的用量以 CLI 实际报告为准，AgentKib 不估算比例。
- Claude 目录标题优先级：匹配会话身份的 `custom-title`（用户改名）→ `ai-title`（CLI 自动生成）→ 有效索引标题 → 首条有效用户文本；工具结果、内部消息和附件不会成为标题。同类记录取最新一条。读取范围固定为日志头部最多 2 MiB／256 行，加上文件尾部最后 256 KiB（尾部的记录晚于头部，会覆盖头部）；每个文件的读取量有上限，并按修改时间与大小缓存，文件未变化时刷新目录不会重读。两段范围之外的原生改名或自动标题不保证同步，此时回退到下一级标题。刷新目录即可更新，无需修改原生日志。

- 基础托管执行支持 macOS/Linux，保留 Claude Code `2.1.263` 起的兼容检查；Windows 可查看历史和核对已有退出证明的插话回执。用哪一份 Claude Code：PATH 找到的与常见安装位置（如 `~/.local/bin`、`/opt/homebrew/bin`）里的，PATH 的排最前，取第一份不低于 `2.1.263` 的；PATH 上那份过旧时不再挡住别处更新的那份。只找到过旧的时原因为 `claude-cli-too-old`（界面说“版本过低，升级后可以在这里继续”），一份都读不出版本时才是 `claude-cli-unavailable`。识别会话是否被终端占用仍看 PATH 上那份，因为用户的终端运行的就是它。2026-10-09 新增高级控制要求 `2.1.286` 或更新版本。版本需完整匹配原生版本输出格式。版本门槛只决定是否尝试，实际帧、会话身份、模型选项及权限契约仍逐次校验，不代表所有后续 CLI 版本均完成真实验收：托管会话对 CLI 帧的处理验证到 `2.1.299`（2026-10-14 真机验收，见 `qa/claude-live-acceptance-2026-10-14.md`），更新的版本通过门槛不代表已验证，失败原因里会注明 CLI 版本。用户需自行安装并完成 Claude 登录或供应商配置（claude.ai 登录与 API key 都可以，见下文“登录与 API key”）；托管执行不读取、复制或下发登录凭据。额度采集是另一条路径，由第三方 sidecar 完成，可能读取凭据，见下文“额度采集与凭据”。
- 桌面启动时按项目统一的 CLI 发现规则查找 Claude（包括 macOS 的 `~/.local/bin`、Homebrew 等安装目录），并用同一解析路径完成版本验证和启动，不要求从终端启动 AgentKib，也不修改全局 PATH。找不到 CLI 或版本未经验证时仍禁用控制；不会跳过版本检查或自动安装 CLI。
- 在桌面开启 Web 与实验控制，再按需授予浏览器发送、审批、管理、组织、设置及高级控制权限。默认关闭，读取授权不包含工具审批；高级设置/目标/资源读取仍受 full access 和高级控制权限约束。
- 新建先保存工作区、请求身份和原生 UUID，新 CLI 使用 `--session-id=<UUID>`；续接已有会话使用 `--resume=<UUID>`。UUID、工作区及日志指纹仍在内部核对；外部历史变化后只在确认无占用、无未知回执且安全的空闲边界更新基线，不要求用户手动交接，也不会通过“最新会话”猜测身份。
- 桌面新建前按所选工作区读取原生模型和推理强度。临时 CLI 只执行初始化，关闭 hooks、MCP 和工具，使用不保存会话模式。目录读取失败时仍可按 Claude Code 默认设置新建。首页显式选择在创建前按工作区核对，启动首轮时通过 `--model` 和 `--effort` 应用。
- 后台续接启动前合并核对 `claude agents --json`、PID 登记与 `procStart`、进程命令行，并在运行中巡检；无法确认时保守拒绝。私有操作锁只约束 AgentKib 实例，无法原子约束官方 CLI；检测和停止不等于 Claude CLI 自带了写入锁。已连接终端由插件控制，不启动同 UUID 的后台执行者。
- 托管 CLI 按原生规则加载设置、CLAUDE.md、MCP 与 hooks，只对可信项目启用托管。用户的 `permissions.allow`、`permissions.ask`、`permissions.deny` 仍由 Claude Code 判定。AgentKib 用 `--permission-prompts host --permission-prompt-tool stdio` 接收 CLI 要求人工处理的请求。项目 Agent 的 `--allowedTools` 只预许可 `mcp__agentkib_workers`，普通 Bash 继续走原生规则。不允许后台任务时设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，并禁用相关调度工具。
- 未选择权限模式时，AgentKib 不传 `--permission-mode`。Claude Code 按自己的启动规则决定模式，用户可以用 `permissions.defaultMode` 指定默认值。`autoMode` 定制分类器，单独设置这一段不会启用 `auto`。Claude Code 2.1.302 起，未设置模式的 `--print` 会话默认用手动审批。显式选择权限模式时传入该会话的启动参数，由 CLI 按组织策略应用。用户的工具权限规则仍然生效。[Claude Code 权限模式](https://code.claude.com/docs/en/permission-modes)
- AgentKib 读取初始化响应的 `current_permission_mode`，也持续读取 `system/init` 和 `system/status` 帧的 `permissionMode`，其中 `manual` 视为 `default`。2.1.332 可在首条用户消息写入前报告模式，已有首发和终端接管检查会在报告与所需模式不一致时停止发送。2.1.299 实测只在首发后收到 `system/init` 的模式报告。缺少可识别的报告时实际模式保持未知。AgentKib 未观察到模式、用户未选过权限且 CLI 版本不低于 2.1.285 时，仍会提示可能以 auto 模式启动。
- 托管会话的权限菜单可以选择「自动批准」（`auto`）。Claude Code 对当前模型和配置的初始化确认决定这一项是否可用，模型或策略不支持时置灰。原生规则和分类器继续处理审批，明确要求人工决定的工具仍然会询问。`dontAsk` 和 `bypassPermissions` 继续只显示原生状态。
- 接管终端时核验原生权限模式、模型和工作目录。远程接管 `auto` 会话时，退出终端前先在同一工作目录和配置下初始化临时 CLI，确认 `auto` 和模型。这一步不恢复原会话，也不发送消息。终端释放后恢复原会话，首发前重新核验。核验失败时消息未派发，草稿和待发汇报可以继续使用。
- 轮次用时：stream-json（`--print`）的会话记录不写 `system/turn_duration`，用时只在 `result.duration_ms` 里。AgentKib 在 `result` 到达时把它随本轮最后一条 Agent 回复下发，并存进应用数据的执行账本（`claude_turn_meta` 表，按原生会话与消息 ID，每个会话保留最新 1000 条），读取历史时补回；会话记录自带用时（在终端里运行的轮次）时以记录为准。本期之前托管的轮次没有存下用时，仍不显示。
- 浏览器断线不等于终止模型执行；重连只同步快照，不重发请求。macOS 取消或退出会按父子关系捕获自有 Claude 进程树，核对 PID 与启动时间后清理，覆盖使用独立进程组的前台 Bash。无法确认完整清理时保留“结果未确认”，不报告安全释放；已脱离父子关系成为独立外部服务的进程不在清理保证内。

在桌面和配对网页发送时，宿主以实际写入时的状态为准。可以在四秒内等待本设备符合条件的轮次结束，同时复核权限、设置和写入者。同一请求号在途重放时，等原请求结清并返回原回执，只写入一次。「加入本轮」在派发前发现轮次结束时，符合条件的草稿会作为新消息发送，气泡接在交接时最后可见的回复后。派发后因轮次结束被宿主明确拒绝时，草稿保留，可点「重试」发一条新消息。

原生转录被确认移除的已接管会话，在空闲、没有在途写入、待办或未结清回执时会自动退出目录。未结清回执仍需保留时，会话显示「原生历史已移除」，有权限的用户可选择「从列表移除」。原转录暂时不可读或仍在其他已知位置时，保留目录条目。

## 登录与 API key

托管执行用的就是本机 `claude` 自己的认证，协议与登录方式无关：claude.ai 登录（`/login`）、Console API key、`ANTHROPIC_API_KEY`、`apiKeyHelper` 和第三方供应商配置都按 CLI 自己的规则生效。AgentKib 不读取这些凭据，也不替 CLI 选择。

- **环境变量只有 AgentKib 进程自己的那一份。** 托管 CLI 继承 AgentKib 启动时的环境，只覆盖上文那一个变量。从程序坞、访达、`open -a` 或桌面启动器打开的 AgentKib 不经过登录 shell，`~/.zshrc` 等文件里 `export` 的 `ANTHROPIC_API_KEY` 传不过来；只有在终端里直接运行 AgentKib 的可执行文件时才会继承。AgentKib 不会为此读取或执行登录 shell。可靠的做法是在终端运行 `claude` 用 `/login` 登录（凭据由 CLI 存进钥匙串），或把 key 写进 `~/.claude/settings.json` 的 `env`，或配置 `apiKeyHelper`。设置里的 `apiKeyHelper` 在设置预览中只显示“已配置”。
- **重试可见。** 请求失败时 CLI 自己按退避重试，并为每次重试发出 `system/api_retry`；AgentKib 把最新一次放进实时状态的 `apiRetry`（次数、上限、HTTP 状态、错误类别），桌面与 Web 的输入区显示“正在重试（第 3/10 次，HTTP 401）”，401 时附认证提示，可以随时停止本轮。2.1.311 对被拒的 key 会重试 10 次、约 3 分钟才结束本轮。
- **认证失败可恢复。** CLI 会结束当前轮次，宿主可从原生结果区分未登录和 API key 被拒。启用宿主登录保持后，同一 Claude 登录配置的待发项停在宿主。支持排队发送的客户端可把新消息加到队尾，登录保持继续生效。旧客户端直接发送时会收到登录失效的拒绝。确认开轮未执行的项用新的派发号回原位，中途已有进展的项在恢复时先续跑。官方状态能核实同一账号时自动恢复，无法核实或换号时仍需确认。自带 API key 的配置沿用失败结清，下次启动新进程读取设置。
- **桌面「去登录」** 打开系统终端执行 Claude Code 的官方登录。显式配置继续使用托管会话的配置目录，原生默认登录继续用默认模式，保留已有钥匙串登录域。
- 真实 API key 和第三方供应商没有在本期验收；上面的帧形态来自 2.1.311 对本地 API 桩的离线核对，见 `qa/claude-code-followups-2026-10-27.md`。

## 额度采集与凭据

托管执行和额度采集是两条独立路径，对凭据的处理不同。

- **托管执行不读取凭据。** AgentKib 只启动本机 `claude` CLI（`--print`，输入输出为 `stream-json`），沿用 CLI 自己的登录状态和供应商配置。AgentKib 不读取、复制或下发 Claude 的登录凭据，也不访问 Claude Code 的凭据文件或 Keychain 项。
- **额度采集由第三方 sidecar 完成，sidecar 可能读取凭据。** 额度由随应用打包的 CodexBar 采集（macOS 与 Linux 为带补丁的 CodexBarCLI 0.83.0，Windows x64 为带补丁的 Win-CodexBar 0.70.0）。它以你的用户环境运行 `dashboard --no-local-costs --provider …` 命令，只在你手动刷新额度，或开启“自动获取额度”（默认关闭）后启动。AgentKib 自身不读取下列来源：它解析 sidecar 输出的 JSON，保留标准化后的额度窗口、余额、重置时间以及 sidecar 报告的账号邮箱和套餐，并对错误信息脱敏。

依照上游配置，Claude 采集器可能使用以下来源；认证与来源选择由采集器负责：

- **网页 API：** claude.ai 的 `sessionKey` Cookie，从浏览器配置文件导入（文档列出的位置是 macOS 的 Safari、Chrome 系浏览器和 Firefox），或使用手动提供的 Cookie 头；请求发往 `claude.ai`。
- **CLI PTY：** 在伪终端里启动 `claude`，发送 `/usage`（可选 `/status`）并解析输出。工作目录是 CodexBar 自己的探测目录，探测留下的会话日志由它清理。
- **OAuth API：** 凭据来自 CodexBar 自己的 OAuth 缓存、文件 `~/.claude/.credentials.json`，以及作为后备的 Keychain 项 `Claude Code-credentials`；请求发往 `api.anthropic.com`。
- **本地日志统计：** 扫描 Claude Code 的 `projects/**/*.jsonl`（`$CLAUDE_CONFIG_DIR`、`~/.config/claude`、`~/.claude` 等位置下），读取助手消息里按模型记录的 Token 用量，用于计算费用。`dashboard` 命令在取得用量之后，会为已启用的 Claude 另做一次这样的统计。

本次升级不替用户选择新的认证来源。没有 CodexBar 配置时，AgentKib 生成的配置（应用数据目录下的 `quota/codexbar-config.json`，仅当前用户可读写）只启用已安装的 Provider，不写入密钥或 Cookie。已有配置（`$XDG_CONFIG_HOME/codexbar/config.json`、`~/.config/codexbar/config.json`、`~/.codexbar/config.json`）或 `CODEXBAR_CONFIG` 优先。Windows 使用其设置（包括 `CODEXBAR_CONFIG` 或 `%APPDATA%\CodexBar\settings.json`），诊断显示配置来源。

费用面板是独立的本机原生日志扫描，按 API 价格估算 USD，不是订阅账单或当前登录账号的消费。进入额度页可按需读取和更新；离开后遵守“自动获取额度”开关。原始日志、项目路径和凭据不会通过费用 IPC 返回。构建版本、补丁和隔离验证见[采集器说明](../development/quota-collector.md)。

不希望 sidecar 触碰这些来源时，保持“自动获取额度”关闭，也不要手动刷新额度。

## 审批行为

按 Claude 的 `can_use_tool` 请求展示工具名称、完整输入及权限上下文。支持本次 `allow` / `deny`；允许时回传原始 `updatedInput`，不发送 `updatedPermissions`，不持久保存建议规则。
拒绝不冒充取消整轮：Claude 会接收到拒绝并决定如何回应。已取消、过期、重复或 revision/轮次不匹配的审批不能提交。

已接入适配版本的选择式 `AskUserQuestion`：问题独立展示，通过 `/answer` 回传原生答案，要求浏览器发送权限而不是审批权限。支持单选、多选和自定义回答；收起问题卡片不会拒绝或取消请求。新式 text/number/preview 等未验证契约仍保持控制禁用并报告限制；不能用“允许工具”代替回答问题。权限请求里本版本不认识的字段不再终止会话，而是有界地展示给用户（最多 32 个字段，每个最多 4 KiB），回应仍只含这一次的决定与原始输入。需要自带界面才能完成的其他工具（`requires_user_interaction`）会被拒绝并附说明，不会被放行；未知的控制请求会得到错误响应（CLI 视为被拒绝），绝不默认放行。
从 2.1.285 起，前台 Bash task 通知仅在与当前轮次的原生 Bash 工具身份匹配时接受；后台升级、与当前 Bash 工具身份不匹配的前台任务，以及类型缺失或不属于 `local_bash`、`local_agent` 的任务启动继续拒绝，不因该兼容适配开放后台执行（允许后台任务时，转入后台的 Bash 与子代理改为记作后台任务，见下文“后台任务”）。从未在本轮开始过的任务的更新或完成通知（例如恢复会话时关闭更早进程的任务），以及轮次外到达的这两类通知，只观察、不终止会话。缺失的 `parent_tool_use_id` 按主线程处理，与 `null` 相同；既不是 `null`、也不是有界非空字符串的值既不当作主线程也不当作子代理，帧被忽略并计数，也不会创建、覆盖或完成界面中的工具条目；待审批与待回答状态保持不变。
子代理里运行的前台 Bash（帧带非空 `parent_tool_use_id`，其任务帧带 `owned_by_subagent` 或对应的 Bash 调用已在子代理帧里出现过）只做观察：不计入当前轮次的前台任务，不会因此终止会话，也不改变停止、本轮结束核对和进程树清理的行为；子代理里的 Bash 任务一旦转入后台，仍按上面的规则停止会话。子代理自身的任务帧（`task_type` 为 `local_agent`，以及只含 `local_agent` 的 `background_tasks_changed`）现在只观察、不终止会话，也不阻塞本轮结束；不允许后台任务时，后台 Bash、`local_agent` 以外的任务类型，以及 CLI 在 AgentKib 发起的轮次结束后自行继续的轮次（例如后台子代理完成后继续工作）仍会停止会话并给出原因；允许时见下文“后台任务”。子代理的 `stream_event`、`assistant`、`user` 帧不改变主线程的流式文字、用量与对话项：子代理的提示词、文字和内部工具只在会话活动面板打开的子代理记录里展示。发起子代理的主线程工具调用仍显示在主会话中。真机（2.1.299，Haiku 5.5）确认：子代理工具名是 `Agent`；设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` 后子代理前台运行（`task_started` 的 `task_type` 为 `local_agent`、`is_backgrounded` 为 `false`），会话没有被终止；带 `parent_tool_use_id` 的是子代理的 `assistant`、`user` 帧，`system` 的任务帧和 `control_request` 不带；子代理发出的 `can_use_tool` 请求带 `agent_id`；之后还有 `task_updated` 与 `task_notification`（按“未跟踪”计数，不影响会话）。这次没有出现 `background_tasks_changed`。只验证了这一种简单的单个前台子代理。
“请求已接收”与“本轮已完成”分开记录；同一会话执行时仍拒绝第二次普通发送。用户可显式选择 `next` 插入或加入 AgentKib 队列；普通发送失败不会被改成排队。只有关联本轮身份的原生终态可以确认完成。

上下文占用采用最近主会话 API 的 `input_tokens`、缓存读取和缓存写入输入之和，不包含输出，也不使用 `result.usage` 的轮次统计或 `modelUsage` 的累计计数。百分比根据本轮输入计数和同一轮、同一原生模型的 `modelUsage.contextWindow` 计算。新读数缺少窗口时，已有的完整读数会继续显示并标为过期。压缩期间跳过用量报告，主会话的 `compact_boundary` 给出有效的 `compact_metadata.post_tokens` 时先显示纯 Token 数，等下一份完整的普通报告再显示百分比。断线或闲置 worker 回收后，旧报告标记为过期，显式发送恢复 worker 并收到新的完整报告后恢复比例。`autocompact_state` 是压缩配置。只有 `system/status` 的压缩阶段锁定新发送和归属释放，停止及有效原生审批仍可操作。轮次是否完成以原生终态为准。

用量报告代次绑定当前 Backend 内的 runner 状态实例；新实例即使从报告编号 1 开始，也能取代旧实例的过期用量。闲置 worker 退休和重启复用同一状态实例，保留代次及报告编号。仅从持久快照恢复的旧用量不继承上一个 Backend 进程的报告代次。

## 对 CLI 行为漂移的容错

托管会话只认识验证过的帧。CLI 升级后出现不认识的内容时，不再一律终止会话，而是按下表处理：

| 情况 | 处理 |
| --- | --- |
| 不认识的、非控制类的顶层帧 | 忽略并计数，不改变会话状态；每种类型在后端日志里只记一行 |
| 不认识的 `control_request` | 回错误响应，CLI 视为请求被拒绝，会话继续；绝不默认放行；同一轮超过 1024 次视为输出已损坏并停止 |
| 权限请求里不认识的字段 | 有界地展示给用户，仍由用户决定允许或拒绝 |
| 需要自带界面的其他工具（`requires_user_interaction`） | 拒绝并附说明，让模型转告用户在 Claude Code 终端里完成这一步 |
| 子代理（`local_agent`）的任务帧，以及只含子代理的后台任务集 | 只观察，不终止会话，不使待处理的审批或问题失效 |
| 子代理的 `stream_event`、`assistant`、`user` 帧 | 不影响主线程的流式文字、用量与对话项。找不到子代理登记时记 `unregisteredSubagentFrames`，每个托管运行器只记一行日志，日志只含固定原因和可用的 CLI 版本 |
| 不允许后台任务时的后台 Bash；`local_bash`、`local_agent` 以外的任务类型 | 停止会话（原因码 `claude-background-task`）；允许时后台 Bash 与子代理见下文“后台任务” |
| AgentKib 发起的轮次结束后 CLI 自行继续（空闲时的主线程内容帧、轮次外的审批请求），且不是后台任务或定时任务引起的 | 停止会话（`claude-unrequested-turn`）；后台任务结束或定时任务到点时 CLI 自己开始的轮次见下文“后台任务” |
| 不属于任何轮次的 `result`：重启后 CLI 先发的空结果，或 CLI 开始处理这条消息之前到达的结果 | 忽略并计数（`strayResults`），不结束当前轮次 |
| 其余无法解析或前后矛盾的输出 | 停止会话（`claude-protocol-violation`） |
| `system/api_retry` | 只显示，不改变会话状态；新的流式回复、`assistant` 或 `result` 到达后清除 |
| 主线程 `authentication_failed` 或 HTTP 401 的错误 `result` | 本轮记为失败，会话保持可用（`claude-auth-failed`），进程随即回收 |

不允许后台任务时（偏好关闭、不是 macOS，或 CLI 早于 `2.1.299`），AgentKib 启动托管会话的 CLI 时设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，并覆盖用户环境里的同名值，让正常路径不出现后台任务与自发轮次。后果：模型不能再用 `run_in_background` 把命令或子代理放到后台，也没有自动转入后台；长命令按 `BASH_DEFAULT_TIMEOUT_MS`（默认 2 分钟）超时。用户在 Claude Code 的 settings `env` 里设置同名变量可能反过来覆盖它，所以上表的帧级处理独立成立，不依赖这个变量。`Monitor` 工具（2.1.322 有）不受这个变量限制：关闭后台任务时调用它，会话仍会停止。

停止之后，会话进入“结果未确认”。已派发的插话缺少启动帧或完整的结果 UUID 时，确认旧进程树已退出后可在会话页点“核对”。Linux 由独立监督进程回收已脱离进程组的后代，内核确认没有子进程后才记录退出证明。Windows 由 Job Object 确认受监督进程全部退出。Windows 核对时还按进程实例和原生会话检查外部写入者，只结算退出证明覆盖的插话回执。原插话的结果保留未知，其他回执和队列状态各凭自己的证据处理。支持发送的会话在安全检查通过后可发新消息。证据暂缺时可用“刷新状态”。原因会写入会话状态，在后端重启后保留。

主线程 `assistant` 帧带 `error: "authentication_failed"`，或错误 `result` 的 `api_error_status` 为 401，且收到完整终态时，会结束该轮并保留会话。技术详情随 `claude-auth-failed` 提供。宿主登录保持只在原生帧证明尚未执行时重新派发，缺少终态的工作继续核对原回执。其他带 `is_error` 的 `result` 仍按上面的规则进入“结果未确认”。

托管会话对帧的处理验证到 `2.1.299`；更新版本只作说明，不作门控，失败原因会注明 CLI 版本。2026-10-14 用真实 CLI 2.1.299 和 Haiku 5.5 做了真机验收（启动、一轮后空闲 20 秒、Bash 审批、前台子代理、MCP 工具审批、释放后用同一 UUID 续接），结果见 `qa/claude-live-acceptance-2026-10-14.md`。已确认：设置该变量后子代理前台运行；子代理帧的 `parent_tool_use_id` 形态；`can_use_tool` 的真实字段（`tool_name`、`display_name`、`input`、`description`、`permission_suggestions`、`blocked_path`、`tool_use_id`，子代理另有 `agent_id`，MCP 工具另有 `mcp_server: {name, source}` 与 `server_policy_ask_only`）；`echo` 等只读命令由 CLI 自己放行，不会发出 `can_use_tool`，要写文件的命令才会；一轮结束后空闲 20 秒内没有任何帧，也没有 `background_tasks_changed`；真实运行里出现过 `command_lifecycle`、`rate_limit_event`、`hook_started`/`hook_response` 等帧，均未影响会话。仍待确认：CLI 对 `error` 类型控制响应的反应、`requires_user_interaction` 的工具被拒绝之后的表现，以及 `ambient` 类后台任务是否会在更长的会话里出现（本次只跑了短会话）。后台任务完成后的自发轮次已在 2026-11-13 核对，见下文“后台任务”。

## 后台任务

macOS 上、Claude Code `2.1.299` 或更新版本时，托管会话默认允许后台任务：模型可以用 `run_in_background` 把 Bash 命令或子代理放到后台，较新的 CLI 还可以用 `Monitor` 盯一条输出流（2.1.322 有，2.1.299 没有）。偏好 `claude_background_tasks`（缺省为开），在桌面端 Claude Code 会话的“更多操作”里切换，只有这台电脑上的 AgentKib 能改，远程设备不能改；改动从下次启动 CLI 进程起生效。CLI 版本不够或找不到 CLI 时，开关说明原因并保持关闭。

- **记录。** AgentKib 按 `task_started`（`is_backgrounded: true`）与 `background_tasks_changed` 记下正在后台运行的命令（`local_bash`，含 Monitor）和子代理（`local_agent`），按 `task_notification` 记它们结束。描述经脱敏、截到 240 字节；同时最多 64 个，超出则停止会话（`claude-background-task`）。客户端只拿到每项的类型、描述和开始时间，拿不到 CLI 的任务 ID。
- **CLI 自己开始的轮次。** 后台任务结束，或 Monitor 报告一条事件时，CLI 会自己开始一轮来处理（先 `system/init`，再 `system/status` 的 `requesting`，没有 `user_message_uuids`）。AgentKib 把它当作单独的一轮（实时状态 `turnOrigin: "self"`，有自己的轮次 ID），可以停止、审批和回答；输入区上方显示“后台任务有了结果，Claude Code 正在继续”。只有在有后台任务正在运行、或有已结束还没处理的后台任务时才接受这样的轮次，每个结束的任务最多换来一轮（两个任务一起结束时 CLI 只开一轮，多出的额度留到下次）；其他轮次外的内容仍按上表停止会话。
- **哪个结果属于哪一轮。** AgentKib 发出的消息，以 `command_lifecycle` 的 `started`（或 `system/status` 的 `user_message_uuids` 含这条消息）为这一轮真正开始；在此之前到达的 `result` 属于 CLI 自己的轮次，忽略并计数，不会把这一轮提前结束。如果 AgentKib 刚发出消息、CLI 正好开始了自己的一轮，那一轮的输出会显示在这条消息的轮次里，它的 `result` 被忽略，这条消息的轮次等 CLI 开始处理它之后照常结束（在真实 CLI 上也按后台任务结束的同一刻发送测过，消息只被模型读到一次；那一刻 CLI 是否已经开始自己的一轮无法控制）。
- **定时任务。** `/loop`、提醒等用 `CronCreate`、`ScheduleWakeup` 安排的提示，到点时 CLI 也会自己开始一轮。AgentKib 按这两个工具（以及 `CronDelete` 和 `ScheduleWakeup` 的 `stop`）的结果，记下这个进程里还可能触发的定时任务：定时任务按 CLI 的规则最多留 7 天，`ScheduleWakeup` 按它的延迟（CLI 限在 60–3600 秒）再加 10 分钟。有它们时接受 CLI 自己开始的一轮，进程也不做闲置回收，否则周期超过空闲回收时间的 `/loop` 会随进程一起停掉。工作区 `.claude/scheduled_tasks.json` 里持久保存的定时任务（`durable: true`）若是这个会话建的，以后的进程同样接受它触发的一轮。不允许后台任务时，启动 CLI 带 `--disallowedTools=CronCreate,CronDelete,ScheduleWakeup`，模型安排不了定时任务。以前到点的那一轮被当作轮次外内容，会话进入“结果未确认”。2.1.323 实测（`claude-background-native.test.ts`）。
- **上限。** 没有人发送消息时，CLI 连续自己开始的轮次超过 25 轮，AgentKib 正常结束进程（后台任务一并结束），这一轮记为取消，会话保持可发送，输入区上方提示“Claude Code 连续自动运行了太多轮，AgentKib 已停止它和后台任务”（`continuationNotice: "background-limit"`）。下次发送启动新进程时提示消失。
- **空闲时的审批。** 没有进行中的轮次时，后台子代理发来的 `can_use_tool` 会被拒绝并附说明，不弹出审批。
- **进程与退出。** 后台命令运行在自己的会话和进程组里，CLI 进程被强行结束后它们仍会存活。macOS 上 AgentKib 按进程树结束进程，后台命令随之结束。后台任务仍只在 macOS 开放，Linux 的退出证明用于核对插话。有后台任务时进程不做闲置回收，空闲计时从后台任务全部结束后才开始。退出 AgentKib 会结束它们，退出确认会把这些会话列为“正在运行”。
- **停止只结束这一轮。** 允许后台任务的进程上，“停止”（包括停止 CLI 自己开始的一轮）向 CLI 发 `interrupt` 控制请求（带 `cancel_queued`），像在终端里按 Esc：CLI 立即应答，撤回还没回答的审批或提问（`control_cancel_request`），结束正在跑的前台命令（报成前台任务的会先报 `stopped`），丢掉已加入本轮、还没用上的消息，以 `error_during_execution` 结果结束这一轮；进程和后台任务都留着，后台任务结束后照常由 CLI 自己接着处理。AgentKib 把这一轮记为取消，不当作失败，也不报告这一轮的结果。2.1.263、2.1.299、2.1.323 实测相同（见[中断实测](../../qa/claude-interrupt-2026-11-13.md)）。CLI 5 秒内没有这样结束这一轮、应答里仍有排着的消息（`still_queued`），或进程正在启动、更换设置时，改为原来的做法：结束整个进程，后台任务一并结束。不允许后台任务的进程仍直接结束进程。
- **显示。** 输入区上方显示“后台运行中：<描述>”或“N 个后台任务运行中”；会话列表在没有轮次运行时显示同样的标记，目录在后台任务数变化时刷新。CLI 在会话文件里把通知记为 `origin.kind: "task-notification"` 的用户行，AgentKib 读历史时把它显示为 CLI 的一行说明（`<summary>`，Monitor 事件另附 `<event>`），不当作用户发的消息；在终端里跑过后台任务的会话同样如此。
- **重启后的空结果。** 进程在后台命令还在运行时被结束后，下次启动同一会话，CLI 会先发这个命令 `stopped` 的通知和一个空的 `result`（`num_turns: 0`），只在第一次重启时出现，三个版本都有，关闭后台任务时也有。以前这个空结果会被当成刚发出的这一轮的结果，下一帧随即被判为轮次外内容，会话进入“结果未确认”；现在无论是否允许后台任务都忽略并计数。CLI 会在下一轮自己把命令被停止的事告诉模型。

帧的形态用本地模型桩和沙箱里的真实 CLI（2.1.263、2.1.299、2.1.322）核对，13 份帧记录在 `apps/desktop/test/fixtures/claude-background/`，由 [后台任务回放测试](../../apps/desktop/test/claude-background-turns.test.ts)覆盖；真实 CLI（2.1.299、2.1.322、2.1.323）在 AgentKib 的进程管理下的验收见 [CLI 后台任务验收](../../apps/desktop/test/claude-background-native.test.ts)（设 `AGENTKIB_CLAUDE_BACKGROUND_NATIVE=1` 才运行）。详情见 `qa/claude-background-tasks-probe-2026-11-13.md`。没有用真实模型验收。2026-11-14 补测：CLI 自己开始的一轮里提问并回答（2.1.263、2.1.299、2.1.301、2.1.323），两个 Monitor 并发约 20 秒、期间不被回收（2.1.323，更早的版本没有 Monitor），在 CLI 开始自己一轮的同一刻发送（四个版本），`/loop` 与持久定时任务（2.1.323）。后台子代理在空闲时请求审批、几小时的长会话还没有核对；Windows 上不允许后台任务。

## 高级操作与产品语义

下列功能复用桌面和 Web 的会话面板。模型和权限等入口按 Provider 的声明显示，再由主机返回的实时能力、版本、平台和设备授权决定能否使用。暂不可用时置灰，原因显示在控件的悬停提示。

| 操作 | Claude / AgentKib 的行为 |
| --- | --- |
| 模型、effort、工具权限 | 模型和 effort 来自原生初始化发现，不写死供应商列表。会话级设置分别调用 `set_model`、`apply_flag_settings`、`set_permission_mode`；权限开放 `default`、`plan`、`acceptEdits`，受 CLI 确认时也可在会话内选择 `auto`。仅提交用户修改的字段；未选择权限时不传 `--permission-mode`，继承 CLI 配置，不假定为 `default`。实际模式取自 CLI 的报告并如实显示，CLI 没有报告时保持未知；观察到 `dontAsk` 或 `bypassPermissions` 时，“当前值”里的权限项置空并给出界面提示（见“使用与边界”）。保留已选值、已确认当前值及 pending/unknown 状态，不把“已提交”当成生效。模型能力匹配同时识别原生别名及实际模型 ID。单独选择 effort 默认值会清除该项覆盖并重新继承 CLI 配置，保留模型和权限；切换模型时也会清除不兼容的旧 effort。完整恢复默认清除全部会话覆盖，不写用户全局配置。 |
| 终端接管后选择模型 | 终端退出后采用原生主线程最后一轮的已核验模型，跳过子代理和不在主线程父链上的输出。证据缺失时留空，接管完成前模型和强度只读。接管后，空闲会话的窗口和项目 Agent 工具使用同一份托管设置。模型清单来自当前会话的原生初始化，进程空闲退出后保留最后一次确认的清单。首次接管还没有清单时，只做不发送输入、不保存会话的隔离初始化。选择别名或完整 ID 都在这份清单里解析。启动下一轮时，已选强度随模型一起传给 CLI。 |
| 运行中修改设置 | 关闭原生后台自主回合的托管会话可在运行中保存模型、强度和权限。当前工作进程继续完成正在运行的轮次。下一次 AgentKib 发送或调度时，宿主以已保存的设置恢复同一会话。 |
| 执行中插入 | 用原生 `priority: "next"` 用户帧提交。Claude 也可能在当前轮结束后用下一轮处理已接受的输入。AgentKib 按 CLI 报告的输入 UUID 核对开始和结果，等待期间保留该输入，下一条队列消息会等它结束。历史显示实际写入的位置。 |
| 重命名 | 更新 AgentKib 标题，并向已验证的原生主会话日志追加 `custom-title`。新建空会话在产生原生日志后再同步标题。 |
| 分叉 | 从已验证的原生主会话及已结束的 assistant 截止点，使用 `--resume`、`--fork-session`、`--resume-session-at` 准备新 UUID。准备后释放、重新发送或重启仍保留来源及截止点；执行前的原生身份校验绑定这些信息。未产生历史的空会话、无法验证的截止点不开放分叉。 |
| 删除 | 永久删除，需要整理权限。按 Claude Desktop 2.37337 的删除做法移除会话日志 `<id>.jsonl`、同名目录和旁边的 `<id>.ccr-tip.json`、`<id>.precompact.json`、`<id>.desktop-released.json`，以及配置目录里 `file-history`、`session-env`、`uploads`、`tasks`、`image-cache`、`debug`、`usage-data`、`startup-perf` 下属于这个会话的内容；不跟随也不删除符号链接，先删日志，日志删不掉时什么都不动（`claude-delete-failed`）。macOS 上 Claude Desktop 也有这个会话（`~/Library/Application Support/Claude/claude-code-sessions` 里的记录，含已归档）时拒绝（`claude-desktop-session`），请在 Claude Desktop 里删；读不到这些记录时同样拒绝（`claude-desktop-check-unavailable`）；其他系统不做这项检查。别的进程或终端桥接正在用时不删。删除后主机移除它的上传文件。 |
| 归档 | AgentKib 不再有自己的归档，Claude 会话只能删除；Claude Desktop 的归档是它私有的记录，不改。以前在 AgentKib 归档过的会话读出时按原来的取消归档处理：暂停，需要显式恢复队列或目标。 |
| 队列 | AgentKib 持久保存待办，支持添加、编辑、删除、重排、暂停和恢复。只编辑尚未派发的纯文本条目，附件引用保持固定；已领取、已派发及结果未知的条目不能编辑、删除或参与重排。编辑保留原设备归属；进入空闲后由宿主串行调度，优先处理用户队列，再继续目标。 |
| 目标 | AgentKib 持久保存目标、预算、步骤、执行身份、报告及用量；不是 Claude 的原生 goal API。可创建、更新、暂停、恢复、清除。 |
| 资源与历史 | 复用工作区文件/产物、只读 Git diff 和历史引用服务，每次读取和发送继续校验工作区及设备授权。浏览器提交主机签发的引用 ID，不提交任意本机路径；已验证会话上下文与工作区文件浏览是两种作用域。 |

模型设置读到后立即显示，目标读取可独立完成。首次准备原生模型目录时，选择器显示读取状态，失败后可在面板中重试。没有运行进程或已确认模型时，会话的历史模型来自已核验的主会话日志，最多从尾部查找 4 MiB。如果同时保存了待下轮应用的模型，桌面和 Web 的模型按钮会在首次读取设置后同时显示下轮设置和上次实际使用的型号。

队列与目标的每次自动派发都由宿主重新检查原设备身份、当前授权、工作区、控制开关和会话状态，复用现有请求回执与并发栅栏。撤销设备或权限不能由持久任务绕过。主机/Backend 重启后，待办和活动目标暂停，已派发但没有终态的步骤保留 unknown；不会自动续跑或重放未知请求。用户在面板中选择恢复后仍须通过当前权限和待核对状态检查。

目标步骤通过只绑定当前步骤的 loopback MCP 工具 `report_goal_step` 提交 `continue`、`complete` 或 `blocked` 及证据/剩余工作。报告先保存为待确认，只有对应步骤的原生成功终态才能推进目标；回复中的“完成”字样、HTTP 已接收回执或单独一条 MCP 报告均不能完成目标。缺少报告、失败、取消、结果未知或连续没有新增进展时暂停/阻塞，不自动宣告完成。

目标预算按对应原生结果的 `input_tokens + output_tokens + cache_creation_input_tokens + cache_read_input_tokens` 累计，与上方上下文占用百分比不同；不按输出文本长度估算。它限制是否启动下一步，不是正在运行一轮的硬 token 截断。预算已耗尽时停止下一步，有预算而缺少合法用量时暂停；用量缺口跨重启和目标更新保留，不能通过恢复或提高预算绕过。后续取得原步骤的实际用量可去重补账；否则只有明确移除预算才能恢复自动推进。仅更新目标文字不移除原预算，调整预算仍保留已累计用量。

## 作为项目 Agent 的 Worker

在桌面会话目录里打开负责人会话的「指派 Worker」，即可选择已有的 Claude Code 托管会话，包括还没发过第一条消息的新会话，也可选择已经退出且可接管的终端会话。首次派工时接管，沿用同一个工作目录和原生会话。项目 Agent 可以派任务、排到本轮之后、加入当前轮次、读取回复和停止当前轮次。加入当前轮次以 Claude CLI 的版本和本轮实时能力为准。

终端退出后接管 Worker 时，AgentKib 会分块回读原生转录，核实主线程最后一轮使用的模型。查不到可信模型时仍可接管，模型栏留空。如果没有另选模型或推理强度，续接不会传 `--model` 或 `--effort`，由 `claude --resume` 按原生配置决定。跑完后，只有转录能证明这一轮实际使用的模型时才回填显示。控件可修改时，用户或项目 Agent 可以用下一轮设置或 `worker_settings` 选择模型，从下一轮起使用。接管时须核实工作目录和会话身份。由派工触发的接管沿用记录里可核实且托管支持的权限模式，缺少证据时使用默认审批模式。

回填的模型只代表原生记录里已完成的一轮。仅有这种历史证据时，单独修改推理强度不可用；选定模型后可同时设置该模型支持的强度。恢复默认会清除显示用的旧模型证据，下一条消息按原生配置续接，并重新核实这一轮的模型。

轮次结束、开始等待审批或回答，以及用户在 AgentKib 里直接发送或停止时，负责人会话收到汇报。主机恢复后会按已有回执和原生记录补报已核实的结束。模型没有明确轮次终态时，主机保留未知状态。

开启代批后，项目 Agent 可以对符合条件的普通 Bash 或文件修改请求允许一次或拒绝。开启代答后，可以回答 Claude Code 的提问卡片。涉及扩权、工具规则或无法核实范围的申请都由用户处理。详见[项目 Agent](project-agent.md)。

## 斜杠命令

托管会话里以 `/名称` 开头的消息由 Claude Code 当作命令执行：内置命令作用于 CLI、它的设置或这台电脑，技能、自定义命令和插件命令展开为给模型的提示词。AgentKib 照常转发，限制只有两条，由共享规则 `packages/runtime-protocol/src/claude-commands.ts` 决定：

- 所有设备都不发送 AgentKib 跟不上的命令。`/clear`（别名 `/reset`、`/new`）让 CLI 换一个原生会话 ID，此前会被当作协议错误而停止会话；`/loop`、`/batch` 启动后台工作；`/goal`、`/rename` 和带参数的 `/model`、`/effort` 改的是 AgentKib 自己保存的状态。这些命令在 AgentKib 里都有对应的操作：
  - `/clear`：新建会话即可得到空白上下文，这条会话保留；`/clear` 不出现在 `/` 菜单里。
  - 腾出上下文：在桌面或 Web 的托管会话输入框中单独发送 `/compact`。会话可发送时，命令由原 Claude Code 会话执行。查看用量不会执行压缩。
  - 带参数时：输入框把 `/model <名称>`、`/effort <级别>` 改为下一轮设置，`/rename <名称>` 改为重命名，`/goal <目标>` 改为持续目标。`/model` 的名称按 CLI 在 initialize 时报告的模型列表匹配，电脑上的 AgentKib 服务和宿主用同一规则（`runtime-protocol` 的 `claudeModelOption`）各查一次：别名不区分大小写，也可以写完整模型 ID（例如 `claude-haiku-5-5`），保存为对应的别名；几个别名指向同一个 ID 时取具名的别名而不是 `default`。CLI 自己的 `/model` 还接受 `best`、`opusplan`、`sonnet[1m]` 等列表之外的名称，下一轮设置不接受：2.1.311 的 `set_model` 收到别名以外的名称时，会先用它向 API 发一次请求，名称无效时回复 `Model '…' not found`，这时设置已无法确认；完整模型 ID 换成别名后也不再发出这次请求。`/effort` 只接受 low、medium、high、xhigh、max；CLI 另有的 `auto`、`ultracode` 和拼错的级别由输入框说明可用的级别，不发请求。列表里没有的模型、所选模型不支持的思考强度不会改动设置：服务先拒绝，错误码为 `unsupported_model`、`unsupported_effort`，宿主再检查时回执原因为 `unsupported-model`、`unsupported-effort`。客户端都说明原因并保留草稿；完整访问的设备还显示“更改下一轮模型”，桌面会直接打开右下角的选择器。
  - 不带参数时：打开对应界面。桌面的 `/model`、`/effort` 分别打开右下角选择器的模型列表和强度滑条，网页打开下一轮设置；`/goal` 打开持续目标，这两处需要完整访问；`/rename` 打开会话操作面板。打不开时，`/model`、`/effort` 照常交给 Claude Code 报告当前值，`/goal`、`/rename` 显示说明。
  - 消息带附件、上下文引用或历史引用，或这项操作此时不可用时，只显示说明，不会丢掉附件。
  - `/loop`、`/batch` 没有对应按钮，要接着执行的消息请用待发队列或持续目标。
- 远程设备（配对的浏览器）只能用一组只汇报会话、或展开为提示词的内置命令：`/compact`、`/context`、`/usage`、`/init`、`/code-review`、`/security-review`、`/simplify`、`/verify`、`/recap`、`/deep-research`、`/dataviz`、`/claude-api`、`/run`、`/color`、`/focus`、`/fast`、`/agents`、`/reload-skills`，以及不带参数的 `/model`、`/effort`、`/output-style`、`/autocompact`、`/mcp`。其余内置命令可能不经审批就改动这台电脑。用 CLI 2.1.311 对本地 API 桩实测：`/config permissionMode=auto` 写入 `~/.claude/settings.json`，此后新会话以 auto 模式启动；`/autocompact 200000` 写用户设置；`/output-style Concise` 写项目的 `.claude/settings.local.json`；`/heapdump` 往桌面写约 23 MB 的堆快照。这些命令只能在这台电脑上的 AgentKib 或终端里使用。技能、自定义命令和插件命令照常发送；CLI 不认识的名称作为普通文字交给模型。

去掉开头空白后，以 `/` 加名称开头、名称后是空白或结尾的消息算作命令，`/private/tmp` 这样的路径不算。名称不区分大小写；别名按 CLI 目录的 `aliases` 和 2.1.311 的内置别名解析，一个名称可能对应多个命令时（例如项目里有同名命令）按更严格的规则处理。消息的每个文字块都检查。

后端在接受 send、steer、queue-add、queue-update、goal-set 时检查。目标每一步的输入以目标文字开头，按目标所属设备检查；编辑队列项时同时按编辑者和原设备检查。新进程初始化后、消息写入 CLI 之前，再按它刚报告的命令目录检查一次，覆盖 2.1.311 之后新增的内置命令。拒绝的请求记为 not-dispatched，原因码为 `claude-command-clear`、`claude-command-background`、`claude-command-goal`、`claude-command-rename`、`claude-command-settings`、`claude-command-owner-only`，客户端用四种语言说明原因并保留草稿。加入队列时还能发送、轮到时被新目录拒绝的条目不会发出，宿主暂停队列，与压缩中时的处理相同；删除该条目后恢复。

capabilities 附带 CLI 在 initialize 时报告的命令目录（含 `builtin`、`aliases`），没有进程时用上次确认的目录，不为读取目录启动进程；不能发送的设备拿不到目录。输入 `/` 时列出这台设备能用的命令：后台命令、`/clear` 和内部命令不列出，远程设备也不列出只能在本机使用的命令，并去掉只能无参使用的命令的参数提示。`/fast`、`/focus`、`/color` 也不列出：2.1.311 在托管会话里回复前两个不可用（`Fast mode is not available in the Agent SDK`、`/focus isn't available here yet`），`/color` 只改终端提示栏的颜色，AgentKib 里看不到。直接输入仍会发送，由 Claude Code 的回复说明。`/model`、`/effort`、`/rename`、`/goal` 显示 AgentKib 的说明和可选参数。会话还没运行过 Claude Code 时，菜单说明命令稍后出现。

历史里的命令按输入显示（`/hello world`）；本地命令的输出（`/context` 的用量表、`/compact` 的 “Compacted”）显示为 Agent 回复，与实时帧使用相同 ID。Claude Code 自己写的文字带 `cli_output`：本地命令的输出，以及 model 为 `<synthetic>` 的助手消息（例如 API 或登录错误的说明），历史和实时轮次都标记。客户端按原样显示这类消息：每个换行都换行，`<name>` 这类占位显示为文字，代码、标题和表格照常渲染；模型的回复仍按 Markdown 显示，原始 HTML 照旧去掉。CLI 自己附加的上下文不显示：`isMeta` 行（技能展开后的提示词、本地命令前的说明）和压缩摘要。已连接终端的发送受插件的实时能力和授权约束，见[发送和排队](claude-code-terminal.md#发送和排队)。

## HTTP、SSE 与 WebSocket

浏览器的 `/api/web/v1/managed/*` HTTP 操作和 SSE 实时订阅保持兼容。 `/api/web/v1/socket` 是可选的有界 JSON 请求适配层，不替代 SSE，也不转发任意 Backend RPC。它仅用于同源 Web 服务及其桌面 TLS/反向代理入口；托管网页到 LAN HTTP 的连接继续保留原有基础能力，不开放此 socket 或新增高级控制。原生桌面连接另一台主机的配对和能力范围见 [REMOTE.md](../remote/desktop-connections.md)，不因本次 Web 改动自动扩展。

- 升级请求必须带 Origin 并通过现有主机、来源和配对鉴权。每帧沿用握手身份，并重新执行 HTTP handler 的 cookie、CSRF、boot/revision、授权、capabilities 和回执校验。
- 帧结构为 `{ id, path, body?, csrfToken, protocolVersion: 2 }`；`body` 存在时为 POST，否则为 GET。不能提供 headers 或 deviceId。响应为 `{ id, status, body }`。
- 只允许受限的 managed/Codex 操作、设置/队列/目标/资源读取及回执查询。历史长读、SSE/实时流、附件字节上传、文件正文及任意路径继续走各自的 HTTP 服务。
- 单连接同一时刻最多一项请求；输入最大 64 KiB，响应最大 1 MiB。忙碌帧被拒绝而不进入队列；服务关闭时终止连接。断线、超时或未知结果不会触发自动重发。
- 公网 Relay 仅在 control 通道转发 `GET /api/web/v1/socket`，preview 通道与其他升级路径拒绝。桌面 TLS 代理在握手前后核对代次、租约、Host 和 SNI；Origin、Cookie 和帧权限继续由同一 WebAccessService 校验。握手上限 10 秒，撤销、租约过期或停止会关闭待连接和已升级的上下游。
- VPS 保持 TLS 密文透传，外层 frp WSS 与内层应用 WebSocket 各自独立。通用 managed 接口、队列、目标与回执仍属于桌面，不增加 broker API 或 VPS 存储；旧桌面必须包含对应转发实现才能使用公网 socket。

## 桌面、附件与恢复

- 工作区会话列表直接打开统一会话页，“新建会话 · Claude Code”使用通用新建输入框，预选工作区和 Claude Code。若旧工作区面板留下了未确认的操作，先用原请求身份查询回执，确认已经创建或分支时打开已存在的会话。桌面 IPC 由宿主赋予本机 owner 身份，浏览器使用配对设备身份，不能提交本机文件路径。
- 图片支持 PNG、JPEG、WebP、GIF，校验实际编码头和尺寸；Claude 单图原始数据不超过 4 MiB，单条图片合计不超过 12 MiB，边长不超过 8000。普通文件最多 10 个、单文件 25 MiB、消息总量 100 MiB。文件作为受管理副本交给 CLI，由其工具权限决定能否读取；上传成功不保证模型能理解格式。
- 图片格式校验和 CLI 原生图片块传输不代表所选上游模型具备视觉能力。自定义渠道需选择支持图片输入的模型；例如 DeepSeek 官方能力表将 `deepseek-v4-pro` 列为仅文本输入、`deepseek-flash` 列为文本及图片输入。AgentKib 不因识图失败自动切换模型，实际验收按所选模型单独记录。见 [DeepSeek 模型能力](https://api-docs.deepseek.com/api/list-models/)。
- 活动或未知请求引用的附件不能删除；跨重启保留。明确完成或未派发才结算引用。重复请求校验原始输入指纹；即使附件已按保留规则删除，也不会重新派发旧请求。
- 桌面文件浏览复用注册工作区内的文件与产物服务；HTML/媒体在隔离浏览器预览，不把 HTML 作为 Electron 页面执行。Web 继续按文件权限校验，LAN 上传仍禁用。
- 操作回执共用会话账本，Claude 元数据保存在应用数据目录 `claude-managed/` 的版本化文件。客户端遇到超时或断流会自动查询原请求回执。只有原生记录中与该请求精确对应的用户消息才能补证已执行。两分钟后仍无法确认时，原控件可通过「继续」放弃这次核对，并恢复尚在本窗口保留的发送草稿。继续不会发送消息或重用原请求 ID。原生进程的所有权和实际轮次仍须通过 Provider 校验。
- 正常释放仅在本轮已结束且自有进程停止后完成；运行中先取消并等待确认。旧审批/问题不能跨轮次或重启继续使用。最多 8 个执行进程；私有锁不能约束官方客户端，也不承诺跨客户端原子排他。
- Linux 和 Windows 的桌面与配对 Web 都可核对已有托管会话的插话回执，仍需设备管理权限。两平台的桌面和配对 Web 保留只读历史及现有独立续接能力。Claude Desktop Chat/Cowork 不在本功能范围。

桌面和配对 Web 的待发队列把暂停和恢复放在首项右侧。托管会话开始派发一条消息后，正常会话的待发区会移除该项。会话写入锁定时，仍可按权限移除未被认领的待发项。若从锁卡建立分支，等新会话确认并可打开后才转移草稿和附件。分支未确认或被拒时，原稿留在原会话。

诊断导出使用 16 位十六进制短指纹关联发送、宿主准入与回执。配对连接有可核验的入口记录时，导出标出直连或中继，省略消息正文和原始会话、设备及请求 ID。

## 开发验收

- 自动化测试默认使用隔离数据和合成历史。托管和终端请求的回归测试见 [会话行为基线](../../apps/desktop/test/session-baseline/)。
- 本次通用协议、前端、宿主调度和 WebSocket 的验收见 [2026-10-09 QA](../../qa/claude-remote-parity-2026-10-09.md)；早期原生执行证据保留在 [2026-09-30 QA](../../qa/claude-managed-2026-09-30.md)，不外推到新增能力。代码测试通过不等于真实模型、桌面/Web 全工作流、生产中继或实体手机已验收。
- 公网 Relay 转发的两仓库同步另见 [Relay 离线验收](../../qa/claude-relay-sync-2026-10-09.md)，包括真实 frp、桌面 TLS、WebAccessService、Backend 与合成 CLI。跨仓测试显式启用，默认测试中的跳过不计为真实隧道通过。
- 真实测试每例单轮，保留 attempt 记录；超时或结果未知后不自动重试、切换模型或复制凭据。
- 不调用模型也能核对 CLI 的实际帧：本地 Anthropic API 桩加 `ANTHROPIC_BASE_URL`、假 key、隔离的 `HOME` 与 `CLAUDE_CONFIG_DIR`，再用只放行 localhost 的 `sandbox-exec` 配置运行 CLI。做法和结果见 [2026-10-27 QA](../../qa/claude-code-followups-2026-10-27.md)；斜杠命令的探测与验收见 [斜杠命令 QA](../../qa/claude-code-slash-commands-2026-10-27.md)。
- 升级 Claude Code 时，用隔离会话核对终端中带 `summary` 的中途摘要仍能在 AgentKib 历史中显示，隐藏思考仍不可见。这项识别依赖在 Claude Code `2.1.334` 核对过的内部 protobuf 布局。对标记为 `thinkingDisplay: "updates"` 的主线程助手记录，AgentKib 解码 `thinking` 块的 base64 `signature`，读取字段 2（签名数据）→ 字段 1（元数据）→ 字段 8（类型），只接受字节值 `narration`。布局未公开，字段缺失、格式不符或类型不同都会省略这段。核对时同时跑[中途摘要回归用例](../../apps/desktop/test/claude-visible-updates.test.ts)。
- 公开分发前仍需另行确认第三方接入边界。本机 CLI 验证不表示已获得订阅额度接入许可。

参考：[Claude 官方 SDK 控制协议](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py)。未引入 SDK 或新生产依赖。
