# Claude 回环夹具

`claude-loopback.mjs` 在 `127.0.0.1` 上提供合成的 Anthropic Messages 接口，供沙盒里的真 Claude CLI 使用。它不连外网，只读写沙盒根目录里的文件。

- `startClaudeLoopback({ root })` 启动服务，把端口写到 `<root>/model-port`。调用端负责 `close()`，它会结束挂起的请求再停服务。也可以单独运行 `node qa/fixtures/loopback/claude-loopback.mjs <root> [--control <file>]`，收到 SIGINT 或 SIGTERM 时退出。
- `writeLoopbackClaude({ root, bin, claude })` 写出 `<bin>/claude`，`claude` 是真 CLI 的绝对路径。包装要求 `HOME` 是 `<root>/home`、`CLAUDE_CONFIG_DIR` 是 `<root>/home/.claude`，否则以 70 退出。它去掉 `ANTHROPIC_API_KEY` 和 `CLAUDE_CODE_OAUTH_TOKEN`，把 CLI 指向回环，再 `exec` 真 CLI。`bin` 要放在沙盒 `PATH` 的最前面。
- 沙盒根目录必须是临时目录下的规范路径，先取 `realpath`。
- **真 CLI 只在 `sandbox-exec` 沙盒里用**，例如 `.github/scripts/desktop-acceptance-launch.mjs`：在 `prepare` 回调里传 `context.scratch` 和 `context.fixtureBin`。包装只管 `HOME`、`CLAUDE_CONFIG_DIR` 和两个凭据变量。钥匙串、出网、切换供应商和代理的环境变量、系统级 managed settings、工作目录里的项目 `.claude/`，都靠启动器的白名单环境和 `sandbox-exec` 挡。

## 控制文件

默认是 `<root>/loopback.json`。每个请求都重新读一次，测试可以在两步之间改规则。文件不存在时一律回复 `LOOPBACK-NEUTRAL`。

```json
{
  "reply": "LOOPBACK-NEUTRAL",
  "rules": [
    { "id": "first-report", "match": "V3-RESULT-1", "fail": { "status": 500, "times": 1 } },
    { "id": "report-limit", "match": "V3-RESULT-LIMIT", "fail": { "status": 500 } },
    {
      "id": "dispatch-hold",
      "match": "V10-TASK",
      "hold": { "until": "release-v10", "timeoutMs": 60000 },
      "reply": "V10-DONE"
    },
    {
      "id": "dispatch",
      "match": "V3-DISPATCH",
      "when": { "tool": "worker_send" },
      "tool": { "name": "worker_send", "input": { "worker": "worker-1", "title": "V3", "text": "V3-TASK-1" } }
    }
  ]
}
```

- 规则按顺序比对，取第一条 `match` 出现在最新一条用户消息里的规则。比对的文字包括 `tool_result` 里的文字。
- `when.stream` 只匹配流式或非流式请求。`when.tool` 只在请求提供了以这个名字结尾的工具时匹配。CLI 的旁路请求不带工具，所以用它可以只匹配主控或 Worker 的主轮。
- `fail` 让前 `times` 次匹配返回这个状态码，之后正常回复；不写 `times` 就一直失败。
  - 默认带 `x-should-retry: false`，CLI 不会自己重试；写 `retry: true` 时改为 `true`。
  - 次数按规则 ID 记在服务内存里，服务重启后从头算。
- `hold` 等 `<root>/<until>` 出现再回复。`until` 是沙盒根目录里的单个文件名，不能只由点组成。
  - 等待发生在响应头之前，所以 CLI 一帧也收不到。
  - 超过 `timeoutMs` 回 504。默认 120 秒，最多 600 秒。
  - 客户端断开后不再等。
- `delayMs` 在回复前固定等待，最多 600 秒。
- `reply` 是回复文字。`tool` 调用名字以 `tool.name` 结尾的工具；请求里没有这个工具时，回复 `LOOPBACK-TOOL-UNAVAILABLE-<name>`。两者只能写一个。
- 控制文件写错时，请求回 500，记录里带错误原因。

## 记录

每个 `/v1/messages` 请求在 `<root>/loopback-requests.jsonl` 追加一行。记录时间、命中的规则和第几次命中、是否流式、状态码，以及挂起时长、是否超时、客户端是否断开、工具是否可用。不记消息内容。

## 对应验收行

- V3：给第一条汇报的标记设 `fail.times: 1`，验退避后成功；不设 `times`，验连续失败到上限。
- V10：给派发的任务标记设 `hold`，到点再创建放行文件。

坏协议帧（V2）和拖慢 CLI 启动（V14）还没有。
