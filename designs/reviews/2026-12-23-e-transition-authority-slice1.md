# 片 1 · 转移权威入口施工记录

基底为 #1190 `3d16be76f`，实现头为 `b6750d150`，PR #1197。该片只接入私证与队列的转移判定，不改变 #1190 的六轴规则、持久证据格式或公开回执。

## 实现边界

`packages/backend/src/sessions/transition-authority.ts` 是唯一纯转移入口。处理器提交 `TransitionIntent`，携带动作、证据和现场观察。入口只返回封闭的 `TransitionEffect`，不读取数据库、不发号、不调用原生适配器，也不执行清稿、写帧、换号或通知。

| 受保护动作 | 当前接线 | 入口返回的效果 | 写入仍由谁执行 |
| --- | --- | --- | --- |
| admit / claim | `personal-queue-attempt-facts.ts`, `serial-queue-dispatch.ts` | `allow` / `hold` / `reject` | 原有队列事务 |
| handoff / settle | `provider-policy-work.ts`, `upgrade-command-proof.ts`, `message-lead-reports.ts`, `serial-queue-dispatch.ts` | `settle-delivery` / `hold` / `reject` | 原有受控提交器 |
| renumber / recover | `serial-queue-dispatch.ts`, `provider-policy-work.ts`, `upgrade-facts.ts` | `reserve-successor` / `hold` / `reject` | 原有私证和队列事务 |
| withdraw / retain | 同一入口的动作域，效果只允许保留或拒绝 | `hold` / `reject` | 原有撤回事务 |
| 冷启动激活 | `claude-schedule-recovery.ts` | `activation-hold` / `settle-delivery` / `reserve-successor` / `allow` | 宿主状态事务 |

## 片 1 验收对照

- **E30**：旧随机后继仍先由 `queue-private-evidence` 和 `queue-dispatch-lineage` 提供证据，入口只消费 `recover` 意图。缺版本、角色、指纹或反向关系时返回 `hold`，不从当前尾推导可换号。
- **E32**：在线和重启都走 `activation` 意图。`claimed` / `dispatched` 在缺持久结清或存在未知时返回 `activation-hold`，只在已结清或已证唯一后继时返回对应效果。
- **S14**：新增入口的健康 `allow`、合法 `reserve-successor` 和缺证 `hold` 三组常跑断言，分别覆盖放行、换号和保守失败方向。
- **S15**：入口没有任何“成功回包即清稿”效果。`settle-delivery` 只由 `accepted` 判词产生，清稿和提交仍在原事务内，禁用事实入口会使定向套件转为 `hold`。

## 实际验证

- `pnpm typecheck` 通过，包含 backend、desktop、web。第一次运行因工作树缺少 `tsr` 二进制退出，离线安装工作区依赖后重跑通过。
- `pnpm --filter @agentkib/desktop exec vitest run test/evidence-adjudication.test.ts test/claude-host-state.test.ts --reporter=dot`：158 项通过。
- `pnpm exec oxfmt --check packages/backend/src apps/desktop/test/evidence-adjudication.test.ts`：通过。
- 远端 PR #1197 已创建，等待全平台门禁。片 0 与 #1190 既有审计未重写，片 1 当前未触碰 report 事务和 AGY 原生适配器。

