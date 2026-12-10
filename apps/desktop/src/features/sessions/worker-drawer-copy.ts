import type { SupportedLocale } from "@/core/types";

export interface WorkerDrawerCopy {
  titlePrefix: string;
  title: (count: number) => string;
  dropPlaceholder: string;
  addAsWorker: string;
  makeLeadAndAdd: string;
  dropToRemove: string;
  overTenNotice: string;
  leadTag: string;
  assignLabel: string;
  settingsLabel: string;
  resizeLabel: string;
  workerMenuLabel: (name: string) => string;
  setRoleMenu: string;
  backToLeadLabel: (title: string) => string;
  removeRunningNote: string;
  removePendingNote: string;
  firstAssignTitle: string;
  leadWorkersCountLabel: (count: number) => string;
  summaryRunning: (count: number) => string;
  summaryWaiting: (count: number) => string;
  summaryRunningCompact: (count: number) => string;
  summaryBoth: (waiting: number, running: number) => string;
  workerUnavailable: string;
  lastReported: (time: string) => string;
}

export const workerDrawerCopy: Record<SupportedLocale, WorkerDrawerCopy> = {
  "zh-CN": {
    titlePrefix: "Worker",
    title: (count) => `Worker (${count})`,
    dropPlaceholder: "拖入会话",
    addAsWorker: "加入 Worker",
    makeLeadAndAdd: "设为项目 Agent 并添加",
    dropToRemove: "松手移出 Worker",
    overTenNotice: "超过 10 个 Worker 可能影响电脑性能",
    leadTag: "主控",
    assignLabel: "指派 Worker",
    settingsLabel: "项目 Agent 设置",
    resizeLabel: "调整 Worker 抽屉高度",
    workerMenuLabel: (name) => `${name} 的更多操作`,
    setRoleMenu: "设置职责…",
    backToLeadLabel: (title) => `返回主控 ${title}`,
    removeRunningNote: "当前正在运行的一轮会继续跑完但不再汇报，宿主队列里未派发的任务将被撤回。",
    removePendingNote: "宿主队列里如有未派发的任务将被撤回。",
    firstAssignTitle: "设为项目 Agent",
    leadWorkersCountLabel: (count) => `${count} 个 Worker`,
    summaryRunning: (count) => `${count} 运行中`,
    summaryWaiting: (count) => `${count} 待处理`,
    summaryRunningCompact: (count) => `${count} 运行`,
    summaryBoth: (waiting, running) => `${waiting} 待处理 · ${running} 运行`,
    workerUnavailable: "状态未知",
    lastReported: (time) => `${time} 汇报`,
  },
  "zh-Hant": {
    titlePrefix: "Worker",
    title: (count) => `Worker (${count})`,
    dropPlaceholder: "拖入對話",
    addAsWorker: "加入 Worker",
    makeLeadAndAdd: "設為專案 Agent 並新增",
    dropToRemove: "放開移出 Worker",
    overTenNotice: "超過 10 個 Worker 可能影響電腦效能",
    leadTag: "主控",
    assignLabel: "指派 Worker",
    settingsLabel: "專案 Agent 設定",
    resizeLabel: "調整 Worker 抽屜高度",
    workerMenuLabel: (name) => `${name} 的更多操作`,
    setRoleMenu: "設定職責…",
    backToLeadLabel: (title) => `返回主控 ${title}`,
    removeRunningNote: "目前執行中的這一輪會繼續跑完但不再回報，宿主佇列中未派發的任務會被撤回。",
    removePendingNote: "宿主佇列中如有未派發的任務會被撤回。",
    firstAssignTitle: "設為專案 Agent",
    leadWorkersCountLabel: (count) => `${count} 個 Worker`,
    summaryRunning: (count) => `${count} 執行中`,
    summaryWaiting: (count) => `${count} 待處理`,
    summaryRunningCompact: (count) => `${count} 執行`,
    summaryBoth: (waiting, running) => `${waiting} 待處理 · ${running} 執行`,
    workerUnavailable: "狀態未知",
    lastReported: (time) => `${time} 回報`,
  },
  "ja-JP": {
    titlePrefix: "ワーカー",
    title: (count) => `ワーカー (${count})`,
    dropPlaceholder: "会話をドロップ",
    addAsWorker: "ワーカーに追加",
    makeLeadAndAdd: "プロジェクト Agent にして追加",
    dropToRemove: "ドロップして外す",
    overTenNotice: "ワーカーが 10 件を超えるとコンピューターの性能に影響する場合があります",
    leadTag: "リード",
    assignLabel: "ワーカーを割り当て",
    settingsLabel: "プロジェクト Agent 設定",
    resizeLabel: "ワーカー抽屜の高さを調整",
    workerMenuLabel: (name) => `${name} のメニュー`,
    setRoleMenu: "役割を設定…",
    backToLeadLabel: (title) => `リード ${title} に戻る`,
    removeRunningNote:
      "実行中のターンは完了まで継続しますが報告されなくなり、ホストキュー内の未配信タスクは取り消されます。",
    removePendingNote: "ホストキュー内に未配信のタスクがある場合は取り消されます。",
    firstAssignTitle: "プロジェクト Agent にする",
    leadWorkersCountLabel: (count) => `ワーカー ${count} 件`,
    summaryRunning: (count) => `${count} 実行中`,
    summaryWaiting: (count) => `${count} 対応待ち`,
    summaryRunningCompact: (count) => `${count} 実行`,
    summaryBoth: (waiting, running) => `${waiting} 対応待ち · ${running} 実行`,
    workerUnavailable: "状態不明",
    lastReported: (time) => `${time} に報告`,
  },
  "en-US": {
    titlePrefix: "Workers",
    title: (count) => `Workers (${count})`,
    dropPlaceholder: "Drop session",
    addAsWorker: "Add as Worker",
    makeLeadAndAdd: "Make Project Agent & add",
    dropToRemove: "Drop to remove Worker",
    overTenNotice: "More than 10 Workers may affect computer performance",
    leadTag: "Lead",
    assignLabel: "Assign Workers",
    settingsLabel: "Project Agent settings",
    resizeLabel: "Resize Worker drawer height",
    workerMenuLabel: (name) => `More actions for ${name}`,
    setRoleMenu: "Set role…",
    backToLeadLabel: (title) => `Back to Lead ${title}`,
    removeRunningNote:
      "The running turn finishes without reporting, and pending tasks in the host queue are recalled.",
    removePendingNote: "Any pending tasks in the host queue will be recalled.",
    firstAssignTitle: "Make Project Agent",
    leadWorkersCountLabel: (count) => `${count} ${count === 1 ? "Worker" : "Workers"}`,
    summaryRunning: (count) => `${count} running`,
    summaryWaiting: (count) => `${count} waiting`,
    summaryRunningCompact: (count) => `${count} running`,
    summaryBoth: (waiting, running) => `${waiting} waiting · ${running} running`,
    workerUnavailable: "Status unknown",
    lastReported: (time) => `Reported ${time}`,
  },
};
