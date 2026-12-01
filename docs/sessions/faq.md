# 会话与远程访问常见问题 / Sessions and remote access FAQ

[简体中文](#简体中文) · [English](#english)

<a id="简体中文"></a>

## 简体中文

### AgentKib 和 Codex App、Claude Code、T3 Code 有什么不同？

- **Codex App** 是 OpenAI 管理 Codex 任务和线程的界面。AgentKib 把本机发现的 Codex 线程和其他 Agent 的会话放在同一个列表。符合条件的 Codex 会话可以用原线程继续。[Codex App](https://openai.com/index/introducing-the-codex-app/) · [Codex 续接](../agents/codex-managed.md)
- **Claude Code** 自己可以在终端用 `claude --resume` 恢复会话。AgentKib 能浏览本机历史，也能向 macOS 上已连接且支持发送的 Claude Code 终端发消息。符合条件的空闲会话可以在 AgentKib 里用原会话继续。[Claude Code CLI](https://code.claude.com/docs/en/cli-reference#cli-commands) · [连接终端](../agents/claude-code-terminal.md) · [托管续接](../agents/claude-code-managed.md)
- **T3 Code** 也提供多 Agent 界面，其线程指南介绍怎样启动和管理线程。AgentKib 的侧重点是发现 Codex App、Claude Code 终端和 DeepSeek Harness 已写在本机的会话，符合条件就直接续接，省去手动导入历史这一步。[T3 Code 线程指南](https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md) · [会话发现](discovery.md)

### 数据存在哪里？

项目文件仍在原来的工作区文件夹。原生会话历史保留在各 Agent 的本机数据目录。Codex 默认用 `~/.codex/sessions/`，Claude Code 默认用 `~/.claude/projects/`。如果设置了 `CODEX_HOME` 或 `CLAUDE_CONFIG_DIR`，则从对应的目录读取。[会话发现](discovery.md)

AgentKib 的本地索引和执行状态默认保存在电脑上的这些目录。

| 系统 | AgentKib 数据目录 |
| --- | --- |
| macOS | `~/Library/Application Support/ai.agentkib/` |
| Windows | `%LOCALAPPDATA%\ai.agentkib\` |
| Linux | `$XDG_DATA_HOME/ai.agentkib/`，默认是 `~/.local/share/ai.agentkib/` |

Skill 资源库默认使用 `~/.agentkib/`。备份时，原生 Agent 数据和 AgentKib 数据分别保留。

查看本机历史无需 AgentKib 账号。运行 Agent 仍使用该 Agent 自己的登录或凭据。[安装与首次使用](../INSTALL.md#打开已有会话) · [备份与升级](../UPGRADING.md#简体中文)

### 推送内容怎么加密？

发往兼容 iPhone 的通知内容在电脑上加密。AgentKib 为每条通知生成临时 X25519 密钥，用它和配对手机的公钥计算共享密钥，再通过 HKDF-SHA256 派生 AES-256-GCM 密钥。手机端解密通知内容。投递所需的路由字段放在密文之外。[手机通知](../remote/phone-access.md#手机通知)

实时活动的数量、时间和等待类别等基础字段以明文传递。兼容客户端接收的会话标题等优先事项详情放在加密载荷里。电脑端系统通知由这台电脑的系统显示。[实时活动](../remote/phone-access.md#手机通知) · [电脑通知](../development/desktop-notifications.md)

### 离开电脑时能做什么？

让电脑保持唤醒，并让 AgentKib 继续运行。使用官方远程服务时，电脑和手机登录同一个 AgentKib 账号，并保留设备配对，无需配置路由器端口转发。可以从配对的手机 App 或浏览器跟进。[手机访问](../remote/phone-access.md) · [账号与官方远程服务](../remote/account-relay.md)

- **只读设备**可以查看获准范围内的会话历史和文件。
- **完整控制设备**可以在支持的会话里发消息、停止当前轮、处理审批和回答问题，仍受主机授权和 Agent 能力约束。Claude Code 被原终端占用时，审批和提问在原终端处理。发送等操作取决于已连接插件的能力，符合条件时可以单独确认接管。[终端与远程能力](../remote/phone-access.md#手机与配对-web-能做什么)
- **经官方服务配对并开启推送的兼容 iPhone App** 可以从锁屏通知处理符合条件的审批。仅提醒的通知需要打开会话查看。[手机通知](../remote/phone-access.md#手机通知)

### 有哪些限制？

- 退出 AgentKib、让电脑休眠或关机后，远程访问不可用。关闭手机页面不会停止电脑上仍在运行的任务。[手机访问](../remote/phone-access.md)
- Windows 11 x64 可继续符合条件的 Codex 会话，也可浏览 Claude Code 历史。Claude Code 终端连接、Codex App 实时跟随和项目 Agent 以 macOS 主机为支持范围。Linux x64 为 Beta，Windows 与 Linux 的 ARM64 为预览。Antigravity 会话只读，Devin 角色待真实账号验收。[Antigravity](../agents/antigravity.md) · [Claude Code 终端](../agents/claude-code-terminal.md) · [功能与兼容矩阵](../FEATURES.md#简体中文)
- 远程的 Git 差异视图只读，不能从该视图提交、推送或回滚。[产物、文件和差异](../remote/phone-access.md#产物文件和差异)

---

<a id="english"></a>

## English

### How does AgentKib differ from the Codex app, Claude Code, and T3 Code?

- **The Codex app** is OpenAI’s interface for organizing Codex tasks and threads. AgentKib lists the Codex threads it discovers on your computer alongside sessions from other agents. Eligible Codex sessions continue in their original threads. [The Codex app](https://openai.com/index/introducing-the-codex-app/) · [Codex continuation](../agents/codex-managed.md)
- **Claude Code** can resume its own conversations in a terminal with `claude --resume`. AgentKib reads local history and can send messages to a connected macOS terminal that supports sending. You can also continue an eligible idle session in AgentKib using the original session. [Claude Code CLI](https://code.claude.com/docs/en/cli-reference#cli-commands) · [Terminal connection](../agents/claude-code-terminal.md) · [Managed continuation](../agents/claude-code-managed.md)
- **T3 Code** also provides an interface for multiple agents. Its thread guide covers starting and managing threads. AgentKib focuses on finding sessions that the Codex app, Claude Code terminal, and DeepSeek Harness have already saved locally. It can continue eligible sessions without a manual history import. [T3 Code thread guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md) · [Session discovery](discovery.md)

### Where is my data stored?

Project files stay in their existing workspace folders. Native session history remains in each agent’s local data directory. The defaults are `~/.codex/sessions/` for Codex and `~/.claude/projects/` for Claude Code. AgentKib reads from the corresponding location if you set `CODEX_HOME` or `CLAUDE_CONFIG_DIR`. [Session discovery](discovery.md)

AgentKib saves its local index and execution state on your computer in these directories by default.

| Platform | AgentKib data directory |
| --- | --- |
| macOS | `~/Library/Application Support/ai.agentkib/` |
| Windows | `%LOCALAPPDATA%\ai.agentkib\` |
| Linux | `$XDG_DATA_HOME/ai.agentkib/`, defaulting to `~/.local/share/ai.agentkib/` |

The Skill library uses `~/.agentkib/` by default. Back up native agent data and AgentKib data separately.

You can read local history without an AgentKib account. Running an agent uses that agent’s own sign-in or credentials. [Installation and first use](../INSTALL.md#open-an-existing-session) · [Backups and upgrades](../UPGRADING.md#english)

### How is push notification content encrypted?

Your computer encrypts notification content for a compatible iPhone. AgentKib uses the paired phone’s public key and an ephemeral X25519 key to agree on a secret, then derives an AES-256-GCM key with HKDF-SHA256. The phone decrypts the notification content. Delivery metadata sits outside the encrypted payload. [Phone notifications](../remote/phone-access.md#手机通知)

Basic Live Activity fields such as counts, timestamps, and waiting categories are transmitted in plain JSON. Priority session details such as the title go in an encrypted payload for compatible clients. Your computer’s operating system displays desktop notifications locally. [Live Activities](../remote/phone-access.md#手机通知) · [Desktop notifications](../development/desktop-notifications.md)

### What can I do away from my computer?

Keep your computer awake and AgentKib running. The official remote service uses the same AgentKib account on the computer and phone, plus device pairing. It works without configuring router port forwarding. Use the paired phone app or browser to check on work. [Phone access](../remote/phone-access.md) · [Accounts and official remote access](../remote/account-relay.md)

- **Read-only devices** can view authorized conversation history and files.
- **Full-control devices** can send messages, stop the current turn, handle approvals, and answer questions in supported sessions. Host authorization and agent capabilities still apply. While a Claude Code terminal owns a session, handle its approval and question requests in that terminal. Messaging depends on the connected plugin’s capabilities. Eligible sessions can be taken over after confirmation. [Terminal and remote capabilities](../remote/phone-access.md#手机与配对-web-能做什么)
- **A compatible iPhone app** paired through the official service can act on eligible approvals from the lock screen when push is enabled. Open the session to view requests that only show an alert. [Phone notifications](../remote/phone-access.md#手机通知)

### What isn’t supported?

- Remote access is unavailable when you quit AgentKib or the computer sleeps or shuts down. Closing the phone page leaves tasks running on the computer. [Phone access](../remote/phone-access.md)
- Windows 11 x64 can continue eligible Codex sessions and browse Claude Code history. Live Claude Code terminal connections, Codex app following, and Project Agents are supported on macOS hosts. Linux x64 is in beta, and Windows and Linux ARM64 are previews. Antigravity is read-only. Devin’s delegation roles are pending validation with a live account. [Antigravity](../agents/antigravity.md) · [Claude Code terminal](../agents/claude-code-terminal.md) · [Features and compatibility](../FEATURES.md#english)
- The remote Git diff view is read-only. It has no commit, push, or rollback actions. [Artifacts, files, and diffs](../remote/phone-access.md#产物文件和差异)
