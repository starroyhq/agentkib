# Worker 汇报裸文本与 Markdown 呈现诊断

## 结论

已确认主因是投影时序，不是 user/assistant 两套 Markdown 渲染器不一致。汇报先作为普通 `user-message` 写入，随后才由账本绑定 `worker_reports`。历史快照缓存只比较原生转录版本，账本绑定完成后原生版本不变，缓存会继续返回没有结构化投影的旧事件，因此信封、Worker turn UUID、Task requests UUID、英文提示句和时间行会持续显示。

本次修复把汇报账本的投影版本纳入桌面与配对 Web 共用的 `SessionSnapshotHistory` 缓存键。账本写入或原生消息绑定后，下一次读取会重新投影为 `WorkerReportGroup`，现有投影会隐藏模型信封并把 `reply` 交给 `SafeMarkdown`。修复不改变原生历史、不凭文本前缀猜测汇报来源。

## 注入到渲染链路

1. `packages/backend/src/orchestration-report-content.ts:67-95` 的 `workerReport()` 组装模型侧信封。`attributeTurnReport()` 在 `:184-218` 追加发生时间、Worker turn 和 Task requests 行。批处理由 `packages/backend/src/report-delivery.ts` 用空行连接，保留正文换行。
2. 原生消息写入后，`packages/backend/src/worker-report-ledger.ts:projectItems()` 按同一主控会话、可信请求或原生消息证明和正文指纹挂接 `worker_reports`。没有证明时保持普通用户消息，避免把用户仿写文本升级成汇报卡。
3. `packages/backend/src/index.ts` 通过 `SessionSnapshotHistory` 给桌面和配对 Web 提供历史快照。原先缓存键只有原生历史版本。账本晚到时原生版本不变，导致投影永远停在旧的普通用户消息。现在缓存键同时包含该会话的汇报账本行版本。
4. `packages/session-ui/src/session-transcript.tsx:86-105,587-611` 只在结构化 `worker_reports` 存在且种类全已知时进入汇报卡。`packages/session-ui/src/worker-report-card.tsx:209-238` 用 `SafeMarkdown` 渲染 Worker 正文，错误才局部退回纯文本。

## Markdown 与 cr-004 核对

桌面和 Web 共用 `packages/session-ui/src/safe-markdown.tsx`，普通 user-message 和 assistant-message 都走同一套 `remark-gfm`、安全清洗和 Markdown 组件。隔离夹具把旧式汇报去掉 `worker_reports` 后渲染，列表生成 `<ul>/<li>`，加粗文本也保留结构，未复现“user 通道少渲染 Markdown”。当前代码中没有 `cr-004` 标识或会把汇报正文统一压成单行的实现。`messageText()`、`attributeTurnReport()` 和 `report-delivery` 的拼接均保留换行。若现场仍出现单行正文，应继续抓取实际事件的原始 `content`，区分传输内容已塌陷和快照仍未投影。

## B 级元数据呈现方案

1. **结构化卡片，元数据默认隐藏（现有方向，推荐）**。账本投影成功后展示 Worker 身份、状态、时间和正文 Markdown，信封句、UUID、`worker_read` 提示和报告 ID 不进入用户正文。成本约 0.5–1 人日，本次缓存修复使旧消息也能稳定到达该路径。
2. **卡片内折叠“诊断详情”**。默认隐藏模型信封，仅在用户主动展开时显示脱敏后的发生时间和可复制的短引用，完整 UUID 仍只在诊断导出中提供。成本约 1–2 人日，需要定文案、权限和复制范围。
3. **独立诊断管道**。转录只保留结构化卡片引用，原始 UUID 和模型提示句留在受限诊断数据，不再进入会话正文或复制内容。成本约 2–3 人日，涉及协议投影、导出和旧版本兼容，需架构确认。

## 验证

- 汇报账本 4 项测试通过，新增用例验证投递登记和原生消息绑定都会改变投影版本。
- 快照历史、Worker 汇报卡和转录定向套件共 70 项通过。
- backend typecheck、format、lint、`git diff --check` 和架构门禁通过。
