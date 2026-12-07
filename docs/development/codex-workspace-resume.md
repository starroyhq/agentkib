# Codex 的工作区内续接

当 AgentKib 无法从 Codex 的原生转录核实前一写入者的临时目录时，桌面可以在用户确认后以工作区内可写的策略续接。按需审批仍交给用户，网络限制与 Codex 的受保护路径仍生效。新的写入策略排除前一进程的 `$TMPDIR` 和 `/tmp`。写入根保持为已核实的原生工作目录，更改会话归属的入口使用同一套证据。对应权限配置由 [Codex App Server](https://learn.chatgpt.com/docs/app-server) 和 [Codex 配置参考](https://learn.chatgpt.com/docs/config-file/config-reference#sandbox_workspace_write.exclude_slash_tmp) 定义。

## 桌面接线

| 位置 | 接线 |
| --- | --- |
| 会话发送 | 原因是 `native-policy-sandbox-tmpdir-mismatch` 或 `native-policy-sandbox-slash-tmp-mismatch` 时，使用下述本机预览核对能否收窄。预览成功才展示确认，保留原稿。确认后用原预览的草稿和新请求 ID 发出首条输入。 |
| 设为项目 Agent | 在原指派确认处核对主控会话。用户确认后，最终请求带该会话的票据。 |
| 指派 Worker | 保留其他资格检查。先单独核对每条有临时目录原因的 Codex 候选；在原指派确认处列出需要收窄的会话，最终提交带每条确认过的票据。 |
| 工作区之外的临时目录 | `live.workspaceResumeRestriction: "temporary-directory"` 表示宿主识别到一条原生命令的临时目录写入失败。用短状态词「临时目录受限」。原生命令需要临时文件时，可使用工作区内目录或者走已有的原生按需审批。 |

本机 `localClaude` 预览请求样例：

```json
{
  "operation": "codex-workspace-resume-preview",
  "sessionId": "indexed-session",
  "intent": {
    "operation": "send",
    "sessionId": "indexed-session",
    "requestId": "d6fd76b5-e83b-4a39-8adb-fb62d96230f0",
    "expectedRevision": 0,
    "text": "Run the tests"
  }
}
```

预览也接受 `intent.operation: "lead-designate"` 或 `"lead-assign-workers"`。后者的 `intent.sessionId` 是主控会话，`intent.workers` 是最终提交的候选列表，外层 `sessionId` 是本次要确认的会话。角色操作包含的 `scope` 如有传入，最终提交也使用同样的值。

成功返回 `{ ticket, expiresAt, sessionId, workspaceId, restriction: "workspace-only" }`。`expiresAt` 是毫秒 Unix 时间，票据有效期至多两分钟。发送时，桌面现有 `/send` 请求保留 `bootId`，加入 `workspaceResumeTickets: { "indexed-session": "<ticket>" }`。指派时，在原 `localClaude` 请求里加同样的映射。发送的预览与提交使用同一个请求 ID、修订号、草稿、附件和引用。原先已得到明确未派发的操作用新请求 ID 建立预览。

确认前可取消并保留草稿。票据只用于当前操作，转录、工作区或写入者变化后重新读取状态。回包丢失时用原请求 ID 查原回执。旧桌面、配对 Web、手机和自动派工沿用原有拒绝原因，读取旧宿主时沿用原流程。


## 已验证的原生行为

macOS Codex CLI 0.167.0，独立 HOME、Codex 数据目录和两个工作区外的临时目录，模型地址固定在回环。原写入者退出后，`thread/resume` 保持原线程并追加一条 `thread_settings_applied`，无用户输入。随后 `turn/start` 的原生转录中，该请求 ID 只出现一条对应用户输入，轮次 ID 与回包一致。生效规则只给工作区写入权限，保留用户按需审批、关闭沙箱网络、保护 `.git`、`.agents`、`.codex`、`.aws`。独立的原生沙箱命令实测工作区写入成功，`$TMPDIR` 和 `/tmp` 写入均被拒绝。

宿主夹具覆盖三个桌面入口、重复请求、配对设备、转录更新、原生写入者进入、变化的草稿、未知权限保护和原生回包策略不符。桌面确认界面由前端另行接线。真实 CLI 的验证范围是 macOS。所有平台都要求同一份有效策略证据，证据不足时保留原拒绝。
