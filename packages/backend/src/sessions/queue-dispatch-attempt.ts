import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { bindWorkerReportMessageInTransaction } from "../worker-report-ledger";

type QueuedDispatchWork = {
  status: string;
  requestId: string;
  dispatchedAt?: number;
  workerReportIds?: readonly string[];
  input: unknown;
};

export function resetQueuedDispatchAttempt(
  database: DatabaseSync,
  sessionId: string,
  work: QueuedDispatchWork,
  rotateRequestId: boolean,
): void {
  work.status = "pending";
  delete work.dispatchedAt;
  if (!rotateRequestId) return;
  // Retain the original refusal and assign a new native attempt to the same queued item.
  work.requestId = randomUUID();
  if (work.workerReportIds?.length && typeof work.input === "string")
    bindWorkerReportMessageInTransaction(
      database,
      sessionId,
      { type: "native-message", id: work.requestId },
      work.workerReportIds,
      work.input,
    );
}
