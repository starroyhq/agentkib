import type { InteractionLocale as Locale } from "../../interaction-model";

export interface ComposerSendStateCopy {
  queueAuto: string;
  queueAutoCount: (count: number) => string;
  queueCompacting: string;
  queueHeldAuto: string;
  queuePausedDraft: string;
  queuePausedEmpty: string;
  queueAddPaused: string;
  queueAddUnverified: string;
  queueUnverifiedDraft: string;
  queueUnverifiedEmpty: string;
  queueSteer: string;
  queueEmptyQueue: string;
  queueEmptyHeld: string;
  queueEmptyCompacting: string;
  queueEmptySteer: string;
  queueEmptySteerPaused: string;
  queueCompactingAlternate: (shortcut: string) => string;
  queueCompactingAlternatePaused: (shortcut: string) => string;
  queueCompactingAlternateUnverified: (shortcut: string) => string;
  queueSteerUnavailableAlternate: (shortcut: string) => string;
  queueSteerUnavailableAlternatePaused: (shortcut: string) => string;
  queueSteerUnavailableAlternateUnverified: (shortcut: string) => string;
  queueQueueUnavailableAlternateSteer: (shortcut: string) => string;
  shortcutAlternate: (shortcut: string, action: string) => string;
  shortQueue: string;
  shortQueuePaused: string;
  shortQueueUnverified: string;
  shortSteer: string;
  progressSending: string;
  progressQueueing: string;
  progressSteering: string;
  progressSettings: string;
  progressSettingsWait: string;
  progressUploading: string;
  progressUploadingQueue: string;
  progressUploadingSteer: string;
  progressUploadingPending: string;
  progressStopping: string;
  progressResumingQueue: string;
  progressVerifying: string;
  progressVerifyingBusy: string;
  progressWaitingStream: string;
  blockedUnlisted: string;
  blockedWorkspace: string;
  blockedAuthority: string;
  blockedInconsistent: string;
  blockedDisconnected: string;
  blockedExternalOwner: string;
  blockedWaitingInteraction: string;
  blockedCompacting: string;
  blockedCompactingPanel: string;
  blockedRunningNoQueue: string;
  blockedQueueDraftUnsupported: string;
  blockedQueueUnavailable: string;
  blockedAccessUnapproved: string;
  blockedAccessProtocol: string;
  blockedAccessDisabled: string;
  blockedAccessNoSend: string;
  blockedProviderDisabled: string;
  blockedTerminalWatch: string;
  blockedReadOnly: string;
  blockedAttachmentFailed: string;
  blockedResourceInvalid: string;
  blockedDraftTooLong: string;
  blockedDraftOccupied: string;
  blockedOtherBusy: string;
  handoffTitle: string;
}

export const composerSendStateCopy: Record<Locale, ComposerSendStateCopy> = {
  "zh-CN": {
    queueAuto: "本轮运行中 · 发送后加入队列，结束后自动执行",
    queueAutoCount: (count) => `本轮运行中 · 发送后加入队列（已有 ${count} 条待发）`,
    queueCompacting: "正在整理上下文 · 发送后加入队列，完成后自动执行",
    queueHeldAuto: "已有待发队列 · 发送后排在后面依次执行",
    queuePausedDraft: "会话队列已暂停 · 加入队列后需恢复队列才会发送",
    queuePausedEmpty: "会话队列已暂停 · 恢复后继续处理待发消息",
    queueAddPaused: "加入队列（队列已暂停）",
    queueAddUnverified: "加入队列（状态待确认）",
    queueUnverifiedDraft: "队列状态待确认 · 发送后加入队列，执行状态待重读确认",
    queueUnverifiedEmpty: "队列状态待确认 · 输入内容可加入队列，执行状态待重读确认",
    queueSteer: "本轮运行中 · 发送后追加到当前轮次",
    queueEmptyQueue: "本轮运行中 · 输入内容可加入队列",
    queueEmptyHeld: "已有待发队列 · 输入内容可排在后面依次执行",
    queueEmptyCompacting: "正在整理上下文 · 输入内容可加入队列",
    queueEmptySteer: "本轮运行中 · 输入内容可追加到当前轮次",
    queueEmptySteerPaused: "本轮运行中 · 输入内容可追加到当前轮次（队列已暂停）",
    queueCompactingAlternate: (shortcut) =>
      `正在整理上下文 · 暂不可追加，按 ${shortcut} 可加入队列`,
    queueCompactingAlternatePaused: (shortcut) =>
      `正在整理上下文 · 暂不可追加，按 ${shortcut} 加入已暂停队列（需恢复才发送）`,
    queueCompactingAlternateUnverified: (shortcut) =>
      `正在整理上下文 · 暂不可追加，按 ${shortcut} 可加入队列（状态待确认）`,
    queueSteerUnavailableAlternate: (shortcut) =>
      `本轮运行中 · 暂不可追加，按 ${shortcut} 可加入队列`,
    queueSteerUnavailableAlternatePaused: (shortcut) =>
      `本轮运行中 · 暂不可追加，按 ${shortcut} 加入已暂停队列（需恢复才发送）`,
    queueSteerUnavailableAlternateUnverified: (shortcut) =>
      `本轮运行中 · 暂不可追加，按 ${shortcut} 可加入队列（状态待确认）`,
    queueQueueUnavailableAlternateSteer: (shortcut) =>
      `本轮运行中 · 暂不可排队，按 ${shortcut} 可追加到当前轮次`,
    shortcutAlternate: (shortcut, action) => `${shortcut} ${action}`,
    shortQueue: "加入队列",
    shortQueuePaused: "加入暂停队列",
    shortQueueUnverified: "加入队列（待确认）",
    shortSteer: "追加到本轮",
    progressSending: "正在发送…",
    progressQueueing: "正在加入队列…",
    progressSteering: "正在追加到当前轮次…",
    progressSettings: "正在应用会话设置…",
    progressSettingsWait: "正在保存设置，完成后即可发送",
    progressUploading: "附件上传中，完成后即可发送",
    progressUploadingQueue: "附件上传中，完成后可加入队列",
    progressUploadingSteer: "附件上传中，完成后可追加到当前轮次",
    progressUploadingPending: "附件上传中…",
    progressStopping: "正在停止当前轮次…",
    progressResumingQueue: "正在恢复待发队列…",
    progressVerifying: "正在核验会话状态…",
    progressVerifyingBusy: "会话状态正忙，正在重新核验…",
    progressWaitingStream: "已核验，正在等待实时连接同步…",
    blockedUnlisted: "当前会话已不在列表中，暂不可发送",
    blockedWorkspace: "会话工作区已变更，正在重新确认",
    blockedAuthority: "访问权限已变更，等待权限同步后才能发送",
    blockedInconsistent: "会话状态出现冲突，请刷新会话后再发送",
    blockedDisconnected: "连接已断开，草稿已保留，恢复后再发送",
    blockedExternalOwner: "会话正在其他客户端中使用，其他客户端退出后可发送",
    blockedWaitingInteraction: "请先处理待审批或提问后再发送",
    blockedCompacting: "正在整理上下文，完成后即可发送",
    blockedCompactingPanel: "整理上下文时无法打开此面板",
    blockedRunningNoQueue: "当前轮次运行中，结束后才能发送",
    blockedQueueDraftUnsupported: "当前草稿暂不支持加入队列，可调整内容或等本轮结束后发送",
    blockedQueueUnavailable: "当前暂不支持加入队列，请等候队列清空或本轮结束",
    blockedAccessUnapproved: "等待批准访问后才能发送",
    blockedAccessProtocol: "连接协议版本不兼容，更新后才能发送",
    blockedAccessDisabled: "执行控制未启用，开启后才能发送",
    blockedAccessNoSend: "当前访问缺少发送权限",
    blockedProviderDisabled: "当前会话仅可查看历史，暂不支持发送",
    blockedTerminalWatch: "终端连接当前为只读同步，暂不可从此输入区发送",
    blockedReadOnly: "当前会话仅可查看，暂不可发送",
    blockedAttachmentFailed: "有附件上传失败，请重试或移除后再发送",
    blockedResourceInvalid: "部分引用已失效，请移除后再发送",
    blockedDraftTooLong: "消息内容超出当前长度限制，请精简后再发送",
    blockedDraftOccupied: "这条草稿正在处理中，请稍候",
    blockedOtherBusy: "正在处理其他操作，请稍候",
    handoffTitle: "发送并连接会话",
  },
  "zh-Hant": {
    queueAuto: "本輪執行中 · 傳送後加入佇列，結束後自動執行",
    queueAutoCount: (count) => `本輪執行中 · 傳送後加入佇列（已有 ${count} 則待發）`,
    queueCompacting: "正在整理上下文 · 傳送後加入佇列，完成後自動執行",
    queueHeldAuto: "已有待發佇列 · 傳送後排在後面依序執行",
    queuePausedDraft: "會話佇列已暫停 · 加入佇列後需恢復佇列才會傳送",
    queuePausedEmpty: "會話佇列已暫停 · 恢復後繼續處理待發訊息",
    queueAddPaused: "加入佇列（佇列已暫停）",
    queueAddUnverified: "加入佇列（狀態待確認）",
    queueUnverifiedDraft: "佇列狀態待確認 · 傳送後加入佇列，執行狀態待重讀確認",
    queueUnverifiedEmpty: "佇列狀態待確認 · 輸入內容可加入佇列，執行狀態待重讀確認",
    queueSteer: "本輪執行中 · 傳送後追加到目前輪次",
    queueEmptyQueue: "本輪執行中 · 輸入內容可加入佇列",
    queueEmptyHeld: "已有待發佇列 · 輸入內容可排在後面依序執行",
    queueEmptyCompacting: "正在整理上下文 · 輸入內容可加入佇列",
    queueEmptySteer: "本輪執行中 · 輸入內容可追加到目前輪次",
    queueEmptySteerPaused: "本輪執行中 · 輸入內容可追加到目前輪次（佇列已暫停）",
    queueCompactingAlternate: (shortcut) =>
      `正在整理上下文 · 暫無法追加，按 ${shortcut} 可加入佇列`,
    queueCompactingAlternatePaused: (shortcut) =>
      `正在整理上下文 · 暫無法追加，按 ${shortcut} 加入已暫停佇列（需恢復才傳送）`,
    queueCompactingAlternateUnverified: (shortcut) =>
      `正在整理上下文 · 暫無法追加，按 ${shortcut} 可加入佇列（狀態待確認）`,
    queueSteerUnavailableAlternate: (shortcut) =>
      `本輪執行中 · 暫無法追加，按 ${shortcut} 可加入佇列`,
    queueSteerUnavailableAlternatePaused: (shortcut) =>
      `本輪執行中 · 暫無法追加，按 ${shortcut} 加入已暫停佇列（需恢復才傳送）`,
    queueSteerUnavailableAlternateUnverified: (shortcut) =>
      `本輪執行中 · 暫無法追加，按 ${shortcut} 可加入佇列（狀態待確認）`,
    queueQueueUnavailableAlternateSteer: (shortcut) =>
      `本輪執行中 · 暫無法排隊，按 ${shortcut} 可追加到目前輪次`,
    shortcutAlternate: (shortcut, action) => `${shortcut} ${action}`,
    shortQueue: "加入佇列",
    shortQueuePaused: "加入暫停佇列",
    shortQueueUnverified: "加入佇列（待確認）",
    shortSteer: "追加到本輪",
    progressSending: "正在傳送…",
    progressQueueing: "正在加入佇列…",
    progressSteering: "正在追加到目前輪次…",
    progressSettings: "正在套用對話設定…",
    progressSettingsWait: "正在儲存設定，完成後即可傳送",
    progressUploading: "附件上傳中，完成後即可傳送",
    progressUploadingQueue: "附件上傳中，完成後可加入佇列",
    progressUploadingSteer: "附件上傳中，完成後可追加到目前輪次",
    progressUploadingPending: "附件上傳中…",
    progressStopping: "正在停止目前輪次…",
    progressResumingQueue: "正在恢復待發佇列…",
    progressVerifying: "正在核驗對話狀態…",
    progressVerifyingBusy: "對話狀態忙碌中，正在重新核驗…",
    progressWaitingStream: "已核驗，正在等待即時連線同步…",
    blockedUnlisted: "目前對話已不在列表中，暫無法傳送",
    blockedWorkspace: "工作區已變更，正在重新確認",
    blockedAuthority: "存取權限已變更，等待權限同步後才能傳送",
    blockedInconsistent: "對話狀態出現衝突，請重新整理對話後再傳送",
    blockedDisconnected: "連線已中斷，草稿已保留，恢復後再傳送",
    blockedExternalOwner: "對話正在其他客戶端中使用，其他客戶端結束後可傳送",
    blockedWaitingInteraction: "請先處理待核准或提問後再傳送",
    blockedCompacting: "正在整理上下文，完成後即可傳送",
    blockedCompactingPanel: "整理上下文時無法開啟此面板",
    blockedRunningNoQueue: "目前輪次執行中，結束後才能傳送",
    blockedQueueDraftUnsupported: "目前草稿暫不支援加入佇列，可調整內容或等本輪結束後傳送",
    blockedQueueUnavailable: "目前暫不支援加入佇列，請等候佇列清空或本輪結束",
    blockedAccessUnapproved: "等待核准存取後才能傳送",
    blockedAccessProtocol: "連線協定版本不相容，更新後才能傳送",
    blockedAccessDisabled: "執行控制未啟用，開啟後才能傳送",
    blockedAccessNoSend: "目前存取缺少傳送權限",
    blockedProviderDisabled: "目前對話僅可檢視歷史，暫不支援傳送",
    blockedTerminalWatch: "終端連線目前為唯讀同步，暫無法從此輸入區傳送",
    blockedReadOnly: "目前對話僅可檢視，暫無法傳送",
    blockedAttachmentFailed: "有附件上傳失敗，請重試或移除後再傳送",
    blockedResourceInvalid: "部分引用已失效，請移除後再傳送",
    blockedDraftTooLong: "訊息內容超出目前長度限制，請精簡後再傳送",
    blockedDraftOccupied: "這則草稿正在處理中，請稍候",
    blockedOtherBusy: "正在處理其他操作，請稍候",
    handoffTitle: "傳送並連接對話",
  },
  "en-US": {
    queueAuto: "Turn running · Sends to queue and runs next",
    queueAutoCount: (count) => `Turn running · Sends to queue (${count} queued)`,
    queueCompacting: "Compacting context · Sends to queue and runs next",
    queueHeldAuto: "Queue active · Sends to the back of the queue",
    queuePausedDraft: "Session queue paused · Queued messages wait until resumed",
    queuePausedEmpty: "Session queue paused · Resume to continue queued messages",
    queueAddPaused: "Add to paused queue",
    queueAddUnverified: "Add to queue (status unconfirmed)",
    queueUnverifiedDraft: "Queue status unconfirmed · Sends to queue, execution pending refresh",
    queueUnverifiedEmpty: "Queue status unconfirmed · Type to queue, execution pending refresh",
    queueSteer: "Turn running · Sends directly into this turn",
    queueEmptyQueue: "Turn running · Type to queue a follow-up",
    queueEmptyHeld: "Queue active · Type to add to the back of the queue",
    queueEmptyCompacting: "Compacting context · Type to queue a follow-up",
    queueEmptySteer: "Turn running · Type to add to this turn",
    queueEmptySteerPaused: "Turn running · Type to add to this turn (queue paused)",
    queueCompactingAlternate: (shortcut) =>
      `Compacting context · Steer unavailable, press ${shortcut} to queue`,
    queueCompactingAlternatePaused: (shortcut) =>
      `Compacting context · Steer unavailable, press ${shortcut} to add to paused queue`,
    queueCompactingAlternateUnverified: (shortcut) =>
      `Compacting context · Steer unavailable, press ${shortcut} to queue (status unconfirmed)`,
    queueSteerUnavailableAlternate: (shortcut) =>
      `Turn running · Steer unavailable, press ${shortcut} to queue`,
    queueSteerUnavailableAlternatePaused: (shortcut) =>
      `Turn running · Steer unavailable, press ${shortcut} to add to paused queue`,
    queueSteerUnavailableAlternateUnverified: (shortcut) =>
      `Turn running · Steer unavailable, press ${shortcut} to queue (status unconfirmed)`,
    queueQueueUnavailableAlternateSteer: (shortcut) =>
      `Turn running · Queueing unavailable, press ${shortcut} to add to this turn`,
    shortcutAlternate: (shortcut, action) => `${shortcut} ${action}`,
    shortQueue: "Queue",
    shortQueuePaused: "Queue (paused)",
    shortQueueUnverified: "Queue (unconfirmed)",
    shortSteer: "Steer",
    progressSending: "Sending…",
    progressQueueing: "Adding to queue…",
    progressSteering: "Adding to current turn…",
    progressSettings: "Applying session settings…",
    progressSettingsWait: "Saving settings · Ready to send when done",
    progressUploading: "Uploading attachments · Ready to send when done",
    progressUploadingQueue: "Uploading attachments · Ready to queue when done",
    progressUploadingSteer: "Uploading attachments · Ready to add to this turn when done",
    progressUploadingPending: "Uploading attachments…",
    progressStopping: "Stopping current turn…",
    progressResumingQueue: "Resuming queue…",
    progressVerifying: "Verifying session state…",
    progressVerifyingBusy: "Session busy · Re-verifying state…",
    progressWaitingStream: "Verified · Waiting for live connection…",
    blockedUnlisted: "Session is no longer listed · Sending unavailable",
    blockedWorkspace: "Workspace changed · Waiting for session state to update",
    blockedAuthority: "Access changed · Waiting for permissions to update",
    blockedInconsistent: "Session state out of sync · Refresh the session to continue",
    blockedDisconnected: "Disconnected · Draft kept until reconnected",
    blockedExternalOwner: "Open in another client · You can send once the other client closes",
    blockedWaitingInteraction: "Handle the pending approval or question before sending",
    blockedCompacting: "Compacting context · Send once finished",
    blockedCompactingPanel: "This panel is unavailable during context compaction",
    blockedRunningNoQueue: "Turn running · Send once it finishes",
    blockedQueueDraftUnsupported: "This draft cannot be queued · Edit it or send after this turn",
    blockedQueueUnavailable:
      "Queueing unavailable · Wait for queued messages or this turn to finish",
    blockedAccessUnapproved: "Access approval needed before sending",
    blockedAccessProtocol: "Incompatible protocol · Update before sending",
    blockedAccessDisabled: "Execution control is disabled",
    blockedAccessNoSend: "This access does not allow sending",
    blockedProviderDisabled: "History only · Sending is unavailable",
    blockedTerminalWatch: "Terminal connection is view-only here",
    blockedReadOnly: "View only · Sending is unavailable",
    blockedAttachmentFailed: "Attachment upload failed · Retry or remove to send",
    blockedResourceInvalid: "Selected references are unavailable · Remove them to send",
    blockedDraftTooLong: "Message exceeds the length limit · Shorten it to send",
    blockedDraftOccupied: "This draft is already being processed",
    blockedOtherBusy: "Another action is in progress",
    handoffTitle: "Send and connect session",
  },
  "ja-JP": {
    queueAuto: "実行中 · 送信するとキューに入り、終了後に自動実行",
    queueAutoCount: (count) => `実行中 · キューに追加（待機中 ${count} 件）`,
    queueCompacting: "コンテキスト圧縮中 · キューに入り、完了後に自動実行",
    queueHeldAuto: "キュー待機中 · 送信すると末尾に追加して順次実行",
    queuePausedDraft:
      "セッションキュー一時停止 · キューに追加したメッセージは再開するまで送信されません",
    queuePausedEmpty: "セッションキュー一時停止 · 再開すると待機中のメッセージを続行します",
    queueAddPaused: "一時停止中のキューに追加",
    queueAddUnverified: "キューに追加（状態未確認）",
    queueUnverifiedDraft: "キュー状態未確認 · キューに追加（実行状態は再確認待ち）",
    queueUnverifiedEmpty: "キュー状態未確認 · 入力するとキューに追加（実行状態は再確認待ち）",
    queueSteer: "実行中 · 現在のターンに追加送信します",
    queueEmptyQueue: "実行中 · 入力するとキューに追加できます",
    queueEmptyHeld: "キュー待機中 · 入力すると末尾に追加して順次実行できます",
    queueEmptyCompacting: "コンテキスト圧縮中 · 入力するとキューに追加できます",
    queueEmptySteer: "実行中 · 入力すると現在のターンに追加できます",
    queueEmptySteerPaused: "実行中 · 入力すると現在のターンに追加できます（キューは一時停止中）",
    queueCompactingAlternate: (shortcut) =>
      `コンテキスト圧縮中 · 追加送信不可、${shortcut} でキューに追加`,
    queueCompactingAlternatePaused: (shortcut) =>
      `コンテキスト圧縮中 · 追加送信不可、${shortcut} で一時停止中のキューに追加（再開待ち）`,
    queueCompactingAlternateUnverified: (shortcut) =>
      `コンテキスト圧縮中 · 追加送信不可、${shortcut} でキューに追加（状態未確認）`,
    queueSteerUnavailableAlternate: (shortcut) =>
      `実行中 · 追加送信不可、${shortcut} でキューに追加`,
    queueSteerUnavailableAlternatePaused: (shortcut) =>
      `実行中 · 追加送信不可、${shortcut} で一時停止中のキューに追加（再開待ち）`,
    queueSteerUnavailableAlternateUnverified: (shortcut) =>
      `実行中 · 追加送信不可、${shortcut} でキューに追加（状態未確認）`,
    queueQueueUnavailableAlternateSteer: (shortcut) =>
      `実行中 · キュー追加不可、${shortcut} で現在のターンに追加`,
    shortcutAlternate: (shortcut, action) => `${shortcut} ${action}`,
    shortQueue: "キューに追加",
    shortQueuePaused: "一時停止中キューへ",
    shortQueueUnverified: "キュー追加（未確認）",
    shortSteer: "本ターンに追加",
    progressSending: "送信中…",
    progressQueueing: "キューに追加中…",
    progressSteering: "現在のターンに追加中…",
    progressSettings: "会話設定を適用中…",
    progressSettingsWait: "設定を保存中 · 完了後に送信できます",
    progressUploading: "添付ファイルをアップロード中 · 完了後に送信できます",
    progressUploadingQueue: "添付ファイルをアップロード中 · 完了後にキュー追加できます",
    progressUploadingSteer: "添付ファイルをアップロード中 · 完了後に現在のターンに追加できます",
    progressUploadingPending: "添付ファイルをアップロード中…",
    progressStopping: "現在のターンを停止中…",
    progressResumingQueue: "キューを再開中…",
    progressVerifying: "会話の状態を確認中…",
    progressVerifyingBusy: "会話の状態を再確認しています…",
    progressWaitingStream: "確認済み · リアルタイム接続の同期待ち…",
    blockedUnlisted: "この会話は一覧にないため送信できません",
    blockedWorkspace: "ワークスペースが変更されました · 状態の更新後に送信できます",
    blockedAuthority: "アクセス権限が変更されました · 権限の同期後に送信できます",
    blockedInconsistent: "会話の状態に不整合があります · 会話を更新してください",
    blockedDisconnected: "接続が切れました · 下書きは保持されます",
    blockedExternalOwner: "他のクライアントで使用中 · 終了すると送信できます",
    blockedWaitingInteraction: "保留中の承認または質問に対応してから送信してください",
    blockedCompacting: "コンテキスト圧縮中 · 完了後に送信できます",
    blockedCompactingPanel: "コンテキストの圧縮中はこのパネルを開けません",
    blockedRunningNoQueue: "ターン実行中 · 終了後に送信できます",
    blockedQueueDraftUnsupported:
      "この下書きはキューに追加できません · 修正するか終了後に送信してください",
    blockedQueueUnavailable:
      "キュー追加は利用できません · 待機中または現在のターンの完了をお待ちください",
    blockedAccessUnapproved: "アクセスの承認後に送信できます",
    blockedAccessProtocol: "接続プロトコル非対応 · 更新後に送信できます",
    blockedAccessDisabled: "実行制御が無効です",
    blockedAccessNoSend: "現在のアクセスには送信権限がありません",
    blockedProviderDisabled: "履歴の閲覧のみ · 送信は利用できません",
    blockedTerminalWatch: "このターミナルは閲覧専用です",
    blockedReadOnly: "閲覧のみ · 送信は利用できません",
    blockedAttachmentFailed: "添付ファイルのアップロードに失敗しました · 再試行か削除してください",
    blockedResourceInvalid: "一部の参照が無効です · 削除してから送信してください",
    blockedDraftTooLong: "メッセージが長すぎます · 短くしてから送信してください",
    blockedDraftOccupied: "この下書きは処理中です",
    blockedOtherBusy: "別の操作を処理中です",
    handoffTitle: "送信して会話に接続",
  },
};
