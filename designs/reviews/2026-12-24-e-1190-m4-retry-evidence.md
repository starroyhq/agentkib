# #1190 D20 调度后继见证

2026-12-24，基线 `f591eec9d`，加本页对应的生产和常跑夹具增量。对应[架构普查 B2 / M4](2026-12-24-arch-dimension-audit.md#L101)与[普查 D20](2026-12-24-e-1190-dimension-census.md#L93)。

## 输入、裁决和后继

| 输入对照 | 冻结点与实际效果 | 常跑证据 |
| --- | --- | --- |
| Devin 无票、个人新增同版票、相同已成功原号重放 | 真实队列 SQLite、同 live 限额与修订，先记本地队首，再查 scheduleList/prepare。相同宿主代的新对象读取相同已存队列及原号回执，不能获得内存票。原实例新增个人输入可消耗一次票，真实适配器凭证记录 FIFO 首项；同号重放未改持久记录，也不再派送。 | `M4 personal queue-add/send grants a same-revision retry only for new admission`，分别通过两种入口。 |
| Devin 票已消费、换宿主代、重新显式个人新增 | 余项仍在列，消费后不可调度。新代显式 resume 保持已存队项且没有旧票；新个人输入后队首先交写一次。队首身份与原生写入序列同时查。 | 同上。 |
| Devin 原项全部移出、移出其中一项、修订变化及派送续点 | 固定限额，分别新建两票来源后撤完、只撤一项、只改修订。交权续点重复校验，已交给适配器的 claim 在重入时保留。 | 既有 `manual Devin quota retry`，重点是 `cancels a coalesced retry only when all its senders withdraw`、`discards all origins after a revision change` 和 `keeps a preflight claim on duplicate dispatch and rechecks withdrawal before native input`。 |
| Devin 委派、汇报同形入队 | 固定 queue-add 入口和限额，改变实际任务登记或主控汇报入口。入队回执须成功，原本地队首保持，调度表和准备不放行，观察零适配器写。 | `M4 delegated/report admission does not create a personal quota retry`。 |
| DSH 原生计数由 list/prepare 或 dispatch 看到 0、1、缺键 | 只变 live 计数，宿主队首、scope 与修订保持相同。0 才可放行；1 或缺键在准备前读取时零持久差量。准备后遇 1 或缺键时归还本许可的未交权 claim，保持队首及原尝试号、零写适配器、零新增回执。恢复为 0 后用新票、原尝试号写一次。 | `M4 lists and prepares DSH host work for native count …` 与 `M4 rechecks DSH native count … after preparation`，分别三格。 |
| DSH 已交适配器期间重入 | 固定原许可，第二次调度看到 1，仅拒重入。原 claim 保持，真实适配器调用数为一；原生拒 busy 后才结算。恢复为 0 后再取原队项，新的尝试号实际交写一次，后项不越队。 | `M4 leaves an already handed-off DSH permit to the native inbox gate`。原生闸由另一个常跑用例 `cannot start ahead of native input that arrives during preflight` 证明，分别向 nextTurn 与 nextStep 注入。 |
| 已交写并受理的修订差 | 保持受理证据固定，只改变完成前持久限额形态和拟修订增量，允许准确增量。D20 的进程内资格和 live 计数只参加前置资格和交权。 | 另跑 `serial-queue-settlement-shapes.test.ts` 的 `admits only the accepted settlement revision`，40 格。 |

队列状态来自真实 SQLite 宿主入口，生产 gate 观察实际送适配器与否。适配器夹具模拟原生命令写权和独立回执；原生 DSH 门另用真实插件代码验证，两种见证不重复累计。扫描本地后项、调度表可派、适配器交权、受理结清各自记录。取票后拒绝和已交权后的原生拒绝是不同前缀，前者保持原尝试号，后者由既有受理核验路径决定后继号。

D20 不与已交写后的修订差、无关事务列做笛卡尔积。Devin 票仅在 Devin 运行模式和现行限额下由本实例创建，DSH inbox 只在结构化 DSH 路径适用。重放无需执行业务回调，单独记回执回放和后续没有授权两项。每个生成格都固定另外两层来源。量化覆盖是两个个人入口、两个非个人入口、两次 DSH 观察各三值、一次已交权重入，共 11 个新增独立见证；复用定向 13 项及修订差 40 项分别计。

## 修复和门禁

- 初轮 8 绿 2 红。原因是 `schedule-prepare` 看了原生计数，`schedule-dispatch` 虽重新取 live，却只检查修订和调度状态，导致在计数变为 1 或缺失后仍实交适配器。两格都在适配器写入序列实际出现 1 次后失败。
- `serial-session-queue.ts` 在 `schedule-dispatch` 的匹配许可验证后、标记 sending 前消费当次 `nativeQueueEmpty(scope, live)`。误匹配、过期或已交权许可先由 `preparedPermit` 拒绝。已交权后的 native inbox 并发仍由原生端在真正执行处校验。
- 独立测试 11/11，邻近定向 13/13，结清修订 40/40。根级 `pnpm typecheck`、两文件 oxfmt 以及 `git diff --check` 通过。

独立 Git archive 基线叠加本轮两文件，关闭 Vitest 测试和模块缓存，测试基线 11/11；逐次只改一处，15 次变异触发 21 个断言失败。去掉 dispatch 重查 2；误纳 1 为零 3；误纳缺键为零 2；拒绝合法零 1；不释放未交权 claim 2；允许重复使用在途票 1；两种个人入口分别不创票 1+1；两个入口分别给回放补票 1+1；委派、汇报各误发票 1+1；不消费 2；不比较修订 1；不确认活动来源 1。机器记录 `/tmp/ak1190-m4-mutations.json`、驱动 `/tmp/ak1190-m4-mutate.py`、红基线 `/tmp/ak1190-m4-first.json`、邻近定向和修订差 `/tmp/ak1190-m4-adjacent.json`、`/tmp/ak1190-m4-settlement.json`。

复跑从 `apps/desktop` 执行 `pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1 test/serial-queue-retry-evidence.test.ts`。变异见证只绑定至机器记录内的基底和两个源文件摘要。
