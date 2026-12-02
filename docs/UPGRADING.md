# Upgrading / 升级指南

[English](#english) · [简体中文](#简体中文)

<a id="english"></a>

## English

Always download AgentKib from the [official Releases page](https://github.com/starroyhq/agentkib/releases) and verify the matching `.sha256` checksum before installing it.

### Current upgrade paths

- **macOS, Windows, and Linux AppImage**: use **Settings → General → Check for updates**. AgentKib downloads the matching package and asks before installation.
- **Ubuntu DEB and Fedora RPM**: the update screen opens the release page. Download the correct package and upgrade through the system package manager so package ownership remains consistent.
- **Manual install**: installing the latest official package over an older installation is supported when in-app update is unavailable. Quit AgentKib before replacing the application.

AgentKib v0.3.1 was the first release with the in-app updater. Install a newer official package manually when upgrading from v0.3.0 or earlier; later supported releases can then use the paths above.

Only the latest stable release is actively supported. Back up the AgentKib application-data directory before moving between distant versions or testing preview packages. Do not copy or merge the isolated `ai.agentkib.dev` development data into the stable `ai.agentkib` directory.

For a Claude Code turn managed by AgentKib, the running desktop version prepares continuation before quit or update. It can continue a long session when it verifies the interrupted turn and the transcript. If the process stopped but AgentKib cannot verify continuation, Home offers to open the session and the Project Agent receives the interruption result. When upgrading from a version without this check, let active turns finish before installing the update.

The first Worker catch-up after upgrading may report an earlier task from v0.37.3 whose turn ended without a recorded outcome. The report shows when it was recorded and includes the original task request ID. A confirmed outcome can still arrive later.

<a id="updating-to-0373"></a>

### Updating to 0.37.3

Before starting the update from 0.37.2, **wait for every running Claude Code conversation to finish. Quit AgentKib only after all of them are idle**, then install the update. The first quit is still handled by the 0.37.2 backend, which still writes a pause marker for affected Claude queues. If your Project Agent’s Claude Code terminal stays open during the update, it keeps control of that conversation.

When the upgraded host first opens a Claude queue paused by the system, Worker reports and user-queued messages less than 24 hours old can proceed once the host can safely send them. Messages queued for 24 hours or more, or with an unverified queue time, keep their original text and wait. Choose **Resume** next to **Queue paused** when you are ready to send them. AgentKib checks the queue age only during this migration. Existing manual pauses still apply.

#### Known limitations

Worker task-to-turn matching and report deduplication across the terminal and AgentKib are separate fixes. An inbox receipt keeps its 0.37.2 meaning and only prevents a report from being queued again. Reports already lost by 0.37.2 cannot be recovered. The first three cases were also listed in the Worker task-source fix. In these cases a report can be delivered one extra time.

1. 0.37.2 is interrupted between its two takeover writes, then upgraded.
2. The new host accepts a report, and delegation still has it pending. You return the session to the terminal and retry it in 0.37.2.
3. An older terminal plugin without native receipts encounters receipt remnants written by 0.37.2.
4. The new managed host delivers report A before an interruption leaves its copy in the terminal queue. After a downgrade, 0.37.2 merges B into that copy of A. On upgrading again and taking over, B can be sent once and A may appear once more with B. If A is still pending, takeover uses the complete batch, and handback treats the report fully covered by that batch as already in the terminal inbox. The terminal may also have delivered A or A+B during the downgrade. A can appear once more after upgrading again. In both cases the queue can continue and B is preserved.

Devin sends its usage-limit continuation directly. A scheduled continuation can still send while Devin’s outgoing message queue is paused.

### Updating to 0.37.4

**Empty the Codex queue before switching Codex accounts.** After a switch, the native queue can take and fail each pending item. Each failure produces its own report for a Project Agent, and AgentKib does not replay those items. Check that a new message succeeds on the new account before queueing more work.

Restored Codex quota holds are cleared if the session was archived, deleted, or had a new turn that ended after the hold was saved. A Claude quota hold saved before account binding keeps the earlier version’s manual recovery behavior across an app restart.

### macOS signing and historical packages

macOS releases starting with v0.3.2 are signed with the AgentKib Developer ID Application certificate and notarized by Apple. After verifying the checksum, drag AgentKib to Applications and open it normally.

The unsigned v0.3.1 and earlier packages are retained only for historical compatibility. If macOS blocks one of those verified historical packages, remove its quarantine attribute after moving it to Applications:

```bash
xattr -cr /Applications/AgentKib.app
```

Run this command only for an official AgentKib package whose checksum you have verified. It is not required for current signed and notarized releases.

### Package-specific notes

- Windows installers are not yet Authenticode-signed and can trigger SmartScreen. Verify the checksum and publisher source before continuing.
- AppImage updates replace the application image; keep the file executable after replacement.
- DEB and RPM users should not replace package-managed files manually. Use the appropriate package manager with the downloaded release artifact.
- Automatic downgrade is not supported. To roll back, quit AgentKib, back up application data, and reinstall an immutable older release only after checking its release notes and checksum.

If an update fails, record the installed version, target version, operating system, architecture, package type, and the exact error. Report ordinary failures through [GitHub Issues](https://github.com/starroyhq/agentkib/issues); report security-sensitive failures through the [private security process](../SECURITY.md).

---

<a id="简体中文"></a>

## 简体中文

请始终从[官方 Releases 页面](https://github.com/starroyhq/agentkib/releases)下载 AgentKib，并在安装前核对对应的 `.sha256` 校验值。

### 当前升级方式

- **macOS、Windows 和 Linux AppImage**：使用“设置 → 常规 → 检查更新”。AgentKib 会下载匹配的包，并在安装前请求确认。
- **Ubuntu DEB 和 Fedora RPM**：更新界面会打开 Release 页面。下载正确的包后通过系统包管理器升级，以保持包归属一致。
- **手动安装**：应用内更新不可用时，可以使用最新官方安装包覆盖旧版本。替换应用前请完全退出 AgentKib。

AgentKib v0.3.1 是首个包含应用内更新器的版本。从 v0.3.0 或更早版本升级时，请先手动安装较新的官方包；之后受支持的版本可以使用上述更新方式。

项目只主动支持最新正式版本。跨越多个版本或测试 Preview 包前，请备份 AgentKib 应用数据目录。不要把隔离的 `ai.agentkib.dev` 开发数据复制或合并到正式版 `ai.agentkib` 目录。

托管 Claude Code 轮次由退出或更新前正在运行的桌面版本准备续跑。能核实被中断的轮次和转录时，长会话也可续跑。已经停下但无法核实续跑时，首页会提供打开会话的入口，项目 Agent 会收到中断结果。从尚无这项检查的版本升级时，请等当前轮次结束后再安装更新。

升级后首次补查 Worker 时，项目 Agent 可能收到 v0.37.3 里已结束、结果未记录的旧任务汇报。汇报显示补记时间和原任务请求 ID，后续核实到的结果仍会送达。

<a id="更新至-0373"></a>

### 更新至 0.37.3

从 0.37.2 更新前，**请等正在跑的 Claude Code 会话结束，会话都空闲后再退出 AgentKib**，然后安装更新。第一次退出仍由 0.37.2 后台处理，受影响的 Claude 队列仍会写入暂停标记。升级时主控的 Claude Code 终端保持打开，该会话继续由终端控制。

升级后的宿主首次打开因系统原因暂停的 Claude 队列时，确认可以安全派发后，Worker 汇报和入队不满 24 小时的用户消息会继续发送。入队已满 24 小时或入队时间无法核实的消息保留原文并维持暂停。准备好后，在「排队已暂停」旁选择「恢复」即可发送。队列年龄仅在这次迁移时检查，已有的手动暂停继续有效。

#### 已知限制

轮次配对和跨路由防重是两项修复。入箱回执沿用 0.37.2 的语义，仅用于防止重新入队。0.37.2 已经丢掉的汇报无法补回。Worker 任务来源修复也列出了前三种情况。以下情况仍可能重复送达一次。

1. 0.37.2 在接管的两次写入之间中断，随后升级。
2. 新版宿主接下汇报、编排还没清理，随后交还并在 0.37.2 重试。
3. 没有原生回执的旧版终端插件遇到 0.37.2 留下的回执残留。
4. 新版托管已送出 A，却在清理终端副本前中断。随后降级，0.37.2 把 B 合到这份 A 里，再升级接管。B 仍可发送一次，A 可能随 B 再出现一次。A 尚未发送时，接管改用完整批次，交还也认定被完整覆盖的汇报已经入箱。降级期间也可能是终端把 A 或 A+B 送出，再升级后 A 可能再出现一次。两种都不卡死，B 不丢。

Devin 的额度续跑走直接发送，用户暂停 Devin 的待发队列时仍会发送。

### 更新至 0.37.4

**切换 Codex 账号前，队列里不要留待发。** 换号后，Codex 原生队列可能逐条取出待发项并失败。项目 Agent 会收到逐条失败汇报，AgentKib 不会重派这些条目。换号后先发一条消息确认可用，再排后续任务。

Codex 会话已归档、删除，或额度保持落盘后已有新轮次结束时，升级后会清除旧的保持。旧版留下且没有账号绑定的 Claude 额度保持，重启后仍按旧版规则手动恢复。

### macOS 签名与历史包

macOS v0.3.2 及以后版本使用 AgentKib Developer ID Application 证书签名，并通过 Apple 公证。核对校验值后，把 AgentKib 拖入“应用程序”即可正常打开。

未签名的 v0.3.1 及更早版本仅为历史兼容保留。如果 macOS 阻止打开已经核验的历史包，把它移入“应用程序”后可以移除隔离属性：

```bash
xattr -cr /Applications/AgentKib.app
```

只应对来自 AgentKib 官方 Release 且校验值一致的应用执行此命令。当前已签名和公证的版本不需要该操作。

### 不同包的注意事项

- Windows 安装包尚未进行 Authenticode 签名，可能触发 SmartScreen；继续前请核对校验值和发布来源。
- AppImage 更新会替换应用镜像；替换后应保持文件可执行。
- DEB 和 RPM 用户不应手工替换包管理器维护的文件，应使用对应包管理器安装下载的 Release 产物。
- 不支持自动降级。如需回退，请完全退出 AgentKib、备份应用数据，并在阅读发布说明和核对校验值后重新安装不可变的历史 Release。

更新失败时，请记录当前版本、目标版本、操作系统、架构、包类型和完整错误信息。普通问题通过 [GitHub Issues](https://github.com/starroyhq/agentkib/issues)反馈；涉及安全的信息按[私密安全流程](../SECURITY.md)报告。
