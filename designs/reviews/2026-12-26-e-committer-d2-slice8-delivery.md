# D2 第三片第八刀交付：原生受理回执对象绑定

基线为 `origin/main@ba0bc394e`。本片只迁移 `acceptNativeControlReceipt` 的直接账本更新口。它现在在真实受理事务内核对 request/session/device/runtime 关系，取得对象绑定结算许可后才更新 `managed_commands`，并保留提交后读投影。未改 stop completion、移交、汇报或卡片投影。

## 验证

`native-control-evidence.test.ts` 与 `control-receipt-transaction-shapes.test.ts` 联合回归 `14,248/14,248` 通过。真实受理路径二次消费许可回归已加入。移除 `acceptNativeControlReceipt` 内部消费调用后该回归转红。根级类型、格式、架构门禁待推送后跑。

预备序列还剩约 1 个单元，优先核附件关联写口。该单元完成后明示「序列尽」。
