# Native desktop connections / 原生桌面连接

## 中文

本文仅描述桌面「连接其他电脑」的原生局域网协议，与 [手机访问](phone-access.md) 及 [浏览器 LAN 直连](hosted-web-lan.md) 分开配置和配对。

AgentKib 可以连接另一台 AgentKib，也可以允许其他设备查看本机历史。本阶段只读：不发送消息、不审批或停止 Agent，不提供远程桌面、Shell、公网 Relay 或 Web 客户端。

1. 在“设置 → 远程连接 → 其他电脑”打开“共享这台电脑”。还没选过网卡时，在原处选择要共享的私有 IPv4 接口并点“开始共享”；这个选择与手机局域网直连共用，以后在“高级设置”里改。共享开关立即生效，默认关闭；连接其他电脑不要求开启自己的共享。电脑名称在配对码旁点铅笔修改，失去焦点或按回车时保存。
2. 主机生成一次性配对码。控制端在“其他电脑”点“添加电脑”（会话页的“连接其他电脑”打开同一个窗口），附近开了共享的电脑会自动列出，点“配对”；找不到时用“输入地址”填主机显示的 IPv4 地址和端口。
3. 输入 8 位配对码（从附近的电脑进入时输满即提交），两端核对同一组校验数字。主机确认设备和授权范围后批准；数字不一致时拒绝。
4. 控制端在「会话」中按主机、工作区查看已索引的历史。目录定期更新，正文按选择和分页读取；远程记录没有本地续接操作。

### 授权与隐私

- 授权允许查看**全部已登记工作区以及以后新增工作区**的会话历史，可能包含代码、路径和敏感信息。仅批准可信设备。授权单向生效，不自动开放反向访问。
- 配对码 5 分钟过期，错误累计 5 次失效；重新生成、成功提交、拒绝和超时使相应配对凭据失效。成功提交后仍须主机批准，数字校验绑定双方证书及本次连接。
- 后续连接使用持久设备证书固定；证书变化需要重新配对。私钥与授权在各自 Stable/Dev 数据目录的受限文件中保存，配对码仅存内存。
- 关闭共享会停止监听、广播和入站连接，但保留授权；「撤销」禁止对应设备继续访问。关闭主机的会话索引会停止历史共享，不会由远程请求自动开启或扫描。
- 控制端的远程目录、已读正文及远程记录的顺序和折叠状态只留在进程内存。离线历史缓存最多保留 32 MiB 的 UTF-8 页面和键，满额时先移除最早读入的页面。临时掉线保留剩余缓存并标记最后获取时间。确认撤销、停止共享、关闭索引或移除连接后清除相应历史与目录缓存。

### 网络与限制

首版仅支持局域网私有 IPv4，监听选定网卡，不绑定所有网卡，不设置端口映射或更改防火墙。mDNS 不可用时可尝试手动地址；访客网络隔离、防火墙及系统局域网权限可能阻止连接。应用不会为排障自动关闭这些安全措施。

当前历史沿用已有 Codex / Claude Code 会话读取能力，不声称所有 Agent 都有可读取历史。网络只开放白名单配对和只读目录/分页接口，不转发任意桌面 RPC 或接受文件路径。目录与历史读取受体积、分页和并发上限约束。

共享端按控制端支持的 Agent 和事件类型返回目录与历史。0.37 控制端仍能查看它支持的会话和事件。两台电脑都更新后，可查看新增的会话来源和上下文压缩分界。

## English

This guide covers native desktop-to-desktop connections. [Phone access](phone-access.md) and [browser LAN access](hosted-web-lan.md) use separate configuration and pairing.

AgentKib can connect to another desktop and accept incoming devices independently. This stage shares read-only history: no message sending, Agent approvals/stopping, remote desktop, shell, public relay or web client.

1. In **Settings → Remote connections → Other computers**, turn on **Share this computer**. If no interface was chosen yet, choose the private IPv4 interface to share on right there and select **Start sharing**; phone LAN direct connection uses the same choice, which you can change later in **Advanced settings**. Sharing takes effect immediately and is off by default; outgoing connections do not require it. Rename the computer with the pencil next to the pairing code; the name saves on blur or Enter.
2. Generate a one-time code. On the controller, select **Add computer** under **Other computers** (the session page's **Connect other computers** opens the same window). Nearby sharing computers are listed automatically; select **Pair**, or use **Enter address** with the host's displayed IPv4 address and port.
3. Enter the eight-digit code (from a nearby computer it is sent once all eight digits are in) and compare the verification numbers on both devices. The host explicitly approves the device and scope; reject mismatching numbers.
4. Browse indexed history in **Sessions**, grouped by host and workspace. Directories refresh periodically; transcript pages load on selection. Remote records cannot use local workspace continuation.

### Authorization and privacy

Authorization covers **all registered workspaces, including future additions**. History may contain code, paths and sensitive data. Approve only trusted devices. Grants are one-way, not reciprocal.

Codes expire after five minutes or five failed attempts. Regeneration, successful submission, rejection and timeout invalidate the corresponding pairing credentials. Submission still requires host approval. Verification binds both certificates and the current connection; subsequent connections pin the persistent device certificate. Identity changes require pairing again.

Private keys and grants live in restricted files inside the current Stable/Dev data directory. Codes remain in memory. Disabling sharing stops listening, advertising and incoming connections but retains grants. Revocation blocks that device. Disabling host session indexing stops history sharing; remote reads never enable indexing or trigger a scan.

Remote directories and loaded transcripts remain in controller process memory only. Temporary network loss retains visibly stale history; confirmed revocation, sharing/index shutdown or connection removal clears it.

### Network and limits

Only private LAN IPv4 is supported. AgentKib listens on the selected interface, does not bind every interface, configure port forwarding or change firewall rules. Try a manual address if mDNS is unavailable. Guest-network isolation, firewall rules and OS local-network permissions may prevent connection; the app never disables these protections automatically.

History currently uses the existing Codex / Claude Code readers, not universal Agent support. Network operations are allowlisted pairing and read-only catalog/pagination capabilities, not arbitrary desktop RPC forwarding or file-path input. Size, pagination and concurrency limits apply.

The sharing desktop sends catalog rows and history events the controller supports. A 0.37 controller can still browse its supported sessions and events. Update both desktops to see the added session sources and context compaction boundaries.

## Validation boundary / 验证边界

Automated TLS and isolated dual-Runtime tests do not replace real cross-device acceptance. Validate discovery, certificate approval, revocation, firewall prompts and OS permissions on the intended machines. Windows file ACL enforcement also requires Windows verification.

自动 TLS 与隔离双 Runtime 测试不能代替真实跨设备验收。请在目标机器验证发现、证书确认、撤销、防火墙提示和系统权限；Windows 文件 ACL 实际生效也需要 Windows 验证。

## Phone and computer list feedback

Phone access-code guidance states the complete authorization scope in one paragraph: all current and future workspaces, no further confirmation on the computer, read-only history/files, full-control task actions/approvals/uploads, and sharing only with your own devices. Access levels and revocation remain in the authorized browsers list

An empty authorized-browsers list or nearby-computers list displays an explicit hint without an empty bordered row. Loading, failed reads and active discovery are not reported as an empty result. This changes presentation only; relay readiness, pairing, grant scope and security checks are unchanged
