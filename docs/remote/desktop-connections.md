# Native desktop connections / 原生桌面连接

## 中文

本文仅描述桌面「连接其他电脑」的原生局域网协议，与 [手机访问](phone-access.md) 及 [浏览器 LAN 直连](hosted-web-lan.md) 分开配置和配对。

通过电脑间的局域网连接，可以查看自己其他电脑的会话历史，并同步已读状态。发送消息、审批、停止 Agent、远程桌面和 Shell 不可用。

1. 在“设置 → 远程连接 → 其他电脑”打开“共享这台电脑”。还没选过网卡时，在原处选择要共享的私有 IPv4 接口并点“开始共享”；这个选择与手机局域网直连共用，以后在“高级设置”里改。共享开关立即生效，默认关闭；连接其他电脑不要求开启自己的共享。电脑名称在配对码旁点铅笔修改，失去焦点或按回车时保存。
2. 在共享电脑上生成一次性配对码。在控制端点左侧栏的「远程连接」，打开「添加电脑」。也可以从设置里的「其他电脑」点「添加电脑」。
3. 如果共享电脑出现在附近列表中，点它旁边的「配对」，输满 8 位配对码后会自动提交。找不到时，点「找不到？输入地址」或「输入地址」，填入共享电脑显示的 IPv4 地址、端口和 8 位配对码，再点「配对电脑」。
4. 应用自动完成两轮交换，在两端显示 6 位校验数字。在共享电脑的「配对申请」中比对两端数字，一致时点「数字一致，批准」，否则点「拒绝」。
5. 控制端显示「已连接」后，点「完成」。在「会话」中按电脑、工作区查看会话目录。目录定期更新，打开会话时分页读取历史。远程记录没有本地续接操作。

### 授权与隐私

- 授权允许查看**全部已登记工作区以及以后新增的登记工作区**。目录和历史可能包含代码、路径和敏感信息。只批准自己的电脑。授权单向生效。
- 每个配对码有效 5 分钟，最多发起 5 次配对。共享电脑接受开始请求时就计入次数。配对码通过校验后立即作废，申请在原配对码到期前等待共享电脑批准。重新生成配对码会取消原来的待批准申请。
- 新配对要求两台电脑都支持两轮校验。新版发起端识别到旧版共享端时会提示「需要更新」，旧版发起端可能只显示配对失败。更新两端后生成新码再配对。已有授权的连接可以继续使用。技术细节见[电脑间配对协议](protocol-compatibility.md#电脑间配对)。
- 后续连接使用持久设备证书固定；证书变化需要重新配对。私钥与授权在各自 Stable/Dev 数据目录的受限文件中保存，配对码仅存内存。
- 关闭共享会停止监听、广播和入站连接，但保留授权。「撤销」会阻止对应设备继续访问。关闭共享电脑的会话索引会停止历史共享，远程读取不会重新开启索引。索引开着时，目录请求可以返回已有的可信记录，并为尚待分类的 Codex 会话安排后台分类扫描。
- 控制端只在进程内存中保留远程目录、已加载的正文，以及远程记录的顺序和折叠状态。离线历史缓存最多保留 32 MiB 的 UTF-8 页面和键，满额时先淘汰最早读入的页面。临时掉线时保留剩余缓存并标记最后获取时间。确认撤销、停止共享、关闭索引或移除连接后清除相应历史与目录缓存。

### 会话目录与已读状态

目录包含已登记工作区的名称、路径和状态，以及会话标题、Agent、时间、消息条数、已读状态和可用的 Git 分支及工作树信息。主检出路径和工作树信息只在登记范围内共享。父会话或分叉来源不在当前目录内时，不显示对应的关联。

连接在线且会话支持已读同步时，在控制端的前台窗口读到当前历史底部，应用会核对这段历史覆盖的结果，核对成功后标为已读。支持手动标记时，也可以从控制端标记已读或未读。自动确认和手动标记都更新共享电脑的本机读者状态，登录账号视图中的未读点可能不变。由 Codex 提供原生已读状态的会话会更新共享电脑上同一 Codex 线程的标记。

### 网络与限制

首版仅支持局域网私有 IPv4，监听选定网卡，不绑定所有网卡，不设置端口映射或更改防火墙。mDNS 不可用时可尝试手动地址；访客网络隔离、防火墙及系统局域网权限可能阻止连接。应用不会为排障自动关闭这些安全措施。

配对、目录、分页历史和已读状态通过专用协议交换。历史读取按会话定位，协议不接受任意文件路径，也不转发桌面 RPC。目录和历史读取受体积、分页和并发上限约束。可查看的会话和事件取决于共享电脑能读取的来源，以及控制端支持的 Agent 和事件类型。

## English

This guide covers native desktop-to-desktop connections. [Phone access](phone-access.md) and [browser LAN access](hosted-web-lan.md) use separate configuration and pairing.

Connect your computers over a local network to browse session history and sync read status. Sending messages, approving requests, stopping agents, remote desktop, and shell access are unavailable.

1. In **Settings → Remote connections → Other computers**, turn on **Share this computer**. If no interface was chosen yet, choose the private IPv4 interface to share on right there and select **Start sharing**; phone LAN direct connection uses the same choice, which you can change later in **Advanced settings**. Sharing takes effect immediately and is off by default; outgoing connections do not require it. Rename the computer with the pencil next to the pairing code; the name saves on blur or Enter.
2. Generate a one-time pairing code on the sharing computer. On the controller, select **Remote connections** in the left sidebar to open **Add computer**. You can also select **Add computer** under **Other computers** in Settings.
3. If the sharing computer appears in the nearby list, select **Pair** next to it. Entering all eight digits submits the pairing code automatically. Otherwise, select **Can't find it? Enter an address** or **Enter address**, fill in the sharing computer's displayed IPv4 address, port, and eight-digit pairing code, then select **Pair a computer**.
4. The app makes two exchanges automatically and shows a six-digit verification number on each computer. Compare the numbers in **Pairing requests** on the sharing computer. Select **Digits match — approve** if they match, or **Reject** if they differ.
5. When the controller shows **Connected**, select **Done**. Browse the session catalog in **Sessions**, grouped by computer and workspace. The catalog refreshes periodically. History loads in pages when you open a session. Remote records cannot be continued in a local workspace.

### Authorization and privacy

Authorization covers **all registered workspaces, including future registrations**. The catalog and history may contain code, paths, and sensitive data. Approve only your own computers. Grants are one-way.

Each pairing code is valid for five minutes and allows up to five pairing starts. A start counts as soon as the sharing computer accepts it. A verified code is used up immediately, and the request awaits approval on the sharing computer until the code's original expiry. Generating a new code cancels the previous pending request.

Both computers must support the two-step verification exchange to pair. A newer controller shows **Update required** when it detects an older sharing computer. An older controller may show a generic pairing failure. Update both computers and generate a fresh code to pair. Previously approved connections continue to work. See the [desktop pairing protocol](protocol-compatibility.md#电脑间配对) for details.

Subsequent connections pin the persistent device certificate. Identity changes require pairing again. Private keys and grants live in restricted files inside the current Stable/Dev data directory. Codes remain in memory.

Disabling sharing stops listening, advertising, and incoming connections but retains grants. Revocation blocks that device. Turning off session indexing on the sharing computer stops access to history. Remote reads do not turn indexing back on. With indexing on, a catalog request can return trusted records already in the index and schedule background classification for Codex sessions still awaiting it.

Remote catalogs and loaded transcripts remain in the viewing app's process memory. During a temporary network outage, the app keeps the cache and shows when it last fetched it. Confirmed revocation, sharing or index shutdown, or connection removal clears the cache.

### Session catalog and read status

The catalog includes registered workspace names, paths, and status, along with session titles, agents, timestamps, message counts, read status, and available Git branch and worktree details. Primary checkout paths and worktree details are shared only within registered workspaces. Links to parent sessions or fork sources are omitted when those sessions are absent from the catalog.

When the connection is online and the session supports read-status sync, reaching the bottom of the history in the active window prompts the viewing app to check which result is covered and mark it read once confirmed. You can also mark the session read or unread manually when supported. Both automatic confirmations and manual marks update the local reader's status on the sharing computer. The unread dot in the signed-in account view may stay unchanged. For sessions whose read status comes from Codex, the update changes the native mark on the same Codex thread on the sharing computer.

### Network and limits

Only private LAN IPv4 is supported. AgentKib listens on the selected interface, does not bind every interface, configure port forwarding or change firewall rules. Try a manual address if mDNS is unavailable. Guest-network isolation, firewall rules and OS local-network permissions may prevent connection; the app never disables these protections automatically.

Pairing, the catalog, paginated history, and read status use a dedicated protocol. History requests identify sessions by ID. The protocol accepts no arbitrary file paths and forwards no desktop RPC calls. Size, pagination, and concurrency limits apply to catalog and history reads. The available sessions and events depend on the sources the sharing computer can read and the agent and event types the viewing computer supports.

## Validation boundary / 验证边界

Automated TLS and isolated dual-Runtime tests do not replace real cross-device acceptance. Validate discovery, certificate approval, revocation, firewall prompts and OS permissions on the intended machines. Windows file ACL enforcement also requires Windows verification.

自动 TLS 与隔离双 Runtime 测试不能代替真实跨设备验收。请在目标机器验证发现、证书确认、撤销、防火墙提示和系统权限；Windows 文件 ACL 实际生效也需要 Windows 验证。

## Phone and computer list feedback

Phone access-code guidance states the complete authorization scope in one paragraph: all current and future workspaces, no further confirmation on the computer, read-only history/files, full-control task actions/approvals/uploads, and sharing only with your own devices. Access levels and revocation remain in the authorized browsers list

An empty authorized-browsers list or nearby-computers list displays an explicit hint without an empty bordered row. Loading, failed reads and active discovery are not reported as an empty result. This changes presentation only; relay readiness, pairing, grant scope and security checks are unchanged
