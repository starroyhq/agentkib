export type LeadReportTarget = { sessionId: string; requestId: string };

export type LeadReportBatch = {
  id: string;
  text: string;
  mergedIds?: readonly string[];
  independent?: true;
};

export type LeadReportTransferState = "delivered" | "clear" | "withdrawable" | "unknown";

export function leadReportBatchMatches(
  expected: LeadReportBatch,
  actual: LeadReportBatch,
): boolean {
  const expectedAliases = expected.mergedIds ?? [];
  const actualAliases = actual.mergedIds ?? [];
  return (
    expected.id === actual.id &&
    expected.text === actual.text &&
    !!expected.independent === !!actual.independent &&
    expectedAliases.length === actualAliases.length &&
    expectedAliases.every((id, index) => id === actualAliases[index])
  );
}

export interface LeadReportTransferAdapter {
  isAntigravity?(sessionId: string): boolean;
  queued(sessionId: string): Promise<readonly LeadReportBatch[]>;
  check(
    target: LeadReportTarget,
    reportId: string,
    deviceId: string,
    withdraw: boolean,
    expected: LeadReportBatch,
    mayWithdraw?: (database?: DatabaseSync) => boolean,
    onVerification?: (verify: (database: DatabaseSync) => boolean) => void,
  ): Promise<LeadReportTransferState>;
}
import type { DatabaseSync } from "node:sqlite";
