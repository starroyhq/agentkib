# D1 根所有权与首条垂链交付记录

日期：2026-12-25  
基线：`main@74f10344c`（包含 `#1190` 的 `d3c03c894` 与其后主线变更）

## 交付范围

D1 只接管 Claude 队列存储的两个产品写点：

- `writeQueueStoreRecord` 的新增和更新
- `deleteQueueStoreRecord` 的删除

两个写点都通过已经注册的 `claude_host_states` 提交器，使用一次性对象票。票据绑定数据库连接、队列作用域、完整旧值和完整新值。提交器在同一个 SQLite 保存点内执行精确的 insert/update/delete，随后读回目标行并确认后像，失败时回滚保存点并丢弃票据。原来非 serial 队列的 `INSERT ... ON CONFLICT` 直写已移除。

连接级行触发器仍只对 serial 行永久拦截。提交器在持有对象票时通过连接临时的 pending 标记让非 serial 队列行也能通过同一条精确写闸。这样不会把独立 Claude 状态域的外部兼容写者提前纳管，同时产品队列写本身不能绕过对象票。

这使正常入队、编辑和删除动作共享同一对象票路径，同时保留 `transition-write-sink` 对非队列 Claude 状态的既有独立守卫范围。把所有 `claude_host_states` 行一次性改成同一触发器会纳管独立状态、迁移夹具和旧读写域，造成超出 D1 的行为变化。该扩大范围留给 D3，在所有现役写者完成清点并迁移后再做，不能在本片用触发器扩大范围掩盖未迁移的写者。

## 验证

已通过：

- `managed-write-connection.test.ts`
- `serial-queue-commit-binding.test.ts`
- `serial-queue-settlement-shapes.test.ts`
- 3 个文件共 194 项，全部通过
- `git diff --check`

D1 未切换生产写口，也未改变协议、持久化格式或激活/恢复资格。D2/D3 仍需把报告、移交、原生帧及通用账本写者接入同一根所有者后，才能扩大 `claude_host_states` 的触发器保护范围。

## 未决边界

本片没有声称整张 `claude_host_states` 表已经构造性封口。以下直接 SQL 写者仍属于 D3 清点对象：迁移/归档状态、报告移交、历史兼容以及测试中的原始夹具。任何需要扩大到这些写者的变更，必须先在同一组合树迁移完写者并补独立反向见证。
