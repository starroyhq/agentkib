# 归档遗产 UI 呈现规范（Archive Legacy UI）

- **日期**：2026-12-24（010 第三轮修订版 → 012 终审裁定回填施工版）
- **任务卡**：`003-archive-legacy-ui` → `007-archive-ui-revision` → `010-archive-ui-revision-r3` → `012-archive-ui-implementation`（已按 `2026-12-24-rev-003-archive-legacy-ui.md` 回填 D-1~D-4 终审裁定，随实施代码同车提交）
- **适用范围**：桌面端（`apps/desktop`）及共享会话呈现层（`packages/session-ui`，同步兼容配对 Web）
- **架构边界**：纯呈现层规范，**只读消费 #1190 机制层公开投影与既有 `queue-delete` 动作接口**，不修改队列状态机、事务提交器、回执凭据或存储格式；所有呈现承诺均对应真实公开字段与已验证代码路径；§8 已回填终审裁定（D-1 B、D-2 B、D-3 A、D-4 A）及施工硬约束

---

## 0. 修订说明（007 / 010 返修记录与元教训自查）

> **元教训与本轮纪律**：初稿曾把后端内部状态直接写成用户可见契约；007 返修虽销账两项 P1 主体，但在防双击确认护栏仍保留了无效替代条件，且正文、状态图、词表与验收清单之间在分流判据与 409 刷新契约上仍有口径落差。**010 第三轮修订纪律**：全文在同一反例集合下交叉核对正文、状态图、词表与验收清单，确保零自相矛盾；**凡后端/机制/控制器对同一场景存在多种合理读法的规范歧义，一律不靠猜测写死，统一沉淀为 §8 显式「待裁决点」（含各读法、推荐项与理由）交由编排方结合真实机制行为一次钉死。**

### 0.1 本轮（010）针对 007 复验报告收口的 3 项问题

1. **Standards 原 P1 · 不可逆确认防双击误作废彻底收口（§3.2 护栏 ①、§7.3 第 7 条）**：
   - **删去无效替代条件与固定时长依赖**：彻底删除「或忽略早于展开时间戳的点击事件」（第二击天然晚于展开），且不再以固定 `250ms` 窗口作为防连击充分条件；
   - **布局稳定后确认热区几何避开原触发点**：确认面板底部操作栏默认左对齐（`[ 取消 ] [ 确认作废 ]` 远离最右侧原「作废」列，极窄/滚动回弹场景启用防重叠兜底），硬性要求布局及滚动稳定后 `confirmRect` 与原触发点 `(x0, y0)`（含 ≥ 8px 边距）严格不相交；
   - **明确独立确认动作门禁**：指针路径无时长上限拒 `event.detail >= 2`、要求面板稳定后全新的 `pointerdown → pointerup → click` 序列并拦截未离原点的静止连点；键盘路径明确保留默认取消 → 主动移焦至确认键 → 非重复原生 `Enter`/`Space` 确认正例；
   - **验收清单补齐三例**：滚动后原点二击、超过示例时长的同一连击（如 400ms/600ms）、以及键盘主动确认正例。
2. **Spec 原 P1 余项 P2 · 统一分流判据与暂态禁用口径（§1.1、§3.1、§4.1–4.2、§6.2、§7.3 第 4/6 条）**：
   - 严格统一对齐 `dsh-queue.tsx:429–441,576–590` 的完整判据：非归档 `unknown` 实时可点击须满足 `enabled("delete") && !locked && removable && item.actions?.delete?.available !== false`；归档项实时可作废须满足 `enabled("delete") && item.actions?.delete?.available === true`；
   - **拆开结构/宿主许可与运行暂态**：修正 §6.2 原 `!enabled("delete")` 混入暂态、§6.2 / §7.3 原把 `delete.available === true` 简化为可移除的偏差。同一行在 `busy`、`operation`、`!online`、`!controlReady`、`!queueWrite` 或 `blocksOutcome` 暂态下不可点（保留禁用态按钮，不归责宿主、不切为「禁删待核」或「当前不可作废」），暂态恢复后重算；
   - 更新 Devin 丢回执重启反例在 `#1190 @ 452e976a0` 中的准确行号为 `apps/desktop/test/serial-session-queue.test.ts:5440–5485`（其中 `5480–5485` 为删除队首、`queue-resume` 恢复、仅派发下一条 `Next`）。
3. **Spec 原 P1 余项 P2 · 补齐结果裁决优先级与消除 409 契约冲突（§3.1 层 1、§3.3、§3.4、§5.3、§6.2、§7.3 第 5/8 条、§8 D-1/D-2）**：
   - 按 `queue-read-authority.ts:5–52` 完整纳入 **401 / 403、绑定拒因及特定 HTTP 409 `sessionReleased`** 作为读权失效源；
   - 在 §3.3 状态图补齐 **`Submitting --> Revoked`**（提交在途转失权）并确立 5 级严格裁决优先级：**迟回包隔离 > 读权失效清屏 > 明确完成回执 > 可辨认普通 409 只读刷新 > 仍有读权下的未区分 `undefined`**；
   - 消除 §7.3 原无条件要求 409 自动只读刷新与 §3.4 现行 `use-session-controller.ts:2561–2593` catch 返回 `undefined` 无法辨码之间的冲突，并将控制器是否透传结构化 409 结果写入 §8 待裁决点 D-1 / D-2。

### 0.2 前轮（007）已核销问题摘要

1. 保留非归档 `unknown` 可移除未决项的既有「移除」恢复入口，不称作废，不假设普通 AGY 行存在顶层 `item.reason`（`session-reads.ts:527–564`）。
2. 拆开读权（401/403/绑定拒因/409 `sessionReleased`）、行级作废许可（中性「当前不可作废」，不逆推非原设备）与跨设备提交拒因（HTTP 409，`antigravity-shared-worker-host.test.ts:8667–8717`）；失权即清屏撤除复制；仅凭 `{ accepted: true, completed: true }` 报成功，未知零自动重放。
3. 删去 100 条截断「作废翻页」承诺（`serial-session-queue.ts:466–478`），改为仅渲染当前快照可见项并随新快照重算；不阻塞改为同会话增减归档前后的增量不变性口径；删去前缀猜「旧汇报」，复制仅承诺当前可读预览（`session-capability-projection.ts:63–68`）。
4. 四语 36 键（144 格非空、占位符对齐）与 sRGB 对比度实测复算通过（高对比浅色确认键 `#991b1b` 8.31:1、暗色 `#f87171` 7.12:1；浅色归档正文常态 9.49:1 / 悬停 8.90:1）；统一展开高上限 `max-h-[min(32vh,260px)]` / 窄窗 `180px`、触屏 `44px` 优先与 300ms 无文字原位转圈规则。

---

## 1. 背景、机制契约与现状缺口

### 1.1 机制层裁决与公开投影契约

AgentKib 复活重构（#1190）对 `v0.40.5` 及以前残留的旧稿与缺成员旧汇报确立了「遗产截肢」机制裁决（参见 `agy-legacy-queue-hold.ts:139–205,332–357`、`transition-authority.ts:603–621`、`serial-session-queue.ts:466–520,844–855`）：

1. **停止自动流转**：归档对象不再参与换号、结清、重试、派发或主控换代迁移。
2. **账本保留、公开可读预览**：宿主账本保留原记录；对外 `GET /managed/queue` 经 `session-capability-projection.ts:63–68`（`queueEntryText`）输出当前可读正文预览（会过滤非文本片段及以 `User attached file ` 开头的行），不保证公开预览与底层原件逐字完全一致。
3. **不增加健康流阻塞**：列表优先保留健康待发项再按原序填充归档项（无总量或分页游标）；`queueItemOutstanding`、`queueHeld`、`hasPendingItems`、`showResume` 与工位准入判断均排除归档项。
4. **仅原设备可成功提交作废**：显式作废复用既有 `queue-delete`（同事务写入 `managed_commands.evidence.archivedQueueDiscard`）；仅认证原设备提交成功返回 `200 { accepted: true, completed: true }`，跨设备提交返回 **HTTP 409**（`antigravity-shared-worker-host.test.ts:8667–8717`）。作废后项移出可见列表，不可撤销。

呈现层消费的唯一公开行投影为 `GET /managed/queue` 返回的 `SessionQueueItem`（`session-reads.ts:522–564`）；按钮可执行性与分流判据严格统一对齐 `dsh-queue.tsx:429–441,576–590`：

- **统一完整判据定义**：
  - `enabled("delete")`（`dsh-queue.tsx:429–441`）= `access?.experimentalEnabled && !busy && !operation && online && (locked ? canDeleteLockedQueue(live, capabilities, access) : controlReady) && !!queueWrite && !blocksOutcome?.("queue-delete") && queueActionAvailable("delete")`；
  - **结构/宿主许可**（不含 `busy`/`operation`/`!online`/`!controlReady`/`!queueWrite`/`blocksOutcome` 或 `capabilities` 同步中等运行暂态）决定该行属于「可操作分支」还是「不可移除/不可作废分支」；
  - **完整实时可点击 `canRemove`**（`dsh-queue.tsx:585–590`）= 归档项为 `enabled("delete") && item.actions?.delete?.available === true`，非归档 `unknown` 项为 `enabled("delete") && !locked && removable && item.actions?.delete?.available !== false`（其中 `removable` 按 `dsh-queue.tsx:576–580` 计算）。暂态导致 `enabled("delete") === false` 时仅禁用按钮，不归责宿主，状态恢复后重算。

| 对象分类 | 统一公开字段与结构/实时判据（`session-reads.ts:522–564`、`dsh-queue.tsx:429–441,576–590`） | 宿主动作许可 (`actions`) 与前端交互态 | 备注（避免内部态泄漏与暂态误判） |
| --- | --- | --- | --- |
| **正常活跃项（Active）** | `archived !== true`，`status ∈ {"pending", "claimed", "dispatched"}`（或按面板 `pendingWithoutStatus` 为 `undefined`） | 按宿主声明与 `enabled(...)` 开放 `update` / `delete` / `reorder` / `steer` | 占用队列序号，参与派发与队列暂停/恢复 |
| **禁删待核项（Unverified · Locked）** | `archived !== true`，`status === "unknown"`，且**结构许可不允许移除**：`locked \|\| !removable \|\| item.actions?.delete?.available === false`（或 `capabilities` 已同步但无 `queue-delete` 能力/授权） | `update: false`，无移除入口 | 覆盖 AGY 缺独立成员投影的现代汇报、写锁未决项等；普通 AGY 行在 `session-reads.ts` 中**无顶层 `reason`** |
| **可移除未决项（Unverified · Removable）** | `archived !== true`，`status === "unknown"`，且**结构许可允许移除**：`!locked && removable && item.actions?.delete?.available !== false`（且能力未明拒）；实时可点须完整满足 `canRemove === true` | `update: false`；`canRemove === true` 时可点「移除」，`busy`/离线/`!queueWrite` 等暂态致 `!enabled("delete")` 时保留禁用「移除」按钮，恢复后重算（Devin 反例 `serial-session-queue.test.ts:5440–5485`，`5480–5485` 实证删除、恢复、仅派下一条） | **必须保留既有「移除」入口**以解除队列阻塞并允许 `queue-resume`，严禁一刀切禁删，不因暂态归责宿主，也不称作「作废」 |
| **已归档旧稿（Archived）** | **`archived === true`**（同带兼容字段 `status: "unknown"`）；实时可作废须完整满足 `enabled("delete") && item.actions?.delete?.available === true` | `update / reorder / steer` 隐藏；结构不可作废时呈中性「当前不可作废」；结构允许但遇运行暂态时保留实心禁用「作废」按钮；完整就绪时可发起作废 | **唯一归档判据为 `archived === true`**；不占序号、不增加健康队列阻塞；原因不明时**前端不猜测具体原因** |
| **已作废（Discarded）** | `queue-delete` 本笔明确完成回执（`accepted: true && completed: true`）并刷新后不再出现在 `data` 中 | 无（终态，界面不可逆） | 仅凭本笔完成回执与新快照确认离场 |

### 1.2 从 `apps/desktop` 汲取的既有视觉惯例（区分复用与本稿新增）

- **复用既有惯例**：
  - **内联队列快照（`dsh-queue.tsx` / `inline-send-queue.css`）**：紧贴输入胶囊上方（`mx-4 -mb-6 rounded-t-2xl border-b-0`），容器查询断点 `@min-[460px]`；健康项圆形编号 `.inline-queue-number`；暂停态琥珀左竖条（`data-tone="paused"`，3px `#d97706` / `#f59e0b`）；重试态蓝左竖条（`data-tone="retry"`）。
  - **会话列表与状态优先级（`SessionDirectoryEntry.tsx` / `ui-terminology.md`）**：列表行一次只展示最高优先级的单一状态，空闲与归档不占列表圆点。
  - **工位行内移除确认布局（`project-agent-worker-row.tsx:356–385`）**：行内原位展开确认区（`data-worker-remove-confirm`），不弹全屏遮罩；注：原组件使用浅色/半透明危险底（`bg-destructive/10 dark:bg-destructive/15`）。
  - **取消优先焦点（`session-row-menu.tsx:798,878–880`）**：不可逆删除确认默认焦点落于「取消」按钮。
  - **折叠与反馈原语**：`FoldRegion`（`180ms cubic-bezier(0.22, 1, 0.36, 1)`）；`useClipboardFeedback`（1600ms 勾号 / 4000ms 复制失败提示，见 `message-actions.tsx`）；`platform.notifications.success` / `error`（桌面 `sonner` toast）；300ms 静默与原位无文字转圈规则（`docs/development/architecture.md:83–85`）。
  - **权限撤销门禁（`queue-read-authority.ts:5–52`、`queue-write-grant.ts:37–76,90–124`）**：401/403、绑定拒因与特定 409 `sessionReleased` 立即撤回读证；所有队列写动作绑定观测写许可并校验 `isCurrent()`。
  - **四语文案纪律（`ui-terminology.md`）**：新增短文案不加段尾句号；普通界面不用「主机」；简体「会话 / 汇报 / 归档」，繁体「對話 / 回報 / 封存」，日文「会話 / 報告 / アーカイブ済み」，英文 `Session / Report / Archived`。
- **本稿新增设计**：
  - `dsh-queue.tsx:562–591,686–735` 当前 #1190 占位代码为归档项与活跃项混排、直接点击作废；**本规范新增**「活跃/归档虚线上下分区」「归档默认折叠收纳条」「行内二次确认面板（升级为 U273 100% 实心危险底与实心红确认按钮）」「待核两子态的琥珀警戒区」。

---

## 2. 归档对象在会话 / 队列 / 时间线 / 工位卡片上的呈现

设计总原则：**「只认宿主公开字段、一眼区分历史留存与活跃队列、增减归档不改变健康态也不掩盖已有故障」**。

### 2.1 队列面板（`SessionSendQueue`）——核心呈现域

归档对象的常驻主容器是会话底部的内联队列区域（`SessionSendQueue`）。严格依据宿主 `item.archived === true` 做**上下分区**：

#### A. 混合态（活跃队列区 + 虚线分界 + 归档收纳区）

- **上方 · 活跃队列区（`data-queue-section="active"`）**：包含全部 `item.archived !== true` 的项（正常待发项有序号 `1, 2, 3…`，非归档 `status === "unknown"` 未决/待核项无序号、呈琥珀警戒态）。若显示左侧暂停/恢复控制轨（`inline-queue-control`），**控制轨仅包覆上方活跃队列区**，在虚线分界处截止。
- **中间 · 虚线历史分隔（`border-t border-dashed`）**：复用 `CompactionBoundaryRow` 的历史分界隐喻。
- **下方 · 归档旧稿收纳区（`data-queue-section="archived"`）**：承载全部 `item.archived === true` 的项，使用 100% 实心沉静底色（`--archive-bg`），**默认折叠为紧凑收纳条**（桌面精细指针 `min-h-[34px]`，触屏/移动 Web 优先使用 `min-h-[44px]`）。

```text
┌───────────┬──────────────────────────────────────────────────────────┐
│           │  (1) 帮我核对一下 release notes 的版本号      [↪] [🗑] [↑] [✎] │  ← 健康活跃项（bg-card，有序号）
│   暂停     ├──────────────────────────────────────────────────────────┤
│   队列     │ ▌[⚠] [结果未确认] 上次待发内容预览…           [📋]        │  ← 禁删待核项（琥珀实底+3px琥珀实线）
│           ├──────────────────────────────────────────────────────────┤
│           │ ▌[⚠] [结果未确认] 另一条可移除未决内容…         [📋] [🗑]   │  ← 可移除未决项（保留「移除」，不称作废）
├───────────┴ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┤  ← 虚线分界（控制轨在此终止）
│ [📦] 已归档旧稿  3 · 不会自动发送                            查看 ▸  │  ← 归档收纳条（默认折叠）
└──────────────────────────────────────────────────────────────────────┘
```

#### B. 展开后的单条归档行解剖（`data-queue-item-state="archived"`）

```text
┌──────────────────────────────────────────────────────────────────────┐
│ [📦] 已归档旧稿  3                                           收起 ▾  │  ← 收纳区标题栏（固定不滚走）
│ 旧版本留存的未发送消息，不会自动发送，也不影响当前会话                      │  ← 1行沉静说明（仅展开可见）
├ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┤
│ ┆ [📦] [已归档]                                         [📋]  作废   │  ← 结构许可 ∧ enabled("delete")（完整可作废）
│ ┆ 旧稿首行可读正文预览（由队列接口返回的当前可读内容）                   │  ← 默认 2 行截断（可展开全文）
│ ┆ 第二行正文预览继续展示关键信息，超出两行时出现「展开全文」             │
├ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┤
│ ┆ [📦] [已归档]                                   [📋] 当前不可作废   │  ← 结构/行级不可作废（非运行暂态禁用）
│ ┆ 请顺手把 changelog 里 0.40.5 的条目再校对一遍                        │
└──────────────────────────────────────────────────────────────────────┘
```

单条归档项的视觉要素规范：

1. **左轨与实心底色**：2px 沉静石板灰虚线左轨（`--archive-rail`）+ 100% 实心 `--archive-bg` 底色（绝不用 `opacity` 淡化，遵循 U273）。
2. **前导图标与无序号**：使用 lucide `Archive`（14px，`--archive-muted`），**永不分配序号**。
3. **单一权威标记胶囊**：仅认宿主 `item.archived === true`，渲染中性灰实心胶囊 **`已归档`**（繁 `已封存` / 英 `Archived` / 日 `アーカイブ済み`）。**严禁**将底层兼容的 `status: "unknown"` 渲染为「结果未确认」，也**严禁凭正文前缀（如 `[AgentKib report]`）猜测或附加「旧汇报」类型标签**。
4. **当前可读正文与复制**：
   - 展示的是队列投影返回的可读文本 `item.text`（如 `session-capability-projection.ts:63–68` 已做过滤，不承诺与底层账本逐字节一致）。
   - 默认 `line-clamp-2` 截断，文本色 `--archive-fg`（浅色 `#334155` 在 `#f4f5f7` 实测 `9.49:1`、悬停 `#ebeef2` 实测 `8.90:1`；暗色 `#cbd5e1` 在 `#1b1e25` 实测 `11.23:1`）。
   - 超出 2 行或含多行时，支持点击正文区或「展开全文」原位展开（`max-h-48 overflow-y-auto whitespace-pre-wrap break-words select-text`）。
   - **在具备读权且 `item.text` 非空前提下**，行尾提供「复制内容」按钮（`Copy` 14px，复用 `useClipboardFeedback`：成功 1600ms 原位显示 `Check` / `已复制`，失败 4000ms 以 `role="alert"` 提示「复制失败，请选中文字后手动复制」）。**一旦读权失效（401/403/绑定拒因/特定 409 `sessionReleased`），整块正文与复制入口立即撤销清屏**（见 §3.1）。
5. **不渲染无效队列操作图标**：归档行彻底隐藏编辑（`Pencil`）、上移（`ArrowUp`）、引导（`CornerDownRight`）按钮。
6. **操作弹窗队列视图（`session-tools.tsx`）同步**：上方仅列 `archived !== true` 项（无活跃项时正常显示「队列为空」），下方用 `OperationDisclosure` 默认折叠「已归档旧稿（{n}）」，复用相同的归档行、统一分流判据与原位确认规范。

### 2.2 会话列表与会话页顶栏（克制原则 + 增量不变性）

| 位置 | 呈现规则（增量不变性口径） | 依据与边界 |
| --- | --- | --- |
| **左侧会话列表行（`SessionDirectoryEntry`）** | 仅增减归档旧稿**不新增**侧栏圆点、徽标或变色；会话原本具有的未读、运行中、等待你等状态原样保留 | 遵循 `ui-terminology.md` 状态表，避免升级后多个历史会话在侧栏同时亮噪点 |
| **分组组头计数 / 全局待处理中心（`PendingCenter` / `workbench-badge`）** | 归档旧稿**不计入**「运行中」「在等你」「未读」或待办数字；已有其他待处理项的计数保持不变 | 归档项无待办紧迫性 |
| **会话悬停详情卡（`SessionDirectoryHoverCard`）** | 当前目录摘要不携带归档计数，保持现状，不虚构未返回的字段 | 目录接口未暴露该字段，零猜测 |
| **会话页顶栏（`SessionHeaderStatus`）与输入区四态** | **增量不变性**：在同一会话的连接、暂停、权限、写入锁等条件完全相同时，增减归档旧稿**不得**额外引起「排队已暂停」、顶栏琥珀点或 `queueHeld` 触发；反之，若该会话本身已处于暂停（`queue.paused` / `schedule.paused`，见 `dsh-queue.tsx:326–334`）、断连、写入锁或受阻状态，**原有故障提示必须完整保留，绝不因存在或清空归档而被掩盖** | 防止把“不阻塞”误写成“强制显示可发送”，避免掩盖真实故障 |
| **与「已归档会话」的术语防混淆** | 整条会话的归档称「已归档会话」（`session.archived`）；队列归档收纳标题与说明称「已归档旧稿」（繁「已封存舊稿」），单条胶囊简写「已归档」（繁「已封存」） | 避免误解为归档或删除整条会话 |

### 2.3 时间线与右侧索引轨（`SessionTranscript` / `SessionIndexRail`）

1. **绝不伪装成已发送正文**：归档旧稿未写入原生会话，**禁止**以用户消息气泡、灰色草稿气泡或 `WorkerReportCard` 形式插入时间线正文。
2. **不进入右侧 `SessionIndexRail`**：索引轨只映射真实对话轮次。
3. **锚定在时间线底部边界**：收纳区位于阅读区最底部与输入胶囊之间，回翻历史对话不受干扰。
4. **不套用活汇报卡壳体**：无论归档正文内容为何，展开后一律以普通可读纯文本块展示，绝不渲染 `WorkerReportCard` 彩边或「去处理」按钮。
5. **与时间线内既有「结果未确认」消息分离**：时间线中已发消息的 `MessageReceiptPhase = "unconfirmed"` 与 `WorkerReportCard` 的未确认卡留在正文原位，与底部队列归档互不混同。

### 2.4 工位卡片（`ProjectAgentWorkerRow` / `SidebarWorkerRow` / `ProjectAgentNarrowedPanel`）

1. **增量不变性（不引入新阻塞，不掩盖已有故障）**：在同一工位其余准入事实（`projectWorkerAdmission`，见 `project-agent-worker-admission.ts:101–108,132`）不变的前提下，增减仅本地归档的旧稿**不得**让工位从健康态转为 `unavailable`，也**不得**触发恢复核验入口；若该工位本身因其他独立原因（如真实未决尝试、离线、失联、`recoveryRecheck === true`）处于异常态，既有异常与重核入口照常呈现，不被归档状态覆写。
2. **主控换代零污染**：旧代主控会话中的归档旧稿留在原会话中，不出现在新代主控的工位列表、汇报统计或待办面板。
3. **不绑定假因果**：队列中出现非归档 `unknown` 待核项，与工位卡片是否出现 `ProjectAgentWorkerRecovery` 重核按钮是**两条独立投影**（后者独立取决于 `worker.recoveryRecheck === true` 及本地重核路由），呈现层不假设二者必然同时出现。

---

## 3. 显式作废的交互设计

### 3.1 入口位置、读权门禁与行级许可矩阵（严格解耦三层权限）

必须把**读权**、**行级作废许可**、**写快照状态**拆开处理，严禁混为一谈：

- **唯一主入口**：归档收纳区**展开态**下，单条归档项的行尾操作区（收起态只允许展开查看，禁止盲删）。
- **不设一键全清按钮**：机制层 `queue-delete` 按单条 `queuedSubmissionId` 与原件摘要事务核验，无批量接口，逐条显式作废保证每条旧稿在离场前均可检视与复制。

| 层级与场景 | 真实判断依据（代码路径：`queue-read-authority.ts:5–52`、`dsh-queue.tsx:429–441,576–590`） | 呈现与交互规则 |
| --- | --- | --- |
| **层 1 · 读权失效（最高优先级：撤权 / 认证或绑定失效 / 会话已释放）** | `queue-read-authority.ts:5–52`：HTTP **401 / 403**、绑定拒因（`accessChanged`、`accessEnded`、`workspaceNotAuthorized`、`permissionDenied`、`sessionWorkspaceMismatch`、`sessionUnavailable`、`session-archived` 及 `panel.readBindingRefusals`）、以及**特定 HTTP 409 `sessionReleased`**（`isReleasedQueueRead`，`6–13` 行）触发 `revokeQueueReadAfterAuthorityFailure` 与 `blocked("unverified")` | **立即清屏撤权（无论发生在浏览、确认还是提交在途）**：收起并清空归档正文、撤销展开态与任何打开中的确认面板、**立即移除复制与作废入口**，交由既有读权阻断提示呈现。严禁在失权后继续保留正文、承诺「仍可复制」或落入普通冲突/未确认提示 |
| **层 2 · 有读权，但结构/宿主许可不允许作废（非暂态）** | 有读权，且**结构许可不满足**：`item.actions?.delete?.available !== true`，或 `capabilities?.sessionId === selected` 已同步但 `!access?.experimentalEnabled \|\| !queueActionAvailable("delete") \|\| (locked && !canDeleteLockedQueue(live, capabilities, access))`（后端原因涵盖非原设备、`ANTIGRAVITY_ACP_DISABLED`（`web-read.ts:735–739`）、`stale` 等，**公开投影不保证区分**；**严格排除**下述层 3 运行暂态） | **隐藏可点作废按钮，绝不猜测「仅原设备可作废」**；行尾显示中性只读短签 **`当前不可作废`**（悬停/辅助说明：`当前状态或设备暂不支持作废此旧稿`）；正文非空时「复制内容」保持可用 |
| **层 3 · 有读权且结构允许作废，但运行暂态未就绪（离线 / 失写快照 / 忙 / 能力同步中）** | 有读权 ∧ `item.actions?.delete?.available === true` ∧ 未命中层 2 结构拒因，但因运行暂态导致 `enabled("delete") === false`——覆盖：`!online`、`!queueWrite`（含 `!writeGrant?.isCurrent()` / `lastKnown` 陈旧快照）、`busy`、`operation`、`!controlReady`、`blocksOutcome?.("queue-delete")` 或 `capabilities?.sessionId !== selected` 同步中 | **保留实心禁用态「作废」按钮（`disabled`，`opacity: 1`），严禁切换为 `当前不可作废` 或归责宿主**；其中 `!online \|\| !queueWrite` 外层提示 `连接同步后可作废`，正在作废的本行超过 300ms 原位转圈（见 §3.2 护栏 ⑥），其余行禁用防并发冲突；暂态解除后自动重算 `canRemove`；「复制内容」保持可用（前提仍是读权未失效） |
| **层 3 · 全部就绪（可发起作废）** | 有读权 ∧ 完整 `canRemove === true`（即 `enabled("delete") && item.actions?.delete?.available === true`） | 行尾显示轻量文字按钮 **`作废`**（常态 `--archive-muted`，悬停 `text-destructive-text hover:bg-destructive/10`），点击进入原位二次确认 |

### 3.2 不可逆操作的确认护栏（原位确认面板 · 六道边界加固）

沿用 `project-agent-worker-row.tsx:356–385` 的原位展开布局模式，并升级为 U273 **100% 实心危险确认面板与实心红确认按钮**，完整落实 6 道提交边界护栏：

```text
┌──────────────────────────────────────────────────────────────────────┐
│ ▌ 确认作废这条归档旧稿？                                               │
│ ▌ 旧稿首行可读内容摘要…                         [展开全文]  [📋 复制] │
│ ▌ 作废后将从待发列表永久移除且无法恢复，不会发送该消息，也不影响其他消息    │
│ ▌ [ 取消 ]   [ 确认作废 ]                                             │
└──────────────────────────────────────────────────────────────────────┘
  ↑ 100% 实心浅红/暗红底 + 实心红边   ↑ 默认焦点  ↑ 左对齐远离最右侧原「作废」列
```

**六道加固护栏**：

1. **护栏 ① · 布局稳定后热区几何避让原触发点 + 明确独立确认动作**：
   - **硬几何不变式（水平+垂直双错位，布局及滚动稳定后必须成立）**：
     - 原「作废」触发按钮固定于归档行**最右侧**；确认面板展开后上方固定保留标题、可读摘要/展开全文、复制按钮与不可逆后果说明区（制造纵向错位），底部操作栏默认**左对齐**（`[ 取消 ]` 居左、`[ 确认作废 ]` 紧随其后居左，右侧原「作废」列留白），彻底消除与原触发点的同列风险。
     - 指针点击「作废」展开确认时，记录原触发视口坐标 `(x0, y0)`（仅针对真实指针事件；键盘触发记为 `null`）。在确认面板完成渲染以及任何自动可见性调整（若有，仅用 `block: "nearest"`）**布局与滚动完全稳定之后**，`[ 确认作废 ]` 按钮的点击热区 `confirmRect` **必须与 `(x0, y0)`（含至少 `8px` 四周安全边距）严格不相交**。若在极窄视口或列表底部滚动回弹场景下常规左对齐仍会触及原触发点，必须通过把「取消」置于原触发侧、把「确认作废」错位至另一侧或非重叠行来维持该不变式，**严禁将「确认作废」渲染或滚动到原触发点正下方**。
   - **明确独立确认动作门禁（彻底废弃「忽略早于展开时间戳」替代条件，不以固定毫秒窗作充分判据）**：
     - **指针（鼠标/触控）确认**：① **无时长上限拒绝连击**：凡 `event.detail >= 2` 的连击点击（无论连击间隔为 150ms、400ms、600ms 或更高系统双击阈值）一律忽略，绝不提交；② **稳定后独立指针序列**：确认按钮仅在确认面板挂载且布局/滚动稳定之后（如经渲染提交后的稳定帧）才解除挂载态，并要求一次全新的完整 `pointerdown` → `pointerup` → `click` 序列（`pointerdown` 必须发生在稳定态之后，拒绝触发展开时的残余事件穿透）；③ **静止原点连点拦截**：若由指针在 `(x0, y0)` 打开，且此后既未发生指针离开 `(x0, y0)` 容差区（`8px`）也未发生用户主动滚动，则落于 `(x0, y0)` 容差内的重复指针点击一律拒绝提交——确保即使超过任意示例时长、在短行或滚动后发生同原点连点，也零误作废。
     - **键盘主动确认正例**：键盘确认不受指针原点与位移门禁约束；面板打开后默认焦点落于「取消」（护栏 ④），当用户**主动将焦点移至「确认作废」按钮**并触发非长按重复（`!event.repeat`）的原生 `Enter` / `Space` 确认（`event.detail === 0`）时，必须立即正常提交。
2. **护栏 ② · 确认前可核对同首行全文 + 复制失败反馈**：
   - 确认面板内展示该条可读正文摘要；若正文超长或存在多条同首行旧稿，面板内同样提供 **`展开全文 / 收起全文`** 切换（`max-h-48 overflow-y-auto select-text`），确保用户在确认前能辨别差异。
   - 面板内保留「复制内容」按钮（复用 `useClipboardFeedback`）：成功原位显示 `已复制`（1600ms）；**复制失败时原位/行内以 `role="alert"`（4000ms）明确提示 `复制失败，请选中文字后手动复制`**，不静默吞错。
3. **护栏 ③ · 明确后果承诺**：
   - 固定展示清晰去机制后果说明：**「作废后将从待发列表永久移除且无法恢复，不会发送该消息，也不影响其他待发消息」**，界面绝不提供假「撤销」按钮。
4. **护栏 ④ · 键盘、默认取消、`Esc` 截断与焦点回退链**：
   - 确认面板打开时，默认焦点自动落于 **「取消」按钮**（对齐 `session-row-menu.tsx:798,878–880`）。
   - `Esc` 键：**仅在尚未提交（`submitting === false`）时有效**；按下后立即收起确认面板、**调用 `event.stopPropagation()` 截断冒泡**（避免同时关闭外层会话操作弹窗或侧栏抽屉），并将焦点归还该行原「作废」触发器。
   - **原生键盘确认边界**：不在确认面板容器监听全局 `Enter` 快捷键提交；**仅当用户主动将焦点移到「确认作废」按钮本身时**，允许浏览器原生 `Enter` / `Space` 触发提交。
   - **行/触发器消失后的焦点回退链**：作废成功或刷新导致该行移除时，仅当当前焦点仍在归档区或该行内，按顺序回退：**`下一条可见归档行` → `上一条可见归档行` → `归档收纳区标题按钮` → `活跃队列首项` → `会话输入框`**；**若用户期间已切换到其他会话，绝不跨会话抢占焦点**。
5. **护栏 ⑤ · 绑定原会话/行/原写许可 + 提交前同步复核 `isCurrent()`**：
   - 确认态在内存中显式绑定四元组 **`{ sessionId, itemId, readVersion, writeGrant }`**（对应 `queue-write-grant.ts:37–76,90–124`）。
   - 订阅 `writeGrant.subscribe(...)`：只要发生**任意队列刷新、收纳区折叠、会话切换、断连、读权失效（401/403/绑定拒因/409 `sessionReleased`）或 `writeGrant.isCurrent()` 变为 `false`**，确认态立即自动撤销，清回非确认态。
   - **点击「确认作废」的同步入口最后复核**：发起网络调用前必须同步执行 `writeGrant.isCurrent()` 与 `queueWriteAllowed("queue-delete", bound, selected, client)`（**绝不能仅判 `writeGrant !== undefined`**）；任一校验失败则**发出零请求**、退出确认态并按最新快照状态提示。
6. **护栏 ⑥ · 同步提交锁、提交后 `Esc` 不撤单、300ms 原位转圈与迟回包隔离**：
   - 点击「确认作废」的**同一同步事件帧内**立即写入 `useRef` 同步锁 `{ token, sessionId, itemId }`（不依赖异步 `setState`），彻底杜绝微任务缝隙里的并发重入。
   - **300ms 反馈遵循 `docs/development/architecture.md:83–85`**：0–300ms 内按钮置灰禁用、保持原尺寸与原标签静默不闪烁；超过 300ms 在「确认作废」按钮原位显示无文字旋转 `LoaderCircle`（`aria-busy="true"`，保持尺寸和原标签不变形）；仅在超过 3 秒的长等待时附加无障碍进度提示。
   - **提交后 `Esc` 不撤单**：请求已在途（`submitting === true`）时，`Esc` 不收起确认态、不假装取消已发出请求（仍可截断冒泡避免误关外层弹窗）。
   - **迟回包隔离**：异步返回时必须核对 `mounted && activeSessionId === token.sessionId && activeSubmitToken === token.id`；若期间已切换会话、失权清屏或进入下一行交互，迟回包**严禁改动当前新会话/新行的状态、严禁误弹 Toast 或误关新行确认面板**。

### 3.3 作废交互状态流转

```mermaid
stateDiagram-v2
    [*] --> Collapsed : 读权有效且含归档旧稿（默认折叠）
    Collapsed --> Expanded : 点击「查看」展开收纳区
    Expanded --> Collapsed : 点击「收起」或切换会话

    Collapsed --> Revoked : 401/403、绑定拒因或 409 sessionReleased
    Expanded --> Revoked : 401/403、绑定拒因或 409 sessionReleased
    Confirming --> Revoked : 401/403、绑定拒因或 409 sessionReleased
    Submitting --> Revoked : 提交在途或回包触发 401/403、绑定拒因或 409 sessionReleased（最高优先）
    Revoked --> [*] : 立即收起正文、撤确认、移除复制与作废入口

    Expanded --> Confirming : 完整 canRemove === true，点击「作废」（绑定四元组）
    Confirming --> Expanded : 点击「取消」/ Esc(截断冒泡) / 切他行 / 折叠 / 刷新 / writeGrant失效
    Confirming --> Submitting : 同步校验 isCurrent() 通过后加 ref 锁提交（>300ms 原位转圈）

    Submitting --> Discarded : 仍有读权 ∧ 本笔明确完成回执 (accepted && completed)
    Discarded --> Expanded : 仍有剩余归档（计数随新快照更新 + 成功 Toast）
    Discarded --> [*] : 新快照归档数为 0（卸载收纳区 + 成功 Toast）

    Submitting --> Conflict409 : 仍有读权 ∧ 非 sessionReleased ∧ 接口可辨认普通 409（见 D-1；零自动重放）
    Conflict409 --> Expanded : 只读刷新成功 → 按新快照重判并提示核对
    Conflict409 --> RefreshFailed : 只读刷新失败 → 绝不宣称已核对，提示手动刷新

    Submitting --> Unconfirmed : 仍有读权 ∧ 异常/超时/现行接口未区分 undefined（零自动重放）
    Unconfirmed --> Expanded : 行内警示未确认 + 手动「刷新列表」入口
```

> 注：若 `Submitting` 期间已切换会话、组件卸载或提交 token 失效，迟回包按优先级 1 静默丢弃，不触发上述任何视觉迁移或 Toast。

### 3.4 作废后的结果判定优先级与反馈规范（严格对齐 `queue-read-authority.ts:5–52`、`use-session-controller.ts:2550–2593`）

提交回包或提交在途状态变更时，**必须按以下 5 级严格优先级依次裁决**（命中高优先级立即终结，低优先级绝不覆写高优先级）：

1. **优先级 1 · 迟回包与会话隔离**：`!mounted || activeSessionId !== token.sessionId || activeSubmitToken !== token.id` → 静默丢弃，零 UI 变动、零 Toast。
2. **优先级 2 · 读权失效优先（含提交在途转失权）**：401 / 403、绑定拒因或**特定 409 `sessionReleased`**（`queue-read-authority.ts:5–52`）。`use-session-controller.ts:2562` 在 `stillCurrent()` 时会先同步调用 `revokeQueueReadAfterAuthorityFailure`，再返回 `undefined`；呈现层**无条件直转 `Revoked` 清屏**，绝不再走普通 409 刷新，也绝不展示未确认行内提示。
3. **优先级 3 · 本笔明确完成回执**：仍有读权 ∧ 返回 `{ accepted: true, completed: true }` → 确认作废成功。
4. **优先级 4 · 可辨认的普通 409 冲突（条件分支，须接口透传，见 §8 待裁决点 D-1 / D-2）**：仍有读权 ∧ 已排除失权类 409 `sessionReleased` ∧ 接口层明确辨认非失权 409（如跨设备作废、修订过期、启动代变更）→ 零自动重放、执行只读刷新并区分刷新成功/失败。
5. **优先级 5 · 未区分的 `undefined` / 网络异常 / 超时（仅在仍有读权时生效）**：仍有读权 ∧ 控制器返回未区分 `undefined` 或发生异常/超时 → 零自动重放、不报成功、不猜状态码，行内提示未确认并提供手动「刷新列表」。

| 优先级与结果分支 | 真实判定依据 | UI 反馈与后续行为（全分支零自动重放） |
| --- | --- | --- |
| **P2 · 读权失效（401 / 403 / 绑定拒因 / 特定 409 `sessionReleased`）** | `queue-read-authority.ts:5–52` 触发 `revokeQueueReadAfterAuthorityFailure`（包括 `Submitting` 在途期间与回包当下触发） | **最高优先清屏撤权**：收起正文、关闭确认态、移除复制与作废入口，交由既有读权失效提示接管（不保留残留原文、不承诺可复制、不弹未确认或冲突行内条） |
| **P3 · 明确作废成功** | 仍有读权 ∧ 本笔 `runSessionAction("queue-delete", bound)` 明确返回 `{ accepted: true, completed: true }` ∧ 通过迟回包 token 与当前会话校验 | 1. 触发队列刷新，新快照移除该行并重算计数；若新快照归档数为 0 则卸载归档收纳区。<br>2. 调用 `platform.notifications.success` 弹出轻量 Toast（3s 自动消退）：`已作废 1 条归档旧稿`（**无撤销按钮**）。<br>3. 按 §3.2 护栏 ④ 焦点回退链安全移焦 |
| **P4 · 可辨认的普通 HTTP 409 冲突** *(仅当待裁决点 D-1 采纳结构化透传方案时激活)* | 仍有读权 ∧ 已排除 409 `sessionReleased` ∧ 接口透传可辨认普通 409 / `not-dispatched`（含跨设备作废 `antigravity-shared-worker-host.test.ts:8667–8717`、修订过期、启动代变更）；`useRetryableSessionAction` 按 `!isArchivedQueueDiscard` 禁止自动重放 | 1. 解除提交锁、收起确认态，发起**只读**队列刷新（绝不重发 `queue-delete`）。<br>2. **仅当刷新明确成功后**：按新快照重新渲染该行——若已移出则静默结束；若结构许可变为不可作废自动转为「当前不可作废」；若仍在列表且仍可作废，在行内展示 `role="alert"`：`队列状态已变化，请核对最新列表后再操作`。<br>3. **若刷新本身失败**：绝不宣称「已刷新/已核对」，改为行内提示 `未能重新读取列表，请手动刷新后再核对` 并提供 `刷新列表` 按钮 |
| **P5 · 未区分的 `undefined` / 异常 / 超时** | **前提：仍有读权（未被 P2 清屏）**；网络异常、超时，或现行 `use-session-controller.ts:2561–2593` catch 后统一返回 `undefined`（未辨码的普通拒绝亦落入本分支） | 1. **严禁报成功，严禁猜测为特定状态码，严禁自动重放**。<br>2. 行内展示 `role="alert"`：`未能确认作废结果，请手动刷新查看最新状态`，行尾提供手动 `刷新列表` 按钮。<br>3. 点击手动刷新失败时提示 `未能重新读取列表，请手动刷新后再核对`，不虚报已核对 |

> **实施接口契约边界（详见 §8 待裁决点 D-1、D-2）**：现行 `use-session-controller.ts:2561–2593` 在 catch 分支对仍属本次访问的失权错误先调用 `revokeQueueReadAfterAuthorityFailure`，随后统一返回 `undefined`。若施工不扩展控制器返回契约（D-1 读法 A），则呈现层不激活 P4 自动分支，所有非失权异常均保守落入 P5 并由用户手动刷新核对；若施工扩展透传普通 409 与刷新结果（D-1 读法 B），则激活 P4 精准分支。两种读法均严格遵守「失权优先 + 零自动重放 + 刷新失败不宣称已核对」。

---

## 4. 「待核」状态（非归档 `unknown`）与「已归档」的区分呈现

### 4.1 语义边界：活跃风险区（结构二分 + 暂态保护） vs 历史归档区

1. **「已归档」（`item.archived === true`）**：位于下方虚线收纳区、中性灰、默认折叠、不增阻塞；操作仅限有读权时「复制内容」与完整 `canRemove` 下的「作废」（经六道护栏）。
2. **「待核 / 未决」（`item.archived !== true && item.status === "unknown"`）**：位于上方**活跃队列区**、琥珀警戒态、**常显不可被归档抽屉折叠**。严格按 `dsh-queue.tsx:429–441,576–590` 的完整判据 `canRemove = enabled("delete") && !locked && removable && item.actions?.delete?.available !== false`，将**结构移除许可**与**运行暂态**清晰拆开，**既不堵死恢复路径，也不把临时忙碌/离线归责给宿主**：
   - **子态 U-A · 禁删待核（结构不允许移除）**：`!archived && status === "unknown"` 且 `locked || !removable || item.actions?.delete?.available === false`（或 `capabilities` 已同步但无 `queue-delete` 授权，如 AGY 现代汇报暂缺独立成员投影 `mayDiscard: false` → `actions.delete.available === false`）。系统锁住该条保护数据，不渲染移除按钮，仅允许有读权时复制可见正文。
   - **子态 U-B · 可显式移除的未决项（结构允许移除）**：`!archived && status === "unknown"` 且 `!locked && removable && item.actions?.delete?.available !== false`（且能力未明拒；真实反例：`apps/desktop/test/serial-session-queue.test.ts:5440–5485` 中 Devin 派送丢回执或未知早期回执后重启，队首投影为 `{ status: "unknown", actions: { update: { available: false }, delete: { available: true } } }`，在用户显式移除该队首前 `queue-resume` 持续被拒，`5480–5485` 实证显式删除队首后 `queue-resume` 才成功并仅派发下一条 `Next`）。
     - 当完整 `canRemove === true`（即同时满足 `enabled("delete")`）：**保留既有可点击「移除」按钮（`Trash2` / `copy.queueDelete`，绝不称作「作废」）**，并在行内提示用户核对会话状态后手动移除。
     - 当同一条行因运行暂态（`busy`、`operation`、`!online`、`!controlReady`、`!queueWrite`、`blocksOutcome?.("queue-delete")` 或能力同步中）导致 `enabled("delete") === false`（`canRemove === false`）：**该行不可点击，保留实心禁用态「移除」按钮（`disabled`），绝不切回 U-A「禁删待核」文案或归责宿主**，待暂态恢复/重核后随 `canRemove` 自动重算恢复可点（暂态呈现细则亦列入 §8 待裁决点 D-3）。

### 4.2 四态全维度视觉与交互对比矩阵

| 维度 | 正常待发（Active） | 禁删待核（Unverified · Locked） | 可移除未决（Unverified · Removable） | 已归档旧稿（Archived） |
| --- | --- | --- | --- | --- |
| **统一公开与结构/实时判据** | `!archived` 且 `status ∈ {"pending","claimed","dispatched"}` | `!archived` ∧ `status === "unknown"` ∧ 结构不可移除（`locked \|\| !removable \|\| delete.available === false` 或能力明确禁用） | `!archived` ∧ `status === "unknown"` ∧ 结构可移除（`!locked && removable && delete.available !== false` 且能力未明拒）；实时可点须完整 `canRemove === true`（含 `enabled("delete")`） | `archived === true`；实时可作废须完整 `enabled("delete") && delete.available === true` |
| **所属区域** | 上方活跃队列区 | 上方活跃队列区 | 上方活跃队列区 | 下方虚线归档收纳区 |
| **默认可见性** | 始终可见 | **始终可见** | **始终可见** | **默认折叠**为单行收纳条 |
| **底色与左边界** | `bg-card` 实心 | 琥珀实底 + **3px 琥珀实线左条** | 琥珀实底 + **3px 琥珀实线左条** | 中性沉静实底 + **2px 石板灰虚线左轨** |
| **前导标记** | 圆形序号 `1, 2, 3…` | **`ShieldAlert`（15px，琥珀色）**，无序号 | **`ShieldAlert`（15px，琥珀色）**，无序号 | **`Archive`（14px，中性灰）**，无序号 |
| **状态胶囊** | 无 | 琥珀胶囊：`结果未确认`（对齐 U118） | 琥珀胶囊：`结果未确认`（对齐 U118） | 中性灰胶囊：`已归档` |
| **行内说明** | 无 | `状态尚未确认，当前暂不可编辑或移除` | `上次发送结果尚未确认，如需继续队列，核对后可手动移除` | 收纳区顶栏统一说明（旧版留存、不自动发、不影响当前会话） |
| **编辑 / 上移 / 引导** | 按宿主能力开放 | 隐藏 | 隐藏（`update` 为 `false`） | 隐藏 |
| **清理操作与术语** | `移除`（既有） | **无移除入口** | **保留 `移除`**（`Trash2`，**绝不称作废**）；暂态 `!enabled("delete")` 时实心禁用、恢复后重算 | 完整就绪时显示可点 **`作废`**（经原位六道护栏）；结构允许遇暂态时保留禁用 **`作废`**；结构不可作废时显示 `当前不可作废` |
| **复制当前可读内容** | 可选中文本 | 有读权时支持复制 | 有读权时支持复制 | 有读权时行尾提供「复制内容」；401/403/绑定拒因/409 `sessionReleased` 失权即撤除 |

### 4.3 关于顶层 `reason` 的边界事实与可选演进

- **真实协议现状（`session-reads.ts:522–564`）**：`session-reads.ts` 仅对 `isOwnerWaitQueueEntry` 输出行级顶层 `item.reason`；普通 AGY 队列行（包括缺独立成员投影的现代汇报与归档项）**不携带顶层 `item.reason`**，仅携带 `status`、`archived`、`actions`、`hasAttachments`、`text`。
- **零协议改动落地规则**：本规范所有必选分支均**不依赖普通 AGY 行的顶层 `item.reason`**，仅凭 `archived === true`、`status === "unknown"` 与 `dsh-queue.tsx:429–441,576–590` 的完整许可判据即可 100% 稳定分流。
- **可选未来细化（见 §8 待裁决点 D-4，非本稿前提）**：若未来编排与后端决定经 `session-reads.ts` 与 `read-delivery-projection.ts` 显式透出只读原因码以区分「成员投影同步中待核」与其他「结果未确认」，呈现层只需在子态 U-A（禁删待核）内把胶囊与行下说明细化为「待核实 · 成员信息同步中，恢复后自动继续」；未透出前统一使用上表 U-A 基线文案，不猜测内部成因。

### 4.4 典型混合同屏示意（活跃 × 禁删待核 × 可移除未决 × 已归档）

```text
┌───────────┬──────────────────────────────────────────────────────────┐
│           │  (1) 确认完测试后准备打 0.40.7 标签           [↪] [🗑] [↑] [✎] │  ← 正常待发
│   暂停     ├──────────────────────────────────────────────────────────┤
│   队列     │ ▌[⚠] [结果未确认] 缺成员投影的现代汇报…          [📋]       │  ← 禁删待核（无移除键）
│           │ ▌    状态尚未确认，当前暂不可编辑或移除                      │
│           ├──────────────────────────────────────────────────────────┤
│           │ ▌[⚠] [结果未确认] 丢回执重启后的未决消息…         [📋] [🗑] │  ← 可移除未决（保留「移除」）
│           │ ▌    上次发送结果尚未确认，如需继续队列，核对后可手动移除     │
├───────────┴ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┤
│ [📦] 已归档旧稿  12 · 不会自动发送                           查看 ▸  │  ← 已归档（默认折叠）
└──────────────────────────────────────────────────────────────────────┘
```

---

## 5. 空态与大量归档时的收纳策略

核心目标：**只展示当前快照返回的可见归档项，任何数量下都绝不刷屏、绝不挤压阅读区与输入框、绝不对窗口外记录做虚假翻页承诺**。

### 5.1 五类容量与空态全表

| 状态编码 | 场景条件 | 默认形态（打开会话瞬间） | 高度预算 | 展开/交互行为 |
| --- | --- | --- | --- | --- |
| **E0 · 零归档** | 当前快照 `archivedCount === 0` | 归档区不挂载（0 DOM） | `0px` | 作废最后一条归档且新快照归零后平滑卸载 |
| **E1a · 纯归档（1 条）** | `activeCount === 0` 且 `archivedCount === 1` | 紧贴输入胶囊上方的单行收纳条（无活跃控制轨、无「队列为空」占位）：宽容器 `@min-[460px]` 同排展示 `[📦] 已归档 · 首行预览… [查看 ▸]`；窄容器仅示 `[📦] 已归档旧稿 · 1 条 [查看 ▸]` | 桌面 `min-h-[34px]`；触屏 `min-h-[44px]` | 点击整条或「查看」展开单条卡片；不改写会话原本的输入区状态 |
| **E1b · 纯归档（2–N 条）** | `activeCount === 0` 且 `archivedCount >= 2` | 单行收纳条：`[📦] 已归档旧稿  {n} · 不会自动发送  [查看 ▸]`，**默认绝不展开** | 桌面 `min-h-[34px]`；触屏 `min-h-[44px]` | 点击「查看」按 E3 渐进收纳规则展开 |
| **E2 · 混合态** | `activeCount >= 1` 且 `archivedCount >= 1` | 上方正常呈现活跃/待核队列；下方以虚线接一条单行收纳条（默认折叠） | 活跃区高度 + 收纳条高度（34px / 触屏 44px） | 展开归档区时上方活跃区保持置顶可见 |
| **E3 · 大量归档展开态** | 用户显式展开，当前快照含多条归档（如 15–100 条） | 受三道防刷屏防线严格约束（见 5.2） | 展开列表硬上限：桌面 **`max-h-[min(32vh,260px)]`**，窄窗/小屏 **`max-h-[180px]`** | 首显 5 条 + 分批「显示更多」+ 内部独立滚动；数量随每次新快照重算 |

### 5.2 三道防刷屏防线

1. **防线一：默认永不自动展开（折叠恒定单行高度）**
   - 无论当前快照返回 2 条还是 100 条归档，进入会话一律默认折叠（桌面 `min-h-[34px]`；触屏/移动 Web 优先 `min-h-[44px]`）。
   - 展开状态仅存组件内存并绑定 `sessionId`，切换会话后自动复位折叠。
2. **防线二：视口高度硬封顶 + 内部独立滚动**
   - 展开态滚动容器统一硬上限：桌面常规视口 `max-h-[min(32vh,260px)]`，窄窗/小屏 `max-h-[180px]`。
   - 使用 `overflow-y-auto overscroll-contain`，滚动到底不带动外层正文跳动；收纳区标题栏固定在容器顶部不随列表滚走。
3. **防线三：渐进分页渲染（仅针对当前快照内已返回项）**
   - 当前快照可见归档项 `> 5` 时，首次展开仅渲染前 **5 条**，末尾放置 `显示更多（剩余 {m} 条）`（每次点击递增 10 条，`m` 严格等于当前快照剩余未展开条数，随新快照动态重算）。
   - **严禁承诺快照窗口之外存在更多记录**：依据 `serial-session-queue.ts:466–478`，接口只按健康项优先 + 原序切片返回窗口内条目，既无总数也无游标（100 条与 101 条首屏完全一致）。前端**绝不展示**「作废部分条目后会继续显示更早记录」等翻页承诺，避免误导用户作废不可恢复的旧稿。

```text
┌──────────────────────────────────────────────────────────────────────┐
│ [📦] 已归档旧稿  42                                          收起 ▾  │  ← 固定顶栏
│ 旧版本留存的未发送消息，不会自动发送，也不影响当前会话                      │
├ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┤
│ ┆ [📦] [已归档]  第 1 条旧稿首行预览…                      [📋] 作废 │  ┐
│ ┆ [📦] [已归档]  第 2 条旧稿首行预览…                      [📋] 作废 │  │ 独立滚动容器
│ ┆ [📦] [已归档]  第 3 条旧稿首行预览…                      [📋] 作废 │  │ 桌面 max-h: min(32vh, 260px)
│ ┆ [📦] [已归档]  第 4 条旧稿首行预览…                      [📋] 作废 │  │ 窄窗 max-h: 180px
│ ┆ [📦] [已归档]  第 5 条旧稿首行预览…                      [📋] 作废 │  │ (overscroll-contain)
│ ┆                [ 显示更多（剩余 37 条） ]                          │  ┘
└──────────────────────────────────────────────────────────────────────┘
```

### 5.3 边界与异常空态兜底

1. **读权撤销（401 / 403 / 绑定拒因 / 特定 409 `sessionReleased`）**：依据 `queue-read-authority.ts:5–52` 立即卸载收纳条与全部正文预览，回到读权阻断提示（不留缓存预览，不提供复制）。
2. **离线 / 陈旧快照（有读权但 `!queueWrite`）**：允许浏览与复制当前可读内容，收纳区顶部附加提示 `连接同步后可作废`，所有作废按钮实心禁用；任何打开中的确认面板自动撤销。
3. **正文为空的异常行**：若 `item.text` 裁剪后为空，展示中性灰字 `无正文内容`（不直接暴露内部 UUID，悬停 `title` 可保留原 ID 供诊断），同时隐藏「复制内容」按钮。
4. **超长正文旧稿**：展开全文限于 `max-h-48 overflow-y-auto`，不撑爆滚动视口。
5. **含附件标记的防御兼容**：若行带 `hasAttachments: true`，行内保留 `Paperclip`（14px）轻标，正常渲染不报错。

---

## 6. 四语言文案表（`zh-CN` / `zh-TW (zh-Hant)` / `en (en-US)` / `ja (ja-JP)`）

> 严格遵守 `docs/development/ui-terminology.md`：短标签、按钮与单行说明不加段尾句号；普通界面不用「主机」与底层协议词；代码字典键为 `zh-CN` / `zh-Hant` / `en-US` / `ja-JP`；全部占位符四语对齐。

### 6.1 完整四语词表（36 键）

| 键名 (`key`) | `zh-CN`（简体中文） | `zh-TW / zh-Hant`（繁體中文） | `en / en-US`（English） | `ja / ja-JP`（日本語） |
| --- | --- | --- | --- | --- |
| `archiveTrayTitle` | 已归档旧稿 | 已封存舊稿 | Archived drafts | アーカイブ済み旧下書き |
| `archiveTraySummary` | 已归档旧稿 · {n} 条 | 已封存舊稿 · {n} 則 | {n} archived drafts *(1: 1 archived draft)* | アーカイブ済み旧下書き · {n} 件 |
| `archiveTrayInert` | 不会自动发送 | 不會自動傳送 | Will not send automatically | 自動送信されません |
| `archiveTrayBanner` | 旧版本留存的未发送消息，不会自动发送，也不影响当前会话 | 舊版本留存的未傳送訊息，不會自動傳送，也不影響目前對話 | Unsent messages preserved from an earlier version. They will not send automatically or affect this session | 以前のバージョンから残った未送信メッセージです。自動送信されず、この会話にも影響しません |
| `archiveBadge` | 已归档 | 已封存 | Archived | アーカイブ済み |
| `archiveView` | 查看 | 檢視 | View | 表示 |
| `archiveCollapse` | 收起 | 收合 | Collapse | 折りたたむ |
| `archiveExpandText` | 展开全文 | 展開全文 | Show full text | 全文を表示 |
| `archiveCollapseText` | 收起全文 | 收合全文 | Show less | 一部のみ表示 |
| `archiveShowMore` | 显示更多（剩余 {n} 条） | 顯示更多（剩餘 {n} 則） | Show more ({n} remaining) | さらに表示（残り {n} 件） |
| `archiveEmptyText` | 无正文内容 | 無內文 | No message text | 本文なし |
| `archiveCopy` | 复制内容 | 複製內容 | Copy text | 本文をコピー |
| `archiveCopied` | 已复制 | 已複製 | Copied | コピーしました |
| `archiveCopyFailed` | 复制失败，请选中文字后手动复制 | 複製失敗，請選取文字後手動複製 | Could not copy. Select the text to copy it | コピーできませんでした。本文を選択してコピーしてください |
| `archiveDiscard` | 作废 | 作廢 | Discard | 破棄 |
| `archiveDiscardAria` | 作废归档旧稿：{preview} | 作廢封存舊稿：{preview} | Discard archived draft: {preview} | アーカイブ済み旧下書きを破棄：{preview} |
| `archiveDiscardConfirmTitle` | 确认作废这条归档旧稿？ | 確認作廢這則封存舊稿？ | Discard this archived draft? | このアーカイブ済み旧下書きを破棄しますか？ |
| `archiveDiscardConfirmBody` | 作废后将从待发列表永久移除且无法恢复，不会发送该消息，也不影响其他待发消息 | 作廢後將從待發列表永久移除且無法復原，不會傳送該訊息，也不影響其他待發訊息 | This permanently removes it from the list and can't be undone. It will not be sent, and other queued messages stay unaffected | 一覧から完全に削除され、元に戻せません。メッセージは送信されず、他の送信待ちにも影響しません |
| `archiveDiscardConfirmAction` | 确认作废 | 確認作廢 | Discard | 破棄する |
| `archiveDiscardCancel` | 取消 | 取消 | Cancel | キャンセル |
| `archiveDiscarding` | 正在作废… | 正在作廢… | Discarding… | 破棄中… |
| `archiveDiscardedToast` | 已作废 1 条归档旧稿 | 已作廢 1 則封存舊稿 | Discarded 1 archived draft | アーカイブ済み旧下書きを 1 件破棄しました |
| `archiveDiscardUnavailable` | 当前不可作废 | 目前無法作廢 | Unavailable to discard | 現在は破棄できません |
| `archiveDiscardUnavailableDetail` | 当前状态或设备暂不支持作废此旧稿 | 目前狀態或裝置暫不支援作廢這則舊稿 | This draft cannot be discarded right now or on this device | 現在の状態または端末ではこの旧下書きを破棄できません |
| `archiveOfflineHint` | 连接同步后可作废 | 連線同步後可作廢 | Available to discard once synced | 同期が完了すると破棄できます |
| `archiveDiscardConflict` | 队列状态已变化，请核对最新列表后再操作 | 佇列狀態已變更，請核對最新列表後再操作 | Queue state changed. Review the updated list before trying again | キューの状態が変更されました。最新の一覧を確認してから操作してください |
| `archiveDiscardRefreshFailed` | 未能重新读取列表，请手动刷新后再核对 | 未能重新讀取列表，請手動重新整理後再核對 | Could not reload the list. Refresh manually before checking again | 一覧を再読み込みできませんでした。手動で更新してから確認してください |
| `archiveDiscardUnconfirmed` | 未能确认作废结果，请手动刷新查看最新状态 | 未能確認作廢結果，請手動重新整理檢視最新狀態 | Could not confirm whether this draft was discarded. Refresh manually to check | 破棄の結果を確認できませんでした。手動で一覧を更新して確認してください |
| `archiveRefresh` | 刷新列表 | 重新整理列表 | Refresh list | 一覧を更新 |
| `archiveRegionAria` | 已归档旧稿 | 已封存舊稿 | Archived drafts | アーカイブ済み旧下書き |
| `unverifiedOutcomeBadge` | 结果未确认 | 結果未確認 | Outcome unconfirmed | 結果未確認 |
| `unverifiedLockedNote` | 状态尚未确认，当前暂不可编辑或移除 | 狀態尚未確認，目前暫無法編輯或移除 | Status is unconfirmed. Editing and removal are currently unavailable | 状態が未確認のため、現在は編集や削除ができません |
| `unverifiedRemovableNote` | 上次发送结果尚未确认，如需继续队列，核对后可手动移除 | 上次傳送結果尚未確認，如需繼續佇列，核對後可手動移除 | Previous send outcome is unconfirmed. Check the session, then remove this item if you want to continue the queue | 前回の送信結果が未確認です。会話を確認したうえで、キューを続ける場合は手動で削除してください |
| `unverifiedBadgeOptional` *(仅在未来透出细化原因码时启用)* | 待核实 | 待核實 | Pending check | 確認待ち |
| `unverifiedMembersNoteOptional` *(仅在未来透出细化原因码时启用)* | 成员信息同步中，恢复后自动继续，当前暂不可操作 | 成員資訊同步中，恢復後自動繼續，目前暫無法操作 | Syncing report details. Resumes automatically once restored | 報告のメンバー情報を同期中です。復旧後に自動で再開されます |
| `archiveRemoveUnverified` *(复用既有 `copy.queueDelete`)* | 移除 | 移除 | Remove | 削除 |

### 6.2 关键文案 ↔ 真实公开投影与反例核对表

| 关键文案键 | 真实触发投影 / 代码路径 | 反例 / 严禁误触发边界 |
| --- | --- | --- |
| `archiveBadge` | `session-reads.ts:533` 输出 `item.archived === true` | 绝不凭正文字符串（如 `[AgentKib report]`）或 `status === "unknown"` 判定归档 |
| `archiveDiscardUnavailable` | 有读权前提下，**结构/宿主许可不满足**（非运行暂态）：`item.actions?.delete?.available !== true`，或 `capabilities?.sessionId === selected` 已同步但 `!access?.experimentalEnabled \|\| !queueActionAvailable("delete") \|\| (locked && !canDeleteLockedQueue(...))`（覆盖非原设备、`web-read.ts:735–739` ACP 停用、`stale`） | 绝不逆推为「仅原设备可作废」；**`busy`、`operation`、`!online`、`!controlReady`、`!queueWrite`、`blocksOutcome` 或 `capabilities` 同步中等运行暂态必须走 §3.1 层 3 保留禁用按钮，严禁误显本标签或归责宿主**；401/403/绑定拒因/409 `sessionReleased` 失权直接清屏 |
| `archiveDiscardedToast` | 仍有读权 ∧ 本笔 `runSessionAction("queue-delete", bound)` 明确返回 `{ accepted: true, completed: true }` ∧ 通过迟回包 token 校验 | 失权、控制器返回 `undefined`（`use-session-controller.ts:2593`）或切会话迟回包绝不弹成功提示 |
| `archiveDiscardConflict` | **仅当待裁决点 D-1 采纳结构化透传**且仍有读权、已排除 409 `sessionReleased`、辨认为普通 409（含跨设备 `antigravity-shared-worker-host.test.ts:8667–8717`、修订/启动代变化）且后续只读刷新明确成功后条目仍在列表 | 409 `sessionReleased` 必须按 P2 直接清屏；只读刷新失败改用 `archiveDiscardRefreshFailed`；若沿用现行返回 `undefined` 接口，不触发本分支而走 `archiveDiscardUnconfirmed` |
| `archiveDiscardUnconfirmed` | **仅在仍有读权（未被 P2 失权清屏）的前提下**：网络异常、超时、或控制器返回未区分的 `undefined` | 失权优先清屏，失权态绝不渲染本提示；全分支绝不自动重放（`use-retryable-session-action.ts` `!isArchivedQueueDiscard`） |
| `unverifiedRemovableNote` | `!item.archived && item.status === "unknown"` 且结构允许移除（`!locked && removable && item.actions?.delete?.available !== false` 且能力未明拒；实时可点须完整 `canRemove === true`，见 `dsh-queue.tsx:429–441,576–590`；反例：Devin 丢回执重启 `serial-session-queue.test.ts:5440–5485`，`5480–5485` 验证删除、恢复、仅派下一条） | 不得称作「作废」；`busy`/离线/`!queueWrite` 等暂态致 `!enabled("delete")` 时按钮禁用但**保持本分支、不归责宿主**，待恢复后重算；结构不可移除时不得展示移除按钮 |
| `unverifiedLockedNote` | `!item.archived && item.status === "unknown"` 且结构不可移除（`locked \|\| !removable \|\| item.actions?.delete?.available === false` 或能力已同步且明确禁用，如 AGY 缺成员投影现代汇报 `mayDiscard: false`） | **单凭 `delete.available === true` 不足以判定可点击**，必须按完整判据核算；仅因运行暂态不可点的可移除未决项严禁归入本条 |
| `archiveCopyFailed` | 有读权前提下 `navigator.clipboard.writeText` 抛错（对齐 `message-actions.tsx`） | 401/403/绑定拒因/409 `sessionReleased` 读权失效时不展示正文也不允许复制 |

---

## 7. 视觉 Token、对比度、无障碍与验收清单

### 7.1 实心色板与实测 sRGB 对比度规范（扩展 `inline-send-queue.css`）

全部表面遵循 U273（100% 实心、禁用 `opacity: 1`）；普通亮/暗模式全部 ≥ **4.5:1**（WCAG AA），高对比模式（`prefers-contrast: more`）全部 ≥ **7.0:1**（WCAG AAA）。下表全部比值均按 WCAG 2.1 sRGB 相对亮度公式实测复算：

| 区域 / Token | 浅色模式 (Light) | 暗色模式 (Dark) | 高对比浅色 (`prefers-contrast: more`) | 高对比暗色 (`prefers-contrast: more`) |
| --- | --- | --- | --- | --- |
| **归档区背景** `--archive-bg` | `#f4f5f7` | `#1b1e25` | `#f8fafc` | `#14171f` |
| **归档行悬停** `--archive-row-hover` | `#ebeef2` | `#222630` | `#e2e8f0` | `#1e2430` |
| **归档虚线分隔** `--archive-divider` | `#d5dbe5` | `#323846` | `#475569` (1.5px) | `#94a3b8` (1.5px) |
| **归档左侧细轨** `--archive-rail` | `#94a3b8` (2px dashed) | `#64748b` (2px dashed) | `#334155` (2px dashed) | `#cbd5e1` (2px dashed) |
| **归档正文** `--archive-fg` | `#334155`（常态 `9.49:1` / 悬停 `8.90:1`） | `#cbd5e1`（常态 `11.23:1` / 悬停 `10.19:1`） | `#0f172a`（常态 `17.06:1` / 悬停 `14.48:1`） | `#ffffff`（常态 `17.92:1` / 悬停 `15.55:1`） |
| **归档次要字** `--archive-muted` | `#475569`（常态 `6.95:1` / 悬停 `6.51:1`） | `#94a3b8`（常态 `6.51:1` / 悬停 `5.90:1`） | `#1e293b`（常态 `13.98:1` / 悬停 `11.87:1`） | `#e2e8f0`（常态 `14.53:1` / 悬停 `12.62:1`） |
| **归档胶囊（底/边/字）** | `#ffffff` / `#cbd5e1` / `#475569`（`7.58:1`） | `#232834` / `#3b4252` / `#cbd5e1`（`9.93:1`） | `#ffffff` / `#334155` / `#0f172a`（`17.85:1`） | `#1b1e25` / `#cbd5e1` / `#ffffff`（`16.68:1`） |
| **待核行背景** `--unverified-bg` | `#fffbeb` | `#292013` | `#fef3c7` | `#261b0b` |
| **待核左竖条** `--unverified-stripe` | `#d97706` (3px solid) | `#f59e0b` (3px solid) | `#b45309` (4px solid) | `#fbbf24` (4px solid) |
| **待核说明字** `--unverified-note` | `#92400e`（`6.84:1`） | `#fcd34d`（`11.12:1`） | `#78350f`（`8.15:1`） | `#fde68a`（`13.55:1`） |
| **待核胶囊（底/边/字）** | `#fef3c7` / `#f59e0b` / `#92400e`（`6.37:1`） | `#3d2e16` / `#b45309` / `#fcd34d`（`9.10:1`） | `#fef3c7` / `#78350f` / `#78350f`（`8.15:1`） | `#261b0b` / `#fbbf24` / `#fde68a`（`13.55:1`） |
| **原位作废确认（底/边/字）** *(本稿新增实心升级)* | `#fef2f2` / `#f5c2c2` / `#7f1d1d`（`9.16:1`） | `#2a1517` / `#7f1d1d` / `#fecaca`（`11.92:1`） | `#fef2f2` / `#b91c1c` / `#7f1d1d`（`9.16:1`） | `#2a1517` / `#f87171` / `#ffffff`（`17.24:1`） |
| **确认作废按钮（底/字）** | `#dc2626` / `#ffffff`（`4.83:1`） | `#dc2626` / `#ffffff`（`4.83:1`） | `#991b1b` / `#ffffff`（`8.31:1`） | `#f87171` / `#090b0f`（`7.12:1`） |

- **强制颜色模式（`@media (forced-colors: active)`）**：归档区以虚线边框 + `Archive` 图标区分，待核行以 4px 实线左边框 + `ShieldAlert` 图标区分，所有按钮保留 `1px solid ButtonBorder`，不依赖纯色传达状态。

### 7.2 语义属性、键盘、触控与无障碍规范

- **数据属性约定**：
  - 活跃区：`data-queue-section="active"`
  - 归档区：`data-queue-section="archived"`、`data-archive-tray="collapsed" | "expanded"`、`data-archive-count={n}`
  - 单条状态：`data-queue-item-state="active" | "unverified-locked" | "unverified-removable" | "archived"`（注：`unverified-removable` 处于运行暂态禁用时仍保持该属性值与禁用态按钮，不切换为 `unverified-locked`）
  - 原位确认：`data-archive-discard-confirm={item.id}`
- **ARIA 结构**：
  - 折叠触发器使用原生 `<button type="button" aria-expanded={open} aria-controls={archiveListId}>`，收纳体使用 `FoldRegion` 包裹。
  - 归档列表使用 `<ul id={archiveListId} aria-label={copy.archiveRegionAria}>`。
  - 原位确认面板使用 `role="group"` 与 `aria-labelledby` 关联确认标题；错误与复制失败提示使用 `role="alert"`；成功 Toast 走既有 polite live region，不抢占页面既有单一 `role="status"` 区域。
- **触控与窄屏**：
  - 触屏/移动 Web 环境下，**`44px` 触控高度（`TOUCH_TARGET`）优先于桌面 `34px`**，覆盖折叠条、展开/收起按钮、行尾动作与原位确认按钮。
- **减弱动效**：`@media (prefers-reduced-motion: reduce)` 关闭折叠过渡、退场动画与 `LoaderCircle` 旋转。

### 7.3 实施与审查验收清单

实施完成后按以下 12 条逐项核验：

1. **视觉分层与唯一归档判据**：分区仅认 `archived === true`（不凭文本前缀贴标签）；归档项无序号、不渲染「结果未确认」、不渲染编辑/上移/引导按钮；活跃/待核/归档三区同屏一眼可辨。
2. **增量不变性（不阻塞、不掩盖故障）**：同一会话在完全相同的前置条件下，分别验证“无归档”与“增加归档”对照——输入区四态、顶栏暂停提示、侧栏状态点、全局待处理计数与工位卡片状态**完全一致**；同时验证会话本身已有暂停或工位失联时，归档存在或作废均**不掩盖既有故障**。
3. **时间线纯净**：归档旧稿不渲染为时间线气泡或 `WorkerReportCard`，不进入右侧 `SessionIndexRail`。
4. **未决项恢复入口三对照（统一完整判据 `dsh-queue.tsx:429–441,576–590`）**：
   - **例 A（禁删待核）**：`!archived && status === "unknown"` 且结构不可移除（如 `actions.delete.available === false`、`locked` 或 `!removable`，含 AGY 缺成员现代汇报）——留在上方活跃区呈琥珀态、无移除入口；
   - **例 B（可移除未决 · 就绪）**：`!archived && status === "unknown"` 且完整 `enabled("delete") && !locked && removable && actions.delete.available !== false` 为真（如 Devin 丢回执重启 `serial-session-queue.test.ts:5440–5485`，重点核 `5480–5485`）——留在上方活跃区呈琥珀态、**保留可点「移除」按钮（不称作废）**，移除后 `queue-resume` 恢复且仅派发下一条；
   - **例 C（可移除未决 · 暂态禁用与恢复）**：同一条可移除未决项在 `busy`、离线（`!online`）或失去写快照（`!queueWrite`）时「移除」按钮不可点（保持禁用、不切换为禁删待核、不归责宿主），待暂态解除与重核后重新变为可点击。
5. **读权撤销最高优先（401 / 403 / 绑定拒因 / 特定 409 `sessionReleased`）**：无论在折叠、展开、确认态还是**提交在途（`Submitting`）**触发 `queue-read-authority.ts:5–52` 任一失权条件，均最高优先立即清空/隐藏归档正文、撤销展开态与确认面板、**移除复制与作废入口**，绝不保留可读原文、绝不落入普通冲突刷新或未确认提示。
6. **不可作废中性呈现 vs 运行暂态禁用对照**：
   - 有读权且结构不可作废（如 `actions.delete.available === false`，覆盖非原设备与 `ANTIGRAVITY_ACP_DISABLED` 两例）时，隐藏作废按钮，统一呈中性「当前不可作废」并保留可读正文复制，不猜测成「仅原设备可作废」；
   - 有读权且结构允许作废（`actions.delete.available === true`）但遇 `busy` / `operation` / `!online` / `!queueWrite` 等运行暂态时，**保留实心禁用「作废」按钮**（不显示 `当前不可作废`、不归责宿主），暂态恢复后自动重新可点。
7. **不可逆确认六道护栏**：
   - **护栏 ①（必验三例）**：
     - **滚动后原点二击**：短行及归档列表滚动至底部后点击「作废」，待布局与滚动稳定后校验确认按钮热区避开原触发点 `(x0, y0)`（含 ≥ 8px 边距），在原点再击零穿透；
     - **超过示例时长的同一连击**：间隔超过原示例时长（如 400ms / 600ms）的同一连击（`event.detail >= 2`）以及指针未离原点的静止连点，均零触发「确认作废」；
     - **独立确认正例（含键盘主动确认）**：指针移入独立位置确认键的全新单次点击正常提交；面板打开默认焦于「取消」后，按 `Tab` 主动移焦至「确认作废」并以非重复原生 `Enter`/`Space` 确认正常提交；
   - 护栏 ②：确认面板内可展开同首行全文，复制失败时出现 `role="alert"` 反馈；
   - 护栏 ③：明示永久移出、不会发送、无撤销；
   - 护栏 ④：默认焦点在「取消」；未提交时按 `Esc` 截断冒泡收起并还焦；焦点移至确认键后原生 `Enter`/`Space` 可提交；行消失按回退链移焦且切会话不抢焦；
   - 护栏 ⑤：刷新/折叠/切会话/失权（含 409 `sessionReleased`）/原 `writeGrant.isCurrent() === false` 时立即撤销确认，且点击确认同步复核不通过时**零请求**；
   - 护栏 ⑥：点击确认同步加 `ref` 锁防连击；0–300ms 静默，>300ms 原位无文字转圈不改尺寸；提交后 `Esc` 不撤单；切会话或新交互后的迟回包零污染。
8. **作废结果 5 级优先级与零自动重放（与 §8 待裁决点 D-1 / D-2 对齐）**：
   - 迟回包先隔离；失权优先清屏（含提交在途触发 401/403、绑定拒因及 409 `sessionReleased`）；
   - 仅仍在读权有效期内且本笔收到 `{ accepted: true, completed: true }` 才弹成功 Toast；
   - **仅当 D-1 裁定采用结构化透传**且仍有读权、明确辨认为非 `sessionReleased` 普通 409（含跨设备作废）时，验零自动重放 + 只读刷新（刷新成功重判行态，刷新失败提示手动刷新且不宣称已核对）；
   - 未区分的 `undefined`（含 D-1 沿用现行接口时的全部非失权拒绝）/ 异常 / 超时，**仅在仍有读权时**给未确认警示与手动「刷新列表」，全分支零自动重放（`!isArchivedQueueDiscard`）。
9. **大量归档防刷屏（无虚假翻页）**：注入 40 条与 100 条归档进入会话，默认折叠单行（桌面 34px / 触屏 44px）；展开后桌面受 `max-h-[min(32vh,260px)]`、窄窗受 `180px` 封顶独立滚动，首显 5 条 + 分批「显示更多」；满 100 条**不显示**「作废后显现更早记录」虚假提示，条数严格随最新快照重算。
10. **复制边界诚信**：确认仅复制当前队列接口返回的可读内容 `item.text`，不虚承诺与账本底层原始字段逐字一致。
11. **四语言完整度**：`zh-CN` / `zh-Hant` / `en-US` / `ja-JP` 36 键无缺译、占位符全一致、无「主机」、短文案无多余段尾句号。
12. **实心色板与对比度**：亮/暗模式全部 ≥ 4.5:1，高对比模式全部 ≥ 7.0:1（含高对比浅色确认键 `#991b1b` / `#ffffff` 8.31:1、高对比暗色 `#f87171` / `#090b0f` 7.12:1），强制色模式下仅凭线型与图标仍可区分三态。

---

## 8. 已定裁定与施工约束（回填自 `2026-12-24-rev-003-archive-legacy-ui.md` 010 第三轮复验终审）

> **终审判词**：可合（设计可施工）。按 **D-1 B、D-2 B、D-3 A、D-4 A** 执行；防双击原 P1 销账，分流与结果优先级按本轮裁定收口；无待架构裁定项。以下已定裁定与两条施工硬约束原文抄入，作为 012 实施唯一施工基准。

### 8.1 四项已定裁定（D-1 ~ D-4）

- **D-1 = B（归档作废专门透传结构化结果）**：
  > 只给归档作废增加专用结果，保留通用调用的返回约定，避免 `dsh-queue.tsx:449` 把失败对象当成功。第 4 级必须是仍有读权、排除释放及绑定拒因的普通 **409 且明确 `controlOutcome === "not-dispatched"`**。缺证、`unknown`、未完成或无法区分的 `undefined` 走第 5 级手动核对。派发前后都可报 `stale_boot`，见 `session-actions.ts:731,765–766,814`、`conversation-transport.ts:305–312`、`api-error.ts:72–85`。原 `use-session-controller.ts:2561–2593` 已丢失分流信息，不能从返回值猜。
- **D-2 = B（显式只读刷新并核实结果）**：
  > 由 `SessionSendQueue` 触发一次逻辑只读刷新，复用现有读取流程。仅本次同作用域、同代、未中止且被采纳的匹配快照算成功，修订号可不变。行仍可作废才提示核对，已禁用按新状态显示，已离场静默。过时结果静默，失权清屏，普通失败提示手动刷新。`dsh-queue.tsx:209–218,255–310` 的 `refreshQueue` 仅调度，不能把调用返回、会话刷新或收到通知当成列表成功。
- **D-3 = A（结构禁删隐藏，暂态保留禁用）**：
  > D278–282、479–482 对齐 `dsh-queue.tsx:429–441,574–590`。仍可读的非归档未决项，结构禁删隐藏，暂时忙、离线或失写许可保留禁用，恢复后完整重算。明确禁止始终不可删。缺删除位时严格或自动面板不可删，非严格且非自动面板保留原判据。Devin 移除后恢复仅派下一条见 `serial-session-queue.test.ts:5462–5485`。
- **D-4 = A（沿用现有协议及中性提示）**：
  > `session-reads.ts:527–564` 仅给符合 `session-history.ts:44–53` 的等待项投影顶层原因。普通 AGY 禁删行用「结果未确认」和中性说明，不从动作许可推断缺成员或设备归属。本轮不扩协议。

### 8.2 两条施工硬约束（原文抄入）

1. **普通 409 须明确未派发才自动核对（兼五级裁决顺序）**：
   > **五级顺序保留，区分两种失效。** D172、250–267、365、483、516 的清屏是新增要求。第 1 级隔离旧访问与旧行反馈。同次访问内换行只能丢弃旧行提示，不能吞掉仍适用于当前访问的撤权。第 2 级在等待会话刷新前同步撤下归档正文、复制和确认，重读时失权也转此级。仅失写许可时保留可读内容并禁写。第 3 级只认本笔 `accepted === true && completed === true`，成功引起的队列失效不抹掉该回执。其余按下列第 4、5 级分流，全程不重放。
   >
   > 第 4 级必须是仍有读权、排除释放及绑定拒因的普通 **409 且明确 `controlOutcome === "not-dispatched"`**。缺证、`unknown`、未完成或无法区分的 `undefined` 走第 5 级手动核对。派发前后都可报 `stale_boot`，见 `session-actions.ts:731,765–766,814`、`conversation-transport.ts:305–312`、`api-error.ts:72–85`。
2. **失权清屏显式实现（兼不破坏普通交还行只读行为）**：
   > 动作拒绝直接回放 `revokeQueueReadAfterAuthorityFailure`，403 和 409 交还均见旧归档正文、作废禁用。列表拒绝时 403 与绑定拒因清行，409 交还仍留只读行。`queue-read-access.ts:66–76,110–114,155–157,194–199` 区分撤写证和阻断读取，交还允许保留旧行。归档须显式撤下，避免改掉普通交还行的只读行为（`dsh-queue.test.tsx:119–125`、Web `codex-features.test.tsx:123–136`）。

### 8.3 防双击闭合施工约束（原文抄入）

> **防双击闭合。** D193–199、205–218、488–496 同时要求布局与滚动稳定后热区避开原点及四周至少 8px、稳定后全新按下至点击序列、拒绝连击和原点静止再击。即便第二击已算单击，几何条件仍有效。滚动、重新排版时重新测量，稳定前不得提交。默认取消，主动移焦后允许键盘确认，重复键在按键事件判断，点击次数在点击事件判断。末核原许可并同步加锁。实机滚动、触控和键盘正例留施工验收。
