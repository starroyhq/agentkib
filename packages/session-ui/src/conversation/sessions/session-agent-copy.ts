import { sessionContinuationCopy } from "../../session-continuation";
import type { InteractionLocale as Locale } from "../../interaction-model";

export const sessionAgentCopy: Record<
  Locale,
  {
    permission: string;
    queue: string;
    pauseQueue: string;
    resumeQueue: string;
    queuePaused: string;
    queueRecovery: string;
    queueItemUnconfirmed: string;
  }
> = {
  "zh-CN": {
    permission: "工具权限",
    queue: sessionContinuationCopy("zh-CN").queued,
    pauseQueue: "暂停队列",
    resumeQueue: "恢复",
    queuePaused: "排队已暂停",
    queueRecovery: "排队已暂停",
    queueItemUnconfirmed: "结果未确认",
  },
  "zh-Hant": {
    permission: "工具權限",
    queue: sessionContinuationCopy("zh-Hant").queued,
    pauseQueue: "暫停佇列",
    resumeQueue: "恢復",
    queuePaused: "佇列已暫停",
    queueRecovery: "佇列已暫停",
    queueItemUnconfirmed: "結果未確認",
  },
  "en-US": {
    permission: "Tool permissions",
    queue: sessionContinuationCopy("en-US").queued,
    pauseQueue: "Pause queue",
    resumeQueue: "Resume",
    queuePaused: "Queue paused",
    queueRecovery: "Queue paused",
    queueItemUnconfirmed: "Outcome unconfirmed",
  },
  "ja-JP": {
    permission: "ツール権限",
    queue: sessionContinuationCopy("ja-JP").queued,
    pauseQueue: "キューを一時停止",
    resumeQueue: "再開",
    queuePaused: "キュー一時停止",
    queueRecovery: "キュー一時停止",
    queueItemUnconfirmed: "結果未確認",
  },
};
