import type { SessionQueueItemActions } from "@agentkib/runtime-protocol";

/** @deprecated Use SessionQueueItem. */
export interface CodexQueueItem {
  id: string;
  /** Only present when the provider knows availability for this item. */
  actions?: SessionQueueItemActions;
  status?: "pending" | "claimed" | "dispatched" | "unknown";
  /** Preserved in the local archive and excluded from dispatch. */
  archived?: true;
  /** A provider reason describing the current state of this queue entry. */
  reason?: string;
  hasAttachments?: boolean;
  clientUserMessageId?: string;
  text?: string;
  attachmentIds?: string[];
}
export type SessionQueueItem = CodexQueueItem;
/** @deprecated Use SessionQueue. */
export interface CodexQueue {
  sessionId?: string;
  data: SessionQueueItem[];
  paused?: boolean;
  requiresResume?: boolean;
  /** Host reason for the pause, when supported on this read route. */
  reason?: string;
  /** Retired items with unconfirmed delivery, excluded from the dispatch order. */
  unconfirmedItemIds?: string[];
}
export type SessionQueue = CodexQueue;
