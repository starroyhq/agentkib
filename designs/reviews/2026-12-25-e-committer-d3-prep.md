# D2 第三片预备：通用写者与身份映射

日期：2026-12-25
基线：`main@815e56c71`，D2 第二片当前头 `fe73bd969`

本文件只记录施工准备，不改产品代码。第三片不重复 D1/D2 已覆盖的 Claude queue row 对象票、claim/handoff 票和撤回 O/D 垂链。

## 1. 未覆盖写口优先级

| 优先级 | 写口族 | 现状 | 选择理由 |
|---|---|---|---|
| P1 | `managed-ledger.ts` 的 `claimManagedCommand`、`dispatchManagedCommandInTransaction`、普通 `finishManagedCommand` | 认领、派发、完成可由独立账本根发生。串行队列已有宿主提交器，但这些通用入口仍可写 `managed_commands` 并影响 Q21/Q22 归属 | 影响面最大。必须区分串行受管请求与普通控制，串行请求只能消费根提交器绑定的对象许可，普通独立控制保留现有契约 |
| P1 | `control-receipts.ts` 的普通完成、预绑定、缺行补写 | 回执阶段和队列状态可脱离同一根。错会话/错请求/旧启动代可能形成身份映射漂移 | 直接触及 Q22，且是现有通用入口的主要旁路 |
| P1 | `worker-dispatch-ledger.ts` 的 worker card、queue-item mapping、settlement projection | 可选派工卡和队列映射在宿主根提交之后独立更新，通知从返回值派生 | Q19/Q24 的 O/D/I 关系必须在主后像中核验，卡片不应增权，主动作与卡片要能分离 |
| P1 | `worker-review/ledger.ts` 和审查结束调用 `withdrawWorkerQueue` | 审查结束可能另开根，复用撤回提案但不共享根计划 | Q24 真实生产入口，和工位移除必须使用同一事实适配器 |
| P2 | `queue-evidence-commit.ts`、`queue-private-evidence.ts`、`queue-evidence-snapshot.ts` | 私证、尾指针、附件和保留裁剪写入点多，部分已有独立许可 | 先逐口证明独立守卫，不能直接扩入 D2 queue schedule 票。若身份/回执关系写入受管表，迁入同一根 |
| P2 | `queued-acp-uploads.ts`、附件清理与 `control-receipts` 关联 | 附件写入有自己的证明，但队列撤回/结清会消费其关系 | Q24 的必需 I/D 组，优先复用现有 attachment ticket，证明失败不会清队正文 |
| P3 | retention、read-delivery、纯读投影 | 只读或提交后观察路径，原则上不授予写权 | 仅需审计证明纯读或在已确认提交回调之后运行，不扩大 D3 产品范围 |

## 2. 事务边界草图

第三片根所有者为受管 ledger transaction。收集阶段读取 `managed_commands`、队列原像、worker task/card/mapping、report/review relation 和附件证据，按可信 session、request、device、boot、revision、fingerprint 一次解析身份。处理器只提交 typed intent 和观察结果。

封定阶段由 `transitionAuthority` 为主动作、必需回执 O/D/I 和可选 card projection 分别产生对象绑定许可。主动作与必需回执属于同一根计划，卡片和通知只能作为提交后投影。缺任一必需对象、同号跨会话、旧代或相斥证据时整根回滚并保原号正文。提交后才发布实际已提交的卡片和通知集合。

`managed_commands` 普通入口不得直接替串行队列结清。普通控制若不涉串行队项，保持原独立事务和身份契约。相同 requestId 在串行域必须由 queue root owner 登记，其他入口构造性拒绝。附件、私证和报告关系只作为计划声明的必需效果，不能由“写了几行”反推许可。

## 3. 真实入口变异回归

所有回归通过真实入口执行，不直接拼代理状态：

- `queue.control(queue-add/update/delete)` 与 `SerialSessionQueue.schedule(schedule-prepare/schedule-dispatch)` 对照
- `claimManagedCommand`、`dispatchManagedCommand`、`finishManagedCommand` 真实 ledger API
- `withdrawWorkerQueue` 从 worker removal 和 review-finish 两个入口调用
- `WorkerDispatchLedger.registerTask/initial/reconcile` 真实 card/mapping 入口
- `controlReceipts` 普通完成和预绑定入口

每族至少保留一组正向和反向变异：

1. 主动作成功且 O/D/I 全匹配，恰一队项变化，恰一对应卡片投影。
2. managed command 的 session、request、device、boot、fingerprint 任一错位，零队项写、零清稿、零通知。
3. `worker_dispatch_queue_items` 交叉 mapping、外来 lead、外来 workspace、另一 card 侧写，主动作若独立可成，卡片保持不变且无卡片通知。
4. O 或 D 缺行、prepared/resolved 阶段不符、已在飞或结果未知，Q24 主动作保号保稿，零错误结清。
5. 主事务行写成功后 COMMIT 失败，重开原号仍可复核，票未消费，合法重试重新取票。COMMIT 成功后同票重放必须拒绝。
6. 删除通用反向核、身份绑定或必需效果检查，目标结果断言必须转红，而不是提前异常或 fixture 不可达。
7. 仅修改可选卡片时，主动作不被卡片归属阻断。卡片归属不明不得发该卡通知。

## 4. 与 Q19/Q24 的覆盖停止线

Q19 以“真实 queue-add 成功回执和精确新增 I 一次”为主动作成功条件，卡片仅是可选投影。Q24 以原 O、条件 D、队列后像和必需通知集合组成同一计划，缺一行整组回滚。每条变异记录数据库前后像、写集、原生帧数、通知对象、重开后的资格和原 requestId。

第三片不能以静态写口枚举代替运行期 chokepoint。审计清单只作漂移预警。未能迁入根事务的入口必须有明确独立守卫和正反变异，否则列为停止扩接的旁路。

## 5. 交付与回退

独立 PR 只包含通用 ledger/control receipt/card/review 对接及真实入口回归，不修改 3a/3b。先接 `managed_commands` + `control-receipts`，再接 worker card/review 投影。每组完成后运行根级 typecheck、oxfmt、相关 18k 子集和 evidence-consumer audit。若发现同一 requestId 能在两个根同时取得许可，停止继续扩接并先收紧根边界。

## 6. 覆盖审计接力

架构覆盖审计指出三组孤儿写者不能只在 D0 点名后留空。第三片对它们作如下明确归属：

| 写者 | 第三片处理 | 相交性证明或边界 |
|---|---|---|
| `lead-transfer` | 归入 D3 的 report/card 适配层，只处理移交摘要、原号保留和可选投影。移交主动作的原任务、正文与交接回执纳入同一根后像检查 | 与队列 O/D 共享同一物理 ledger 和同号关系，故相交。不能以 transferRevision 或返回摘要独立授予结清/派送许可 |
| 汇报取件 | 归入 D3 的 report/review 入口，先产出 typed fact，再由根提交器决定清稿、回列和通知 | 与 Q24 相交，因为汇报卡可能引用队项 O/D。纯读取历史、未产生写差量的取件路径保留独立只读证明 |
| `worker-dispatch-ledger` | 归入 D3 的可选 card/mapping 投影层。主动作提交后才写卡，卡片失败不反转主动作，卡片归属不明零通知 | 与主队列写相交于 mapping、worker task 和 O 回执。独立健康任务若无 queue item 关系，提供不相交证明并保留原独立守卫 |

### 生产切换闸

这些写者在草稿组合树中可以并行施工和互相试合。生产写端切换不随任一片单独交付发生，必须同时满足：

1. 未迁移写者已经逐口接入同一根提交器，或有机器可核的独立守卫和不相交证明。
2. D3 的 card、report、review 三组真实入口正反变异全部通过，通知只来自已确认提交后像。
3. D4 完成旧入口反查、全量消费边审计、机器遍历、持久化往返和平台门禁。

因此，第三片可以全速做草稿和独立 PR，但在 D4 总验前不得把任何新提交器接线解释为生产写端已经切换。
