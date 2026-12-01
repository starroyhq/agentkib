# 架构约定

## 进程与包

| 部分            | 位置                                                                             | 职责                                                                                                                                                                 |
| --------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本机后台        | `packages/backend`，Electron 入口 `apps/desktop/electron/backend-entry.ts`       | 管理工作区、会话发现和原生历史、设置、项目 Agent 编排、资源及本机数据。通过 Provider 实现会话读写。                                                                  |
| Electron 主进程 | `apps/desktop/electron/main`                                                     | 管理窗口、托盘、更新和其他系统集成，连接本机后台，提供 IPC 和远程传输，并在入口鉴权。                                                                                |
| Preload 与前端  | `apps/desktop/electron/preload`、`apps/desktop/src`、`apps/web/src`              | Preload 提供收窄的桌面 IPC 接口。桌面和 Web 应用各自负责导航及平台接线，共用会话界面和主机客户端。                                                                   |
| 共享会话界面    | `packages/session-ui`、`packages/conversation-state`、`packages/session-catalog` | 共用会话组件、状态和目录。桌面和 Web 通过各自的 `session-platform` 注入组件、客户端及平台操作。                                                                      |
| 远程访问        | `apps/desktop/electron/main/web`、`apps/desktop/electron/main/push`              | Web 和手机通过局域网或账号中继访问主机 HTTP API，使用配对设备凭据。主机在 HTTP 边界处理请求来源、CSRF、限流和 SSE，通知经中继投递。手机客户端位于独立 Flutter 仓库。 |
| 协议            | `packages/runtime-protocol`、`packages/web-client`                               | Runtime 协议包定义方法、数据结构及 Provider 声明。Web 客户端封装主机 HTTP API，供 Web 以及桌面会话适配层使用。                                                       |

同一用户下，同版本的开发版和正式版通过已认证的本地 socket 或命名管道，以 JSON-RPC 连接单个共享后台 `backend.cjs --local-runtime`。后台持有独占锁，下一版本在旧后台退出后接手。隔离开发模式使用独立数据目录和运行时。

## 协议契约与版本

主机与客户端共用的协议版本、能力键、路由及错误码以 [`packages/runtime-protocol/remote-contract.json`](../../packages/runtime-protocol/remote-contract.json) 为准。改契约后运行 `node packages/runtime-protocol/scripts/generate-remote-contract.mjs`，更新 TypeScript 和 Dart 产物。CI 检查产物与契约一致。

主版本和最低版本的兼容范围、按能力启用功能的方式，以及旧版客户端的处理见[远程协议与版本兼容](../remote/protocol-compatibility.md)。

## 一条会话请求

1. 以发送消息为例，用户在共享会话界面提交 `/api/web/v1/managed/action` 请求。桌面经 preload 进入会话 IPC，主进程核验发送方，再由 `WebAccessService.localRequest` 用 `desktop-local` 身份调用主机路由。Web 和手机经主机 HTTP API 访问同一个路由。
2. 主机校验设备凭据和工作区权限，将会话请求交给 `runtime-router`，经 `session.request` 到后台。后台的会话路由选择 Provider，由它核对原生会话和执行环境，再通过 app-server、托管 CLI、桥接插件或 ACP 执行。
3. 控制结果经原请求返回。后台的会话事件通过 JSON-RPC 通知进入主进程，再由桌面会话事件订阅或远程 SSE 返回界面。

五条单会话读取（已读、实时状态、能力、历史和图片）的范围证明默认关闭。主机管理员可以在 Electron 数据目录的 `web/session-scope-rollout.json` 内设置 `{"reads":"scoped"}`。局域网和中继共用这份文件，只能在主机本地修改。后台声明支持范围证明与 HTTP 拒绝分类时，主机在相关请求开始时各读一次设置。文件缺失、无效或 `reads` 为 `"legacy"` 时保留现有读取路径。 逐项授权配对设备的 `GET /managed/capabilities` 与 `GET /codex/capabilities` 在检查会话前即选用原读取路径，范围内外使用同一规则。其余四种读取，以及完全访问和局域网设备的能力读取，继续使用范围证明。带声明的读取被拒后结束请求。

隔离验收时，可在 macOS 测试主机的终端中使用以下命令。所用路径指向该测试主机的数据目录。把 `scoped` 改成 `legacy` 后再执行，下一条请求即生效。

```sh
rollout_dir="$HOME/Library/Application Support/ai.agentkib/electron/web"
rollout_tmp=$(mktemp "$rollout_dir/session-scope-rollout.XXXXXX") &&
  printf '%s\n' '{"reads":"scoped"}' > "$rollout_tmp" &&
  mv -f "$rollout_tmp" "$rollout_dir/session-scope-rollout.json"
```

## 本机后台诊断

本机后台和桌面主进程共用数据目录下的 `diagnostics/runtime-trace.ndjson`，最多保留四份，每份 4 MiB。按每六分钟写入 1 MiB 的现场流量估算，轮转后仍能回看约 72 分钟。异步写入按批串行轮转。排队满时后台优先保留卡顿和授权引发的委派暂停，并记录丢弃数。事件循环心跳延迟超过 2 秒时记录时间、时长及当时在途的请求，最多附八条方法和会话别名，别名每次后台启动重新生成。

每次尝试在各自阶段只记一条结果。请求行记录方法、固定操作、耗时、阶段、结果及登记过的原因码。`accepted` 表示本层接收了请求。写入结果未知、明确拒绝、主动取消和目录部分可用分别记录。宿主超时与后台随后完成分开计数。未知原因用固定码 `request_failed`。新请求行省略会话标识，追踪不含正文、原始 ID、路径、账号、地址、凭据、请求参数或原始错误。

退出和升级续跑分别记录准备、核验、派发和原回执核对。继续消息有已接受回执时，后续队列恢复的失败单独计数。续跑结果未知时，首页刷新仅核对原请求的回执。

SQLite 记录共享库和托管账本的 `BEGIN IMMEDIATE` 获取写锁耗时，涵盖忙或锁定的结果，以及成功且耗时至少 5 毫秒的结果。计时截止于获取写锁调用返回。历史索引 Worker 和原生 Provider 数据库不在这个采集范围。

委派因授权变化暂停时，诊断记录固定原因码和来源。本机身份记为 `local-owner`，配对设备使用只在当前后台运行期间有效的设备别名。

桌面「设置 → 诊断」可保存 JSON，包含最近 50 条卡顿、最近 50 条失败样本、最近 50 条授权暂停、请求和 SQLite 锁等待摘要及丢弃计数。导出按操作、阶段、结果和原因汇总，优先展示兜底与失败分组，最多 128 组。旧请求行计为 `unclassified`。主进程读取本地文件，后台未连通时也能导出。

整目录请求按调用方计数，包含展示缓存命中和在途合并。实际装配看目录投影分段。目录失效按原因和触发方式计数。`full` 要求整体刷新，`reconcile` 可以通过对账生成补丁。目录投影各段耗时是实际经过的时间，可能重叠，不能相加作为总耗时。

主机的会话授权影子比对在后台声明支持范围证明时启用。诊断导出的 `trace.sessionScopeShadow` 按操作和设备档位（完全访问、逐项授权、局域网）统计一致、影子范围较宽、现有范围较宽、跳过和窗口变化。每次探针只请求定向会话归属。版本和授权都稳定时，探针的确证拒绝带固定原因计入比较。普通读取失败或水位尚未建立时计为跳过。影子只读取登记副本的水位，现有路由继续决定实际回包。追踪不含会话、工作区、设备或账号标识。

观察期从带档位和拒绝分类的版本发布后算起。切换前，影子较宽须为零，五种操作各至少有 500 次一致，三种档位均须有样本。观察期至少七天，并跨过一次正式发版。逐类核对现有范围较宽的样本，确定保留或修复后再切换。

## 代码放置与入口

- **后台负责业务判断。** 会话准入、能力解析、控制回执、幂等和已提交结果的核对归后台。主进程负责窗口、系统集成、传输与鉴权。现有主机服务仍有历史业务逻辑，改动到这些路径时应复用后台已有实现。
- **新会话功能走统一入口。** 在 `session.request` 和 Provider 中扩展。远程会话扩展使用当前主机接口（托管控制为 `/api/web/v1/managed/*`）。`web.request`、`claude.managed`、`codex.managed` 和远程 `/api/web/v1/codex/*` 仅保留既有兼容行为。
- **Agent 差异由 Provider 声明。** 在 `packages/runtime-protocol/src/session-providers.ts` 声明能力，在 `packages/backend/src/agents/` 下实现。调用方读取能力和会话当前状态，据此选择控件与操作。Provider 声明和各 `agents/` 目录之外，禁止新增 Agent 名称字面量判断。
- **共享会话 UI 在 `packages/session-ui` 实现一次。** 桌面和 Web 通过 `session-platform` 接入客户端、导航、组件和原生操作。新增平台差异扩展注入接口，共用逻辑留在共享包。
- **新增兼容分支要登记。** 兼容、旧版和兜底分支都要注明位置、保留理由、支持版本和删除条件。提交前登记到[兼容代码登记表](compat-registry.md)。

## 界面状态反馈

1. 等待 300 毫秒以内完成时，保持原有界面。超过 300 毫秒再显示无文字反馈。
2. 局部读取或提交在控件原位转圈、置灰，保持尺寸和原标签。
3. 区域首次加载使用与内容结构一致的骨架屏。预计超过 3 秒且阶段可说明的长任务才显示简短进度文字。
4. 触发器只显示一个当前值。历史值和生效说明放在悬停提示或展开后的副标签。
5. 内部协议状态留给诊断和核对界面。需要防止重复提交时，保留明确的阻塞说明和核对入口。
6. 对话框先呈现标题、内容区域和操作栏。未就绪的操作置灰，取消保持可用。
7. 用界面更新确认结果。复制等缺少可见结果的操作可在原控件短暂切换为对勾。
8. 文字用于标签、可恢复的错误、危险确认及需要用户处理的阻塞。会话交接的显式操作放在连接面板，远程界面只显示能远程完成的操作。

界面用词和语言分支见[界面术语约定](ui-terminology.md)。

## 会话记录读取

- 同一原生文件按文件身份共享读取器，并合并同时发起的读取。校验大小、修改时间及续读位置，追加时从上次位置读增量并接上未完成的行。截断、替换或改写时重建窗口。
- 首屏从尾部读取，最多 20 轮和 4 MiB。更早的记录用游标分页。目录元数据可以使用既有的开头和尾部小窗口。先识别记录类型，只解析需要的行，跳过未知类型和坏行。工具输出和长内容按需取用，单次最多读 64 KiB 并标注截断。
- 以 64 KiB 为块异步读取并让出事件循环。单次主线程工作不超过 50 ms，实时追加通常不超过 5 ms。单个读取器内存控制在 32 MiB 以内，缓存总量有上限并淘汰最久未用的条目。重启可从已校验的派生状态快照续读。以 1 GiB 合成记录核对读取字节、主线程延迟和内存峰值。
- 订阅和读取故障按会话隔离，前端重连使用有上限、带抖动的指数退避。操作回执只核对该次写入的字节范围。原生子进程按会话或工作区复用，限制并发数，空闲或失败后回收并确认退出，再归还进程名额。
- 诊断记录读取字节、解析耗时、缓存命中及事件循环卡顿的来源。诊断只包含元数据，未知记录类型同类最多记一次。

## 服务边界与测试

以下约定适用于新代码。

- **传输层的处理函数只做三件事。** 解码请求、调用一个服务方法、映射错误。鉴权和埋点放在中间件。IPC、HTTP、MCP 和命令行对同一能力复用同一个服务方法。
- **在出错处构造带结构化属性的类型化错误。** 服务传递错误类型和属性，由传输层统一映射为各协议的错误响应。
- **按 Provider 声明启用能力。** 关闭不支持的能力，禁止用模拟结果或自动回答代替。状态只来自真实的协议信号，禁止用定时器猜测。现有「Agent 名称判断」检查限制 Provider 声明和 `agents/` 目录以外新增的 Agent 名称字面量判断。
- **测试显式等待异步操作完成。** 等待返回的 Promise 或完成事件，禁止使用 `sleep`、轮询、重试或依赖经过的时间。
- **平台限定测试须登记实际运行的 CI 作业。** 优先使用可跨平台的夹具。确实需要原生能力时，在 [测试覆盖清单](../../.github/scripts/test-platform-coverage.json) 为文件登记作业。用 `node .github/scripts/test-platform-coverage.mjs check` 检查登记。普通 PR 的 macOS 作业直接按清单选测试，测试文件整套跳过会失败。只有既有的真实 CLI、外部环境验收和性能基准保留手动入口。

已登记的后台方法按方法和车道限制并发，拒绝入场沿用 RPC `-32000`，附 `queue-full` 和未派发阶段。读取超时沿用 `deadline-exceeded`，取消信号交给处理函数，读取车道立即收回名额。还在收尾的工作单独计数，同一方法的未结束工作总数最多为其并发上限的两倍。`read-deadline` 追踪记录名额收回和处理函数结束。批处理保留实际结果，诊断请求行记录车道及是否超出预算。`workspace.sessions` 仅在开始取数前按工作区和读者范围合并。用于主机授权核对的 `workspaces.list` 仍走原来的入口。

## 自动检查

从仓库根目录执行 `node scripts/check-architecture.mjs`。CI 在同一质量任务的 Lint 步骤后运行架构检查。

| 检查             | 规则                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent 名称判断   | 在 TS/TSX 的比较和 `switch` 分支中，统计 Agent 名称字面量。既有文件不得超过各自基线，新文件不得新增；Provider 声明和 `agents/` 目录豁免。      |
| 产品代码文件行数 | 统计 `apps/` 和 `packages/` 下的产品源文件实际行数。新文件最多 1500 行，已有超限文件只减不增，测试和测试夹具不计。                             |
| 兼容代码登记     | 自动检查 `apps/` 和 `packages/` 中新增含 `legacy`、`compat`、`fallback` 的 TS 和 JS 标识符及注释。登记使用相同文件路径和源码标识符或注释片段。 |
| 包依赖方向 | `runtime-protocol`、`ui` 不依赖其他产品包；`web-client`、`conversation-state`、`session-catalog`、`agent-identity` 只依赖 `runtime-protocol`；`session-ui` 不依赖 `backend` 和 `apps/*`；`backend` 不依赖 `session-ui`、`ui`、`web-client` 和 `apps/*`。既有反向引用按“文件 -> 包”记基线。 |
| 桌面界面与主进程 | `apps/desktop/src` 与 `apps/desktop/electron` 之间的运行时引用按文件记基线，纯类型引用不计。 |
| 后台循环引用 | `packages/backend/src` 产品文件之间的静态运行时引用不得形成新的循环；既有循环按文件组记基线，动态 `import()` 和纯类型引用不计。 |
| Agent 实现耦合 | `agents/<甲>` 引 `agents/<乙>`，以及公共代码直接运行时引用某个 Agent 的实现，按“文件 -> Agent”记基线；`index.ts`、`sessions/providers.ts` 两个装配文件不限。 |
| 后台顶层文件数 | `packages/backend/src` 顶层的产品源文件数不得超过基线，新文件放进目录。 |

远程契约的生成物 `packages/runtime-protocol/src/generated/remote-contract.ts` 和 `packages/runtime-protocol/generated/remote_protocol.g.dart` 不纳入 Agent 名称判断与产品代码行数检查。生成的 TypeScript 仍参与兼容代码登记检查。

删除存量判断、缩短超限文件、清理兼容代码或去掉上述依赖后，用 `node scripts/check-architecture.mjs --tighten` 更新基线。此命令只能减少既有记录。CI 还对照变更前的基线，防止手工提高限额。
