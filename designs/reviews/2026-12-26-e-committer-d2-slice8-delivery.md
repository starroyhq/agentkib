# D2 第三片第八刀交付：原生受理回执对象绑定

基线为 `origin/main@ba0bc394e`。本片只迁移 `acceptNativeControlReceipt` 的直接账本更新口。它现在在真实受理事务内核对 request/session/device/runtime 关系，取得对象绑定结算许可后才更新 `managed_commands`，并保留提交后读投影。未改 stop completion、移交、汇报或卡片投影。

## 验证

`native-control-evidence.test.ts` 与 `control-receipt-transaction-shapes.test.ts` 联合回归 `14,248/14,248` 通过。真实受理路径二次消费许可回归已加入。移除 `acceptNativeControlReceipt` 内部消费调用后该回归转红。根级类型、格式、架构门禁待推送后跑。

预备序列还剩约 1 个单元，优先核附件关联写口。该单元完成后明示「序列尽」。

## #1248 修轮：runtimeBootId 进入持久证据核验

审查指出原受理查询只绑定 `requestId/sessionId/deviceId`，没有把持久 `evidence.runtimeBootId` 纳入实际 SQL 谓词。修复后，受理事务要求回执携带非空字符串 `runtimeBootId`，并要求账本证据中的同字段精确相等。换运行代和缺运行代均保持 `unknown`，不消费许可、不更新 `managed_commands`。旧账本缺启动代仍可被只读查询和历史投影看到，但不能借兼容路径获得受理放行，兼容不等于放宽错代核验。

新增真实 `acceptNativeControlReceipt` 路径的两个探针。仅替换 `runtimeBootId` 或删除该字段都拒绝并保持 `unknown`，随后使用原始完整回执仍可受理。临时移除生产 SQL 的 `runtimeBootId` 谓词时，两探针均转红，证明实际触达该核验点。原有受理与事务形状联合回归保持 `14,257/14,257`。
