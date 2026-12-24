# P6 消息内引用/引用块结构化预览呈现规范（Reference Preview）

- **日期**：2026-12-24
- **分支**：`agy/p6-reference-preview`
- **范围**：桌面端与配对 Web 共享会话阅读流（`@agentkib/session-ui`、`apps/desktop`、`apps/web`）纯呈现层升级
- **边界**：严格限于纯呈现层，**不修改** `ConversationEvent` / 协议数据模型、历史搜索发送格式、编排逻辑或后端代码；所有呈现层信息缺口均在本规范与交付报告中明确记录并诚实降级

---

## 1. 现状盘点与信息缺口

### 1.1 现有引用/引用块的数据来源与字段盘点

经盘点 `packages/session-ui`、`packages/runtime-protocol`、`packages/web-client` 与 `apps/desktop` / `apps/web`，当前会话流中实际存在三类消息内引用数据形态，均通过纯文本写入 `ConversationEvent.content` 并由 `SessionTranscript` → `EventRow` → `SafeMarkdown` 渲染：

| 来源路径 | 触发方式与所在文件 | 落盘/传输文本形态 | 呈现层当前可用字段 | 现状渲染问题 |
| --- | --- | --- | --- | --- |
| **1. 会话内划词引用（Quote v1，PR #1105）** | `packages/session-ui/src/transcript-quote.ts`（`formatTranscriptQuote`）+ `transcript-quote-toolbar.tsx` + `session-detail.tsx` | Markdown `blockquote`：<br>`> 引文正文`<br>`>`<br>`> — 作者 · 时间`（无时间时为 `> — 作者`；含代码块时内部为围栏代码；超 2000 码点附四语截断后缀） | 引文正文（文本/代码块/嵌套块）、来源作者标签（`你`/`You`/`あなた` 或 Agent 名/`助手`）、可选本地化时间字符串；结合当前会话已加载的 `events` 列表可做同会话纯呈现匹配 | 仅以裸 `.aui-markdown blockquote`（`border-l-2 pl-4 text-muted-foreground`）渲染；作者/时间与正文混在末尾，无法一眼识别来源、无长引用折叠、无法点击定位回原消息 |
| **2. 跨会话历史引用（History Reference）** | `packages/runtime-protocol/src/history-search.ts`（`formatHistoryReferences`）+ `packages/session-ui/src/conversation/history/history-search-controls.tsx`（`HistoryReferenceChips`）+ `apps/desktop/electron/main/web/history-references.ts` | 显式边界块：<br>`[History reference: {title \|\| "Untitled"} · {agent} · {kind}( · {toolName})?]`<br>`{content}`<br>`[/History reference]` | `title`（无标题时为 `"Untitled"`）、`agent`（原始标识，可经 `SessionPlatform.historySearch.agentName` 转显示名）、`kind`（`user` / `assistant` / `tool-input` / `tool-output`）、可选 `toolName`、引用片段 `content` | 已发送消息内直接按裸文本渲染，方括号头尾与用户正文混杂在一起，毫无视觉边界、来源标签或折叠控制 |
| **3. 普通/缺来源/嵌套 Markdown 引用块** | 用户手写 `> ...` 或助手回复中的 `> ...`、`> > ...` | 标准 CommonMark / GFM `blockquote`（可任意多层嵌套、可含列表/代码/段落） | 仅含引文节点本身，无作者、无时间、无来源事件 ID | 仅一条细竖线；长引用在流内无限拉高；多层嵌套导致缩进层层叠压，在用户窄气泡和移动端 Web 中极易挤压变形 |

> 注：`ConversationEvent`（定义于 `packages/web-client/src/conversation-event.ts`）目前**不包含** `reply_to`、`quote_source_event_id`、`references` 等结构化引用字段；草稿期的 `HistoryReferenceChips` 持有 `ResolvedHistoryReference`（含 `reference.sessionId` 与 `recordId`），但落入发送后的历史消息正文时只保留 `formatHistoryReferences` 序列化后的纯文本。

### 1.2 呈现层信息缺口（不越界修改，记录留档）

1. **缺口 1：同会话划词引用缺少权威 `sourceEventId` / `sourceTurnId` / ISO 时间戳**
   - `formatTranscriptQuote` 注入纯文本输入框时未携带原消息 `event.id`，且 `ConversationEvent` 无对应元数据字段。
   - **纯呈现降级策略**：在 `SessionTranscript` 中基于**未过滤事件序（`eventOrder`）严格定位当前消息边界**，仅在严格早于当前消息的同角色候选中按「去除截断后缀后的规范化正文 + 逐候选排除时间冲突」进行确定性只读匹配。若当前消息 ID 缺失或不在事件序中，**严禁放开整窗**；若存在多条非冲突候选、或署名带时间而仅有缺时间候选（无法核实时间一致）、或引文过短不足以区分，**绝不猜测取首条或末条跳转**，诚实展示「无法确定原消息」状态（不断言原消息必在窗外）；仅当命中唯一可核前序消息时展示「定位原消息」按钮；若前序无任何非冲突匹配则诚实展示「原消息未在当前视图」。
2. **缺口 2：已发送的历史引用缺少 `sourceSessionId` / `recordId` / `timestamp`（且允许同会话引用）**
   - `history-reference-model.ts` 允许从当前会话或任意其他会话插入历史引用，但 `formatHistoryReferences` 输出的 `[History reference: Title · agent · kind · toolName]` 不包含来源会话 ID、记录 ID 或原消息时间。
   - **纯呈现降级策略**：会话标题不唯一（且可能为 `"Untitled"` 或不在当前目录可见），呈现层**严禁按标题反猜 `sessionId`**。无确证来源 ID（或缺少当前会话 ID 对照）时，一律中性标示为「历史引用」与「历史记录引用片段」，不误判为「跨会话引用」；仅当显式持有 `sourceSessionId` 与 `currentSessionId` 且二者不同时标示为「跨会话引用」（有 `onOpenSession` 回调时点亮「打开来源会话」），二者相同时标示为「本会话历史」且不提供跨会话跳转按钮。
3. **缺口 3：无法在不持有权威 `turnId` 时自动跨分页拉取未加载原消息**
   - 不同于 `useUserTodoSourceJump` 拥有明确 `turnId` 并自动预取最多 3 页，纯呈现匹配只在已加载窗口内工作，**不触发**任何投机性网络分页请求。
4. **缺口 4：手工构造或含中点字符的作者名歧义**
   - 仅当末尾独立段落以 Unicode 长破折号 `— `（`U+2014`）开头且前面存在正文块时识别为归属行；仅当最后一个 ` · ` 之后片段符合时间格式时拆分为时间，避免把作者名自身的 `·` 误判为时间，也不把普通 `- ` 列表项误判为引用归属。

---

## 2. 引用卡结构与视觉层级

### 2.1 作用域边界

- **启用结构化引用预览的场景**：
  - `SessionTranscript` 内的所有普通用户消息与助手消息（通过内部 `ReferencePreviewContext` 自动启用，桌面端与配对 Web 自动共享，不重复分叉代码）；
  - 显式传入 `referencePreview` 的 `SafeMarkdown` 调用方或直接挂载的 `ReferencePreviewCard`。
- **保持标准 Markdown 原样的场景**：
  - `SafeMarkdown` 的 `literal={true}`（如 `cli_output` 命令输出）；
  - `ArtifactViewer` 等通用 Markdown 文档预览（README / 报告文档内的 `>` 仍保持文档引用块）；
  - 未启用 `referencePreview` 的独立 `<SafeMarkdown>`（100% 保持 Quote v1 R2.3 等既有原始 Markdown 转义回归断言）。
- **与 Quote v1 划词引用兼容（含 S2 跨折叠长卡划词边界）**：
  - 引用卡的头部元信息、状态徽标、跳转按钮、展开/收起按钮、渐隐遮罩、悬停预览浮层及嵌套折叠提示统一标记 `data-quote-ignore="true"`，确保用户再次划词引用消息时不会把 UI 装饰文案混入剪贴板或新引文。
  - **跨折叠长卡划词边界**：折叠态长引用正文使用 `max-block-size + overflow: hidden` 视觉裁剪（与 `.session-code-block-body[data-collapsed="true"]` 一致）。当用户从卡片之前拖选跨越折叠长卡至卡片之后并点击「引用」时，沿用 Quote v1「保留完整 DOM 选区写入可编辑草稿、不自动发送、不超出选区取文」的既有规则（同时保留普通滚出视口选区的既有语义）；若用户希望划词前先核对被折叠段落，可先点击「展开全部」或悬停预览。

### 2.2 四类引用形态的视觉结构

```text
┌─▎ [图标] [跨会话徽标*]  来源作者 / 来源会话标题  ·  14:30        [↗ 定位原消息 / 原消息未在当前视图]
│  ────────────────────────────────────────────────────────────────────────────────────────────
│  引用摘要正文（支持段落 / 行内代码 / 围栏代码块 / 内嵌子引用）
│  ...（超阈值时默认折叠至紧凑预览高度 + 底部渐隐遮罩，悬停弹出完整预览浮层）
│  ────────────────────────────────────────────────────────────────────────────────────────────
│  [ 展开全部（12 行） ⌄ ]
└──────────────────────────────────────────────────────────────────────────────────────────────
```

1. **短引用（同会话已归属，未超折叠阈值）**
   - 容器：语义 `<blockquote class="session-ref-card" data-slot="reference-preview" data-reference-kind="quote" data-reference-depth="1">`。
   - 左侧 `3px` 实色语义导轨（`--ref-rail-quote`）+ `1px` 细边框圆角卡片（`rounded-xl`），卡片底色与助手正文底色、用户消息气泡底色均保持清晰层次分离。
   - 头部单行（`data-reference-header`）：`Quote` 图标（13px）+ 粗体来源作者（单行省略，完整名称挂 `title`）+ 若有时间则以 `tabular-nums` 显示 `· 14:30` + 右侧来源状态/操作区：
     - 匹配到唯一可核前序原消息：可点击按钮 **`定位原消息`**（`CornerUpLeft` 图标 + 文案，`aria-label` 包含作者名）。
     - 存在多条相近前序候选、时间不可核或边界不明：中性次要文字状态 **`无法确定原消息`**（`data-reference-source-status="ambiguous"`，带完整 `title` 说明，不猜测跳转且不断言原消息必在窗外）。
     - 前序无非冲突匹配：中性次要文字状态 **`原消息未在当前视图`**（`data-reference-source-status="missing"`，带完整 `title` 说明，不可点击、不制造死按钮）。
   - 正文区完整展示，不渲染折叠栏与遮罩。
2. **缺来源引用（无归属信息的普通 Markdown `>`）**
   - 容器：`data-reference-kind="unattributed"`，左侧中性灰导轨（`--ref-rail-plain`）。
   - 紧凑单行头部：`Quote` 图标 + 次要标签 **`未标注来源`**（诚实表明缺失作者与时间，不捏造作者、不显示跳转按钮）。
   - 超长时同样适用长引用折叠与悬停预览。
3. **历史引用（`[History reference: ...]\n...\n[/History reference]`）**
   - 容器：语义 `<aside class="session-ref-card" data-slot="reference-preview" data-reference-kind="cross-session" data-reference-origin="unverified|same-session|cross-session" data-reference-depth="1">`，未确证/跨会话使用冷蓝导轨（`--ref-rail-cross`），确证本会话历史使用常规导轨（`--ref-rail-quote`）。
   - 头部两层信息紧凑排版：
     - 主行：`MessagesSquare` 图标 + 来源确证徽标（无确证时为 **`历史引用`**；确证 `sourceSessionId === currentSessionId` 时为 **`本会话历史`**；仅确证 `sourceSessionId !== currentSessionId` 时为 **`跨会话引用`**）+ 来源会话标题（缺失或为 `"Untitled"` 时回落到四语 **`未命名会话`**，不保留英文硬编码 `"Untitled"`）+ 右侧操作区（仅当显式传入非空 `sourceSessionId`、`onOpenSession` 且非已确证本会话时显示 **`打开来源会话`** 按钮，严禁以标题替代 `sourceSessionId`；无按钮时按确证态诚实显示「历史记录引用片段」/「来自当前会话的历史片段」/「来自其他会话的引用片段」）。
     - 元信息副行（有字段时呈现）：Agent 标识（经 `agentMark` + `platform.historySearch.agentName` 呈现，绝不在共享代码写 Agent 字面量判断）+ 本地化记录类型徽标（`用户` / `助手` / `工具输入` / `工具输出`）+ 可选等宽 `toolName` 胶囊。
   - 正文区：工具输入/输出使用等宽换行样式（`font-mono text-xs whitespace-pre-wrap break-words`），消息正文使用清晰易读的保留换行文本（`whitespace-pre-wrap break-words`），防止原始工具输出触发意外 HTML/Markdown 渲染。
4. **长引用与嵌套引用**
   - 详见第 4、5 节。

### 2.3 亮/暗/用户气泡/高对比度配色令牌与对比度门禁

所有新增令牌集中定义于 `packages/session-ui/src/reference-preview.css`，并在 `apps/desktop/src/core/theme-contrast.test.ts` 中纳入全量亮/暗/高对比度自动验算：

| 令牌 | 浅色模式 | 暗色模式 | 高对比度（浅） | 高对比度（暗） | 对比度目标 |
| --- | --- | --- | --- | --- | --- |
| `--ref-surface`（助手区卡底） | `#f4f6fa` | `#181a20` | `#ffffff` | `#14161b` | 与页面底区分 |
| `--ref-surface-on-user`（用户气泡内卡底） | `#f8f9fc` | `#191c22` | `#ffffff` | `#14161b` | 与用户气泡区分 |
| `--ref-header-bg`（卡头底） | `#edf0f6` | `#1f222a` | `#f1f5f9` | `#1e222b` | 稳定层次 |
| `--ref-border` | `#d8dde6` | `#2e3340` | `#475569`（1.5px） | `#94a3b8`（1.5px） | 高对比 >= 3:1 |
| `--ref-fg`（正文/作者主墨） | `#111318` | `#f3f4f6` | `#0b0d11` | `#ffffff` | AA >= 4.5:1，实际 >= 15:1（AAA） |
| `--ref-meta-fg`（时间/未标注来源/状态） | `#454e5c` | `#a1a9b8` | `#2c3340` | `#d1d5db` | 常规 >= 7:1（AAA），高对比 >= 10:1 |
| `--ref-action-fg`（定位原消息/展开操作） | `#1d4ed8` | `#93c5fd` | `#1e3a8a` | `#bfdbfe` | 浅 >= 6.4:1，暗 >= 9.5:1，高对比 >= 10:1 |
| `--ref-rail-quote`（同会话导轨） | `#4f5d75` | `#8b97ab` | `#1e293b` | `#cbd5e1` | 边界 >= 3:1 |
| `--ref-rail-plain`（缺来源导轨） | `#6b7280` | `#7b8494` | `#334155` | `#94a3b8` | 边界 >= 3:1 |
| `--ref-rail-cross`（跨会话导轨） | `#2563eb` | `#60a5fa` | `#1e40af` | `#93c5fd` | 边界 >= 3:1 |
| `--ref-cross-badge-bg` / `--ref-cross-badge-fg` | `#e8f0fe` / `#1d4ed8` | `#1b2840` / `#93c5fd` | `#dbeafe` / `#1e3a8a` | `#172554` / `#dbeafe` | 浅 >= 6.1:1，暗 >= 7.8:1，高对比 >= 8.3:1 |
| `--ref-nested-surface`（第 2+ 层内嵌底） | `#ebeff5` | `#21252f` | `#f8fafc` | `#1f2430` | 内嵌正文 >= 12:1 |
| `--ref-jump-ring`（定位回跳脉冲边框） | `#2563eb` | `#60a5fa` | `#1e3a8a` | `#bfdbfe` | 清晰定位反馈 |

- `forced-colors: active`：边框使用 `1.5px solid CanvasText`（左侧 `3px`），底色 `Canvas`，文字 `CanvasText`，操作文字 `LinkText`，无半透明遮罩。
- `prefers-reduced-motion: reduce`：禁用悬停浮层淡入、折叠图标旋转与回跳脉冲动画，回跳高亮改用清晰静态边框并在 1800ms 后自动移除。

---

## 3. 交互规范

### 3.1 点击定位回原消息（Click-to-Locate）

1. **触发条件**：仅当 `matchedSource` 按未过滤事件序在当前已加载会话流中匹配到唯一可核前序事件（`[data-event-id="<id>"]`）时渲染「定位原消息」按钮。
2. **定位流程（含折叠执行过程自动展开）**：
   - 若目标事件位于当前处于折叠态（含正在退场动画中的 `exiting` 态）的执行过程 `FoldRegion` 内，`SessionTranscript` 先将对应 `process` 分段置为展开态，并登记 `pendingJump` 等待目标节点 `[data-event-id="${targetEventId}"]` 真实挂载且脱离 `exiting` 后再执行定位（不出现点击零回调死按钮）。
   - 确认目标节点已挂载后，调用 `SessionDetail` 提供的 `onBeforeJump`（复用 `jumpFromIndex` 暂停自动贴底并抑制顶部自动翻页，避免回跳后被自动拉回底部）。
   - 在 `viewportRef`（无 `viewportRef` 时退回 `transcriptRef` 所在滚动容器）中将目标元素平稳滚动至视口顶部向下约 24% 位置（`prefers-reduced-motion: reduce` 时 `behavior: "auto"`，否则 `"smooth"`）。
   - 在目标事件容器设置 `data-reference-jump-highlight="true"`，触发 1800ms 边框脉冲高亮（不改变元素布局尺寸，零抖动），计时器结束或下一次点击时自动清理，组件卸载时清理 timer。
   - 在会话流根部的 `aria-live="polite"` 区域更新状态提示（`已定位到原消息`），辅助读屏用户感知跳转完成。

### 3.2 悬停展开预览（Hover Peek）与点击常驻展开

1. **悬停展开（零布局抖动）**：
   - 仅当长引用处于**折叠态**（`collapsed === true`）时生效。
   - 鼠标移入引用卡正文/容器后延迟 **160ms**（避免滚屏扫过时误弹）展示非破坏布局的悬浮预览浮层 `data-slot="reference-hover-preview"`（`role="region"`、`aria-label={copy.hoverPreviewLabel}`），最大高度 `18rem`、内部可独立纵向滚动，完整呈现当前引用的全部正文，并附带快捷按钮「固定展开」或允许直接点击卡片底部的展开按钮。
   - 鼠标移入浮层保持打开；离开卡片与浮层后经 120ms 宽限期收起；按 `Escape` 立即收起；点击底部「展开全部」按钮转为流内常驻展开并立即关闭浮层。
2. **点击常驻展开/收起**：
   - 底部按钮具备 `type="button"`、`aria-expanded={expanded}`、`aria-controls={bodyId}`，支持键盘 `Enter` / `Space` 切换，展开后移除高度限制与底部遮罩。

---

## 4. 长引用折叠策略

- **触发阈值**（纯函数确定性判定，不依赖真实布局测量，兼容 SSR/jsdom 与流式更新）：
  - `REFERENCE_COLLAPSE_LINES = 4`（正文逻辑行数 `> 4`）；或
  - `REFERENCE_COLLAPSE_CHARS = 240`（正文 Unicode 码点数 `> 240`）；或
  - 正文包含围栏代码块或内嵌子引用，且行数 `> 3` 或码点数 `> 120`。
- **折叠态表现**：
  - 正文容器设定 `max-block-size: 6.75rem`（约 4 行预览高度）+ `overflow: hidden` + 底部 `2.5rem` 渐隐遮罩（`data-reference-fade="true"`，背景与当前卡片底色精确衔接）。
  - 底部展开按钮文案优先给出行数（如 `展开全部（12 行）`）；当因单行超长（`lines <= 4` 但 `chars > 240`）触发折叠时，使用简洁文案 `展开全部引用`。
- **展开态表现**：取消高度上限与遮罩，按钮切换为 `收起引用` 与旋转 180° 的箭头图标。

---

## 5. 嵌套引用策略

- **层级定义**：由后置 rehype 插件计算每个 `<blockquote>` 的精确嵌套深度 `depth`（顶层为 `1`，内嵌一层为 `2`，更深为 `3+`）。
- **第 1 层（`depth = 1`）**：完整结构化引用卡（头部 + 左导轨 + 正文 + 可选折叠控制 + 悬停预览）。
- **第 2 层（`depth = 2`）**：轻量内嵌子引用条（`data-reference-depth="2"`）：
  - `2px` 细左导轨 + 紧凑内边距（`0.45rem 0.65rem`）+ 浅一层底色（`--ref-nested-surface`）；
  - 若自身带有明确归属（`— Author`），仅在顶部渲染单行紧凑作者/时间微标题，不重复套完整外层卡片头部；无归属时省去冗余「未标注来源」头部，保持清爽可读。
- **第 3 层及以上（`depth >= 3`）**：**防挤压钳位 + 默认折叠**：
  - 水平缩进彻底钳位（`margin-inline-start: 0`），避免在窄气泡或手机屏上被逐层挤成单字竖排；
  - 默认折叠为单行紧凑开关胶囊（`data-nested-collapsed="true"`）：`嵌套引用（第 N 层）` + 点击展开/收起，按需就地展开完整嵌套内容。

---

## 6. 四语言文案表

严格遵守 `docs/development/ui-terminology.md`：普通界面不使用「主机」、新增短文案不加段尾句号、会话实体统一采用 `会话` / `對話` / `Session` / `会話`。

| 键名 | 简体中文 (`zh-CN`) | 繁體中文 (`zh-Hant`) | English (`en-US`) | 日本語 (`ja-JP`) |
| --- | --- | --- | --- | --- |
| `quoteRegion` | 引用内容 | 引用內容 | Quoted message | 引用メッセージ |
| `quoteRegionBy` | 引用自 `{author}` | 引用自 `{author}` | Quoted from `{author}` | `{author}` からの引用 |
| `unattributed` | 未标注来源 | 未標註來源 | Source unspecified | 引用元不明 |
| `historyBadge` | 历史引用 | 歷史引用 | History reference | 履歴引用 |
| `historyRegion` | 历史引用：`{title}` | 歷史引用：`{title}` | History reference: `{title}` | 履歴引用：`{title}` |
| `historyOriginHint` | 历史记录引用片段 | 歷史紀錄引用片段 | Referenced history excerpt | 履歴からの引用抜粋 |
| `sameSessionBadge` | 本会话历史 | 目前對話歷史 | Current session history | この会話の履歴 |
| `sameSessionRegion` | 本会话历史引用：`{title}` | 目前對話歷史引用：`{title}` | Current session history reference: `{title}` | この会話の履歴引用：`{title}` |
| `sameSessionOriginHint` | 来自当前会话的历史片段 | 來自目前對話的歷史片段 | History excerpt from this session | この会話からの履歴抜粋 |
| `crossSessionBadge` | 跨会话引用 | 跨對話引用 | Cross-session | 別の会話から引用 |
| `crossSessionRegion` | 跨会话引用：`{title}` | 跨對話引用：`{title}` | Cross-session reference: `{title}` | 別の会話からの引用：`{title}` |
| `untitledSession` | 未命名会话 | 未命名對話 | Untitled session | 無題の会話 |
| `jumpToSource` | 定位原消息 | 定位原訊息 | Jump to original | 元のメッセージへ移動 |
| `jumpToSourceLabel` | 定位到 `{author}` 的原消息 | 定位到 `{author}` 的原訊息 | Jump to original message from `{author}` | `{author}` の元のメッセージへ移動 |
| `sourceAmbiguous` | 无法确定原消息 | 無法確定原訊息 | Original message ambiguous | 元のメッセージを特定できません |
| `sourceAmbiguousHint` | 当前视图存在多条相近消息或缺少时间依据，无法确认原消息 | 目前檢視中存在多則相近訊息或缺少時間依據，無法確認原訊息 | Multiple matching messages or missing timestamp metadata prevent confirming the original message | 表示範囲内に類似するメッセージが複数あるか、時刻情報が不足しているため特定できません |
| `sourceNotInView` | 原消息未在当前视图 | 原訊息未在目前檢視中 | Original not in view | 元のメッセージは表示範囲外 |
| `sourceNotInViewHint` | 原消息可能位于更早的未加载历史中，或已不在当前会话 | 原訊息可能位於較早的未載入歷史中，或已不在目前對話 | The original message may be in earlier unloaded history or outside this session | 元のメッセージは未読み込みの過去の履歴にあるか、この会話にありません |
| `openSourceSession` | 打开来源会话 | 開啟來源對話 | Open source session | 引用元の会話を開く |
| `crossSessionOriginHint` | 来自其他会话的引用片段 | 來自其他對話的引用片段 | Referenced excerpt from another session | 別の会話からの引用抜粋 |
| `expandQuote` | 展开全部（`{lines}` 行） | 展開全部（`{lines}` 行） | Show all (`{lines}` lines) | すべて表示（`{lines}` 行） |
| `expandQuoteShort` | 展开全部引用 | 展開全部引用 | Expand quote | 引用をすべて表示 |
| `collapseQuote` | 收起引用 | 收合引用 | Collapse quote | 引用を折りたたむ |
| `hoverPreviewLabel` | 引用完整预览 | 引用完整預覽 | Full quote preview | 引用の全体プレビュー |
| `nestedQuoteLabel` | 嵌套引用（第 `{depth}` 层） | 巢狀引用（第 `{depth}` 層） | Nested quote (level `{depth}`) | 入れ子の引用（第 `{depth}` 階層） |
| `expandNested` | 展开第 `{depth}` 层嵌套引用 | 展開第 `{depth}` 層巢狀引用 | Show level `{depth}` nested quote | 第 `{depth}` 階層の入れ子引用を表示 |
| `collapseNested` | 收起嵌套引用 | 收合巢狀引用 | Hide nested quote | 入れ子引用を折りたたむ |
| `kindUser` | 用户 | 使用者 | User | ユーザー |
| `kindAssistant` | 助手 | 助手 | Assistant | アシスタント |
| `kindToolInput` | 工具输入 | 工具輸入 | Tool input | ツール入力 |
| `kindToolOutput` | 工具输出 | 工具輸出 | Tool output | ツール出力 |
| `jumpedAnnouncement` | 已定位到原消息 | 已定位到原訊息 | Jumped to original message | 元のメッセージに移動しました |

---

## 7. 验证矩阵与 CI 门禁

1. **组件矩阵测试**（新增 `apps/desktop/src/features/sessions/conversation/features/sessions/reference-preview.test.tsx`）：
   - 短引用（含作者 + 时间 / 仅作者 / 在用户气泡与助手消息内 / 点击定位原消息滚动 + 脉冲高亮 + 暂停自动跟底）
   - 长引用（>4 行与 >240 字符折叠 / 展开与收起 / 悬停 160ms 弹出完整预览浮层 + Escape 关闭 / 围栏代码块引文）
   - 嵌套引用（第 2 层轻量内嵌 / 第 3+ 层默认折叠防挤压并支持展开）
   - 缺来源引用（无归属普通 blockquote 显示「未标注来源」且无假跳转；有归属但原消息未加载/时间冲突时显示「原消息未在当前视图」且不错误跳转）
   - 跨会话引用（`[History reference: ...]` 解析与结构化渲染、含中点标题、`"Untitled"` 本地化、工具类型与工具名、代码块内不误解析、显式 `sourceSessionId` 时展示「打开来源会话」回调）
   - 四语言完整覆盖（`zh-CN` / `zh-Hant` / `en-US` / `ja-JP`，无段尾句号、无「主机」）
   - Quote v1 划词兼容（引用卡装饰头/按钮标记 `data-quote-ignore="true"` 不污染新引文）
2. **对比度与无障碍门禁**：
   - 在 `apps/desktop/src/core/theme-contrast.test.ts` 新增对 `packages/session-ui/src/reference-preview.css` 浅色/暗色/高对比度全部前景色与背景色组合的自动化对比度验算及 `prefers-reduced-motion: reduce` / `forced-colors: active` 校验。
3. **全量 CI 门禁本地复刻**：
   - `pnpm format:check`、`pnpm lint`、`pnpm typecheck`、`node --test scripts/check-architecture.test.mjs`、`node scripts/check-architecture.mjs`、`node --test .github/scripts/*.test.mjs`、定向桌面与 Web 测试、`pnpm test:web`。
