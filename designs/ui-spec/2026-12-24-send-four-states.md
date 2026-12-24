# 发送四态 UX 呈现规范（Send Four States）

- **日期**：2026-12-24
- **分支**：`agy/send-four-states`
- **范围**：桌面端（及 `@agentkib/session-ui` 共享会话输入区）纯呈现层升级
- **边界**：只读消费 `session-send-admission.ts`（210 格状态机）及既有协议/控制器只读投影，**不修改状态机本身**，不修改编排、发送调度或后端逻辑

---

## 1. 背景与现状缺口

### 1.1 状态机输出全景（`session-send-admission.ts`）

`packages/session-ui/src/conversation/sessions/session-send-admission.ts` 的 210 格状态机（218,166 条可达边）通过 `sendAdmissionPhase(state)` 输出 9 种权威阶段，并伴随 `waitingForStream?: boolean`：

| 状态机阶段 (`SendAdmissionPhase`) | 产生原因 | 恢复路径 | 映射四态 |
| --- | --- | --- | --- |
| `allowed` | 无围栏、传输在线、且 `live.permitted === true`（`revision !== null && sendEnabled && activity !== "compacting" && !cancelling`） | 正常直接发送；若存在串行队列积压（`queueHeld` / `showResumePrimary`）则转入排队/恢复 | `ready`（或有队列积压/提交中时为 `queue` / `in-progress`） |
| `denied` | 无围栏、传输在线、且 `live.permitted === false`（运行中、压缩中、停止中、外部占用、待审批/提问、只读、版本/工具不可用等） | • 运行/压缩中且支持排队或追加 → 入队/追加<br>• 停止中 → 等待本轮停止完成<br>• 外部占用 → 原客户端退出后自动恢复<br>• 待审批/提问 → 先处理交互卡片<br>• 只读/受限 → 依具体原因提示 | `queue` / `in-progress` / `blocked` |
| `unverified` | 刚打开会话或目录重建后尚未收到权威 `live` 证据（`!state.live`） | 自动等待首次控制/实时快照就绪 | `in-progress` (`verifying`) |
| `busy` | 读取端 `operation_busy` 竞争触发围栏 | 自动退避重读，或手动刷新 | `in-progress` (`verifying-busy`) |
| `authority` | 设备授权、访问范围或认证状态变更（`noteAuthorityChanged`） | 重新核验当前访问权限与控制状态 | `blocked` (`authority`) |
| `workspace` | 目录中会话的工作区绑定变更，或 `live` 工作区与目录不匹配 | 触发重新绑定核验；核验通过后恢复 | `blocked` (`workspace`) |
| `unlisted` | 会话从可读目录中消失（硬终态围栏，无法被普通 `verified` 解除） | 返回会话列表重新选择或刷新目录 | `blocked` (`unlisted`) |
| `inconsistent` | 观测到冲突的属主替换或回退的否定修订 | 刷新会话以重新核对一致状态 | `blocked` (`inconsistent`) |
| `disconnected` | 流传输断开（`transportLost === true`） | 等待传输重连并收到 `stream-ready`；草稿保留且**不自动重发** | `blocked` (`disconnected`) |
| 可解除围栏或非围栏阶段（`allowed` / `denied` / `disconnected` / `busy` / `authority` / `workspace` / `inconsistent` / `unverified`）+ `waitingForStream`（`unlisted` 为终态硬围栏不并存） | 控制刷新已核验通过，但仍在等待流就绪配对 | 收到 `stream-ready` 自动解除流等待 | `in-progress` (`waiting-stream`) |

### 1.2 现有呈现缺口

1. **状态机输出在控制器边界坍缩**：`useDeferredSessionRefresh` 只暴露了 `sendFenced: boolean`，`useSessionController` 只输出 `canSend: boolean`，9 种阶段与 `waitingForStream` 全部丢失。
2. **主按钮语义混杂**：直接发送（`send`）、加入队列（`queue-add`）、追加到当前轮（`steer`）共用同一个 `ArrowUp` 图标和同色按钮；空草稿禁用与围栏/拒绝禁用视觉完全相同，且禁用时移除了 `title` 提示。
3. **用户四大疑问缺少近场回答**：
   - 「现在能发吗？」—— 空草稿、核验中、禁止发送全部是同一种灰箭头。
   - 「不能发为什么？」—— `busy` / `authority` / `workspace` / `unlisted` / `inconsistent` / 外部占用 / 压缩无队列 / 草稿超长等缺少近场一行说明。
   - 「排队的会怎样？」—— 运行中发送不知道是「入队后自动发」「入队但队列已暂停需恢复」还是「直接追加到本轮」，也不知道快捷键可切换另一种方式。
   - 「进行到哪了？」—— 核验状态、等待流同步、应用模型设置、附件上传、提交发送、停止轮次、恢复队列缺少清晰的渐进阶段反馈。

### 1.3 纯呈现层设计纪律

- **绝不修改状态机**：`session-send-admission.ts` 保持 0 改动；仅在 `use-deferred-session-refresh.ts` 与 `use-session-controller.ts` 中将已有的 `sendAdmissionPhase(next)` 与 `Boolean(next.waitingForStream)` 以只读投影方式透传给 UI。
- **不新增 Agent 名称判断**：完全基于状态机阶段、能力声明、执行状态与原因码派生，遵守 `scripts/check-architecture.mjs`。
- **一屏不重复**：与既有 Slot A（断连 2s）、Slot B（`SessionUnavailableSlot`：写入锁/暂停队列/跟随不可用/未派发）、`SessionDegradationSlot`、主按钮 `ComposerPrimaryStatus`（`写入锁定`）、`ComposerFloatingNotices`（终端审批/提问、资源失效）严格协调去重。
- **U44 静默门限**：300ms 内瞬态等待（发送提交、恢复队列、状态核验）保持静默不闪烁；超过 300ms 才展示转圈与进度文字。
- **U273 实心禁用**：禁用按钮使用实心色值（`opacity: 1`），无半透明雾化。
- **P31 防误触保留**：`■ → ▶` 800ms 顺时针冷却环与触摸/键盘防连击守卫原样保留。
- **U118 结果未确认守则**：消息回执进度归属正文消息行，输入区不额外渲染「结果未确认」「核对」「刷新状态」按钮。
- **四语规范**：遵循 `docs/development/ui-terminology.md`——新增界面短文案不加段尾句号，普通界面不用「主机」，繁简日英术语一致。

---

## 2. 发送四态定义

输入区顶部/编辑区下方（工具栏正上方、输入胶囊内部）引入紧凑的单行发送状态微条 `ComposerSendStatusBar`（`data-slot="composer-send-state"`），并与输入胶囊容器（`data-slot="session-composer"`）和主动作按钮（`data-slot="composer-primary-action"`）统一绑定四态数据属性：`data-send-state="ready" | "queue" | "in-progress" | "blocked"` 与 `data-send-substate`。

### 2.1 态 1：`ready`（可发送 / 直接发送）

- **判定条件**：准入允许直接发送（或本地面板/命令斜杠指令就绪），且非运行跟进态、非阻塞态、非进行中态。
- **子态**：
  - `ready-empty`：可发送，但草稿为空。
  - `ready-direct`：草稿有效，可立即直接发送。
  - `ready-command`：本地面板/斜杠命令就绪。
  - `ready-handoff`：原生客户端持有着会话（如 `ownerHandoff` 或 `workspaceResume`），发送时触发接管/确认。
- **主按钮**：
  - `data-kind="send"`、`data-send-state="ready"`
  - 图标：`ArrowUp`（20px）
  - 颜色：
    - `ready-empty`：实心灰（浅色 `#e5e7eb` / 字 `#9ca3af`，暗色 `#232834` / 字 `#64748b`，`opacity: 1`）
    - `ready-direct` / `ready-command` / `ready-handoff`：实心主题色（`--action-background`）+ 白色箭头，悬停加深 12%
  - `aria-label`：保留 `t.send`（`发送` / `傳送` / `Send` / `送信`）
  - `title`：有草稿时为 `t.send`（`ready-handoff` 时补充发送后接管说明）；空草稿时保持省略
- **状态微条**：**静默隐藏**（严格遵守「空闲时不显示额外状态徽标」，同时保证正常空闲态 `textarea` 不附加 `aria-describedby`）。
- **进度与动效**：背景与前景 160ms `ease-out` 过渡；`prefers-reduced-motion: reduce` 时为 `none`。

### 2.2 态 2：`queue`（排队 / 跟进）

- **判定条件**：当前轮次正在运行或压缩中，或存在串行待发队列积压/暂停恢复入口，且宿主授予对应的 `queue-add`、`steer` 或 `queue-resume` 能力。全维度行为与文案逐格对照见 `designs/ui-spec/2026-12-24-send-behavior-matrix.md`。
- **三态暂停证据（`QueuePauseEvidence`）**：
  - `active`：新鲜无错快照确认未暂停，或独立新鲜 `schedule` 确认 `paused === false` / `reason === "released"`。
  - `paused`：新鲜无错快照确认 `paused || requiresResume`，或独立新鲜 `schedule.paused === true`（且非 `released`）。
  - `unverified`：无独立新鲜 `schedule` 确认，且队列重读挂起（`!fresh && priorQueue`）或读取失败（`error`）；此时绝不宣称“将自动执行”或“Queue active”，按钮标「加入队列（状态待确认）」。
- **子态（5 个）**：
  - `queue-auto`：默认动作（或压缩中唯一可用反向键）加入已确认未暂停的队列，当前轮（或压缩）结束后自动执行。
  - `queue-paused`：队列已确认暂停（空稿且 `showResumePrimary` 时主按钮为 P31 琥珀色 `▶ 恢复队列`；仅当实际首选或反向动作确为 `queue-add` 时才承诺「加入队列后需恢复队列才会发送」；**两大例外**：① 空闲非串行会话键入后切回 `ready-direct` 直发，② 运行中偏好 `steer` 且 `steerReady && !compacting` 时键入后走 `steer` 追加到当前轮，均不得在空稿承诺“恢复前不发送”）。
  - `queue-unverified`：队列暂停证据未确认（重读挂起或读取失败且无独立新鲜调度快照），允许继续 `queue-add`，状态条与按钮如实标明「队列状态待确认 · 执行状态待重读确认」，绝不回退为“将自动执行”。
  - `queue-steer`：运行中且默认动作是追加到当前轮次（非压缩中）；若同时支持反向键入队，副标与按钮提示同步反映队列暂停/未确认状态。
  - `queue-empty-running`：运行中、压缩中或空闲串行积压且草稿为空（运行中主按钮保留 `■ 停止`），按实际首选/唯一可用动作如实预告键入后的去向（含：运行中偏好插话且队列暂停时明确「输入内容可追加到当前轮次（队列已暂停）」；空闲串行积压明确「已有待发队列」而非「本轮运行中」；主动作受限仅反向键可用时明确快捷键）。
- **主按钮**：
  - `queue-auto` / `queue-paused` / `queue-unverified`（有草稿可入队）：
    - `data-kind="send"`（保持 `type="submit"`）、`data-send-state="queue"`、`data-send-mode="queue-add"`
    - 图标：`ListPlus`（18px，清晰区别于直接发送的 `ArrowUp`）
    - 颜色：
      - `queue-auto`：沉稳蓝靛实心圆（浅色 `#1d4ed8` / 白字，对比度 6.7:1；暗色 `#60a5fa` + `#0f172a`（7.6:1），高对比度浅色 `#1e3a8a` + `#ffffff`（10.4:1）、暗色 `#93c5fd` + `#0b0b0c`（10.5:1），全面满足 WCAG AA/AAA！）
      - `queue-paused` / `queue-unverified`（有草稿入队）：采用队列蓝靛实心 + 状态条琥珀圆点明示队列已暂停或状态待确认
    - `aria-label`：三态严格分离——`active` 为 `copy.queueAdd`（加入队列，将自动执行）；`paused` 为 `composerSendStateCopy[locale].queueAddPaused`（加入队列（队列已暂停））；`unverified` 为 `composerSendStateCopy[locale].queueAddUnverified`（加入队列（状态待确认））。`title` 同步使用上述标签并在支持切换时附快捷键提示 `runningTitle`
  - `queue-steer`（有草稿可追加）：
    - `data-kind="send"`、`data-send-state="queue"`、`data-send-mode="steer"`
    - 图标：`CornerDownRight`（18px，表达切入当前轮次）
    - 颜色：深青实心（浅色 `#0f766e` + `#ffffff`（5.4:1），暗色 `#2dd4bf` + `#0b1615`（10.7:1），高对比度浅色 `#115e59` + `#ffffff`（7.6:1），暗色 `#5eead4` + `#0b0b0c`（13.4:1），让「排队」「追加」「直发」三者一眼可辨！）
    - `aria-label`：保留 `copy.steer`；`title` 保留快捷键提示 `runningTitle`（反向排队标签同步消费三态暂停证据）
  - `queue-paused`（草稿空 + `showResumePrimary`）：
    - 保持 P31 琥珀 `data-kind="resume"`、`Play` 图标、`aria-label={resumeLabel}` 与 800ms 冷却环。
  - `queue-empty-running`（草稿空 + `stopping`）：
    - 保持 `data-kind="stop"`、`Square` 图标、`aria-label={stopLabel}`，允许随时停止。
- **状态微条**：
  - `queue-auto`：蓝色圆点 + 一行短说明（运行中入队 / 压缩中入队 / 空闲串行积压 / 仅快捷键入队），反向动作可用时以紧凑副标签显示快捷键。
  - `queue-paused`：琥珀圆点 + 显式主语短说明（四语均明确被暂停的是队列消息，如日文「キュー一時停止 · キューに追加したメッセージは再開するまで送信されません」）。仅在动作确实入队或展示恢复入口时出现：**空闲非串行会话键入后切回 `ready-direct` 直发；运行中偏好 `steer` 时空稿显示 `queue-empty-running` 预告追加到当前轮并附注队列已暂停，键入后切入 `queue-steer`**。
  - `queue-unverified`：琥珀圆点 + 短说明「队列状态待确认 · 发送后加入队列，执行状态待重读确认」，绝不回退为“Queue active”或“将自动执行”。
  - `queue-steer`：青色圆点 + 短说明「本轮运行中 · 发送后追加到当前轮次」，反向可用时副标同步注明暂停或待确认状态。
  - `queue-empty-running`：运行中/压缩中为脉冲圆点、空闲串行积压为静止圆点，按实际首选或唯一可用动作如实说明。
- **输入胶囊微调**：`data-send-state="queue"` 时保持干净边界，不抢夺编辑区视觉焦点。

### 2.3 态 3：`in-progress`（进行中）

- **判定条件**：存在正在推进的异步阶段。
- **子态与优先级**：
  1. `stopping`：正在停止当前轮次（`cancelling === true`）
  2. `resuming-queue`：正在恢复待发队列（`resumingQueue === true`）
  3. `flushing-settings`：发送前正在应用模型/推理强度草稿设置（`waitingForSettings === true`）
  4. `sending`：已提交发送/入队/追加，或托管直发分离路径在途（`submitted === true` 或 `inFlightSend === true`）；当正文消息行已呈现同请求在途回执（`sendReceiptInTranscript === true`）时，输入区文字微条退让隐藏，保持编辑区可继续输入下一句并在 300ms 后由禁用发送按钮承接旋转反馈
  5. `uploading`：附件正在上传（`hasUploadingAttachments === true`）
  6. `verifying-busy`：状态机围栏 `busy`（读取繁忙，等待重新核验）
  7. `waiting-stream`：状态机 `waitingForStream === true`（已核验，等待实时流配对）
  8. `verifying`：状态机 `unverified`、或 `settingsOnlyBlocked`、或 `checkingFollowUp`、或在线但 `!directSendReady`
- **进度与 300ms 延迟规则（U44）与按钮可点击守卫（F4a）**：
  - `stopping`、`uploading` 与 `flushing-settings`：明确属于可见阶段，立即显示对应状态微条（`uploading` 按完成后实际动作区分直发 / 入队 / 追加 / 暂不可跟进；`stopping` 按钮已有 `aria-busy="true"`）。
  - `sending`、`resuming-queue`、`verifying`（含 `settingsOnlyBlocked`）、`verifying-busy`、`waiting-stream`：**严格经过 300ms `useDelayedBusy` 统一门限**！300ms 内完成则状态微条与主按钮全程静默零闪烁；达到 300ms 时状态微条与禁用主按钮（`aria-busy="true"` + `LoaderCircle`）同帧显形。
  - **获准本地面板命令不受被动核验锁死（F4a）**：`settingsOnlyBlocked` 或 `checkingFollowUp` 期间，若当前草稿是已获准的本地面板快捷命令（如 `/model`、`/effort`、`/goal`，且不在 `compacting` 或 `readOnlyTerminalWait` 阻断内），判定归属 `ready / ready-command`，且被动核验进度**仅附加在本身已不可提交的按钮上**，确保 0ms、299ms、300ms、301ms 及完成后鼠标点击与 Enter 均可打开面板。
- **主按钮**：
  - `stopping`：`data-kind="stop"`，`aria-busy="true"`，禁用，显示旋转 `LoaderCircle`；运行中若停止可用，不锁死可用停止按钮。
  - `resuming-queue`：`data-kind="resume"`，300ms 后 `aria-busy="true"`，显示旋转 `LoaderCircle`。
  - 其余子态（除 `uploading` 保留附件卡进度与运行中 `separateStop` 独立停止按钮外）：`data-kind="send"`、`data-send-state="in-progress"`，禁用，与状态微条同步在 300ms 后显示 `aria-busy="true"` 与旋转 `LoaderCircle`。
- **动效**：`LoaderCircle` 旋转遵循 `motion-safe:animate-spin`（`prefers-reduced-motion: reduce` 静止显示图标不旋转）。

### 2.4 态 4：`blocked`（禁止发送 / 受阻）

- **判定条件**：无法直接发送、无法排队/追加、且非瞬态进行中。
- **原因族全表与恢复路径**：

| 子态 (`substate`) | 来源判定 | 恢复路径 | 是否渲染微条 / 去重规则 |
| --- | --- | --- | --- |
| `unlisted` | 状态机 `phase === "unlisted"` | 回到会话列表重新打开或刷新目录 | 渲染（红/警告中性色） |
| `workspace` | 状态机 `phase === "workspace"` | 等待工作区重新核验或刷新会话 | 渲染（琥珀色） |
| `authority` | 状态机 `phase === "authority"` | 重新核验访问权限后恢复 | 渲染（琥珀色） |
| `inconsistent` | 状态机 `phase === "inconsistent"` | 刷新会话以重新核对状态 | 渲染（琥珀色） |
| `disconnected` | 状态机 `phase === "disconnected"` 或 `!online` | 等待连接恢复（草稿保留、不自动重发） | 渲染（琥珀色；若 `connectionNoticeInToolbar` 或 `connectionStatusInBanner` 已单独展示断连原因，则仅保留精简提示避免长文重复） |
| `write-lock` | `writeLockLabel` 非空或 `display.writerRestart` | 由既有写入锁/重启卡引导 | **静默去重**（主按钮位已由 `ComposerPrimaryStatus` 呈现） |
| `degraded` | `degradedWriteBlocked` | 由既有 `SessionDegradationSlot` 引导 | **静默去重**（降级槽位已完整展示） |
| `provider-disabled` | `providerDisabled` | 在设置中启用或保持只读 | 渲染（中性灰，绝不暴露原始 reason code） |
| `external-owner` | `live.ownershipReason`/`live.reason` 为外部占用或 `display.continuation === "busy"` | 退出原客户端后自动恢复 | 渲染（中性灰，简明短句；不重复已弃用的 `busyHint` 长句或带 Agent 字面量） |
| `waiting-interaction` | `live.status` 为 `awaiting-approval`/`waiting-approval`/`waiting-input` 或存在 `approvals`/`questions` | 处理上方待审批或提问 | 若 `terminalInteraction` 浮动提示已显示则**静默去重**；否则渲染（琥珀色） |
| `compacting-no-queue` | `live.activity === "compacting"` 且不可入队 | 等待上下文整理完成 | 渲染（中性灰） |
| `running-no-queue` | 运行中且宿主未授予 `queue-add`/`steer` 能力 | 等待本轮结束或点击停止 | 渲染（中性灰；主按钮可停时保留 `■ 停止`） |
| `queue-draft-unsupported` | 需要排队（运行/压缩/积压）但草稿不满足入队要求（如队列仅支持纯文字而草稿含附件/引用） | 移除不兼容内容或等本轮结束后直接发送 | 渲染（琥珀色） |
| `queue-unavailable` | 存在 `queueHeld` 或运行中且宿主 `queue-add` 不可用 | 等待待发队列排空或本轮结束 | 渲染（中性灰） |
| `access-denied` | 未获批 / 协议非 v2 / 控制未启用 / 无发送权限 | 依具体子因在权限设置或升级后恢复 | 渲染（中性灰） |
| `draft-attachment-failed` | 存在上传失败的附件 | 点击附件上的重试或移除 | 渲染（红色错误态） |
| `draft-resource-invalid` | 存在失效的工作区引用或不可引用历史引用 | 移除失效引用后重选 | **去重**：`ComposerFloatingNotices` 已有 `resourceRemoved` 时不重复渲染；失效历史引用时由状态微条渲染 |
| `draft-capability-blocked` | `draftReason` 非空（当前执行器不支持草稿里的附件/引用/目标） | 移除受限内容或等恢复支持 | 渲染（琥珀色，复用 `sessionReason` 译文） |
| `draft-too-long` | 草稿与历史引用组合后超出 `sessionMessageFits`（含 16 KiB 路由 16,000 字符上限）或 `referencesWithinBudget` 上限 | 精简消息或移除部分引用后发送 | 渲染（红色错误态） |
| `draft-occupied` | 当前草稿正在来源交接占用中 | 等待处理结束或编辑新内容 | 渲染（中性灰） |
| `outcome-blocked` | `blocksOutcome("send")` | 等待宿主确认结果 | **静默去重**（遵循 U118：不渲染「结果未确认」文字） |
| `other-busy` | `busy && !submitted && !settingsOnlyBlocked` | 等待当前互斥操作完成 | 渲染（中性灰，300ms 延迟） |
| `read-only` | 状态机 `denied`（含 `terminal-watch`、`codex-desktop-ipc-unavailable`、`view-only`、其他已知/未知拒绝原因） | 查看原因；若为跟随不可用等待自动重连 | 若 `SessionReadOnly` 替换了输入框则不挂载；否则渲染（中性灰，优先使用 `sessionReason` 译文，过滤原始 reason code） |

- **主按钮**：
  - `data-send-state="blocked"`（当非 `stop` / 非 `writeLockLabel` 时 `data-kind="send"`、`disabled`）
  - 保留 `aria-label={t.send}` 兼容既有测试与读屏
  - 视觉：遵循 U273 实心禁用态（`opacity: 1`），与空草稿禁用通过状态微条与容器 `data-send-state="blocked"` 清晰区分，同时给禁用按钮外层 `span[data-slot="composer-primary-action-shell"]` 赋予 `title={statusSummary}`，让鼠标悬停在禁用的发送按钮上也能直接看到「为什么不能发」！

---

## 3. 状态间转换与安全守卫

```mermaid
stateDiagram-v2
    [*] --> in_progress : 打开会话 / phase=unverified
    in_progress --> ready : phase=allowed & 空闲
    in_progress --> queue : phase=denied(running/compacting) & 支持入队或追加
    in_progress --> blocked : phase=fence/disconnected/denied(无队列)

    ready --> in_progress : 点击发送 / waitingForSettings / submitted / 附件上传中
    ready --> queue : 外部触发运行或串行队列非空
    ready --> blocked : 围栏失效 / 断连 / 外部占用 / 草稿超长或附件失败

    queue --> in_progress : 提交入队或追加 / 点击停止 / 点击恢复队列
    queue --> ready : 本轮结束且队列排空 & phase=allowed
    queue --> blocked : 断连 / 围栏失效 / 草稿含不支持入队的附件

    blocked --> in_progress : 恢复连接开始核验 / 刷新重试 / 附件重新上传
    blocked --> ready : 围栏解除 & phase=allowed（保留草稿，绝不自动重发）
    blocked --> queue : 围栏解除且当前轮运行中支持排队

    in_progress --> ready : 发送已受理或未派发保稿 & phase=allowed
    in_progress --> queue : 停止后进入暂停队列（800ms 冷却守卫）
    in_progress --> blocked : 提交期间断连或遭围栏拒绝
```

### 关键转换守卫

1. **断连 / 围栏恢复绝不自动重发**：`blocked(disconnected | workspace | authority | inconsistent)` → `ready` 时，完整保留用户输入与附件，按钮恢复高亮，必须由用户显式再次点击发送或按 Enter。
2. **停止 → 恢复队列 800ms 冷却**：`queue/in-progress(stopping)` → `queue(queue-paused, showResumePrimary)` 保持现有 P31 800ms 冷却环，防止误触。
3. **300ms 抗闪屏**：`ready` → `in-progress(sending | verifying)` 在 300ms 内完成时不触发转圈与文字抖动。
4. **草稿输入实时响应（含两类暂停例外）**：
   - 在运行中 `queue(queue-empty-running)` 下，键入有效字符后主按钮与状态条同步从 `■ Stop` 切换为当前真实首选动作（`queue-add` 或 `steer`；若主动作受限仅反向键可用则如实保持快捷键提示）；删除草稿后回切。
   - 在空闲暂停 `queue(queue-paused, showResumePrimary)` 下，**非串行会话**键入后切回 `ready(ready-direct)` 走直发（旧队列保持暂停），**串行会话**键入后切入 `queue(queue-paused)` 走 `queue-add`；**运行中偏好 `steer` 且队列暂停**时，空稿即预告追加到当前轮（附注队列已暂停），键入后切入 `queue(queue-steer)` 走 `steer`，反向快捷键才走暂停队列 `queue-add`。

---

## 4. 四语言文案表（`zh-CN` / `zh-Hant` / `en-US` / `ja-JP`）

> 全部新增短文案遵守 `ui-terminology.md`：无段尾句号、普通界面不用「主机」、四语术语对齐。

| 键名 (`key`) | `zh-CN`（简体中文） | `zh-Hant`（繁體中文 / zh-TW） | `en-US`（English） | `ja-JP`（日本語） |
| --- | --- | --- | --- | --- |
| `queueAuto` | 本轮运行中 · 发送后加入队列，结束后自动执行 | 本輪執行中 · 傳送後加入佇列，結束後自動執行 | Turn running · Sends to queue and runs next | 実行中 · 送信するとキューに入り、終了後に自動実行 |
| `queueAutoCount` | 本轮运行中 · 发送后加入队列（已有 {n} 条待发） | 本輪執行中 · 傳送後加入佇列（已有 {n} 則待發） | Turn running · Sends to queue ({n} queued) | 実行中 · キューに追加（待機中 {n} 件） |
| `queueCompacting` | 正在整理上下文 · 发送后加入队列，完成后自动执行 | 正在整理上下文 · 傳送後加入佇列，完成後自動執行 | Compacting context · Sends to queue and runs next | コンテキスト圧縮中 · キューに入り、完了後に自動実行 |
| `queueHeldAuto` | 已有待发队列 · 发送后排在后面依次执行 | 已有待發佇列 · 傳送後排在後面依序執行 | Queue active · Sends to the back of the queue | キュー待機中 · 送信すると末尾に追加して順次実行 |
| `queuePausedDraft` | 队列已暂停 · 加入队列后需恢复队列才会发送 | 佇列已暫停 · 加入佇列後需恢復佇列才會傳送 | Queue paused · Queued messages wait until resumed | キュー一時停止 · キューに追加したメッセージは再開するまで送信されません |
| `queuePausedEmpty` | 队列已暂停 · 恢复后继续处理待发消息 | 佇列已暫停 · 恢復後繼續處理待發訊息 | Queue paused · Resume to continue queued messages | キュー一時停止 · 再開すると待機中のメッセージを続行します |
| `queueAddPaused` | 加入队列（队列已暂停） | 加入佇列（佇列已暫停） | Add to paused queue | 一時停止中のキューに追加 |
| `queueAddUnverified` | 加入队列（状态待确认） | 加入佇列（狀態待確認） | Add to queue (status unconfirmed) | キューに追加（状態未確認） |
| `queueUnverifiedDraft` | 队列状态待确认 · 发送后加入队列，执行状态待重读确认 | 佇列狀態待確認 · 傳送後加入佇列，執行狀態待重讀確認 | Queue status unconfirmed · Sends to queue, execution pending refresh | キュー状態未確認 · キューに追加（実行状態は再確認待ち） |
| `queueUnverifiedEmpty` | 队列状态待确认 · 输入内容可加入队列，执行状态待重读确认 | 佇列狀態待確認 · 輸入內容可加入佇列，執行狀態待重讀確認 | Queue status unconfirmed · Type to queue, execution pending refresh | キュー状態未確認 · 入力するとキューに追加（実行状態は再確認待ち） |
| `queueSteer` | 本轮运行中 · 发送后追加到当前轮次 | 本輪執行中 · 傳送後追加到目前輪次 | Turn running · Sends directly into this turn | 実行中 · 現在のターンに追加送信します |
| `queueEmptyQueue` | 本轮运行中 · 输入内容可加入队列 | 本輪執行中 · 輸入內容可加入佇列 | Turn running · Type to queue a follow-up | 実行中 · 入力するとキューに追加できます |
| `queueEmptyHeld` | 已有待发队列 · 输入内容可排在后面依次执行 | 已有待發佇列 · 輸入內容可排在後面依序執行 | Queue active · Type to add to the back of the queue | キュー待機中 · 入力すると末尾に追加して順次実行できます |
| `queueEmptyCompacting` | 正在整理上下文 · 输入内容可加入队列 | 正在整理上下文 · 輸入內容可加入佇列 | Compacting context · Type to queue a follow-up | コンテキスト圧縮中 · 入力するとキューに追加できます |
| `queueEmptySteer` | 本轮运行中 · 输入内容可追加到当前轮次 | 本輪執行中 · 輸入內容可追加到目前輪次 | Turn running · Type to add to this turn | 実行中 · 入力すると現在のターンに追加できます |
| `queueEmptySteerPaused` | 本轮运行中 · 输入内容可追加到当前轮次（队列已暂停） | 本輪執行中 · 輸入內容可追加到目前輪次（佇列已暫停） | Turn running · Type to add to this turn (queue paused) | 実行中 · 入力すると現在のターンに追加できます（キューは一時停止中） |
| `queueCompactingAlternate` | 正在整理上下文 · 暂不可追加，按 {shortcut} 可加入队列 | 正在整理上下文 · 暫無法追加，按 {shortcut} 可加入佇列 | Compacting context · Steer unavailable, press {shortcut} to queue | コンテキスト圧縮中 · 追加送信不可、{shortcut} でキューに追加 |
| `queueCompactingAlternatePaused` | 正在整理上下文 · 暂不可追加，按 {shortcut} 加入已暂停队列（需恢复才发送） | 正在整理上下文 · 暫無法追加，按 {shortcut} 加入已暫停佇列（需恢復才傳送） | Compacting context · Steer unavailable, press {shortcut} to add to paused queue | コンテキスト圧縮中 · 追加送信不可、{shortcut} で一時停止中のキューに追加（再開待ち） |
| `queueCompactingAlternateUnverified` | 正在整理上下文 · 暂不可追加，按 {shortcut} 可加入队列（状态待确认） | 正在整理上下文 · 暫無法追加，按 {shortcut} 可加入佇列（狀態待確認） | Compacting context · Steer unavailable, press {shortcut} to queue (status unconfirmed) | コンテキスト圧縮中 · 追加送信不可、{shortcut} でキューに追加（状態未確認） |
| `queueSteerUnavailableAlternate` | 本轮运行中 · 暂不可追加，按 {shortcut} 可加入队列 | 本輪執行中 · 暫無法追加，按 {shortcut} 可加入佇列 | Turn running · Steer unavailable, press {shortcut} to queue | 実行中 · 追加送信不可、{shortcut} でキューに追加 |
| `queueSteerUnavailableAlternatePaused` | 本轮运行中 · 暂不可追加，按 {shortcut} 加入已暂停队列（需恢复才发送） | 本輪執行中 · 暫無法追加，按 {shortcut} 加入已暫停佇列（需恢復才傳送） | Turn running · Steer unavailable, press {shortcut} to add to paused queue | 実行中 · 追加送信不可、{shortcut} で一時停止中のキューに追加（再開待ち） |
| `queueSteerUnavailableAlternateUnverified` | 本轮运行中 · 暂不可追加，按 {shortcut} 可加入队列（状态待确认） | 本輪執行中 · 暫無法追加，按 {shortcut} 可加入佇列（狀態待確認） | Turn running · Steer unavailable, press {shortcut} to queue (status unconfirmed) | 実行中 · 追加送信不可、{shortcut} でキューに追加（状態未確認） |
| `queueQueueUnavailableAlternateSteer` | 本轮运行中 · 暂不可排队，按 {shortcut} 可追加到当前轮次 | 本輪執行中 · 暫無法排隊，按 {shortcut} 可追加到目前輪次 | Turn running · Queueing unavailable, press {shortcut} to add to this turn | 実行中 · キュー追加不可、{shortcut} で現在のターンに追加 |
| `shortcutAlternate` | `{shortcut} {action}` | `{shortcut} {action}` | `{shortcut} {action}` | `{shortcut} {action}` |
| `shortQueue` | 加入队列 | 加入佇列 | Queue | キューに追加 |
| `shortQueuePaused` | 加入暂停队列 | 加入暫停佇列 | Queue (paused) | 一時停止中キューへ |
| `shortQueueUnverified` | 加入队列（待确认） | 加入佇列（待確認） | Queue (unconfirmed) | キュー追加（未確認） |
| `shortSteer` | 追加到本轮 | 追加到本輪 | Steer | 本ターンに追加 |
| `progressSending` | 正在发送… | 正在傳送… | Sending… | 送信中… |
| `progressQueueing` | 正在加入队列… | 正在加入佇列… | Adding to queue… | キューに追加中… |
| `progressSteering` | 正在追加到当前轮次… | 正在追加到目前輪次… | Adding to current turn… | 現在のターンに追加中… |
| `progressSettings` | 正在应用会话设置… | 正在套用對話設定… | Applying session settings… | 会話設定を適用中… |
| `progressSettingsWait` | 正在保存设置，完成后即可发送 | 正在儲存設定，完成後即可傳送 | Saving settings · Ready to send when done | 設定を保存中 · 完了後に送信できます |
| `progressUploading` | 附件上传中，完成后即可发送 | 附件上傳中，完成後即可傳送 | Uploading attachments · Ready to send when done | 添付ファイルをアップロード中 · 完了後に送信できます |
| `progressUploadingQueue` | 附件上传中，完成后可加入队列 | 附件上傳中，完成後可加入佇列 | Uploading attachments · Ready to queue when done | 添付ファイルをアップロード中 · 完了後にキュー追加できます |
| `progressUploadingSteer` | 附件上传中，完成后可追加到当前轮次 | 附件上傳中，完成後可追加到目前輪次 | Uploading attachments · Ready to add to this turn when done | 添付ファイルをアップロード中 · 完了後に現在のターンに追加できます |
| `progressUploadingPending` | 附件上传中… | 附件上傳中… | Uploading attachments… | 添付ファイルをアップロード中… |
| `progressStopping` | 正在停止当前轮次… | 正在停止目前輪次… | Stopping current turn… | 現在のターンを停止中… |
| `progressResumingQueue` | 正在恢复待发队列… | 正在恢復待發佇列… | Resuming queue… | キューを再開中… |
| `progressVerifying` | 正在核验会话状态… | 正在核驗對話狀態… | Verifying session state… | 会話の状態を確認中… |
| `progressVerifyingBusy` | 会话状态正忙，正在重新核验… | 對話狀態忙碌中，正在重新核驗… | Session busy · Re-verifying state… | 会話の状態を再確認しています… |
| `progressWaitingStream` | 已核验，正在等待实时连接同步… | 已核驗，正在等待即時連線同步… | Verified · Waiting for live connection… | 確認済み · リアルタイム接続の同期待ち… |
| `blockedUnlisted` | 当前会话已不在列表中，暂不可发送 | 目前對話已不在列表中，暫無法傳送 | Session is no longer listed · Sending unavailable | この会話は一覧にないため送信できません |
| `blockedWorkspace` | 会话工作区已变更，正在重新确认 | 工作區已變更，正在重新確認 | Workspace changed · Waiting for session state to update | ワークスペースが変更されました · 状態の更新後に送信できます |
| `blockedAuthority` | 访问权限已变更，等待权限同步后才能发送 | 存取權限已變更，等待權限同步後才能傳送 | Access changed · Waiting for permissions to update | アクセス権限が変更されました · 権限の同期後に送信できます |
| `blockedInconsistent` | 会话状态出现冲突，请刷新会话后再发送 | 對話狀態出現衝突，請重新整理對話後再傳送 | Session state out of sync · Refresh the session to continue | 会話の状態に不整合があります · 会話を更新してください |
| `blockedDisconnected` | 连接已断开，草稿已保留，恢复后再发送 | 連線已中斷，草稿已保留，恢復後再傳送 | Disconnected · Draft kept until reconnected | 接続が切れました · 下書きは保持されます |
| `blockedExternalOwner` | 会话正在其他客户端中使用，其他客户端退出后可发送 | 對話正在其他客戶端中使用，其他客戶端結束後可傳送 | Open in another client · You can send once the other client closes | 他のクライアントで使用中 · 終了すると送信できます |
| `blockedWaitingInteraction` | 请先处理待审批或提问后再发送 | 請先處理待核准或提問後再傳送 | Handle the pending approval or question before sending | 保留中の承認または質問に対応してから送信してください |
| `blockedCompacting` | 正在整理上下文，完成后即可发送 | 正在整理上下文，完成後即可傳送 | Compacting context · Send once finished | コンテキスト圧縮中 · 完了後に送信できます |
| `blockedRunningNoQueue` | 当前轮次运行中，结束后才能发送 | 目前輪次執行中，結束後才能傳送 | Turn running · Send once it finishes | ターン実行中 · 終了後に送信できます |
| `blockedQueueDraftUnsupported` | 当前草稿暂不支持加入队列，可调整内容或等本轮结束后发送 | 目前草稿暫不支援加入佇列，可調整內容或等本輪結束後傳送 | This draft cannot be queued · Edit it or send after this turn | この下書きはキューに追加できません · 修正するか終了後に送信してください |
| `blockedQueueUnavailable` | 当前暂不支持加入队列，请等候队列清空或本轮结束 | 目前暫不支援加入佇列，請等候佇列清空或本輪結束 | Queueing unavailable · Wait for queued messages or this turn to finish | キュー追加は利用できません · 待機中または現在のターンの完了をお待ちください |
| `blockedAccessUnapproved` | 等待批准访问后才能发送 | 等待核准存取後才能傳送 | Access approval needed before sending | アクセスの承認後に送信できます |
| `blockedAccessProtocol` | 连接协议版本不兼容，更新后才能发送 | 連線協定版本不相容，更新後才能傳送 | Incompatible protocol · Update before sending | 接続プロトコル非対応 · 更新後に送信できます |
| `blockedAccessDisabled` | 执行控制未启用，开启后才能发送 | 執行控制未啟用，開啟後才能傳送 | Execution control is disabled | 実行制御が無効です |
| `blockedAccessNoSend` | 当前访问缺少发送权限 | 目前存取缺少傳送權限 | This access does not allow sending | 現在のアクセスには送信権限がありません |
| `blockedProviderDisabled` | 当前会话仅可查看历史，暂不支持发送 | 目前對話僅可檢視歷史，暫不支援傳送 | History only · Sending is unavailable | 履歴の閲覧のみ · 送信は利用できません |
| `blockedTerminalWatch` | 终端连接当前为只读同步，暂不可从此输入区发送 | 終端連線目前為唯讀同步，暫無法從此輸入區傳送 | Terminal connection is view-only here | このターミナルは閲覧専用です |
| `blockedReadOnly` | 当前会话仅可查看，暂不可发送 | 目前對話僅可檢視，暫無法傳送 | View only · Sending is unavailable | 閲覧のみ · 送信は利用できません |
| `blockedAttachmentFailed` | 有附件上传失败，请重试或移除后再发送 | 有附件上傳失敗，請重試或移除後再傳送 | Attachment upload failed · Retry or remove to send | 添付ファイルのアップロードに失敗しました · 再試行か削除してください |
| `blockedResourceInvalid` | 部分引用已失效，请移除后再发送 | 部分引用已失效，請移除後再傳送 | Selected references are unavailable · Remove them to send | 一部の参照が無効です · 削除してから送信してください |
| `blockedDraftTooLong` | 消息内容超出当前长度限制，请精简后再发送 | 訊息內容超出目前長度限制，請精簡後再傳送 | Message exceeds the length limit · Shorten it to send | メッセージが長すぎます · 短くしてから送信してください |
| `blockedDraftOccupied` | 这条草稿正在处理中，请稍候 | 這則草稿正在處理中，請稍候 | This draft is already being processed | この下書きは処理中です |
| `blockedOtherBusy` | 正在处理其他操作，请稍候 | 正在處理其他操作，請稍候 | Another action is in progress | 別の操作を処理中です |
| `handoffTitle` | 发送并连接会话 | 傳送並連接對話 | Send and connect session | 送信して会話に接続 |

---

## 5. 空态与错误态规范

### 5.1 空态（Empty Draft）

1. **`ready` + 空草稿**：零状态条、按钮实心灰禁用、不给 `textarea` 添加 `aria-describedby`、不展示快捷键长句。
2. **`queue` + 运行中 + 空草稿**：主按钮保持「停止（`■`）」，状态条以极低干扰的中性/蓝调一行告知「本轮运行中 · 输入内容可加入队列 / 追加到当前轮次」，用户既知道随时可停，也知道无需等结束就能预先输入下一句。
3. **`queue` + 队列暂停 + 空草稿（P31）**：主按钮保持琥珀色 `▶ 恢复队列`（含 800ms 防误触环），状态条一行告知「队列已暂停 · 恢复后继续处理待发消息」（仅陈述暂停/恢复事实，不承诺输入即排队）。
4. **`blocked` + 空草稿**：即使草稿为空，**禁止原因依然明确显示**（例如断连、工作区变更、外部占用、只读、会话不在列表），让用户在输入之前就知道「现在能不能发、为什么不能发」。
5. **`in-progress` + 空草稿**：核验中（超 300ms）、停止中、恢复队列中如实显示当前阶段。

### 5.2 错误态（Error & Rejection）

1. **草稿级错误（红色 tone）**：附件上传失败（`draft-attachment-failed`）、消息超长（`draft-too-long`）使用高对比错误色（浅色 `text-red-700` / 暗色 `text-red-300`），且草稿内容完整保留，不丢失输入。
2. **状态机围栏 / 断连（琥珀 tone）**：`workspace`、`authority`、`inconsistent`、`disconnected` 使用注意色（浅色 `text-amber-800` / 暗色 `text-amber-300`），明确告知草稿安全及恢复条件。
3. **会话不在列表（红色/高警示 tone）**：`unlisted` 属于终态硬围栏，使用高警示视觉明确告知不可再发。
4. **未知/未注册原因码安全降级**：绝不向用户展示原始 `reason` 错误码（如 `antigravity-acp-disabled`、`stale-Claude-revision`），仅在存在已注册人类可读译文时展示，否则安全回退到类别通用文案（如 `blockedReadOnly`）。
5. **不重复叠错**：若 `SessionDegradationSlot`、`ComposerPrimaryStatus`（写入锁）、`SessionReadOnly`、`ComposerFloatingNotices`（终端交互、资源失效）已经呈现同一阻塞，本状态微条自动退让隐藏。

---

## 6. 视觉、对比度与无障碍标准

- **主按钮四态色彩对比度**：
  - `ready`（启用）：复用主题色自适应亮暗规则（`min(l, 0.58)` + `#ffffff`）
  - `queue`（`queue-add`）：亮 `#1d4ed8` + `#ffffff`（6.7:1）；暗 `#60a5fa` + `#0f172a`（7.6:1）；高对比亮 `#1e3a8a` + `#ffffff`（10.4:1）；高对比暗 `#93c5fd` + `#0b0b0c`（10.5:1）
  - `queue`（`steer`）：亮 `#0f766e` + `#ffffff`（5.4:1）；暗 `#2dd4bf` + `#0b1615`（10.7:1）；高对比亮 `#115e59` + `#ffffff`（7.6:1）；高对比暗 `#5eead4` + `#0b0b0c`（13.4:1）
  - `queue`（`resume` / P31）：完全保留现有琥珀与 800ms 冷却 token，不改动 `theme-contrast.test.ts` 已验规则
  - 禁用态（`ready-empty` / `blocked`）：保留 U273 实心禁用规则（`opacity: 1`）
- **状态微条语义与 ARIA**：
  - 容器：`data-slot="composer-send-state"`、`data-send-state`、`data-send-substate`、`data-tone="muted" | "info" | "teal" | "amber" | "red"`
  - 无障碍实时播报：使用 `aria-live="polite"` + `aria-atomic="true"`（注意不抢占页面既有单一 `role="status"` 区域，避免与 `DevinTurnNotice` / `SessionStatusSlot` / 附件状态冲突）
  - 禁用按钮外层壳体 `span[data-slot="composer-primary-action-shell"]` 在 `blocked` 态附带 `title={tooltip}`，保证悬停可读原因
- **减弱动效**：`@media (prefers-reduced-motion: reduce)` 关闭所有色彩过渡、脉动与旋转动画。
