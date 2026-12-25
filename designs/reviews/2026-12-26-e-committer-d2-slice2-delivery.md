# D2 第二刀交付：委派队列项的派工卡对象绑定

基线为 `origin/main@5c18806a0`，本片只处理委派 `queue-add` 在宿主队列根事务内的
`worker_dispatches` 与 `worker_dispatch_queue_items` 绑定。

## 边界

- `bindWorkerDispatchQueueItem` 现在返回一次性绑定结果，并要求派工卡同时匹配
  `dispatchId`、`workerId`、`deviceId` 和 `operation=queue-add`。
- 已存在的映射只有在三元组 `workerId/workId/dispatchId` 完全一致时才幂等成功。
  其他冲突返回失败，调用方让同一队列根事务回滚，保留原队列、正文和回执。
- `SerialSessionQueue.control` 和 `appendClaudeQueuedInput` 都消费这个结果。
  委派路径缺卡、错请求号、错设备或映射冲突均 fail-closed。普通非委派队列不调用绑定，
  仍走原兼容路径。
- 未改 `lead-transfer` 主动作、汇报审查写、调度发送/结算、卡片摘要投影和普通发送。
  这些写口仍由 D2 根或后续片负责。

## 真实入口回归

`apps/desktop/test/serial-queue-delegation-evidence.test.ts` 使用
`SerialSessionQueue.control(queue-add, delegated=true)`，覆盖：

| 场景 | 结果 |
| --- | --- |
| 精确派工卡与委派队列项 | 既有 73 项组合回归全绿 |
| 无物理派工卡 | 拒绝，队列状态和映射无变化 |
| 请求号错配 | 拒绝，队列状态和映射无变化 |
| 设备号错配 | 拒绝，队列状态和映射无变化 |
| 普通非委派入队 | 继续接受，映射表保持不变 |

四个反向探针均在真实根事务中执行。临时移除设备比较、请求号比较、缺卡拒绝或
调用方失败处理时，相应拒绝断言转红。此前代理夹具中把多个请求号拼接为一号的做法
不作为证据。

## #1238 复审研判

复审的 `no such table: worker_dispatches` 不是合法生产路径。生产委派入口先经
`OrchestrationService.#send` 的 `WorkerDispatchLedger.registerTask(...); remember()`，
该调用在进入 `managedControl(... delegated=true)` 前创建 `worker_dispatches` 卡，随后
`SerialSessionQueue.control` 才写入队列项。因此委派 queue-add 的绑定校验适用范围没有
无卡例外。复审中失败的历史夹具只登记了 `orchestration_worker_tasks`，没有模拟上述物理
派工卡。已将 `serial-session-queue.test.ts`、`serial-queue-retry-evidence.test.ts` 和
`orchestration.test.ts` 的委派夹具改为真实 `WorkerDispatchLedger.registerTask` 入口，
并保留本文件的无卡、错请求号、错设备拒绝测试。

## 验证

- 定向回归：`serial-queue-delegation-evidence.test.ts` 与
  `worker-dispatch-history-projection.test.ts`，73/73。
- `pnpm --filter @agentkib/backend typecheck` 通过。
- `pnpm --filter @agentkib/desktop typecheck` 通过。
- 修改文件的 `pnpm exec oxfmt --check ...` 通过。
- `pnpm typecheck` 的 backend/desktop 通过，web 因本地缺少 `tsr` 命令未完成。
