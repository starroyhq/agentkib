# 桌面落盘登记表

[落盘往返](../../.github/workflows/desktop-persistence-roundtrip.yml)覆盖持久化代码和发版版本变更的 PR。任务在 macOS arm64 runner 上构建当前候选，并核验上一稳定版的官方安装包。上一稳定版取 PR 目标提交祖先中已正式发布且不高于候选桌面版本的最新稳定标签。普通 PR 的候选可能还保留同一个版本号。

按旧 → 新 → 旧 → 新顺次使用同一个沙盒数据目录和 Electron profile。在第一个新版阶段额外重启一次后台，验证终端 Worker 退出后，打开会话能自动接管，项目 Agent 随即能派活，降级后仍沿原绑定连回。各版本阶段检查目录、会话读写、终端桥、委派、续跑、通知和配对。队列使用真实 `/live.schedule` 和只读账本取证。降级阶段确认汇报 B，最后一个新版阶段只接收汇报 C，再核对三份汇报的 ID、正文标记和此前四次普通发送均恰好一次。配对范围、自动连接选择、暂停、模型和权限，以及通知策略在往返后保留。

新增或改变落盘位置时，同一个 PR 更新表、配置的触发路径及对应回归。含不识别字段的记录应按该类数据的兼容规则处理。修改已有严格格式或枚举前，先证明上一稳定版仍能打开，或通过独立文件或新表承载新增内容。标为「可重建」的缓存失败时应重建。

`runtime` 相对运行时数据目录，`profile` 相对 Electron `userData`。登记表的前两列由验收脚本读取。`{uuid}`、`{session-id}`、`{archive-hash}`、`{lock-hash}`、`{attachment-id}`、`{relay-key}` 和轮转、SQLite 附属文件都是有界路径模式。`/**` 只用于缓存或内部文件名由原生存储管理的目录。验收扫描目录项和文件类型，不读内容或跟随符号链接。Chromium 自带缓存及瞬时进程文件按验收脚本中的固定规则排除，包含 macOS 在 profile 根目录原子写入 `Network Persistent State` 和 `Local State` 时使用的临时文件，`Local Storage` 等浏览器持久化目录单列。未登记的文件使门禁失败。

<!-- persistence-registry:begin -->

| 根目录    | 文件或目录                                        | 主要读写模块                                               | 旧版处理未知值和失败范围                                                                       |
| --------- | ------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `runtime` | `agentkib.db{sqlite-sidecar}`                     | `store.ts`、`index.ts`                                     | 根 schema 版本严格，版本错误使后台不可用。新增表和列须保留原表可读。                           |
| `runtime` | `opencode-import-authority.lock` | `sessions/opencode-import-lock.ts` | 空的宿主协调文件。旧版忽略，使用期间不得删除、改名或替换。它不以文件年龄或内容证明授权。 |
| `runtime` | `opencode-import-operation-{lock-hash}.lock` | `sessions/opencode-import-lock.ts` | 原操作号 SHA-256 的空锁，旧版忽略。持锁期间不得替换。 |
| `runtime` | `opencode-import-target-{lock-hash}.lock` | `sessions/opencode-import-lock.ts` | 物理父目录与规范名称、或物理文件键的 SHA-256 空锁。旧版忽略，锁只协调新版宿主，生产目标排他需独立证明。 |
| `runtime` | `continuations/{archive-hash}/{uuid}/import/plan.v2.json` | `agents/opencode/import-records.ts` | 版本 2 私有导入计划，含规范身份摘要、批准代次、待导入投影和载荷。保留原号原字节，独占发布。没有认证或整份环境。旧版以固定名称识别 v1，忽略此文件。未知或不完整的 v2 须待核。 |
| `runtime` | `continuations/{archive-hash}/{uuid}/import/created.v2.json` | `agents/opencode/import-records.ts` | v2 首创见证，绑定原号、计划摘要、授权代次及物理身份。旧版忽略。未知、损坏或冲突的见证不能证明创建或导入成功。 |
| `runtime` | `continuations/{archive-hash}/{uuid}/import/receipt.v2.json` | `agents/opencode/import-records.ts` | v2 私有原号核验回执，关联本次计划、物理身份及适用的首创见证。旧版忽略，不写影子 v1 回执。本片禁用终端交付。 |
| `runtime` | `preferences.json` | `preferences.ts` | 普通重写保留未知键，坏 JSON 拒绝覆盖。`send_while_running_preference` 可选（`queue` / `steer`）；缺键默认排队，并允许首次有旧选择的客户端在宿主串行写入。降级保留宿主键和旧客户端键。 |
| `runtime` | `preferences.json.{uuid}.tmp`                     | `preferences.ts`                                           | 原子替换的临时文件。正式读取只认目标文件。                                                     |
| `runtime` | `quit-work.json`                                  | `sessions/quit-work.ts`、各 Provider 续跑模块              | 根版本和阶段值严格。未知阶段能使整份票据失效，后续旧版退出可能写空。                           |
| `runtime` | `quit-work.json.{uuid}.tmp`                       | `sessions/quit-work.ts`                                    | 原子替换的临时文件。正式读取只认目标文件。                                                     |
| `runtime` | `read-delivery/guard.lock` | `sessions/read-delivery-coordination.ts` | 固定空文件，为业务提交与读取交付排序。旧版忽略。并用期间不得删除、改名或替换，停机后可留空壳。 |
| `runtime` | `read-delivery/owner-{uuid}.lease` | `sessions/read-delivery-coordination.ts` | 每次打开实例独占一个空租约文件，随机实例号不复用。旧版忽略。只有确认旧实例已释放租约后才清退，文件年龄不能作为依据。 |
| `runtime` | `read-delivery/slots-v1` | `sessions/read-delivery-coordination.ts`、`sessions/queue-read-world.ts` | 固定 64 槽、最多 16 KiB，票的单调有效期为 10 秒。仅含格式版本、实例代、就绪态、槽位的流水号、状态、到期界限与当次候选绑定摘要。旧版忽略，回升时从新实例的空表开始。缺失、未知格式或损坏时停发，换代后从空表重建；旧票不迁移。 |
| `runtime` | `claude-bridge/bindings-v1.json`                  | `claude-bridge.ts`、`claude-bridge-schema.ts`              | 数组项严格，未知键或坏记录能使全部桥接和托管启动不可用。                                       |
| `runtime` | `claude-bridge/auto-v1.json`                      | `claude-bridge.ts`                                         | 严格，失败时自动连接回默认，原停用、拒绝选择可能在下一次写入时丢失。                           |
| `runtime` | `claude-bridge/{uuid}.credential.json`            | `claude-bridge.ts`                                         | 私有桥接凭据。不可用时仅该绑定不能重连，验收只核对文件类型与实际连接结果。                     |
| `runtime` | `claude-bridge/broker.lock`                       | `claude-bridge.ts`                                         | 进程互斥租约，按实际 PID 与锁回收协议处理。                                                    |
| `runtime` | `claude-bridge/terminal-exit-models-v1.json`      | `claude-bridge.ts`                                         | 旧版忽略附加观察字段。失败仅影响显示。                                                         |
| `runtime` | `claude-bridge/context-usage-v1.json`             | `claude-bridge.ts`                                         | 旧版忽略附加观察字段。失败只影响上下文用量提示。                                               |
| `runtime` | `claude-bridge/lead-reports/{uuid}.json`          | `claude-bridge-reports.ts`                                 | 按绑定的待发汇报，限制数组与字段大小，失败影响该账号绑定。迁移须通过旧版写回再导入。可选的 `timing` 记汇报数、起算时间和来源范围。旧版照常投递，重写时可能丢失提醒计时。 文件可选 `protectedOffer` 在移交正文前冻结原批，标记仅供新宿主读取。降级按许可侧表的退出核验处理。 |
| `runtime` | `claude-bridge/lead-report-receipts/{uuid}.json`  | `claude-bridge-reports.ts`                                 | 终端收据按绑定保存。字段兼容失败影响同绑定汇报去重。                                           |
| `runtime` | `claude-bridge/plugin-updates/**`                 | `claude-bridge-plugin-update.ts`                           | 下载和安装的版本化临时工作目录，可重建。                                                       |
| `runtime` | `claude-managed/{session-id}.json`                | `claude-managed-record.ts`、`claude-managed-read.ts`       | 旧读取保留未知键，已知类型和部分枚举严格。坏记录可能影响托管列表。U297 新增可选 `snapshot.backgroundTasks[].commandTitle`，为脱敏后的首段标题，最多 120 字。落盘只保留可识别的命令名和省略标记，避免保存命令全文、参数、路径和密钥。读取忽略无效值。旧记录缺少该字段、旧接管重建丢弃该字段时，继续用原有描述或空标题。 可选的 `writerCleanup` v2 保存宿主启动批次、macOS 根进程 PID 与内核启动秒和微秒、开机摘要及围栏时间。保留可用的 v1 身份，未知版本或证据不全的围栏继续阻止写入。托管记录外层版本和公共协议不变。 |
| `runtime` | `claude-managed/{session-id}.lock`                | `claude-managed-read.ts`                                   | 每会话写入锁，影响该会话。                                                                     |
| `runtime` | `codex-managed/executions.sqlite{sqlite-sidecar}` | `managed-ledger.ts`、下表各模块                            | 单库多格式，往返检查现有 schema、回执、主控、报告和设置。                                      |
| `runtime` | `codex-managed/agy-library-{dev}-{ino}.lock` | `agents/antigravity/session-lease.ts` | 默认 CLI 接回共用现有文件锁机制，按已核物理库的设备与文件号互斥，等实际进程退出才释放。空文件无业务状态，旧版忽略。 |
| `runtime` | `remote/devices.json`                             | `remote-agent.ts`                                          | 根已知字段类型严格，条目未知键保留。失败可能使后台无法启动。                                   |
| `runtime` | `remote/identity.json`                            | `remote-tls.ts`                                            | 校验设备身份字段。失败可能使对端或后台不可用。                                                 |
| `runtime` | `remote-gateways.local.json`                      | `remote-gateways.ts`                                       | 根版本及档位枚举严格，未知键可能在旧版重写丢失。失败影响网关页。                               |
| `runtime` | `devin-session-settings.json`                     | `agents/devin/devin-session-settings.ts`                   | 逐条读取，未知键在旧版重写可能丢失。坏文件读空，有覆盖风险。                                   |
| `runtime` | `dsh-bridge/sessions-v1.json`                     | `agents/dsh/dsh-bridge.ts`                                 | 严格。失败清空离线目录，插件可重新登记。                                                       |
| `runtime` | `dsh-bridge/context-usage-v1.json`                | `agents/dsh/dsh-bridge.ts`                                 | 可重建的显示观察。                                                                             |
| `runtime` | `dsh-bridge/broker.lock`                          | `agents/dsh/dsh-bridge.ts`                                 | 进程互斥租约。                                                                                 |
| `runtime` | `session-search.sqlite{sqlite-sidecar}`           | `history-search.ts`、`history-search-store.ts`             | 可重建的会话搜索缓存。来源验证 v8 在首次查询前淘汰 v6/v7 的 Antigravity 文本索引，只重扫派生索引。旧版本遇到新验证版本时按现有规则重建搜索缓存。 |
| `runtime` | `skill-cache/**`                                  | `skills.ts`                                                | 逐技能重建的原生元数据缓存。                                                                   |
| `runtime` | `tool-cache/agent-tools.json`                     | `agent-tools.ts`                                           | 可重建的工具清单缓存。                                                                         |
| `runtime` | `quota/**`                                        | `quota.ts`                                                 | 可重建的额度探查和第三方费用缓存。跨版本额度保持本身另由账本处理。                             |
| `runtime` | `diagnostics/runtime-trace.ndjson{trace-segment}` | `local-runtime-trace.ts`                                   | 可轮转的诊断，不影响会话状态。                                                                 |
| `runtime` | `diagnostics/runtime-trace.lock`                  | `local-runtime-trace.ts`                                   | 诊断写入互斥租约。                                                                             |
| `runtime` | `approval-rule-backups/**`                        | `agents/claude/approval-rules.ts`                          | 用户规则的版本备份，保留原文件。                                                               |
| `runtime` | `mcp-policy-backups/**`                           | `mcp-policy.ts`                                            | 用户 MCP 策略的版本备份，保留原文件。                                                          |
| `runtime` | `backups/**`                                      | `changes.ts`                                               | 应用修改时创建的工作区文件备份，按内容保留。                                                   |
| `runtime` | `attachments/**`                                  | `acp-prompt-attachments.ts`、`session-sent-attachments.ts` | 背景任务可访问的用户附件数据，文件名和内容均由附件来源决定。                                   |
| `profile` | `web/notification-policy.json`                    | `push/policy.ts`                                           | 严格。未知属性或坏数据可能使全部远程通知关闭，旧版写回不能覆盖原选择。                         |
| `profile` | `web/notification-worker-results.json`            | `push/policy.ts`                                           | 严格。失败回默认关，仅影响 Worker 结果开关。                                                   |
| `profile` | `web/notification-desktop.json`                   | `push/policy.ts`                                           | 严格。失败回各版默认值，仅影响电脑总开关。                                                     |
| `profile` | `web/notification-desktop-permission-requested`   | `push/policy.ts`、`push/desktop-notification-startup.ts`   | 旧版忽略标记。沙盒禁止触发系统授权。                                                           |
| `profile` | `web/web-access.json`                             | `web/access-state.ts`、`web/service.ts`                    | 配置结构严格。设备按条目过滤，未知 `accessMode` 可能在旧版保存时丢设备。`credentials[].push.activityEnvelopeVersion` 可选，只取 2，且必须和 `activityDetails: 1` 一起出现。旧版忽略该字段。 |
| `profile` | `web-lan/web-access.json`                         | `web/access-state.ts`、`web/lan-service.ts`                | 同配对规则，另验证局域网绑定。                                                                 |
| `profile` | `web/attachments/store.lock`                      | `web/attachments.ts`                                       | 同库跨进程互斥。空文件不存会话数据，进程结束由系统释放锁。 |
| `profile` | `web/attachments/index.json`                      | `web/attachments.ts`                                       | 版本严格，读取失败时附件索引不可用。                                                           |
| `profile` | `web/attachments/requests.json`                   | `web/attachments.ts`                                       | 版本严格，读取失败时附件请求记录不可用。                                                       |
| `profile` | `web/attachments/{attachment-id}`                 | `web/attachments.ts`                                       | 附件原始字节，按 ID 写入和读取。                                                               |
| `profile` | `web/relay/{relay-key}/registration.json`         | `web/relay/manager.ts`                                     | 中继登记记录，读取失败时重新登记。                                                             |
| `profile` | `web/relay/{relay-key}/registration-pending.json` | `web/relay/manager.ts`                                     | 等待提交的中继登记记录，读取失败时重新登记。                                                   |
| `profile` | `web/relay/{relay-key}/device-key.pem`            | `web/relay/manager.ts`                                     | 私有中继密钥，验收只核对文件类型。                                                             |
| `profile` | `web/relay/{relay-key}/certificate.pem`           | `web/relay/manager.ts`                                     | 中继证书，失败时更新登记。                                                                     |
| `profile` | `web/relay/{relay-key}/roots.pem`                 | `web/relay/manager.ts`                                     | 中继信任根，失败影响中继连接。                                                                 |
| `profile` | `web/relay/{relay-key}/frpc-control.toml`         | `web/relay/manager.ts`                                     | 可重建的控制中继配置。                                                                         |
| `profile` | `web/relay/{relay-key}/frpc-preview.toml`         | `web/relay/manager.ts`                                     | 可重建的预览中继配置。                                                                         |
| `profile` | `web/relay/{relay-key}/verified-frpc`             | `web/relay/manager.ts`                                     | 校验过的自带中继执行文件快照，可重建。                                                         |
| `profile` | `web/relay/{relay-key}/verified-frpc.exe`         | `web/relay/manager.ts`                                     | 同一快照的 Windows 文件名。                                                                    |
| `profile` | `account/refresh.enc`                             | `account/service.ts`                                       | 系统加密的刷新数据，不可解密时需要重新登录。                                                   |
| `profile` | `menubar-glass-probe.json`                        | `menubar-glass-platform.ts`                                | 原生调用前写入、返回后删除的崩溃标记。降级到没有玻璃的版本后不会被读到，留着也没有作用。同版本残留时本版本停用玻璃；跨版本读到后删除；损坏内容按当前版本重写。只影响菜单栏弹窗材质；往返夹具不会触达，由 `menubar-glass-platform.test.ts` 覆盖。 |
| `profile` | `Local Storage/**`                                | Electron Chromium、窗口会话与偏好存储                      | 由 Chromium 管理文件格式，应用按各项校验。记录回执引用和显示偏好。会话活动栏偏好 `agentkib.session-activity-dock.preferred`（桌面及配对 Web 各自按来源共享）仅存布尔值，缺省常驻，窄窗临时开合不落盘。                             |
| `profile` | `Session Storage/**`                              | Electron Chromium                                          | 由 Chromium 管理文件格式，保存窗口生命周期内的状态。                                           |
| `profile` | `artifact-open/**`                                 | `ipc/artifact-actions.ts`                                  | 系统默认应用打开用的私有临时副本，可丢弃。启动和退出时清理，被系统占用时留到下次。旧版忽略。     |
| `profile` | `Local State`                                     | Electron Chromium                                          | 引擎 profile 状态。                                                                            |
| `profile` | `Preferences`                                     | Electron Chromium                                          | 引擎 profile 偏好。                                                                            |

<!-- persistence-registry:end -->

## 系统用户级运行锁

macOS 的 `~/.agentkib/antigravity-launch/account.lock` 是一个空文件，供使用同一登录环境的 AGY 宿主进程和系统终端互斥。ACP 进程持共享锁到退出，登录终端持独占锁到官方 CLI 退出。文件内无状态，旧版忽略。新版不在使用中替换该文件。`native-login-handoff.ts` 管路径和租约。

## OpenCode 1.x 导入授权和原号记录

批准单 #40 限定三类私有落盘。共享 `agentkib.db` 保持 schema 15，附加 `opencode_import_authority_v1` 表和工作区登记、排除联动触发器。每个已登记工作区及目标类型至多一行。记录键、32 位十六进制代次、64 位十六进制范围摘要和生效位，不存授权范围明文。新增或改写别名、排除或移除工作区使受影响代次失效，与工作区变更同一事务。旧宿主读 schema 15 时保留附加表，其工作区写操作仍触发失效。迁移不回填授权。连接恢复、换根或降级期间若不能证明授权连续性，旧批准只能只读核实，重新使用需要明确授予新代。

三份 v2 文件沿用现有工作区哈希及原操作号目录。跨版本保留旧版识别的 v1 文件，不改原版格式。原样保留待核记录，旧宿主不列出独立 v2 文件。v2 出现后只按 v2 判定，发现 v1 计划、回执或见证混用时拒绝，文件残缺时保号待核。回退时关闭新版导入入口，保留空锁、授权行和待核记录，不因降级删除。仅在所有写者退出、待核项已逐笔处置、兼容期结束后方可另行清退。本片未启用导入或打开入口。

## 托管和编排账本

AGY 共享槽在首条 `session/prompt` 提交前，将真实会话 ID（`agyCreateSessionId`）、原生 ID 和 `agyLease` 中的槽、绑定代及租约身份写入原创会请求的 `managed_commands.evidence`，与 `dispatched` 阶段同事务提交。保留合成创会键与原回执格式。旧宿主可读原回执，忽略这些可选的关联证据。重新升级时保留原账本和槽；旧请求缺目标时继续按原工作区保守核查，无需回填。该关联只证明写入归属，不证明轮次或派生工作结束。

| 表                                                                                     | 主要读写模块                                                   | 旧版处理未知值和失败范围                                                             |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `managed_session_activity_v1` | `sessions/activity-storage.ts`、`sessions/activity-catalog.ts` | P36，统一报批单 01。`codex-managed/executions.sqlite` 内的私有表，每个受管代次一行，首批 Codex 和 Antigravity。`owner_key` 是用本机会话盐对数据域、工作区、Provider、规范会话及归属代次计算的 HMAC。`activity_ms` 保存最近已核实事件的 UTC 毫秒，`kind` 保存类别，`fact_digest` 保存事实 HMAC，`source_seq` 在可证时保存原入账序号。只在首次有效写入时建表，不含正文、路径副本、凭据和逐帧事件。删除、交还或绑定退役时按旧代清退。归档、移出 Worker、持租约的进程重启和索引重建保留。旧宿主忽略并保留表，回升后重核归属。无证 AGY 旧行保留创建时间。共享 schema 版本、公开目录字段和 `agentkib.db` 版本均沿用现有值。 |
| `managed_bindings` | `sessions/managed-bindings.ts` | U323 ⑥、P42 C-D1。沿用本机 `codex-managed/executions.sqlite`，首次登记时独立建表和索引。保存受管会话、Provider 原生 ID、核验 cwd、工作区 ID 与可空规范根、盐纪元、库与槽、纳管方式和创建／退役时间。P42 在首次登记时添加可空 `origin_request_id TEXT` 以关联新建／交接的原请求号，并为 `provider-default` 绑定加入 `adopted-in-place`。旧行读作空关联。降级后旧宿主忽略列、保留新类型的原行，回升后仍可读取。槽归属跨纪元，退役行保留，仅活动绑定可补目录。`shared-slot` 限定为持有活动租约的受管登记，旧 K4 保留无法核验的绑定。Claude 和 Codex 沿用原有记录，`agentkib.db` 保持 15。 |
| `managed_antigravity_repairs_v1` | `agents/antigravity/resident-repair.ts`、`sessions/worker-restart-budget.ts` | 修复进度 09。首次写前预留时在 `codex-managed/executions.sqlite` 独立建表。记修复 ID、原会话／原生 ID、绑定身份与创建时间、槽／租约／宿主实例以及时间和阶段。自动重挂与显式重启共用每会话一小时三次。匹配原关闭和接回回执才结算，失联保留待核，已结行出窗后在下次预留时裁剪。旧宿主忽略并保留该表，降级期间不执行新表的互斥和额度合并。 |
| `managed_shared_slots` | `sessions/shared-slot-leases.ts` | K5 b。槽 ID 与规范认证目录的归属记录，首次预留时与租约意图同事务写入。记录保留，即使槽尚无绑定也不能复用该 ID。无凭据内容。旧版忽略此表，升级后复用归属证据。 |
| `managed_shared_slot_leases` | `sessions/shared-slot-leases.ts` | K5 b。沿用 `codex-managed/executions.sqlite`，首次预留时建表。每个规范认证目录保留最新租约，包括槽 ID、单调 epoch、宿主实例 ID、绑定盐纪元、可空 PID／PGID／启动时间、状态 `intent` / `active` / `retired` 和记录时间。未知状态、坏行或残缺建表使共享槽不可用。降级保留并忽略此表，重新升级后按原证据核验进程。这两张表不改变共享 `schema_version`。 |
| `runtime` | `<AGY 规范认证根>/.agentkib/shared-acp.lock`、`<AGY 规范认证根>/.agentkib/ledger-<数据目录 SHA-256>/`、同目录 `takeover-<原摘要>-<时刻>/` 和 `ledger-takeover-pending-<原摘要>-<新摘要>-<时刻>/`、`<数据目录>/antigravity/shared-slots/<slot_id>/` | `agents/antigravity/shared-process-ownership.ts` | macOS 共享槽进程的空锁文件按认证目录唯一，跨 AgentKib 数据目录也使用同一路径。持锁后验证空的归属目录，只允许原数据目录使用原租约账本。锁文件长期保留，持有至进程组退出可证且租约结清。归属目录默认保留。原属主显式释放时，在锁内核实进程组已退出并退役后删除自身标记；旧数据路径缺失时，只有锁可得、原路径摘要吻合且用户显式确认方可接管。原标记改名留证，接管中断时保留过渡标记，普通启动拒绝，已支持共享槽的旧版会把过渡标记视作其他属主，普通启动同样拒绝。进程 PID、组、内核启动时间写入已有租约表。共享槽为归属账本派生的私有目录，由 AGY 写入。旧版本继续使用自身默认库。降级保留槽和账本；升级后核验同一归属和进程再接回。 |
| `managed_commands` | `managed-ledger.ts`、`sessions/managed-receipt-retention.ts` | 新增可空列 `prune_after` 及两个触发器，为结清回执登记期限，旧版写入同样生效。结清 7 天后裁剪大载荷，旧版仍可读取墓碑中的原请求号和结论。未知阶段可能让旧版持续认为回执未结清。Devin 和 Antigravity 的排队汇报复用回执的 `projectAgentLeadCreatedAt` 核对主控代次。可选 `projectAgentReportRouting` 只记报告类型、来源和计时，正文留在队列。暂停或同代换设备时，编排先接回现有待投账本，再删队列项。编辑沿用原代次及路由。能识别为报告但缺代次的旧项按未派发结清。 |
| `managed_session_origins` | `managed-ledger.ts`、`agents/antigravity/create-first-write.ts` | 决策 #54。`codex-managed/executions.sqlite` 的私有表，保存 AGY 创会首写成功后确认的真实 `session_id` 与 synthetic create request、native/device/workspace/runtime/物理库身份、请求指纹和 claim 关联。只在 `accepted+completed` 结算事务内写入，不复制正文，不改写原 synthetic claim。续聊只把完整正本作为创会绑定证据，缺失或冲突 fail-closed。旧宿主忽略该表；没有正本的旧 synthetic create 不自动补录或授予续聊写权。 |
| `claude_host_states` | `claude-host-state.ts` | 行版本、队列结构和修订号有约束。v1 队列项的可选 `editedByDeviceId` 记录最后编辑者，`deviceId` 与 `originDeviceId` 保留原归属。旧版照常读写 v1 并忽略多出的字段，也会保留系统暂停。未知队列种类或阶段可能永远不派发。登录暂停沿用 `paused` 和 `reason: "claude-auth-failed"`，不识别该原因的旧版按用户暂停处理，需要手动恢复。开轮未执行的项保留原队列 ID 和独立旧回执，转用新派发号。部分执行的续跑沿用 `kind: "continue"`，`id` 使用 `claude-login-continue:` 加原轮次号去重。旧版能读到续跑项，但按旧优先级取队列。Claude 队列不存全局保持、账号或配置路径。派发前需用户处理的设置或工作区拒因沿用 v1 的 `paused` 与字符串 `reason`。旧版按普通暂停读取，可手动恢复。 |
| `dsh_queue_migrations` | `agents/dsh/dsh-queue-migration.ts` | 每个串行队列作用域和原请求一行。保存剪除的意图、暂存正文和原生附件证据。剪除核实后和队列生效在同一事务提交，退役后保留原请求号。剪除已确认而宿主提交被阻断时，`cutting` 行保留已核 `cutCursor` 和原副本，重开及回执重放均不再剪除或发布。可选的 `unknownSince` 记首次无法核实剪除的时间，重启后继续计时；旧记录从首次无法核实计起。旧宿主忽略该表，DSH 的宿主待发在再次升级时暂停等恢复。 |
| `worker_dispatches` | `orchestration/worker-dispatch-ledger.ts` | U308。仅存本机 `codex-managed/executions.sqlite`，首次派活时建表，沿用已有 schema 版本。每次派活一行，记录原请求号、主控和 Worker 会话 ID、工作区 ID、设备 ID、操作（发送、插话、排队）、来源（主控派活或宿主转发）、Worker 名称、角色标签、派活标题（最多 200 字）、正文的 UTF-16 起点、整段文字的 SHA-256 指纹、状态、原因和回执核对标记。不存正文。每个主控按写入顺序仅保留最近 2,000 次，写入时同一事务裁剪旧行，淘汰后对应工具行按普通工具行显示。移出 Worker 或释放主控后保留，主控会话实际删除时整批清理。手机和 Web 仅经按读取授权裁剪的派活卡投影取值。旧宿主忽略表。 |
| `worker_dispatch_queue_items` | `orchestration/worker-dispatch-ledger.ts` | U308。仅存本机，首次绑定宿主排队派活时创建。入队时在同一事务写入 Worker 会话 ID、稳定队列项 ID 和派活号。插话认领事务为该项记录插话请求号。调度尝试号只由队列保存。对应记录随所属派活被裁剪或主控会话删除而级联清理。旧宿主忽略该表。 |
| `orchestration_leads`                                                                  | `orchestration-registry.ts`                                    | 行版本严格，一个坏版本可能影响全部委派。未知 Agent 条目可保留。合批封口后可选的 `batchDeadline` 只记录原窗口截止时间，供汇报超时提醒计时，旧版忽略。原有 `legacyUnconfirmedReports` 仍是正文数组，追加时保留最近 32 篇且正文合计最多 512,000 UTF-8 字节，从最旧整篇淘汰。结清记录区分路由扣留与未确认送达，不从数组位置推断。 扣留的旧汇报记为 `retained`，表示宿主扣下未投。正文受留档上限约束，单篇超过 512,000 字节时不留正文。以后放宽任何来源的单篇上限，同一 PR 中复核此规则。移交写入可选的 `previousLeadSessionId` 和 `transferredAt`，旧版照常读写并保留。 |
| `lead_report_submit_gates` | `orchestration/lead-report-submit-ledger.ts` | 用户决策卡 #11。与主控登记同库同事务。每个现任主控一行，记不可复用的登记 ID、开关代次、暂停 ID 和确认状态、旧发件箱是否已核验、当前宿主代及授权设备。暂停、合法恢复、移交或释放时封住未授予申请。释放只撤销当前登记。交接不改旧尝试的归属。 |
| `lead_report_submit_attempts` | `orchestration/lead-report-submit-ledger.ts` | 用户决策卡 #11。记录原生会话、工作区、绑定、终端实例、租约、宿主代、授权引用、原报告和最多 128 个成员、正文 SHA-256、回执模式、是否独立简报、不可复用的尝试号、可核实的执行进程与结算状态。正文留原汇报文件。无凭据及可重新消费的许可。每绑定最多 16 个受保护批次，全库至多 1,024 个新增占用，退役绑定的未结尝试仍占位。失联、换租和重启不删除占用。只在确认原件已退役、旧申请无法复活且去重责任已移交后清退终态。旧宿主忽略表，降级前先排空或隔离未决原件、核清旧写者，并落盘旧版可读暂停。沿用现有账本 schema 版本。 |
| `lead_report_submit_prior_outboxes` | `orchestration/lead-report-submit-ledger.ts` | 用户决策卡 #11。按终端绑定记录原生会话与目录会话，只记旧发件箱待核位。升级时遇到已有绑定且缺证明就登记，重连和空队列不清除。已核实旧写者退出后才能解除。仍待核的绑定在撤权后保留证据。 |
| `user_todos` | `orchestration/user-todo-store.ts`、`orchestration/lead-transfer.ts` | 待办回复在原 JSON 的可选 `reply.targetSessionId` 绑定实际目标。移交为已认领的早期待办补齐该键，尚未认领的恢复为待选。旧版忽略目标键，无法核对已移交条目的旧目标回执，升级后继续核对。 |
| `orchestration_released_worker_tasks` | `orchestration/released-worker-tasks.ts` | 取消主控或移出 Worker 时，同一事务保留仍可能迟到的任务身份与释放时间：没有开始且未证实未派发，或已开始且没有终报去重键。删除会话时清该会话的行，未开始的请求结清为未派发时由触发器清行。每会话最多 200 行，超出时删最早的行并记诊断。旧版照常读取委派与回执，回执触发器同样可清行。新版重启后继续过滤已留档的原轮次。 |
| `orchestration_report_keys`                                                            | `orchestration-report-keys.ts`                                 | 以原报告与轮次标识做去重。额度读取完成前的 `quota-turn:` 事件键记录已核实的终态，结清时与原轮次、报告键在同一事务替换，移出 Worker 时随其键清理。旧版忽略临时键，仍可读取原有格式的已结清键。                         |
| `user_todos` | `orchestration/user-todo-store.ts` | JSON 行的可选 `blockingNoticeIssued` 记录已发起阻塞提醒。旧宿主照常读写条目。新版编辑旧的阻塞条目时按已提醒处理。该字段只影响提醒去重。 |
| `quota_snapshot`、`quota_provider_status` | `quota.ts`、`store.ts` | 原生采样复用现有存储。快照逐来源整份替换，失败退避记在状态行。组织 ID 和账号键留在读取进程，旧采集缓存不进入原生额度回包。 |
| `quota_selector_migration` | `quota-projection.ts` | 按需创建内部表，不升共享 `schema_version`。每来源一行，按旧偏好选择的摘要分开记录，证据值仅含旧账号 ID 和邮箱，或「窗口不分账号」标记。随样本替换在同一事务写入，选择匹配后逐项清除，整行迁完就删。旧宿主及状态、快照和诊断回包不读取此表。受支持的升级起点已无旧选择后，按 U45 删除，至少保留到 0.38.0（含）。 |
| `claude_terminal_report_queues`、`claude_report_admissions`、`claude_report_handbacks` | `claude-report-delivery-ledger.ts`、`claude-bridge-reports.ts` | 新增表。0.37.2 只读每绑定的旧 JSON；再次升级要接收旧版写下的报表并按标识去重。可选的 `timing` 记汇报数、起算时间和来源范围。旧版照常投递，重写时可能丢失提醒计时。 |
| `conversation_read_*`、`claude_turn_meta`                                              | `read-state-ledger.ts`、`managed-ledger.ts`                    | 可补表和列，主要影响已读、终态和用时统计。                                           |
| `worker_report_*`                                                                      | `managed-ledger.ts`、`orchestration-service.ts`                | 可补表和列，主要影响报告卡和回放。                                                   |
| `managed_sessions`                                                                     | `agents/codex/managed-records.ts`                              | 未知键按现有 schema 丢弃，未知枚举可能仅该会话不可用。                               |
| `managed_usage_limits`                                                                 | `managed-ledger.ts`                                            | 保存额度保持，字段校验不符时旧版可能读取为无保持。                                   |
| `provider_activation_work` | `provider-policy-work.ts`、`provider-activation-work.ts` | Provider 激活隔离的旁表。0.37.4 忽略该表，仍能读镜像的队列暂停和额度保持；停放的汇报留在该版不消费的字段里。再次启用时按新出现的条目重做隔离。 |

`claude_host_states` 中的串行队列把明确未派发、需用户处理的拒因写入原有的 `paused` 和字符串 `reason`。旧版按暂停读取，可手动恢复。

DSH 从原生迁移后编辑的 v1 队项保留可选的 `dshQueueMigration.edit`。它记录本次编辑号和绑定原命令、稳定项、实际派送号、设备、运行代、修订及完整规范化输入的指纹。同事务将对应指纹和原修订写入该编辑的私有 `managed_commands.evidence`。不复制正文，不改变表、行版本或公开回执。旧版仍按已有队项格式读写。再次升级时，受支持的旧未编辑项可用原迁移签名核对，缺本次编辑证明的已编辑项保号保稿待核。

**串行队列内容与派送证据**

#1190 在现有 `executions.sqlite` 的 `managed_commands.evidence` 写入以下私有证据。适用范围是由本片宿主串行队列保管的个人双入口、DSH 已确认接管项、沿同一路径派送的受托项，以及 AGY 遗产项的显式作废。厂商原生队列、Claude 独立调度和普通直发沿用原账。共享数据库和队列的 schema 版本、命令认领版本、公开回执保持原格式。

| 私有段 | 写入点与读回方式 |
| --- | --- |
| `queueProofV1` | 以命令号标识一次事实。入队根、已受理编辑、实际派送认领、已生效撤回分别固定稳定队项、前一事件和对应摘要。原稿、编辑绑定本次完整规范化输入，派送认领绑定本次所用版次及真实编码。使用原命令封套的设备、作用域和版本，补齐有实际入参的原修订。撤回的正反关联覆盖原意图、稳定队项及当时实际派送号，已有附件保管关联继续使用。DSH 接管根使用已核实的原迁移签名和日志定位，原生回执继续按原规则结算。 |
| `queueTailV1` | 原入队行保留最后已提交事件号及摘要。入队、编辑、撤回的队项及回执与私有段同事务提交。普通撤回成功要求当前会话启动代，只移除指定原件并追加其原入队号（保留最近 200 条），随后在同一事务写入原尾与本次回执。任何写入遗漏、附带队列变更、旧代或缺代整笔回滚。派送首次持久认领核对旧尾，固定实际输入对应的版次，再推进尾。尾只用于检查完整性。旧文本根可重算原编码且无可能的撤回反证时，首笔新操作才可与首个尾一起提交。旧根不补造根段。缺版次或正文指纹的旧拒绝可供诊断，但不能生成新号。重启沿事件及反向归属重导唯一末版、每次派送及撤回，单凭尾、结果或队项副本不能取得派送资格。 |
| `archivedQueueDiscard` | 原设备显式作废 AGY 归档时，由队列提交器核对完整请求及独立取得的当前启动代，确认唯一目标的取消差量后，在同一事务写入该次 `queue-delete` 的 `managed_commands.evidence`。`itemId`、`originRequestId`、`attemptRequestId` 分别绑定稳定队项、原入队号和原准备派送号，`draftDigest` 核对保管原件。任一写入缺失时整笔回滚，已提交同号重放只读原回执，通用完成口也不能以迟到结果改写已决回执。原入队回执、正文、身份和时间留在原处。重读核对同一设备、会话、请求摘要和原件后，只确认本地作废。 |

不复制原输入和附件，不写附件路径、凭据或最终裁决。私证只在账本内消费，不进入回执、诊断或遥测。回执 7 天后继续按原规则裁剪大字段，私证、队项身份和封套随既有命令事实保留。队项和所有证据来源同时回退到同一快照，超出库内可区分范围。单侧缺失、旧包补写和记录冲突须保留待核，不从当前正文补证，也不因迟到回执撤销原意图已生效的撤回。

新版首次撤回可重算的旧稿时，先从写前队列取得原始受理链和尾部条件，再同事务更新原尾、队列和本次回执。提交前一并核对这三份结果。跨队列的身份冲突会阻止撤回。已证派送成功只改变目标的结清状态、待保留的附件引用和本次已知用量，保留原派送时刻及其它归属事实。清除已有持久额度保持时，额度和结清各推进一次修订。

旧包可读既有回执，但不执行新版证明。回退前停写并核对受影响队列已排空，或由目标旧包确实执行隔离。普通暂停及旧包忽略的私有字段本身不足以防止派送。无法隔离的待核队列维持在支持该证明的宿主上。再次升级按持久证据重新判定。旧包阶段若改过内容、派送或撤回，须先核清新旧记录关系；无法还原的项保号保稿。验收分开检查真包文件与回执往返、旧写入隔离及新版继续准入。

AGY 遗产项的归档从原队列和本地保管证据只读推导。汇报原件缺少成员和暂时缺少独立成员投影是不同的证据状态。修复投影不会改变已经归档的原件。统一许可入口拒绝归档及已作废对象的自动转移。显式作废沿用 v1 的取消状态，通过同一事务写入恰好一笔状态变更和原设备凭据，保留原件和原回执。旧包仍可只读同一账本，但不核新版归档或作废证据。带遗产项回退时没有旧包调度和写入保证。新版重开用同一原件和凭据重新核对，实际原生工作、失证和矛盾仍走原有保护。

从 0.39.3 起，Devin 和 Antigravity 的串行队列继续使用 `runtime/codex-managed/executions.sqlite` 的 `claude_host_states` v1，未新增表或列。纯文字项仍为字符串。带附件时 `work[].requiresAttachments` 为真，`input` 只允许开头一段可选正文及一至十个有序且唯一的 `acpQueuedAttachmentV1` 引用。每个引用仅含类型、UUID `id`、不含路径的 `name`、`mime`、字节数 `size` 和 SHA-256 `version`。引用不存文件内容或路径，直发组装器不接受这种类型。

沿用 `profile/web/attachments/` 的原文件、`index.json` 和 `requests.json`。以原设备、会话、入队请求号及有序内容指纹固定，入队、派发、写出前复核关联及文件。只在原入队 `managed_commands.evidence` 中记录 `queuedSubmission` 的项 ID、实际尝试请求号、状态及开轮时的轮次 ID，原受理结果不变。确定撤回记 `cancelled`，写出前记 `dispatched`，匹配原生终帧才记 `completed`。启动及无订阅时按原请求复查。已发文件先标入历史再解占，撤回的未发孤件沿用 24 小时草稿清扫。暂停、断连、凭据不足、结果未知及缺失回执都保留固定，不自动重发。整会话清理复查仍未结清或已被其他请求复用的文件。
沿用 `profile/web/attachments/` 的原文件、`index.json` 和 `requests.json`。以原设备、会话、入队请求号及有序内容指纹固定，入队、派发、写出前复核关联及文件。只在原入队 `managed_commands.evidence` 中记录 `queuedSubmission` 的项 ID、实际尝试请求号、状态及开轮时的轮次 ID，原受理结果不变。确定撤回记 `cancelled`，写出前记 `dispatched`，匹配原生终帧才记 `completed`。启动及无订阅时按原请求复查。Devin 仍为 `dispatched` 的附件轮阻止同会话发送后项；宿主重启继续从原入队回执核对。已发文件先标入历史再解占，撤回的未发孤件沿用 24 小时草稿清扫。暂停、断连、凭据不足、结果未知及缺失回执都保留固定，不自动重发。整会话清理复查仍未结清或已被其他请求复用的文件。待发队列或者已派发未结回执找不到对应请求固定时，按设备和会话保留相关文件，阻止跨日清扫、手删、会话清理及同作用域重建请求。后台账本暂不可读时暂停破坏性文件操作。纯草稿库没有请求账本仍有效。缺失、损坏或回退时按同批次保留并恢复队列库、请求账本、索引及原文件。若所有待发与未结证据也一起丢失，当前格式无法归属。新增带附件排队默认关闭。隔离验收可在 Runtime 设置 `AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS=1`，既有待发和未决项继续按原校验处理。
沿用 `profile/web/attachments/` 的原文件、`index.json` 和 `requests.json`。以原设备、会话、入队请求号及有序内容指纹固定，入队、派发、写出前复核关联及文件。只在原入队 `managed_commands.evidence` 中记录 `queuedSubmission` 的项 ID、实际尝试请求号、状态及开轮时的轮次 ID，原受理结果不变。确定撤回记 `cancelled`，写出前记 `dispatched`，匹配原生终帧才记 `completed`。启动及无订阅时按原请求复查。Devin 仍为 `dispatched` 的附件轮阻止同会话发送后项；宿主重启继续从原入队回执核对。已发文件先标入历史再解占，撤回的未发孤件沿用 24 小时草稿清扫。暂停、断连、凭据不足、结果未知及缺失回执都保留固定，不自动重发。整会话清理复查仍未结清或已被其他请求复用的文件。待发队列按原设备、会话、请求号核对完整、有序的附件 ID 及索引归属。固定缺失、为空、错指或少项时，按设备和会话保留相关文件。已派发未结的回执缺少原引用集合，匹配原生终态以前同样保留该范围。保护覆盖跨日清扫、手删、会话清理及同作用域重建请求。后台账本暂不可读时暂停破坏性文件操作。纯草稿库没有请求账本仍有效。缺失、损坏或回退时按同批次保留并恢复队列库、请求账本、索引及原文件。若所有待发与未结证据也一起丢失，当前格式无法归属。新增带附件排队默认关闭。隔离验收可在 Runtime 设置 `AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS=1`，既有待发和未决项继续按原校验处理。
沿用 `profile/web/attachments/` 的原文件、`index.json` 和 `requests.json`。以原设备、会话、入队请求号及有序内容指纹固定，入队、派发、写出前复核关联及文件。只在原入队 `managed_commands.evidence` 中记录 `queuedSubmission` 的项 ID、实际尝试请求号、状态及开轮时的轮次 ID，原受理结果不变。确定撤回记 `cancelled`，写出前记 `dispatched`，匹配原生终帧才记 `completed`。启动及无订阅时按原请求复查。Devin 仍为 `dispatched` 的附件轮阻止同会话发送后项；宿主重启继续从原入队回执核对。串行派发受理后，已结束的队列项在原 `input` 中保留最多十个原附件引用，移除正文。终帧匹配原入队号、队列项、实际尝试及轮次后，宿主仍需将原有序引用与请求账本及索引核对，先标入历史再解占。终态已确认但原引用缺失或关联损坏时保留该设备和会话的未决文件，可疑文件不记入历史。撤回的未发孤件沿用 24 小时草稿清扫。暂停、断连、凭据不足、结果未知及缺失回执都保留固定，不自动重发。整会话清理复查仍未结清或已被其他请求复用的文件。待发队列按原设备、会话、请求号核对完整、有序的附件 ID 及索引归属。固定缺失、为空、错指或少项时，按设备和会话保留相关文件。已派发未结的回执缺少原引用集合，匹配原生终态以前同样保留该范围。保护覆盖跨日清扫、手删、会话清理及同作用域重建请求。后台账本暂不可读时暂停破坏性文件操作。纯草稿库没有请求账本仍有效。缺失、损坏或回退时按同批次保留并恢复队列库、请求账本、索引及原文件。若所有待发与未结证据也一起丢失，当前格式无法归属。新增带附件排队默认关闭。隔离验收可在 Runtime 设置 `AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS=1`，既有待发和未决项继续按原校验处理。
沿用 `profile/web/attachments/` 的原文件、`index.json` 和 `requests.json`。以原设备、会话、入队请求号及有序内容指纹固定，入队、派发、写出前复核关联及文件。只在原入队 `managed_commands.evidence` 中记录 `queuedSubmission` 的项 ID、实际尝试请求号、状态及开轮时的轮次 ID，原受理结果不变。确定撤回记 `cancelled`，写出前记 `dispatched`，匹配原生终帧才记 `completed`。启动及无订阅时按原请求复查。Devin 仍为 `dispatched` 的附件轮阻止同会话发送后项；宿主重启继续从原入队回执核对。串行派发受理后，已结束的队列项在原 `input` 中保留最多十个原附件引用，移除正文。终帧匹配原入队号、队列项、实际尝试及轮次后，宿主仍需将原有序引用与请求账本及索引核对，先标入历史再解占。结算也核对原引用和索引的大小、SHA-256，并在附件库锁内读取整组原文件确认内容与文件状态。终态已确认但原引用缺失、关联损坏或任一原件缺失或发生变化时，保留未决占用与仍在的文件，整组不标记为已发。撤回的未发孤件沿用 24 小时草稿清扫。暂停、断连、凭据不足、结果未知及缺失回执都保留固定，不自动重发。整会话清理复查仍未结清或已被其他请求复用的文件。待发队列按原设备、会话、请求号核对完整、有序的附件 ID 及索引归属。固定缺失、为空、错指或少项时，按设备和会话保留相关文件。已派发未结的回执缺少原引用集合，匹配原生终态以前同样保留该范围。保护覆盖跨日清扫、手删、会话清理及同作用域重建请求。后台账本暂不可读时暂停破坏性文件操作。纯草稿库没有请求账本仍有效。缺失、损坏或回退时按同批次保留并恢复队列库、请求账本、索引及原文件。若所有待发与未结证据也一起丢失，当前格式无法归属。新增带附件排队默认关闭。隔离验收可在 Runtime 设置 `AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS=1`，既有待发和未决项继续按原校验处理。
沿用 `profile/web/attachments/` 的原文件、`index.json` 和 `requests.json`。以原设备、会话、入队请求号及有序内容指纹固定，入队、派发、写出前复核关联及文件。只在原入队 `managed_commands.evidence` 中记录 `queuedSubmission` 的项 ID、实际尝试请求号、状态及开轮时的轮次 ID，原受理结果不变。确定撤回记 `cancelled`，写出前记 `dispatched`，匹配原生终帧才记 `completed`。启动及无订阅时按原请求复查。Devin 仍为 `dispatched` 的附件轮阻止同会话发送后项；宿主重启继续从原入队回执核对。串行派发受理后，已结束的队列项在原 `input` 中保留最多十个原附件引用，移除正文。终帧匹配原入队号、队列项、实际尝试及轮次后，宿主仍需将原有序引用与请求账本及索引核对，先标入历史再解占。结算也核对原引用和索引的大小、SHA-256，并在附件库锁内读取整组原文件确认内容与文件状态。终态已确认但原引用缺失、关联损坏或任一原件缺失或发生变化时，保留未决占用与仍在的文件，整组不标记为已发。撤回的未发孤件沿用 24 小时草稿清扫。暂停、断连、凭据不足、结果未知及缺失回执都保留固定，不自动重发。整会话清理复查仍未结清或已被其他请求复用的文件。待发队列按原设备、会话、请求号核对完整、有序的附件 ID 及索引归属。固定缺失、为空、错指或少项时，按设备和会话保留相关文件。已派发未结的回执缺少原引用集合，匹配原生终态以前同样保留该范围。保护覆盖跨日清扫、手删、会话清理及同作用域重建请求。原 ID 按运行库证据保护，附件索引里的设备或会话错位不解除占用。发现未决但原 ID 无法定位，或运行库缺失及暂不可读时，保留该附件库的文件，跨日和重启不解除。磁盘上没有索引行的 UUID 文件无法证明是残缺上传，继续保留并计入 2 GiB 库容量。已核实归属、无其他占用的普通草稿和撤回项仍按原规则清理。纯草稿库没有请求账本仍有效。缺失、损坏或回退时按同批次保留并恢复队列库、请求账本、索引及原文件。若所有待发与未结证据也一起丢失，当前格式无法归属。新增带附件排队默认关闭。隔离验收可在 Runtime 设置 `AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS=1`，既有待发和未决项继续按原校验处理。
沿用 `profile/web/attachments/` 的原文件、`index.json` 和 `requests.json`。以原设备、会话、入队请求号及有序内容指纹固定，入队、派发、写出前复核关联及文件。只在原入队 `managed_commands.evidence` 中记录 `queuedSubmission` 的项 ID、实际尝试请求号、状态及开轮时的轮次 ID，原受理结果不变。确定撤回记 `cancelled`，写出前记 `dispatched`，匹配原生终帧才记 `completed`。启动及无订阅时按原请求复查。Devin 仍为 `dispatched` 的附件轮阻止同会话发送后项；宿主重启继续从原入队回执核对。串行派发受理后，已结束的队列项在原 `input` 中保留最多十个原附件引用，移除正文。终帧匹配原入队号、队列项、实际尝试及轮次后，宿主仍需将原有序引用与请求账本及索引核对，先标入历史再解占。结算也核对原引用和索引的大小、SHA-256，并在附件库锁内读取整组原文件确认内容与文件状态。终态已确认但原引用缺失、关联损坏或任一原件缺失或发生变化时，保留未决占用与仍在的文件，整组不标记为已发。撤回的未发孤件沿用 24 小时草稿清扫。暂停、断连、凭据不足、结果未知及缺失回执都保留固定，不自动重发。整会话清理复查仍未结清或已被其他请求复用的文件。待发队列按原设备、会话、请求号核对完整、有序的附件 ID 及索引归属。三条删除路径只在队列或回执与本机固定互证完整组后，才按原 ID 缩小保护范围。待发项用原内容指纹复算，正文已退役的已发项用原有序引用与仍在的固定记录互证。本机固定只剩 `settled` 时，若原回执仍显示已受理，必须能核实工作项或原请求的明确撤回。执行模式要与已受理回执和原生输入形态一致，退役的原生队列还要匹配独立发送回执，才排除附件占用。无法证实原组完整时保留整个物理库。会话清理已确认收走整组原件后，保留运行库仍可引用的结清固定记录供重启复核。保护覆盖跨日清扫、手删、会话清理及同作用域重建请求。原 ID 按运行库证据保护，附件索引里的设备或会话错位不解除占用。发现未决但原 ID 无法定位，或运行库缺失及暂不可读时，保留该附件库的文件，跨日和重启不解除。磁盘上没有索引行的 UUID 文件无法证明是残缺上传，继续保留并计入 2 GiB 库容量。已核实归属、无其他占用的普通草稿和撤回项仍按原规则清理。纯草稿库没有请求账本仍有效。缺失、损坏或回退时按同批次保留并恢复队列库、请求账本、索引及原文件。若所有待发与未结证据也一起丢失，当前格式无法归属。新增带附件排队默认关闭。隔离验收可在 Runtime 设置 `AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS=1`，既有待发和未决项继续按原校验处理。

跨日清扫、手删和已确认的会话清理在同一附件库锁内执行同一准入。索引归属、实物版本和本次删除条件均须核实，相关持有须有明确释放证据。先识别队列的附件标志，再解析输入。标志可见而原集合无法确认时保留受影响附件库。队列与请求账本看似一致但和可复算的原指纹冲突时同样保留。撤回已固定的项前先核对原关联，避免撤掉最后一份原引用。运行库曾缺失时，本进程不会把重建的空库当作恢复证据。

按原请求号查找独立受理回执及请求固定记录，再核对会话、设备和受理队列项。设备或会话冲突、缺少原受理、受理项不符或队列清空输入却无法证明已释放时，保留受影响附件库。按错误归属查不到记录不等于文件没有持有。证据修复后重新核对，普通草稿可继续清理。

旧格式在受管写入链连续、各库可读且无可见矛盾时，假定当前记录覆盖全部持有。终态归档按原规则清空正文，缺少复算输入时没有指纹核验结果，改用原入队受理、终态轮次、存续的有序引用、账本、索引和原件互证。如果运行库和请求账本一起回退到受理前，或旧归档剩余的记录被同时改写到与另一段合法历史无法区分，当前格式无法判断丢失的持有。已知回退须先隔离附件库并整体恢复。独立生命周期记录须在被恢复的数据之外；同库另加表不能识别整库回退，整目录恢复还要求最新代次证据在恢复目录之外。

升级无需迁移。回滚前停止新增受理与调度，先完成或撤回确定未发的项。未决项须隔离并整体保留队列库、请求关联、索引和原文件，不能保证保留时不得带未决项降级。0.39.2 重启后暂停，手动恢复也会因未知引用类型拒发并保留原项，预览可能为空。旧版没有这套解占保护，不能在旧版清理或改写未决项。回升后按原请求核对，不能据队列为空推断已撤回。

P31 的人工停止沿用同一行的 `paused`、`reason: "cancelled"` 和可选的 `userScheduleStopped`。仍有更强的暂停原因时保留原因。旧宿主能读取暂停并用原有操作解除。新版读取到旧宿主已解除的记录时清掉遗留停止标记。

托管 Codex 沿用 `serial-session-queue:` 作用域和现有 v1 工作项。原始请求号用于核对入队受理，独立派发号绑定原生用户项；原生写入前将工作项置为已派发，结果未知时保留原尝试号。旧宿主忽略 Codex 的串行队列作用域。回升后先核对原生状态，再按已有恢复规则处理保留的工作项。

## 复跑

在隔离 macOS arm64 运行器准备候选包，使用仓库的桌面构建。下载器可选填正式标签以固定对照。默认下载最新的已发布正式版本，每次核验 GitHub SHA-256、包版本、arm64、Developer ID、公证及 Gatekeeper。

```sh
roundtrip_root=$(mktemp -d)
node .github/scripts/download-desktop-persistence-stable.mjs "$roundtrip_root/stable" v0.37.2
pnpm --filter @agentkib/desktop build:electron
pnpm --filter @agentkib/desktop exec electron-builder --mac --arm64 --dir --publish never -c.mac.identity=null
node .github/scripts/run-desktop-persistence-roundtrip.mjs \
  "$roundtrip_root/stable/AgentKib.app/Contents/MacOS/AgentKib" \
  "$PWD/apps/desktop/release-electron/mac-arm64/AgentKib.app/Contents/MacOS/AgentKib" \
  "$roundtrip_root/result.json"
```

工作流只保留下载验证摘要和往返结果。真实用户数据、凭据与原生转录内容不上传。门禁按本次夹具实际触达的持久化路径和行为取证，登记中列出的其他路径仍可独立追加针对性的往返场景。
