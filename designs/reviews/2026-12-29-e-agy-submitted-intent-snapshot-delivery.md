# AGY submitted intent snapshot 交付记录

日期：2026-12-29  
状态：进行中，产品代码和真实回归已完成，待架构终审

## 实现范围

- `managed_commands` 增加私有 `submitted_intent_snapshot` 与 `ledger_row_state`、`preservation_state`、`settlement_state` 四列。旧账本在 `openManagedLedger` 中迁移，缺失快照不从当前输入框补造。
- `claimAntigravityControl` 和 `claimAntigravityCreate` 在真实 `session-provider.control/create` 入口、任何 ACP 原生写入前，将正文、受控附件/历史引用、选项、intent/request/attempt、目标身份、生产入口和时点写入同一 claim 事务。
- 新增 SQLite immutable trigger，后续结算、terminal evidence 和 replay 路径不能改写首次快照。
- dispatch 与 settle/refusal/restart/unknown-preservation 路径同步三层状态。`accepted=true, completed=false` 与 `unknown` 均为 `unknown-unproven/withheld`，不释放写资格。
- `submitted-intent-state.ts` 收口状态映射，避免各入口自行解释 unknown。

## 生产入口证据

命令：

```text
pnpm --filter @agentkib/desktop exec vitest run test/antigravity-shared-worker-host.test.ts -t 'persists a submitted AGY intent snapshot before the native prompt|keeps a real claim receipt mismatched after production requestId mutation'
```

输出：

```text
Test Files  1 passed (1)
Tests  2 passed (2)
```

完整 AGY 宿主套件：

```text
pnpm --filter @agentkib/desktop exec vitest run test/antigravity-shared-worker-host.test.ts
Test Files  1 passed (1)
Tests  913 passed (913)
```

快照回归从 `f.web.managedControl` 真实入口驱动，读取同一 `managed_commands.request_id`。它验证普通 control 快照与 create 快照均存在，`ledger_row_state` 终态已写入，unknown 结果为 `preservation_state=unknown-unproven`、`settlement_state=withheld`，并验证直接改写快照被 `submitted-intent-snapshot-immutable` 拒绝。

## 变异红证据

控制入口变异：将 `claimAntigravityControl` 传给 `claimManagedCommand` 的快照参数替换为 `undefined`。

```text
Test Files  1 failed (1)
Tests  1 failed (1)
AssertionError: expected null to match object { requestId, sessionId, text }
MUTATION_EXIT=1
```

创会入口变异：将 `claimAntigravityCreate` 传给 `claimManagedCommand` 的快照参数替换为 `undefined`。

```text
Test Files  1 failed (1)
Tests  1 failed (1)
AssertionError: expected null to match object { operation: 'create', intentId, requestId, sessionId, text }
MUTATION_EXIT=1
```

两项变异均在真实 production entry fixture 中执行，未使用合成 helper 或手工建表。恢复生产调用后，目标回归重新通过。

## 其他检查

```text
pnpm --filter @agentkib/backend typecheck
$ tsc --noEmit

pnpm exec oxfmt --check <10 个受影响源码/测试文件>
All matched files use the correct format.

node scripts/check-architecture.mjs --base HEAD
Architecture baseline — Agent comparisons: 798 in 178 files; large product files: 25; compatibility markers: 1596 in 322 files; reverse package imports: 7; desktop src/electron runtime imports: 8; backend cycles: 4; Agent coupling: 228 names in 65 files; backend top-level files: 249
```

## 未声称完成的部分

- 本记录未替代独立终审。CI 远端门禁和跨平台复跑仍由审查席执行。
- 现有用户修改的 `designs/reviews/2026-12-28-rev-1282.md`、`.inflight-backups/`、`agy-shallow-acceptance-evidence/` 和 `apps/desktop/.vitest/` 未纳入本交付。
