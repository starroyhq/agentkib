<p align="center">
  <img src="apps/desktop/resources/assets/app-icon-white.png" width="96" alt="AgentKib icon" />
</p>

<h1 align="center">AgentKib</h1>

<p align="center"><strong>Find your coding conversations, pick up where you left off, and check in from your phone.</strong></p>

<p align="center">
  <a href="https://github.com/starroyhq/agentkib/releases/latest"><strong>Download AgentKib</strong></a> ·
  <a href="https://github.com/starroyhq/agentkib-remote">Mobile App (iOS / Android)</a> ·
  <a href="https://agentkib.com">Website</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

AgentKib brings coding conversations from tools such as Codex, Claude Code, Devin, DeepSeek Harness, and Antigravity into one desktop app. See which tasks are running, need your approval, or have finished — and keep working in the same conversation from desktop, paired Web, or the open-source [AgentKib Remote](https://github.com/starroyhq/agentkib-remote) mobile app.

## Download and install

| Your computer                 | Choose this installer                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Mac** (macOS 13.3 or later) | Choose the Apple silicon (`arm64`) or Intel (`x64`) `.dmg`. Open it and drag AgentKib to Applications. |
| **Windows 11**                | Run the `x64` `.exe`. The Windows ARM64 installer is a preview.                                        |
| **Linux**                     | Choose `.deb` or AppImage for Ubuntu 22.04, or `.rpm` for Fedora. Linux ARM64 packages are previews.   |

Download from the [official releases](https://github.com/starroyhq/agentkib/releases/latest) and verify the matching `.sha256` checksum before installing. Mac releases are signed and notarized. Windows installers are currently unsigned, so SmartScreen may show a warning.

If you already have AgentKib, use **Settings → General → Check for updates** or follow the [upgrade guide](docs/UPGRADING.md). After updating from 0.36.0 or later, eligible managed turns can resume automatically when you reopen AgentKib.

## What’s new in 0.39.1

- Fixed an issue on macOS where model, reasoning effort, and permission selectors in existing Antigravity sessions showed only “Default”.
- Waiting for approval no longer counts against an Antigravity turn’s response timeout, and you can review and approve or deny Antigravity file read requests directly in AgentKib.
- Switching models while creating an Antigravity session now filters reasoning effort options to the selected model.
- Approval and stop controls remain active when a request arrives after a temporary Antigravity history load failure.

See the [changelog](CHANGELOG.md) and [upgrade guide](docs/UPGRADING.md#updating-to-0391).

<details><summary>What was new in 0.39.0</summary>

- On macOS, assign Antigravity sessions created in AgentKib as Workers while Antigravity App stays open. Each Worker shows its own progress.
- The desktop Worker drawer brings row actions into view on hover or focus and lets you return to the Project Agent. Open **Files and artifacts** from the right sidebar button at the far end of the conversation header.
- Devin renders pasted images as thumbnails and preserves report cards when Worker reports are sent from the pending queue.

See the [changelog](CHANGELOG.md) and [upgrade guide](docs/UPGRADING.md#updating-to-0390).

</details>

## Get started

1. **Open AgentKib.** It scans for coding agents and projects on your computer and shows them in the unified **Workbench** sidebar. If a project is missing, add its folder directly from the Workbench project list.
2. **Continue or start a conversation.** Pick a project or filter by agent to read or continue an existing conversation, or choose **New session** at the top of the Workbench sidebar.
3. **Connect your phone if you want remote access.** Open **Settings → Remote connections → Connect phone**, scan the QR code, enter the pairing code, and connect with the open-source [AgentKib Remote](https://github.com/starroyhq/agentkib-remote) app (iOS / Android) or your browser. Keep AgentKib running on your computer. [Phone setup guide](docs/remote/phone-access.md)

[Installation and first use](docs/INSTALL.md#english)

![AgentKib desktop Workbench showing the unified project sidebar, pending items, and recent conversations](docs/assets/agentkib-home.png)

_Example screen with synthetic demo data._

## What you can do

- **Track and resume work across agents.** Browse conversations in one Workbench project tree, pin sessions, search full transcripts, sync unread state across devices, and resume eligible tasks after quitting, updating, or hitting a usage limit. [Working with conversations](docs/sessions/conversations.md) · [Search guide](docs/sessions/content-search.md) · [Usage limits](docs/agents/usage-limits.md)
- **Approve, answer, and queue follow-ups cleanly.** Choose permissions before sending, review approval history and auto-allow rules, take over supported terminal sessions directly from question or approval cards, and edit, reorder, pause, or resume queued follow-ups in one place. [Working with conversations](docs/sessions/conversations.md)
- **Inspect tool calls, activity, and files.** Expand tool rows in place, watch background tasks and subagents in **Session activity**, attach screenshots or files, and browse conversation artifacts, project files, Git diffs, and live web previews in the right-hand panel. [Working with conversations](docs/sessions/conversations.md) · [Web preview](docs/sessions/web-preview.md)
- **Coordinate teams with Project Agents.** On macOS, designate a supported session as a Project Agent and assign Workers across Codex, Claude Code, DeepSeek Harness, Devin, and Antigravity CLI sessions. Track progress in the Worker drawer, inspect combined completion reports, and recover from disconnects or stalls. [Project Agent guide](docs/agents/project-agent.md)
- **Hand off tasks between agents.** Review a structured handoff summary before continuing a conversation in another supported agent. [Handoff guide](docs/sessions/interoperability.md)
- **Manage Skills, instructions, and MCP servers.** Inspect what instructions and Skills a project receives, organize reusable Skills, and configure MCP connections with review before applying changes. [Skills guide](docs/library/skills.md) · [MCP guide](docs/library/mcp.md)
- **Stay connected from your phone.** Pair the open-source [AgentKib Remote](https://github.com/starroyhq/agentkib-remote) app (iOS / Android) or a mobile browser to follow plan progress and turn summaries, inspect Git diffs, answer questions and approvals, and receive encrypted iOS push alerts and Live Activities. [Phone access guide](docs/remote/phone-access.md)

## Which agents work with AgentKib?

- **Codex** supports starting and continuing conversations. On macOS, AgentKib can take over eligible conversations that aren’t open in the Codex app. [Codex guide](docs/agents/codex-managed.md)
- **Claude Code** can run in AgentKib or connect from a supported macOS terminal. View terminal approval requests and questions as read-only, get notifications on iPhone, and move eligible sessions into AgentKib from a paired device. On macOS, AgentKib installs the bundled bridge plugin for the current user by default (run `/agentkib-status` in the terminal for details). [Claude Code terminal guide](docs/agents/claude-code-terminal.md) · [Managed Claude Code](docs/agents/claude-code-managed.md)
- **Devin** can start, continue, and control sessions through a supported CLI’s ACP connection and can serve as a Project Agent. [Devin guide](docs/agents/devin.md)
- **Antigravity** supports creating and continuing sessions on macOS via the official Antigravity CLI (`agy acp`) in AgentKib’s shared store while Antigravity App stays open, including assigning those sessions as Workers. Local Antigravity App/IDE sessions and Windows/Linux histories are read-only and can be imported or handed off to supported agents; Antigravity does not yet serve as a Project Agent. [Antigravity guide](docs/agents/antigravity.md)
- **DeepSeek Harness** is in beta on macOS. Import reviewed history from supported agents into a new session, preview images, and let AgentKib launch a compatible DSH automatically when needed. [DeepSeek Harness guide](docs/agents/deepseek-harness.md)

You can also browse available local history from **Cursor**, **OpenCode**, **OpenClaw**, **Hermes**, and **Grok Build**. See the [compatibility guide](docs/FEATURES.md) for agent and platform details.

## Accounts and privacy

Reading local history requires no AgentKib account and makes no model calls. Sending messages uses each agent’s own sign-in, permissions, and usage limits.

Remote access is off by default. When pairing a phone or browser, choose **Read-only** or **Full control**, and revoke access from your desktop at any time. Official cross-network relay uses an AgentKib account; on a trusted local network, you can use [local Wi-Fi access](docs/remote/hosted-web-lan.md) without signing in.

Push alert payloads and iPhone Live Activity session titles are end-to-end encrypted between your desktop and paired device. When your desktop sign-in expires, AgentKib prompts you to sign in again and restores the official relay automatically once verified. See [Phone access](docs/remote/phone-access.md) and [Account & relay](docs/remote/account-relay.md) for details.

## Help and contributing

To diagnose a slow backend, export a sanitized trace summary via **Settings → Diagnostics → Export diagnostics**.

- [AgentKib Remote (iOS / Android)](https://github.com/starroyhq/agentkib-remote)
- [FAQ](docs/FAQ.md#english) · [Documentation index](docs/README.md) (mostly in Chinese) · [Release notes](https://github.com/starroyhq/agentkib/releases)
- [Contributing](CONTRIBUTING.md) · [Development guide](docs/DEVELOPMENT.md) · [Report an issue](https://github.com/starroyhq/agentkib/issues) · [Report a security issue privately](SECURITY.md)

AgentKib is open source under the [Apache License 2.0](LICENSE).
