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

/** Return a proven unwritten attempt to the same queue position. */
export function requeueUnwrittenAttempt(
  work: Pick<QueuedDispatchWork, "status" | "requestId" | "dispatchedAt">,
  rotateRequestId: boolean | string,
): void {
  work.status = "pending";
  delete work.dispatchedAt;
  if (rotateRequestId)
    work.requestId = typeof rotateRequestId === "string" ? rotateRequestId : randomUUID();
}

export function resetQueuedDispatchAttempt(
  database: DatabaseSync,
  sessionId: string,
  work: QueuedDispatchWork,
  rotateRequestId: boolean,
): void {
  requeueUnwrittenAttempt(work, rotateRequestId);
  if (!rotateRequestId) return;
  if (work.workerReportIds?.length && typeof work.input === "string")
    bindWorkerReportMessageInTransaction(
      database,
      sessionId,
      { type: "native-message", id: work.requestId },
      work.workerReportIds,
      work.input,
    );
}
