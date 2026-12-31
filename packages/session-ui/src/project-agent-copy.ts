import type { WorkerModelSettings } from "@agentkib/web-client";
import { composerEffortText, composerModelCopy } from "./composer-model-copy";

/**
 * The Project Agent panel's words (docs/agents/project-agent.md), shared by the desktop and Web
 * panels. Terms follow docs/development/ui-terminology.md.
 */
export type ProjectAgentCopy = {
  title: string;
  hint: string;
  designate: string;
  designatePermission: string;
  /** What the Project Agent may decide for its workers; none unless ticked. */
  decides: string;
  approveFiles: string;
  approveCommands: string;
  answers: string;
  decidesNote: string;
  decided: (items: string[]) => string;
  maxAutoTurns: string;
  stallMinutes: string;
  confirm: string;
  cancel: string;
  summary: (workers: number, pending: number) => string;
  summaryRunning: (workers: number, running: number) => string;
  summaryWithRunning: (workers: number, running: number) => string;
  pausedSummary: (workers: number) => string;
  pendingReportsLine: (pending: number) => string;
  membersCount: (count: number) => string;
  viewInSidebar: string;
  guardrailsTitle: string;
  teamRecordsTitle: string;
  roleChangesCount: (count: number) => string;
  workersSectionTitle: string;
  none: string;
  open: string;
  openSession: string;
  workerDetails: string;
  workerMoreActions: (name: string) => string;
  leadMoreActions: string;
  detailModel: string;
  detailLocation: string;
  detailLastReport: string;
  detailTask: string;
  detailRole: string;
  pause: string;
  resume: string;
  resumeStateChanged: string;
  resumeUpgradeHost: string;
  reauthorizeDelegation: string;
  pausedBadge: string;
  reviewsTitle: string;
  reviewStatus: Record<"reviewing" | "fixing" | "waiting-limit", string>;
  reviewParticipantBadge: string;
  noticeTitle: string;
  noticeHoursMinutes: (hours: number, minutes: number) => string;
  noticeHours: (hours: number) => string;
  noticeMinutes: (minutes: number) => string;
  noticeEndingSoon: string;
  release: string;
  releaseConfirm: string;
  /** Changing what an existing Project Agent may do: the setup form again. */
  edit: string;
  save: string;
  /** One worker's row: stop its turn, or let it go. */
  stopWorker: string;
  removeWorker: string;
  removeConfirm: (name: string) => string;
  reported: (time: string) => string;
  toolsNotReady: string;
  executionTerminal: string;
  executionExternal: string;
  roleEdit: string;
  setRole: string;
  roleEditTitle: (workerName: string) => string;
  rolePresetsLabel: string;
  roleLabelField: string;
  roleLabelPlaceholder: string;
  roleDescriptionField: string;
  roleDescriptionPlaceholder: string;
  roleClear: string;
  roleChangesTitle: string;
  roleChangesHeading: (count: number) => string;
  roleActorUser: string;
  roleActorProjectAgent: string;
  roleChangedSet: (actor: string, worker: string, label: string) => string;
  roleChangedCleared: (actor: string, worker: string) => string;
  refresh: string;
  retry: string;
  connectTerminal: string;
  openIntegrations: string;
  openWorkspaces: string;
  openLeadPanel: string;
  devinLogin: string;
  status: Record<string, string>;
  paused: Record<string, string>;
  errors: Record<string, string>;
  failed: string;
};

const copy: Record<"zh-CN" | "zh-Hant" | "ja-JP" | "en-US", ProjectAgentCopy> = {
  "zh-CN": {
    title: "项目 Agent",
    hint: "这个会话可以给你指派的 Worker 派任务，并接收它们的汇报。",
    designate: "设为项目 Agent…",
    designatePermission: "设为项目 Agent 需要此设备具备完全访问、发送、会话管理和高级控制权限。",
    decides: "项目 Agent 可以替你决定",
    approveFiles: "Worker 修改文件的审批",
    approveCommands: "Worker 在沙箱外运行命令的审批",
    answers: "Worker 的提问",
    decidesNote: "只限普通审批：接受一次或拒绝。要联网、要更多权限或要改规则的审批仍由你处理。",
    decided: (items) => `替你决定：${items.join("、")}`,
    maxAutoTurns: "连续自动轮次上限",
    stallMinutes: "模型静默阈值（分钟）",
    confirm: "设为项目 Agent",
    cancel: "取消",
    summary: (workers, pending) =>
      `${workers} 个 Worker${pending ? ` · ${pending} 条汇报待送达` : ""}`,
    summaryRunning: (workers, running) =>
      running > 0 ? `${workers} 个 Worker · ${running} 运行中` : `${workers} 个 Worker`,
    summaryWithRunning: (workers, running) =>
      `${workers} 个 Worker${running > 0 ? ` · ${running} 运行中` : ""}`,
    pausedSummary: (workers) => `${workers} 个 Worker · 委派已暂停`,
    pendingReportsLine: (pending) => `${pending} 条汇报待送达`,
    membersCount: (count) => `成员名单（${count}）`,
    viewInSidebar: "左侧抽屉查看",
    guardrailsTitle: "运行护栏",
    teamRecordsTitle: "团队记录",
    roleChangesCount: (count) => `职责变更记录（${count}）`,
    workersSectionTitle: "Worker 名单",
    none: "在桌面会话目录中指派 Worker。",
    open: "打开",
    openSession: "打开会话",
    workerDetails: "查看详情",
    workerMoreActions: (name) => `${name} 更多操作`,
    leadMoreActions: "项目 Agent 更多操作",
    detailModel: "模型与档位",
    detailLocation: "运行位置",
    detailLastReport: "最近汇报",
    detailTask: "当前任务",
    detailRole: "职责说明",
    pause: "暂停委派",
    resume: "恢复委派",
    resumeStateChanged: "委派状态已变化。请查看当前委派状态。",
    resumeUpgradeHost: "请更新宿主的 AgentKib，再恢复委派。",
    reauthorizeDelegation: "重新授权委派",
    pausedBadge: "已暂停",
    reviewsTitle: "审查闭环",
    reviewStatus: { reviewing: "审查中", fixing: "修改中", "waiting-limit": "等额度" },
    reviewParticipantBadge: "审查闭环",
    noticeTitle: "当前公告",
    noticeHoursMinutes: (hours, minutes) => `剩余 ${hours} 小时 ${minutes} 分`,
    noticeHours: (hours) => `剩余 ${hours} 小时`,
    noticeMinutes: (minutes) => `剩余 ${minutes} 分`,
    noticeEndingSoon: "即将到期",
    release: "不再作为项目 Agent",
    releaseConfirm: "确定不再作为项目 Agent？Worker 会话会保留为普通会话。",
    edit: "修改设定…",
    save: "保存",
    stopWorker: "停止",
    removeWorker: "移出",
    removeConfirm: (name) =>
      `移出 ${name}？它的会话保留为普通会话，不再向项目 Agent 汇报，也不再占名额。`,
    reported: (time) => `${time} 汇报`,
    toolsNotReady: "工具未就绪",
    executionTerminal: "终端",
    executionExternal: "外部",
    roleEdit: "职责",
    setRole: "设置职责…",
    roleEditTitle: (workerName) => `${workerName} · 职责`,
    rolePresetsLabel: "预设",
    roleLabelField: "标签",
    roleLabelPlaceholder: "例如：前端工程师",
    roleDescriptionField: "说明",
    roleDescriptionPlaceholder: "描述该 Worker 的职责边界",
    roleClear: "清除职责",
    roleChangesTitle: "职责变更记录",
    roleChangesHeading: (count) => `职责变更记录（${count}）`,
    roleActorUser: "你",
    roleActorProjectAgent: "项目 Agent",
    roleChangedSet: (actor, worker, label) =>
      `${actor}${/[A-Za-z0-9]$/.test(actor) ? " " : ""}将 ${worker} 的职责设为「${label}」`,
    roleChangedCleared: (actor, worker) =>
      `${actor}${/[A-Za-z0-9]$/.test(actor) ? " " : ""}清除了 ${worker} 的职责`,
    refresh: "刷新",
    retry: "重试",
    connectTerminal: "连接终端",
    openIntegrations: "集成设置",
    openWorkspaces: "工作区设置",
    openLeadPanel: "负责人面板",
    devinLogin: "在终端登录 Devin CLI",
    status: {
      idle: "空闲",
      running: "运行中",
      starting: "启动中",
      "awaiting-approval": "等你审批",
      "waiting-input": "等你回答",
      unavailable: "状态未知",
    },
    paused: {
      "user-paused": "已暂停委派。",
      "restart-confirmation-required": "AgentKib 重启后暂停了委派。请重新核对会话状态。",
      "authorization-changed": "设定委派的设备授权已变更。请核对设备授权设置。",
      "auto-turn-limit": "达到连续自动轮次上限，已暂停委派。在这个会话里发一条消息就会继续。",
      "usage-limit": "项目 Agent 达到使用上限。请查看额度状态。",
      "usage-limit-manual": "项目 Agent 达到使用上限，需要你处理。额度可用后，请在此会话发送消息。",
      "report-undelivered": "汇报没有送达，已暂停委派。",
    },
    errors: {
      "lead-requires-managed-claude": "不可控制",
      "session-is-a-worker": "已指派",
      "lead-exists": "已任负责人",
      "worker-unavailable": "指派已变化",
      "worker-not-running": "未在运行",
    },
    failed: "操作未完成",
  },
  "zh-Hant": {
    title: "專案 Agent",
    hint: "這個對話可以給你指派的 Worker 派任務，並接收它們的回報。",
    designate: "設為專案 Agent…",
    designatePermission: "設為專案 Agent 需要此裝置具備完全存取、傳送、對話管理和進階控制權限。",
    decides: "專案 Agent 可以替你決定",
    approveFiles: "Worker 修改檔案的核准",
    approveCommands: "Worker 在沙箱外執行指令的核准",
    answers: "Worker 的提問",
    decidesNote: "只限一般核准：允許一次或拒絕。要連網、要更多權限或要改規則的核准仍由你處理。",
    decided: (items) => `替你決定：${items.join("、")}`,
    maxAutoTurns: "連續自動輪次上限",
    stallMinutes: "模型靜默閾值（分鐘）",
    confirm: "設為專案 Agent",
    cancel: "取消",
    summary: (workers, pending) =>
      `${workers} 個 Worker${pending ? ` · ${pending} 則回報待送達` : ""}`,
    summaryRunning: (workers, running) =>
      running > 0 ? `${workers} 個 Worker · ${running} 執行中` : `${workers} 個 Worker`,
    summaryWithRunning: (workers, running) =>
      `${workers} 個 Worker${running > 0 ? ` · ${running} 執行中` : ""}`,
    pausedSummary: (workers) => `${workers} 個 Worker · 委派已暫停`,
    pendingReportsLine: (pending) => `${pending} 則回報待送達`,
    membersCount: (count) => `成員名單（${count}）`,
    viewInSidebar: "於左側抽屜檢視",
    guardrailsTitle: "執行護欄",
    teamRecordsTitle: "團隊記錄",
    roleChangesCount: (count) => `職責變更紀錄（${count}）`,
    workersSectionTitle: "Worker 名單",
    none: "在桌面對話目錄中指派 Worker。",
    open: "開啟",
    openSession: "開啟對話",
    workerDetails: "檢視詳情",
    workerMoreActions: (name) => `${name} 更多操作`,
    leadMoreActions: "專案 Agent 更多操作",
    detailModel: "模型與檔位",
    detailLocation: "執行位置",
    detailLastReport: "最近回報",
    detailTask: "目前工作",
    detailRole: "職責說明",
    pause: "暫停委派",
    resume: "恢復委派",
    resumeStateChanged: "委派狀態已變更。請查看目前的委派狀態。",
    resumeUpgradeHost: "請更新主機上的 AgentKib，再恢復委派。",
    reauthorizeDelegation: "重新授權委派",
    pausedBadge: "已暫停",
    reviewsTitle: "審查閉環",
    reviewStatus: { reviewing: "審查中", fixing: "修改中", "waiting-limit": "等額度" },
    reviewParticipantBadge: "審查閉環",
    noticeTitle: "目前公告",
    noticeHoursMinutes: (hours, minutes) => `剩餘 ${hours} 小時 ${minutes} 分`,
    noticeHours: (hours) => `剩餘 ${hours} 小時`,
    noticeMinutes: (minutes) => `剩餘 ${minutes} 分`,
    noticeEndingSoon: "即將到期",
    release: "不再作為專案 Agent",
    releaseConfirm: "確定不再作為專案 Agent？Worker 對話會保留為一般對話。",
    edit: "修改設定…",
    save: "儲存",
    stopWorker: "停止",
    removeWorker: "移出",
    removeConfirm: (name) =>
      `移出 ${name}？它的對話保留為一般對話，不再向專案 Agent 回報，也不再佔名額。`,
    reported: (time) => `${time} 回報`,
    toolsNotReady: "工具未就緒",
    executionTerminal: "終端",
    executionExternal: "外部",
    roleEdit: "職責",
    setRole: "設定職責…",
    roleEditTitle: (workerName) => `${workerName} · 職責`,
    rolePresetsLabel: "預設",
    roleLabelField: "標籤",
    roleLabelPlaceholder: "例如：前端工程師",
    roleDescriptionField: "說明",
    roleDescriptionPlaceholder: "描述該 Worker 的職責邊界",
    roleClear: "清除職責",
    roleChangesTitle: "職責變更記錄",
    roleChangesHeading: (count) => `職責變更紀錄（${count}）`,
    roleActorUser: "你",
    roleActorProjectAgent: "專案 Agent",
    roleChangedSet: (actor, worker, label) =>
      `${actor}${/[A-Za-z0-9]$/.test(actor) ? " " : ""}將 ${worker} 的職責設為「${label}」`,
    roleChangedCleared: (actor, worker) =>
      `${actor}${/[A-Za-z0-9]$/.test(actor) ? " " : ""}清除了 ${worker} 的職責`,
    refresh: "重新整理",
    retry: "重試",
    connectTerminal: "連接終端",
    openIntegrations: "整合設定",
    openWorkspaces: "工作區設定",
    openLeadPanel: "負責人面板",
    devinLogin: "在終端機登入 Devin CLI",
    status: {
      idle: "閒置",
      running: "執行中",
      starting: "啟動中",
      "awaiting-approval": "等你核准",
      "waiting-input": "等你回答",
      unavailable: "狀態未知",
    },
    paused: {
      "user-paused": "已暫停委派。",
      "restart-confirmation-required": "AgentKib 重新啟動後暫停了委派。請重新核對會話狀態。",
      "authorization-changed": "設定委派的裝置授權已變更。請核對裝置授權設定。",
      "auto-turn-limit": "達到連續自動輪次上限，已暫停委派。在這個對話裡傳一則訊息就會繼續。",
      "usage-limit": "專案 Agent 達到使用上限。請查看額度狀態。",
      "usage-limit-manual": "專案 Agent 達到使用上限，需要你處理。額度可用後，請在此對話傳送訊息。",
      "report-undelivered": "回報沒有送達，已暫停委派。",
    },
    errors: {
      "lead-requires-managed-claude": "不可控制",
      "session-is-a-worker": "已指派",
      "lead-exists": "已任負責人",
      "worker-unavailable": "指派已變更",
      "worker-not-running": "未在執行",
    },
    failed: "操作未完成",
  },
  "ja-JP": {
    title: "プロジェクト Agent",
    hint: "この会話は、あなたが割り当てたワーカーにタスクを任せ、結果の報告を受け取れます。",
    designate: "プロジェクト Agent にする…",
    designatePermission:
      "プロジェクト Agent に設定するには、この端末にフルアクセス、送信、会話管理、高度な操作の権限が必要です。",
    decides: "プロジェクト Agent に任せること",
    approveFiles: "ワーカーのファイル変更の承認",
    approveCommands: "ワーカーがサンドボックス外で実行するコマンドの承認",
    answers: "ワーカーからの質問",
    decidesNote:
      "通常の承認（1 回だけ許可、または拒否）に限ります。ネットワーク接続、追加の権限、ルールの変更を求める承認は引き続きあなたが行います。",
    decided: (items) => `任せていること：${items.join("、")}`,
    maxAutoTurns: "連続する自動ターンの上限",
    stallMinutes: "モデルの無応答しきい値（分）",
    confirm: "プロジェクト Agent にする",
    cancel: "キャンセル",
    summary: (workers, pending) =>
      `ワーカー ${workers} 件${pending ? ` · 未送信の報告 ${pending} 件` : ""}`,
    summaryRunning: (workers, running) =>
      running > 0 ? `ワーカー ${workers} 件 · 実行中 ${running} 件` : `ワーカー ${workers} 件`,
    summaryWithRunning: (workers, running) =>
      `ワーカー ${workers} 件${running > 0 ? ` · ${running} 件実行中` : ""}`,
    pausedSummary: (workers) => `ワーカー ${workers} 件 · 委任を一時停止中`,
    pendingReportsLine: (pending) => `未送信の報告 ${pending} 件`,
    membersCount: (count) => `メンバー（${count}）`,
    viewInSidebar: "左ドロワーで表示",
    guardrailsTitle: "実行ガードレール",
    teamRecordsTitle: "チーム記録",
    roleChangesCount: (count) => `役割の変更履歴（${count}）`,
    workersSectionTitle: "ワーカー一覧",
    none: "デスクトップの会話一覧でワーカーを割り当ててください。",
    open: "開く",
    openSession: "会話を開く",
    workerDetails: "詳細を表示",
    workerMoreActions: (name) => `${name} のその他の操作`,
    leadMoreActions: "プロジェクト Agent のその他の操作",
    detailModel: "モデルと設定",
    detailLocation: "実行場所",
    detailLastReport: "最終報告",
    detailTask: "現在のタスク",
    detailRole: "役割の説明",
    pause: "委任を一時停止",
    resume: "委任を再開",
    resumeStateChanged: "委任の状態が変わりました。確認してから操作してください。",
    resumeUpgradeHost: "委任を再開するには、ホストの AgentKib を更新してください。",
    reauthorizeDelegation: "委任を再承認",
    pausedBadge: "一時停止中",
    reviewsTitle: "レビューループ",
    reviewStatus: { reviewing: "レビュー中", fixing: "修正中", "waiting-limit": "上限待ち" },
    reviewParticipantBadge: "レビューループ",
    noticeTitle: "現在の連絡",
    noticeHoursMinutes: (hours, minutes) => `残り ${hours}時間${minutes}分`,
    noticeHours: (hours) => `残り ${hours}時間`,
    noticeMinutes: (minutes) => `残り ${minutes}分`,
    noticeEndingSoon: "まもなく終了",
    release: "プロジェクト Agent をやめる",
    releaseConfirm: "プロジェクト Agent をやめますか？ワーカーの会話は通常の会話として残ります。",
    edit: "設定を変更…",
    save: "保存",
    stopWorker: "停止",
    removeWorker: "外す",
    removeConfirm: (name) =>
      `${name} を外しますか？会話は通常の会話として残り、プロジェクト Agent に報告しなくなります。枠も空きます。`,
    reported: (time) => `${time}に報告`,
    toolsNotReady: "ツール未準備",
    executionTerminal: "ターミナル",
    executionExternal: "外部",
    roleEdit: "役割",
    setRole: "役割を設定…",
    roleEditTitle: (workerName) => `${workerName} · 役割`,
    rolePresetsLabel: "プリセット",
    roleLabelField: "役割名",
    roleLabelPlaceholder: "例：フロントエンドエンジニア",
    roleDescriptionField: "説明",
    roleDescriptionPlaceholder: "このワーカーの担当範囲を記述",
    roleClear: "役割をクリア",
    roleChangesTitle: "役割の変更履歴",
    roleChangesHeading: (count) => `役割の変更履歴（${count}）`,
    roleActorUser: "あなた",
    roleActorProjectAgent: "プロジェクト Agent",
    roleChangedSet: (actor, worker, label) => `${actor}が ${worker} の役割を「${label}」に設定`,
    roleChangedCleared: (actor, worker) => `${actor}が ${worker} の役割をクリア`,
    refresh: "更新",
    retry: "再試行",
    connectTerminal: "ターミナルに接続",
    openIntegrations: "連携設定",
    openWorkspaces: "ワークスペース設定",
    openLeadPanel: "責任者パネル",
    devinLogin: "ターミナルで Devin CLI にログイン",
    status: {
      idle: "待機中",
      running: "実行中",
      starting: "起動中",
      "awaiting-approval": "承認待ち",
      "waiting-input": "回答待ち",
      unavailable: "状態不明",
    },
    paused: {
      "user-paused": "委任を一時停止しています。",
      "restart-confirmation-required":
        "AgentKib の再起動後、委任を一時停止しました。会話の状態を再確認してください。",
      "authorization-changed":
        "委任を設定したデバイスの権限が変わりました。デバイスのアクセス設定を確認してください。",
      "auto-turn-limit":
        "連続する自動ターンの上限に達したため、委任を一時停止しました。この会話にメッセージを送ると再開します。",
      "usage-limit": "プロジェクト Agent が利用制限に達しました。利用枠の状態を確認してください。",
      "usage-limit-manual":
        "プロジェクト Agent が利用制限に達しました。利用枠を確認してから、この会話でメッセージを送ってください。",
      "report-undelivered": "報告を届けられなかったため、委任を一時停止しました。",
    },
    errors: {
      "lead-requires-managed-claude": "制御不可",
      "session-is-a-worker": "割り当て済み",
      "lead-exists": "責任者設定済み",
      "worker-unavailable": "割り当て変更済み",
      "worker-not-running": "未実行",
    },
    failed: "操作を完了できませんでした",
  },
  "en-US": {
    title: "Project Agent",
    hint: "This session can give tasks to the workers you assign and receive their reports.",
    designate: "Make Project Agent…",
    designatePermission:
      "Making a Project Agent requires full access and permission to send, manage sessions, and use advanced controls.",
    decides: "The Project Agent may decide",
    approveFiles: "Workers' file change approvals",
    approveCommands: "Workers' approvals to run commands outside the sandbox",
    answers: "Workers' questions",
    decidesNote:
      "Only plain approvals: allow once, or decline. Approvals that ask for network access, more permissions or a rule change still come to you.",
    decided: (items) => `Decides for you: ${items.join(", ")}`,
    maxAutoTurns: "Most automatic turns in a row",
    stallMinutes: "Model inactivity threshold (minutes)",
    confirm: "Make Project Agent",
    cancel: "Cancel",
    summary: (workers, pending) =>
      `${workers} ${workers === 1 ? "worker" : "workers"}${pending ? ` · ${pending} ${pending === 1 ? "report" : "reports"} waiting` : ""}`,
    summaryRunning: (workers, running) =>
      running > 0
        ? `${workers} ${workers === 1 ? "worker" : "workers"} · ${running} running`
        : `${workers} ${workers === 1 ? "worker" : "workers"}`,
    summaryWithRunning: (workers, running) =>
      `${workers} ${workers === 1 ? "worker" : "workers"}${running > 0 ? ` · ${running} running` : ""}`,
    pausedSummary: (workers) =>
      `${workers} ${workers === 1 ? "worker" : "workers"} · Delegation paused`,
    pendingReportsLine: (pending) => `${pending} ${pending === 1 ? "report" : "reports"} waiting`,
    membersCount: (count) => `Members (${count})`,
    viewInSidebar: "View in sidebar",
    guardrailsTitle: "Run guardrails",
    teamRecordsTitle: "Team records",
    roleChangesCount: (count) => `Role changes (${count})`,
    workersSectionTitle: "Workers",
    none: "Assign workers from the desktop session directory.",
    open: "Open",
    openSession: "Open session",
    workerDetails: "Details",
    workerMoreActions: (name) => `More actions for ${name}`,
    leadMoreActions: "Project Agent actions",
    detailModel: "Model",
    detailLocation: "Execution",
    detailLastReport: "Last report",
    detailTask: "Task",
    detailRole: "Role",
    pause: "Pause delegation",
    resume: "Resume delegation",
    resumeStateChanged: "Delegation state changed. Check it before trying again.",
    resumeUpgradeHost: "Update AgentKib on the host to resume delegation here.",
    reauthorizeDelegation: "Reauthorize delegation",
    pausedBadge: "Paused",
    reviewsTitle: "Review loops",
    reviewStatus: { reviewing: "Reviewing", fixing: "Fixing", "waiting-limit": "Waiting on limit" },
    reviewParticipantBadge: "In review",
    noticeTitle: "Current notice",
    noticeHoursMinutes: (hours, minutes) => `${hours}h ${minutes}m left`,
    noticeHours: (hours) => `${hours}h left`,
    noticeMinutes: (minutes) => `${minutes}m left`,
    noticeEndingSoon: "Ending soon",
    release: "Stop being a Project Agent",
    releaseConfirm: "Stop being a Project Agent? The workers stay as ordinary sessions.",
    edit: "Change settings…",
    save: "Save",
    stopWorker: "Stop",
    removeWorker: "Remove",
    removeConfirm: (name) =>
      `Remove ${name} from this Project Agent? Its session stays as an ordinary session, it no longer reports here, and its place is free.`,
    reported: (time) => `reported ${time}`,
    toolsNotReady: "Tools not ready",
    executionTerminal: "Terminal",
    executionExternal: "External",
    roleEdit: "Role",
    setRole: "Set role…",
    roleEditTitle: (workerName) => `${workerName} · Role`,
    rolePresetsLabel: "Presets",
    roleLabelField: "Label",
    roleLabelPlaceholder: "e.g. Frontend Engineer",
    roleDescriptionField: "Description",
    roleDescriptionPlaceholder: "Describe this Worker's responsibilities and boundaries",
    roleClear: "Clear role",
    roleChangesTitle: "Role activity",
    roleChangesHeading: (count) => `Role changes (${count})`,
    roleActorUser: "You",
    roleActorProjectAgent: "Project Agent",
    roleChangedSet: (actor, worker, label) => `${actor} set ${worker}'s role to “${label}”`,
    roleChangedCleared: (actor, worker) => `${actor} cleared ${worker}'s role`,
    refresh: "Refresh",
    retry: "Retry",
    connectTerminal: "Connect terminal",
    openIntegrations: "Integration settings",
    openWorkspaces: "Workspace settings",
    openLeadPanel: "Project Agent panel",
    devinLogin: "Log in to Devin CLI in a terminal",
    status: {
      idle: "Idle",
      running: "Running",
      starting: "Starting",
      "awaiting-approval": "Waiting for your approval",
      "waiting-input": "Waiting for your answer",
      unavailable: "Status unknown",
    },
    paused: {
      "user-paused": "Delegation is paused.",
      "restart-confirmation-required":
        "Delegation paused when AgentKib restarted. Check the session state again.",
      "authorization-changed":
        "Delegation paused: the device’s access changed. Check the device access settings.",
      "auto-turn-limit":
        "Delegation paused at the limit of automatic turns. Send this session a message to go on.",
      "usage-limit": "The Project Agent hit its usage limit. Check the usage status.",
      "usage-limit-manual":
        "The Project Agent hit its usage limit and needs your action. Check available usage before sending a message in this session.",
      "report-undelivered": "Delegation paused: a report could not be delivered.",
    },
    errors: {
      "lead-requires-managed-claude": "Not controllable",
      "session-is-a-worker": "Already assigned",
      "lead-exists": "Already Project Agent",
      "worker-unavailable": "Assignment changed",
      "worker-not-running": "Not running",
    },
    failed: "Action did not complete",
  },
};

export function projectAgentLocale(locale: string) {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale.startsWith("zh")) return "zh-CN";
  return locale.startsWith("ja") ? "ja-JP" : "en-US";
}

export function projectAgentCopy(locale: string): ProjectAgentCopy {
  return copy[projectAgentLocale(locale)];
}

/** Compact relative time for Worker rows (`刚刚`/`3m`/`1h`/`2d` etc.), without absolute dates. */
export function formatShortRelativeTime(locale: string, iso: string, nowMs = Date.now()): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "";
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  const resolved = projectAgentLocale(locale);
  if (elapsedSeconds < 60) {
    if (resolved === "zh-CN") return "刚刚";
    if (resolved === "zh-Hant") return "剛剛";
    if (resolved === "ja-JP") return "たった今";
    return "now";
  }
  const minutes = Math.floor(elapsedSeconds / 60);
  if (minutes < 60) {
    return resolved === "ja-JP" ? `${minutes}分` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return resolved === "ja-JP" ? `${hours}時間` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  return resolved === "ja-JP" ? `${days}日` : `${days}d`;
}

export function workerModelSummary(locale: string, settings: WorkerModelSettings) {
  const { model, reasoningEffort, speed } = settings;
  const language = projectAgentLocale(locale);
  const { speeds } = composerModelCopy[language];
  const effort = reasoningEffort && composerEffortText(language, reasoningEffort);
  let speedLabel: string | undefined;
  if (speed) {
    const id = speed.id;
    if (id === null || id === "default" || id === "standard") speedLabel = speeds.standard;
    else if (id === "priority" || id === "fast") speedLabel = speeds.fast;
    else if (id === "ultrafast") speedLabel = speeds.ultrafast;
    else speedLabel = speed.label || id;
  }
  return [model?.label || model?.id, effort, speedLabel].filter(Boolean).join(" · ");
}

export function projectAgentPauseDetail(
  copy: ProjectAgentCopy,
  reason?: string | null,
  requiresUser?: boolean,
) {
  const key =
    reason === "auto-turn-runaway"
      ? "auto-turn-limit"
      : reason === "usage-limit" && requiresUser
        ? "usage-limit-manual"
        : reason;
  return (key && copy.paused[key]) || copy.paused["user-paused"];
}
