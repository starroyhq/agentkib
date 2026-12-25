# D2 第二片：claim/handoff 同事务交权票

日期：2026-12-25  基线：`main@815e56c71`

## 变更

`schedule-prepare` 和 `schedule-dispatch` 的 transition permit 仍在同一 `queue-store-commit` 根事务内验证，但不再在 `stage()` 阶段消费。提交器现在把票保存为当前根的受控提交效果，在 `writeQueueStoreRecord` 完成精确 `claude_host_states` 前后像写入、且保存点仍未释放时消费一次。行写失败、触发器中止或外层回滚都不会消费票。行写成功后，票的 live/recheck 和一次性对象身份仍需通过，随后才允许保存点释放。

这个边界覆盖 claim 与 handoff 两个动作。消费仍绑定原 scope、队项、请求、旧状态主题及对应写集。未改动厂商 ACP 帧写前核验，厂商等待仍在 SQLite 根事务外。

## 回归

- `apps/desktop/test/serial-queue-commit-binding.test.ts` 新增真实 `schedule-prepare → schedule-dispatch` 夹具。受保护队列行写入被触发器中止时，结果为 `control-outcome-unconfirmed`，队项进入既有未知保护态，且没有原生发送。
- `serial-queue-commit-binding.test.ts`：15/15
- `serial-queue-settlement-shapes.test.ts`：165/165
- 定向合计：180/180
- 变更源码与夹具 `oxfmt --check`：通过
- `pnpm --filter backend typecheck`：通过

## 边界

本片只迁移串行队列 claim/handoff 的票消费时点。撤回垂链已经由 D2 第一片落 main。报告/移交编排写者和通用 `managed_commands` 写者仍属于后续 D3 范围。
