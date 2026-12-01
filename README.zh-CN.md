<p align="center">
  <img src="apps/desktop/resources/assets/app-icon-white.png" width="96" alt="AgentKib 图标" />
</p>

<h1 align="center">AgentKib</h1>

<p align="center"><strong>在一处接着用你已有的 Codex 和 Claude Code 会话，离开电脑也能用手机审批。</strong></p>

<p align="center">
  <a href="https://github.com/starroyhq/agentkib/releases/latest"><strong>下载 AgentKib</strong></a> ·
  <a href="https://agentkib.com">官网</a> ·
  <a href="README.md">English</a>
</p>

- **用原来的会话接着做。** AgentKib 自动找到 Codex App、Claude Code 终端和 DeepSeek Harness 留在本机的会话。符合续接条件时，直接在原会话发下一条消息。[会话发现](docs/sessions/discovery.md)
- **让项目 Agent 派工、收汇报。** 在 macOS 主机上，把已有会话指派为 Worker，例如让 Claude Code 协调、Codex 执行。项目 Agent 可以分任务，并收到各个 Worker 的汇报。符合条件的 Claude Code 主控在终端退出后，仍有任务或汇报时可由 AgentKib 接管。[项目 Agent 指南](docs/agents/project-agent.md)
- **离开电脑也能跟进。** 用配对的手机或浏览器查看进度。完整控制设备可在支持的会话里发消息、处理请求。Claude Code 原终端发出的审批和提问由原终端处理。兼容的 iPhone 可从锁屏处理符合条件的审批。官方远程服务可连回正在运行的电脑，无需配置路由器端口转发。[手机访问](docs/remote/phone-access.md)

## 支持的平台和 Agent

| 平台 | 支持范围 | 安装包 |
| --- | --- | --- |
| macOS 13.3 或更新版本 | 正式支持 Apple 芯片和 Intel | `macos-arm64.dmg` 或 `macos-x64.dmg` |
| Windows 11 x64 | 正式支持 | `windows-x64.exe` |
| Linux x64 | Beta | Ubuntu 22.04 的 `.deb`、Fedora 的 `.rpm` 或 AppImage |

Windows 和 Linux 的 ARM64 安装包为预览版。macOS 正式包已签名并通过公证。Windows 直装包目前未签名，可能出现 SmartScreen 提示。[安装指南](docs/INSTALL.md#简体中文)

- **Codex** 在 macOS、Windows 和 Linux 支持新建及符合条件的续接。跟随 Codex App 里正在运行的线程需要 macOS 和兼容的连接。[Codex 指南](docs/agents/codex-managed.md)
- **Claude Code** 在 macOS 和 Linux 支持符合条件的托管会话。在 Windows 上可查看本机历史，或回原生终端继续。在 macOS 上检测到兼容的 Claude Code 后，默认安装桥接插件以连接终端。[托管会话](docs/agents/claude-code-managed.md) · [终端连接](docs/agents/claude-code-terminal.md)
- **DeepSeek Harness** 在 macOS 上提供 Beta 续接支持。[DeepSeek Harness 指南](docs/agents/deepseek-harness.md)
- **Devin** 在 macOS 可通过已登录的兼容 CLI 新建和继续会话。Windows 和 Linux 续接待验收。项目 Agent 和 Worker 两种角色待真实账号验收。[Devin 指南](docs/agents/devin.md)
- **Antigravity** 可只读查看本机 App 和 IDE 的可用会话历史，也可把历史导入受支持的其他 Agent。[Antigravity 指南](docs/agents/antigravity.md)

可用操作取决于 Agent、平台和会话状态。Cursor、OpenCode、OpenClaw、Hermes 和 Grok Build 的可读本机历史也能浏览。[功能与兼容矩阵](docs/FEATURES.md#简体中文)

## 安装和首次使用

1. **安装 AgentKib。** 从官方发布页下载适合这台电脑的安装包和对应的 `.sha256` 文件，核对校验值后按平台指南安装。[下载](https://github.com/starroyhq/agentkib/releases/latest) · [安装指南](docs/INSTALL.md#简体中文)
2. **打开一条会话。** 启动 AgentKib，进入「会话」，按 Agent 或工作区找到已有会话。输入框可发送时，发一条消息就能继续。找不到项目可以从「工作区」添加文件夹，也可以点「新建会话」开始。查看本机历史无需 AgentKib 账号。[首次使用指南](docs/INSTALL.md#打开已有会话)
3. **需要远程访问时再配对。** 在电脑上打开「设置 → 远程连接 → 连接手机」，选择设备权限，用手机 App 或浏览器扫码并输入授权码。保持电脑唤醒和 AgentKib 运行。[配对指南](docs/remote/phone-access.md)

已安装 AgentKib 的用户可参见[升级指南](docs/UPGRADING.md#简体中文)。

## 0.37.3 更新

- Claude Code Worker 先退出终端、再重启 AgentKib 后，可以继续接收任务。退出时，长会话也能更可靠地核对是否可以续跑。
- 会话在运行时继续显示运行状态。停止、加入本轮和发送的确认更准确，减少误报「结果未确认」。
- 中断后待发的 Worker 汇报能在主控可以发送时继续。终端和 AgentKib 交接时保留待发汇报。
- 额度状态移到会话标题旁。已安排的任务可以在额度重置后继续，电脑睡眠后唤醒也会检查。
- 从未设置过电脑通知时，AgentKib 在首次符合条件的启动中请求系统授权。手机重新订阅后会重试实时活动。
- 降低大量会话的后台读取开销。技能和 MCP 页在个别条目读不到时保留可读条目，无法读取的设置文件会受到保护，避免被覆盖。

从 0.37.2 更新前，请等所有正在运行的 Claude Code 会话结束，全部空闲后再退出。详见[升级指南](docs/UPGRADING.md#更新至-0373)和[更新记录](CHANGELOG.md)。

![AgentKib 桌面首页，展示待处理事项、最近会话和工作区](docs/assets/agentkib-home.zh-CN.png)

_界面示例使用演示数据。_

## 能做什么

- **退出后接着做。** 退出 AgentKib 时，可选择下次打开后继续符合条件的 Codex、Claude Code 和 DeepSeek Harness 任务，也可在首页手动继续因退出而中断的任务。退出后被打断的 Worker 状态会直接告诉项目 Agent，委派暂停时也照常送达。[会话使用指南](docs/sessions/conversations.md#退出后继续任务)
- **粘贴或拖放附件。** 在支持附件的桌面和 Web 会话中，可以粘贴截图或复制的文件，把文件拖进输入框，或用「+」选择文件。[会话使用指南](docs/sessions/conversations.md)
- **在同一个队列里安排后续消息。** 桌面和 Web 使用相同的待发队列控件。根据 Agent 提供的能力，可以编辑、删除、调序、暂停、恢复，或把待发消息加入本轮。Claude Code 历史按发送顺序显示插队消息。[会话使用指南](docs/sessions/conversations.md)
- **发送消息前选权限。** 新建会话时可选择 Agent 支持的权限，所选权限从首条消息开始生效。托管 Claude Code 时沿用它自己的 `allow` 和 `deny` 规则，启动时读取它报告的权限模式，包括 `auto`。若无法确认已有 Codex 会话的权限，可在继续前选择执行策略。[会话使用指南](docs/sessions/conversations.md)
- **跟进多个 Agent 的工作。** 按项目浏览会话，置顶常用会话，查看未读结果。可以在桌面接着写草稿，也可以搜索以往的对话。桌面「设置 → 会话」集中管理后续消息的发送方式、用量限额后继续和退出后继续。[会话使用指南](docs/sessions/conversations.md) · [正文搜索指南](docs/sessions/content-search.md)
- **在侧栏整理会话。** 桌面和 Web 都可通过「…」或右键打开同一个会话菜单。已连接的 Claude Code 终端会话可以在 AgentKib 中改名，运行中也可以改。[会话使用指南](docs/sessions/conversations.md)
- **查看会话里正在运行的工作。** 打开「会话活动」浮窗，可查看支持会话里的后台任务和子代理，包括已连接的 Claude Code 终端。支持时可打开子代理的历史记录。搜索、新建会话等常用控件改为纯图标按钮。[会话使用指南](docs/sessions/conversations.md)
- **查看工具调用。** 点击工具行即可原地展开，查看命令、输出或其他可用的调用详情。「执行过程」归到实际运行的轮次，会话记录也会标记支持的 Agent 压缩上下文的分界。「执行过程」的标题会列出用到的工具。[会话使用指南](docs/sessions/conversations.md)
- **从提问或审批卡片接管终端会话。** 当前提问和历史问答采用同一套卡片布局。Claude Code 会话被终端占用且支持接管时，可在桌面或配对 Web 的待回答、待审批卡片上直接发起接管。配对 Web 在原位说明操作不可用的原因。[会话使用指南](docs/sessions/conversations.md)
- **查看以往的提问和审批。** Claude Code 历史显示终端里的提问与作答，并保留助手消息的分段。作答时添加的图片会显示在对应问题下。在桌面「设置 → 会话 → 安全与审批」可查看近期通过 AgentKib 作出的决定和自动允许规则，并撤销符合条件的 Claude Code 规则。[会话使用指南](docs/sessions/conversations.md)
- **换一个 Agent 接着做。** 先审查交接内容，再交给另一个 Agent。对方可以直接打开会话，或读取交接文件，具体取决于它支持的方式。[会话交接指南](docs/sessions/interoperability.md)
- **让一个会话协调多项任务。** 在 macOS 上，可以将支持的会话设为项目 Agent，用「指派 Worker」加入最多 10 个已有的 Codex、Claude Code 或 DeepSeek Harness 会话。项目 Agent 可以分配任务，重启支持的 Worker。由 AgentKib 运行的 Codex Worker 忙时，项目 Agent 还可向当前轮次追加指令，或把后续消息加入队列。它会收到合并的完成汇报，以及断线、用量上限和疑似卡住的提醒。重启 AgentKib 后，委派保持原状态。支持的用量上限解除后，会先送完积压汇报，再恢复委派。汇报暂时送不到时，AgentKib 会自动重送，委派照常运行。[项目 Agent 指南](docs/agents/project-agent.md)
- **达到用量上限后继续。** 在支持的会话中，可以查看额度何时重置、会话是否会自动继续。[用量上限说明](docs/agents/usage-limits.md)
- **管好 Agent 能用的工具。** 查看项目里的指令和 Skills，整理可复用的 Skills，通过 MCP 管理外部工具连接。应用设置改动前，可以先查看将要更改的内容。[Skills 管理](docs/library/skills.md) · [MCP 管理](docs/library/mcp.md)

终端退出后，有工作或汇报待处理的 Claude Code 项目 Agent 符合条件时，由 AgentKib 自动接管。关掉终端后，历史很长的 Claude Code 会话也可直接在 AgentKib 发消息接着做。指派 Worker 时，单个会话检查过慢也能看到其他可用会话。[项目 Agent 指南](docs/agents/project-agent.md)

项目 Agent 可以查看 Worker 设置，并修改受支持的空闲 Worker 的模型、推理强度和速度档。切换到有可用额度的 Codex 账号后，符合条件的 Worker 会自动恢复接收任务。重启后的卡住提醒依据当前轮次的进展。托管的 Codex Worker 疑似卡住时，AgentKib 会自动核对原生记录中漏收的轮次结束事件。项目 Agent 也可以重启该 Worker。不再限制同时运行的会话数，机器吃紧时由项目 Agent 提醒。[项目 Agent 指南](docs/agents/project-agent.md)

Worker 写入会话记录时，目录只更新受影响的条目，减轻后台负载。大记录读取和正文搜索有读取上限，覆盖 DeepSeek Harness、Devin 和 Antigravity 等会话。发送过程中仍可查看实时状态。会话页会自动刷新，结果待确认时由后台核对。会话、工作区、用量、资源库、远程连接和设置精简了状态文字。

桌面会话目录加载超时会自动重试一次，仍无法加载时会说明原因，并提供手动重试入口。

## 账号与隐私

查看本机会话记录无需 AgentKib 账号，也不会调用模型。发送消息时沿用所用 Agent 的登录状态、权限和额度。

远程访问默认关闭。配对时可为设备选择只读或完整控制，也可以随时从桌面撤销。使用官方远程服务需要 AgentKib 账号。在可信的同一 Wi-Fi 网络上，可选择[局域网直连](docs/remote/hosted-web-lan.md)，无需登录。

手机配对失败时会显示具体原因和下一步。[手机访问指南](docs/remote/phone-access.md)

电脑分别限制实时连接、线路检测和普通请求，让手机远程访问更稳定，并在触发限流时告诉手机多久后再试。[手机访问指南](docs/remote/phone-access.md)

使用兼容的 iPhone App，可从锁屏通知直接处理支持的审批。在「设置 → 通知」选择提醒类别、设置勿扰时段，或只在离开电脑时接收提醒。[手机通知](docs/remote/phone-access.md#手机通知)

iPhone 实时活动的会话标题只放在加密载荷中。[手机访问指南](docs/remote/phone-access.md)

在兼容的配对手机上，可以跟进支持会话的计划进度，查看本轮改动的文件和运行过的检查，还能展开 Git 差异中的未改动行。[手机访问指南](docs/remote/phone-access.md)

电脑上的登录失效时，AgentKib 会主动提示。可在「远程连接」页或菜单栏点「重新登录」。登录原账号后，之前开启的官方中继会自动恢复。

## 帮助

排查后台卡顿时，可在「设置 → 诊断 → 导出诊断」获取最近的卡顿记录和追踪摘要。

[常见问题](docs/sessions/faq.md#简体中文) · [使用文档](docs/README.md) · [版本更新记录](https://github.com/starroyhq/agentkib/releases) · [反馈问题](https://github.com/starroyhq/agentkib/issues) · [私下报告安全问题](SECURITY.md)

源码构建与测试请查阅[开发文档](docs/DEVELOPMENT.md)。AgentKib 使用 [Apache License 2.0](LICENSE) 开源。
