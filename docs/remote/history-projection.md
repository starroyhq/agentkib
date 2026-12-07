# 会话提纲与摘要（D16 二期、D17、U197）

两条只读路由共用一个宿主历史投影接口，输出会话提纲、变更和来源。支持会话范围证明的运行时可以声明两项能力。Devin、Codex 和 DeepSeek Harness 提供各自的原生投影。Codex 读已核验的 rollout，DeepSeek Harness 在 macOS 和 Linux 上读已核验的本机 `.zstd`。其他来源继续使用已加载的历史。

| 方法及路径 | 请求 | 响应 |
| --- | --- | --- |
| `GET /api/web/v1/history/outline` | `sessionId`，可选 `cursor` | `historyVersion`、`complete`、`warnings`、`items`、`nextCursor`。每行有 `eventId`、`turnId`、`timestamp`、`kind`、按类型带 `userPreview` 或 `report`、可选 `assistantPreview`、`pageCursor`。按正常历史的轮次顺序返回。 |
| `GET /api/web/v1/history/summary` | `sessionId`，可选 `section=changes\|sources`。传 `cursor` 时须带所属 `section`。 | `historyVersion`、`complete`、`warnings`。无 `section` 时返回两区首批，指定分区时只返回该区。每区有 `available`、`total`、`rows`、`nextCursor`，不可用时可带已登记的 `reason`，计数为零、行为空且没有下一页。 |

## 协商与分页

- 两条均允许 LAN 预检。配对 Web、手机客户端与桌面本机读取共用数据契约。沿用会话历史的设备、会话、工作区及子代理归属校验，回包前再核验授权。不使用全局写入准入锁。
- `GET /access` 的 `sessionHistoryOutline: true` 和 `sessionSummary: true` 分开声明。每个会话在现有能力响应的 `features` 中按支持范围提供 `historyOutline`、`historyChanges`、`historySources`，每项沿用 `{ available, reason? }`。缺宿主能力时，索引沿用已加载正文，摘要分区隐藏。当前会话的能力未登记时不显示相应新增入口，已登记但暂不可用时置灰。旧客户端可忽略新增能力。
- 每份响应最多 2 MiB UTF-8（含信封）和 200 行。摘要两区首批共用限额，文件行各占一行，变更组的统计作为其文件行的附带信息。游标是不透明字符串，最多 1,024 UTF-8 字节。提纲按历史顺序，摘要在快照内顺序固定。下一页游标绑定已授权会话、路由、分区和 `historyVersion`。`nextCursor: null` 表示当前快照没有下一页。
- `complete` 表示扫描是否到达所选历史的末尾。扫描尚未结清时可以返回已有结果，`total` 是该快照中已发现的数量。重新首读可取得更新快照。`warnings` 使用共享登记中的固定值，表示预算达到上限、历史或子代理覆盖有限、编辑结果未证实、shell 等编辑未计或来源记录不全。即使扫描完成，也可能有覆盖警告。到达整体预算时以部分结果为准，客户端无需立即循环重读。
- 路由或分区的历史投影确实不可用时返回 404 `history-projection-unavailable`。摘要同时请求两个分区且仅一个可用时，可返回 200 并为另一区给出 `available: false`。合法但已失效的分页或跳转游标复用 409 `history-source-stale`，客户端可重读一次首批后再定位。格式错误沿用既有无效输入或无效游标错误。无权限沿用现有历史读取的拒绝形状。

## 锚点与内容

- 提纲行锚定原有历史页中的用户事件或 Worker 汇报。普通用户行的 `kind` 为 `user`，没有可见文字时取历史事件里首个附件或图片名称，没有名称时传空字符串。可靠的轮次和时间缺失时传 `null`。宿主按可见历史生成预览，用户最多前两行 200 字符，助手最多前三行 300 字符。对应的回复未记录时省略预览。
- 一行 `kind: "report"` 对应已加载索引的同一汇报分组。`report` 取代表项的 `workerName`、`kind`、`requiresUser` 和可选 `outcome`。代表项沿用 `sortWorkerReportEntries` 的顺序，优先取需要用户处理的汇报，再取 `occurredAt` 最早的汇报，同序时保留原顺序。`count` 为该行全部汇报的条数，与分组内的 `parts` 数及已加载索引的 `entries.length` 一致。客户端本地化标题。遇到无法识别的 `report.kind` 时省略标题，保留汇报行的淡色线。
- 跳转游标与摘要分页游标独立。向既有 `/events` 的 `cursor` 传 `pageCursor`，子代理则向 `/subagent/events` 传父会话 ID、`subagentId` 和 `cursor`。新游标命名空间由生成契约记录。现有请求参数和原游标语义保持原样。一页应包含对应 `eventId` 并遵守原历史工具配对规则。
- `/events` 和 `/subagent/events` 先按前缀分流，再调用对应分页器校验。JSONL 来源必须在 `history-v1-` 的 64 字节校验前识别 `ho1-`，Devin、DSH、Antigravity 也在各自的游标校验前识别。`ho1-` 字节上限为 1,024，格式不合法时返回现有的无效游标错误。
- `ho1-` 绑定来源身份、活动分支和已核实的页边界，带宿主 MAC。游标不含本机路径或凭据，读取仍须核验授权。同一来源和分支继续追加时，已确认前缀内的锚点仍可定位。来源身份或登记变化（包括截短或替换）、位置超出已确认前缀或活动分支切换都会使游标失效。内存缓存淘汰后可按已核验页界重建。宿主重启后，先前签发的跳转游标返回 409 `history-source-stale`。客户端重读一次首批，再用新游标定位。
- 变更按仓库或 worktree 与分支分组。组 ID 在同一摘要快照内稳定，翻页可重复组统计，`fileRows` 接续上一页。`changes.total` 是当前快照的不同文件数。每个组的 `files` 是该组的去重数；跨分支编辑同一文件时，整体仍按一个文件计，组计数不可直接相加。`added` 和 `removed` 是非负的编辑行数。同一调用只计一次。改名算一个文件。未知历史分支传 `null`，根名称和文件路径使用已获授权的显示名称与相对路径。
- 每份快照最多有一组 `rootStatus: "outside-git"`，收录 Git 之外的文件。该组 `root` 为 `""`，客户端本地化成「其他」，`branch` 为 `null`，文件路径沿用现有显示规则。已删除的 worktree 保留已记录的 `root` 和 `branch`，标为 `rootStatus: "missing"`。客户端置灰需要文件仍在的操作，历史 `anchor` 仍可用。省略 `rootStatus` 时沿用普通变更组的含义，`branch: null` 仍可表示历史分支未知。
- 删除文件计一项，文件行标 `deleted: true`。已知原内容时 `removed` 取原行数，原内容未知时 `added` 和 `removed` 均为 0。客户端对 `deleted: true` 且两项均为 0 的行省略行数。未提供 `deleted` 时沿用现有文件行含义。
- 只计本会话与获授权子代理中有成功结果的改文件工具。被拒、报错、中断、无结果的调用不计，未证实的结果进入覆盖警告。文件行用 `sessions` 记录已获准的会话归属，主会话与子代理编辑同一文件时在同组只列一次。有可靠落盘事件时可给 `anchor`。Git 每份快照每仓库根异步查询一次，只定位仓库、worktree、分支，优先采用原生记录中的历史分支。行数累计编辑量。
- 来源按 `image`、`link`、`search` 返回，`sources.total` 是该快照中的来源行数。图片只带受限名称（无名称时为 `""`，由客户端本地化）、`anchor` 和 `imageIndex`。`imageIndex` 是锚点事件在 `/events` 返回的 `images` 数组中从 0 起算的下标。宿主按原生记录确定数组顺序，与锚点页保持一致。客户端读锚点页，从对应的 `images[imageIndex].id` 取出已登记的引用，再用同一会话的 `/session-images` 取图。下标越界或指定项没有 `id` 时，只定位原事件，不取图或改取另一张。快照不保存短期图片引用，引用过期时重读锚点页重新登记。链接只带脱敏的目标，搜索词放在 `title`。已记录的搜索结果链接可独立成链接行。URL 和正文预览复用历史读取的脱敏与范围限制。响应不带补丁、图片数据、工具输出或未获授权的子代理信息。

## 宿主扫描约束

| 来源 | 首次和后续读取 |
| --- | --- |
| Codex、Claude | 工作线程扫原生 JSONL，按文件身份和已核验偏移续扫。新叶子脱离旧活动链时，从共同祖先重建提纲、变更和来源，包含 Claude 在同一文件内回退或改写。 |
| DeepSeek Harness | 能核验在线事件序号时按序号增量；其余由工作线程扫描本地 `.zstd`，按文件身份缓存。历史读取不占写锁，D16/D17 不依赖新增插件接口。 |
| Devin | 工作线程复用原生历史解析。先读全段，后续只在可证明原生偏移连续时增量。 |
| Antigravity | 同源与 `/events` 共用一次在途 ACP 回放和已核验快照，解码及投影在工作线程。已登记的 ACP 投影在 ACP 关闭或没有可核实回放时返回 `available: false`。 |

宿主按轮次结束或原生来源变化使结果待重建。Devin 当前以原生库和汇报账本版本为缓存键；重算的条目扫描限额为 2 万或 16 MiB，正文读取使用独立工作通道。同一来源的两条路由共用在途扫描。扫描全局最多两个，分片让位于用户当前请求的正文页。解析、解压、事件配对和 Git 查询均在后台，主线程只调度与合并有界结果。缓存仅内存，全局 64 MiB；单个扫描片不超过 16 MiB 或 2 万行。台架验收目标为每片主线程合并不超过 10 ms，千轮、约 100 MiB 会话首次扫描 1–3 秒，同时测量运行中追加后的旧锚点、首包和交互历史延迟。该投影不进入 `/live`。

Codex 的变更需要对应的成功补丁回执或已完成的原生文件变更事件。遇到记录损坏或原生回退时，仅投影之后可验证的活动记录，并报告覆盖有限。Codex 图片继续从普通正文读取。DeepSeek Harness 从原生事件序号和工具结果确定变更与网页来源，摘要包含超出正文最近一页的已验证记录。当前两个来源都在工作线程内有界重读。增量扫描和百 MiB 台架指标待验。

[共享类型](../../packages/runtime-protocol/src/history-projection.ts) · [共享样例](../../packages/runtime-protocol/test/fixtures/history-projection.json)
