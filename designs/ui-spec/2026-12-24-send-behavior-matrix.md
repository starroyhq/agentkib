# 发送行为文案与动作全维度枚举矩阵（Send Behavior Enumeration Matrix）

- **日期**：2026-12-24（四态终局轮 R3 · 任务卡 011）
- **分支**：`agy/send-four-states`（基线 `9ae15728b`，复审起点 `3050ebc6a`）
- **范围**：`@agentkib/session-ui` 共享输入区（桌面 Electron 与配对 Web 同源）的全部发送行为文案、按钮无障碍名/悬停提示、快捷键副标与实际触发动作对账
- **边界守则**：只读消费 `session-send-admission.ts`（0 改动），不修改后端调度、编排、发版流程或代理分支预算（`.github/scripts/session-ui-agent-branches.test.mjs` 上限维持 `64 文件 / 491 行`）
- **核心依据**：
  - 复审报告：`designs/reviews/2026-12-24-rev-1211.md`（R1 + R2 L117–181：F1a / F1b / F4a / S2）
  - 架构对照：`designs/architecture/2026-12-24-orca-reference-extraction.md`（§4 暂停与重开、二期 §5–§9 发送四态判据）
  - 既有四态设计：`designs/ui-spec/2026-12-24-send-four-states.md`

---

## 1. 判定顺序（与 Orca §9 推荐判定顺序对齐）

为了彻底终结“把允许排队推成用户会排队”“把在核验推成按钮一定不可用”“把旧快照丢弃推成未暂停”三类根因，本层严格按六级唯一顺序求值，并让状态微条、主按钮图标/禁用态/标签/悬停提示、以及键盘/鼠标入口消费同一事实源：

1. **操作对象（Draft Target）**：空稿 / 普通文本 / 获准本地面板快捷命令（`/model`、`/effort`、`/goal`）/ 带参斜杠命令 / 上传中或失败附件 / 失效或超预算引用 / 占用草稿。
2. **本端与宿主硬门禁（Admission & Access Gates）**：互斥硬覆盖（写入锁/降级/U118 结果未确认）→ 活跃用户动作（停止/恢复/刷设置/在途发送）→ 状态机权威阶段（`unlisted` / `waitingForStream` / `workspace` / `authority` / `inconsistent` / `disconnected` / `busy`）→ Provider 停用与草稿合法性 → 获准本地面板命令直通（仅在不被 `compacting` / `readOnlyTerminalWait` 阻断时）→ 瞬态设置保存与偏好读取。
3. **默认与反向实际可用动作（Primary & Alternate Action）**：区分空闲直发（`send`）、P31 空稿恢复（`queue-resume`）、以及跟进态下的 `(runningAction, alternateAction)` 与二者各自的真实可执行性（`runningReady` / `canFollowUp(alternateAction)`）。
4. **该动作是否受暂停与暂停证据新鲜度影响（Pause Impact & Freshness）**：仅当某动作实际落入队列（`queue-add`）或展示恢复队列入口时，才消费三态暂停证据 `QueuePauseEvidence = "active" | "paused" | "unverified"`；直发（`send`）与当前轮插话（`steer`）不受队列暂停阻断，绝不得承诺“重启/恢复前不发送”。
5. **文案、图标与进度（Copy, Icon & U44 Timing）**：四语仅改变自然表达，绝不改变主语（被暂停的是队列而非全部发送）、触发时点或动作；U44 300ms 延迟进度仅附加在**本身已不可提交**的按钮上，绝不锁死已获准的本地面板动作或运行中可用的 `■ Stop`。
6. **回执归宿（Receipt & Draft Ownership）**：托管分离式直发由正文消息行承接发送回执时输入区文字微条退让；未确认结果遵循 U118 不新增重发按钮；断连/围栏解除后保稿且绝不自动重发。

---

## 2. 第三轮枚举维度

下表保留第三轮的 D1–D8 编号，供各格引用。队内复核在 §6 拆分无法从原坐标唯一推出的状态。

| 维度 | 名称 | 第三轮取值域 | 源码事实依据 |
| --- | --- | --- | --- |
| **D1** | **Provider 与队列拓扑** | 1. `claude-code`（`claude-managed`：非串行 `serial:false`、支持 `steer`、`stop-pauses-queue`、`detachDirect` 分离直发；及 `claude-follower` 终端跟随）<br>2. `codex`（`codex-managed`：非串行 `serial:false`、`automatic:true`、支持 `steer`、`stop-pauses-queue`、`ownerHandoff`/`workspaceResume`；及 `codex-follower` 跟随/IPC 不可用）<br>3. `deepseek-harness`（`plugin-bridge`：非串行 `serial:false`、支持 `steer`、含 `dsh-observed` / `dsh-native-status-unknown`）<br>4. `devin`（`devin-print`：串行 `serial:true`、无 `steer`、队列积压/暂停触发 `queueHeld`、队列纯文本/受限附件校验）<br>5. `antigravity`（`acp-managed`：串行 `serial:true`、无 `steer`、队列积压/暂停触发 `queueHeld`、无工作区资源）<br>6. `legacy-or-degraded`（老宿主缺 `stop-pauses-queue` / `queue-list` / `queue-add` / `steer`，或 `basic` / `SessionReadOnly` 只读替代面） | `packages/runtime-protocol/src/session-providers.ts:265-437`、`packages/session-ui/src/agents/session-queue.ts:46-93`、`packages/session-ui/src/agents/{claude-code,codex,deepseek-harness}/queue-panel.ts` |
| **D2** | **会话轮次与准入阶段** | 1. `idle-allowed`（空闲可直发，含普通直发与 `ownerHandoff`/`workspaceResume` 接管就绪）<br>2. `running`（`live.status === "running"` 或 `serialTurn.kind === "running" \| "starting"`）<br>3. `compacting`（`live.activity === "compacting"`，`send` 与 `steer` 均被阻断，仅 `queue-add` 可用）<br>4. `in-progress`（8 子态：`stopping`、`resuming-queue`、`flushing-settings`、`sending`（普通提交 / 分离直发无回执 / 分离直发正文已有回执）、`uploading`、`verifying`（`unverified` / `settingsOnlyBlocked` / `checkingFollowUp`）、`verifying-busy`、`waiting-stream`；叠加 **U44 时间窗：`0–299ms` 静默 vs `≥300ms` 显形**）<br>5. `blocked`（23 子态：5 状态机围栏 `unlisted`/`workspace`/`authority`/`inconsistent`/`disconnected`、3 退让覆盖 `write-lock`/`degraded`/`outcome-blocked`、权限 `access-denied`、外部占用 `external-owner`、待审批/提问 `waiting-interaction`、停用 `provider-disabled`、运行/压缩无队列 `running-no-queue`/`compacting-no-queue`、队列不可用/草稿不兼容 `queue-unavailable`/`queue-draft-unsupported`、草稿错误 5 态 `draft-attachment-failed`/`draft-resource-invalid`/`draft-capability-blocked`/`draft-too-long`/`draft-occupied`、`other-busy`、`read-only`） | `session-send-admission.ts:165-172`、`composer-send-state.ts:15-58,295-685`、`session-composer.tsx:926-982` |
| **D3** | **暂停态与暂停证据新鲜度** | 1. `unpaused-empty`（`queuePauseState="active"`，无积压）<br>2. `unpaused-backlog`（`queuePauseState="active"`，有未派积压：串行触发 `queueHeld=true`；非串行托管 Claude 走 `send({allowQueue:true})` 宿主回执 `status:"queued"`）<br>3. `paused-confirmed`（`queuePauseState="paused"`：新鲜无错快照 `paused \|\| requiresResume`，或独立 `latestSessionSchedule.paused===true && reason!=="released"`；覆盖 `user-paused` / `cancelled` / `usage-limit`（含/不含 `continueAt`） / `scheduled-input-unconfirmed`；叠加 `stop-pauses-queue` 的 P31 恢复按钮及 **800ms 冷却中 / 冷却结束**）<br>4. `paused-stale-loading`（`queuePauseState="unverified"`：无独立新鲜 `schedule` 确认，且已读队列重读挂起 `!activeSnapshot.fresh && Boolean(activeSnapshot.queue)`）<br>5. `paused-read-failed`（`queuePauseState="unverified"`：无独立新鲜 `schedule` 确认，且队列读取失败/受阻 `Boolean(activeSnapshot.error)`）<br>6. `released-confirmed`（`queuePauseState="active"`：新鲜无错快照 `paused===false && !requiresResume`，或 `schedule.paused===false` / `schedule.reason==="released"`） | `inline-queue-state.ts:17-25,118-167,300-385`、`inline-composer-state.ts:189-215`、`dsh-queue.tsx:224-393`、`packages/backend/src/sessions/queue-personal-send.ts:131-180` |
| **D4** | **提交 / 跟进偏好** | 1. `direct`（无需跟进态，直发 `send`；跟进偏好不接管主动作）<br>2. `queue`（运行中默认 `queue-add`，反向 `steer`（若提供方支持））<br>3. `steer`（运行中默认 `steer`，反向 `queue-add`（若提供方支持）；压缩中 `steer` 不可用仅反向键可入队）<br>4. `loading`（支持 `steer` 的会话正在读取偏好 `followUpPreference === undefined` → `checkingFollowUp=true`） | `send-while-running.ts:1-21`、`session-composer.tsx:948-968` |
| **D5** | **草稿形态与操作对象** | 1. `empty`（空文本、无附件、无资源、无历史引用）<br>2. `plain-text`（合法普通文本）<br>3. `local-panel-command`（获准裸本地面板命令 `/model`、`/effort`、`/goal`，在 `settingsOnlyBlocked` 期间仍可执行，在 `compacting`/`readOnlyTerminalWait` 期间不可执行）<br>4. `slash-action-command`（带参斜杠命令、宿主动作命令或受拒斜杠命令如 `/clear`）<br>5. `attachments-uploading`（存在上传中附件）<br>6. `attachments-failed`（存在上传失败附件）<br>7. `attachments-or-refs-valid`（已完成附件、工作区资源或历史引用；含串行队列不支持附件/引用、仅有资源无正文 `resourceNeedsMessage`）<br>8. `draft-invalid`（超长 `draft-too-long` 含 16 KiB 路由 16,000 字符与引用组合预算、失效引用 `draft-resource-invalid`、能力受限 `draft-capability-blocked`、来源占用 `draft-occupied`） | `session-composer.tsx:557-745`、`inline-composer-state.ts:238-252`、`session-queue-attachments.ts:6-27`、`session-commands.ts:165-176` |
| **D6** | **动作入口与端面** | 1. `enter-desktop`（细指针 `(pointer: fine)` 裸 `Enter` → `requestSubmit()`；拦截：IME 组合期 / `keyCode===229` / 斜杠菜单 / `event.repeat` / `Shift+Enter` / `Alt+Enter` / `disabled` / `!canSubmitFromKeyboard()`）<br>2. `enter-coarse`（粗指针触屏 `(pointer: coarse)` 裸 `Enter` → 换行，不提交）<br>3. `mouse-primary`（鼠标/触屏点击主按钮：`kind="send"` 走 `form.onSubmit`，受 `disabled \|\| loading` 约束；`kind="stop"` 走 `control("stop")`；`kind="resume"` 走 `resumeQueue()` 受 800ms 冷却与 `pauseGeneration` 约束）<br>4. `alternate-shortcut`（`⌘Enter` macOS / `Ctrl+Enter` Win/Linux → `handleComposerEditorKeyDown`，在 `followUp \|\| serialQueue` 且非组合/非 repeat 且 `canFollowUp(alternateAction)` 时执行 `send(alternateAction)`）<br>5. `promise-carriers`（状态微条 `aria-live="polite"` + 副标 `hint` + 主按钮 `aria-label` / `title` / 图标 SVG + 禁用外层壳体 `disabledTitle`；跨 `desktop` 与配对 `web` 端面） | `session-composer-input.tsx:64-92,202-209,289-488`、`inline-composer-parts.tsx:66-92,265-316`、`session-composer.tsx:1150-1275` |
| **D7** | **语言（Locale）** | 1. `zh-CN`（简体中文）<br>2. `zh-Hant`（繁體中文 / zh-TW）<br>3. `en-US`（English）<br>4. `ja-JP`（日本語）<br>**跨语语义不变量**：四语只改表达，不改主语（暂停对象为队列）、不改发送时机、不改动作归属、不加段尾句号、不用「主机/主機」、不暗示自动代发 | `composer-send-state-copy.ts`、`session-copy.ts`、`session-agent-copy.ts`、`docs/development/ui-terminology.md` |
| **D8** | **权限与宿主能力门控** | 1. `full-with-send`（`approved` + v2 + `experimentalEnabled` + `full` + `advancedControl` + `device.send:true`）<br>2. `full-no-send`（`full` + `advancedControl:true` + `device.send:false` → 空闲串行不得误报运行中）<br>3. `limited-with-send`（受限访问 + `device.send:true` + `!advancedControl` → 无队列/插话）<br>4. `access-denied-subreasons`（未批准 / 协议非 v2 / 执行控制关闭 / 无发送权）<br>5. `per-feature-host-gates`（宿主独立开关 `queue-add` / `steer` / `queue-resume` / `stop-pauses-queue` / `queue-list` / `attachments` / `context` / `goal-set` 及 U118 `blocksOutcome`） | `session-composer-access.ts:9-55`、`session-queue.ts:115-219`、`session-turn-controls.ts:97-135`、`composer-send-state.ts:141-156` |

---

## 3. 逐格对账总表（现状承诺 vs 实际行为 vs 是否一致）

> 符号约定：**一致（保留）** = R2 头 `3050ebc6a` 已完全对齐，不动其语义；**不一致（本轮全修）** = R2 头存在偏差，标注编号 **M-01 ～ M-10**（含复审在册的 F1a / F1b / F4a 及枚举新抓出的 7 项隐藏错位），全部在本轮一次性闭环修复；**不可达** = 标注结构性拦截条件。
> 所有格默认覆盖 D7 全部四语（`zh-CN` / `zh-Hant` / `en-US` / `ja-JP`），涉及特定语言主语/措辞差异者单独标出。

### 3.1 就绪态与空闲队列交叉（`ready` × D1 × D3 × D5 × D6）

| 格号 | 维度坐标（D1/D2/D3/D4/D5/D6/D8） | R2 现状文案与入口承诺什么 | 实际行为是什么（含源码证据） | 是否一致 / 本轮处置 |
| --- | --- | --- | --- | --- |
| **C-01** | 任一托管 Provider · `idle-allowed` · `unpaused-empty` · `direct` · `empty` · Enter/鼠标/快捷键 | 状态微条静默隐藏；主按钮实心灰禁用 `ArrowUp`、`aria-label=t.send`、无 `aria-describedby` | `valid=false`，Enter/鼠标/快捷键均不触发任何请求（`session-composer.tsx:644,967,1232`） | **一致**（保留） |
| **C-02** | 任一托管 Provider · `idle-allowed` · `unpaused-empty` · `direct` · `plain-text` · Enter(细指针)/鼠标 | 状态微条静默；主按钮高亮 `ArrowUp`、`aria-label=t.send`；粗指针 Enter 换行、鼠标发送 | Enter(细指针) 与鼠标均调 `control("send")`（`session-composer.tsx:859,1234`、`session-composer-input.tsx:204`）；粗指针 Enter 仅换行（`session-composer-input.tsx:64-78`） | **一致**（保留） |
| **C-03** | 托管 `codex` · `idle-allowed` (`ownerHandoff` / `workspaceResume`) · `plain-text` · Enter/鼠标 | 状态微条静默；主按钮 `ArrowUp`、`title=handoffTitle`（发送并连接会话） | Enter/鼠标走 `control("send")`，携带 `workspaceResume` 确认或接管（`session-composer.tsx:157-170,795-808,1165`） | **一致**（保留） |
| **C-04** | 非串行托管 `claude-code` · `idle-allowed` · `unpaused-backlog` · `direct` · `empty → plain-text` · Enter/鼠标 | 空稿 `ready-empty`；输入后 `ready-direct`（按钮 `Send`，上方 `SessionSendQueue` 展示未暂停待发队列，不虚构直发不排队承诺） | 前端调 `control("send")` 携带 `allowQueue:true`（`session-control.ts:1163`）；宿主 `enqueuePersonalSend` 见未暂停待发项后回执 `status:"queued"`，旧新两项按序 pending、用户帧 0（`queue-personal-send.ts:131-180`） | **一致**（保留；S2 补同会话宿主对照回归） |
| **C-05** | 非串行托管 `claude-code` / `codex` / `deepseek-harness`（含 `stop-pauses-queue`）· `idle-allowed` · `paused-confirmed`（`user-paused`/`cancelled`）· `direct` · `empty` · Enter/鼠标/快捷键 | 状态微条琥珀 `queue-paused`：`queuePausedEmpty`（仅陈述「队列已暂停 · 恢复后继续处理待发消息」，四语无“输入排队”承诺）；主按钮 P31 琥珀 `▶ 恢复队列`（停后 800ms 冷却中禁用+进度环，冷却后启用） | 鼠标点击 `▶`（冷却后）调 `runSessionAction("queue-resume")`（`inline-queue-state.ts:246-277`、`queue-pause-generation.ts:169-185`）；冷却中点击/Enter/Space 零请求；空稿 Enter/快捷键均零请求 | **一致**（保留） |
| **C-06** | 非串行托管 `claude-code` / `codex` / `deepseek-harness` · `idle-allowed` · `paused-confirmed`（`user-paused`/`cancelled`）· `direct` · `empty → plain-text` · Enter/鼠标 | 键入首字即解除停止冷却并切回 `ready-direct`（`ArrowUp`、`t.send`、微条静默），不承诺新稿入队 | Enter/鼠标调 `control("send")`（`allowQueue:true`）；宿主 `claudePersonalSendQueuePolicy` 跳过手停/停后队列，立即发新帧 1 帧，旧队列仍 pending 且暂停保留（`claude-personal-send-queue-policy.ts:21-26`、`queue-personal-send.ts:154-161`） | **一致**（保留） |
| **C-07** | 串行 `devin` / `antigravity`（无 `stop-pauses-queue`）· `idle-allowed` · `unpaused-backlog`（`queueHeld=true`）· `queue` · **`empty`** · Enter/鼠标/快捷键 | **【R2 现状】**落入 `queue-empty-running` + 脉冲点 + **`queueEmptyQueue`（四语均称「本轮运行中 · 输入内容可加入队列」/ `"Turn running · ..."`）** | 实际会话**处于空闲（`followUp=false`）**，并无运行中轮次！空稿 Enter/鼠标/快捷键均为零请求；键入后才走 `queue-add`（`composer-send-state.ts:507-517` vs `489`） | **不一致（M-04 · 本轮修）**：空闲串行积压空稿改用 `queueEmptyHeld`（四语「已有待发队列 · 输入内容可排在后面依次执行」/ `"Queue active · Type to add to the back of the queue"`），`pulseDot:false` |
| **C-08** | 串行 `devin` / `antigravity` · `idle-allowed` · `unpaused-backlog`（`queueHeld=true`）· `queue` · `plain-text` · Enter/鼠标/快捷键 | `queue-auto`：`queueHeldAuto`（已有待发队列 · 排在后面依次执行）；主按钮 `ListPlus`、`aria-label=copy.queueAdd`（将自动执行） | Enter / 鼠标 / `⌘Enter`/`Ctrl+Enter`（因 `serialQueue=true`）均调 `runSessionAction("queue-add")`（`session-composer.tsx:966,1235`、`inline-composer-parts.tsx:79`） | **一致**（保留） |
| **C-09** | 串行 `devin` / `antigravity` · `idle-allowed` · `paused-confirmed`（`queueHeld=true`，无 `stop-pauses-queue`）· `queue` · `empty → plain-text` · Enter/鼠标/快捷键 | 空稿与有稿均为 `queue-paused`（琥珀）`queuePausedDraft`；有稿按钮 `ListPlus`、`aria-label=queueAddPaused`；**【R2 日文缺陷】**`ja-JP` `queuePausedDraft` 缺主语「再開するまで送信されません」 | 有稿 Enter / 鼠标 / `⌘Enter`/`Ctrl+Enter` 均调 `runSessionAction("queue-add")` 进入已暂停队列，待恢复后执行（`antigravity-composer.test.tsx:207-250`） | **不一致（M-01 子项 · 本轮修）**：补全四语 `queuePausedDraft` 显式主语（日文改为「キュー一時停止 · キューに追加したメッセージは再開するまで送信されません」，简繁补明「加入队列后」） |
| **C-10** | 串行 `devin` / `antigravity`（有 `stop-pauses-queue`）· `idle-allowed` · `paused-confirmed` · `queue` · `empty → plain-text` · Enter/鼠标 | 空稿 `showResumePrimary=true` 显示 `queuePausedEmpty` 与 P31 `▶ 恢复队列`；键入后 `queueHeld=true` 切入 `queue-paused`（`queuePausedDraft` + `queueAddPaused`） | 空稿点 `▶` 调 `queue-resume`；键入后 Enter/鼠标/快捷键调 `queue-add` 进入暂停队列 | **一致**（配合 M-01 日文主语同步修） |
| **C-11** | 串行 `devin` / `antigravity`（或任一有队列快照的 Provider）· `idle-allowed` / `running` · **`paused-stale-loading`（重读挂起）或 `paused-read-failed`（重读报错）**且无独立新鲜 `schedule` · `queue` · `empty` & `plain-text` · Enter/鼠标/快捷键 | **【R2 现状（F1b）】**`inline-composer-state.ts:191-200` 丢弃旧快照使 `queuePaused=false` → 按钮退回 **`Queue for automatic execution`（加入队列（将自动执行））**，状态条变为 **`Queue active`（已有待发队列 · 排在后面依次执行）**！ | 实际队列是否已恢复**完全未知**（可能仍暂停）；Enter/鼠标仍调 `runSessionAction("queue-add")`，但绝无证据保证自动执行（`dsh-queue.tsx:224-393`、`serial-session-queue.ts:784-836`） | **不一致（M-02 / F1b · P2 · 本轮修）**：引入三态 `QueuePauseEvidence = "active" \| "paused" \| "unverified"` 与子态 `queue-unverified`（琥珀）；按钮用 `queueAddUnverified`（加入队列（状态待确认）），状态条用 `queueUnverifiedDraft`/`queueUnverifiedEmpty`，绝不宣称自动执行或 `Queue active` |
| **C-12** | 串行 `devin` / `antigravity` · `idle-allowed` · `paused-read-failed` **但有独立新鲜 `schedule.paused===true`**（或 `released-confirmed`）· `queue` · `plain-text` | 若 `schedule.paused===true` 保持 `queue-paused` + `queueAddPaused`；若 `schedule.paused===false` 或 `released` 或新鲜重读回 `paused:false` 则恢复 `queue-auto` + `copy.queueAdd` | 独立新鲜 `schedule`（`latestSessionSchedule`）或新鲜无错读回提供明确权威证据，Enter/鼠标调 `queue-add` 语义与证据一致 | **一致**（正反对照在 F1b 测试中锁定） |

### 3.2 运行中与压缩中交叉（`running` / `compacting` × D1 × D3 × D4 × D5 × D6）

| 格号 | 维度坐标（D1/D2/D3/D4/D5/D6/D8） | R2 现状文案与入口承诺什么 | 实际行为是什么（含源码证据） | 是否一致 / 本轮处置 |
| --- | --- | --- | --- | --- |
| **C-13** | 可插话 Provider（`claude-code`/`codex`/`deepseek-harness`）· `running` · `unpaused-*` · `queue` · `empty` · Enter/鼠标(Stop) | `queue-empty-running`（info 脉冲点）：`queueEmptyQueue`（本轮运行中 · 输入内容可加入队列）；主按钮 `■ Stop` | 鼠标点 `■` 调 `control("stop")`；空稿 Enter/快捷键零请求；键入后 Enter 走 `queue-add` | **一致**（保留） |
| **C-14** | 可插话 Provider · `running` · `unpaused-*` · `queue` · `plain-text` · Enter/鼠标/快捷键 | `queue-auto`（info）：`queueAuto` / `queueAutoCount(n)` + 副标 `⌘Enter 追加到本轮`；主按钮 `ListPlus`、`aria-label=copy.queueAdd`、`title=runningTitle` | Enter/鼠标调 `runSessionAction("queue-add")`；`⌘Enter`/`Ctrl+Enter` 调 `runSessionAction("steer", { text, turnId })`（`session-composer.tsx:954-966,1235,1268`） | **一致**（保留） |
| **C-15** | 可插话 Provider · `running` · **`paused-confirmed`** · `queue` · `empty` · Enter/鼠标(Stop) | `queue-paused`（amber）：`queuePausedDraft`（**R2 日文缺主语**）；主按钮 `■ Stop` | 鼠标点 `■` 调 `control("stop")`；键入后 Enter 调 `queue-add` 入暂停队列 | **不一致（M-01 日文主语 · 本轮修）**：修复 `ja-JP` `queuePausedDraft` 补明主语为队列消息 |
| **C-16** | 可插话 Provider · `running` · **`paused-confirmed`** · `queue` · `plain-text` · Enter/鼠标/快捷键 | `queue-paused`（amber）：`queuePausedDraft`；按钮 `ListPlus`、`aria-label=queueAddPaused`、`title` 含 `(⌘Enter 追加到当前轮次)`；**【R2 缺失】状态微条遗漏 `hint: alternateHint`** | Enter/鼠标调 `queue-add` 入暂停队列（旧新均待恢复）；`⌘Enter`/`Ctrl+Enter` 调 `steer` 进当前轮 | **不一致（M-01 + M-09 · 本轮修）**：补全 `ja-JP` 主语并补齐状态条 `hint: alternateHint`（`⌘Enter 追加到本轮`），与按钮 `runningTitle` 对齐 |
| **C-17** | 可插话 Provider · `running` · `unpaused-*` · `steer` · `empty` · Enter/鼠标(Stop) | `queue-empty-running`（teal 脉冲点）：`queueEmptySteer`（本轮运行中 · 输入内容可追加到当前轮次）；主按钮 `■ Stop` | 鼠标点 `■` 调 `control("stop")`；键入后 Enter 调 `steer` | **一致**（保留） |
| **C-18** | 可插话 Provider · `running` · `unpaused-*` · `steer` · `plain-text` · Enter/鼠标/快捷键 | `queue-steer`（teal）：`queueSteer` + 副标 `⌘Enter 加入队列`；主按钮 `CornerDownRight`、`aria-label=copy.steer`、`title=runningTitle` | Enter/鼠标调 `runSessionAction("steer", { text, turnId })`；`⌘Enter`/`Ctrl+Enter` 调 `runSessionAction("queue-add")` | **一致**（保留） |
| **C-19** | 可插话 Provider（`claude-code`/`codex`/`deepseek-harness`）· `running` · **`paused-confirmed`** · **`steer`** · **`empty`** · Enter/鼠标(Stop) | **【R2 现状（F1a · P1）】**`composer-send-state.ts:501` 先命中 `queuePaused && queueAddGranted` → 显示 `queuePausedDraft`（日文「キュー一時停止 · 再開するまで送信されません」，`primaryMode:"queue-add"`），**完全隐藏了键入+Enter 会立即 `steer` 进当前轮的事实！** | 键入文字按 Enter 实际只调一次 `runSessionAction("steer")`，立即发给当前执行器（`priority="next"`），旧队列仍暂停；不恢复队列也会发送！ | **不一致（M-01 / F1a · P1 · 本轮修）**：空稿先按实际首选跟进动作求值；`runningAction==="steer" && steerReady && !compacting` 时显示 `queue-empty-running`（`primaryMode:"steer"`、`tone:"teal"`）+ `queueEmptySteerPaused`（四语明言「输入内容可追加到当前轮次（队列已暂停）」） |
| **C-20** | 可插话 Provider · `running` · **`paused-confirmed`** · **`steer`** · `plain-text` · Enter/鼠标/快捷键 | 状态条 `queue-steer`（teal）+ **【R2 副标】`⌘Enter 加入队列`（未标暂停，与按钮 `title` 的 `queueAddPaused` 失配）**；按钮 `CornerDownRight`、`aria-label=copy.steer` | Enter/鼠标调 `steer` 进当前轮；`⌘Enter`/`Ctrl+Enter` 调 `queue-add` 进**已暂停队列**（需恢复才发送） | **不一致（M-09 · 本轮修）**：`alternateHint` 消费三态暂停证据，暂停时显示 `shortQueuePaused`（`⌘Enter 加入暂停队列` / `⌘Enter Queue (paused)` / `⌘Enter 一時停止中のキューに追加`），未确认时显示 `shortQueueUnverified` |
| **C-21** | 可插话 Provider · `running` · **`paused-stale-loading` / `paused-read-failed`** · `steer` · `empty` & `plain-text` · Enter/鼠标/快捷键 | 空稿：`queueEmptySteer`（因为首选动作是 `steer`，不受队列暂停影响）；有稿：`queue-steer` + 副标未标队列待确认、按钮 `title` 反向标签退回“自动执行” | Enter/鼠标调 `steer`；`⌘Enter`/`Ctrl+Enter` 调 `queue-add`（执行状态未确认） | **不一致（M-02 + M-09 · 本轮修）**：有稿反向按钮 `title` 与状态条 `hint` 统一使用 `queueAddUnverified` / `shortQueueUnverified`；空稿主动作仍如实提示 `steer` |
| **C-22** | 串行 Provider（`devin`/`antigravity`，`steerOffered=false`）· `running` · `unpaused-*` / `paused-confirmed` / `unverified` · `queue` · `empty` & `plain-text` · Enter/鼠标/快捷键 | 未暂停：`queue-empty-running`/`queue-auto`（无反向 `steer` 副标）；暂停：`queue-paused` + `queueAddPaused`；未确认：**R2 误报自动执行（F1b）** | Enter / 鼠标 / `⌘Enter` 均走 `queue-add`，无 `steer` 入口 | **部分不一致（M-01 日文主语 + M-02 F1b · 本轮修）** |
| **C-23** | 可插话 Provider · `running`（`!compacting`）· 任一暂停态 · **`steer`（但宿主 `steer.available=false`、`queue-add.available=true`）** · `empty` & `plain-text` · Enter/鼠标/快捷键 | **【R2 现状（枚举新发现）】**空稿报 `queueEmptyQueue`（称输入可排队，暗示 Enter 排队）；有稿落入 **`blocked / running-no-queue`（称当前轮次运行中，结束后才能发送）**！ | `runningReady=false`，Enter/鼠标均不提交（主按钮保留 `■ Stop`）；但 **`⌘Enter`/`Ctrl+Enter` 实际调用 `runSessionAction("queue-add")`！**（`session-composer.tsx:954-966`、`inline-composer-parts.tsx:86`） | **不一致（M-05 · 本轮修）**：识别“首选 `steer` 不可用、仅反向键可入队”，空稿与有稿均如实提示暂不可追加、按 `⌘Enter`/`Ctrl+Enter` 可入队（并按 `active`/`paused`/`unverified` 三态对齐文案与副标） |
| **C-24** | 可插话 Provider · `running`（`!compacting`）· 任一暂停态 · **`queue`（但宿主 `queue-add.available=false`、`steer.available=true`）** · `empty` & `plain-text` · Enter/鼠标/快捷键 | **【R2 现状（枚举新发现）】**空稿报 `queueEmptyQueue`（称输入可加入队列，明知 `queue-add` 已关！）；有稿落入 **`blocked / running-no-queue`**！ | `runningReady=false`，Enter/鼠标不提交；但 **`⌘Enter`/`Ctrl+Enter` 实际调用 `runSessionAction("steer")`！** | **不一致（M-06 · 本轮修）**：识别“首选排队不可用、仅反向键可追加”，空稿与有稿均如实提示暂不可排队、按 `⌘Enter`/`Ctrl+Enter` 可追加到当前轮，副标 `⌘Enter 追加到本轮` |
| **C-25** | 任一支持排队 Provider · **`compacting`** · `unpaused-*` / `paused-confirmed` / `unverified` · **`queue`** · `empty` & `plain-text` · Enter/鼠标 | 有稿未暂停：`queueCompacting`（一致）；有稿暂停：`queuePausedDraft`（日文缺主语）；有稿未确认：F1b 误报自动执行；**【R2 现状】空稿未暂停报 `queueEmptyQueue`（称“本轮运行中”，未提整理上下文！）** | Enter/鼠标调 `queue-add`；`steer` 禁 | **不一致（M-01 + M-02 + M-07 · 本轮修）**：空稿未暂停改用 `queueEmptyCompacting`（正在整理上下文 · 输入内容可加入队列）；暂停/未确认按三态对齐 |
| **C-26** | 可插话 Provider · **`compacting`** · `unpaused-*` / `paused-confirmed` / `unverified` · **`steer`** · `empty` & `plain-text` · Enter/鼠标/快捷键 | **【R2 现状】**有稿未暂停报 `queueCompactingAlternate`（一致）；**有稿暂停仍报 `queue-auto`（info）未说明队列已暂停；有稿未确认未说明状态待确认；空稿无论暂停与否均误报 `queueEmptyQueue`（称本轮运行中且暗示输入+Enter 可入队！）** | `runningReady=false`，Enter/鼠标不提交（主按钮保留 `■ Stop`）；仅 **`⌘Enter`/`Ctrl+Enter` 调 `queue-add`**（`session-composer.tsx:961,1268`） | **不一致（M-07 · 本轮修）**：空稿与有稿统一明确“正在整理上下文 · 暂不可追加，按快捷键入队”，并按 `active` (`queue-auto`/`queue-empty-running`)、`paused` (`queue-paused` 琥珀 + 明言需恢复)、`unverified` (`queue-unverified` 琥珀 + 明言待确认) 三态分别对齐文案与副标 |
| **C-27** | 任一 Provider · `running` / `compacting` · 偏好读取中 **`loading`**（`checkingFollowUp=true`）· 普通文本 / 空稿 · Enter/鼠标(Stop) | `in-progress / verifying`（300ms 延迟）；运行中 `stopping=true` 保留启用 `■ Stop`（不锁死） | Enter 不发；鼠标点 `■ Stop` 仍可停止（`inline-composer-parts.tsx:266-280`） | **一致**（保留；本地命令见 C-29） |

### 3.3 进行中态与本地命令交叉（`in-progress` × D5 × D6 × U44 300ms）

| 格号 | 维度坐标（D1/D2/D3/D4/D5/D6/D8） | R2 现状文案与入口承诺什么 | 实际行为是什么（含源码证据） | 是否一致 / 本轮处置 |
| --- | --- | --- | --- | --- |
| **C-28** | 任一允许本地面板 Provider · **`settingsOnlyBlocked=true` (`busy=false`, `canSend=false`)** · **`local-panel-command`（`/model` / `/effort` / `/goal`）** · **0ms / 299ms / 300ms / 301ms / 完成后** · Enter & 鼠标（桌面 & 配对 Web） | **【R2 现状（F4a · P2）】**`composer-send-state.ts:437` 先于 `localCommandReady` 返回 `in-progress / verifying`；0–299ms 鼠标可点，**300ms 起 `showSubmitProgress=true` 把按钮 `loading=true` → `isDisabled=true`，鼠标点死，但 Enter 仍能打开面板！** | `session-composer.tsx:680-733` 明确允许 `settingsOnlyBlocked` 下执行裸 `panelShortcut` 打开本地面板（零宿主写请求），键盘 Enter 始终打开 | **不一致（M-03 / F4a · P2 · 本轮修）**：1. `composer-send-state.ts` 将合法 `localCommandReady && !draftEmpty` 提前到 `settingsOnlyBlocked`/`checkingFollowUp` 之前，返回 `ready / ready-command`；2. `session-composer.tsx` 的 `showSubmitProgress` 加结构守卫 `submitDisabledWithoutProgress`，被动核验绝不禁用本身可点击的提交按钮 |
| **C-29** | 可插话 Provider · `checkingFollowUp=true` · `local-panel-command`（`/model`）· 0ms / 301ms · Enter & 鼠标 | **【R2 现状（F4a 同源）】**`checkingFollowUp` 在 `localCommandReady` 之前返回 `verifying`，300ms 后鼠标禁用而 Enter 打开面板 | `directReady = localCommandReady \|\| ...` 为 `true`，Enter 打开面板 | **不一致（M-03 同源 · 本轮修）**：随 C-28 一并根治 |
| **C-30** | 任一 Provider · **`settingsOnlyBlocked=true`** · `plain-text` / `empty` / 带参命令 `/model gpt-5` · 0ms / 299ms / 300ms / 301ms · Enter & 鼠标 | `in-progress / verifying`（`delayed:true`），0–299ms 静默，300ms 微条与禁用按钮 `aria-busy` 同帧显形；**【R2 英文缺陷】`en-US` 称 `"Saving settings · Sending resumes when done"`（易读成保存完自动代发！）** | Enter/鼠标均被 `settingsOnlyBlocked` 阻止（`session-composer.tsx:710,937`），保存完恢复可发且绝不自动代发 | **不一致（M-10 · 本轮修）**：英文改为 `"Saving settings · Ready to send when done"`，消除自动发送误读 |
| **C-31** | 任一 Provider · **`compacting=true`** 或 **`readOnlyTerminalWait=true`** · **`local-panel-command`（`/model`）** · Enter & 鼠标 | **【R2 现状（枚举新发现）】**`composer-send-state.ts:446` 返回 `ready / ready-command`，且 `directReady=true` 使主按钮高亮启用！ | 点击或按 Enter 进入 `send("send")` 后被 `session-composer.tsx:703,714`（`readOnlyTerminalWait` / `live?.activity === "compacting" && action !== "queue-add"`）直接早返回——**高亮按钮点死！** | **不一致（M-08 · 本轮修）**：`localCommandReady` 增加 `!compacting && !readOnlyTerminalWait` 守卫，与 `send()` 入口严格一致 |
| **C-32** | 任一 Provider · `in-progress / sending`（普通提交）& `resuming-queue` · 0–299ms vs ≥300ms | 0–299ms 状态条静默、按钮无 `aria-busy`；300ms 状态条与按钮 `aria-busy`+`LoaderCircle` 同帧显形 | 请求在途期间重复提交被 `submitted`/`submitPending`/`pending` 拦阻，不双发 | **一致**（保留） |
| **C-33** | 托管 `claude-code` · `in-progress / sending`（`detachDirect=true` 分离式直发，正文无回执 vs 正文已有同请求回执）· 0–299ms vs ≥300ms | 无正文回执：300ms 显示 `progressSending` 与按钮旋转；有正文回执：输入区文字微条退让隐藏，300ms 仅按钮旋转；编辑区始终保持可编辑 | 编辑区 `disabled` 不被 `!detachDirect` 锁死，可起草下一句；不误落 `other-busy`（`inline-composer-state.ts:292-320`） | **一致**（保留） |
| **C-34** | 任一 Provider · `in-progress / stopping` & `flushing-settings` | 0ms 立即显形（`delayed:false`），按钮 `aria-busy="true"` | 停止中防重；刷设置中等待设置落盘后再走发送，被拒时保稿不发 | **一致**（保留） |
| **C-35** | 任一 Provider · `in-progress / uploading` · 空闲直发 / 运行中偏好 `queue` / 运行中偏好 **`steer`** / 运行中无队列能力 | 空闲：`progressUploading`；运行中：**【R2 现状】无论偏好是 `steer` 还是无队列能力，统一显示 `progressUploadingQueue`（完成后可加入队列）** | 附件未完成时提交按钮禁用、运行中保留独立 `separateStop`；上传完成后若偏好 `steer` 实际将走 `steer`，若无队列能力实际仍受阻不能排队 | **不一致（M-10 · 本轮修）**：按实际完成后动作分流：`progressUploadingSteer`（偏好 `steer` 且 `steerReady && !compacting`）、`progressUploadingQueue`（`queueAddGranted`）、`progressUploadingPending`（运行中无跟进能力仅提示「附件上传中…」）、`progressUploading`（直发） |
| **C-36** | 任一 Provider · `in-progress / verifying`（`unverified`）/ `verifying-busy`（`phase="busy"`）/ `waiting-stream`（`waitingForStream=true`）· 0–299ms vs ≥300ms | 0–299ms 静默；300ms 微条与禁用按钮 `aria-busy` 同帧显形；收到 `stream-ready` 回到 `ready-direct` 且不自动重发 | 真实 `useDeferredSessionRefresh` 投影进入 DOM；期间 Enter/鼠标零写请求 | **一致**（保留） |

### 3.4 受阻态与权限/草稿边界（`blocked` × D1 × D5 × D6 × D8）

| 格号 | 维度坐标（D1/D2/D3/D4/D5/D6/D8） | R2 现状文案与入口承诺什么 | 实际行为是什么（含源码证据） | 是否一致 / 本轮处置 |
| --- | --- | --- | --- | --- |
| **C-37** | 任一 Provider · `blocked / unlisted \| workspace \| authority \| inconsistent \| disconnected` · `empty` & `plain-text` | 各状态机围栏独立色调（`unlisted` red、其余 amber）+ 禁用壳体 `disabledTitle`；断连且横幅已报时微条去重隐藏 | 零发送、保稿；断连恢复后草稿保留且绝不自动重发；`unlisted` 为硬终态不被普通 `verified` 清除（`session-send-admission.ts:75-114`） | **一致**（保留） |
| **C-38** | 任一 Provider · `blocked / write-lock \| degraded \| outcome-blocked` | 三者微条均静默去重（写入锁由 `ComposerPrimaryStatus` 占主按钮位、降级由 `SessionDegradationSlot` 展示、U118 `outcome-blocked` 不输出「结果未确认」横幅或重发按钮） | 写入锁/降级拒绝写入；U118 阻断同动作但不锁编辑区不自动重发 | **一致**（保留） |
| **C-39** | 任一 Provider（含 `devin`/`antigravity`/`claude-code`/`codex`）· `blocked / access-denied`（含 F5：`full + advancedControl + !device.send` 空闲串行） | 展示精确权限子因（未批准/协议不兼容/控制未启用/无发送权限），空闲串行绝不误报运行中 | 零写请求（`composer-send-state.ts:141-156,519,553,654`） | **一致**（保留） |
| **C-40** | 任一 Provider · `blocked / external-owner \| waiting-interaction \| provider-disabled \| running-no-queue \| compacting-no-queue \| queue-draft-unsupported \| queue-unavailable \| other-busy \| read-only` | 各子态精确文案 + 壳体悬停提示；终端审批/提问浮动条已显时 `waiting-interaction` 去重；`provider-disabled`/`read-only` 过滤未知原始错误码不泄露；`other-busy` 300ms 延迟 | 均禁发送；`running-no-queue` 若 `stopAllowed` 保留可用 `■ Stop`；`queue-draft-unsupported` 保稿供移除附件或等轮末直发 | **一致**（保留） |
| **C-41** | 任一 Provider · `blocked / draft-too-long \| draft-resource-invalid \| draft-attachment-failed \| draft-capability-blocked \| draft-occupied` | 16 KiB 路由 16,000 ASCII 可发，16,001 / 16,385 / 15,999+480 历史引用报 `draft-too-long`（red）；失效历史引用显 `draft-resource-invalid`（工作区资源失效与浮动提示去重）；附件失败 red；草稿占用 muted | 复用 `historyMessageText`/`referencesWithinBudget`/`sessionMessageFits`/`historyReferenceUnavailable`，零提交且完整保留原稿 | **一致**（保留） |
| **C-42** | 任一 Provider · `resourceNeedsMessage`（仅有工作区资源、无正文/附件/历史引用）· Enter/鼠标 | 初始无警告，细指针 Enter 后提示「请先输入消息再发送」；鼠标侧发送按钮维持禁用 | Enter 经 `canPromptForMessage` 显式显示提示；鼠标点击禁用按钮与 Enter 均零宿主写请求（`session-composer.tsx`、`inline-composer-parts.tsx`） | **现状**（保持既有行为，鼠标端提示可达性留产品确认） |

### 3.5 结构上不可达格清单（明确拦截条件）

| 不可达组合 | 拦截条件与源码证据 |
| --- | --- |
| `devin` / `antigravity` × `runningAction === "steer"` 或 `alternateAvailable === true` | `registeredRunningSteer(provider)` 仅对 `claude-code` / `codex` / `deepseek-harness` 为 `true`；串行 Provider `steerOffered === false`，强制 `runningAction = "queue-add"`（`session-queue.ts:55-59`、`session-composer.tsx:667,950`） |
| `unlisted` × `waitingForStream === true` | `reduceSendAdmission` 中 `unlisted` 为硬终态，`verified` 事件在 `state.fence === "unlisted"` 时直接原样返回，无法置位 `waitingForStream`（`session-send-admission.ts:106`） |
| `compacting === true` × `runningReady === true` 且 `runningAction === "steer"` | `canFollowUp("steer")` 要求 `!compacting && steerReady`（`session-composer.tsx:961`） |
| `showResumePrimary === true` × (`draftEmpty === false` 或 `followUp === true` 或 `!stopPausesQueue` 或 `writeLockLabel`) | `resolveComposerQueueResume` 明确要求 `stopPausesQueue && !followUp && live.status === "idle" && live.turnId == null && draftEmpty && !stopping && !writeLockLabel && queueResumable && hasConfirmedSnapshot`（`inline-queue-state.ts:348-357`） |
| `localCommandReady === true` × (`draftEmpty === true` 或含附件/资源/历史引用 或 `settingsOnlyBlocked && !panelShortcut` 或 `compacting` 或 `readOnlyTerminalWait`) | `session-composer.tsx:680-697`（含本轮 M-08 加固的 `!compacting && !readOnlyTerminalWait`）硬拦截 |
| `SessionReadOnly` 替代面（`isReadOnlyComposerReplacement === true`）× 四态微条 | 此时直接返回 `<SessionReadOnly />`，不挂载 `SessionComposerInput`（`session-composer.tsx:1207-1215`） |
| `coarse` 粗指针触屏 × 裸 `Enter` 直接提交 | `useEnterSends()` 返回 `false`，`SessionComposerInput` 不拦截 `Enter` 触发 `requestSubmit()`（`session-composer-input.tsx:64-78,204`） |

---

## 4. 与 Orca 发送四态参照（`2026-12-24-orca-reference-extraction.md` §4–§9）逐条对照与差异理由

> 下表逐条对照 `designs/architecture/2026-12-24-orca-reference-extraction.md` 二期（§5–§9）及关联 §4 暂停与重开规则，标明 AgentKib 对应格、对齐结论及**每项差异的架构/产品理由**。

| # | Orca 参照条款（出处） | AgentKib 矩阵对应 | 对齐结论 | 差异说明与理由 |
| --- | --- | --- | --- | --- |
| **O-01** | **§5 桌面快捷键映射**：默认 Enter 主发、Mod+Enter 反向；可改 Mod+Enter / Shift+Enter 为主发，反向随之切换；另有 Mod+Shift+Enter 取队首 | D6、C-02、C-14、C-18 | **部分差异** | AgentKib 当前统一细指针 Enter 主发、`⌘Enter`/`Ctrl+Enter` 反向跟进、`Shift+Enter` 换行，尚未引入用户自定义 Enter 快捷键配置与 `Mod+Shift+Enter` 取队首。理由：AgentKib 遵循“无未批准新交互协议”红线，保持现有全端一致快捷键心智，不引入空稿误取首风险。 |
| **O-02** | **§5 键盘抢占**：组合输入/229 不发；斜杠菜单先消费；常规发送与反向键屏蔽 `event.repeat` | D6、C-02、C-14 | **一致** | `SessionComposerInput` 与 `handleComposerEditorKeyDown` 均严格拦截 `composing` / `isComposing` / `keyCode===229` / `onSlashKeyDown` / `event.repeat`。差异：AgentKib 无异步加载中 `@提及` 阻塞发送路径（资源为独立选择器）。 |
| **O-03** | **§5 空稿、正文、图片**：空稿不发；忙时无稿按钮为 Stop；防发送后误停；图片单独算稿、待落地或失败阻断整笔、命令不附图 | C-01、C-13、C-17、C-35、C-41 | **一致（机制差异）** | 语义一致。防误触机制差异：Orca 通过忽略按钮双击第二下防发后误停；AgentKib 使用 `submitPending` 同步重入锁防双发，并用 P31 800ms 顺时针冷却环 + `pauseGeneration` 防 `■ Stop → ▶ Resume` 误触，更贴合单按钮原位变形交互。另 AgentKib 补充 16 KiB 字符与历史引用组合预算校验（C-41）及纯资源缺正文提示（C-42）。 |
| **O-04** | **§5 编辑、命令**：编辑队列卡独立保存；队列卡不接纳命令；部分不改会话的本地命令在受限时仍可执行，设置保存与本地面板分开验 | C-28、C-29、C-31、D5 | **一致（本轮 F4a + M-08 补齐）** | 队列卡在 `dsh-queue.tsx` 拥有独立 `<form>` 编辑态；本地面板命令 `/model`/`/effort`/`/goal` 在 `settingsOnlyBlocked` 下于 0/299/300/301ms 键盘与鼠标均可用（C-28 修复 F4a），且在 `compacting`/`readOnlyTerminalWait` 下与 `send()` 入口对齐禁用（C-31 修复 M-08）。 |
| **O-05** | **§5 空稿取首**：空稿可用反向键或专用键取合格队首，跳过退回/挂起/命令/编辑中等 | C-05、C-07、不可达表 | **刻意差异** | **理由**：Orca §9 已明确“未见本仓批准空稿取首，不照移”。AgentKib 空稿仅在 `stop-pauses-queue` 宿主暂停时提供显式 P31 `▶ 恢复队列` 主按钮（整队恢复，需 800ms 冷却后点击），空稿按 Enter 或 `⌘Enter` 恒为零动作，避免用户误按快捷键意外放行旧队列消息。 |
| **O-06** | **§5 审批、提问**：待审批/提问阻断普通发送；不可由输入框可见推出已授权 | C-40、C-39 | **一致（局部差异）** | AgentKib 在 `waiting-interaction` 阻断发送并与终端审批提示去重，且 `access-denied`（含 F5）独立验权限。差异：AgentKib 无 Orca 的“未知主体审批例外留框”与“异步问题回答反向进当前轮”协议，全部审批/提问由既有交互卡片组件承接。 |
| **O-07** | **§6.1 默认与反向双求值**：按钮、文案、请求消费同一求值；仅两种动作均可用且结果不同时才展示反向提示；若插话会中断当前轮须明说“中断并发送” | §1、C-14、C-16、C-18、C-20、C-23、C-24 | **一致（语义差异）** | 本轮严格贯彻双求值：主动作不可用而反向动作可用时（C-23、C-24、C-26）如实提示仅快捷键可用；主动作与反向动作均可用时同步输出按钮 `runningTitle` 与状态条 `hint`（含暂停/未确认标签）。差异：AgentKib 的 `steer` 协议语义为“追加到当前轮次”而非强制中断重开，因此不写“中断并发送”。 |
| **O-08** | **§6.2 覆盖条件**：老宿主缺字段不承诺有卡；串行/等待命令改变排队请求；按宿主能力位门控 | D1、D8、C-08、C-22、C-40 | **一致** | AgentKib 全部能力门禁来自宿主 `capabilities.features`（`stop-pauses-queue` / `queue-list` / `queue-add` / `steer` / `queue-resume`），缺字段自动回退不承诺队列能力。差异：AgentKib 单会话固定 Provider，无 Orca 的“输入框内切换代理禁止插旧代理轮”场景。 |
| **O-09** | **§6.3 接管时点**：前端表达“请求什么”，宿主决定实际入队或直发（如空闲有未暂停积压先入队、有暂停积压直发开新轮） | C-04、C-05、C-06 | **一致** | 托管 Claude 空闲未暂停积压走 `send({allowQueue:true})` 宿主回执 `status:"queued"`（0 帧）；空闲暂停积压走 `send({allowQueue:true})` 宿主直接开新轮（1 帧），旧队列保持暂停。前端空稿仅陈述已暂停事实，绝不替宿主作不实承诺。 |
| **O-10** | **§6.4–6.5 实际消费与步边界放行**：Orca 特定 ACP 方言在模型步末静默 150ms 后放行队列 | D1、D2 | **刻意差异** | **理由**：Orca §6.5 明确警告“不能把沉默 150ms、一般工具运行或 AgentKib 同名厂商当作放行证据”。AgentKib 呈现层不依赖任何客户端静默计时推导排空，一切派发完全以宿主实时流与快照为唯一真相。 |
| **O-11** | **§6.6 桌面返回与分离式在途**：前端先反映本地接管与摆放；超时保留未知，不让延迟回包清掉后写草稿 | C-32、C-33、C-38 | **一致** | 托管 Claude 分离式直发（F3）在途显示 `in-progress / sending`、保持编辑区可写、正文有同请求回执时输入区文字条退让；`draftEdits` 与 `generation` 守卫防止迟到回包覆盖后写草稿；未确认结果遵循 U118 保留原稿且绝不自动重发。 |
| **O-12** | **§4 & §7 队列控制、暂停实例与分层恢复**：旧 Resume 不解新暂停；单卡操作不解整队暂停；暂隐提示不等于解锁；无自动通解；Send all 批派 | C-05、C-11、C-12、C-32 | **一致（局部差异）** | AgentKib 通过 `useQueuePauseGeneration` + `queueResumeEvidenceChanged` + `queueWriteGrant` 保证旧点击不能解新暂停、单卡编辑/删除不解整队暂停、且将暂停证据严格三分（`active`/`paused`/`unverified`）。差异：AgentKib 无“Send all”一键批派按钮，暂停由宿主按 `stop-pauses-queue` 或显式 `queue-pause` 控制。 |
| **O-13** | **§8 移动端待发与离线自动补发**：手机端维护本地离线队列，重连后按序自动单飞补发；长按发送按钮切换 Queue/Steer | D6（`enter-coarse` / `web`）、C-37 | **刻意差异** | **理由**：Orca §9 明确“未见本仓批准手机离线自动补发，不照移”。AgentKib 配对 Web 离线时恒入 `blocked / disconnected` 完整保稿，重连后必须由用户手动点击发送；粗指针触屏 Enter 换行、点按钮提交，不新增离线本地自动队列或长按菜单协议。 |
| **O-14** | **§9.1 ready 空闲有暂停积压**：空稿只说明原队列受暂停；非串行输入后直发；同会话区分暂停直发（1 帧）与未暂停积压（`queued` 0 帧） | C-04、C-05、C-06 | **一致** | 本轮保留 F1 原修并保留两层 S2 常跑，一层核请求及受控回执，一层核真实账本的入队与旁路。独立宿主探针另核原生帧，范围见 §6.3。 |
| **O-15** | **§9.2 queue 忙且允许两种动作**：同会话从空稿到有稿，两偏好走 Enter/按钮/反向键；主选插话只承诺加当前轮；日文写清被暂停的是队列 | C-13～C-21、C-23、C-24 | **一致（本轮 F1a + M-05/06/09 补齐）** | 彻底消除 F1a（含日文主语与空稿首选插话错位），并补齐主动作受限而反向键可用（C-23/C-24）及暂停/未确认副标对齐（C-16/C-20/C-21）。 |
| **O-16** | **§9.3 queue 串行积压或压缩**：读取中、读取失败、确认暂停、已释放四分支分开；缺新鲜证据说“加入队列，执行状态待确认”绝不说“将自动执行”；压缩期间偏好插话仅反向键入队且不承诺自动执行 | C-07～C-12、C-25、C-26 | **一致（本轮 F1b + M-04 + M-07 补齐）** | 引入 `QueuePauseEvidence` 三态与 `queue-unverified`（40/40 子态），修复空闲串行空稿误称运行中（M-04）、重读挂起/失败误报自动执行（F1b）、以及压缩中偏好插话空稿/暂停/未确认提示（M-07）。 |
| **O-17** | **§9.4 in-progress 设置保存、上传、发送、恢复**：进度只占实际冲突动作；本地面板命令在 0/299/300/301ms 及完成后分别核 Enter 与鼠标；上传未完成禁漏附件；回执让位正文；恢复成功核实际队列 | C-28～C-36 | **一致（本轮 F4a + M-08 + M-10 补齐）** | 桌面与配对 Web 均在 0/299/300/301ms 及完成后验证 `/model` 鼠标与键盘；修复 `en-US` `progressSettingsWait` 措辞与 `uploading` 偏好分流。 |
| **O-18** | **§9.5 blocked 失联、换权、工作区变化、未知结果**：阻断写动作保稿保原号；队列重读未知不推整端禁写也不推自动执行 | C-11、C-37～C-41 | **一致** | 队列重读未知仅将排队提示降级为 `queue-unverified`（仍可显式 `queue-add`，绝不误推整端禁写也绝不误推自动执行）；断连/换权/工作区/未列出严格按状态机投影并保稿不自动重发。 |

---

## 5. 全矩阵变异见证矩阵（改掉对齐校验必使对应格转红）

> 任务卡 011 要求：“每格变异见证：改掉行为对齐校验应使该格测试转红”。第三轮记录的 18 组变异映射 29 个明列格号。语言变异只验证词条选择。§6 单独登记剩余格的动作、请求或结算见证。

| 变异号 | 破坏的行为对齐校验 | 覆盖矩阵格 | 预期转红的测试目标 |
| --- | --- | --- | --- |
| **V-01** | 移除状态微条 300ms 延迟（立即显形） | C-30, C-32, C-33, C-36 | U44 0/299/300ms 静默门限测试转红 |
| **V-02** | 移除 U118 `blocksSendOutcome` 退让并渲染占位文字 | C-38 | U118 去重退让测试转红 |
| **V-03** | 多语言字典强制写死 `zh-CN` | D7 全格 | 四语真实 DOM 渲染测试转红 |
| **V-04** | `useDeferredSessionRefresh` 将 `unlisted` 降级为 `denied` | C-37 | 真实 `useSessionController` `unlisted` 硬终态测试转红 |
| **V-05** | 跳过 `admissionPhase === "busy"` 分支 | C-36 | `verifying-busy` 300ms 同步测试转红 |
| **V-06** | 移除禁用主按钮外层壳体 hover `title` | C-37, C-39, C-40, C-41 | `blocked` 悬停提示测试转红 |
| **V-07** | `useDeferredSessionRefresh` 丢弃 `waitingForStream` | C-36 | 真实 Hook 接 DOM `waiting-stream` 测试转红 |
| **V-08** | 入队按钮 `ListPlus` 图标退化为 `ArrowUp` | C-08, C-14, C-16 | 图标与主动作一致性测试转红 |
| **V-09** | 日文 `queuePausedEmpty` 改写为「再開済み」（或日文 `queuePausedDraft` 删去主语「キューに追加したメッセージは」） | C-05, C-09, C-15, C-19 | 四语独立语义正则（含 F1a 日文主语守卫）转红 |
| **V-10** | `STOP_TO_RESUME_GUARD_MS` 从 800ms 缩为 1ms | C-05 | P31 800ms 停→恢复冷却守卫测试转红 |
| **V-11** | **【F1a 专属】**运行中空稿把 `queuePaused && queueAddGranted` 移回 `runningAction === "steer"` 之前 | C-19, C-20 | 运行中暂停×插话空稿→有稿→Enter/反向键四语测试转红 |
| **V-12** | **【F1b 专属】**`resolveQueuePauseEvidence` 在 `!activeSnapshot.fresh \|\| activeSnapshot.error` 时回退为 `"active"` | C-11, C-21, C-22 | Devin/Antigravity 重读挂起与报错 `queue-unverified` 正反对照转红 |
| **V-13** | **【F4a 专属】**`showSubmitProgress` 移除 `submitDisabledWithoutProgress` 守卫（或把 `settingsOnlyBlocked` 移回 `localCommandReady` 之前） | C-28, C-29 | 0/299/300/301ms `/model` 鼠标点击测试（桌面 & Web）转红 |
| **V-14** | **【M-04 专属】**空闲串行积压空稿回退为 `queueEmptyQueue`（称“本轮运行中”） | C-07 | Devin/Antigravity 空闲积压空稿四语语义测试转红 |
| **V-15** | **【M-05 / M-06 专属】**移除“主动作受限、仅反向快捷键可用”分支，使其回落 `running-no-queue` / `queueEmptyQueue` | C-23, C-24 | 单边能力受限（仅 `queue-add` 或仅 `steer`）空稿/有稿 + Enter/反向键对照转红 |
| **V-16** | **【M-07 专属】**压缩中 `runningAction==="steer"` 忽略 `queuePaused` 或空稿回退 `queueEmptyQueue` | C-25, C-26 | 压缩中×两偏好×三暂停态空稿/有稿 + Enter/反向键测试转红 |
| **V-17** | **【M-08 专属】**`localCommandReady` 移除 `!compacting && !readOnlyTerminalWait` 守卫 | C-31 | 压缩中 `/model` 不得亮灯成 `ready-command` 测试转红 |
| **V-18** | **【M-09 / M-10 专属】**`alternateHint` 忽略 `queuePauseState` 或 `en-US` `progressSettingsWait` 退回 `"Sending resumes"` 或 `uploading` 忽略 `steer` 偏好 | C-16, C-20, C-30, C-35 | 暂停副标、英文设置文案、上传×插话偏好测试转红 |

## 6. 队内续轮的等价判据与枚举补齐

一格的预期取实际载体、可用入口、请求操作和次数、正文与附件、排队与回执、草稿去向的组合。四语在各词条中表达同一含义。一次测试可覆盖多个格，但要有可定位的独立断言。通过 GitHub 或渲染了全部子态只说明该层现状。

### 6.1 补充分区

| 维度 | 可区分取值 | 分割依据 |
| --- | --- | --- |
| D3 暂停证据 | 没有开始读、首读在途且从无快照、重读在途且仅有旧值、失败、有效快照确认暂停或可运行、独立调度确认暂停或结束 | 在途与失败都可能无可用证据，只有当前会话的新鲜列表或独立调度能支持确定语气。首读缺证与重读缺证用不同输入组成。列表权限与加项权限分别判断。 |
| D5 操作对象 | 空稿、纯文字、裸 `/model`、裸 `/effort`、裸 `/goal`、带参命令、原生文本、附件或引用混合稿、仅资源 | 先分辨操作对象，再核面板是否可开。三条裸命令按各自面板分开，不从关闭面板推断可入队。带参命令、混合稿仍由各自解析和草稿规则决定。 |
| D6 入口 | 主钮、细指针 Enter、触屏 Enter、反向键、已授权交接而无按键 | 按键之外还要覆盖交接。输入法组合期、候选菜单先消费和禁止重复提交均属于入口门控。 |
| D8 独立许可 | 普通写权、设备和宿主的加项/插话/恢复许可、上传许可、排队附件类别、设置及目标面板可操作 | 可上传与可入队是不同事实。串行路径再区分纯文字、支持图片、支持任意文件。无类别或未能确定上传结果的类别时，进度提示限于已知事实。 |
| D9 稿件来源与归属 | 手录或本地保留、恢复的未派发稿、未知或在途、创建携带首稿、明确手动交接、当前稿被更改、相同文本但会话或所有者已换 | 相同文本不会合并请求授权。原会话仍在途或未知的稿件依旧使用原来的核对入口。 |
| D10 创会自动首发许可 | 无许可、仅手动、首次接手时尚有效、首次接手已过期、接手时有效但等待期间到期 | 新建授权只可消费一次。过期或被取消的稿只手动发。输入框就绪、重新联网、上传完成和允许写入都不会为旧稿新发一次授权。 |
| D11 回执后果 | 尚无写请求、本地面板打开、明确拒绝、已接受直发或插话、已入队、结果未知、迟到回执对应旧请求 | 无写请求和保稿都要测。收到入队回执只能确认被收进队列。宿主端原生帧需由真实宿主探针另证，受控桥只证明发了哪笔请求及其回显。 |

### 6.2 新增等价格

| 格号 | 条件与变化 | 文案承诺 | 实际入口及结果 |
| --- | --- | --- | --- |
| C-43 | 队列可加项，首读挂起，无旧快照、无独立调度 | 可加入，执行状态待确认 | 入队仍允许。回包确认暂停时，文案转暂停，不自行恢复。 |
| C-44 | 首读挂起，有当前独立暂停调度 | 可加入暂停队列 | 入队，暂停保持。与从无计划证据分开。 |
| C-45 | 首读挂起，有当前独立可运行或结束暂停调度 | 按已知队列状态表达 | 仍按队列许可判定，读取挂起不会撤销独立证据。 |
| C-46a/b/c | 压缩中，分别是裸 `/model`、`/effort`、`/goal`，有或无队列许可，主钮、Enter、反向键 | 面板受阻，保留命令 | 0 次宿主写，保留原稿。已知本地命令不退为正文。 |
| C-47 | 同一压缩会话换成普通文字 | 仅承诺许可范围内的排队动作 | 允许的入口发 1 笔 `queue-add`，无写权限入口 0 笔。 |
| C-48a/b/c | 非压缩的三条裸命令，有各自本地面板许可 | 可开面板 | 主钮或 Enter 打开对应面板，0 次消息或队列写。 |
| C-49 | 串行附件上传中，能加项也能上传，但未授予当前附件类型 | 只报上传进度 | 上传待定或完成均不可把该稿作纯文本入队，保持附件。 |
| C-50 | 同一附件类型有已核实的队列许可，上传完成 | 可以加入队列；自动执行与否取独立暂停证据 | 允许的入口发一笔完整 `queue-add`，带原附件 ID。 |
| C-51 | 在权限稳定时取得尚有效的创建首稿，允许写入，无按键 | 可按创建时所选方式发出 | 只自动提交一次，按回执结算。 |
| C-52 | 首稿取得时已经过期，或明确要求手动，无按键 | 可手动发送 | 允许写入后零自动请求，保原稿，用户手动才发送。 |
| C-53 | 首稿取得时有效，随后等待许可、附件上传或设置保存跨过期限 | 可手动发送 | 允许写入后零自动请求，保留原稿及成功上传。 |
| C-54 | 普通离线稿恢复连接、交接来源换代或被用户改写 | 可手动发送或按当前阻断说明 | 零自动派发。迟到回执只核原请求。 |
| C-55 | 发起创会时取得首发授权，创建回执延迟到 60 秒边界前后 | 按发起时间核原授权 | 期限内至多一次；期满后回执只交付手动稿。收到回执不会重置时限。 |
| C-56 | 仍在授权期内，但首次可操作时实际主动作已变为排入串行积压 | 显示当前可排队 | 自动首发许可不转换为自动入队。明确按键仍可传入同一草稿。 |
| C-57a/b/c | 压缩中，旧宿主允许入队但省略面板声明和目标能力，三条裸命令分别走三入口 | 面板受阻，保留命令 | 提供方的本地命令身份仍有效。三入口均零写入。 |
| C-58a/b | 仍在首发期限内，等待期间加入历史引用，并分别保留或移除这条引用 | 可手动发送当前稿件 | 后加的引用不属于创会提交。观察到引用即撤销旧授权，移除也不会复活授权。 |


### 6.3 原矩阵剩余 13 格的反向见证

在隔离树 `f5d839a42` 只替换四态测试文件，先跑四态组件 50/50、触屏及纯资源 2/2、Claude 宿主账本 1/1。每次只改表中指定逻辑，独立启动相应 Vitest 用例并恢复源文件。C-13 与 C-17 使用同一变异，两个偏好各有一次实际停止调用断言。测试锚点使用文件和用例名，避免行号随插入用例漂移。

| 变异 | 格号 | 最小改动 | 实际转红锚点 |
| --- | --- | --- | --- |
| V-19 | C-01 | `session-composer.tsx` 令草稿校验接受空白 | 四态 **C-01**。跨四个入口本该零写，实际调用 `control` 一次。 |
| V-20 | C-02 | `session-composer-input.tsx` 令粗指针 Enter 也发送 | `session-composer.test.tsx` **keeps coarse-pointer Enter**。原本不消费的 Enter 被提交。细指针 Enter 与鼠标同路由另由 **submits Enter through the same form path** 核请求。 |
| V-21a/b | C-03 | 从 `composer-send-state.ts` 移除主控接管态；另从 `session-composer.tsx` 省略续接确认转发 | 四态 **C-03** 三条转红。Enter/点击分别核 `send`。续接按钮提交 `send`，并把会话、确认函数和票据交给同一意图。 |
| V-22a/b | C-04 | `session-control.ts` 将 `allowQueue` 改为 false；另将 `queue-personal-send.ts` 的入队回执改成 accepted 状态 | 四态 **S2: contrasts idle Claude** 断言实际请求字段不符；`composer-send-behavior-host-contrast.test.ts` 断言真实账本控制的入队回执不符。 |
| V-23 | C-06 | `queue-personal-send.ts` 移除手停队列不接受新项的守卫 | 同一 Claude 账本对照在手停支转红，应返回旁路提示时误追加了新项。停止后暂停与旧项维持另有同用例断言。 |
| V-24 | C-10 | `inline-composer-parts.tsx` 令恢复主钮无动作 | 四态 **C-10** 的 Devin、Antigravity 都只收到文字入队，缺本应由空稿点击产生的 `queue-resume`。空稿 Enter 和反向键均不能恢复。 |
| V-25 | C-12 | `inline-composer-state.ts` 丢弃独立暂停计划 | 四态 **F1b (C-11/12/21)**。重读不可核时转成“待确认”，与有效暂停证据矛盾。正常对照点击请求是同正文的 `queue-add`。 |
| V-26 | C-13、C-17 | `inline-composer-parts.tsx` 令停止主钮无动作 | 四态 **empty draft only stops on click** 两个偏好各转红。Enter 和反向键零请求，显式点击应只调用 `stop` 一次。 |
| V-27 | C-18 | `session-composer.tsx` 保留插话呈现，但把实际派发操作改为入队 | 四态 **C-18**。Enter 和点击本应为 `steer`，第三笔反向键必须为 `queue-add`，核操作、正文与轮号。 |
| V-28 | C-27 | `inline-composer-parts.tsx` 仅在偏好待核时使停止按钮无动作 | 四态 **F4 (C-27)**。按钮看似可用，但点击缺一次 `stop`。同用例锁定零发送和未改稿。 |
| V-29 | C-34 | `session-composer.tsx` 刷设置拒绝后仍调用发送 | 四态 **shows immediate progress**。设置在途不允许重复提交，拒绝回包后应保稿且零写，变异令发送调用出现。 |
| V-30 | C-42 | `session-composer.tsx` 纯工作区资源时丢弃正文必填提示 | `session-composer.test.tsx` **does not send file references**。原本需要显式提示，变异后找不到提示。原头隔离对照另核鼠标按钮禁用、点击无提示且零写。 |

原矩阵 §5 记录 29 个不同格，§6.3 增加剩余 13 个不同格的 14 次反向干预。映射覆盖 C-01 至 C-42；变异证明列举的具体错误能被检出。C-04/C-06 的受控桥只证明请求和前端对回执的响应，SQLite 只证明入队决策、回执和待发项。同一宿主的原生正文帧 0/1/1 来自第三轮独立探针，记录在本地复审 `designs/reviews/2026-12-24-rev-1211.md:248`。

### 6.4 新区分的验收锚点

| 格号 | 实测及反向见证 |
| --- | --- |
| C-43 | `composer-queue-evidence.test.tsx` 的 Codex、Devin、Antigravity 首读显式挂起。零自动写，主钮发一笔正确正文，首读返回后按实际暂停态更新。只撤销首次无证据守卫，3 格转红，独立调度对照仍绿。 |
| C-44、C-45 | `composer-queue-evidence.test.tsx` **first read pending with independent schedule** 配对用例。首读保持挂起，分别确认暂停或可运行调度，只发同正文的一笔 `queue-add`，零直发或恢复。V-31a/b 各单撤对应计划判断，一个转红、另一个通过。C-12 另证读失败下独立暂停计划有效。 |
| C-46a/b/c、C-47 | 桌面 `session-composer.test.tsx` 和配对 Web `composer-host-copy.test.tsx` 覆盖压缩中三条裸命令、排队许可开关及三入口。Web 核实际客户端请求为零及稿件保留。仅撤命令分类，Web 18 格转红，普通正文及本地面板的 6 个对照仍绿。 |
| C-48a/b/c | Web 正常运行时打开对应的三个本地面板，宿主消息写入为零。桌面保留同类设置待写时的本地面板点击与键盘见证。 |
| C-49、C-50 | `composer-queue-evidence.test.tsx` × Devin、Antigravity。覆盖无类型许可、允许图片、宿主回传非图片类型、允许普通文件。只撤销上传时检查队列附件资格，8 格转红。 |
| C-51、C-52、C-53 | `session-composer.test.tsx` 核实 59,999 ms 有效、60,000/70,000 ms 转为手动、首次打开时已过期、明确手动、上传或设置完成后过期，分别断言原正文、附件 ID 与写入次数。V-32a 使接手后期限恒为有效，4 格转红。V-32b 忽略手动标记，1 格观察到未点击即发送。 |
| C-54 | `session-composer.test.tsx` 的编辑首稿、宿主启动代变化、未知回执保稿分别取证。工作区与设备切换仍由既有草稿域边界重置。 |
| C-55 | 桌面 `NewSessionComposer.test.tsx` 与 Web `new-session-composer.test.tsx` 用显式回执等待，分别核 59,999 ms 沿用原截止时间，60,000 ms 交付手动稿。恢复用回执时间发授权时，两端各 2 格转红。 |
| C-56 | `session-composer.test.tsx` 的 **while a serial backlog owns** 先读入积压，随后开放发送。核自动直发和自动入队均为零，Enter 只入队一笔。V-33 恢复按当时默认动作自动提交，明确按键前即收到 `queue-add`。 |
| C-57a/b/c | `composer-host-copy.test.tsx` 省略宿主面板声明和目标能力。用可变能力决定命令身份时，9 格中的 3 个 `/effort` 入口实际写出 `queue-add`。改为使用提供方静态声明，9 格全过。 |
| C-58a/b | `session-composer.test.tsx` 的 **when history is added** 验证仍未手动提交时零写，显式 Enter 才派发。去掉历史引用的撤销条件时，两格均提前调用 `send`。 |
