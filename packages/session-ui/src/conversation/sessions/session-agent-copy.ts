import { sessionContinuationCopy } from "../../session-continuation";
import type { InteractionLocale as Locale } from "../../interaction-model";

export const sessionAgentCopy: Record<
  Locale,
  {
    permission: string;
    queue: string;
    pauseQueue: string;
    resumeQueue: string;
    resumeQueueAction: string;
    queueShort: string;
    queuePaused: string;
    sessionQueuePaused: string;
    workerDispatchPaused: string;
    projectAgentDelegationPaused: string;
    queueRecovery: string;
    queueItemUnconfirmed: string;
    pendingReports: (count: number) => string;
    reportsUnavailable: string;
  }
> = {
  "zh-CN": {
    permission: "工具权限",
    queue: sessionContinuationCopy("zh-CN").queued,
    pauseQueue: "暂停队列",
    resumeQueue: "恢复",
    resumeQueueAction: "恢复队列",
    queueShort: "队列",
    queuePaused: "排队已暂停",
    sessionQueuePaused: "会话队列已暂停",
    workerDispatchPaused: "Worker 派工已暂停",
    projectAgentDelegationPaused: "项目 Agent 委派已暂停",
    queueRecovery: "排队已暂停",
    queueItemUnconfirmed: "结果未确认",
    pendingReports: (count) => `待送达 Worker 汇报 ${count} 条`,
    reportsUnavailable: "待送达 Worker 汇报数暂不可核实",
  },
  "zh-Hant": {
    permission: "工具權限",
    queue: sessionContinuationCopy("zh-Hant").queued,
    pauseQueue: "暫停佇列",
    resumeQueue: "恢復",
    resumeQueueAction: "恢復佇列",
    queueShort: "佇列",
    queuePaused: "佇列已暫停",
    sessionQueuePaused: "會話佇列已暫停",
    workerDispatchPaused: "Worker 派工已暫停",
    projectAgentDelegationPaused: "專案 Agent 委派已暫停",
    queueRecovery: "佇列已暫停",
    queueItemUnconfirmed: "結果未確認",
    pendingReports: (count) => `待送達 Worker 回報 ${count} 則`,
    reportsUnavailable: "待送達 Worker 回報數暫時無法核實",
  },
  "en-US": {
    permission: "Tool permissions",
    queue: sessionContinuationCopy("en-US").queued,
    pauseQueue: "Pause queue",
    resumeQueue: "Resume",
    resumeQueueAction: "Resume queue",
    queueShort: "Queue",
    queuePaused: "Queue paused",
    sessionQueuePaused: "Session queue paused",
    workerDispatchPaused: "Worker dispatch paused",
    projectAgentDelegationPaused: "Project Agent delegation paused",
    queueRecovery: "Queue paused",
    queueItemUnconfirmed: "Outcome unconfirmed",
    pendingReports: (count) => `${count} Worker reports waiting for delivery`,
    reportsUnavailable: "Pending Worker report count unavailable",
  },
  "ja-JP": {
    permission: "ツール権限",
    queue: sessionContinuationCopy("ja-JP").queued,
    pauseQueue: "キューを一時停止",
    resumeQueue: "再開",
    resumeQueueAction: "キューを再開",
    queueShort: "キュー",
    queuePaused: "キュー一時停止",
    sessionQueuePaused: "セッションキュー一時停止",
    workerDispatchPaused: "Worker 派遣一時停止",
    projectAgentDelegationPaused: "プロジェクト Agent 委任一時停止",
    queueRecovery: "キュー一時停止",
    queueItemUnconfirmed: "結果未確認",
    pendingReports: (count) => `送達待ちの Worker 報告 ${count} 件`,
    reportsUnavailable: "送達待ちの Worker 報告件数を確認できません",
  },
};
