import type { ProjectAgentAutoTurnWarning } from "@agentkib/runtime-protocol";
import type { ReportDelivery, ReportPart } from "../report-delivery";

type QuitReport = {
  laneId: string;
  turnId: string;
  text: string;
  /** The provider may have accepted the report. Do not retry automatically. */
  attempted?: true;
};

/** The report portion of the existing on-disk Lead row. */
export type LeadReportFields = {
  autoTurns: number;
  recentAutoTurns?: number[];
  autoTurnWarning?: ProjectAgentAutoTurnWarning;
  /** Reports held while delegation is paused, sent together when it resumes. */
  pendingReports: string[];
  pendingReportParts?: Array<ReportPart[] | null>;
  /** Legacy same-version flag used to recognize a confirmed unattempted delivery. */
  reportRetryable?: boolean;
  /** A recovery batch may have reached the provider if the host stopped before its reply. */
  deliveringReports?: string[];
  reportDeliveries?: ReportDelivery[];
  /** Existing reports parked by a Provider switch, released by explicit delegation resume. */
  providerParkedReports?: ReportDelivery[];
  /** Report bodies held out of delivery because replay or selective delivery is unsafe. */
  legacyUnconfirmedReports?: string[];
  /** Quit status survives a restart and has its own delivery rules. */
  pendingQuitReports?: QuitReport[];
};

const defaults = {
  reportDeliveries: [],
  providerParkedReports: [],
  pendingReports: [],
  pendingReportParts: [],
  pendingQuitReports: [],
  deliveringReports: [],
  legacyUnconfirmedReports: [],
  reportRetryable: false,
  autoTurns: 0,
  recentAutoTurns: [],
  autoTurnWarning: undefined,
} satisfies { [K in keyof Required<LeadReportFields>]: LeadReportFields[K] | undefined };

export type ReportDraftState = Readonly<{
  [K in keyof Required<LeadReportFields>]: NonNullable<LeadReportFields[K]> | (typeof defaults)[K];
}>;

const reportFields = Object.keys(defaults) as (keyof LeadReportFields)[];

/** Read the same complete report field set from draft and persisted Lead rows. */
export function reportDraftState(lead: Readonly<LeadReportFields> | null): ReportDraftState {
  return Object.fromEntries(
    reportFields.map((key) => [key, lead?.[key] ?? defaults[key]]),
  ) as ReportDraftState;
}
