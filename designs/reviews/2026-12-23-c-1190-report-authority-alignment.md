# #1190 片 2 与 #1197 片 1 接口对齐核验

核对基线为 fix/agy-0410-facts-consumers，片 1 参考头为 ba6e122aa，入口文件为 packages/backend/src/sessions/transition-authority.ts。本文件只记录同构关系和差异，不在片 2 私自改用片 1 的类型。

## 已同构的部分

| 维度 | 片 1 transitionAuthority | 片 2 reportTransitionAuthority |
| --- | --- | --- |
| 入口形状 | 纯函数接收不可变 TransitionIntent | 纯函数接收不可变 ReportTransitionEvidence |
| 副作用 | 不读库、不发号、不调原生、不执行写入 | 不读库、不发号、不调原生、不清稿、不回列 |
| 结果 | 封闭 TransitionEffect | 封闭 allow / hold / reject |
| 缺证语义 | hold、activation-hold | hold，原因区分 missing-evidence / identity-changed / outcome-unknown |
| 旧事实保护 | 由 AttemptEvidence、EvidenceVector 和 revoked 控制 | 由报告号、正文、成员顺序、请求号、接收会话和代次控制 |
| 消费边界 | 由现有队列事务消费返回效果 | 由队首取件、移交回列和移交重核事务消费返回结果 |

片 2 的生产接线覆盖队列报告取件前核验、移交回列资格核验和移交重核结算。新增纯函数测试覆盖六类报告动作、健康路径、代次变化、正文变化、报告号变化、成员集合变化、缺独立证据和未知结果。

## 需要架构合龙的差异

1. **意图枚举不同。** 片 1 使用 facts / attempt / delivery / activation，片 2 使用 dispatch / attempt / take / settle / transfer / recover / return。片 2 的 take / transfer / return 是报告层动作，不能直接等同片 1 的 claim / handoff / recover，需要架构决定映射表。
2. **证据类型不同。** 片 1 的 EvidenceVector、AttemptEvidence 包含六轴证据和阶段。片 2 只核报告身份闭包，未携带 DeliveryStage、revoked、proposalValid 或 AttemptTransition。合龙时应由报告适配器把报告身份核验结果包装为片 1 的 facts 或 attempt，避免两套许可并行。
3. **效果词不同。** 片 1 有 settle-delivery、reserve-successor、activation-hold 等提交语义。片 2 只返回 allow / hold / reject，不直接授权清稿、计轮、换号或原生提交。这是有意的保守边界，最终是否由片 1 的效果类型取代，交架构裁定。
4. **持久阶段不同。** 片 1 的 activation 明确区分 settled / successor / unwritten / unknown / none。片 2 通过报告 verifyTarget、failure 和 outcome 表达待核，尚未建立同名阶段映射。
5. **范围字段不同。** 片 1 的入口按队列项目和执行阶段绑定。片 2 额外核正文和有序成员 ID，并要求报告请求号与接收会话匹配。接线时需保留这些报告专属字段，不能以通用执行号替代。

## 合龙建议

架构合龙时保留片 1 作为唯一生产许可入口，片 2 作为报告事实适配器。适配器输出片 1 可消费的 TransitionIntent，报告清稿、回列、计轮和换号继续只消费片 1 的效果。片 2 当前实现可作为合龙前的保守身份闸，合龙后应避免两个纯函数对同一报告各自给出独立放行结论。
