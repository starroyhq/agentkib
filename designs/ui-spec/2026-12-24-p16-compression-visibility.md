# P16 上下文压缩状态可见性 UX 呈现规范

- **日期**：2026-12-24
- **分支**：`agy/p16-compression-visibility`
- **工作目录**：`/Users/kouzen/Documents/data/agy-wb-p16`
- **范围**：桌面端（及 `@agentkib/session-ui` 桌面/Web 共享会话呈现层）纯呈现层升级
- **边界**：只消费数据模型中已存在的压缩与上下文信号，**不造信号、不改压缩触发逻辑、不碰后端与编排**；现有数据模型不足以支撑的项在本规范与交付报告中明确列为「主机侧待补信号」

---

## 1. 现状清点：数据模型中已有的压缩相关信号

经全量排查 `packages/web-client`、`packages/runtime-protocol`、`packages/session-ui` 与 `apps/desktop/src`（并只读核对 `packages/backend` 实际下发形状），当前已存在以下信号及其消费现状：

| 信号来源 | 精确字段 / 类型 | 当前下发语义 | 现有 UI 消费状况与缺口 |
| --- | --- | --- | --- |
| 实时状态 (`Live`) | `live.activity?: "compacting" \| null` | Claude managed/follower、Codex managed/follower、DSH follower、Antigravity ACP 正在压缩上下文时推送 `"compacting"` | ① 仅在对话流最底部渲染一行灰色 `LoaderCircle + 正在压缩上下文`（上滑翻历史时完全不可见）；② `ContextUsageRing` 显示静态灰色 `—`，与无数据外观几乎无异；③ `sessionDisplayState` 在 Codex 与 Claude Code 分支**遗漏**了 `live.activity === "compacting"` 判断，导致压缩期间顶栏状态误报为「在 AgentKib 中运行」或「仅可查看」；④ 输入区缺少不阻塞编辑的温和说明 |
| 上下文用量 (`ContextUsage`) | `usedTokens`、`contextWindow`、`state`（`"ready" \| "pending" \| "stale" \| "unavailable"`）、`historical`、`updatedAt`、`reason`（含 `"session-compacting"`、`"compaction-completed"`、`"claude-post-compaction-usage"`、`"claude-post-compaction-current-window"`、`"usage-after-compaction-unconfirmed"`） | 宿主持续上报上下文占用，压缩完成后置为 `stale` 并带有 `compaction-completed` / `claude-post-compaction-usage` 等原因码 | ① 无论占用 15% 还是 95%，`ContextUsageRing` 均为同一种中性灰色，**压缩发生前毫无视觉征兆**；② `useObservedContextUsage` 内部已维护 `afterCompaction` 屏障（追踪「压缩刚结束、等待首份新读数」），但**未向外透传**，UI 完全未消费 |
| 会话能力 (`SessionCapabilities`) | `capabilities.features["queue-add"]?.available`、`capabilities.features.compact?.available`、`access.device.advancedControl` | 声明压缩期间是否允许用户提交入队、以及是否支持手动 `/compact` | 未在压缩进行中提示中向用户说明「可继续编辑草稿，提交将加入待发队列」还是「可继续编辑草稿，完成后即可发送」 |
| 对话事件流 (`ConversationEvent`) | `kind === "compaction-boundary"`、`id`、`timestamp?: string`、`compaction_trigger?: "auto" \| "manual" \| "unknown"`、`content?: string`（当前后端 `compactionBoundaryEvent` 恒为 `null`） | Claude Code（`auto`/`manual`）、Codex（`unknown`）等在历史流中持久化压缩边界事件，事件在 `page.events` 中的顺序即压缩发生的精确时间线位置 | ① `CompactionBoundaryRow` 仅画一条 24px 灰虚线胶囊 `⇄ 已压缩上下文 · HH:MM（自动）`，未解释该线意味着什么；② **无任何「失忆边界」视觉区分**——上滑到边界之前的消息与窗口内消息长得一模一样；③ 无详情/摘要诚实入口；④ `SessionIndexRail` 的 `IndexMessage` 类型已含 `"boundary"`，但 `projectSessionIndex` **完全忽略**压缩边界，索引轨道与预览卡无任何出窗标记 |
| 分页元信息 (`ConversationEventPage`) | `page.next_cursor?: string` | 指示当前页面上方是否还有未加载的更早历史 | 未与压缩边界联动，若贸然显示「共 N 轮已压缩」会在分页场景下失实；必须结合 `hasEarlier` 诚实标注范围 |

### 1.1 明确缺失的信号（不造信号，供主机侧后续补齐）

| 缺失项 | 当前事实 | 呈现层诚实处理策略 |
| --- | --- | --- |
| 压缩摘要正文 / 要点预览 | `packages/backend/src/session-compaction-boundary.ts` 明确注释 `Summary/replacement-history text stays private`，`compaction-boundary` 事件的 `content` 恒为 `null`，亦无摘要读取 API | 边界详情面板中诚实说明「当前未提供本次压缩生成的摘要正文，仅保留时间线标记与出窗边界」；同时在渲染层预留对非空 `event.content` 的只读展示位，待主机侧开放后即可平滑呈现 |
| 压缩前/后 Token 对比（释放量） | `compaction-boundary` 事件不含 `tokens_before` / `tokens_after`；刷新会话后无法得知历史压缩释放了多少 Token | 不捏造释放百分比或节省 Token 数；仅在实时 `afterCompaction` 窗口内诚实告知正在等待新读数 |
| 进行中阶段与细粒度进度 | `Live.activity` 仅二元值 `"compacting" \| null`，无 `phase`、`progress` 或通用 `startedAt` | 使用不定进度动效，不捏造进度条或预计剩余秒数 |
| 全会话级跨分页压缩元数据 | `ConversationSessionSummary` 无 `compaction_count`、`latest_compaction_id`、`latest_compaction_at` 等字段 | 仅按当前已加载页统计并结合 `hasEarlier` 标注范围；若最新压缩早于已加载页则不猜测存在压缩 |
| 保留片段（`preservedSegment`）与压缩失败回退原因 | Claude 原生记录中的 `preservedSegment` 未透传到 `ConversationEvent`；亦无 `compaction-failed` 事件 | 说明文案保持诚实克制（「不再以原文留在当前上下文窗口中」），不谎称「全部内容已丢失」或「已全部保留」 |
| 会话列表目录级压缩态 | `ConversationSessionSummary.continuation` 无独立 `activity: "compacting"` 字段，侧栏列表将压缩折算为普通 `running` | 本次仅在已打开会话的顶栏/详情/输入区/时间线升级呈现，不篡改目录模型 |

---

## 2. 呈现架构与四大场景设计

严格遵守 `docs/development/ui-terminology.md`（不用「主机」、简体「会话」/繁体「對話」/日文「会話」/英文「session」、新增文案不加段尾句号）、U118 文案门禁、WCAG AA/AAA 对比度门禁与 `prefers-reduced-motion: reduce`。

### 2.1 场景一：压缩前兆 —— 高上下文占用温和预警

- **消费信号**：`ContextUsage` 计算出的 `percent`（`usedTokens / contextWindow * 100`）与 `state`（`"ready" | "stale"`）。
- **阈值分级**（纯呈现函数 `resolveContextUsageLevel(percent, compacting)`）：
  - `compacting === true` → `"compacting"`（优先级最高，见场景二）
  - `percent === undefined` 或不可用 → `"none"`（保持中性灰 `text-muted-foreground` 与 `--` 标识）
  - `percent < 80` → `"normal"`（保持中性灰 `text-muted-foreground`，安静不打扰）
  - `80 <= percent < 92` → `"high"`（琥珀警告色 `--status-waiting` / 高对比度 `--status-waiting-text`，`data-usage-level="high"`）
  - `percent >= 92` → `"critical"`（红色临近上限色 `--status-failed` / 高对比度 `--status-failed-text`，`data-usage-level="critical"`）
- **交互与既有契约保护**：
  - 仅通过语义圆环颜色与 `data-usage-level` 传递渐进预警，**不额外弹出噪声横幅**，保持空闲态干净。
  - 完全保留 `ContextUsageIndicator` 既有 `aria-description` 格式与 Tooltip 段落结构（`<p>` 数量与文案不变），确保所有既有无障碍与回归测试零破坏。

### 2.2 场景二：正在压缩 —— 不阻塞输入区的温和提示

压缩触发期间（`online && live.activity === "compacting"`），在四个视觉锚点保持一致且互不重复的反馈：

1. **输入区上方温和提示条（`CompactionLiveBanner`，`data-slot="compaction-live-banner"`）**：
   - **位置**：位于 `SessionReader` 输入区顶部（`.reader-composer` 内、输入胶囊上方），固定在视口底部不随对话流滚动消失——用户即使上滑翻阅历史也能一眼看见正在整理上下文。
   - **非阻塞承诺**：绝不覆盖、锁死或隐藏输入框；用户可随时继续输入、修改草稿、增删附件或引用。
   - **按宿主真实能力分流（`data-compaction-mode`）**：
     - `queue`（受管输入区且 `capabilities.features["queue-add"]?.available === true` 且具备高级控制权限）：告知「正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，提交将加入待发队列」
     - `wait`（受管或基础输入区，但当前不可排队）：告知「正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，完成后即可发送」
     - `readonly`（只读视图）：告知「正在整理上下文，历史记录会完整保留」
   - **视觉与无障碍**：
     - 使用锁定二层语义色 `--status-running-soft` 背景、`--status-running-text` 文字与淡蓝边框（`prefers-contrast: more` 下切换为实线高对比度边与深蓝/亮蓝文字）。
     - 左侧轻量旋转图标 `LoaderCircle`（`prefers-reduced-motion: reduce` 时静止）。
     - 使用 `role="note"`（不与对话流末尾 `role="status"` 产生双份屏幕阅读器播报），文案不复写 `contextUsageCopy.compacting` 裸串，确保一屏唯一性。
     - 当 `writerRestart`、`degradedReadOnly` 或 `!online` 生效时自动让位隐藏。
2. **上下文圆环进行中态（`ContextUsageRing`）**：
   - 传入 `compacting={true}` 时渲染 `data-compacting="true"`，以 `--status-running` 呈现一条温和旋转的四分之三弧（使用 `<path>` 元素，避免与百分比填充 `<circle pathLength="100">` 冲突；减弱动效时保持静止亮弧），与未知态静态灰色 `—` 一眼区分。
   - 触发器内不新增可见文字 `<span>`，保留 `aria-description={copy.compacting}` 与悬停提示。
3. **对话流末尾原位状态（`SessionDetail` `[data-session-turn-status="compacting"]`）**：
   - 保持原位、`role="status"` 与精确文案 `contextUsageCopyForSurface(locale, layout).compacting`。
4. **顶栏状态一致性（`sessionDisplayState`）**：
   - 为 `codex` 与 `claude-code` 分支补齐 `live.activity === "compacting"` 检查（位于授权/会话匹配/外部占用之后，优先级低于待审批/待提问），返回 `{ label: contextUsageCopyForSurface(locale, surface).compacting, reason: "", tone: "active" }`，与 `deepseek-harness` 及通用分支对齐，消除压缩期间顶栏误显「在 AgentKib 中运行」或「仅可查看」的偏差。

### 2.3 场景三：压缩刚完成的过渡留痕

- **消费信号**：`useObservedContextUsage` 透出的只读 `afterCompaction: boolean`（原有内部屏障，零改动判定逻辑）与 `live.usage?.reason === "compaction-completed"`。
- **触发条件**：`online && !compacting && !writerRestart && !degradedReadOnly && (afterCompaction || live.usage?.reason === "compaction-completed")`。
- **呈现形态（`data-slot="compaction-completed-hint"`）**：
  - 在输入区上方同一温和槽位显示中性偏绿/柔灰单行微条：「上下文压缩已完成，正在等待新的上下文用量读数」。
  - 若当前已加载 `page.events` 中已存在 `compaction-boundary` 事件，微条右侧提供轻量操作按钮「查看边界」，点击平滑滚动定位至最新压缩边界元素（`prefers-reduced-motion: reduce` 下采用无动画直跳）。
  - **自动消退**：一旦宿主推送新 Token 读数（`afterCompaction` 归零且 `reason` 更新）、离线、或切换会话时立即自动隐藏，绝不滞留。

### 2.4 场景四：压缩完成后的时间线留痕、摘要入口与「失忆边界」

#### A. 时间线边界标记与详情/摘要入口（`CompactionBoundaryRow`）
- **结构分层（严格兼容既有 `[role="separator"][data-compaction-boundary]` 契约）**：
  - 外层容器：`div[data-compaction-boundary-block={trigger}][data-compaction-latest={isLatest ? "true" : "false"}][data-compaction-anchor={event.id}]`
  - 第一行（分隔线主体）：`div[role="separator"][aria-label={label}][data-event-id={event.id}][data-compaction-boundary={trigger}]`
    - 保留精确标签格式 `compactionBoundaryLabel(locale, event.timestamp, trigger)`（如 `已压缩上下文 · 17:07（自动）` / `已压缩上下文 · 17:18`），内部 **0 个 `<button>`**。
    - 最新压缩边界胶囊采用更清晰的语义描边与底色，区别于更早历史边界。
  - 第二行（诚实副标 + 摘要/详情切换，位于分隔线**下方同级**）：
    - **最新边界（活跃「失忆边界」）**：显示克制方向副标「此线以上已出窗，不再以原文留在当前上下文中 · 以下为当前窗口内对话」，同行右侧提供低干扰切换按钮（有 `event.content` 时为「查看摘要」，当前无摘要正文时为「边界详情」；展开后为「收起详情」/「收起摘要」）。
    - **更早边界**：显示轻量副标「更早一次压缩边界」+「边界详情」切换按钮，不与最新失忆边界争夺注意力。
  - 第三行（可展开详情卡，`FoldRegion` 包裹，`data-compaction-detail="true"`）：
    - 仅列出已验证事实，共 4 项结构化信息：
      1. **触发方式**：`auto` → 自动触发；`manual` → 手动触发（`/compact`）；`unknown` → 未上报触发方式
      2. **发生时间**：本地化时间（缺失则「未记录时间」）
      3. **出窗范围**：
         - `precedingLoadedTurns > 0` 且 `!hasUnloadedEarlier`：「上方 {n} 轮对话已出窗，原文仍完整保留供查阅」
         - `precedingLoadedTurns > 0` 且 `hasUnloadedEarlier`：「上方已加载 {n} 轮对话（另有未加载的更早历史）已出窗，原文仍完整保留供查阅」
         - `precedingLoadedTurns === 0` 且 `hasUnloadedEarlier`：「此边界之前的更早历史尚未加载，已出窗内容仍可向上加载查阅」
         - `precedingLoadedTurns === 0` 且 `!hasUnloadedEarlier`：「此边界之前暂无更早对话记录」
      4. **压缩摘要**：
         - 若未来协议提供非空 `event.content`：在只读摘要框内以纯文本展示；
         - 若为空（当前常态）：诚实展示「当前协议未提供本次压缩生成的摘要正文，仅保留时间线标记与出窗边界」。

#### B. 「失忆边界」消息区诚实区分（`SessionTranscript`）
- 由纯函数 `projectTranscriptCompaction(messages, hasEarlier)` 计算最后一条 `role === "boundary"` 的位置 `latestBoundaryIndex`：
  - **无压缩边界（`latestBoundaryIndex === -1`）**：保持现有渲染结构 100% 不变。
  - **存在压缩边界且其上方有历史消息（`latestBoundaryIndex > 0`）**：
    - 在首条出窗消息上方渲染一行极轻、诚实的只读范围标识（`data-compaction-out-of-window-banner="true"`）：「早于最近一次压缩的历史 · 已出窗（原文完整保留供查阅）」。
    - 每条位于 `index < latestBoundaryIndex` 的非边界消息块附带 `data-compaction-window="out-of-window"`，通过左侧克制的虚线语义边轨（`compaction-out-of-window-item`）标识其已出窗状态。
    - **严禁通过降低文字 `opacity` 削弱可读性**：出窗区正文与气泡保持 100% 原始文字对比度（>= 4.5:1），仅以结构边轨 + 锚标区分窗口内外。
    - 位于 `index > latestBoundaryIndex` 的消息块附带 `data-compaction-window="active"`，保持清爽默认外观。

#### C. 左侧会话索引轨道协同（`SessionIndexSource` + `SessionIndexRail`）
- `projectSessionIndex` 在遍历 `messages` 时识别最后一条 `role === "boundary"` 的索引，为位于其之前的每条 `SessionIndexEntry` 附加 `outOfWindow: true`。
- **静止宽度不变**：`.session-index-line[data-out-of-window="true"]` 严守既有 `width: var(--index-line, 8px)` 规则，仅用柔和琥珀/低饱和色标明出窗区段。
- **悬停/聚焦预览卡**：当 `preview.outOfWindow === true` 时，在预览卡片底部追加一行精简标签（`data-session-index-out-of-window="true"`）：「早于最近压缩 · 已出窗」，让用户在长会话快速定位时一眼知晓该轮是否还在当前窗口中。

---

## 3. 视觉令牌、对比度与动效规范

专用样式文件：`packages/session-ui/src/compaction-visibility.css`（并在 `session-index-rail.css` 补充只改色不改宽的出窗索引线规则）。

| 元素 | 浅色模式 | 暗色模式 | 高对比度 (`prefers-contrast: more`) | 对比度要求 |
| --- | --- | --- | --- | --- |
| 进行中提示条背景 / 文字 | `--status-running-soft` (`#eef4ff`) / `--status-running-text` (`#1d4ed8`) | `color-mix(in srgb, #3b82f6 16%, transparent)` / `#93c5fd` | 浅色 `#eff6ff` + `#1e3a8a` + 1.5px `#1d4ed8` 边；暗色 `#0f1f3d` + `#bfdbfe` + 1.5px `#60a5fa` 边 | >= 4.5:1 (AA)；高对比度 >= 7:1 (AAA) |
| 刚完成过渡提示背景 / 文字 | `--status-completed-soft` (`#dcfce7`) / `--status-completed-text` (`#147538`) | `color-mix(in srgb, #4ade80 15%, transparent)` / `#86efac` | 浅色 `#ecfdf5` + `#065f46` + 1.5px `#147538` 边；暗色 `#0b291d` + `#bbf7d0` + 1.5px `#4ade80` 边 | >= 4.5:1 (AA)；高对比度 >= 7:1 (AAA) |
| 最新压缩边界胶囊 / 详情卡 | `#fffbeb` 底 / `#92400e` 文 / `#f59e0b` 38% 边 | `#2b2110` 底 / `#fcd34d` 文 / `#fbbf24` 35% 边 | 浅色 `#fef3c7` + `#78350f` + 1.5px `#b45309` 边；暗色 `#36260d` + `#fde68a` + 1.5px `#fbbf24` 边 | >= 4.5:1 (AA)；高对比度 >= 7:1 (AAA) |
| 出窗区左侧虚线边轨 & 顶部锚标 | 边轨 `#d97706` 45% / 锚标文字 `--status-waiting-text` (`#92400e`) | 边轨 `#fbbf24` 40% / 锚标文字 `--status-waiting-text` (`#fcd34d`) | 边轨 2px 实线高对比琥珀；锚标文字保持 >= 7:1 | 非文本 >= 3:1，文字 >= 4.5:1 |
| 上下文圆环预警色阶 | `high`: `--status-waiting` (`#cf6f04`)；`critical`: `--status-failed` (`#dc2626`)；`compacting`: `--status-running` (`#2563eb`) | `high`: `#fbbf24`；`critical`: `#f87171`；`compacting`: `#60a5fa` | 使用各自高对比度文本色并增粗描边 | 非文本 >= 3:1 |
| 减弱动效 (`prefers-reduced-motion: reduce`) | 停用圆环旋转弧动画、提示条旋转图标动画与边框/颜色过渡；跳转定位使用 `behavior: "auto"` | 同左 | 同左 | 零持续旋转/闪烁 |

---

## 4. 四语言文案表（`zh-CN` / `zh-Hant` / `en-US` / `ja-JP`）

所有新增文案严格遵守 `docs/development/ui-terminology.md`（不加段尾句号、不用「主机」、简「会话」/繁「對話」/日「会話」/英「session」）与 U118 文案门禁：

| 键名 | 简体中文 (`zh-CN`) | 繁體中文 (`zh-Hant`) | English (`en-US`) | 日本語 (`ja-JP`) |
| --- | --- | --- | --- | --- |
| `liveCompactingQueue` | 正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，提交将加入待发队列 | 正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿，傳送後將加入待發佇列 | Organizing context while keeping full history · You can keep editing your draft and submit to queue | コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられ、送信するとキューに入ります |
| `liveCompactingWait` | 正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，完成后即可发送 | 正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿，完成後即可傳送 | Organizing context while keeping full history · You can keep editing your draft and send once finished | コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられ、完了後に送信できます |
| `liveCompactingReadOnly` | 正在整理上下文，历史记录会完整保留 | 正在整理上下文，歷史記錄會完整保留 | Organizing context while keeping full history | コンテキストを整理中です（履歴はそのまま残ります） |
| `completedAwaitingUsage` | 上下文压缩已完成，正在等待新的上下文用量读数 | 上下文壓縮已完成，正在等待新的上下文用量讀數 | Context compaction finished · waiting for updated context usage | コンテキストの圧縮が完了しました · 新しい使用量の更新を待っています |
| `jumpToLatestBoundary` | 查看边界 | 查看邊界 | View boundary | 境界を見る |
| `latestBoundaryNote` | 此线以上已出窗，不再以原文留在当前上下文中 · 以下为当前窗口内对话 | 此線以上已出窗，不再以原文留在目前上下文中 · 以下為目前視窗內對話 | Above this line is compacted out of the active context window · Below stays in context | この線より上は現在のコンテキストウィンドウ外です · 下のやり取りが現在のコンテキストに残ります |
| `earlierBoundaryNote` | 更早一次上下文压缩边界 | 更早一次上下文壓縮邊界 | Earlier context compaction boundary | 以前のコンテキスト圧縮の境界 |
| `outOfWindowBanner` | 早于最近一次压缩的历史 · 已出窗（原文完整保留供查阅） | 早於最近一次壓縮的歷史 · 已出窗（原文完整保留供查閱） | History before the latest compaction · Out of active context (kept here for reference) | 直近の圧縮より前の履歴 · ウィンドウ外（原文は閲覧用に残っています） |
| `showDetails` | 边界详情 | 邊界詳情 | Boundary details | 境界の詳細 |
| `hideDetails` | 收起详情 | 收合詳情 | Hide details | 詳細を閉じる |
| `showSummary` | 查看摘要 | 查看摘要 | View summary | 要約を見る |
| `hideSummary` | 收起摘要 | 收合摘要 | Hide summary | 要約を閉じる |
| `detailTriggerLabel` | 触发方式 | 觸發方式 | Trigger | 実行方式 |
| `detailTriggerAuto` | 自动触发 | 自動觸發 | Automatic | 自動 |
| `detailTriggerManual` | 手动触发（/compact） | 手動觸發（/compact） | Manual (/compact) | 手動（/compact） |
| `detailTriggerUnknown` | 未上报触发方式 | 未回報觸發方式 | Trigger not reported | 実行方式は未報告 |
| `detailTimeLabel` | 发生时间 | 發生時間 | Time | 発生時刻 |
| `detailTimeUnknown` | 未记录时间 | 未記錄時間 | Time not recorded | 時刻は未記録 |
| `detailScopeLabel` | 出窗范围 | 出窗範圍 | Out of window | ウィンドウ外の範囲 |
| `detailScopeTurns` | 上方 {count} 轮已加载对话已出窗，原文仍保留供查阅 | 上方 {count} 輪已載入對話已出窗，原文仍保留供查閱 | {count} loaded turns above are out of active context; originals remain readable here | 上の読み込み済み {count} ターンがウィンドウ外です（原文はここで閲覧できます） |
| `detailScopeTurnsSingle` | 上方 1 轮已加载对话已出窗，原文仍保留供查阅 | 上方 1 輪已載入對話已出窗，原文仍保留供查閱 | 1 loaded turn above is out of active context; the original remains readable here | 上の読み込み済み 1 ターンがウィンドウ外です（原文はここで閲覧できます） |
| `detailScopeTurnsWithEarlier` | 上方已加载 {count} 轮对话（另有未加载的更早历史）已出窗，原文仍保留供查阅 | 上方已載入 {count} 輪對話（另有未載入的更早歷史）已出窗，原文仍保留供查閱 | {count} loaded turns above (plus earlier unloaded history) are out of active context | 上の読み込み済み {count} ターンと未読み込みの履歴がウィンドウ外です |
| `detailScopeTurnsWithEarlierSingle` | 上方已加载 1 轮对话（另有未加载的更早历史）已出窗，原文仍保留供查阅 | 上方已載入 1 輪對話（另有未載入的更早歷史）已出窗，原文仍保留供查閱 | 1 loaded turn above (plus earlier unloaded history) is out of active context | 上の読み込み済み 1 ターンと未読み込みの履歴がウィンドウ外です |
| `detailScopeOnlyEarlier` | 此边界之前的更早历史尚未加载，已出窗内容仍可向上加载查阅 | 此邊界之前的更早歷史尚未載入，已出窗內容仍可向上載入查閱 | Earlier history before this boundary has not been loaded yet | この境界より前の履歴はまだ読み込まれていません |
| `detailScopeNone` | 此边界之前暂无更早对话记录 | 此邊界之前暫無更早對話記錄 | No earlier turns recorded above this boundary | この境界より前に記録されたやり取りはありません |
| `detailSummaryLabel` | 压缩摘要 | 壓縮摘要 | Summary | 圧縮の要約 |
| `detailSummaryUnavailable` | 当前未提供本次压缩生成的摘要正文，仅保留时间线标记与出窗边界 | 目前未提供本次壓縮產生的摘要正文，僅保留時間軸標記與出窗邊界 | The summary text generated by this compaction is not exposed here; only the boundary marker is recorded | この圧縮で生成された要約本文はここでは公開されておらず、境界の記録のみ保持されています |
| `indexOutOfWindowBadge` | 早于最近压缩 · 已出窗 | 早於最近壓縮 · 已出窗 | Before latest compaction · Out of window | 直近の圧縮より前 · ウィンドウ外 |

---

## 5. 验证矩阵与验收门禁

1. **组件与状态矩阵测试**：
   - 进行中提示条：可排队 (`queue`) / 等待完成 (`wait`) / 只读 (`readonly`) / 离线隐藏 / 切会话隔离 / 不阻塞输入框打字与草稿保留 / 与 `.reader-content` 底部状态唯一性不冲突。
   - 刚完成过渡态：`compacting` → 结束待读数（展示完成过渡条 + 「查看边界」跳转）→ 新读数到达自动消退；以及 `usage.reason === "compaction-completed"` 直接进入过渡态。
   - 时间线边界与「失忆边界」：无压缩（DOM 零额外包裹）/ 单次自动压缩 / 单次手动压缩 / 未知触发（Codex）/ 多次连续压缩（仅最新边界为主失忆边界，上方所有消息块标注 `out-of-window`，下方标注 `active`）/ 分页 `hasEarlier` 诚实范围文案 / 预留非空 `event.content` 摘要展示 vs `null` 诚实占位。
   - 上下文圆环：正常 (<80%) / 高占用 (80%–91%) / 临近上限 (>=92%) / 压缩中动效态 (`data-compacting="true"`) / 未知态 (`--`)。
   - `sessionDisplayState`：Claude Code 与 Codex 压缩中不再误显为「在 AgentKib 中运行」或「仅可查看」。
   - `SessionIndexRail`：压缩边界前的索引线带 `data-out-of-window="true"` 且保持 8px 静止宽度，预览卡展示出窗标签。
2. **四语言完整性与文案门禁**：四语字典全键非空、无段尾句号、无「主机」、通过 U118 `outcome-copy-gate.test.ts`。
3. **对比度与无障碍门禁**：亮/暗/高对比度（AA >= 4.5:1、高对比度 AAA >= 7:1）与 `prefers-reduced-motion: reduce` 静态验算。
4. **CI 全集复刻**：严格按 `.github/workflows/ci.yml` 本地跑齐全部门禁。
