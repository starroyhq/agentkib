# E6 变异矩阵真链对照

本矩阵只登记从生产入口进入目标阶段的变异。历史 `antigravity-shared-worker-host` 矩阵中的 helper 直调格不作为 E6 红证。

| 格 | 生产入口与目标阶段 | 防线调用点 | 绿基线 | 变异 | 红证解释 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| auth-supply | `antigravitySharedProcess.create` → `shared-process-host.spawn` | `supplyAntigravitySlotCredential` | `acp-native-launch.test.ts` shared credential supply，spawn reached only after file exists | remove supply call | `antigravity-login-required`，spawn zero | 已有实质覆盖 |
| writer-frame | `session-provider.control` → `AntigravityManagedRunner.send` → ACP writer | `AntigravityAcp.#write` / `observeD4Write(native-frame)` | `acp-native-launch.test.ts` production shared prompt，before/permit/native 三阶段 | remove writer/native-frame observation or writer write | healthy chain loses native frame / frame count mismatch | 已有实质覆盖 |
| withheld-settlement | `prompt-terminal` → `observeManagedCommandCompletion` → ledger transaction | result update + three lifecycle UPDATE + COMMIT | `managed-ledger-io.test.ts` 27 tests, including COMMIT failure rollback | fail COMMIT after result/lifecycle writes | exception, all five persisted columns byte-for-byte unchanged | 已补真实 COMMIT 格 |
| intent-snapshot | `session-provider.control` → `claimAntigravityControl` → `claimManagedCommand` | snapshot insert/immutable guard + replay gate | production snapshot before first prompt, replay missing proof rejects | remove snapshot write or replay gate | receipt becomes unknown/unproven, no resume | 已有实质覆盖 |
| continuation-gate | `WebReadRequests.managedControl` → provider continuation gate | `assertAntigravityShallowContinuation` | origin removed / identity/runtime/physical mismatch production tests | remove origin/identity gate | same production request would emit prompt instead of refusal | 已有实质覆盖 |
| dispatch-store identity | `managedControl` → `AntigravityDispatchStore.version/admitPrompt` | `cliDatabaseIdentity` comparison | physical trajectory replacement production test | remove physical identity comparison | replaced store accepted or native frame emitted | 已有实质覆盖 |

## 证据边界

现有六阶段 driver 的 `prove` 真实变异日志已保存于 `2026-12-29-strict-proof-authmaster2-v11/`。其中五格为临时生产调用点变异，且六阶段同一 driver 先完成 launch/create/continue/reject/preserve。`withheld-settlement` 的真实 COMMIT 注入由本轮 `managed-ledger-io` 生产入口回归补齐。矩阵不把 `not-run` 或测试启动错误计作红。

## E5 缺口结论

- auth-supply：`shared-process-host.ts` 真调用与缺源 fail-closed 已有 production launch 覆盖。
- writer-frame：`acp-native-launch.test.ts` 真实 shared owner writer 链覆盖 native frame，permit-only 负例在 `antigravity-acp-shared.test.ts`。
- withheld-settlement：本轮新增 COMMIT 失败格，确保二次 UPDATE/COMMIT 失败不产生半笔三层状态。
- intent-snapshot：生产 create/control claim 写入与 read/replay 缺证阻断已有覆盖。
- continuation-gate：生产 `managedControl` 续聊路径覆盖 origin、runtime、device、physical identity 失配。
- dispatch-store physical identity：生产 trajectory replacement 覆盖 dispatch-store 物理库再核验。

所有红证必须表现为目标防线移除后同一生产入口的错误放行、错误帧或错误结算。环境故障、helper 未命中和无目标对象的负向断言均不计入本矩阵。
