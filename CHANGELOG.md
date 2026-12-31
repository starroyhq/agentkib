# Changelog

## 0.42.3

### English

- **Sending through state changes**: if the session state changes just before a message is sent, AgentKib checks again and uses the current send or queue path when it can do so safely. The original message is preserved for review if the outcome is uncertain.
- **Quieter composer**: empty drafts no longer show redundant send status text. Context compaction keeps a shortcut to jump to the latest boundary.
- **Sent video previews**: play supported video attachments directly in the conversation on desktop and paired Web.
- **Active Worker snapshot**: the host can report which Workers are running, waiting for input or approval, or in an unknown state. If the snapshot cannot be verified, the host reports it as unavailable.
- **Accurate queue resume results**: resume distinguishes a queue that actually resumed from one still held or blocked, and keeps the reason available for diagnosis.
- **Clearer history read failures**: temporary failures can retry within a limit. Source changes, missing history, lost access, and invalid cursors retain their distinct reasons.

### 简体中文

- **发送时状态变化**：点击发送后遇到会话状态变化时，AgentKib 会重新核验，并在安全的情况下按当前状态发送或排队。结果未确认时保留原稿供复核。
- **输入区降噪**：空草稿收起重复的发送状态文字。上下文压缩完成后保留跳到最新压缩边界的快捷按钮。
- **已发送视频预览**：桌面与配对 Web 可在会话中直接播放支持的视频附件。
- **活动 Worker 快照**：宿主可汇总运行中、等待输入或审批、状态未知的 Worker。无法核实快照时会明确返回不可用。
- **暂停恢复结果更准确**：恢复队列时区分已恢复、仍暂停和受阻，并保留原因供诊断。
- **历史读取失败分类**：瞬时故障可在限额内重试。来源变化、历史缺失、访问失效和游标无效分别保留对应拒因。

### 繁體中文

- **傳送時狀態變化**：按下傳送後若對話狀態改變，AgentKib 會重新核驗，在安全的情況下依目前狀態傳送或排入佇列。結果未確認時保留原稿供複核。
- **精簡輸入區**：空白草稿會收起重複的傳送狀態文字。上下文壓縮完成後仍可快速跳到最新壓縮邊界。
- **已傳送影片預覽**：桌面與配對 Web 可在對話中直接播放支援的影片附件。
- **活動 Worker 快照**：主機可彙整執行中、等待輸入或核准、狀態未知的 Worker。無法核驗快照時會明確回報無法使用。
- **暫停與恢復結果更準確**：恢復佇列時會區分已恢復、仍暫停及受阻，並保留原因供診斷。
- **歷史讀取失敗分類**：暫時性故障可在限制內重試。來源變更、歷史缺失、存取失效及游標無效會各自保留對應原因。

### 日本語

- **送信直前の状態変化に対応**：送信直前にセッションの状態が変わった場合、AgentKib は再確認し、安全に処理できる場合は現在の状態に応じて送信またはキューに追加します。結果が確定しない場合は、確認用に元の下書きを保持します。
- **入力欄の表示を整理**：下書きが空のときは重複する送信状況のテキストを隠します。コンテキスト圧縮後は、最新の圧縮境界に移動するボタンを残します。
- **送信済み動画のプレビュー**：デスクトップとペアリング済み Web の会話で、対応する動画の添付ファイルを直接再生できます。
- **アクティブな Worker のスナップショット**：ホストは実行中、入力や承認の待機中、状態不明の Worker を集計できます。検証できないスナップショットは利用不可として扱います。
- **キュー再開結果の明確化**：キューの再開時に、再開済み、保留中、ブロック中を区別し、診断用に理由を保持します。
- **履歴読み取りエラーの分類**：一時的なエラーは上限内で再試行できます。ソースの変更、履歴の欠落、アクセス権の失効、無効なカーソルは、それぞれの理由を保持します。

## 0.42.2

### English

- **More reliable Antigravity continuation**: continuation keeps the session origin and binding facts aligned with the original session, reducing false unavailable results for supported sessions.
- **Safer session and Worker controls**: workspace identity, report ordering, stop admission, interruption handoff, and session registration now fail closed with clearer state instead of targeting the wrong session or leaving controls blocked by unrelated reads.
- **Better history and refusal feedback**: proven fenced Antigravity history remains readable without an owner, while OpenCode snapshot failures preserve an actionable refusal reason.
- **Cleaner session and Insights surfaces**: repeated status text is removed while activity labels and accessibility feedback remain, the right-side Markdown panel uses the shared two-tier layout, and Insights refresh/model availability information is restored.
- **Model evidence and login consistency**: Devin model evidence, model-availability responses, and desktop Agent login management now preserve the information needed to explain choices and limits.

### 简体中文

- **Antigravity 续聊更可靠**：续聊继续沿用原会话的来源和绑定事实，减少受支持会话被误判为不可接回的情况。
- **会话与 Worker 控制更安全**：工作区身份、汇报顺序、停止准入、中断交接和会话登记按同一条归属链收敛，错配时安全拒绝，减少误投目标或被无关读取卡住控制按钮。
- **历史与拒因更清楚**：已证明的 fenced Antigravity 历史在无 owner 时仍可读取；OpenCode 快照失败会保留可行动的目标拒因。
- **会话和 Insights 更清爽**：移除重复状态文字，同时保留活动标签和无障碍反馈；右栏 Markdown 使用统一的双层排版；Insights 刷新和模型可用性信息恢复。
- **模型证据与登录更一致**：Devin 模型证据、模型可用性响应和桌面 Agent 登录管理保留解释选项与边界所需的信息。

### 繁體中文

- **Antigravity 續聊更可靠**：續聊繼續沿用原對話的來源與綁定事實，減少受支援對話被誤判為無法接回的情況。
- **對話與 Worker 控制更安全**：工作區身分、回報順序、停止准入、中斷交接與對話登記沿同一條歸屬鏈收斂，錯配時安全拒絕，減少誤投目標或被無關讀取卡住控制按鈕。
- **歷史與拒因更清楚**：已證明的 fenced Antigravity 歷史在沒有 owner 時仍可讀取；OpenCode 快照失敗會保留可行動的目標拒因。
- **對話與 Insights 更清爽**：移除重複狀態文字，同時保留活動標籤與無障礙回饋；右欄 Markdown 使用統一的雙層排版；Insights 刷新與模型可用性資訊恢復。
- **模型證據與登入更一致**：Devin 模型證據、模型可用性回應與桌面 Agent 登入管理保留解釋選項與限制所需的資訊。

### 日本語

- **Antigravity の継続を安定化**：継続時に元のセッションの起点とバインディングを引き継ぎ、対応済みセッションが利用不可と誤判定されにくくなりました。
- **セッションと Worker の制御を安全化**：ワークスペース ID、レポート順序、停止許可、中断引き継ぎ、セッション登録を同じ所属チェーンで検証し、誤った対象への送信を防ぎます。
- **履歴と拒否理由を改善**：検証済みの fenced Antigravity 履歴は owner がなくても読め、OpenCode のスナップショット失敗では確認可能な拒否理由を保持します。
- **セッションと Insights を整理**：重複する状態テキストを減らしつつ活動ラベルとアクセシビリティ通知を維持し、Markdown 右パネルと Insights の更新・モデル可用性表示を整えました。
- **モデル証拠とログイン情報を統一**：Devin のモデル証拠、モデル可用性応答、デスクトップ Agent ログイン管理で選択肢と制限を説明できる情報を保持します。

## 0.42.1

### English

- **Session-source scan recovery**: a failed source scan now retries with bounded exponential backoff instead of remaining permanently incomplete. Previously, one transient failure (such as a scan interrupted during an app restart) left the session catalog stuck on "could not be fully read" even though the underlying vendor CLI was healthy. Scans of the same source across workspaces are serialized so recovery cannot stampede vendor CLI processes, and catalog reads never trigger scans directly.

### 简体中文

- **会话来源扫描恢复**：失败的来源扫描现在按有界指数退避重试，不再永久停留为不完整。此前一次瞬时失败（例如应用重启期间被打断的扫描）会让会话目录一直停在「未能完整读取」，即使底层厂商 CLI 实际健康。同一来源跨工作区的扫描串行进行，恢复机制不会惊群厂商 CLI 进程；目录普通读取也不会直接触发扫描。

### 繁體中文

- **對話來源掃描復原**：失敗的來源掃描現在以有界指數退避重試，不再永久停留在不完整狀態。先前一次暫時性失敗（例如應用程式重啟期間被中斷的掃描）會讓對話目錄一直停在「未能完整讀取」，即使底層廠商 CLI 實際正常。同一來源跨工作區的掃描改為串行，復原機制不會對廠商 CLI 行程造成驚群；目錄一般讀取也不會直接觸發掃描。

### 日本語

- **セッションソーススキャンの回復**：失敗したソーススキャンは、有界な指数バックオフで再試行されるようになり、永久に不完全なまま残らなくなりました。これまで一度の一時的な失敗（アプリ再起動中に中断されたスキャンなど）で、ベンダー CLI が正常でもセッションカタログが「完全に読み取れませんでした」のままになっていました。同一ソースのワークスペース間スキャンは直列化され、回復処理がベンダー CLI プロセスを殺到させず、カタログの通常読み取りがスキャンを直接起動することもありません。

## 0.42.0

### English

- **Antigravity shallow support**: the strict private path has verified launch, session creation, continuation, refusal, preservation, and evidence-proof stages. Physical identity mismatches are refused before a native prompt is written.
- **Submitted intent snapshots**: if a managed submission cannot be resolved because its process exits unexpectedly, AgentKib preserves the original submitted intent and keeps it queryable. The intent is not resent automatically.
- **Terminal outcome reconciliation**: an unexpected process exit or missing terminal evidence is no longer reported as completed, and a cancellation with an unresolved successor is not reported as cancelled. Result, receipt, and ledger settlement states stay synchronized, while unresolved outcomes remain withheld for review.
- **Completion evidence binding**: a completed row is immune to reconciliation only when its completion observation, terminal witness, submitted-intent snapshot, and result identity are all present and agree. Missing or self-asserted terminal evidence is downgraded to withheld.
- **Lease-generation binding**: shared-slot completions must match the current active `leaseEpoch`, slot, binding host, and host instance. A late terminal from a retired owner cannot settle the next owner’s turn, while already verified historical receipts remain replayable.
- **Unknown send outcomes**: when AgentKib cannot prove whether a send was accepted, it keeps the original draft, request context, and receipt evidence for review instead of retrying automatically. Incomplete or mismatched receipts do not settle the request.
- **Retired shared history**: verified persisted Antigravity history can be read after a shared owner retires, while unverifiable history fails closed.
- **Queue and receipt protection**: receipt identity and runtime generation stay bound to the original request, preventing stale results from settling another attempt.
- **Companion mobile client**: this release carries no mobile changes; the mobile client ships separately.

### Known limitations

- The strict private proof was run with the external Antigravity app not holding the same owner. That evidence does not prove shared coexistence. Shared-owner behavior must be judged from its separate acceptance evidence.
- The real CLI cold-attach version window remains unproven. A changing CLI database/WAL or an existing external owner can leave attach unavailable, and this release does not claim that every such window can attach.

### 简体中文

- **Antigravity 浅支持**：严格私有路径已完成启动、建会话、续聊、拒绝、保全和证据证明六阶段验收。物理身份不匹配会在写入原生 prompt 前被拒绝。
- **提交意图快照**：托管提交因进程异常退出而无法确认结果时，AgentKib 会保留原始提交意图并支持查询，不会自动重发。
- **完成证据绑定**：只有完成观察、终态见证、提交意图快照和结果身份都存在且一致时，已完成行才会免于重核降级。缺失证据或仅自称完成的回执会降级为待核。
- **租约代次绑定**：共享槽完成必须匹配当前有效的 `leaseEpoch`、槽位、绑定主机和宿主实例。已退租 owner 的迟到终态不能结算下一 owner 的轮次，已经核实的历史回执仍可回放。
- **发送结果未知时保全**：AgentKib 无法证明发送是否受理时，会保留原稿、请求上下文和回执证据供复核，不会自动重发。不完整或错配的回执不会结清请求。
- **共享 owner 退出后的历史**：共享 owner 退出后，已核实的持久化 Antigravity 历史仍可读取，无法核实的历史会保持拒绝并安全收束。
- **队列与回执保护**：回执身份和运行代次继续绑定原请求，过期结果不会结清另一笔尝试。
- **手机伴随客户端**：本版无手机端变更，手机客户端单独发布。

### 已知限制

- 严格私有 proof 在外部 Antigravity App 未占用同一 owner 时完成。这份证据不等于共享共存已证实；共享 owner 行为仍须以独立验收证据判定。
- 真实 CLI 冷接回的版本窗口仍未证明。CLI 数据库/WAL 在核验期间变化，或已有外部 owner 占用时，冷接回可能不可用，本版不宣称这些窗口都能成功接回。

### 繁體中文

- **Antigravity 淺支援**：嚴格私有路徑已完成啟動、建立對話、續聊、拒絕、保全與證據證明六階段驗收。實體身分不符會在寫入原生 prompt 前被拒絕。
- **提交意圖快照**：託管提交因程序異常退出而無法確認結果時，AgentKib 會保留原始提交意圖並支援查詢，不會自動重送。
- **完成證據綁定**：只有完成觀察、終態見證、提交意圖快照與結果身分都存在且一致時，已完成行才會免於重核降級。缺少證據或僅自稱完成的回執會降級為待核。
- **租約代次綁定**：共享槽完成必須匹配目前有效的 `leaseEpoch`、槽位、綁定主機與主機實例。已退租 owner 的遲到終態不能結算下一 owner 的回合，已核實的歷史回執仍可回放。
- **終態回執同步**：程序異常退出或缺少終態證據時，不再誤報為已完成；帶有未決後繼的取消也不會誤報為已取消。結果、回執與帳本結算三層保持同步，未決結果繼續保留並等待複核。
- **傳送結果未知時保全**：AgentKib 無法證明傳送是否受理時，會保留原稿、請求上下文與回執證據供複核，不會自動重送。不完整或錯配的回執不會結清請求。
- **共享 owner 退出後的歷史**：共享 owner 退出後，已核實的持久化 Antigravity 歷史仍可讀取，無法核實的歷史會拒絕並安全收束。
- **佇列與回執保護**：回執身分與執行代次繼續綁定原請求，過期結果不會結清另一筆嘗試。
- **手機伴隨用戶端**：本版沒有手機端變更，手機用戶端另行發佈。

### 已知限制

- 嚴格私有 proof 在外部 Antigravity App 未佔用同一 owner 時完成。這份證據不等於共享共存已證實；共享 owner 行為仍須以獨立驗收證據判定。
- 真實 CLI 冷接回的版本窗口仍未證明。CLI 資料庫/WAL 在核驗期間變化，或已有外部 owner 佔用時，冷接回可能不可用，本版不宣稱這些窗口都能成功接回。

### 日本語

- **Antigravity の浅いサポート**：厳格なプライベート経路で、起動、セッション作成、継続、拒否、保全、証拠確認の6段階を検証しました。物理 ID が一致しない場合は、ネイティブ prompt を書き込む前に拒否します。
- **送信意図スナップショット**：管理対象の送信がプロセスの異常終了によって確定できない場合、AgentKib は元の送信意図を保持して照会できるようにします。意図を自動的に再送信することはありません。
- **完了証拠のバインディング**：完了観測、終端 witness、送信意図スナップショット、結果の ID がすべて存在し一致する場合に限り、完了済みの行を再照合で降格しません。証拠がない、または完了を自己申告しただけのレシートは保留に降格します。
- **リース世代のバインディング**：共有スロットの完了には、現在 active な `leaseEpoch`、スロット、バインドホスト、ホストインスタンスの一致が必要です。退役した owner の遅延終端が次の owner のターンを確定することはなく、確認済みの過去レシートは再生できます。
- **終端結果の整合**：プロセスが異常終了した場合や終端の証拠がない場合に、完了と誤って報告しなくなりました。未解決の後続処理があるキャンセルも、キャンセル済みとは報告しません。結果、レシート、台帳の決済状態を同期し、未解決の結果は確認のため保留します。
- **送信結果が不明な場合の保全**：送信が受理されたか確認できない場合、AgentKib は元の下書き、リクエストの文脈、レシートの証拠を保持し、自動再送しません。不完全または不一致のレシートは要求を確定しません。
- **共有 owner 終了後の履歴**：共有 owner の終了後も、検証済みの永続化された Antigravity 履歴を読み取れます。検証できない履歴は fail-closed で扱います。
- **キューとレシートの保護**：レシートの ID と実行世代を元のリクエストに結び付け、古い結果が別の試行を確定しないようにします。
- **Companion モバイルクライアント**：本リリースにモバイル側の変更はありません。モバイルクライアントは個別に公開されます。

### 既知の制限

- 厳格なプライベート proof は、外部 Antigravity アプリが同じ owner を保持していない状態で実施しました。この証拠は共有共存の証明ではありません。共有 owner の挙動は別の受入れ証拠で判断します。
- 実 CLI のコールド attach のバージョン窓は未検証です。検証中に CLI の DB/WAL が変化した場合や外部 owner が存在する場合、attach が利用できないことがあります。本リリースはそのすべての窓での attach を保証しません。

### Final review status / 终审状态 / 最終確認 / 最終レビュー状況

The final review confirms honest completion reporting, honest preservation after interruption, closure of the seventeen previously identified false-completion paths, and the seven core protections for ownership, identity, evidence, operation witnesses, atomic settlement, preservation, and restart reconciliation. The six remaining items below are evidence-depth or wording gaps, not observed product-risk findings. They are scheduled for additional evidence in 0.42.x.

终审确认：完成会如实报告，中断后会如实保全；此前发现的十七条“假完成”路径已封死，归属、身份、证据、操作见证、原子结算、结果保全、重启重核七项核心保护均已闭合。下面六项仍是取证深度或文档口径缺口，不是已观察到的产品风险，承诺在 0.42.x 补证：

1. 旧 owner 或旧端点的独立不可响应探针尚未在最终两组证据中单列。
2. 本次证明采用严格私有路径，不创建共享槽租约；共享槽共存的租约退役链另行取证。
3. 未决结果的 `completionObserved=false` 字段还缺最终证据中的逐字段见证。
4. 只读核验前后的 WAL、SHM、锁和数据库版本快照还未达到最高完整度。
5. 最终候选头上的生产调用点变异来源还需重新绑定并归档。
6. “进程死亡后才产生本地终端”的物理真空说明需要统一措辞，避免与杀前保全证据混读。

終審確認：完成結果會如實呈現，中斷後會如實保全；先前識別的十七條「誤報完成」路徑已封閉，歸屬、身分、證據、操作見證、原子結算、結果保全與重啟重核七項核心保護均已閉合。以下六項是取證深度或文件口徑缺口，不是已觀察到的產品風險，承諾在 0.42.x 補證：舊端點獨立探針、嚴格私有與共享租約的車道說明、`completionObserved=false` 欄位見證、WAL/SHM/鎖與資料庫版本快照、最終候選頭的變異來源，以及進程死亡後本地終端真空的統一說法。

最終レビューでは、完了結果の正直な報告、中断後の正直な保全、既知の17種類の誤完了経路の封鎖、所有者・ID・証拠・操作 witness・原子的な決済・保全・再起動照合の7つの中核保護を確認しました。残る6項目は証拠の深さまたは文言の調整であり、観測された製品リスクではありません。旧端点の独立探針、strict-private と共有 lease の適用範囲、`completionObserved=false` の明示、WAL/SHM/ロックと DB バージョンのスナップショット、最終候補の変異 provenance、死亡後ローカル終端の説明を 0.42.x で補います。

## 0.41.1

### English

- Fixed transcript ordering: live Worker reports and paginated history now merge in chronological order. Newer live entries could previously appear before older history pages in long sessions.
- The composer no longer displays verbose status text banners (sending echoes, queue state lines, processing notices). Genuinely blocked states are expressed by the disabled input itself, with the reason kept to a short tooltip. The underlying permission and queue logic is unchanged.
- Quote preview corrections: hovering a single-character quote no longer misattributes its source, and switching card nesting depth no longer triggers a React error.
- Linux minimal environments: session ownership checks now degrade gracefully when the process table is unavailable, instead of surfacing raw errors.
- Queue settlement reliability: withdrawal receipts and queue state changes now commit in the same transaction, and queue write tickets are consumed exactly once per committed transaction. Failed commits no longer lose legitimate retries.
- Devin sessions re-verify session-library read permission on cache hits instead of trusting a stale grant.
- Fedora RPM packaging declares its process-table dependency explicitly, fixing the release pipeline for minimal base images.
- Companion mobile client: this release carries no mobile changes; the mobile client ships separately.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0411).

### 简体中文

- 修复转录时序：实时 Worker 汇报与分页历史现按时间顺序归并。此前在长会话中较新的实时条目可能出现在较旧的历史页之前。
- 输入区不再显示大段状态文字条（发送中回声、队列状态、处理提示）。真正受阻的状态由输入框禁用本身表达，原因保留在简短 tooltip。底层许可与队列逻辑不变。
- 引用预览修正：悬停单字符引文不再错误归因来源；切换卡片嵌套深度不再触发 React 错误。
- Linux 精简环境：进程表不可用时，会话归属核验现在优雅降级，不再裸抛原始错误。
- 队列结算可靠性：撤回回执与队列状态变更现在同一事务提交，队列写入票按已提交事务恰好消费一次。提交失败不再丢失合法重试。
- Devin 会话在缓存命中时复核会话库读取权限，不再信赖过期授权。
- Fedora RPM 打包显式声明进程表依赖，修复精简基础镜像上的发布流水线。
- 手机伴随客户端：本版无手机端变更，手机客户端单独发布。

详见[升级指南](docs/UPGRADING.md#更新至-0411)。

### 繁體中文

- 修復轉錄時序：即時 Worker 回報與分頁歷史現按時間順序歸併。此前在長對話中較新的即時條目可能出現在較舊的歷史頁之前。
- 輸入區不再顯示大段狀態文字條（傳送中回聲、佇列狀態、處理提示）。真正受阻的狀態由輸入框禁用本身表達，原因保留在簡短 tooltip。底層許可與佇列邏輯不變。
- 引用預覽修正：懸停單字元引文不再錯誤歸因來源；切換卡片嵌套深度不再觸發 React 錯誤。
- Linux 精簡環境：進程表不可用時，對話歸屬核驗現在優雅降級，不再裸拋原始錯誤。
- 佇列結算可靠性：撤回回執與佇列狀態變更現在同一事務提交，佇列寫入票按已提交事務恰好消費一次。提交失敗不再遺失合法重試。
- Devin 對話在快取命中時複核對話庫讀取權限，不再信賴過期授權。
- Fedora RPM 打包顯式聲明進程表依賴，修復精簡基礎映像上的發佈流水線。
- 手機伴隨用戶端：本版無手機端變更，手機用戶端單獨發佈。

詳見[升級指南](docs/UPGRADING.md#更新至-0411)。

### 日本語

- 転写の時系列を修正：ライブ Worker レポートとページング済み履歴が時系列順にマージされるようになりました。以前は長いセッションで新しいライブ項目が古い履歴ページの前に表示されることがありました。
- 入力欄の冗長なステータステキスト（送信中エコー、キュー状態、処理通知）を廃止しました。真にブロックされた状態は入力欄の無効化自体で表現し、理由は短いツールチップに保持します。基盤の許可およびキューロジックに変更はありません。
- 引用プレビューの修正：1文字の引用にホバーした際の誤った帰属表示を修正し、カードのネスト深度切替時の React エラーを解消しました。
- Linux 最小環境：プロセステーブルが利用できない場合、セッション所有権チェックが生のエラーを出さずにグレースフルに低下するようになりました。
- キュー決済の信頼性：撤回レシートとキュー状態変更が同一トランザクションでコミットされるようになり、キュー書き込みチケットはコミット済みトランザクションごとに厳密に1回消費されます。コミット失敗時に正当なリトライが失われなくなりました。
- Devin セッションはキャッシュヒット時にセッションライブラリの読み取り権限を再検証し、古い許可に依存しなくなりました。
- Fedora RPM パッケージがプロセステーブル依存を明示的に宣言し、最小ベースイメージでのリリースパイプラインを修正しました。
- モバイル Companion：本リリースにモバイルの変更はありません。モバイルクライアントは個別にリリースされます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0411)をご覧ください。

## 0.41.0

### English

- Antigravity session recovery protection: after upgrading, queues and older in-progress work follow the new settlement and admission machine. Operations with confirmed ownership settle against their own receipts. Drafts and reports whose outcomes cannot be confirmed stay in verification instead of being sent again.
- Archived legacy drafts keep their original content and stay visually distinct from sendable items. An irreversible discard requires explicit per-item confirmation on the device holding current permission, and the full text must be expanded before confirming; mismatched receipts are shown as unconfirmed instead of success.
- Before a re-attached session opens new connections, the results of earlier repair requests are settled first. Re-verification now explains more precisely why an older session is still pending, using read-only evidence from a single consistent ledger snapshot.
- **The recovery machinery ships verified but dormant.** Existing Antigravity workstations remain in evidence review and do not resume automatically after installing this version. Activation is flipped by separate, independent verification and is not tied to this install.
- The composer on desktop and paired web now distinguishes ready-to-send, queued or follow-up, processing, and currently blocked states, each with its own icon. Blocked states explain why, and when the queue state cannot be read reliably the client says so instead of guessing.
- Codex history pagination keeps confirmed completion marks and durations for the same turn; entries merge once native completion evidence arrives.
- In sessions where the host provides compaction signals, the timeline shows context-compaction progress and the boundary beyond which compacted content can no longer be referenced. No signal means no speculation.
- Quote references render as structured previews that make the source clear and support jumping back to the original message. Same-session and cross-session origins are only labeled when verified.
- Removed the frequently appearing "last known queued messages" staleness label that showed up whenever browsing sessions without write access.
- Companion mobile client: this release carries no mobile changes; the mobile client ships separately.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0410).

### 简体中文

- Antigravity 会话恢复保护：升级后，队列和旧工作使用新版结算与准入机。能确认归属的操作按各自的回执结算；结果不明的旧稿和汇报保留待核，不会重复发送。
- 已归档旧稿保留原内容，并与可发送项区分。不可逆作废须在当前持有许可的设备上逐条确认，确认前必须展开全文；错配回执显示为「未确认」而非成功。
- 重新挂接的会话在开放新连接前，先结算此前的修复请求结果。重新核验使用同一账本快照的只读证据，更准确地说明旧会话仍待核的原因。
- **恢复机器随版验收但以冬眠态交付。** 现有 Antigravity 工位在安装本版本后仍保持证据待核，不会自动复活。激活由独立的验证流程翻转，与安装哪个版本无关。
- 桌面和配对 Web 的输入区区分可直接发送、排队或跟进、正在处理、当前受阻四种状态，各有图标；受阻时可查看原因。队列状态无法可靠读取时如实提示，不作猜测。
- Codex 历史换页时保留同一轮已确认的「已完成」和耗时；原生终态证据补齐后合并为一条。
- 宿主提供压缩信号的会话会显示上下文整理进度，以及整理后无法继续引用的边界。没有信号时不推测。
- 消息内引用使用结构化预览，便于看清来源和跳回原文；同会话与跨会话来源仅在核实后标注。
- 移除了在浏览无写权限会话时频繁出现的「上次读取的待发消息」标记。
- 手机伴随客户端：本版无手机端变更，手机客户端单独发布。

详见[升级指南](docs/UPGRADING.md#更新至-0410)。

### 繁體中文

- Antigravity 對話恢復保護：升級後，佇列和舊工作使用新版結算與准入機。能確認歸屬的操作按各自的回執結算；結果不明的舊稿和回報保留待核，不會重複傳送。
- 已歸檔舊稿保留原內容，並與可傳送項目區分。不可逆作廢須在目前持有許可的裝置上逐條確認，確認前必須展開全文；錯配回執顯示為「未確認」而非成功。
- 重新掛接的對話在開啟新連線前，先結算先前的修復請求結果。重新核驗使用同一帳本快照的唯讀證據，更準確地說明舊對話仍待核的原因。
- **恢復機器隨版驗收但以冬眠態交付。** 現有 Antigravity 工位在安裝本版本後仍保持證據待核，不會自動復活。啟用由獨立的驗證流程翻轉，與安裝哪個版本無關。
- 桌面和配對 Web 的輸入區區分可直接傳送、排隊或跟進、正在處理、目前受阻四種狀態，各有圖示；受阻時可查看原因。佇列狀態無法可靠讀取時如實提示，不作猜測。
- Codex 歷史換頁時保留同一輪已確認的「已完成」和耗時；原生終態證據補齊後合併為一條。
- 主機提供壓縮訊號的對話會顯示內容整理進度，以及整理後無法繼續引用的界線。沒有訊號時不推測。
- 訊息內引用使用結構化預覽，便於看清來源和跳回原文；同對話與跨對話來源僅在核實後標註。
- 移除了在瀏覽無寫入權限對話時頻繁出現的「上次讀取的待發訊息」標記。
- 手機伴隨用戶端：本版無手機端變更，手機用戶端單獨發佈。

詳見[升級指南](docs/UPGRADING.md#更新至-0410)。

### 日本語

- Antigravity セッション復旧保護：アップグレード後、キューと既存の処理中の作業は新しい決済・准入機に従います。帰属を確認できる操作はそれぞれのレシートで決済されます。結果を確認できない下書きや報告は再送されず、検証待ちとして保持されます。
- アーカイブ済みの旧下書きは元の内容を保持し、送信可能な項目と区別して表示されます。不可逆な破棄には、現在有効な許可を持つデバイスでの個別確認が必要で、確認前に全文を展開する必要があります。不一致のレシートは成功ではなく「未確認」と表示されます。
- 再接続したセッションは、新しい接続を開く前に以前の修復リクエストの結果を先に決済します。再検証では、同一台帳スナップショットの読み取り専用証拠を使い、旧セッションが保留中である理由をより正確に説明します。
- **復旧機構は検証済みですが冬眠状態で提供されます。** 既存の Antigravity ワークステーションは、このバージョンをインストールしても証拠確認の状態のままとなり、自動的には再開しません。有効化は独立した検証プロセスで切り替えられ、インストールするバージョンとは連動しません。
- デスクトップとペアリング済み Web の入力欄は、送信可能、キュー／フォローアップ、処理中、現在ブロック中の4状態をそれぞれのアイコンで区別します。ブロック時は理由を確認でき、キュー状態を確実に読み取れない場合は推測せずその旨を表示します。
- Codex の履歴ページングでは、同じターンで確認済みの「完了」と所要時間を保持し、ネイティブの終了証拠が揃った時点で1件に統合します。
- ホストが圧縮シグナルを提供するセッションでは、コンテキスト整理の進行と、整理後に参照できなくなる境界を表示します。シグナルがない場合は推測しません。
- メッセージ内の引用は構造化プレビューで表示され、出典の確認と原文へのジャンプが容易になりました。同一セッションか別セッションかは、確認できた場合のみ表示されます。
- 書き込み権限のないセッションを閲覧した際に頻繁に表示されていた「前回読み込んだ送信待ちメッセージ」ラベルを削除しました。
- モバイルクライアント：本版にモバイル側の変更はありません。モバイルクライアントは別途公開されます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0410)をご覧ください。

## 0.40.7

### English

- Unavailable Antigravity Workers now retry at progressively longer intervals. This reduces repeated background checks and keeps the host responsive. Desktop and paired web show when the next check can run.
- Native import verification now checks the model on both user and assistant messages. A model mismatch prevents the import from being marked verified or resumed as verified.
- Companion mobile client: the retry countdown keeps its original deadline when you leave and reopen the Worker overview. The mobile client ships separately.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0407).

### 简体中文

- Antigravity 工位暂不可用时，后台会逐步延长重验间隔，避免反复检查拖慢宿主。桌面和配对 Web 会显示下次重验时间。
- 原生导入时同时核对用户消息和助手消息的模型。模型不匹配时，导入不会被标为「已核验」，也不会以已核验状态恢复。
- 手机伴随修复：离开工位概览再打开，重验倒计时沿用原截止时间。手机客户端单独发布。

详见[升级指南](docs/UPGRADING.md#更新至-0407)。

### 繁體中文

- Antigravity 工位暫時無法使用時，背景會逐步延長重新檢查的間隔，避免反覆檢查拖慢主機。桌面與配對 Web 會顯示下次檢查時間。
- 原生匯入時會同時核對使用者訊息和助理訊息的模型。模型不符時，匯入不會標示為「已驗證」，也無法以已驗證狀態恢復。
- 手機伴隨修正：離開工位總覽再開啟，重新檢查的倒數仍沿用原截止時間。手機用戶端另行發佈。

詳見[升級指南](docs/UPGRADING.md#更新至-0407)。

### 日本語

- Antigravity Worker を利用できない間は、バックグラウンドでの再確認の間隔を段階的に延ばし、ホストへの負荷を減らします。デスクトップとペアリング済み Web には、次に再確認できる時刻が表示されます。
- ネイティブインポート時に、ユーザーとアシスタント両方のメッセージでモデルを照合します。モデルが一致しない場合は、検証済みとして記録または再開されません。
- モバイルクライアントの関連修正です。Worker の概要画面を閉じて開き直しても、再確認のカウントダウンは元の期限を維持します。モバイルクライアントは別途公開されます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0407)をご覧ください。

## 0.40.6

### English

- Fixed a queue refresh issue on desktop and paired web. If the session or its read access changes during a read, AgentKib asks you to refresh the outgoing queue.
- Adding an image while a session is running no longer turns the queue button into Stop while the upload is pending or has failed. Retry the upload or remove the failed attachment to queue the message again. Removing an attachment no longer shows a misleading session read error.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0406).

### 简体中文

- 修复桌面和配对 Web 的待发队列刷新。读取期间如果会话或读取权限发生变化，会提示重新读取队列。
- 修复运行中插入图片时，上传中或上传失败会把排队按钮变为停止的问题。重试成功或移除失败的附件后可以继续排队。移除附件时不再误报会话读取失败。

详见[升级指南](docs/UPGRADING.md#更新至-0406)。

### 繁體中文

- 修正桌面與配對 Web 的待傳佇列重新整理。讀取期間若對話或讀取權限變更，會提示重新讀取佇列。
- 修正對話執行期間插入圖片時，正在上傳或上傳失敗會讓排入佇列的按鈕變成停止按鈕的問題。重試成功或移除上傳失敗的附件後，可以繼續排入佇列。移除附件時不再誤報對話讀取失敗。

詳見[升級指南](docs/UPGRADING.md#更新至-0406)。

### 日本語

- デスクトップとペアリング済み Web の送信待ちキューの更新を修正しました。読み取り中にセッションや読み取り権限が変わった場合は、キューの再読み込みを案内します。
- セッションの実行中に画像を追加しても、アップロード中や失敗時にキューへ追加するボタンが停止ボタンに変わらなくなりました。アップロードをやり直すか、失敗した添付ファイルを削除すれば、再びキューに追加できます。添付ファイルを削除した際に、セッションを読み取れないという誤った通知も表示されなくなりました。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0406)をご覧ください。

## 0.40.5

### English

- Fixed a delay when returning to the desktop window with a large Codex session catalog. Conversation history and the message composer recover sooner.
- Codex now shows a consistent reason when a conversation action is unavailable, without exposing internal diagnostic details.
- AgentKib now verifies that an Antigravity session comes from the default CLI store before reconnecting. Sessions remain read-only when their source cannot be verified.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0405).

### 简体中文

- 修复 Codex 会话较多时切回桌面窗口后，历史和消息输入长时间等待的问题。
- 统一 Codex 会话操作不可用时的提示，去除其中的内部诊断细节。
- 修复 Antigravity 接回时的来源核验。只有确认会话来自默认 CLI 会话库才会接回，无法核实来源时保留只读。

详见[升级指南](docs/UPGRADING.md#更新至-0405)。

### 繁體中文

- 修正 Codex 對話較多時，切回桌面視窗後歷史和訊息輸入長時間等待的問題。
- 統一 Codex 對話操作無法使用時的提示，移除其中的內部診斷細節。
- 修正 Antigravity 重新接管時的來源驗證。確認對話來自預設 CLI 對話資料庫後才會重新接管，無法驗證來源時維持唯讀。

詳見[升級指南](docs/UPGRADING.md#更新至-0405)。

### 日本語

- Codex のセッションが多いとき、デスクトップウィンドウに戻ると履歴の表示やメッセージ入力が長時間待たされる問題を修正しました。
- Codex のセッション操作を利用できない場合の案内を統一し、内部診断の詳細を取り除きました。
- Antigravity のセッションを再取得する際に、既定の CLI セッションストアが保存元であることを確認するよう修正しました。保存元を確認できない場合は読み取り専用のままになります。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0405)をご覧ください。

## 0.40.4

### English

- After a Codex conversation is handed back, the last readable queue items can stay visible for reference. AgentKib refreshes the queue automatically when it regains access. Queue actions become available once the current list is verified.
- The desktop session directory and Worker drawer still show the Worker count. The count-based performance warning was removed in 0.40.3.
- Desktop web previews opened from conversation links now stop waiting after a timeout, explain why the preview could not load, and offer **Retry** when the failure can be retried.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0404).

### 简体中文

- Codex 会话交还后，上次读到的待发项可只读查看。AgentKib 重新接回后会自动刷新队列，当次列表核实成功后才开放编辑、移除或恢复操作。
- 延续 0.40.3 的改动，桌面会话目录和 Worker 抽屉继续显示人数，按人数触发的性能提醒已移除。
- 桌面端从会话链接打开的网页预览增加加载超时、失败原因和「重试」。遇到可重试的失败，可以直接重试当前页面。

详见[升级指南](docs/UPGRADING.md#更新至-0404)。

### 繁體中文

- Codex 對話交還後，上次讀取的待傳項目可唯讀查看。AgentKib 重新接管後會自動重新整理佇列，本次清單核實成功後才開放編輯、移除或恢復操作。
- 延續 0.40.3 的變更，桌面版對話目錄和 Worker 抽屜仍顯示人數，依人數顯示的效能提醒已移除。
- 桌面版從對話連結開啟的網頁預覽新增載入逾時、失敗原因和「重試」。遇到可重試的失敗，可以直接重試目前的頁面。

詳見[升級指南](docs/UPGRADING.md#更新至-0404)。

### 日本語

- Codex セッションを引き渡した後も、前回取得した送信待ち項目は参照できます。AgentKib がセッションを再取得するとキューが自動更新され、現在の一覧が確認できてから編集、削除、再開が可能になります。
- デスクトップ版の会話一覧と Worker ドロワーには引き続き人数が表示されます。人数に応じたパフォーマンス警告は 0.40.3 で削除されました。
- デスクトップ版で会話内のリンクから開くウェブプレビューに、読み込みのタイムアウト、失敗理由、再試行を追加しました。再試行できる場合は、現在のページをその場で読み込み直せます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0404)をご覧ください。

## 0.40.3

### English

- Fixed periodic background freezes while refreshing the Project Agent sidebar. This could briefly stall conversation and Worker status updates, especially on hosts affected by the December 21 Antigravity upgrade incident.
- Removed the desktop performance warning based on Worker count. The session directory and Worker drawer still show the count.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0403).

### 简体中文

- 修复刷新项目 Agent 侧栏时后台周期性卡住的问题。受 12 月 21 日 Antigravity 升级事故影响的宿主更容易遇到这种卡顿，会话和 Worker 状态会短时间停止更新。
- 移除桌面端按 Worker 人数触发的性能提醒。会话目录和 Worker 抽屉继续显示人数。

详见[升级指南](docs/UPGRADING.md#更新至-0403)。

### 繁體中文

- 修正重新整理專案 Agent 側邊欄時，背景程序週期性卡住的問題。受 12 月 21 日 Antigravity 升級事件影響的主機較容易遇到這種停頓，對話和 Worker 狀態會短時間停止更新。
- 移除桌面版依 Worker 人數顯示的效能提醒。對話目錄和 Worker 抽屜仍會顯示人數。

詳見[升級指南](docs/UPGRADING.md#更新至-0403)。

### 日本語

- プロジェクト Agent のサイドバーを更新する際に、バックグラウンド処理が周期的に止まる問題を修正しました。12 月 21 日の Antigravity アップグレード障害の影響を受けたホストでは、会話や Worker の状態更新が一時的に止まりやすくなっていました。
- デスクトップ版で Worker の人数に応じて表示していたパフォーマンス警告を削除しました。会話一覧と Worker ドロワーには引き続き人数が表示されます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0403)をご覧ください。

## 0.40.2

### English

- AgentKib records verified Antigravity turn outcomes so later upgrades can recognize work that has already settled. A request confirmed as unsent no longer blocks later dispatches on its own.
- Dispatching a new task to an Antigravity Worker with no unresolved earlier work can reconnect it to its original conversation. For Workers that remain blocked, the desktop card explains what still needs verification and offers a read-only **Check again** action when available.
- When an Antigravity directory read is deferred, desktop and paired Web keep the existing conversations and mark the directory as out of date. A successful refresh clears the notice. Read failures still show their own warning.
- When an Antigravity conversation is busy, you can retry loading its history. Previously loaded messages and available turn controls remain accessible.
- Unconfirmed results and Antigravity approvals with no available decision appear in the information section. You can still open the original conversation.
- AgentKib keeps the repair limit for shared Antigravity conversations across restarts. A repair stays pending while AgentKib checks its outcome.
- Diagnostic reports now show the stages of an Antigravity approval, including when it was requested, when a decision was sent, and whether it timed out or was interrupted.
- Selecting text on desktop and paired Web preserves the colors of links, inline code, and syntax highlighting.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0402).

### 简体中文

- AgentKib 会记录已核实的 Antigravity 轮次结果，后续升级时可识别已经结清的任务。已明确拒绝且确认未发出的请求，不再被当作未决任务阻塞后续派工。
- 向没有未决旧任务的 Antigravity 工位派发新任务时，可以按原会话恢复派工。仍受限的工位会在桌面卡片上说明待核实的原因，按钮可用时可点「重新核验」做只读检查。
- Antigravity 目录读取延后时，桌面和配对 Web 会保留已有会话并显示「目录未更新」。刷新成功后提示消失，读取失败仍会显示相应告警。
- Antigravity 会话忙碌时，可以重试读取历史。已加载的消息与当前仍可用的轮次操作会保留。
- 「结果未确认」和没有可用选项的 Antigravity 审批移入信息区，仍可打开原会话。
- AgentKib 重启后会保留 Antigravity 共享会话的修复次数限制。需要核实结果的修复保持待确认。
- 诊断报告会记录 Antigravity 审批的各个阶段，包括发起请求、提交决定、超时或中断。
- 在桌面和配对 Web 划选正文时，保留链接、行内代码和语法高亮的原字色。

详见[升级指南](docs/UPGRADING.md#更新至-0402)。

### 繁體中文

- AgentKib 會記錄已核實的 Antigravity 輪次結果，讓後續升級辨識已結清的任務。已明確拒絕且確認未送出的請求，不會再被當成未決任務而阻擋後續派工。
- 向沒有未決舊任務的 Antigravity 工位派發新任務時，可以沿用原對話恢復派工。仍受限的工位會在桌面版卡片上說明待核實的原因，按鈕可用時可選取「重新核驗」執行唯讀檢查。
- Antigravity 目錄讀取延後時，桌面版和配對 Web 會保留既有對話並顯示「目錄未更新」。重新整理成功後會清除提示，讀取失敗仍會顯示相應警告。
- Antigravity 對話忙碌時，可以重試讀取歷史。已載入的訊息和目前可用的輪次操作會保留。
- 「結果未確認」和沒有可用選項的 Antigravity 審批會移到資訊區，仍可開啟原對話。
- AgentKib 重新啟動後會保留 Antigravity 共享對話的修復次數限制。需要核驗結果的修復會維持待確認。
- 診斷報告會記錄 Antigravity 審批的各個階段，包括發起請求、送出決定、逾時或中斷。
- 在桌面版和配對 Web 選取文字時，連結、行內程式碼和語法醒目提示會保留原本的文字顏色。

詳見[升級指南](docs/UPGRADING.md#更新至-0402)。

### 日本語

- Antigravity の確認済みのターン結果を記録し、今後のアップグレード時に処理済みのタスクを識別できるようにしました。拒否され、未送信と確認されたリクエストだけを理由に、後続のタスク送信が止まることはありません。
- 未確認の過去の処理がない Antigravity Worker に新しいタスクを割り当てると、元の会話で処理を続けられます。制限が残る場合は、デスクトップ版のカードに確認が必要な理由が表示されます。「再確認」が利用できる場合は、読み取り専用の確認を実行できます。
- Antigravity の会話一覧の読み込みが延期された場合、デスクトップ版とペアリング済み Web では既存の会話を残し、一覧が未更新であることを表示します。更新が成功すると表示が消え、読み込みが失敗した場合は対応する警告が表示されます。
- Antigravity の会話が処理中でも、読み込み済みのメッセージと利用可能な操作を維持したまま、履歴の読み込みを再試行できます。
- 結果が未確認の項目と、選択可能な操作がない Antigravity の承認は情報欄に移動します。元の会話は引き続き開けます。
- AgentKib を再起動しても、Antigravity の共有会話の修復回数の上限が引き継がれます。結果の確認が必要な修復は保留されます。
- 診断レポートに Antigravity の承認の各段階が記録されます。承認の要求、判断の送信、タイムアウトや中断を確認できます。
- デスクトップ版とペアリング済み Web でテキストを選択しても、リンク、インラインコード、構文ハイライトの文字色が保たれます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0402)をご覧ください。

## 0.40.1

### English

- Fixed a Devin draft staying in the composer after the host confirmed it was accepted. A late receipt clears the matching draft and preserves any edits you made while waiting.
- Worker reports appear as report cards when delivery is confirmed or the report is linked to its native message, even if the conversation has already been loaded.
- Antigravity directory diagnostics distinguish a failed or partial read from a successful one. Temporary failures are retried with a delay.
- On desktop and paired Web, the outgoing queue explains when the host cannot show it and offers a retry when a read temporarily fails. The resume action uses the current queue state.
- After upgrading, AgentKib keeps unconfirmed Antigravity work on record and blocks new writes in affected sessions while that work remains unresolved. A request confirmed as unsent stays unsent if the same request is retried, even after the block clears. When an Antigravity shared process exits, AgentKib can release its slot once the exit and ownership are confirmed.
- Select text in a conversation to quote it in your draft on desktop or paired Web. The desktop Worker drawer and the activity and tool-call rows now animate when expanded or collapsed. The desktop accent color keeps your indigo selection across restarts.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0401).

### 简体中文

- 修复 Devin 确认受理后原稿仍留在输入框的问题。迟到的回执会清除与该请求匹配的原稿，并保留等待期间的新编辑。
- Worker 汇报的投递或原生消息关联得到确认后，已打开的会话也能显示汇报卡片。
- Antigravity 目录诊断区分读取失败、部分可用与完整读取。临时读取失败会延后重试。
- 桌面和配对 Web 的待发队列会说明宿主何时无法提供队列，临时读取失败时可以重试。恢复操作依据当前队列状态。
- 升级后，AgentKib 保留尚未确认的 Antigravity 工作记录。在旧工作结清前，受影响的会话会拦住新的写入。已明确未发送的请求即使在解除阻塞后用原号重试，也不会再次派发。共享进程退出后，AgentKib 核实退出与归属即可释放原槽位。
- 桌面和配对 Web 支持选中会话正文并引用到草稿。桌面 Worker 抽屉、消息里的执行过程和工具调用行展开收起时都有过场动画。桌面靛紫主题色在重启后仍能保留。

详见[升级指南](docs/UPGRADING.md#更新至-0401)。

### 繁體中文

- 修正 Devin 確認受理後，原稿仍停留在輸入框的問題。延遲到達的回執會清除與該請求相符的原稿，並保留等待期間的新編輯。
- Worker 回報的投遞或原生訊息關聯獲得確認後，已開啟的對話也會顯示回報卡片。
- Antigravity 目錄診斷能區分讀取失敗、部分可用與完整讀取。暫時讀取失敗時會延後重試。
- 桌面版和配對 Web 的待傳送佇列會說明主機何時無法提供佇列，暫時讀取失敗時可以重試。恢復操作依據目前的佇列狀態。
- 升級後，AgentKib 會保留尚未確認的 Antigravity 工作記錄。舊工作結清前，受影響的對話會擋下新的寫入。已確認未傳送的請求即使在解除阻擋後以原請求重試，也不會再次派工。共享程序結束後，AgentKib 確認程序已結束且歸屬相符，即可釋放原先的槽位。
- 桌面版和配對 Web 可選取對話文字並引用到草稿。桌面 Worker 抽屜、訊息中的執行過程和工具呼叫列展開或收合時都有轉場動畫。桌面靛紫主題色在重新啟動後仍會保留。

詳見[升級指南](docs/UPGRADING.md#更新至-0401)。

### 日本語

- Devin が送信を受理した後も、入力欄に元の下書きが残る問題を修正しました。受理通知が遅れて届いた場合は、そのリクエストと一致する下書きだけが消去され、待っている間の編集は保持されます。
- Worker の報告の配信、または元のメッセージとの関連付けが確認されると、すでに開いている会話にも報告カードが表示されます。
- Antigravity のセッション一覧の診断で、読み込み失敗、一部のみ取得、全件取得を区別します。一時的な失敗が起きた場合は、間隔を空けて再試行します。
- デスクトップ版とペアリング済み Web では、ホストから送信待ちキューを取得できないときに理由を表示し、一時的な読み込み失敗の場合は再試行できます。再開操作には現在のキューの状態が使われます。
- アップグレード後も未確認の Antigravity の処理記録を保持し、処理結果が確定するまで対象の会話への新規書き込みを止めます。未送信と確認されたリクエストは、制限の解除後に同じリクエストを再試行しても再送されません。共有プロセスの終了と所有者を確認できた場合は、使用していた枠を解放します。
- デスクトップ版とペアリング済み Web で、会話内のテキストを選択して下書きに引用できます。デスクトップの Worker ドロワーと、メッセージ内の実行過程やツール呼び出しの開閉にアニメーションを追加しました。再起動後もデスクトップのインディゴのテーマカラーが保持されます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0401)をご覧ください。

## 0.40.0

### English

- Fixed spurious Worker dispatch failures under load: on hosts with large session histories, dispatch and session reads no longer collapse into repeated `request_failed` or "session open elsewhere" refusals. Real-time session snapshots now read native sources directly instead of passing through the dispatch ledger, removing the coupling that turned slow enumerations into phantom refusals.
- Worker dispatch refusals now distinguish a retiring shared connection from genuine conflicts and ordinary busy states, so the Project Agent retries at the right time instead of reporting a generic failure.
- Managed sessions now sort by verified activity: a Worker starting or finishing a turn moves its session up in the directory, while queued items, scans, and renames no longer count as activity.
- Privacy redaction now projects consistently: redacted content appears the same across archive, search, and handoff views. Drafts whose send outcome is unknown are no longer resent automatically, and Antigravity session drafts can be recovered by reopening the session.
- Hardened Antigravity local indexing: a damaged index now degrades gracefully instead of breaking the session directory, large histories keep full coordinate precision, and outdated index versions are retired.
- Antigravity history reads no longer depend on the catalog staying warm, so reopening an older session is faster and more reliable.

#### Known limitations

- Antigravity can still report partial directory coverage when its ACP list is unavailable. Tracked in issue #1119.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0400).

### 简体中文

- 修复负载下的派工误失败：宿主会话历史庞大时，派工与会话读取不再接连崩溃为重复的 `request_failed` 或"会话已在别处打开"拒绝。实时会话快照现在直读原生来源，不再经过派工账本——慢枚举连锁成幻影拒绝的耦合已拆除。
- 派工拒绝现在区分共享连接退租中、真实冲突与普通忙碌，主控得以在正确的时机重试，而不是收到笼统失败。
- 托管会话现在按已核实的活动排序：Worker 开轮或结束会把会话顶到目录前列，排队受理、扫描和改名不再计入活动。
- 隐私脱敏现在一致投影：脱敏内容在归档、检索和交接视图表现一致。发送结果未知的稿件不再自动重发，Antigravity 会话稿件重开会话即可恢复。
- 加固 Antigravity 本地索引：索引损坏时优雅降级而不是拖垮会话目录，大历史保留完整坐标精度，过时索引版本自动清退。
- Antigravity 历史读取不再依赖目录保活，重开较老会话更快更稳。

#### 已知限制

- Antigravity 的 ACP 枚举不可用时，目录仍可能提示部分可用。跟踪见 issue #1119。

详见[升级指南](docs/UPGRADING.md#更新至-0400)。

### 繁體中文

- 修正負載下的派工誤失敗：宿主對話歷史龐大時，派工與對話讀取不再接連崩潰為重複的 `request_failed` 或「對話已在別處開啟」拒絕。即時對話快照現在直讀原生來源，不再經過派工帳本——慢列舉連鎖成幻影拒絕的耦合已拆除。
- 派工拒絕現在區分共享連線退租中、真實衝突與普通忙碌，主控得以在正確的時機重試，而不是收到籠統失敗。
- 託管對話現在按已核實的活動排序：Worker 開輪或結束會把對話頂到目錄前列，排隊受理、掃描和改名不再計入活動。
- 隱私脫敏現在一致投影：脫敏內容在歸檔、檢索和交接視圖表現一致。傳送結果未知的稿件不再自動重發，Antigravity 對話稿件重開對話即可恢復。
- 加固 Antigravity 本地索引：索引損壞時優雅降級而不是拖垮對話目錄，大歷史保留完整座標精度，過時索引版本自動清退。
- Antigravity 歷史讀取不再依賴目錄保活，重開較舊對話更快更穩。

#### 已知限制

- Antigravity 的 ACP 清單無法讀取時，目錄仍可能顯示部分可用。追蹤見 issue #1119。

詳見[升級指南](docs/UPGRADING.md#更新至-0400)。

## 0.39.6

### English

- Fixed session directories that failed to load on hosts with large histories, blocking access to Project Agent and Worker assignments. The directory now shows a bounded set of recent sessions and prioritizes active, assigned, and pinned sessions. Earlier conversations remain available through history search.

#### Known limitations

- Antigravity can still report partial directory coverage when its ACP list is unavailable. Tracked in issue #1119.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0396).

### 简体中文

- 修复宿主历史过多时会话目录加载失败、进而无法查看主控和已指派会话的问题。目录按最近活动限制条数，优先显示活跃、已指派和置顶的会话。更早的会话仍可通过历史搜索访问。

#### 已知限制

- Antigravity 的 ACP 枚举不可用时，目录仍可能提示部分可用。跟踪见 issue #1119。

详见[升级指南](docs/UPGRADING.md#更新至-0396)。

### 繁體中文

- 修正宿主歷史過多時對話目錄載入失敗、進而無法查看主控與已指派對話的問題。目錄依最近活動限制筆數，優先顯示活躍、已指派與釘選的對話。更早的對話仍可透過歷史搜尋存取。

#### 已知限制

- Antigravity 的 ACP 清單無法讀取時，目錄仍可能顯示部分可用。追蹤見 issue #1119。

詳見[升級指南](docs/UPGRADING.md#更新至-0396)。

## 0.39.5

### English

- Fixed the false "connection interrupted" banner: a single transient read failure no longer flips a healthy session offline. AgentKib now actively verifies reachability with bounded probes before degrading, so brief network jitter and slow reads stay banner-free.
- Genuine disconnects are still reported immediately — an explicit stream closure flips offline with zero added delay. Silent stalls are confirmed within bounded time (about 4 seconds for fast-failing hosts, about 10 seconds for hanging ones) instead of the previous unbounded false-positive window.
- A busy host (for example, while another client holds the session) now disables composer controls without falsely reporting the session offline.
- Revisiting a parked session no longer resurrects a confirmed-offline session into a false healthy state, and a healthy parked session survives another session's failures instead of being torn down.
- Permission changes are now cross-checked against warm verification, so returning to a session after its host rebooted or its access changed no longer shows stale capabilities.

#### Known limitations

- In a narrow race where a permission change arrives while a background verification is in flight, the displayed permission can lag until the next refresh. Tracked in issue #1117.
- If a session goes silent without any read failure or external activity, detection can still take up to a minute.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0395).

### 简体中文

- 修复"连接中断"横幅误报：单次瞬态读取失败不再把健康会话误判离线。AgentKib 现在先以有界探针主动核实宿主可达性再降级，短暂网络抖动和慢读取不再弹横幅。
- 真实断连仍然即刻上报——明确的流断开零延迟离线；静默悬挂在有界时间内确认（宿主快速拒答约 4 秒、挂起约 10 秒），取代此前无界的误报窗口。
- 宿主忙碌（例如另一客户端正占用会话）现在只禁用输入控件，不再误报离线。
- 回访已停放的会话不再把已确认离线的会话复活成假健康；健康停放会话也不再被其他会话的故障误伤拆除。
- 权限变更现在与暖回访验证交叉核对——宿主重启或权限变化后回到会话，不再展示过期能力。

#### 已知限制

- 权限变更恰好与后台验证竞态的窄窗口内，展示的权限可能滞后到下一次刷新。跟踪见 issue #1117。
- 会话静默但没有任何读取失败或外部活动时，检测仍可能需要至多一分钟。

详见[升级指南](docs/UPGRADING.md#更新至-0395)。

### 繁體中文

- 修正「連線中斷」橫幅誤報：單次暫態讀取失敗不再把健康對話誤判離線。AgentKib 現在先以有界探針主動核實宿主可達性再降級，短暫網路抖動與緩慢讀取不再彈出橫幅。
- 真實斷連仍然即刻上報——明確的串流中斷零延遲離線；靜默停滯在有界時間內確認（宿主快速拒答約 4 秒、掛起約 10 秒），取代先前無界的誤報窗口。
- 宿主忙碌（例如另一用戶端正佔用對話）現在只停用輸入控制項，不再誤報離線。
- 回訪已停放的對話不再把已確認離線的對話復活成假健康；健康停放對話也不再被其他對話的故障誤傷拆除。
- 權限變更現在與暖回訪驗證交叉核對——宿主重新啟動或權限變更後回到對話，不再顯示過期能力。

#### 已知限制

- 權限變更恰好與背景驗證競態的窄窗口內，顯示的權限可能滯後到下一次重新整理。追蹤見 issue #1117。
- 對話靜默但沒有任何讀取失敗或外部活動時，偵測仍可能需要至多一分鐘。

詳見[升級指南](docs/UPGRADING.md#更新至-0395)。


## 0.39.4

### English

- Codex approval cards keep the full command and the available one-time choices when a proposed standing rule is too long.
- The conversation activity panel can stay open in wide windows and remembers that preference. In narrow windows, it opens as a popover. Toolbar actions follow the right edge of the conversation, and dragging the file panel while it opens no longer makes the width jump.
- Scroll to the top to load earlier messages while keeping your place. Project Agent and Worker assignments are still shown in the session list, with fewer labels at the top of the conversation.
- Devin replies that were accepted now move the associated to-do to its archive. On desktop, if Devin explicitly does not trust the project folder, you can open the trust prompt from the Worker assignment dialog.
- Before opening an official sign-in flow on desktop, AgentKib checks for affected sessions that are still running or waiting for input. For Codex, it also checks for pending native messages and turns running in other clients.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0394).

### 简体中文

- Codex 的长期规则提案超出长度限制时，审批卡仍显示完整命令，并保留可用的单次审批选项。
- 会话活动栏可在宽窗常驻并记住偏好，窄窗中可临时展开。顶栏操作跟随会话区右缘，文件面板展开途中拖动不会再跳宽。
- 向上滚到顶可加载更早消息，并保住当前阅读位置。项目 Agent 和 Worker 的指派仍可在会话列表查看，正文顶部减少重复标识。
- Devin 已受理的回复现在会归档对应待办。桌面指派 Worker 时，如果 Devin 已明确不信任该项目目录，可以直接在指派窗口打开信任确认终端。
- 桌面打开官方登录流程前，会检查相关会话是否仍在执行或等待输入。Codex 还会检查原生待发消息和其他客户端正在运行的轮次。

详见[升级指南](docs/UPGRADING.md#更新至-0394)。

### 繁體中文

- Codex 提出的長期規則超過長度限制時，審批卡仍會顯示完整指令，並保留可用的單次審批選項。
- 對話活動面板可在寬視窗常駐並記住偏好，窄視窗中可暫時展開。頂端操作會跟隨對話區右緣，檔案面板展開途中拖曳時寬度不會再跳動。
- 向上捲到頂端可載入更早的訊息，並保留目前閱讀位置。專案 Agent 和 Worker 的指派仍可在對話列表查看，正文頂端減少重複的標示。
- Devin 已受理的回覆現在會將對應待辦事項封存。桌面指派 Worker 時，若 Devin 已明確表示不信任該專案目錄，可直接從指派視窗開啟信任確認終端機。
- 桌面版在開啟官方登入流程前，會檢查相關對話是否仍在執行或等待輸入。Codex 也會檢查原生待傳送訊息與其他用戶端仍在執行的輪次。

詳見[升級指南](docs/UPGRADING.md#更新至-0394)。

### 日本語

- Codex が提案した恒久ルールが長さの上限を超えても、承認カードにはコマンド全体と利用可能な今回限りの選択肢が表示されます。
- 広いウィンドウでは会話アクティビティのパネルを常時表示でき、設定が保存されます。狭いウィンドウでは一時的に開けます。ツールバーの操作は会話欄の右端に追従し、ファイルパネルが開く途中でドラッグしても幅が急に変わらなくなりました。
- 一番上までスクロールすると、閲覧位置を保ったまま以前のメッセージを読み込めます。プロジェクト Agent と Worker の割り当ては会話一覧から確認でき、会話の先頭にあった重複ラベルが減りました。
- Devin が返信を受理した場合、対応する ToDo がアーカイブされるようになりました。デスクトップで Worker を割り当てる際、Devin が対象のプロジェクトフォルダーを信頼していないことが確認できた場合は、割り当て画面から信頼確認用のターミナルを開けます。
- デスクトップで公式のログイン画面を開く前に、関連するセッションが実行中または入力待ちであるかを確認します。Codex では、ネイティブの送信待ちメッセージや他のクライアントで実行中のターンも確認します。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0394)をご覧ください。

## 0.39.3

### English

- Fixed a Devin issue where switching models after a usage-limit response could still fail the next send. Queued messages blocked by an earlier usage-limit state now resume in order when you send another message, and a send rejected for an unsupported model or reasoning effort explains the reason and preserves your draft.
- A damaged or unsupported message no longer blanks the whole conversation. The affected entry falls back to plain text, or to an unavailable notice when it has no visible text, while neighboring messages and their actions remain available.
- Session groups can be restored to activity ordering again, and rows in the Worker drawer follow each worker's own recent activity. Dragging a session back to where it already was no longer writes a frozen manual order, so newly active sessions float up as intended. Fixed incorrect session times in global search after switching accounts or devices.
- Switching conversations no longer leaves a blank file panel column. The panel now opens and closes as one animated piece, can reverse midway, and dragging its divider starts from the current width.
- Sessions in the Worker drawer now offer the same operations as regular sessions — rename, copy resume command, branch session, copy session ID, and open workspace — through right-click, the ⋯ button, or Shift+F10.
- Assigning an Antigravity session that the local App or IDE already controls is now refused with a visible reason instead of registering a Worker that cannot accept tasks. Dragging a session into the drawer shows why the host refused.
- Creating an Antigravity session while both shared slots are waiting for your approval now fails fast with a clear reason instead of hanging, and your first message is preserved as a draft.
- After the lead role is transferred, report cards of removed Workers no longer linger in the conversation or cover current content.
- Refreshing the session catalog no longer re-reads and re-sorts the full session list of every workspace on each pass, and an incomplete Antigravity session list now carries the correct reason.

#### Known limitations

- If creating an Antigravity session times out, the session may still be created in the background and occupy a shared slot. Check the session list before retrying.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0393).

### 简体中文

- 修复了 Devin 在额度受限后切换模型、下一次发送仍被拒绝的问题。此前因额度状态搁置的队列，在你再次发送时会按原顺序恢复；因模型或推理强度不受支持而被拒绝的发送，现在会说明原因并保留草稿。
- 单条损坏或无法渲染的消息不再让整个会话空白。受影响的消息回退为纯文本；没有可见文本时显示不可用提示，相邻消息及其操作不受影响。
- 会话分组可以重新恢复为活动排序，Worker 抽屉按各自最近活动排列。把会话拖回原位不再写入冻结的手排顺序，新活跃的会话可以正常上浮。修复了切换账号或设备后全局搜索中会话时间错误的问题。
- 切换会话不再留下空白的文件面板列。面板开合现在是一个整体动画，中途可以折返，拖拽分隔线从当前宽度起算。
- Worker 抽屉中的会话现在提供与普通会话相同的操作——重命名、复制恢复命令、分支会话、复制会话 ID、打开工作区——通过右键、⋯ 按钮或 Shift+F10 使用。
- 指派已被本机 App 或 IDE 控制的 Antigravity 会话时，现在会拒绝并显示原因，而不是登记一个无法接收任务的 Worker。把会话拖入抽屉时会显示宿主的拒绝原因。
- 当两个共享槽都在等待审批时，新建 Antigravity 会话会立即失败并给出明确原因，不再一直等待；首条消息保留为草稿。
- 主控转移后，已移出 Worker 的汇报卡不再残留在会话中或遮住当前内容。
- 会话目录刷新不再每次重复装配和排序每个工作区的完整会话列表；Antigravity 会话列表不完整时现在会标明正确的原因。

#### 已知限制

- 新建 Antigravity 会话超时后，该会话仍可能在后台创建并占用共享槽。重试前请先查看会话列表。

详见[升级指南](docs/UPGRADING.md#更新至-0393)。

### 繁體中文

- 修正了 Devin 在額度受限後切換模型、下一次傳送仍被拒絕的問題。先前因額度狀態擱置的佇列，在你再次傳送時會依照原順序恢復；因模型或推理強度不受支援而被拒絕的傳送，現在會說明原因並保留草稿。
- 單則損壞或無法呈現的訊息不再讓整個對話空白。受影響的訊息回退為純文字；沒有可見文字時顯示無法使用的提示，相鄰訊息及其操作不受影響。
- 對話群組可以重新恢復為活動排序，Worker 抽屜依照各自最近活動排列。把對話拖回原位不再寫入凍結的手排順序，新活躍的對話可以正常上浮。修正了切換帳號或裝置後全域搜尋中對話時間錯誤的問題。
- 切換對話不再留下空白的檔案面板欄。面板開合現在是一個整體動畫，中途可以折返，拖曳分隔線從目前寬度起算。
- Worker 抽屜中的對話現在提供與一般對話相同的操作——重新命名、複製恢復指令、分支對話、複製對話 ID、開啟工作區——透過右鍵、⋯ 按鈕或 Shift+F10 使用。
- 指派已被本機 App 或 IDE 控制的 Antigravity 對話時，現在會拒絕並顯示原因，而不是登記一個無法接收任務的 Worker。把對話拖入抽屜時會顯示宿主的拒絕原因。
- 當兩個共享槽都在等待核准時，新建 Antigravity 對話會立即失敗並給出明確原因，不再一直等待；第一則訊息保留為草稿。
- 主控轉移後，已移出 Worker 的回報卡不再殘留在對話中或遮住目前內容。
- 對話目錄重新整理不再每次重複裝配和排序每個工作區的完整對話清單；Antigravity 對話清單不完整時現在會標明正確的原因。

#### 已知限制

- 新建 Antigravity 對話逾時後，該對話仍可能在背景建立並佔用共享槽。重試前請先查看對話清單。

詳見[升級指南](docs/UPGRADING.md#更新至-0393)。

### 日本語

- Devin で利用制限を受けた後にモデルを切り替えると、次の送信が失敗する問題を修正しました。以前の利用制限の状態で滞留していたキューは、次に送信したときに元の順序で再開されます。対応していないモデルや推論の強度で送信が拒否された場合は、理由を表示し下書きを保持します。
- 破損した、または描画できないメッセージがあっても、会話全体が空白にならなくなりました。該当するメッセージはプレーンテキストにフォールバックし、表示できるテキストがない場合は利用不可の通知に置き換わります。前後のメッセージとその操作は影響を受けません。
- 会話グループをアクティビティ順に戻せるようになり、Worker ドロワーの行は各 Worker 自身の最近のアクティビティで並びます。会話を元の位置にドラッグしても固定された手動順序が書き込まれなくなり、新しくアクティブになった会話が正しく上に移動します。アカウントやデバイスを切り替えた後にグローバル検索で会話の時刻が誤る問題を修正しました。
- 会話を切り替えたときに空白のファイルパネル列が残らなくなりました。パネルの開閉はひとつの連続したアニメーションになり、途中で反転でき、分割線のドラッグは現在の幅から始まります。
- Worker ドロワー内の会話で、通常の会話と同じ操作——名前の変更、再開コマンドのコピー、会話の分岐、会話 ID のコピー、ワークスペースを開く——を右クリック、⋯ ボタン、Shift+F10 から利用できるようになりました。
- ローカルの App や IDE がすでに制御している Antigravity セッションを割り当てようとすると、タスクを受け取れない Worker が登録されるのではなく、理由を表示して拒否されるようになりました。セッションをドロワーにドラッグしたとき、ホストが拒否した理由が表示されます。
- 共有スロットの両方が承認待ちのときに Antigravity セッションを作成すると、待ち続けるのではなく、明確な理由ですぐに失敗するようになりました。最初のメッセージは下書きとして保持されます。
- リードの移譲後、削除された Worker のレポートカードが会話に残ったり、現在の内容を覆い隠したりしなくなりました。
- セッションカタログの更新で、パスごとに各ワークスペースの全会話リストを再構築・再ソートしなくなりました。Antigravity のセッション一覧が不完全な場合、正しい理由が表示されるようになりました。

#### 既知の制限

- Antigravity セッションの作成がタイムアウトした場合でも、セッションがバックグラウンドで作成され、共有スロットを占有していることがあります。再試行する前にセッション一覧をご確認ください。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0393)をご覧ください。

## 0.39.2

### English

- Antigravity sessions managed by AgentKib no longer time out at the five-minute mark as long as AgentKib keeps receiving new progress updates for the current turn. Reopen the conversation to see recent activity from that turn.
- After you respond to an approval request, Antigravity no longer extends the timeout for tool output it already received while waiting for approval.
- Fixed an issue that prevented you from sending text in a Devin conversation when its history contained a large image.
- Devin can now skip a damaged or oversized history entry when it can identify the affected session, so that entry no longer blocks subsequent messages.
- Fixed an issue on macOS where a missing home directory prevented managed Antigravity sessions from running commands in the sandbox.

#### Known limitations

- A command can keep printing while Antigravity sends no progress updates to AgentKib. After five minutes without a new update, the result may be marked unknown. Check the original session before resending.
- An approval request that starts arriving just before the timeout can still appear just after it. If the turn has already timed out, the request may be unavailable.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0392).

### 简体中文

- 在 AgentKib 托管的 Antigravity 会话中，只要持续收到本轮的有效进展，就不会因运行满五分钟而超时。重新打开会话后，可以查看本轮最近的进展。
- 修复了 Antigravity 在等待审批时已收到工具输出，审批后又因重复上报相同内容而延长等待时间的问题。
- 修复了 Devin 会话历史中有较大图片时，连文字消息也发不出去的问题。
- Devin 加载历史时，如果能确认记录所属的会话，可以跳过单条损坏或过大的记录，避免它反复阻断后续发送。
- 修复了 macOS 上托管的 Antigravity 会话因缺少主目录而无法在沙盒中执行命令的问题。

#### 已知限制

- 即使命令持续输出，Antigravity 也可能等命令结束才把结果交给 AgentKib。连续五分钟没有收到新的进展时，结果可能显示为未知。请先核对原会话再决定是否重发。
- 临近超时时到达的审批请求，如果在超时前开始读取，仍可能在超时后显示。若本轮已判定超时，审批可能无法处理。

详见[升级指南](docs/UPGRADING.md#更新至-0392)。

### 繁體中文

- 在 AgentKib 管理的 Antigravity 對話中，只要持續收到本輪的有效進度更新，就不會因執行滿五分鐘而逾時。重新開啟對話後，可以查看本輪最近的進度。
- 修正了 Antigravity 在等待核准時已收到工具輸出，核准後又因重複回報相同內容而延長等待時間的問題。
- 修正了 Devin 對話記錄中有較大圖片時，連文字訊息也無法傳送的問題。
- Devin 載入歷史記錄時，若能確認記錄所屬的對話，就能略過單筆損壞或過大的記錄，避免後續訊息一再受阻。
- 修正了 macOS 上由 AgentKib 管理的 Antigravity 對話因缺少個人專屬目錄而無法在沙盒中執行指令的問題。

#### 已知限制

- 即使命令持續輸出，Antigravity 也可能等命令結束才把結果傳給 AgentKib。連續五分鐘未收到新進度時，結果可能顯示為未知。請先核對原對話再決定是否重新傳送。
- 接近逾時時送達的核准要求，如果在逾時前開始讀取，仍可能在逾時後顯示。若本輪已判定逾時，可能無法處理該要求。

詳見[升級指南](docs/UPGRADING.md#更新至-0392)。

### 日本語

- AgentKib が管理する Antigravity セッションでは、現在のターンの新しい進捗が継続して届いている限り、開始から 5 分経ってもタイムアウトしなくなりました。会話を開き直すと、そのターンの直近の進捗を確認できます。
- Antigravity が承認待ちの間に受け取ったツールの出力を、承認後に再度受け取ると待ち時間が延びる問題を修正しました。
- Devin の会話履歴に大きな画像が含まれていると、テキストだけのメッセージも送信できなくなる問題を修正しました。
- Devin の履歴を読み込む際、対象の会話を特定できる場合は、破損した記録や大きすぎる記録を個別に読み飛ばし、後続のメッセージを送れるようになりました。
- macOS で、AgentKib が管理する Antigravity セッションにホームディレクトリが設定されず、サンドボックス内でコマンドを実行できない問題を修正しました。

#### 既知の制限

- コマンドが出力を続けていても、終了するまで Antigravity から AgentKib に進捗が届かないことがあります。新しい進捗が 5 分間届かないと、結果が不明と表示される場合があります。再送する前に元の会話をご確認ください。
- タイムアウト直前に読み取りが始まった承認リクエストは、期限を過ぎてから表示されることがあります。すでにタイムアウトが確定している場合は、承認できないことがあります。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0392)をご覧ください。

## 0.39.1

### English

- Fixed an issue on macOS where the model, reasoning effort, and permission selectors in existing Antigravity sessions showed only “Default”.
- Waiting for your approval no longer counts against an Antigravity turn’s response timeout. You can reopen the session and respond to the pending request without losing the connection to a timeout.
- You can now review the file path on an Antigravity file read request and allow it once or deny it in AgentKib.
- When you switch models while creating an Antigravity session, the reasoning effort options now match the selected model. This prevents the CLI from rejecting the first message because of an unsupported setting.
- Fixed an issue where the approval and stop buttons stayed disabled when a request arrived after Antigravity temporarily failed to load the conversation history.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0391).

### 简体中文

- 修复了 macOS 上已建 Antigravity 会话的模型、推理强度和权限档位选择器只显示「默认」的问题。
- Antigravity 等待人工审批时暂停本轮响应计时，避免因等待超时而断开连接。重新打开会话后仍可处理待审批请求。
- 修复了 Antigravity 文件读取请求无法审批的问题。现在可以在 AgentKib 中核对文件路径，选择允许一次或拒绝。
- 新建 Antigravity 会话时，切换模型后只显示该模型支持的推理强度，避免因档位不兼容而无法发送首条消息。
- 修复了 Antigravity 会话历史暂时读取失败后，收到审批请求时审批和停止按钮持续置灰的问题。

详见[升级指南](docs/UPGRADING.md#更新至-0391)。

### 繁體中文

- 修正 macOS 上既有 Antigravity 對話的模型、推理強度和權限等級選單只顯示「預設」的問題。
- Antigravity 等待人工核准時暫停本輪回應計時，避免因等待逾時而中斷連線。重新開啟對話後仍可處理待核准的請求。
- 修正無法處理 Antigravity 檔案讀取請求的問題。現在可在 AgentKib 中確認檔案路徑，選擇允許一次或拒絕。
- 新增 Antigravity 對話時，切換模型後只會顯示該模型支援的推理強度，避免因設定不相容而無法送出第一則訊息。
- 修正 Antigravity 對話記錄暫時無法讀取後，收到核准請求時核准和停止按鈕持續停用的問題。

詳見[升級指南](docs/UPGRADING.md#更新至-0391)。

### 日本語

- macOS で既存の Antigravity セッションを開くと、モデル、推論の強度、権限レベルの選択肢に「デフォルト」しか表示されない問題を修正しました。
- Antigravity の承認待ち時間を、そのターンの応答制限時間から除外しました。承認待ちで接続がタイムアウトすることなく、セッションを開き直しても保留中のリクエストに応答できます。
- Antigravity のファイル読み取りリクエストに応答できない問題を修正しました。AgentKib でファイルのパスを確認し、今回のみ許可するか拒否するかを選べます。
- Antigravity セッションの新規作成時にモデルを切り替えると、そのモデルが対応する推論の強度だけが表示されます。非対応の設定で最初のメッセージを送信できなくなる問題を修正しました。
- Antigravity の会話履歴を一時的に読み込めなかった後に承認リクエストが届くと、承認ボタンと停止ボタンが無効なままになる問題を修正しました。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0391)をご覧ください。

## 0.39.0

### English

- On macOS, create Antigravity sessions in AgentKib and assign them as Workers while Antigravity App stays open. Workers share one background process and keep separate sessions. You can see each Worker’s progress and restart one session without interrupting the other.
- Desktop Worker rows show one status at a time and reveal actions on hover or keyboard focus. Use **Locate Project Agent** in the drawer to return to the lead session. The right sidebar button for **Files and artifacts** is now at the far right of the conversation header.
- In Devin conversations, pasted images appear as thumbnails. Unavailable images keep their short reference numbers, and the temporary upload paths stay out of the message.
- Devin Worker reports that pass through the pending queue retain their report cards when they arrive.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0390).

### 简体中文

- macOS 上可在 AgentKib 新建 Antigravity 会话并指派为 Worker，Antigravity App 可以保持打开。Worker 共用一个后台进程，各自保留独立会话。可查看每位 Worker 的进度，重启其中一个会话时另一个能继续运行。
- 桌面 Worker 行一次只显示一个状态，悬停或键盘聚焦时显示操作。在抽屉中点「定位主控」可回到主控会话。「文件与产物」用会话顶栏最右侧的右侧栏按钮打开。
- Devin 会话中的粘贴图片显示为缩略图。图片不可用时保留短编号，消息正文省略上传时的临时路径。
- Devin Worker 汇报经待发队列投递后，仍显示为汇报卡片。

详见[升级指南](docs/UPGRADING.md#更新至-0390)。

### 繁體中文

- macOS 上可在 AgentKib 新增 Antigravity 對話並指派為 Worker，Antigravity App 可以保持開啟。Worker 共用一個背景程序，各自保留獨立對話。可查看每位 Worker 的進度，重新啟動其中一個對話時另一個能繼續執行。
- 桌面 Worker 列一次只顯示一個狀態，游標停留或鍵盤聚焦時會顯示操作。在抽屜中點選「定位主控」可回到主控對話。「檔案與產物」從對話頂列最右側的右側欄按鈕開啟。
- Devin 對話中貼上的圖片會顯示為縮圖。圖片無法使用時保留短編號，訊息正文省略上傳時的暫存路徑。
- Devin Worker 回報經由待發佇列送達後，仍會顯示為回報卡片。

詳見[升級指南](docs/UPGRADING.md#更新至-0390)。

### 日本語

- macOS では、Antigravity App を開いたまま AgentKib で Antigravity セッションを作成し、Worker に割り当てられるようになりました。Worker はバックグラウンドプロセスを共有し、各セッションは独立しています。各 Worker の進捗を確認でき、片方のセッションを再起動してももう片方は作業を続けられます。
- デスクトップの Worker 行には状態が一つだけ表示され、マウスを重ねるかキーボードでフォーカスすると操作が表示されます。ドロワーからプロジェクト Agent のセッションに戻れます。「ファイルと成果物」は会話ヘッダーの右端にあるサイドバーボタンから開きます。
- Devin の会話に貼り付けた画像はサムネイルで表示されます。表示できない画像には短い参照番号が残り、アップロード時の一時パスは本文に表示されません。
- Devin Worker の報告は、送信待ちキューを経由しても報告カードとして表示されます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0390)をご覧ください。

## 0.38.3

### English

- Codex Workers signed in with a ChatGPT account can be dispatched again. A routing-ready notice from the Codex CLI no longer invalidates the verified account it precedes. Sign-out and genuine credential changes are still refused as before.
- Worker display-name deduplication now uses a fixed Unicode 18.0 table on desktop and paired Web. Case folding, whitespace, and Greek or Turkish edge cases behave identically there, independent of each operating system's Unicode version. Phones will align after the next phone app update.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0383).

### 简体中文

- 使用 ChatGPT 账号登录的 Codex Worker 恢复可派工。Codex CLI 的路由就绪通知不再使紧随其后的有效账户失效。登出和真实凭据换代仍会被拒绝。
- Worker 显示名去重在桌面和配对 Web 改用固定的 Unicode 18.0 表。大小写折叠、空白字符和希腊、土耳其语边角情形在这两端行为一致，不再受操作系统 Unicode 版本影响。手机端将在下一次手机版更新后对齐。

详见[升级指南](docs/UPGRADING.md#更新至-0383)。

### 繁體中文

- 使用 ChatGPT 帳號登入的 Codex Worker 恢復可派工。Codex CLI 的路由就緒通知不再使緊隨其後的有效帳戶失效。登出和真實憑證換代仍會被拒絕。
- Worker 顯示名去重在桌面和配對 Web 改用固定的 Unicode 18.0 表。大小寫摺疊、空白字元和希臘、土耳其語邊角情形在這兩端行為一致，不再受作業系統 Unicode 版本影響。手機端將在下一次手機版更新後對齊。

詳見[升級指南](docs/UPGRADING.md#更新至-0383)。

### 日本語

- ChatGPT アカウントでサインインしている Codex Worker への割り当てが再び利用できます。Codex CLI のルーティング準備完了の通知で、その後に届く有効なアカウントが無効化されなくなりました。サインアウトや実際の資格情報の変更は、これまでどおり拒否されます。
- Worker の表示名の重複排除が、デスクトップとペアリング済み Web で固定の Unicode 18.0 テーブルを使うようになりました。大文字小文字の畳み込み、空白文字、ギリシャ語・トルコ語の境界ケースがこの両端で同じ動作になり、OS の Unicode バージョンに左右されなくなりました。携帯端末は次回の携帯アプリ更新で揃います。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0383)をご覧ください。

## 0.38.2

### English

- The desktop sidebar now centers on a single **Workbench**. Home, sessions, and workspaces share one project tree; switching sections keeps your drafts, reading positions, and the Workers drawer, and the Project Agent panel no longer repeats the Worker list. `⌘1–4` switch the four main entries—Workbench, Library, Insights, and Quota—on macOS, and the sidebar width you set is remembered.
- Codex Workers that use API key sign-in can be dispatched again. AgentKib no longer mistakes them for signed-out when the CLI reports that no OpenAI sign-in is required. Accounts that do require sign-in are still refused. A cold-resumed Codex process whose first account check times out gets one follow-up check in the same process before the turn proceeds.
- Messages, answers, dispatches, and Worker reports all respect the per-session pending queue. A stale enqueue is refused consistently instead of writing out of order, and checking the same request again returns the original outcome.
- While Antigravity App is using a session, AgentKib stays read-only and does not launch sentinel processes. An idle connection is confirmed closed before a takeover, and explicit continuation reuses the original session and its permission profile without automatic dispatching.
- Insights are collected on demand by freshness. Opening AgentKib, waking your computer, or leaving it idle no longer starts background collection.
- Stopping a turn yourself pauses the session's queue at the native boundary. Queued items keep their order when you resume, and work paused by the orchestration keeps its earlier meaning.
- Manually added workspaces that are temporarily offline show their attention state and keep their identity when the folder returns. When one provider cannot read its sessions, the notice names the affected workspaces and keeps their existing rows.
- The macOS menu bar popover shows up to four to-dos when nothing is live. When approvals or questions arrive, at least one stays visible and the overflow moves to the main window.
- Session actions follow what the current platform can actually do. On restricted platforms, assign, pause, and resume entries stay hidden, and removing a managed member asks for confirmation first.
- Desktop can start a provider's local sign-in from the account entries. Each provider uses its own isolated environment, and the read-only status check does not refresh tokens.
- A managed Claude Code conversation is reopened for writing only after its original process is confirmed gone. Older records stay readable, and no original input is replayed during recovery.
- Long Codex histories no longer duplicate entries when pages overlap. Your reading anchor survives refreshes, compaction, and appended pages.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0382).

### 简体中文

- 桌面侧栏合并为唯一的「工作台」。首页、会话和工作区共用同一棵项目树；切换分区时草稿、阅读位置和 Worker 抽屉都会保留，项目 Agent 面板不再重复列出 Worker。macOS 上 `⌘1–4` 切换「工作台」「资源库」「洞察」「额度」四个主入口，侧栏宽度会被记住。
- 使用 API key 登录的 Codex Worker 恢复可派工。CLI 明确无需 OpenAI 登录时，不再被误判为未登录；确实需要登录的账号仍会被拒绝。冷接回的 Codex 进程首次核对账号超时时，会在同进程补核一次再继续。
- 消息、作答、派工和 Worker 汇报一律服从会话的待发队列。过期的入队请求一律拒绝而不是乱序写入，重查同一请求返回原结果。
- Antigravity App 正在使用会话时，AgentKib 保持只读且不启动哨兵进程。空闲连接确认退出后才交接，显式续接沿用原会话和权限档，不自动派发。
- 洞察改为按新鲜度按需采集。启动、唤醒或空闲时不再进行后台采集。
- 人工停止轮次会在原生边界暂停该会话的队列。恢复后待发项保持原顺序，编排代停的语义不变。
- 手动添加的工作区暂时离线时显示需要处理，文件夹恢复后沿用原身份。单个 Provider 读不出会话时，提示会指明受影响的工作区并保留原有行。
- macOS 菜单栏弹窗在空闲时最多显示 4 条待办。审批或提问到达时至少保留一条可见，溢出的部分移到主窗口。
- 会话操作以当前平台实际能力为准。受限平台上不显示指派、暂停和恢复入口，移出受管成员前需要确认。
- 桌面可从账户入口启动各 Provider 的本机登录。每个 Provider 使用自己的隔离环境，只读状态检查不刷新令牌。
- 托管 Claude Code 会话确认原进程退出后才重新打开写入。旧记录保持可读，恢复过程中不重放原始输入。
- 长 Codex 历史翻页交叠时不再出现重复条目。刷新、压缩和追加页面后，阅读锚点仍然保留。

详见[升级指南](docs/UPGRADING.md#更新至-0382)。

### 繁體中文

- 桌面側欄合併為唯一的「工作台」。首頁、對話和工作區共用同一棵專案樹；切換分區時草稿、閱讀位置和 Worker 抽屜都會保留，專案 Agent 面板不再重複列出 Worker。macOS 上 `⌘1–4` 切換「工作台」「資源庫」「洞察」「額度」四個主入口，側欄寬度會被記住。
- 使用 API key 登入的 Codex Worker 恢復可派工。CLI 明確無需 OpenAI 登入時，不再被誤判為未登入；確實需要登入的帳號仍會被拒絕。冷接回的 Codex 程序首次核對帳號逾時時，會在同一程序補核一次再繼續。
- 訊息、作答、派工和 Worker 回報一律服從對話的待發佇列。過期的入佇列請求一律拒絕而非亂序寫入，重查同一請求會回傳原結果。
- Antigravity App 正在使用對話時，AgentKib 保持唯讀且不啟動哨兵程序。閒置連線確認退出後才交接，明確接續沿用原對話和權限檔，不自動派發。
- 洞察改為按新鮮度按需採集。啟動、喚醒或閒置時不再進行背景採集。
- 手動停止輪次會在原生邊界暫停該對話的佇列。恢復後待發項目保持原順序，編排代停的語義不變。
- 手動新增的工作區暫時離線時會顯示需要處理，資料夾恢復後沿用原身份。單一 Provider 讀不出對話時，提示會指明受影響的工作區並保留原有列。
- macOS 選單列彈出視窗在閒置時最多顯示 4 條待辦。核准或提問到達時至少保留一條可見，溢出的部分移到主視窗。
- 對話操作以目前平台實際能力為準。受限平台上不顯示指派、暫停和恢復入口，移出受管成員前需要確認。
- 桌面可從帳戶入口啟動各 Provider 的本機登入。每個 Provider 使用自己的隔離環境，唯讀狀態檢查不刷新權杖。
- 託管 Claude Code 對話確認原程序退出後才重新開啟寫入。舊記錄保持可讀，恢復過程中不重播原始輸入。
- 長 Codex 歷史翻頁交疊時不再出現重複條目。重新整理、壓縮和追加頁面後，閱讀錨點仍然保留。

詳見[升級指南](docs/UPGRADING.md#更新至-0382)。

### 日本語

- デスクトップのサイドバーが 1 つの「ワークベンチ」に統合されました。ホーム、セッション、ワークスペースが 1 つのプロジェクトツリーを共有し、セクションを切り替えても下書き、閲読位置、Workers ドロワーが保持され、プロジェクト Agent パネルで Worker の一覧が重複しなくなりました。macOS では `⌘1–4` でワークベンチ、ライブラリ、インサイト、クォータの 4 つのメインエントリーを切り替えられ、サイドバーの幅も記憶されます。
- API key でサインインしている Codex Worker への割り当てが再び利用できます。CLI が OpenAI サインイン不要と返す場合に、サインアウトと誤判定されなくなりました。サインインが必要なアカウントは引き続き拒否されます。コールド再開した Codex プロセスで最初のアカウント確認がタイムアウトした場合、同じプロセスで一度だけ再確認してから続行します。
- メッセージ、回答、割り当て、Worker の報告はすべてセッションごとの送信待ちキューに従います。期限切れのエンキューは順序を乱して書き込まれるのではなく一貫して拒否され、同じリクエストを再確認すると元の結果が返ります。
- Antigravity App がセッションを使用中は、AgentKib は読み取り専用のままで、センチネルプロセスを起動しません。アイドルな接続は終了が確認されてから引き継がれ、明示的な継続は元のセッションと権限を引き継ぎ、自動では割り当てられません。
- インサイトは鮮度に応じたオンデマンド収集になりました。起動時、スリープ復帰時、アイドル時にバックグラウンド収集が実行されなくなりました。
- 自分でターンを停止すると、そのセッションのキューがネイティブの境界で一時停止します。再開時に送信待ちの項目は元の順序を保ち、オーケストレーションによる停止の意味も変わりません。
- 手動で追加したワークスペースが一時的にオフラインになると、注意が必要な状態で表示され、フォルダーが戻ると同じ identity を引き継ぎます。1 つのプロバイダーがセッションを読めない場合、影響を受けるワークスペースが明示され、既存の行が保持されます。
- macOS のメニューバーポップオーバーは、ライブ項目がないとき最大 4 件の ToDo を表示します。承認や質問が届くと少なくとも 1 件が表示されたままになり、あふれた分はメインウィンドウに移ります。
- セッション操作は現在のプラットフォームが実際に対応している内容に従います。制限のあるプラットフォームでは割り当て、一時停止、再開の項目が表示されず、管理中のメンバーを削除する前に確認が求められます。
- デスクトップではアカウントの項目から各プロバイダーのローカルサインインを開始できます。プロバイダーごとに独立した環境を使い、読み取り専用の状態確認でトークンは更新されません。
- 管理中の Claude Code セッションは、元のプロセスの終了が確認されてから書き込み用に再度開かれます。古い記録は引き続き読め、復旧時に元の入力が再生されることはありません。
- 長い Codex の履歴でページが重なっても項目が重複しなくなりました。再読み込み、圧縮、ページの追加の後も閲読アンカーが保持されます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0382)をご覧ください。

## 0.38.1

### English

- On desktop, open the **Workers** drawer at the bottom of the sidebar to see your Project Agent’s team. Drag an eligible session into the drawer to assign it, or drag a Worker back to the session list to review its removal.
- Worker reports, conversation subtitles, and index previews use the current conversation name when it is available. Earlier reports still show the original Worker name when the conversation can no longer be found.
- Desktop and paired Web show more session information in **Session actions** and use more compact Worker rows in the Project Agent panel.
- Approvals and questions that have expired or were handled elsewhere show their status in the original card. When AgentKib cannot confirm a submission, it checks the original request before offering another action.
- In supported managed Codex sessions, queued messages can send automatically after the current turn, including from the desktop. Desktop and paired Web can read the pending list while Codex starts. If delegation is paused, its tasks in the AgentKib queue wait until delegation resumes, while your own queued messages can continue in order.
- After an update, a managed Codex turn can resume if the first account check times out and a second check confirms the same account.
- If AgentKib declines to resume an interrupted managed Claude Code turn, you can still send a new message in that conversation. The exported diagnostics show which check declined the continuation.
- Copy a resume command from the menu of a local Devin conversation. The command opens the original conversation in Devin CLI.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0381).

### 简体中文

- 桌面侧栏底部的「Worker」抽屉可查看项目 Agent 的团队。把符合条件的会话拖入抽屉可以指派，把 Worker 拖回会话列表可以确认移出。
- Worker 汇报、会话副标和索引预览会优先显示当前会话名称。找不到对应会话时，旧汇报仍显示原来的 Worker 名称。
- 桌面和配对 Web 将更多信息收进「会话操作」，项目 Agent 面板的 Worker 行更紧凑。
- 审批与提问已失效或已在别处处理时，原卡片会显示结果。暂时无法确认是否送达时，AgentKib 会核对原请求，再提供后续操作。
- 支持的托管 Codex 会话可在当前轮结束后自动发送待发消息，桌面本机也适用。Codex 启动期间，桌面和配对 Web 仍可查看待发列表。暂停委派时，项目 Agent 的任务留在 AgentKib 待发队列里，自己的待发消息仍可按顺序继续。
- 更新后，托管 Codex 首次核对账号超时时，如果第二次核对确认是同一账号，可以继续原来的轮次。
- 如果 AgentKib 拒绝续跑被退出打断的托管 Claude Code 轮次，你仍可在同一会话发送新消息。导出的诊断会说明续跑被哪项检查拒绝。
- 在本机 Devin 会话菜单里可复制恢复命令。用该命令可以在 Devin CLI 中打开原会话。

详见[升级指南](docs/UPGRADING.md#更新至-0381)。

### 繁體中文

- 桌面側欄底部的「Worker」抽屜可查看專案 Agent 的團隊。把符合條件的對話拖入抽屜即可指派，把 Worker 拖回對話清單即可確認移出。
- Worker 回報、對話副標題和索引預覽會優先顯示目前的對話名稱。找不到對應對話時，舊回報仍會顯示原本的 Worker 名稱。
- 桌面和配對 Web 將更多資訊收進「對話操作」，專案 Agent 面板的 Worker 列更精簡。
- 核准與提問已失效或已在別處處理時，原卡片會顯示結果。暫時無法確認是否送達時，AgentKib 會核對原請求，再提供後續操作。
- 支援的託管 Codex 對話可在目前輪次結束後自動傳送待發訊息，桌面本機也適用。Codex 啟動期間，桌面和配對 Web 仍可查看待發清單。暫停委派時，專案 Agent 的工作會留在 AgentKib 待發佇列中，自己的待發訊息仍可依序繼續。
- 更新後，託管 Codex 首次核對帳號逾時時，如果第二次核對確認為同一個帳號，可以繼續原本的輪次。
- 如果 AgentKib 拒絕接續因退出而中斷的託管 Claude Code 輪次，你仍可在同一個對話傳送新訊息。匯出的診斷會說明續跑被哪項檢查拒絕。
- 在本機 Devin 對話選單中可複製恢復指令。用該指令可以在 Devin CLI 中開啟原對話。

詳見[升級指南](docs/UPGRADING.md#更新至-0381)。

### 日本語

- デスクトップでは、サイドバー下部の「Worker」ドロワーでプロジェクト Agent のチームを確認できます。対応するセッションをドロワーにドラッグして割り当てたり、Worker をセッション一覧にドラッグして解除を確認したりできます。
- Worker の報告、会話のサブタイトル、インデックスのプレビューに、取得できる場合は現在の会話名が表示されます。該当する会話が見つからない場合、以前の報告には元の Worker 名が残ります。
- デスクトップとペアリング済みの Web では「セッション操作」で確認できる情報が増え、プロジェクト Agent パネルの Worker 行がコンパクトになりました。
- 承認や質問が期限切れになったり別の場所で処理されたりした場合、元のカードに結果が表示されます。送信結果をすぐに確認できない場合、AgentKib は元のリクエストを確認してから次の操作を案内します。
- 対応する管理中の Codex セッションでは、デスクトップでキューに入れたメッセージも、進行中のターンが終わると自動で送信できます。Codex の起動中もデスクトップとペアリング済みの Web から送信待ち一覧を確認できます。委任を一時停止すると、プロジェクト Agent が割り当てた AgentKib の送信待ちタスクは再開まで待機し、自分の送信待ちメッセージは順番どおりに処理できます。
- 更新後、管理中の Codex で最初のアカウント確認がタイムアウトしても、再確認で同じアカウントと確認できれば元のターンを再開できます。
- 終了で中断した管理中の Claude Code のターンを AgentKib が再開できない場合でも、同じ会話に新しいメッセージを送れます。書き出した診断で、どの確認で再開が止まったかを確認できます。
- ローカルの Devin セッションのメニューから再開コマンドをコピーできます。Devin CLI で元のセッションを開けます。

詳しくは[アップグレードガイド](docs/UPGRADING.md#updating-to-0381)をご覧ください。

## 0.38.0

### English

- You can assign up to 32 Workers to a Project Agent, up to 10 at a time.
- On desktop and paired Web, links in a conversation open authorized files in the side panel. Line references open the source at the cited lines and highlight the range. Desktop opens web links in the side panel or your browser, depending on your preference. Paired Web previews services running on the host and opens public links in a new tab.
- The **Session activity** panel groups subagents, background tasks, and outputs. Open a subagent’s record or an output from the panel. Subagent tool calls stay in the activity record so the parent conversation keeps its own steps.
- Follow-up queues on desktop and paired Web keep dispatched Claude Code items out of the pending list. A running Claude Code Worker can accept a queued task even if its current turn ends while the same queue is moving forward. A scheduled item blocked by a permission change stays paused across restart until you resolve the issue and resume it.
- You can hand a managed Codex Project Agent’s conversation back after its idle process has retired. Worker reports wait when the Project Agent’s conversation is open for writing elsewhere. Fixes conversation turns appearing out of order after a report or history refresh.
- Managed Codex loads the new account’s models after a file-backed login change and lets work already accepted by the old process finish. Claude Code keeps an explicitly paused personal queue paused around a usage-limit continuation.
- When an approval or answer is confirmed on another surface, the losing request can show **Handled elsewhere**. Compatible phones show more detail in Live Activities. Older devices continue to receive the activity details or counts they support.
- The macOS menu bar popover uses native Liquid Glass on supported systems. Disabled and historical cards are easier to read, and usage readings indicate when their data are stale.
- The macOS menu bar popover keeps active to-dos above live approvals and questions. You can submit eligible decisions there or open the original turn in the main window.
- Desktop and paired Web share six accent themes. Menus and cards use consistent light and dark surfaces, and session status colors stay distinct when you change the accent.
- Session menus show when actions are loading and let you retry a failed lookup in place. You can rename a Codex conversation from desktop or paired Web while AgentKib is following it in Codex App.
- You can rename or delete an idle Devin conversation from its session menu when the installed CLI supports the action.
- Visible Claude Code progress updates look like regular replies and stay between the tool steps where they appeared.
- Managed Claude Code keeps the last context usage reading while a complete sample is unavailable. After compaction, the indicator shows the token count until a new context window is known. Confirmed readings can be restored after a restart.
- Session settings can still be saved after a display-only refresh. Changes to the underlying session or its writable settings still require a fresh view. Claude Code scheduled messages check workspace access again when an earlier rejection arrives after permissions change.
- Worker reports queued before a Project Agent was paused can continue after delegation resumes. Reports tied to a revoked assignment stay unsent. A Worker reports a given usage-limit interruption once, and Codex keeps your cancellation of automatic continuation if old queued work hits the limit again.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0380) for rollback behavior and known limits.

### 简体中文

- 每个项目 Agent 最多可指派 32 个 Worker，每次最多指派 10 个。
- 桌面和配对 Web 可以从会话打开有权查看的文件。链接带行号时，侧栏跳到文件源码并高亮引用范围。桌面可选择用侧栏或默认浏览器打开网页；配对 Web 可预览宿主机上的本地网页，公网链接在新标签页打开。
- 「会话活动」面板归拢子代理、后台任务和输出内容，可直接打开子代理记录或产物。子代理的工具调用留在活动记录里，主会话保留自己的执行过程。
- 桌面和配对 Web 的待发区会移除已派发的 Claude Code 条目。给运行中的 Claude Code Worker 排队派活时，只要还是同一个队列，当前轮次刚结束也可入队。排程遇到需要处理的权限变化会跨重启保持暂停，处理后可手动恢复。
- 托管 Codex 项目 Agent 的空闲进程回收后仍可交还会话。主控会话在别处被打开写入时，Worker 汇报会等待。修复汇报到达或读取刷新后会话轮次错序的问题。
- 托管 Codex 检测到文件登录状态变更后会加载新账号的模型，已由旧进程接受的任务仍交给它结清。Claude Code 的额度续跑会保留用户主动暂停的个人队列。
- 审批或提问已在另一端确认时，后到的请求可显示「已在别处处理」。支持新版实时活动的手机可查看更多详情，旧设备继续收到它支持的详情或计数。
- 支持的 macOS 上，菜单栏弹窗使用系统原生液态玻璃。禁用和历史卡片的文字更易读，过期的额度读数会标明状态。
- macOS 菜单栏弹窗将待办固定在实时审批和提问上方。符合条件的待办可就地作答，也可在主窗口查看原轮次。
- 桌面与配对 Web 统一为六套主题色。菜单和卡片采用一致的浅色、深色底面，切换主题色后，会话状态仍用各自的固定颜色。
- 会话菜单会提示操作还在读取，读取失败时可就地重试。AgentKib 正在跟随 Codex App 会话时，可以在桌面或配对 Web 为会话改名。
- Devin CLI 支持相应操作时，可以从会话菜单重命名或删除空闲的 Devin 会话。
- Claude Code 可见的进度更新按普通回复显示，保留在原来的工具步骤之间。
- 托管 Claude Code 暂时读不到完整的上下文用量时，会保留上次读数。压缩后会先显示 Token 数，读到新的上下文窗口后再显示百分比。重启后可以恢复已确认的读数。
- 只有展示信息更新时，会话设置仍可保存。会话或可写设置实质变化后，需要重新读取。权限已变化时，如果 Claude Code 排程收到迟到的拒绝，会按当前工作区授权重新判断。
- 项目 Agent 暂停前已排队的 Worker 汇报可在恢复委派后继续投递，授权已撤销的旧汇报保持未发送。每个 Worker 对同一次额度中断汇报一次；Codex 的旧待发任务再次撞额度时，仍保留你已取消的自动续跑。

降级表现和已知限制见[升级指南](docs/UPGRADING.md#更新至-0380)。

### 繁體中文

- 每個專案 Agent 最多可指派 32 個 Worker，每次最多指派 10 個。
- 桌面和配對 Web 可以從對話開啟有權查看的檔案。連結帶行號時，側欄會跳到檔案原始碼並標示引用範圍。桌面可選擇在側欄或預設瀏覽器開啟網頁；配對 Web 可預覽主機上的本機網頁，公網連結會在新分頁開啟。
- 「對話活動」面板集中顯示子代理、背景工作和輸出，可直接開啟子代理記錄或產物。子代理的工具呼叫留在活動記錄，主對話保留自己的執行過程。
- 桌面和配對 Web 的待發區會移除已派發的 Claude Code 項目。為執行中的 Claude Code Worker 排入任務時，只要仍是同一個佇列，即使目前輪次剛結束也可排入。排程遇到需要處理的權限變更會在重新啟動後維持暫停，處理後可手動恢復。
- 託管 Codex 專案 Agent 的閒置程序回收後仍可交還對話。主控對話在別處開啟寫入時，Worker 回報會等待。修正收到回報或重新讀取後對話輪次順序錯亂的問題。
- 託管 Codex 偵測到檔案登入狀態變更後會載入新帳號的模型，已由舊程序接受的任務仍由它完成。Claude Code 的額度續跑會保留使用者主動暫停的個人佇列。
- 核准或提問已在另一端確認時，稍後送達的請求可顯示「已在別處處理」。支援新版即時動態的手機可查看更多詳情，舊裝置仍會收到它支援的詳情或計數。
- 支援的 macOS 上，選單列彈出視窗使用系統原生液態玻璃。停用和歷史卡片的文字更容易閱讀，過期的額度讀數會標示狀態。
- macOS 選單列彈出視窗將待辦固定在即時核准和提問上方。符合條件的待辦可直接作答，也可在主視窗查看原輪次。
- 桌面與配對 Web 統一為六套主題色。選單和卡片採用一致的淺色、深色底面，切換主題色後，對話狀態仍使用各自的固定顏色。
- 對話選單會提示操作仍在讀取，讀取失敗時可就地重試。AgentKib 正在跟隨 Codex App 對話時，可以在桌面或配對 Web 為對話重新命名。
- Devin CLI 支援相應操作時，可以從對話選單重新命名或刪除閒置的 Devin 對話。
- Claude Code 可見的進度更新會以一般回覆顯示，保留在原本的工具步驟之間。
- 託管 Claude Code 暫時無法讀取完整的上下文用量時，會保留上次讀數。壓縮後會先顯示 Token 數，讀到新的上下文視窗後再顯示百分比。重新啟動後可以恢復已確認的讀數。
- 只有顯示資訊更新時，對話設定仍可儲存。對話或可寫入的設定有實質變更時，需要重新讀取。權限已變更時，如果 Claude Code 排程收到延遲的拒絕，會依目前的工作區授權重新判斷。
- 專案 Agent 暫停前已排入佇列的 Worker 回報可在恢復委派後繼續投遞，授權已撤銷的舊回報維持未傳送。每個 Worker 對同一次額度中斷回報一次；Codex 的舊待發工作再次達到額度上限時，會保留你已取消的自動續跑。

降級行為和已知限制請參閱[升級指南](docs/UPGRADING.md#更新至-0380)。

### 日本語

- 1 つのプロジェクト Agent に最大 32 件の Worker を割り当てられます。一度に割り当てられるのは最大 10 件です。
- デスクトップとペアリング済みの Web では、会話から閲覧権限のあるファイルを開けます。行番号付きのリンクでは、サイドパネルがソースの該当行まで移動し、引用範囲を強調します。デスクトップではサイドパネルと既定のブラウザを選べます。ペアリング済みの Web ではホストのローカルページをプレビューし、公開リンクは新しいタブで開きます。
- 「セッションのアクティビティ」パネルに、サブエージェント、バックグラウンドタスク、出力をまとめました。サブエージェントの記録や出力をパネルから開けます。サブエージェントのツール呼び出しはアクティビティの記録に表示され、親の会話には親自身の処理が残ります。
- デスクトップとペアリング済みの Web の送信待ち一覧から、送信済みの Claude Code 項目が消えます。同じキューであれば、実行中の Claude Code Worker のターンが終わる直前に割り当てたタスクもキューに入ります。対処が必要な権限変更で止まった項目は再起動後も一時停止し、対処後に手動で再開できます。
- 管理中の Codex プロジェクト Agent は、アイドル時にプロセスが終了した後も会話を引き渡せます。プロジェクト Agent の会話が別の場所で書き込み中なら、Worker の報告は配信を待ちます。報告の受信や再読み込みで会話のターン順が乱れる問題を修正しました。
- ファイルで管理される Codex のログインが変わると、新しいアカウントのモデルが読み込まれます。旧プロセスが受け付け済みの作業は、そのプロセスで完了します。Claude Code が利用上限の解除後に再開しても、手動で一時停止した個人キューは一時停止したままです。
- 承認や回答が別の端末で確定している場合、後から届いたリクエストに「別の場所で処理済み」が表示されることがあります。対応するスマートフォンではライブアクティビティの詳細が増え、旧端末には対応している詳細や件数が引き続き届きます。
- 対応する macOS では、メニューバーのポップオーバーがシステム標準の Liquid Glass を使います。無効なカードと履歴カードの文字を読みやすくし、利用上限の情報が古い場合は状態を表示します。
- macOS のメニューバーポップオーバーでは、ToDo が進行中の承認や質問より上に固定されます。対応する ToDo にその場で回答したり、メインウィンドウで元のターンを開いたりできます。
- デスクトップとペアリング済みの Web で 6 種類のアクセントテーマを使えます。メニューとカードの明暗の配色をそろえ、アクセントを変えてもセッションの状態色は一定です。
- セッションのメニューに操作の読み込み状態が表示され、失敗したときはその場で再試行できます。AgentKib が Codex App の会話をフォロー中でも、デスクトップやペアリング済みの Web から会話名を変更できます。
- Devin CLI が対応している場合、アイドル状態の Devin セッションをメニューから名前変更または削除できます。
- Claude Code の表示対象となる進捗更新を通常の返信と同じように表示し、元のツール処理の間に残します。
- 管理中の Claude Code は、完全なコンテキスト使用量を取得できない間、直前の値を表示します。圧縮後はトークン数を表示し、新しいコンテキストウィンドウが確認できると割合表示に戻ります。確認済みの値は再起動後に復元できます。
- 表示情報だけが更新されたときは、開いていたセッション設定をそのまま保存できます。会話や書き込み可能な設定が変わったときは、最新の状態を読み直します。権限変更の後に Claude Code の予定メッセージへ以前の拒否が返った場合は、現在のワークスペース権限を確認します。
- プロジェクト Agent の一時停止前にキューに入った Worker の報告は、委任を再開すると配信を続けられます。権限が取り消された報告は送信されません。Worker は同じ使用上限による中断を一度だけ報告します。Codex の以前の送信待ちタスクが再び上限に達しても、自動再開の取り消しは維持されます。

ダウングレード時の動作と既知の制約は[アップグレードガイド](docs/UPGRADING.md#updating-to-0380)をご覧ください。

## 0.37.10

### English

- On macOS, after you install and sign in to the official CLI, you can create an Antigravity session or open a verified CLI-only session, then assign it as a Worker from the Project Agent panel. Quit Antigravity App, its IDE and external `agy` processes first. App/IDE and dual-store sessions remain read-only, as does Antigravity history on Windows and Linux. Antigravity cannot be a Project Agent. The update pauses pending Antigravity work that predates activation; choose **Resume** for the work you want to send.
- Desktop and paired Web show Project Agent to-dos from Home, the conversation header and the Project Agent panel. To-dos have their own count, which is included in the total. You can handle Decision, Approval, Action and Forward to-dos and read resolved to-dos by workspace. A read-only device can view and copy to-dos and open sources it is allowed to open.
- A Codex Project Agent managed by AgentKib continues to receive Worker reports after its idle background process retires, resuming the conversation when a report arrives. If an existing Codex Project Agent stopped receiving reports in v0.36.3–v0.37.9, send one message in that conversation after updating to resume delivery and deliver any waiting reports once.
- If **End terminal session and take over** fails and the terminal exits later, the managed Claude Code conversation can keep sending. A managed Codex conversation no longer shows its reply twice after a turn ends. When a Project Agent queues a task for a running Codex Worker and AgentKib refuses it before sending, the Project Agent learns that it was not dispatched and can check the result later by the original request ID.
- The desktop menu bar popover is more compact. Running sessions collapse into one summary line that expands in place, unread results show at most three items, and **New** opens the new-session area on Home. Quota percentages use the main window’s color thresholds. Remote access, Settings and Quit move into the **⋯** menu. On macOS the popover uses the native system material, and on Windows it uses a solid background.
- Claude Code and Codex quotas are read from their official CLIs. A temporary read failure keeps the last reading, and a CLI that is signed out or not installed only shows its status. AgentKib no longer reads Cursor quotas or an external CodexBar configuration, and the bundled cost collector only queries local Codex and Claude Code usage.
- Long release notes in desktop update settings show up to 10 lines and scroll within their area. When you browse **Files and folders** in the composer, the loading placeholder replaces the previous list at once. The reasoning effort labeled **Maximum** now reads **Max**.

See the [upgrade guide](docs/UPGRADING.md#updating-to-03710) for rollback behavior and known limits.

### 简体中文

- macOS 上安装并登录官方 CLI 后，可以在 AgentKib 新建 Antigravity 会话，或打开归属已核实的 CLI 独有会话，再从项目 Agent 面板指派为 Worker。使用前先退出 Antigravity App、IDE 和外部 `agy`。App／IDE 会话、同时存在于两类存储中的会话，以及 Windows 和 Linux 上的 Antigravity 历史仅供浏览。Antigravity 暂不可担任项目 Agent。升级会暂停激活前的待发项，在会话内点「恢复」继续需要发送的项。
- 桌面和配对 Web 可从首页、会话顶栏和项目 Agent 面板打开待办。待办单独计数，并计入总数。可以处理拍板、授权、动手和转发四类待办，按工作区查看已结档案。只读设备可以查看和复制待办，并打开有权打开的来源。
- 由 AgentKib 托管的 Codex 项目 Agent 在空闲回收后台进程后，仍可继续接收 Worker 汇报并自动续接原会话。若某个 Codex 项目 Agent 在 v0.36.3–v0.37.9 期间已停收汇报，升级后向该会话发送一条消息即可恢复接收，此前待投的汇报会随后补送一次。
- 「结束终端并接管」失败、终端随后退出时，托管 Claude Code 会话仍可继续发送。托管 Codex 会话一轮结束后不再重复显示回复。主控给运行中的 Codex Worker 排队的任务在发出前被 AgentKib 拒绝时，主控会得知任务未派发，并可按原请求号核对结果。
- 桌面菜单栏弹窗改为紧凑布局。进行中的会话收成一行摘要，可原地展开；未读结果最多显示 3 条；「新建」打开首页的新建会话区。额度百分比沿用主窗口的颜色阈值。远程访问、设置和退出收进「⋯」菜单。macOS 上弹窗使用系统原生材质，Windows 上使用实色背景。
- Claude Code 和 Codex 的额度改由官方 CLI 读取。暂时读取失败时保留上次读数，未登录或未安装时只显示状态。AgentKib 不再读取 Cursor 额度和外部 CodexBar 配置，随包费用采集只查询本机 Codex 和 Claude Code 的用量。
- 桌面更新设置中的长更新说明最多显示 10 行，可在区内滚动。在输入栏浏览「文件和文件夹」时，加载占位会立即替换原列表。推理强度的「更高」改为「极高」，Ultra 档在各处都显示为「Ultra」。

降级表现和已知限制见[升级指南](docs/UPGRADING.md#更新至-03710)。

### 繁體中文

- macOS 上安裝並登入官方 CLI 後，可在 AgentKib 新增 Antigravity 對話，或開啟歸屬已核實的 CLI 獨有對話，再從專案 Agent 面板指派為 Worker。使用前請先結束 Antigravity App、IDE 和外部 `agy`。App／IDE 對話、同時存在於兩類儲存中的對話，以及 Windows 和 Linux 上的 Antigravity 歷史僅供瀏覽。Antigravity 暫不可擔任專案 Agent。更新會暫停啟用前的待發項目，請在對話內按「恢復」繼續需要傳送的項目。
- 桌面和配對 Web 可從首頁、對話頂端和專案 Agent 面板開啟待辦。待辦單獨計數，並計入總數。可以處理拍板、授權、動手和轉發四類待辦，依工作區查看已結檔案。唯讀裝置可以查看和複製待辦，並開啟有權開啟的來源。
- 由 AgentKib 託管的 Codex 專案 Agent 在閒置回收背景程序後，仍可繼續接收 Worker 回報並自動接續原對話。若 Codex 專案 Agent 在 v0.36.3–v0.37.9 期間已停止接收回報，升級後向該對話傳送一則訊息即可恢復接收，先前等待投遞的回報之後會補送一次。
- 「結束終端並接管」失敗、終端隨後結束時，託管的 Claude Code 對話仍可繼續傳送。託管的 Codex 對話一輪結束後不再重複顯示回覆。主控為執行中的 Codex Worker 排入的任務在送出前遭 AgentKib 拒絕時，主控會得知任務未派發，並可依原請求編號核對結果。
- 桌面選單列彈出視窗改為精簡版面。進行中的對話收成一行摘要，可原地展開；未讀結果最多顯示 3 則；「新增」會開啟首頁的新增對話區。額度百分比沿用主視窗的顏色門檻。遠端存取、設定和結束收進「⋯」選單。macOS 上彈出視窗使用系統原生材質，Windows 上使用實色背景。
- Claude Code 和 Codex 的額度改由官方 CLI 讀取。暫時讀取失敗時保留上次讀數，未登入或未安裝時只顯示狀態。AgentKib 不再讀取 Cursor 額度和外部 CodexBar 設定，隨附的費用收集只查詢本機 Codex 和 Claude Code 的用量。
- 桌面更新設定中的長更新說明最多顯示 10 行，可在區域內捲動。在輸入欄瀏覽「檔案和資料夾」時，載入中的佔位畫面會立即取代原清單。推理強度的「更高」改為「極高」，Ultra 檔在各處都顯示為「Ultra」。

降級行為和已知限制請參閱[升級指南](docs/UPGRADING.md#更新至-03710)。

### 日本語

- macOS で公式 CLI をインストールしてサインインすると、AgentKib で Antigravity セッションを新規作成するか、所有元を確認済みの CLI 専用セッションを開いて、プロジェクト Agent パネルから Worker として割り当てられます。先に Antigravity App、IDE、外部の `agy` を終了してください。App／IDE のセッション、両方の保存先にあるセッション、Windows と Linux の Antigravity 履歴は閲覧のみです。Antigravity はプロジェクト Agent になれません。有効化より前の送信待ちは更新時に一時停止されるので、送信したい項目はセッション内の「再開」で続けてください。
- デスクトップとペアリング済みの Web では、ホーム、会話のヘッダー、プロジェクト Agent パネルから「やること」を開けます。やることは個別に件数を表示し、合計にも含めます。判断・承認・手動対応・転送の各項目に対応でき、ワークスペースごとに完了履歴を読めます。読み取り専用のデバイスでも、やることの表示とコピー、開く権限がある元の会話を開くことができます。
- AgentKib が管理する Codex プロジェクト Agent は、アイドル時にバックグラウンドプロセスが終了した後も Worker からの報告を受け取れます。報告が届くと元の会話を自動で再開します。v0.36.3–v0.37.9 で既存の Codex プロジェクト Agent が報告を受け取れなくなった場合は、更新後にその会話でメッセージを 1 件送信すると受信が再開し、保留中の報告が一度だけ届きます。
- 「ターミナルを終了して引き継ぐ」が失敗し、その後ターミナルが終了しても、管理下の Claude Code セッションから送信を続けられます。管理下の Codex セッションでは、ターンの終了後に返信が二重に表示されなくなります。実行中の Codex Worker にプロジェクト Agent がキューに入れたタスクを AgentKib が送信前に拒否した場合、プロジェクト Agent には未送信として伝わり、元のリクエスト ID で結果を確認できます。
- デスクトップのメニューバーのポップオーバーがコンパクトになります。実行中のセッションは 1 行の概要にまとまり、その場で展開できます。未読の結果は最大 3 件まで表示し、「新規」ではホームの新規セッション作成欄が開きます。クォータの残量はメインウィンドウと同じ色の基準で表示します。リモートアクセス、設定、終了は「⋯」メニューにまとまります。macOS ではシステムのネイティブ素材を使い、Windows では単色の背景を使います。
- Claude Code と Codex のクォータは公式 CLI から読み取ります。一時的に読み取れない場合は前回の値を残し、サインインしていない場合や未インストールの場合は状態だけを表示します。Cursor のクォータと外部の CodexBar 設定は読み取らなくなり、同梱のコスト集計はローカルの Codex と Claude Code の使用量だけを照会します。
- デスクトップの更新設定にある長いリリースノートは最大 10 行まで表示し、領域内でスクロールできます。入力欄で「ファイルとフォルダー」を閲覧するとき、読み込み中の表示がすぐに元の一覧と置き換わります。推論の強度「より高い」は「超高」に、Ultra は各所で「Ultra」と表示されます。

ダウングレード時の動作と既知の制限は[アップグレードガイド](docs/UPGRADING.md#updating-to-03710)を参照してください。


## 0.37.9

### English

- On desktop and paired Web, the first queued message carries the pause or resume icon at its right edge. A temporary queue read failure offers **Retry**. Keyboard Enter saves an edit, while a touch keyboard can still insert a line break. The model picker follows the dark theme.
- A conversation index on desktop and paired Web jumps to turns already loaded and offers a way to load earlier turns. The composer keeps its controls during background refreshes. When you branch from a write-locked Claude Code conversation, the new branch receives the draft and its attachments after confirmation. You can still remove unclaimed queued messages from the locked conversation.
- Project Agents with multiple Workers group ordinary reports in a 60-second window. Urgent reports can close the window early. An unreachable Project Agent with reports waiting for more than 10 minutes triggers one notification through the question category. A finished Worker review can still report its result after a participant is removed. If an older report cannot safely be separated from a removed Worker’s content, the Project Agent receives a separate message without the original text.
- Deleting a Project Agent conversation shows the effect on its Workers. Removing a Worker or releasing a Project Agent withdraws its undispatched tasks. A late result from the old assignment cannot reach the new Project Agent. Worker reviews can continue when a participant’s usage limit resets.
- Project Agent tools can create user to-dos with options or a written response. A blocking to-do can trigger a desktop notification. Supported clients can read a to-do and its history within their allowed workspaces. A source link appears only when that client can open the source conversation.
- A compatible Claude Code terminal bridge shows a Project Agent report as a card from the first readable frame. DeepSeek Harness’s native queue runs before AgentKib’s queue. If AgentKib cannot confirm that a previously moved item was removed from the native queue, it puts its copy back into a paused queue for review.
- The desktop app uses Electron 44.12.1. Claude Code sending diagnostics can tie together a send and its receipt using a short request fingerprint, and distinguish a paired device’s direct and relay routes. They omit message text and original IDs.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0379) for rollback behavior and known limits.

### 简体中文

- 桌面和配对 Web 的待发队列在首项最右侧显示暂停或恢复图标。暂时读不到队列时可点「重试」。用实体键盘编辑待发消息时按回车保存，触屏键盘可用回车换行。模型选择器跟随深色主题。
- 桌面和配对 Web 的会话索引可跳到已加载的轮次，也可从索引加载更早的轮次。后台刷新期间保留已显示的输入栏控件。从写入锁定的 Claude Code 会话建立分支时，确认后把草稿和附件移到分支。锁定会话中尚未被认领的待发项仍可移除。
- 项目 Agent 指派多个 Worker 时，在 60 秒窗口内合并常规汇报。紧急汇报可提前结束等待。主控不可达且汇报待投超过 10 分钟时，经「提问」分类提醒一次。参与者移出后，已经结束的 Worker 审查仍可汇报结果。旧汇报若无法和已移出的 Worker 正文安全拆开，主控会收到一条独立消息，里面没有旧汇报正文。
- 删除项目 Agent 会话时会确认对 Worker 的影响。移出 Worker 或取消项目 Agent 会撤回它原先尚未派发的任务，旧任务的迟到结果不会投给新主控。Worker 审查可在参与者的额度恢复后继续。
- 项目 Agent 可以用工具向用户添加待办，提供选项或接收自填答案。阻塞待办可触发电脑通知。支持该功能的客户端可读取授权工作区的待办和档案，有权打开来源会话时才显示链接。
- 使用兼容的 Claude Code 终端插件时，主控汇报从首个可读帧就显示为卡片。DeepSeek Harness 的原生待发先执行。迁回待发项时若无法核实它已从原生队列移除，AgentKib 会把副本放回宿主队列并暂停，等用户查看。
- 桌面版使用 Electron 44.12.1。Claude Code 发送诊断用短指纹关联发送和回执，并区分配对设备经直连还是中继到达。导出不含消息正文或原始 ID。

降级表现和已知限制见[升级指南](docs/UPGRADING.md#更新至-0379)。

### 繁體中文

- 桌面和配對 Web 的待發佇列在首項最右側顯示暫停或恢復圖示。暫時讀不到佇列時可按「重試」。使用實體鍵盤編輯待發訊息時，按 Enter 儲存，觸控鍵盤仍可用 Enter 換行。模型選擇器會跟隨深色主題。
- 桌面和配對 Web 的對話索引可跳到已載入的輪次，也可載入更早的輪次。背景更新期間會保留已顯示的輸入欄控制項。從寫入鎖定的 Claude Code 對話建立分支時，確認後會將草稿和附件移到分支。鎖定對話中尚未被認領的待發項目仍可移除。
- 專案 Agent 指派多個 Worker 時，會在 60 秒內合併一般回報。緊急回報可提前結束等待。主控無法連線且有回報等候超過 10 分鐘時，透過「提問」類別提醒一次。參與者移除後，已結束的 Worker 審查仍可回報結果。舊回報若無法和已移除 Worker 的正文安全拆開，主控會收到一則獨立訊息，裡面沒有舊回報正文。
- 刪除專案 Agent 對話時會確認對 Worker 的影響。移除 Worker 或取消專案 Agent 會撤回原先尚未派發的任務，舊任務的遲到結果不會送給新主控。Worker 審查可在參與者的用量上限重設後繼續。
- 專案 Agent 可透過工具為使用者新增待辦，提供選項或接收自填答案。阻塞待辦可觸發電腦通知。支援此功能的用戶端可讀取已授權工作區的待辦和封存記錄，具備開啟來源對話的權限時才會顯示連結。
- 使用相容的 Claude Code 終端機外掛時，主控回報從第一個可讀取的畫面就顯示為卡片。DeepSeek Harness 的原生待發會優先執行。若無法確認移回的待發項目已從原生佇列移除，AgentKib 會將副本放回主機佇列並暫停，等使用者檢查。
- 桌面版使用 Electron 44.12.1。Claude Code 傳送診斷用短指紋關聯傳送和回執，並區分配對裝置經直連或中繼抵達。匯出不含訊息正文或原始 ID。

降級行為和已知限制請參閱[升級指南](docs/UPGRADING.md#更新至-0379)。

### 日本語

- デスクトップとペアリング済みの Web では、送信待ちキューの先頭項目の右端に、一時停止または再開のアイコンが表示されます。キューを一時的に読み取れない場合は再試行できます。物理キーボードの Enter で編集を保存し、タッチキーボードの Enter では改行できます。モデル選択画面はダークテーマに対応します。
- デスクトップとペアリング済みの Web の会話インデックスから、読み込み済みのターンに移動したり、以前のターンを読み込んだりできます。バックグラウンドで更新しても入力欄の操作ボタンが残ります。書き込みがロックされた Claude Code セッションから分岐すると、確定後に下書きと添付ファイルが分岐先に移ります。元のセッションでも、処理が始まっていないキュー項目は削除できます。
- 複数の Worker を割り当てると、プロジェクト Agent への通常の報告が 60 秒の間にまとめられます。緊急の報告が来た場合は早く送信されます。プロジェクト Agent に接続できず、報告が 10 分を超えて待機すると、「質問」カテゴリで一度通知します。参加者を外した後も、完了した Worker レビューの結果は届きます。外した Worker の内容を分離できない旧形式の報告については、元の本文を含まない別メッセージが届きます。
- プロジェクト Agent のセッションを削除するときに、Worker への影響を確認できます。Worker の割り当て解除やプロジェクト Agent の解除では、まだ送られていない元のタスクが取り消されます。遅れて届いた結果が新しいプロジェクト Agent に送られることはありません。参加者の使用上限がリセットされると Worker レビューを再開できます。
- プロジェクト Agent のツールからユーザーの ToDo を作成できます。選択肢または自由入力で回答でき、作業を止めている ToDo はデスクトップに通知できます。対応するクライアントは許可されたワークスペース内の ToDo と履歴を読み取り、元の会話を開く権限がある場合にリンクを表示します。
- 対応する Claude Code ターミナルプラグインでは、プロジェクト Agent への報告が最初に読み取れる時点からカードとして表示されます。DeepSeek Harness 側の送信待ちが先に処理されます。移行中に元のキューから削除されたことを確認できない項目は、確認できるように AgentKib の一時停止中のキューに戻します。
- デスクトップアプリは Electron 44.12.1 を使用します。Claude Code の送信診断は短い指紋で送信と受領記録を関連付け、ペアリング済みデバイスの直接接続とリレーを区別します。エクスポートにはメッセージ本文や元の ID は含まれません。

ダウングレード時の動作と既知の制限は[アップグレードガイド](docs/UPGRADING.md#updating-to-0379)を参照してください。

## 0.37.8

### English

- The default Project Agent policy reminds you every 25 consecutive automatic turns and keeps delegation running. Custom limits still pause delegation. Later tasks can carry just the Worker’s role name when its instructions are still in context. A Worker continuation can be tried again after AgentKib confirms the previous attempt was never dispatched.
- When a paired Claude Code terminal takes over the same Project Agent session and is verified as its only writer, it can get the Worker tools and reports that have yet to be sent while earlier work is still being checked. Supported terminal plugins can set the Project Agent notice and reload in place while idle.
- On macOS, a managed Claude Code session that needs a restart to clear its write lock shows the requirement in the composer and header. The conversation can stay closed during recovery on the same Mac. See the [upgrade guide](docs/UPGRADING.md#updating-to-0378).
- Desktop and paired Web show the outgoing queue above the composer in managed Claude Code sessions. Queue previews show the actual Worker task, editing preserves line breaks, and **Pause queue** is separate from individual message actions. The managed Codex queue control stays in place when temporarily unavailable, and a queued Codex input appears before its tool calls and reply.
- Desktop and paired Web question cards show recommended choices and progress while you answer. Answered cards open as summaries and can be expanded to review the choices. You can also retry loading a sent image when its read check fails.
- The desktop Worker assignment dialog updates eligibility while open and preserves other selections. Devin checks its own workspace trust list after a restart. Antigravity sessions that can only be read are labelled **View only**.
- Desktop lists keep the selected detail while you search, filter, or page. On desktop and paired Web, typing while reading earlier messages keeps the visible text in place. Scan progress alone no longer shows a failure notice when the session directory is usable. The app still reports read failures or incomplete coverage after a scan stops.
- A covered desktop window keeps its conversation stream, and a paused stream resubscribes as soon as the window returns. On macOS, system sleep no longer counts toward Worker offline or no-progress timers.
- Compatible DeepSeek Harness sessions keep messages queued from AgentKib in its outgoing queue. When quitting or switching to a newer host would interrupt DeepSeek Harness messages still waiting in its own queue, AgentKib asks before continuing.
- Computer linking, host registration, and recovery of interrupted work use consistent status wording when the outcome is unconfirmed.

### 简体中文

- 项目 Agent 默认每满 25 个连续自动轮次提醒一次，委派继续。自设上限到达时仍会暂停。确认 Worker 的上下文里还保有职责说明时，后续任务可以只附职责名称。Worker 续发确认上一次未派发后可以再试。
- 已配对的 Claude Code 终端接回同一个项目 Agent 会话，且核实为唯一写入端时，早先待办仍在核对期间也可以拿回 Worker 工具和从未送出的汇报。支持的终端插件可以设置项目 Agent 公告，并在空闲时原地重新载入。
- macOS 上，托管 Claude Code 会话的写入锁需要重启时，输入区和顶栏会提示。用原来的 Mac 恢复时，可以始终关着原会话。见[升级指南](docs/UPGRADING.md#更新至-0378)。
- 托管 Claude Code 的输入框上方可在桌面和配对网页查看待发队列。队列预览显示 Worker 的任务正文，编辑保留换行，「暂停队列」与单项操作分开。托管 Codex 的队列暂不可用时，入口保留在原位，排队输入会显示在同一轮的工具调用和回复之前。
- 桌面和配对网页的提问卡作答时显示推荐选项和进度。已答卡默认显示摘要，展开可查看选项。已发送图片读取核验失败后也可以重新加载。
- 桌面指派弹窗打开时会更新 Worker 资格，并保留其他勾选。重启后仍会检查 Devin 自己的工作区信任清单。只读 Antigravity 会话显示「仅可查看」。
- 在桌面列表搜索、筛选或翻页时保留当前详情。在桌面和配对网页上翻阅读时，输入草稿不会移动可见正文。目录可用时，扫描进度本身不再触发失败提示。读取失败或扫描停止后覆盖仍不完整时，应用仍会提示。
- 桌面窗口被遮挡时保持会话连接，回到窗口后立即恢复已暂停的会话流。macOS 系统睡眠不计入 Worker 的离线和无进展时长。
- 兼容的 DeepSeek Harness 会话可将从 AgentKib 加入的消息留在 AgentKib 的待发队列。退出或切换到新版后台会中断 DeepSeek Harness 自己的待发消息时，AgentKib 会先询问。
- 电脑绑定、宿主登记和退出后恢复任务等场景统一了「结果未确认」相关状态用词。

### 繁體中文

- 專案 Agent 預設每滿 25 個連續自動回合提醒一次，委派繼續。達到自訂上限時仍會暫停。確認 Worker 的上下文仍保有職責說明時，後續任務可以只附職責名稱。確認上一次續發未派送後，可以再試一次。
- 已配對的 Claude Code 終端機接回同一個專案 Agent 對話，且確認為唯一寫入端時，先前的待辦仍在核對期間也能取回 Worker 工具和從未送出的回報。支援的終端機外掛可以設定專案 Agent 公告，並在閒置時就地重新載入。
- macOS 上，受管理的 Claude Code 對話需要重新啟動才能解除寫入鎖定時，輸入區和頂端會顯示提示。在原本的 Mac 上復原時，可以一直關著原對話。請參閱[升級指南](docs/UPGRADING.md#更新至-0378)。
- 桌面與配對網頁可在受管理的 Claude Code 輸入框上方查看待發佇列。預覽顯示 Worker 的任務本文，編輯保留換行，「暫停佇列」與個別操作分開。受管理的 Codex 佇列暫時無法使用時，入口仍留在原處，排入佇列的輸入會顯示在同一回合的工具呼叫和回覆之前。
- 桌面與配對網頁的提問卡在作答時顯示推薦選項和進度。已答卡預設顯示摘要，可展開查看選項。已傳送的圖片讀取驗證失敗後也能重新載入。
- 桌面指派視窗開啟時會更新 Worker 資格，並保留其他勾選。重新啟動後仍會檢查 Devin 自己的工作區信任清單。唯讀的 Antigravity 對話會顯示「僅可查看」。
- 在桌面清單搜尋、篩選或換頁時會保留選取的詳細資料。在桌面與配對網頁往上閱讀時，輸入草稿不會移動可見的本文。目錄可用時，掃描進度本身不再觸發失敗提示。讀取失敗或掃描停止後涵蓋範圍仍不完整時，應用程式仍會顯示提示。
- 桌面視窗被遮住時保持對話連線，回到視窗後立即恢復已暫停的對話串流。macOS 系統睡眠不計入 Worker 的離線和無進展時間。
- 相容的 DeepSeek Harness 對話可將從 AgentKib 加入的訊息保留在 AgentKib 的待發佇列。結束或切換至較新的主機會中斷 DeepSeek Harness 自己的待發訊息時，AgentKib 會先詢問。
- 電腦綁定、主機登記與結束後繼續任務等情況統一了「結果未確認」相關狀態用語。

### 日本語

- プロジェクト Agent は既定で自動ターンが連続して 25 回に達するたびに通知し、委任を続けます。カスタム上限に達した場合は一時停止します。役割の説明が Worker のコンテキストに残っている場合、その後のタスクには役割名だけが付きます。前回の再開要求が未送信と確認できた場合は、もう一度試せます。
- ペアリング済みの Claude Code ターミナルに同じプロジェクト Agent セッションを戻し、そのターミナルだけが書き込めると確認できた場合、先行タスクを確認中でも Worker ツールと未送信の報告を受け取れます。対応するターミナルプラグインでは、プロジェクト Agent の告知を設定でき、待機中に同じセッションで再読み込みできます。
- macOS で管理下の Claude Code セッションの書き込みロックを解除するのに再起動が必要な場合は、入力欄とヘッダーに表示します。同じ Mac で復旧するときは、対象のセッションを閉じたままで進められます。[アップグレードガイド](docs/UPGRADING.md#updating-to-0378)を参照してください。
- デスクトップとペアリング済みの Web では、管理下の Claude Code の入力欄の上に送信待ちのキューを表示します。プレビューには Worker のタスク本文が表示され、編集しても改行が保持されます。「キューを一時停止」は個別の操作から分かれました。管理下の Codex のキューは一時的に使えない場合も同じ位置に表示され、キューから送られた入力は同じターンのツール呼び出しと回答より前に並びます。
- デスクトップとペアリング済みの Web では、質問への回答中におすすめの選択肢と進捗が表示されます。回答済みカードは要約で表示され、展開すると選択肢を確認できます。送信済み画像の読み取り確認に失敗した場合は再試行できます。
- デスクトップの Worker 割り当て画面は、開いたままでも候補の状態を更新し、ほかの選択を保持します。再起動後も Devin 自身のワークスペース信頼リストを確認します。閲覧のみの Antigravity セッションには「閲覧のみ」と表示します。
- デスクトップの一覧で検索、絞り込み、ページ移動をしても、選択した詳細は保持されます。デスクトップやペアリング済みの Web で過去のメッセージを読みながら下書きを入力しても、表示中の本文は動きません。セッション一覧が利用可能な場合、スキャンの進捗だけで読み取り失敗は表示されません。読み取りに失敗した場合やスキャン停止後も読み込みが不完全な場合は、引き続き通知します。
- デスクトップのウィンドウが覆われてもセッションの接続を維持し、ウィンドウに戻ると一時停止していたストリームをすぐに再開します。macOS のスリープ時間は Worker のオフライン時間や進捗がない時間に含めません。
- 対応する DeepSeek Harness セッションでは、AgentKib からキューに入れたメッセージは AgentKib に残ります。終了や新しいホストへの切り替えで DeepSeek Harness 側の送信待ちのメッセージが中断される場合は、先に確認を表示します。
- パソコンの関連付け、ホストの登録、終了時に中断した作業の再開で、結果が未確認の場合の表示を統一しました。

## 0.37.7

### English

- Managed Claude Code keeps each input before its tool calls and replies when loaded history overlaps live updates.
- Desktop and paired Web can retry a managed Claude Code approval once when it was confirmed unsent due to stale state and the same approval is still pending. Long command previews in approval cards scroll within the card and support keyboard scrolling.
- The review workflow waits for a busy Claude Code terminal Worker before delivering its next task. Cancelling a review or removing a Worker withdraws tasks still waiting in AgentKib. The Project Agent can inspect the reason when delivery is refused.
- Desktop keeps pasted attachments and long drafts when you switch conversations. Sent images on desktop and paired Web stay stable during live updates and keep loading through a brief delay before offering **Retry**.
- The managed Codex outgoing queue also appears above the composer on desktop and paired Web, with editing, reordering, and removal where permitted.
- On macOS, you can reopen a managed Claude Code conversation stuck on **Write locked** and restart the same Mac so AgentKib can verify the previous writer exited. Once verified, an eligible terminal can reconnect and recover its existing Worker tools. See the [upgrade guide](docs/UPGRADING.md#updating-to-0377) for the required order and prerequisites.

### 简体中文

- 托管 Claude Code 的历史与实时更新重叠时，每轮输入按原顺序显示在这一轮的工具调用和回复之前。
- 桌面和配对网页的托管 Claude Code 审批如果因状态过期而明确未派发，同一张审批卡仍待处理时可自动重试一次。审批卡里的长命令预览支持框内滚动和键盘操作。
- Claude Code 终端 Worker 忙时，审查任务等到它空闲才送达。取消审查或移出 Worker 会撤回仍在 AgentKib 队列里的任务。投递被拒时，项目 Agent 可以查看原因。
- 切换会话时，桌面保留粘贴的附件和长正文草稿。桌面和配对网页的已发送图片在实时更新时保持稳定，短暂读不到时会先继续加载，再按实际结果显示「重试」。
- 托管 Codex 的待发队列也显示在桌面和配对网页的输入框上方，有权限时可以编辑、排序和移除。
- macOS 上托管 Claude Code 会话卡在「写入锁定」时，可先打开原会话，再重启同一台 Mac，让 AgentKib 核对旧写入进程是否退出。核实后，符合条件的终端可以重新连接并恢复原有的 Worker 工具。操作顺序和前提见[升级指南](docs/UPGRADING.md#更新至-0377)。

## 0.37.6

- Paired phone and Web clients can keep reading the session list, history, and settings while AgentKib dispatches queued work. These reads previously could fail while a write was in progress.
- Claude Code terminal conversations keep replies in transcript order when live updates overlap loaded history, including replies to Worker reports.
- Worker roles have three more presets: Code Reviewer, Product Manager, and UI/UX Designer. Paired clients can identify the agent in assignment candidates, and sessions from disabled agents are excluded. Antigravity remains listed when only ACP is disabled.
- Codex shows a lightning menu with the available service tier names when it offers more than two tiers. Two tiers still use the lightning toggle. The desktop sidebar now keeps the new-session shortcut within the available width.
- The Claude Code terminal guide clarifies when **Stop** is available and that it stops the current turn while keeping the terminal session open.

## 0.37.5

### Sending and session history

- Managed Claude Code on desktop and paired Web checks the conversation at dispatch. The host can wait up to four seconds for an eligible turn from the same device to settle, then rechecks access, settings, and the active writer. If it confirms the message was never sent and the state is ready, AgentKib can refresh and try once. For an unknown outcome it checks the original receipt. Repeating the same request ID while it is in progress can return the original result after it settles, with one native write.
- If the target turn ends during preflight, an eligible **Add to this turn** draft becomes a new message. Its preview follows the last reply visible at handoff. If an already submitted addition is refused because the turn ended, the draft stays in place and **Retry** sends it as a new message.
- Spend less time preparing cold managed Claude Code sends. Changing reasoning effort when the current model and runner are ready can take effect without restarting the runner. After an interrupted managed process is verified to have exited, sending and settings can become available again.
- Desktop and paired Web show Claude Code’s native visible progress summaries in their original position. Private thinking stays hidden. If AgentKib confirms that an adopted conversation’s native history is gone, it can retire an idle entry after checking for pending work and unresolved receipts. When a receipt is unresolved, eligible clients can remove the entry from the list while keeping the receipt.

### Project Agents

- A Project Agent can start a review between two assigned Workers and receive the final result. Desktop and paired Web show the current round and participants. A Project Agent can also post a notice, shown in its panel and included with new tasks while the notice is active, for up to 24 hours. The bundled Claude Code bridge 0.5.23 adds these tools to compatible terminal Project Agents and keeps managed Claude processes from taking a terminal binding.
- Removing a Worker withdraws that Project Agent’s tasks that are still waiting in the AgentKib queue. Pausing delegation also holds tasks that have not yet reached the agent. Claude Worker reports use native completion evidence to avoid reporting the same turn again when a live report or history arrives late. Open the Worker conversation directly from a report on desktop or paired Web.
- Devin assignments and sends check the installed CLI, sign-in, and whether the original session can be used. A workspace trust refusal keeps the task unsent.
- A confirmed local action can continue an eligible Codex default Auto conversation in its original workspace. Use this from the desktop when sending, setting a Project Agent, or assigning a Worker. Codex keeps on-request approval and network restrictions. Temporary directories outside the workspace remain outside the write scope.

### Desktop, Web, and phone

- Enable or disable Antigravity and Devin in desktop Agent settings. Disabled agents are filtered out of new sessions, browsing, search, and assignment on desktop and paired Web. Active turns can settle and queued work is held. Antigravity’s existing ACP restrictions still apply. The Codex, Claude Code, and DeepSeek Harness switches are disabled in this release.
- Desktop and paired Web share the new-session flow, keep drafts, and choose an installed, enabled agent when needed. Onboarding and Web Home prioritize conversations you can act on and keep read-only history openable.
- An unreadable MCP entry appears on its own row. The remaining services can still be read and edited. Open the owning configuration or remove an entry that AgentKib can safely identify.
- Paired clients that declare support can read active review and notice data. The host keeps the original outcomes of settled control requests while trimming large receipt payloads after seven days. Existing clients keep their compatible views and receipts. Mobile catalog traffic reductions require the corresponding phone app update.

**Known limitation.** If an interrupted Devin turn reaches its Project Agent only through history catch-up, text Devin already wrote may be missing from the report.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0375) before rolling back with reviews or queued work.

### 发送与会话记录

- 桌面和配对网页在派发时核对托管 Claude Code 会话。宿主可为同一设备符合条件的轮次等待最多四秒，派发前再核对权限、设置和写入者。明确未派发且状态就绪时，可以刷新后重试一次。结果未知时核对原回执。同一请求号在途重放可等原请求结清后返回原结果，原生只写入一次。
- 预检时目标轮次已结束，符合条件的「加入本轮」草稿会作为新消息发出，预览接在交接时最后可见的回复后。已经提交的插话因轮次结束被拒时保留原稿，点击「重试」可作为新消息发送。
- 缩短托管 Claude Code 冷启动发送的准备时间。模型和进程已就绪时，单改推理强度可以原地生效。核实旧托管进程已经退出后，可以恢复发送和设置。
- 桌面和配对网页在原位置显示 Claude Code 原生公开的中途摘要，私有思考保持隐藏。接管过的会话确认原生转录已不存在时，空闲且没有待办或未结清回执的记录可以自动从目录退役。若有未结清回执，有权限的客户端可从列表移除条目并保留回执。

### 项目 Agent

- 项目 Agent 可让两名已指派的 Worker 进行审查、修改和复审，完成后收到终报。桌面和配对网页显示轮次和参与者。项目 Agent 也能发布公告，公告显示在面板里，在有效期内随新任务附送，最长 24 小时。随包的 Claude Code 桥接插件升到 0.5.23，为兼容的终端主控提供这两项工具，并防止托管进程抢占终端绑定。
- 移除 Worker 会撤回该主控在 AgentKib 队列中尚未派发的任务。暂停委派也会让尚未交给 Agent 的任务留在队列。Claude Worker 的实时汇报与迟到的历史补报按原生完成证据去重。桌面和配对网页可从汇报直接打开 Worker 会话。
- 指派 Devin 或向它派工时，核对已安装的 CLI、登录及原会话能否接续。工作区信任被拒时，任务保持未发送。
- 符合条件的 Codex 默认 Auto 会话，可以在本机确认后留在原工作区续接。发送、设为项目 Agent、指派 Worker 都可触发确认。Codex 仍按需审批，网络仍受限，工作区外的临时目录不在可写范围内。

### 桌面、Web 与手机

- 在桌面的 Agent 设置里可启停 Antigravity 和 Devin。停用后会从桌面和配对网页的新建菜单、浏览、搜索及指派候选中移除，正在运行的轮次可结清，排队任务会暂停。Antigravity 原有的 ACP 限制继续生效。Codex、Claude Code 和 DeepSeek Harness 的开关在本版置灰。
- 桌面和配对网页的新建入口统一，保留草稿，必要时选择已安装且启用的 Agent。首次使用建议和 Web 首页优先显示可操作的会话，只读历史仍可打开。
- 无法读取的 MCP 服务单独标记，其余服务照常查看和编辑。可以打开所属配置，能安全识别的条目也可以移除。
- 声明支持的配对客户端可读取进行中的审查和公告。宿主在七天后精简已结清回执的大字段，保留原结果，旧客户端的兼容读取照常。手机端减少整份目录读取需要对应的手机 App 更新。

**已知限制。** Devin 的中断轮次如果通过历史补报才汇报给项目 Agent，汇报可能缺少已经写下的内容。

有进行中的审查或排队任务时，回退前请先看[升级指南](docs/UPGRADING.md#更新至-0375)。

## 0.37.4

### Claude Code and Project Agents

- Verify the previous model when taking over or reopening a Claude Code session. When takeover evidence is missing or still being checked, the previous model remains unknown. Worker reports that arrive during **Restore defaults** are kept.
- Keep Claude Code conversations in the default session list as terminal sessions after handback. Separate queue pauses from handback and show the first send’s status sooner after takeover.
- Send immediately after returning to a managed Claude Code conversation or changing its model. The selected model and reasoning effort take effect together on the next message. If the host confirms a stale-state rejection happened before dispatch, the desktop and paired Web can check the current state and retry the send once. The checks before a retry have a four-second deadline. If they time out, the original draft stays available to retry.
- Assign an eligible Claude Code conversation as a Worker after its terminal exits. AgentKib can take over at the first task once it verifies the conversation can accept it. For a conversation with no terminal bridge binding, the first task uses the stricter verified permission mode and preserves any model and effort already selected in AgentKib.
- Stopping the Project Agent’s turn pauses future delegation. Tasks already queued in a Worker stay queued and can still run. Pending reports are retained and delivered in order on resume. A Worker queue waiting for automatic recovery can still accept eligible tasks. A queue that needs you to resume remains paused.
- After you remove the last item from a paused Claude Code queue, the Project Agent can queue new tasks again if nothing else is held. If a quota continuation is still waiting, the pause keeps it from starting until you choose **Resume**.
- When a Worker is idle and its task has no recorded ending, AgentKib checks again before reporting **Turn ended: unknown**. A result confirmed later can still reach the Project Agent.
- Eligible managed Claude Code and Codex work can keep its scheduled quota continuation across an AgentKib restart. Sleep time no longer counts toward Worker time without progress. If a running Worker’s current reasoning effort is unavailable, AgentKib shows the effort selected for that model, when available.

### Desktop, Web, and notifications

- Home labels **Add workspace** and shows a retry when the workspace list fails to load. A backend startup failure shows one notice on Home. Page shortcuts follow the sidebar order using ⌘1–⌘6 on macOS and Ctrl+1–Ctrl+6 on Windows and Linux. Narrow windows keep the new-session button and settings icons available.
- Workspace sources and conversation counts agree, and missing agent installations are no longer flagged as problems. The desktop assignment dialog and supported panels only flag tools that are known to be unavailable.
- The conversation page shows **Delegation paused**, with a way to resume for devices that can manage delegation. After an established connection drops for about two seconds, it shows **Connection lost** until it reconnects. Retrying and signed-out states use short labels.
- Sending clears the composer so you can keep typing. You can recover the original draft when the host confirms it was not sent, and text entered afterward is kept. The message preview stays visible until the matching message appears in the agent’s conversation history.
- Web Home shows a read failure when the catalog cannot load and there is no saved list. Read-only conversations say **View only**. The Web pairing page fits the authorization code and buttons at phone width.
- Opening desktop notification settings rereads the system permission. On iPhone, enabled Live Activities include running Workers under their Project Agent. After dismissal, the activity stays dismissed until that project’s work ends. If the relay is temporarily unreachable, AgentKib retries ending the previous Live Activity after reconnecting.
- During a normal quit, AgentKib waits for pending remote access changes to be saved.

### Responsiveness

- Reduce background refresh work with many conversations, skills or workspaces. Read-status updates avoid repeated reads and publish actual changes. Large lists in the sidebar, workspace and search scroll more smoothly.

- Browse Antigravity App and IDE conversations using local files only. A conversation with no readable body can still show its title.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0374) before switching Codex accounts or downgrading with pending Worker reports.

### Claude Code 和项目 Agent

- 接管或重新打开 Claude Code 会话时核实接管前的模型。缺少接管证据或仍在核实时，原模型保持未知。「恢复默认设置」期间收到的 Worker 汇报会保留。
- 交还终端的 Claude Code 会话留在默认目录，并继续归为终端会话。交还与队列暂停分开显示，接管后更快看到首条发送的状态。
- 切回托管 Claude Code 会话或切换模型后可立即发送。选好的模型和推理强度在下一条消息上一起生效。宿主明确因状态版本过期而未派发时，桌面和配对网页可核对最新状态后自动重试一次。重试前的核对最多等待 4 秒，超时仍保留原稿，可以再次重试。
- 终端退出后，可以直接指派符合条件的 Claude Code 会话。AgentKib 核实它能接任务后，在首次派工时接管。没有终端桥接绑定的会话采用核实到的较严格权限，保留在 AgentKib 选好的模型和推理强度。
- 停止项目 Agent 当前一轮会暂停之后的委派。已排进 Worker 队列的任务仍可能启动。待发汇报保留并在恢复后按顺序送达。等待自动恢复的 Worker 队列仍可接收符合条件的任务。需要用户恢复的队列继续暂停。
- 删除 Claude Code 暂停队列中的最后一项后，如果没有其他待办，项目 Agent 可以继续排任务。若仍有额度续跑在等，暂停会继续生效，直到你点击「恢复」。
- Worker 已空闲而任务缺少结束记录时，AgentKib 再次核对后汇报「结束，结果未知」。之后核实到的结果仍可送达项目 Agent。
- 符合条件的托管 Claude Code 和 Codex 任务重启后仍可等额度重置再继续。睡眠时间不再计入 Worker 的无进展时长。运行中的 Worker 缺少当前推理强度读数时，显示该模型已选的强度，未选择时留空。

### 桌面、Web 和通知

- 首页的「添加工作区」主按钮带文字，工作区读失败时提供重试。后台启动失败时，首页只显示一处提示。页面快捷键按侧栏顺序排列，macOS 使用 ⌘1–⌘6，Windows 和 Linux 使用 Ctrl+1–Ctrl+6。窄窗口保留新建会话按钮和设置侧栏图标。
- 工作区来源与会话数显示一致，未安装的来源不再标为问题。桌面指派对话框和支持该提示的面板只标出明确的「工具未就绪」。
- 会话页显示「委派已暂停」，具备管理权限的设备可恢复委派。曾连接到电脑后断开约两秒会显示「连接中断」，重连后收起。重试中、未登录改用简短的状态词。
- 发送时立即腾空输入框，可以继续输入。确认未派发时可恢复原草稿，随后输入的内容会保留。发送预览会保留到 Agent 的会话记录中出现对应消息。
- Web 首页读不到目录且没有可用列表时显示读取失败。只读会话标为「仅可查看」。网页配对页在手机宽度下可看到授权码和操作按钮。
- 打开桌面通知设置时重读系统授权。iPhone 开启实时活动时，运行中的 Worker 会计入所属项目 Agent。划掉后，同一组尚未结束的工作不会让它重新弹出。中继暂时连不上时，恢复连接后会重试结束旧的实时活动。
- 正常退出 AgentKib 时，会等待正在保存的远程访问授权变更。

### 性能

- 大量会话、技能和工作区的后台刷新更轻。已读更新减少重复读取，只发布实际变化。侧栏、工作区和搜索结果在会话多时滚动更顺。

- Antigravity App 和 IDE 的会话浏览只读本地文件。没有可读正文时仍可显示标题。

切换 Codex 账号或带着待发 Worker 汇报降级前，请查看[升级指南](docs/UPGRADING.md#更新至-0374)。

## 0.37.3

### Conversations, Workers, and recovery

- A Claude Code Worker can take tasks after its terminal closed before an AgentKib restart. A returning terminal can reconnect to the original session and project.
- Keep live Claude Code text in order as history arrives or the backend restarts. Keep selected workspace files when the composer reopens. Approvals and answers settle independently even when the Home and conversation views receive updates in a different order.
- Keep the running indicator visible during a turn. Show send results beside the relevant message, and settle **Stop** and **Add to current turn** against the actual turn. Known rejected sends are shown as **Not sent**.
- When AgentKib quits from this version onward, it checks the interrupted turn and transcript before continuing a long Claude Code session. When it cannot confirm recovery, Home can take you to the interrupted session and the Project Agent can receive the result.
- Worker reports follow their originating task. Pending Claude Code reports survive handover between AgentKib and the terminal. After a system interruption, the host resumes eligible reports and queued messages once it can safely send them.

### Usage limits, notifications, and background activity

- Usage limits and scheduled continuation appear beside the session title. Scheduled work can continue after a reset days away or when the computer wakes. A depleted balance remains visible and requires you to act.
- AgentKib requests system notification permission on the first eligible launch if you have never set desktop notifications. Re-registering a phone subscription retries Live Activities.
- Reduce repeated background reads when the conversation list is busy or conversation details take longer to load.

### Skills, MCP, and local files

- Skills and MCP keep readable entries visible when individual entries fail. A broken skill link leaves the rest of the list readable.
- Preserve unreadable settings and pairing files to protect the original data. The rest of the app remains usable when a remote connection’s configuration cannot load.

See the [upgrade guide](docs/UPGRADING.md#updating-to-0373) for the steps from 0.37.2, older queues, and known limitations.

### 会话、Worker 和恢复

- Claude Code Worker 先退出终端、再重启 AgentKib 后，可以继续接收任务。终端重新打开时可以连回原会话和项目。
- Claude Code 在记录写入或后台重启时保持正文顺序，减少重复显示。输入框重新打开时保留已选的工作区文件。首页和会话页先后收到更新时，审批和提问各自结清。
- 运行中的会话继续显示运行状态。发送结果显示在对应消息旁；停止和「加入本轮」按实际轮次确认。确认未派发的发送显示「未发送」。
- 从本版开始，退出时先核对被中断的轮次和转录，再续跑长会话。无法核实续跑时，可从首页打开中断的会话，项目 Agent 也能收到结果。
- Worker 汇报关联原派工。Claude Code 在终端和 AgentKib 之间交接时保留待发汇报；因系统中断的汇报和符合条件的排队消息会在可以安全发送时继续。

### 额度、通知和后台读取

- 额度状态和自动继续时间显示在会话标题旁。重置在几天后或电脑睡眠错过重置时，已安排的任务也能在条件允许时继续。余额耗尽会保留提示，等待用户处理。
- 从未设置过电脑通知时，AgentKib 在首次符合条件的启动中请求系统授权。手机重新订阅后会重试实时活动。
- 会话目录繁忙、详情读取较慢时，减少后台重复读取和 CPU 占用。

### 技能、MCP 和本地文件

- 技能和 MCP 页遇到个别条目读取失败时，仍保留可读条目。技能链接失效时，其他条目仍可读取。
- 保护无法读取的设置和配对文件，避免覆盖原数据。远程连接配置无法加载时，应用其他功能仍可用。

从 0.37.2 更新前，请先查看[升级指南](docs/UPGRADING.md#更新至-0373)中的退出顺序、旧队列和已知限制。

## 0.37.2

### Conversations and recovery

- AgentKib checks send results automatically. The yellow banner and **Verify** button from earlier releases are gone. The composer shows **Checking**, **Outcome unconfirmed**, or **Not sent** with **Retry**. When an earlier outcome is unconfirmed, you can send a new message without resending the original input.
- **Return to terminal** automatically checks the original receipt before returning a Claude Code session. If a send queue pauses because an outcome is unconfirmed, choose **Resume** to continue with the remaining messages.
- Claude Code Workers can receive tasks again after switching between the terminal and AgentKib. AgentKib can take over long conversations without requiring context compaction first. If no model or reasoning effort is selected, new managed turns use Claude Code’s own settings. The model stays blank until AgentKib can confirm it from the conversation history.
- When a supported Claude Code Worker reaches its usage limit, its availability shows when it can take work again.

### Conversation list and history

- The desktop keeps the last conversation list when a refresh fails. It retries automatically and shows **Catalog not updated** with **Retry** if the problem continues. In the sidebar, running indicators respond sooner when a session starts or stops.
- Supported Codex and Claude Code sessions accept messages up to 640 KiB in UTF-8. Sending to Claude Code in a terminal requires an up-to-date bridge plugin for the higher limit.

### Read-only connections between computers

- New pairings use two exchanges. Both computers display the same six-digit verification number for you to compare before approval. Update both computers before pairing. Existing connections continue to work.
- A shared catalog shows only conversations in workspaces the sharing computer makes available. Remote catalogs and history pages have size limits, and the desktop keeps recently read pages within a memory budget.

### Fixes

- Fix a case of duplicate text in live Claude Code replies.
- Keep a history reference you add again to a new draft when a receipt for the earlier message arrives late.
- Fix an error that could make a Claude Code session unreadable while AgentKib is running.

### Known limitations

- On Windows, recovery after restarting AgentKib is limited to messages added to a running Claude Code turn whose original input can be verified.
- After taking over a Claude Code session, its settings can take longer to load while AgentKib checks the conversation history. If that check is interrupted, the model can stay blank until the history changes. **Restore defaults** can appear available while a pending task in Claude Code prevents the change.

## 0.37.1

### Managed sessions and Workers

- On macOS and Linux, managed agents such as Claude Code can use tools on your login shell's PATH. AgentKib can find Homebrew tools and Node.js installed with nvm even when opened from the Dock.
- Fix duplicate Worker reports after restarting AgentKib.
- On Linux and Windows, use **Verify** to recover an unconfirmed message added to a running Claude Code turn once the previous process is confirmed to have exited. The original input is never resent by verification.
- When a session returns to the Claude Code terminal, model and permission labels stay clear until the terminal reports its current settings. AgentKib retries the first status update after a dropped connection or temporary unavailability.

### Read-only connections between computers

- History and read status follow the workspaces currently registered on the sharing computer. AgentKib checks the workspace scope again before returning the result.
- Browse Cursor and DeepSeek Harness conversations and see context compaction markers in history. Other valid entries remain visible when a record is unrecognized.

## 0.37.0

### Conversations and recovery

- On macOS, resuming a Claude Code session in the terminal after AgentKib took it over automatically returns control to the terminal, canceling any running turn first. With the terminal closed, opening the session in AgentKib automatically checks any unconfirmed state. If the previous process’s exit is unconfirmed, use **End process** or **Continue in a fork** when available. If neither is available, start a new session in the same workspace. To hand it back manually, choose **Return to terminal** in the desktop **Connect terminal** panel.
- On macOS, if managed Claude Code loses the start or result of a message added to a running turn, **Verify** can restore control once the old process is confirmed to have exited. Verification never resends the original input.
- When AgentKib cannot follow a conversation that the Codex app still owns, its history remains readable and sending and stopping are temporarily unavailable. You can control it again when the connection recovers, or continue the same thread in AgentKib after the Codex app releases its write lock.

### Notifications

- Get system notifications on your computer without setting up phone push. Click a notification to open its conversation. AgentKib stays quiet when you are already viewing that conversation in the foreground.
- **Notifications** is now a top-level Settings page. Set computer notifications and phone push separately, and manage their shared categories and quiet hours in one place. Turn on **Worker results** if you want to be notified when a Worker finishes or fails.

### Project Agents and Workers

- When scheduled Claude Code work fails to dispatch, AgentKib checks the original receipt before pausing or retrying. It retries work confirmed not to have been sent with progressively longer waits. Unknown results still require verification.
- The host supports assigning Workers from compatible paired phones and web clients within authorized workspaces. In the assignment dialog, short status labels show why a candidate is unavailable.
- Set a Worker’s role label and instructions from a preset or edit them yourself. Roles appear separately from task titles, and reports retain the role at the time of reporting.

### Responsiveness

- Slow background reads are less likely to delay conversation controls, and checking Git worktrees for the conversation list runs off the main runtime thread.
- Changes to authorized scan folders and restored workspaces are confirmed as soon as they are saved. If workspace discovery is busy or fails afterward, AgentKib shows that separately so you can retry discovery.

## 0.36.6

### Conversations

- Staying at the bottom of a conversation in view marks it as read. AgentKib combines read-status requests and avoids unnecessary directory reads while you scroll.
- Claude Code terminal conversations keep messages in order and remove duplicates as live previews are replaced by saved history.
- In supported managed Claude Code sessions, choose **Verify** when a result is unconfirmed. If AgentKib cannot verify that the previous process has exited, you can refresh the status in read-only mode. Verification never resends the original request.

### Project Agents and Workers

- Refreshing Insights no longer stalls the backend. Reopening the Worker assignment dialog shows the last results while it refreshes them.
- A scheduling timeout affects only the current session, so other Project Agents keep their delegation state. Losing access still pauses the affected delegations.
- Worker completions and failures are excluded from push notifications by default. The **Worker results** option is supported, and the Settings control will follow in a later release. Requests that need your approval or answer still notify you according to your preferences.
- Project Agents can change the model of an idle managed Claude Code Worker even while its CLI process remains open.

### Remote access and recovery

- Paired Web can reconnect to live updates after an interruption, resume from the last received update, and respect the host’s retry delay. It checks authorization before ending a pairing on an ambiguous error.
- AgentKib checks which tasks can resume after you quit or update. If it cannot stop or resume a task, the receipt retains the specific reason. A queue recovery failure is recorded separately from a successful Claude Code turn resume.

## 0.36.5

### Conversation interface

- Sent messages show image thumbnails that open a full preview, and file cards with names and sizes. Attachment-only messages have no empty text bubble.
- Remove the permission-mode notice above the composer. The toolbar still shows the current permission mode.
- Keep long titles, paths, and URLs inside desktop and Web dialogs. Long Worker candidate titles leave room for icons, status labels, and controls.
- Move connection status next to the session title, simplify message bubbles and composer controls, and fold extra questions in Worker reports.

### Sessions and notifications

- Assign Claude Code sessions that AgentKib has taken over as Workers. The model menu shows “Choose model in terminal” only while the terminal is connected.
- Project Agents can change an idle Worker’s model, reasoning effort, and speed where supported. Changes apply to the next turn.
- Allow new authorized work to restart an iPhone Live Activity after the previous one is lost. A dismissed activity stays quiet when the same turn temporarily disappears from the directory and returns. Diagnostic exports include push delivery results and fixed failure codes.
- Confirm an accepted Codex stop request from the targeted turn's native interruption record.
- Keep already displayed history and a healthy live connection when another history read fails. Retain the specific read failure reason and retry a stale history page once.

### Desktop

- Improve Settings navigation and make session titles and running durations easier to read in the menu bar.
- The first-use page shows recent local conversations with a Resume button so you can pick up where you left off.

### Release tooling

- A manually triggered desktop release build can force a fresh build of the quota collectors from the selected revision with `force_rebuild_collectors`. Verified artifacts are still reused by default.

## 0.36.4

### Security

- Restore workspace scope checks for legacy restricted pairings. Affected devices could read conversation lists and histories outside their authorized workspaces. If you still use a legacy pairing, update to 0.36.4.

### Session reliability

- The backend retains specific failure reasons for stop, approval, answer, queue, attachment, and remote-read operations. Short explanations in the interface will follow in a later release.
- Confirmed managed Claude Code actions keep their receipts when a later status read fails, so they no longer appear as unexecuted.
- After a terminal Claude Code session is assigned as a Project Agent, terminal plugin 0.5.14 reports whether its tools are ready.
- You can add a note to questions with option previews in the desktop app. In 0.36.3, the note field was available only in paired Web.

## 0.36.3

### Conversations and delegation

- Open a conversation in AgentKib and scroll to the bottom to clear its unread dot. This includes Claude Code sessions connected through the terminal plugin. Previously unread conversations need to be opened and read to the bottom once.
- Claude Code terminal conversations show the final reply and clear the running indicator sooner in the conversation view. Renaming a session from the terminal updates the sidebar and conversation title.
- Use an eligible Codex desktop app conversation as a Project Agent after the app releases its write lock. Assign managed Claude Code conversations and connected Claude Code terminals that support sending as Workers.
- The Project Agent can set Worker responsibilities through its tools. Conversation records now retain details about sent attachments. Worker role controls and the improved display of sent attachments are planned for a later release.

### Interface and reliability

- The model button shows recognizable Claude Code model names. Supported question cards show option previews and accept answer notes when the connected host supports them.
- Simplify conversation tooltips and permission controls. Fix attachment focus and the extra scrollbar in paired Web.
- Fix incorrect Devin and Antigravity history availability notices after restart.

### Known limitations

- Read detection can still be incorrect for some older Devin conversation records. A fix is planned for the next release.
- The backend supports manually marking a conversation as read or unread. The menu actions are planned for the next release.

## 0.36.2

### Conversations and delegation

- Continue terminal Claude Code sessions in automatic approval mode when AgentKib can verify the mode. Large histories keep the same bounded takeover reads. ([#416](https://github.com/starroyhq/agentkib/pull/416), [#424](https://github.com/starroyhq/agentkib/pull/424))
- Managed Claude Code questions retain their option previews. DeepSeek Harness controls stay with the active connection. ([#429](https://github.com/starroyhq/agentkib/pull/429), [#420](https://github.com/starroyhq/agentkib/pull/420))
- After an upgrade, eligible long-running Codex Worker turns resume and then process their queued messages in order. Checkpoints from older versions that omitted the history can also resume. ([#434](https://github.com/starroyhq/agentkib/pull/434))
- Reject an individual managed Claude Code question with unsupported fields so its turn can continue. The paired API exposes `answerNotesVersion`. ([#431](https://github.com/starroyhq/agentkib/pull/431))
- Return six specific refusal reasons to clients when a Claude Code terminal takeover is declined. ([#433](https://github.com/starroyhq/agentkib/pull/433))
- Worker reports use cards and group related updates. Workers appear under their Project Agent in the sidebar, and an unchanged quota reset time produces a single alert. ([#408](https://github.com/starroyhq/agentkib/pull/408), [#411](https://github.com/starroyhq/agentkib/pull/411), [#426](https://github.com/starroyhq/agentkib/pull/426))
- Desktop and Web show paged questions in terminal-held sessions, make takeover easier to spot on approval cards, preview attachments in the composer, and improve the light theme, Markdown and conversation layout. ([#425](https://github.com/starroyhq/agentkib/pull/425), [#427](https://github.com/starroyhq/agentkib/pull/427), [#428](https://github.com/starroyhq/agentkib/pull/428), [#410](https://github.com/starroyhq/agentkib/pull/410), [#412](https://github.com/starroyhq/agentkib/pull/412))

### Privacy and reliability

- Update `body-parser` to 2.4.0 for a security fix. ([#430](https://github.com/starroyhq/agentkib/pull/430), [GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828))
- Existing local data remains usable after upgrading. New diagnostic exports and local storage use private file permissions where supported. ([#417](https://github.com/starroyhq/agentkib/pull/417), [#418](https://github.com/starroyhq/agentkib/pull/418))
- Protect the credentials used by managed Claude Code Project Agents. Revalidate accounts during pairing, end access on revocation, and scope remote Project Agent data and Live Activities to the granted workspaces. ([#413](https://github.com/starroyhq/agentkib/pull/413), [#415](https://github.com/starroyhq/agentkib/pull/415), [#419](https://github.com/starroyhq/agentkib/pull/419), [#421](https://github.com/starroyhq/agentkib/pull/421), [#422](https://github.com/starroyhq/agentkib/pull/422), [#423](https://github.com/starroyhq/agentkib/pull/423))
- Stabilize CI tests. ([#414](https://github.com/starroyhq/agentkib/pull/414))

See [earlier releases](https://github.com/starroyhq/agentkib/releases) for previous versions.
