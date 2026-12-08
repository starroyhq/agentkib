export type NotificationActivityCategory = "approval" | "question" | "verify" | "delegation";

export const NOTIFICATION_ACTIVITY_LIMITS = {
  contentStateBytes: 2_048,
  runningItems: 3,
  computerBytes: 64,
  priorityTitleBytes: 96,
  runningTitleBytes: 72,
  summaryBytes: 120,
} as const;

export interface NotificationActivityRunningItem {
  sessionId: string;
  agent: string;
  title?: string;
  /** Epoch milliseconds at the first observation of this work segment. */
  startedAt: number;
  activeWorkers?: number;
}

export interface NotificationActivitySnapshot {
  /** Compare for equality within one authorized connection. */
  version: string;
  /** Epoch milliseconds when the host observed this data. */
  observedAt: number;
  waiting: number;
  running: number;
  computer?: string;
  runningItems?: readonly NotificationActivityRunningItem[];
  /** Top-level running rows omitted from runningItems. */
  runningMore?: number;
  /** Available in authenticated responses and encrypted alerts. */
  priority?: {
    sessionId: string;
    agent: string;
    category: NotificationActivityCategory;
    /** Number of sessions waiting in this category. */
    count: number;
    title?: string;
    summary?: string;
    /** Last known session update, or creation time if no update is known. */
    time?: string;
  };
}

/** The decrypted v2 activity body. Times on this wire are UNIX seconds. */
export interface NotificationActivityEnvelopeV2 {
  v: 2;
  c?: string;
  p?: {
    id: string;
    a: string;
    k: NotificationActivityCategory;
    t?: string;
    s?: number;
    m?: string;
  };
  r?: readonly {
    id: string;
    a: string;
    t?: string;
    s: number;
    w?: number;
  }[];
  rm?: number;
}
