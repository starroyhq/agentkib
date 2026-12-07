import type {
  REMOTE_SESSION_HISTORY_PROJECTION_CONTRACT,
  RemoteErrorCode,
  WorkerReportPart,
} from "./generated/remote-contract";

type Contract = typeof REMOTE_SESSION_HISTORY_PROJECTION_CONTRACT;
export type HistoryProjectionAccess = Partial<
  Record<Contract["outline"]["capability"] | Contract["summary"]["capability"], true>
>;
type SummaryFeatures = Contract["summary"]["features"];
export type HistoryProjectionFeatures = Partial<
  Record<
    Contract["outline"]["feature"] | SummaryFeatures[keyof SummaryFeatures],
    { available: boolean; reason?: RemoteErrorCode }
  >
>;

export interface HistoryOutlineRequest {
  sessionId: string;
  cursor?: string;
}

export type HistorySummarySection = keyof SummaryFeatures;
export type HistorySummaryRequest = { sessionId: string } & (
  | { section?: never; cursor?: never }
  | { section: HistorySummarySection; cursor?: string }
);

type HistoryProjectionSnapshot = {
  /** Snapshot identity for projection pagination. Independent of the history jump cursor. */
  historyVersion: string;
  /** The scan reached the end of its selected history. Coverage limits can still be reported. */
  complete: boolean;
  warnings: Array<Contract["warnings"][number]>;
};

type HistoryOutlineAnchor = {
  eventId: string;
  turnId: string | null;
  timestamp: string | null;
  assistantPreview?: string;
  /** Use as the existing cursor parameter of /events. */
  pageCursor: string;
};

export type HistoryOutlineItem = HistoryOutlineAnchor &
  (
    | { kind: "user"; userPreview: string }
    | {
        kind: "report";
        report: Pick<WorkerReportPart, "workerName" | "kind" | "requiresUser" | "outcome"> & {
          count: number;
        };
      }
  );

export type HistoryOutlinePage = HistoryProjectionSnapshot & {
  items: HistoryOutlineItem[];
  nextCursor: string | null;
};

export interface HistorySummarySession {
  sessionId: string;
  subagentId?: string;
}

export interface HistorySummaryAnchor extends HistorySummarySession {
  eventId: string;
  /** Use /subagent/events when subagentId is present, otherwise /events. */
  pageCursor: string;
}

export interface HistorySummaryFile {
  path: string;
  added: number;
  removed: number;
  /** True for a deletion. Removed lines can be zero when the original contents are unknown. */
  deleted?: true;
  sessions: HistorySummarySession[];
  anchor?: HistorySummaryAnchor;
}

export interface HistorySummaryChangeGroup {
  /** Opaque identity within the snapshot, shared by fragments of a group on different pages. */
  id: string;
  root: string;
  branch: string | null;
  rootStatus?: Contract["summary"]["rootStatuses"][number];
  files: number;
  added: number;
  removed: number;
  fileRows: HistorySummaryFile[];
}

export type HistorySummarySource = {
  title: string;
  anchor?: HistorySummaryAnchor;
} & (
  | { kind: "image"; anchor: HistorySummaryAnchor; imageIndex: number }
  | { kind: "link"; url: string }
  | { kind: "search" }
);

type HistorySummarySectionPage<Row> =
  | { available: true; total: number; rows: Row[]; nextCursor: string | null }
  | { available: false; reason?: RemoteErrorCode; total: 0; rows: []; nextCursor: null };

type HistorySummaryChanges = HistorySummarySectionPage<HistorySummaryChangeGroup>;
type HistorySummarySources = HistorySummarySectionPage<HistorySummarySource>;

export type HistorySummaryPage = HistoryProjectionSnapshot &
  (
    | { changes: HistorySummaryChanges; sources: HistorySummarySources }
    | { changes: HistorySummaryChanges; sources?: never }
    | { changes?: never; sources: HistorySummarySources }
  );
