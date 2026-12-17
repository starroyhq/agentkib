# v0.39.5 发布夜 macOS arm64 runner 回退方案

## 结论

发布工作流当前把 arm64 包固定到 `macos-15`。GitHub 的 hosted runner 在高需求时会延迟启动，job 排队超过平台窗口后会被丢弃。`timeout-minutes` 只约束已经开始执行的 job，不能覆盖这段排队时间。

`macos-14` arm64 已在 2026-11-02 退役，不能作为当前回退标签。GitHub API `GET /orgs/starroyhq/actions/hosted-runners` 返回 404，明确显示 `GitHub hosted runners are not supported for this organization`。仓库自托管 runner 查询返回 `total_count=0`，因此当前没有可验证的 larger runner 标签。

本次采用同标签重跑加应急文档方案。发布维护者在原 workflow run 上执行 **Re-run failed jobs**。原 run 被丢弃时，取消仍在排队的同 tag run，再通过 workflow dispatch 选择同一个 `release_tag`。默认工作流保持 `macos-15`，preflight 继续锁定 tag、commit、版本和 main 祖先关系，构建 job 继续使用同一 `release_sha`。

## 产物与签名影响

两个标签都提供 arm64 macOS 15 环境。工作流仍运行相同的架构检查、electron-builder macOS 目标、Developer ID 签名、Apple notarization、stapler 验证、Gatekeeper 检查和启动 smoke。产物名称、部署目标和公证要求保持一致。

这项回退只改变 runner 选择。它不引入第二个并行产物，也不改发布 job 的 artifact 名称和校验逻辑。

## 验证范围

- YAML 解析和 release workflow helper 测试继续通过，tag 快照 checkout 与签名步骤保持原断言。
- 已完成 org hosted-runners 与 repo self-hosted-runners API 只读核查。
- 应急步骤写入 `docs/development/release.md`，不添加不可验证的 runner 标签。

官方依据：GitHub hosted runner 规格和 macOS arm64 标签见 [GitHub-hosted runners reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)。排队和 `timeout-minutes` 行为见 [Workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) 与 [GitHub-hosted runners](https://docs.github.com/en/actions/concepts/runners/github-hosted-runners)。macOS 14 退役公告见 [macOS 14 runner image retirement](https://github.blog/changelog/2026-10-01-github-actions-macos-14-runner-image-retirement/)。
