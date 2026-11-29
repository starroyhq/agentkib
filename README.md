<p align="center">
  <img src="apps/desktop/resources/assets/app-icon-white.png" width="96" alt="AgentKib icon" />
</p>

<h1 align="center">AgentKib</h1>

<p align="center"><strong>Continue your existing Codex and Claude Code conversations in one place, and handle approvals from your phone.</strong></p>

<p align="center">
  <a href="https://github.com/starroyhq/agentkib/releases/latest"><strong>Download AgentKib</strong></a> ·
  <a href="https://agentkib.com">Website</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

- **Pick up the conversations you already have.** AgentKib finds local sessions from the Codex app, Claude Code terminals, and DeepSeek Harness. When a session can be continued, send your next message in the same conversation. [Session discovery](docs/sessions/discovery.md)
- **Let a Project Agent coordinate the work.** Assign existing conversations as Workers, for example a Claude Code lead with Codex Workers. The Project Agent can give them tasks and receive their reports. If an eligible Claude Code lead’s terminal closes with work or reports pending, AgentKib can take over. [Project Agent guide](docs/agents/project-agent.md)
- **Keep work moving away from your computer.** Pair a phone or browser to check progress, send messages, and handle requests in supported sessions. On a compatible iPhone, you can handle eligible approvals from the lock screen. Official remote access connects to your running computer without router port forwarding. [Phone access](docs/remote/phone-access.md)

## Supported platforms and agents

| Platform | Support | Installer |
| --- | --- | --- |
| macOS 13.3 or later | Stable, Apple silicon and Intel | `macos-arm64.dmg` or `macos-x64.dmg` |
| Windows 11 x64 | Stable | `windows-x64.exe` |
| Linux x64 | Beta | Ubuntu 22.04 `.deb`, Fedora `.rpm`, or AppImage |

Windows and Linux ARM64 packages are previews. Stable macOS releases are signed and notarized. The direct-download Windows installer is currently unsigned and may trigger SmartScreen. [Installation guide](docs/INSTALL.md#english)

- **Codex** supports new and existing sessions. Following live threads in the Codex app requires macOS and a compatible connection. [Codex guide](docs/agents/codex-managed.md)
- **Claude Code** supports managed sessions where available. On macOS, AgentKib installs the bridge plugin by default for compatible Claude Code terminals. [Managed sessions](docs/agents/claude-code-managed.md) · [Terminal setup](docs/agents/claude-code-terminal.md)
- **DeepSeek Harness** supports continuing sessions on macOS in beta. [DeepSeek Harness guide](docs/agents/deepseek-harness.md)
- **Devin** supports starting and continuing sessions through a compatible CLI. [Devin guide](docs/agents/devin.md)
- **Antigravity** is read-only for available local app and IDE history. [Antigravity guide](docs/agents/antigravity.md)

Available controls depend on the agent, platform, and session state. You can also browse supported local history from Cursor, OpenCode, OpenClaw, Hermes, and Grok Build. [Features and compatibility](docs/FEATURES.md#english)

## Install and start in three steps

1. **Install AgentKib.** Download the package for your computer and its matching `.sha256` file from the official release. Verify the checksum, then follow the instructions for your platform. [Download](https://github.com/starroyhq/agentkib/releases/latest) · [Installation guide](docs/INSTALL.md#english)
2. **Open a conversation.** Launch AgentKib and open **Sessions** to find a conversation by agent or workspace. If sending is available, continue it with a message. Add a missing folder from **Workspaces**, or choose **New session** to start fresh. Reading local history requires no AgentKib account. [First-use guide](docs/INSTALL.md#open-an-existing-session)
3. **Pair a phone or browser if you want remote access.** On your computer, open **Settings → Remote connections → Connect phone**. Choose the device’s access, scan the QR code, and enter the pairing code. Keep the computer awake and AgentKib running. [Pairing guide](docs/remote/phone-access.md)

Already using AgentKib? See the [upgrade guide](docs/UPGRADING.md#english).

## What’s new in 0.37.0

- On macOS, resuming a Claude Code session in the terminal after AgentKib took it over automatically returns control to the terminal, canceling any running turn first. With the terminal closed, opening the session in AgentKib automatically checks any unconfirmed state. If the previous process’s exit is unconfirmed, use **End process** or **Continue in a fork** when available. If neither is available, start a new session in the same workspace. To hand it back manually, choose **Return to terminal** in the desktop **Connect terminal** panel.
- On macOS, use **Verify** to recover when a message added to a running Claude Code turn is missing its start or result. AgentKib confirms that the previous process has exited and leaves the original input alone.
- Scheduled Claude Code work checks the original receipt after a dispatch error. Work confirmed unsent can retry at increasing intervals without leaving the queue paused.
- Get system notifications on your computer. The new top-level **Notifications** page in Settings includes computer notifications, phone push, shared categories, quiet hours, and the **Worker results** switch.
- The host supports Worker assignment from compatible paired phones and web clients. The assignment dialog has short eligibility labels, and you can set each Worker’s role label and instructions.
- When following a conversation still owned by the Codex app is unavailable, its history stays readable. Sending and stopping become available when control returns.
- Slow reads are less likely to delay conversation controls. Git worktree reads for the conversation list run in the background, and a later discovery error no longer makes a saved scan setting look like it failed.

See the [changelog](CHANGELOG.md) for details.

![AgentKib desktop home showing items that need attention, recent conversations, and workspaces](docs/assets/agentkib-home.png)

_Example screen with demo data._

## What you can do

- **Resume work after quitting.** When you quit AgentKib, you can choose to resume eligible Codex, Claude Code, and DeepSeek Harness tasks the next time you open it. You can also pick up interrupted tasks yourself from Home. Status updates for Workers interrupted when you quit go directly to the Project Agent, even while delegation is paused. [Working with conversations](docs/sessions/conversations.md#退出后继续任务)
- **Paste or drop attachments.** Paste a screenshot or a copied file, drag files into the message box, or choose them with **+** in supported desktop and Web sessions. [Working with conversations](docs/sessions/conversations.md)
- **Manage follow-ups in one queue.** On desktop and Web, use the same controls to edit, remove, reorder, pause, resume, or send a queued message into the current turn where the agent supports it. Claude Code history shows messages added mid-turn in the order they were sent. [Working with conversations](docs/sessions/conversations.md)
- **Choose permissions before sending.** When you start a session, choose from the permissions the agent supports. Your choice applies to the first message. Managed Claude Code sessions use Claude Code’s own `allow` and `deny` rules. AgentKib reads the permission mode Claude Code reports at startup, including `auto`. If AgentKib can’t verify an existing Codex session’s permissions, you can choose an execution policy before continuing. [Working with conversations](docs/sessions/conversations.md)
- **Keep track of work across agents.** Browse conversations by project, pin the ones you need, and spot unread results. Pick up desktop drafts and search earlier conversations. Desktop **Settings → Sessions** groups options for sending follow-ups and picking up work after limits or quitting. [Working with conversations](docs/sessions/conversations.md) · [Search guide](docs/sessions/content-search.md)
- **Organize sessions from the sidebar.** Open the same action menu from the ellipsis or by right-clicking a session on desktop or Web. Rename connected Claude Code terminal sessions in AgentKib, including while they are running. [Working with conversations](docs/sessions/conversations.md)
- **See what is running in a conversation.** Open the floating **Session activity** panel to see background tasks and subagents in supported sessions, including connected Claude Code terminals. Open a subagent's history where available. Common controls such as search and new session now use icon buttons. [Working with conversations](docs/sessions/conversations.md)
- **Inspect tool calls.** Expand a tool row in place to see its command, output, or other available details. Execution details stay with the turn that ran them, and supported histories mark where the agent compacted context. The execution details heading lists the tools used. [Working with conversations](docs/sessions/conversations.md)
- **Take over from a question or approval card.** The redesigned question cards use the same layout for active and past questions. On desktop or paired Web, start a takeover directly from the card when a supported Claude Code session is held by a terminal. Paired Web explains why an action is unavailable in place. [Working with conversations](docs/sessions/conversations.md)
- **Review past questions and approvals.** Claude Code history shows terminal questions and answers and preserves separate assistant messages. Images you attached to an answer appear under the matching question. In desktop **Settings → Sessions → Security and approvals**, review recent decisions made in AgentKib and auto-allow rules, and revoke eligible Claude Code rules. [Working with conversations](docs/sessions/conversations.md)
- **Hand off a task.** If you want a different agent to take over, review the handoff first. The receiving agent can open it as a conversation or read a handoff file, depending on what it supports. [Handoff guide](docs/sessions/interoperability.md)
- **Coordinate several conversations.** On macOS, a supported conversation can become a Project Agent. Use **Assign Workers** to add up to 10 existing Codex, Claude Code, DeepSeek Harness, or Devin conversations. The Project Agent can give them tasks and restart supported Workers. For a running Codex Worker managed by AgentKib, it can also add instructions to the current turn or queue a follow-up. It receives combined completion reports and alerts about disconnects, usage limits, and possible stalls. Delegation keeps its state after AgentKib restarts. When a supported usage limit clears, queued reports arrive before delegation resumes. If a Worker report can’t reach the Project Agent, AgentKib retries automatically while delegation continues. [Project Agent guide](docs/agents/project-agent.md)
- **Pick up after a usage limit.** In supported sessions, see when the limit resets and whether the session can resume automatically. [Usage limits](docs/agents/usage-limits.md)
- **Manage the tools your agents use.** Check which instructions and Skills a project sees, organize reusable Skills, and manage connections to external tools through MCP. Review proposed configuration changes before applying them. [Skills guide](docs/library/skills.md) · [MCP guide](docs/library/mcp.md)

When a terminal closes, AgentKib automatically takes over eligible Claude Code Project Agents with work or reports still pending. You can also continue eligible Claude Code sessions with long histories by sending directly from AgentKib after closing the terminal. The Worker picker can show available sessions even when one check is slow. [Project Agent guide](docs/agents/project-agent.md)

The Project Agent can inspect Worker settings and change the model, reasoning effort, or speed tier on supported idle Workers. After switching to a Codex account with available quota, eligible Workers can accept tasks again automatically. Stall alerts after a restart follow progress in the current turn. When a managed Codex Worker appears stuck, AgentKib automatically checks the native log for a missed turn-end event. The Project Agent can also restart that Worker. AgentKib removes the limit on simultaneous sessions, and the Project Agent warns you when the machine is under strain. [Project Agent guide](docs/agents/project-agent.md)

Worker activity updates the affected rows in the session list, reducing backend load as Workers write to their histories. Large histories and content search use bounded reads, including for DeepSeek Harness, Devin, and Antigravity. Live status checks continue while a message is being sent. Conversation pages refresh automatically, and AgentKib checks unconfirmed actions in the background. Session, workspace, usage, library, remote connection, and settings screens use shorter status messages.

The desktop session list retries once if loading times out. If it still cannot load, it shows the reason and lets you retry.

## Accounts and privacy

Reading local history needs no AgentKib account and makes no model calls. Sending a message uses your agent's own sign-in, permissions, and usage limits.

Remote access is off by default. When you pair a device, choose read-only access or full control and revoke it from the desktop whenever you want. The official remote service uses an AgentKib account. [Local Wi-Fi access](docs/remote/hosted-web-lan.md) can be set up without an account on a trusted network.

If phone pairing fails, AgentKib shows the reason and what you can do next. [Phone setup guide](docs/remote/phone-access.md)

To keep phone access responsive, the host limits live connections, connection checks, and ordinary requests separately and tells the phone how long to wait if it hits a limit. [Phone access guide](docs/remote/phone-access.md)

With a compatible iPhone app, you can act on supported approvals from a lock-screen notification. In **Settings → Notifications**, choose which alerts to get, set quiet hours, or get alerts only while away from the computer. [Phone notifications](docs/remote/phone-access.md#手机通知)

Session titles in iPhone Live Activity updates are shared only in the encrypted payload. [Phone access guide](docs/remote/phone-access.md)

On a compatible paired phone, follow plan progress in supported sessions, see a turn summary of files changed and checks run, and expand unchanged lines in Git diffs. [Phone access guide](docs/remote/phone-access.md)

AgentKib prompts you when your desktop sign-in expires. Choose **Sign in again** in Remote connections or the menu bar. Signing back in to the same account automatically restores the official relay if it was on.

## Help

To investigate a slow backend, use **Settings → Diagnostics → Export diagnostics** to export recent stalls and a trace summary.

[FAQ](docs/sessions/faq.md#english) · [User guides](docs/README.md) (mostly in Chinese) · [Release notes](https://github.com/starroyhq/agentkib/releases) · [Report an issue](https://github.com/starroyhq/agentkib/issues) · [Report a security issue privately](SECURITY.md)

For source builds and tests, see the [development guide](docs/DEVELOPMENT.md). AgentKib is open source under the [Apache License 2.0](LICENSE).
