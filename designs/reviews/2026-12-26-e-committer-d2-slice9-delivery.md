# D2 第三片末刀交付：附件关联写口

基线为 `origin/main@2824f9e02`。本片处理预备序列中最后一个未单独证明的附件关联写口。生产写入链是 `SerialSessionQueue.schedule` → `queuedUploadDispatch` → `attachment.started` → `commitUploadTransition` → `writeUploadObservation` → `writeQueuedUploadEvidence`。现有 `transitionAuthority` 与 SQLite 临时触发器已经在写入点绑定 `attachment-started/ended/withdrawn` 的对象许可，本片不改变产品判定，只补真实入口的调用点证明。

## 真实入口回归

`serial-session-queue.test.ts` 新增真实 ACP 队列附件派发回归。夹具通过 `AttachmentStore`、真实 `queue-add`、`schedule-prepare`、`schedule-dispatch` 和 `queuedUploadDispatch` 进入 `attachment.started`，spy 只捕获 `action === "attachment-started"` 且写集为 `command:attachment-started` 的生产许可，再对同一许可重放，重放被 `transition-permit-mismatch` 拒绝且账本附件状态保持 `dispatched`。临时移除 `writeQueuedUploadEvidence` 中生产 `consumeTransitionPermit` 调用后，该真实路径断言转红，证明探针触达附件写入口而非合成直测。

附件关联写口已有独立对象绑定。错误输入、错设备、错轮次和撤回归属仍由既有真实入口套件覆盖，未扩大本片范围。

## 验证

- `serial-session-queue.test.ts`：目标回归 1/1，完整文件基线 900 项待合并前复跑
- `native-control-evidence`、`control-receipt-transaction-shapes`、`quit-work` 与附件目标回归：前置总计 14,284 项通过
- 附件许可消费调用点移除变异：目标回归转红
- 根级 typecheck、oxfmt、架构门禁待本片完整套件结束后运行

**D2 第三片预备序列已尽。**后续进入写端切换封口，按 `writepath-switchover-audit` 逐口执行，不再新增 D2 预备写口。
