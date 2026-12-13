<p align="center">
  <img src="apps/desktop/resources/assets/app-icon-white.png" width="96" alt="AgentKib 图标" />
</p>

<h1 align="center">AgentKib</h1>

<p align="center"><strong>在一处找到你的 AI 编程会话，接着上次继续，也能用手机跟进。</strong></p>

<p align="center">
  <a href="https://github.com/starroyhq/agentkib/releases/latest"><strong>下载 AgentKib</strong></a> ·
  <a href="https://github.com/starroyhq/agentkib-remote">手机端（iOS / Android）</a> ·
  <a href="https://agentkib.com">官网</a> ·
  <a href="README.md">English</a>
</p>

AgentKib 把 Codex、Claude Code、Devin、DeepSeek Harness 和 Antigravity 等编程 Agent 的会话放进同一个桌面应用。你可以一眼看到哪些任务正在运行、哪些在等你审批、哪些已经完成，并在支持的情况下直接从桌面、配对 Web 或开源的 [AgentKib Remote](https://github.com/starroyhq/agentkib-remote) 手机客户端接着推进。

## 下载和安装

| 你的电脑                         | 选这个安装包                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Mac**（macOS 13.3 或更新版本） | 下载 Apple 芯片（`arm64`）或 Intel（`x64`）对应的 `.dmg`，打开后把 AgentKib 拖到「应用程序」。 |
| **Windows 11**                   | 运行 `x64` 的 `.exe` 安装包。Windows ARM64 安装包为预览版。                                    |
| **Linux**                        | Ubuntu 22.04 选 `.deb` 或 AppImage，Fedora 选 `.rpm`。Linux ARM64 安装包为预览版。             |

请从[官方发布页](https://github.com/starroyhq/agentkib/releases/latest)下载并核对对应的 `.sha256` 校验文件。Mac 正式包已签名并经 Apple 公证；Windows 安装包目前未签名，SmartScreen 可能弹出提示。

已安装用户可在「设置 → 常规 → 检查更新」升级，各安装包的更新方式见[升级指南](docs/UPGRADING.md)。从 0.36.0 及之后版本升级重开时，符合条件的托管轮次可自动续跑。

## 0.39.1 更新

- 修复了 macOS 上已建 Antigravity 会话的模型、推理强度和权限档位选择器只显示「默认」的问题。
- Antigravity 等待人工审批时暂停响应计时，不再因等待超时断开；现在可在 AgentKib 中直接核对并审批或拒绝 Antigravity 的文件读取请求。
- 新建 Antigravity 会话切换模型时，只展示该模型支持的推理强度选项。
- 修复了 Antigravity 历史暂时加载失败后收到审批请求时，审批和停止按钮保持置灰的问题。

详见[更新记录](CHANGELOG.md)和[升级指南](docs/UPGRADING.md#更新至-0391)。

<details><summary>0.39.0 更新</summary>

- 在 macOS 上，Antigravity App 保持打开时，也可以把 AgentKib 新建的 Antigravity 会话指派为 Worker。每个 Worker 各自显示进度。
- 桌面 Worker 抽屉在悬停或聚焦时显示行操作，并可定位主控。「文件与产物」从会话顶栏最右侧的右侧栏按钮打开。
- Devin 会话中的粘贴图片显示为缩略图，Worker 汇报经待发队列送达后仍显示为汇报卡片。

详见[更新记录](CHANGELOG.md)和[升级指南](docs/UPGRADING.md#更新至-0390)。

</details>

## 第一次使用

1. **打开 AgentKib。** 它会查找电脑上已有的 Agent 和项目，并汇总在统一的**工作台**侧栏中。如果缺少某个项目，可直接从工作台侧栏添加项目文件夹。
2. **继续或新建会话。** 按项目或 Agent 浏览已有对话，在支持继续的会话里直接发消息；也可在工作台侧栏顶部点击「新建会话」。
3. **需要手机跟进时再配对。** 在电脑上打开「设置 → 远程连接 → 连接手机」，用开源的 [AgentKib Remote](https://github.com/starroyhq/agentkib-remote) 手机客户端（iOS / Android）或手机浏览器扫码并输入授权码。请保持电脑上的 AgentKib 运行。[手机访问指南](docs/remote/phone-access.md)

[安装与首次使用](docs/INSTALL.md#简体中文)

![AgentKib 桌面工作台界面，展示统一项目侧栏、待处理事项与最近会话](docs/assets/agentkib-home.zh-CN.png)

_以上为合成示例数据截图。_

## 可以做什么

- **跨 Agent 追踪与续接工作。** 在统一工作台项目树里浏览和置顶会话、全文搜索历史、跨端同步未读状态，并在退出、升级或达到使用上限后接续符合条件的任务。[实时会话](docs/sessions/conversations.md) · [正文搜索](docs/sessions/content-search.md) · [使用上限](docs/agents/usage-limits.md)
- **统一处理审批、提问与待发队列。** 发送前选择权限档位、查看审批记录与自动放行规则、从提问或审批卡片直接接管受支持的终端会话，并在同一队列里编辑、调整顺序、暂停或恢复待发消息。[实时会话](docs/sessions/conversations.md)
- **查看工具调用、运行活动与文件。** 就地展开工具详情、在「会话活动」浮层查看后台任务和子代理、粘贴图片或添加文件附件，并在右侧栏查看会话产物、项目文件、Git 差异与网页预览。[实时会话](docs/sessions/conversations.md) · [网页预览](docs/sessions/web-preview.md)
- **通过项目 Agent 协调多会话协作。** 在 macOS 上将受支持的会话设为项目 Agent，指派 Codex、Claude Code、DeepSeek Harness、Devin 及 Antigravity CLI 会话作为 Worker；在 Worker 抽屉跟踪进度、查看汇总汇报，并在断连或卡住时恢复。[项目 Agent 指南](docs/agents/project-agent.md)
- **在 Agent 之间交接任务。** 先审查交接摘要，再把对话交给另一个受支持的 Agent 继续执行。[会话互通](docs/sessions/interoperability.md)
- **管理 Skills、项目指令与 MCP。** 查看项目生效的指令上下文、整理可复用 Skills，并在应用变更前审查 MCP 配置。[Skill 管理](docs/library/skills.md) · [MCP 管理](docs/library/mcp.md)
- **在手机端随时跟进与审批。** 搭配开源的 [AgentKib Remote](https://github.com/starroyhq/agentkib-remote)（iOS / Android）或配对浏览器，查看计划进度、本轮改动摘要和 Git 差异，回复提问与审批，并在 iPhone 上接收端到端加密通知与实时活动。[手机访问指南](docs/remote/phone-access.md)

## 支持哪些 Agent？

- **Codex** 支持新建和继续会话。在 macOS 上，AgentKib 可以接手符合条件且未在 Codex 应用中打开的会话。[Codex 指南](docs/agents/codex-managed.md)
- **Claude Code** 可以由 AgentKib 运行，也可以从 macOS 上支持的终端连接。终端的审批和提问可只读查看并推送到 iPhone，配对设备可以把符合条件的会话转到 AgentKib 继续。在 macOS 上检测到 Claude Code 后，AgentKib 默认会把随附的桥接插件装到当前用户范围（终端输入 `/agentkib-status` 可查看详情）。[Claude Code 终端指南](docs/agents/claude-code-terminal.md) · [Claude Code 托管指南](docs/agents/claude-code-managed.md)
- **Devin** 可通过受支持 CLI 的 ACP 连接新建、继续和控制会话，也可以担任项目 Agent。[Devin 指南](docs/agents/devin.md)
- **Antigravity** 在 macOS 上可通过官方 Antigravity CLI（`agy acp`）在 AgentKib 共享槽中新建、继续会话并指派为 Worker，同时允许 Antigravity App 保持打开；本机 App/IDE 会话及 Windows/Linux 历史仅供只读查看与导入交接，暂不可担任项目 Agent。[Antigravity 指南](docs/agents/antigravity.md)
- **DeepSeek Harness** 在 macOS 上提供 Beta 支持，可将受支持 Agent 的历史审查后导入新会话、预览历史图片，并在需要时自动启动兼容的 DSH。[DeepSeek Harness 指南](docs/agents/deepseek-harness.md)

此外也支持查看 **Cursor**、**OpenCode**、**OpenClaw**、**Hermes** 和 **Grok Build** 的本机会话记录。各 Agent 与平台能力详见[功能与兼容矩阵](docs/FEATURES.md)。

## 账号与隐私

查看本机会话记录无需 AgentKib 账号，也不会调用模型；发送消息沿用各 Agent 自身的登录状态、权限与额度。

远程访问默认关闭。配对手机或浏览器时可选择「只读」或「完整控制」，并可随时从桌面撤销。跨网使用官方中继需要 AgentKib 账号；在可信同一局域网下，可使用[局域网直连](docs/remote/hosted-web-lan.md)，无需登录。

手机推送提醒内容与 iPhone 实时活动会话标题在电脑端到端加密传输；桌面登录失效时会主动提示重新登录，验证原账号后自动恢复此前开启的官方中继。详见[手机访问指南](docs/remote/phone-access.md)与[账号与官方中继](docs/remote/account-relay.md)。

## 帮助与贡献

排查后台卡顿时，可通过「设置 → 诊断 → 导出诊断」获取脱敏后的追踪摘要。

- [AgentKib Remote 开源手机端（iOS / Android）](https://github.com/starroyhq/agentkib-remote)
- [常见问题](docs/FAQ.md#简体中文) · [使用文档](docs/README.md) · [版本更新记录](https://github.com/starroyhq/agentkib/releases)
- [参与贡献](CONTRIBUTING.md) · [开发文档](docs/DEVELOPMENT.md) · [反馈问题](https://github.com/starroyhq/agentkib/issues) · [私下报告安全问题](SECURITY.md)

AgentKib 使用 [Apache License 2.0](LICENSE) 开源。
