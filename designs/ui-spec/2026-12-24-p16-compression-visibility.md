# P16 上下文压缩状态可见性 UX 呈现规范

- **日期**：2026-12-24（修轮同步）
- **分支**：`agy/p16-compression-visibility`
- **工作目录**：`/Users/kouzen/Documents/data/agy-wb-p16`
- **范围**：桌面端（及 `@agentkib/session-ui` 桌面/Web 共享会话呈现层）纯呈现层升级
- **边界**：只消费数据模型中已存在的压缩与上下文信号，**不造信号、不改压缩触发逻辑、不碰后端与编排**；现有数据模型不足以支撑的项明确列为「主机侧待补信号」

---

## 1. 现状清点与边界诚实性原则

经全量排查 `packages/web-client`、`packages/runtime-protocol`、`packages/session-ui`、`apps/desktop/src` 并只读核对后端运行器（Codex / Claude / Antigravity / DSH），明确四条不可逾越的证据边界：

1. **退出 `compacting` ≠ 压缩成功**：
   - `ManagedCodexState` 在 `turn/completed(interrupted | failed)` 时会清除 `activity` 并给出 `usage.state = "stale", reason = "context-usage-unconfirmed"`，不发射新 `compaction-boundary`；仅 `item/completed(contextCompaction)` 才发射新边界。
   - `AntigravityRunnerUpdates` 对同号 `cancelled` / `failed` / `completed` 均写入 `usage.reason = "compaction-completed"` 且不发射边界事件。
   - Claude Code 清 `activity`（`status` / `result` 帧）与落盘 `compact_boundary` 属于两个独立来源，不可互推。
   - **因此**：前端仅在观测到本次压缩开始（已加载页基线）后、在页尾严格位于基线之后新出现的 `compaction-boundary` 时，才归属为本次「压缩已完成」并允许跳转到该新边界；无此证据时只报「正在等待新的上下文用量读数」，绝不报完成、绝不指向旧边界。
2. **已加载记录顺序 ≠ 模型实际保留范围**：
   - `session-compaction-boundary.ts` 仅输出元数据（时间、触发方式、ID），`content` 恒为 `null`；Claude 原生 `preservedSegment` 未透传到公开事件。
   - **因此**：时间线副标、上方横幅、详情卡与索引预览卡均诚实表述为「已加载的最近压缩标记之前/之后」，绝不断言「已出窗 / 以下在当前上下文窗口内」；详情卡分开计数「已加载消息数（含助手、用户、汇报）」与「用户轮次数」，并分开表达「是否有更早记录页（`hasEarlierPage`）」与「当前视图能否向上加载（`canLoadEarlier`）」。
3. **压缩中提示必须与真实提交动作一致**：
   - 受管 `SessionComposer` 在压缩中决定主动作和快捷键时，同时考虑 `SendWhileRunning` 偏好（`queue` vs `steer`）、`queue-add` 能力与权限、草稿资格与有效性、以及本地命令状态；例如 Codex 偏好 `steer` 时，压缩中主按钮为停止、按 Enter 零调用、反向键 `⌘Enter` / `Ctrl+Enter` 才入队。
   - **因此**：通过 `CompactionComposerSubmitContext` 由 `SessionComposer` 向 `SessionReader` 实时共享当前提交动作状态，精确区分 `queue-primary` / `queue-alternate` / `queue-supported` / `edit-only` / `readonly`；且在不可入队时绝不保证「压缩完成后即可发送」。
4. **跳转边界必须走索引导航的暂停跟随路径**：
   - `SessionReader` 点击「查看边界」时经 `SessionDetail` 暴露的 `jumpPauseRef` 调用现有 `jumpFromIndex()`（调用 `useTranscriptFollow.pause()` 并设置 `indexJump` 防误预拉），确保后续新回复到达时视口停留在目标位置而不被拉回底部。

### 1.1 明确缺失的信号（不造信号，供主机侧后续补齐）

| 缺失项 | 当前事实 | 呈现层诚实处理策略 |
| --- | --- | --- |
| 压缩摘要正文 / 要点预览 | `session-compaction-boundary.ts` 将 `content` 恒置为 `null`，亦无摘要读取 API | 详情面板诚实说明未提供摘要正文、仅保留时间线压缩标记；同时预留非空 `event.content` 的只读展示位 |
| 压缩前/后 Token 对比 | 边界事件不含 `tokens_before` / `tokens_after` | 不捏造释放量；仅在等待新读数窗口内诚实告知等待新用量读数 |
| 压缩结果/失败结构化事件 | 中断/失败/取消无统一结构化结果事件，ACP 三终态共用 `compaction-completed` 原因码 | 无本次归属新边界时仅报「正在等待新的上下文用量读数」，不断言成功或失败 |
| 模型实际保留片段范围 | Claude 原生 `preservedSegment` 未透传到 `ConversationEvent` | 仅按「已加载的最近压缩标记之前/之后」标示顺序，不承诺模型实际保留范围 |
| 跨分页全会话压缩元信息 | 无全会话级压缩计数或更早页压缩提示 | 仅统计当前已加载页，并独立标示是否存在更早记录页及当前视图能否向上加载 |
| 会话目录列表级压缩态 | 列表侧将 `compacting` 折算为 `running` | 仅在已打开会话顶栏/详情/输入区/时间线升级呈现 |

---

## 2. 四大呈现场景

### 2.1 场景一：高占用温和预警（`ContextUsageRing`）
- `compacting === true` → `"compacting"`（蓝色旋转弧，减弱动效时静止）
- `percent < 80` → `"normal"`；`80 <= percent < 92` → `"high"`（琥珀）；`>= 92` → `"critical"`（红）
- 完全保留既有 `aria-description` 与 Tooltip 段落结构契约。

### 2.2 场景二：压缩进行中非阻塞提示（`CompactionLiveBanner`）
- 位于 `SessionReader` 输入区上方，使用 `role="note"`，绝不阻断输入框编辑；与对话流末尾唯一 `role="status"` 不冲突。
- 依 `SessionComposer` 实时共享状态分流：
  - `queue-primary`：当前主提交动作就是 `queue-add`（Enter / 主按钮均入队）
  - `queue-alternate`：当前偏好为插话（压缩中不可插话、主按钮为停止），反向快捷键（`⌘Enter` / `Ctrl+Enter`）可入队
  - `queue-supported`：未挂载受管输入区但宿主能力声明支持排队时，仅提示「当前支持排队」
  - `edit-only`：当前不可入队（能力关闭、偏好待确认、草稿无效/不支持、本地命令或基础输入区），仅提示可继续编辑草稿，**不承诺压缩结束即可发送**
  - `readonly`：只读会话或只读替换视图，仅说明正在整理上下文且历史完整保留
- 顶栏 `sessionDisplayState` 对 `claude-code` 与 `codex` 补齐 `live.activity === "compacting"` 分支，保留既有跟随身份。

### 2.3 场景三：退出压缩后的过渡提示与归属门禁
- 退出 `compacting` 后、在收到新有效用量读数前：
  - **无本次归属新边界**（Codex 中断/失败、Antigravity 取消/失败/无边界完成、Claude 仅清活动尚未收到新边界、刷新进入只见旧 `compaction-completed`、或仅通过顶部翻页加载出更早旧边界）：渲染 `data-slot="compaction-awaiting-usage-hint"`（中性等待底色 + `LoaderCircle`），仅显示「正在等待新的上下文用量读数」，**不显示「压缩已完成」，不渲染任何指向旧边界的按钮**。
  - **有本次归属新边界**（压缩开始时页已加载，且在基线事件之后新出现持久 `compaction-boundary`）：渲染 `data-slot="compaction-completed-hint"`（绿色完成底色 + `CheckCircle2`），显示「上下文压缩已完成，正在等待新的上下文用量读数」与「查看边界」按钮；点击按钮经 `SessionDetail` 的 `jumpFromIndex()` 暂停跟随并屏蔽顶部预拉，再滚向本次新增的边界锚点。
- 一旦新有效用量读数到达、离线或切换会话，过渡条立即自动消失。

### 2.4 场景四：时间线压缩标记、详情披露与索引协同
- `CompactionBoundaryRow` 保持 `[role="separator"][data-compaction-boundary]` 文本格式与内部零 `<button>` 契约；下方同级显示诚实副标与「标记详情 / 查看摘要」折叠卡。
- 详情卡列出四项事实：触发方式、发生时间、标记前记录（分开计「已加载消息数」与「用户轮次数」，并分开标示「是否有更早记录页」与「能否向上加载」）、压缩摘要（无正文时诚实说明仅保留时间线压缩标记）。
- `SessionTranscript` 为位于最新已加载压缩标记之前的消息赋予 `data-compaction-position="before-latest"` 左侧虚线边轨（100% 保持原文字对比度，不降低文字 `opacity`）及顶部横幅 `data-compaction-before-latest-banner="true"`；位于其后的消息赋予 `data-compaction-position="after-latest"`。无压缩标记的会话 DOM 零变化。
- `SessionIndexRail` 为位于最新已加载压缩标记之前的条目设置 `data-before-compaction-marker="true"`（严守 8px 静止宽度不变），并在悬停预览卡附带「已加载的最近压缩标记之前」标签。

---

## 3. 四语言文案表（`zh-CN` / `zh-Hant` / `en-US` / `ja-JP`）

所有文案严格遵守 `docs/development/ui-terminology.md`（无段尾句号、无「主机」术语）与 U118 文案门禁，完整定义见 `packages/session-ui/src/compaction-visibility-copy.ts`。
