# #1190 委派与派工历史最小对照

实现提交 `e3410ddee47480e779b1f4289d30fe39f7d91d48`，隔离变异树为该提交父头叠加这三个文件，三文件用 cmp 核对一致。业务输入使用合成任务、合成原生受理和实际 SQLite 持久化。每格读取完整派工行、映射和队列，通知回调通过独立连接读取提交快照。

## M2 委派与审查资格

| 来源格 | 冻结点、入口、实达后继 | 见证 |
| --- | --- | --- |
| 当前主控与当前工位均匹配 | 候选、取票、交权均通过。委派原笔交权一次，个人后项交权一次 | 新夹具 current lane。反向变异 lead-pause-is-not-queue-pause |
| 主控暂停而队列未暂停 | 对应项保留待发。个人项实际交权一次，无委派历史写入或通知 | 新夹具 lead paused before selection，既有 3 厂商 × 候选/取票/交权。变异 lead-pause-candidate |
| 相同登记但岗位换绑 | 在取票前或原生交权前分别变更岗位会话。交权均拒绝，原笔零帧、对应卡片收尾一次，队列维持未暂停且个人后项可交权 | 新夹具 lane changed before claim/handoff。变异 lead-lane-at-claim-and-write |
| 交权前丢失原登记 | 原笔拒发，原卡片按对应拒因收尾，其他委派和个人后项正常实派。原生拒发与未知须分开 | 既有 settles only the removed … 3 家。变异 worker-binding-at-handoff、delegation-refusal-successor |
| 编辑后的原任务 | 当前编辑号只作为线索，原入队回执与原任务登记供归属和暂停。编辑后撤去原登记拒绝，仅个人后项实派 | 既有 checks the original registration of an edited Devin delegation，以及 6 格原回执损伤、9 格错配。变异 edited-origin |
| 审查登记与委派登记独立 | 正常 host-forwarded 登记无法替代已准备交付记录。设备与现主控相同但与交付记录不符仍拒。另测两成员绑定、暂停原因、排队声明及终止 | worker-review-ledger 的 requires the pinned Claude review claim。变异 review-original-device、review-other-participant |

三格阶段对照验证候选选择、准备资格和交权分别裁决。换绑在取票前已经可见时，准备分支可取得候选票；该票仅绑定待尝试项，交权确认身份前不会发帧。已失登记和仍登记但错岗位分别取证。归档的个人、代办、汇报回调撤回形状与 M1 归档资格同一见证，本文不重计。

## M3 派工历史映射及通知

生成 2 种主动作 × 11 种持久前像或故障位置，共 22 格，全部执行。withdraw 走控制撤回，settle 走已真实进入交写点并取得合成受理的调度结清。除主事务回滚分支外，各格主动作成功并在新队列实例仍见健康后项。撤回零帧，结清一次原生边界。原号重放或同一结清观察重复到达不再改行或通知。匹配时通知回调从另一 SQLite 连接核到全部已提交效果，只对主控通知一次。

| 持久前像或故障位置 | 撤回 / 已受理结清预期 | 变异 |
| --- | --- | --- |
| queued、正确映射、steer NULL | 对应历史 not-dispatched / sent，清旧原因、观察位为 1，提交后通知一次 | queued-positive、notify-after-commit |
| 映射持他笔 steer 号 | 两路只完成各自主动作，卡片原样，零通知 | foreign-steer |
| 无映射 | 同上，无默认卡片可写 | absent-mapping |
| 映射属于另一工位 | 同上，不借用他方队项映射 | mapping-owner |
| 卡片属于另一工位 | 同上，命中映射也不授权写他方卡片 | card-owner |
| unknown，旧原因且已观察 | 两路按确证终态写入，清旧原因，提交后通知一次 | unknown-positive |
| 已 sent | 两路保留完整原行，包括旧原因与观察位，零通知 | terminal-cards |
| 已 not-dispatched | 同上 | terminal-cards |
| 派工投影后，主队列写触发 ABORT | 两路队列目标与卡片回滚，无通知。撤回无成功回执，故障移除后以原号重试。结清保留已经交写的阶段，故障移除后同一受理补结，始终只发一帧 | notify-after-commit |
| 派工 SQL AFTER UPDATE 触发 FAIL | 两路主动作正常完成，投影保存点回滚，卡片原样，零通知 | projection-savepoint |
| 派工 SQL AFTER UPDATE 触发 ROLLBACK | SQLite 已回滚父事务时两路皆报错，保持旧行且无通知；故障移除才可同号完成 | outer-rollback |

错误前基线的 20 格 18 通过，两个 AFTER UPDATE FAIL 格复现派工历史改行却无通知。局部保存点消除该差量漂移。父事务已被撤销须向主动作传播异常。若目标无行，仍走本来的零投影写路径。已有 Claude steer 正向/中断/拒绝/来源错误覆盖位于 claude-host-state 的 settles the original Claude dispatch after a queue retry and edit。它和 AGY 串行两动作不是乘积，沿用独立入口见证。

## 重放与计数

- 原两红 `/tmp/ak1190-m3-red.json`。
- 四套回归 1057/1057 `/tmp/ak1190-m2m3-verified.json`。
- 附上新实例读回后的两套 35/35 `/tmp/ak1190-m2m3-final-verified.json`。
- 单故障变异 18/18 检出、45 条目标断言报错 `/tmp/ak1190-m2m3-mutations-final.ndjson`，逐变异文件、测试名及原始结果随 JSON 路径。脚本 `/tmp/ak1190-m2m3-mutations.py`。全部禁用 Vitest 磁盘和文件模块缓存。
- 根级 `pnpm typecheck`、三文件 `oxfmt --check`、实现文件 `oxlint` 和 `git diff --check` 通过。
