import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { LeadRegistry } from "../orchestration-registry";
import { returnedLeadReportId } from "./lead-report-identities";
import type { QueuedReportRouting } from "../report-delivery";
import { hasWorkerReportRequest } from "../worker-report-ledger";

export function retainedLeadGeneration(database: DatabaseSync, sessionId: string) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_leads'").get())
    return;
  const row = database
    .prepare(
      `SELECT json_extract(record,'$.createdAt') AS generation
       FROM orchestration_leads
       WHERE session_id=?
         AND json_extract(record,'$.reason') IS NOT 'authorization-changed'`,
    )
    .get(sessionId);
  return typeof row?.generation === "string" ? row.generation : undefined;
}

const routingSchema = z.object({
  kind: z.literal("lead-briefing").optional(),
  quitLaneId: z.string().optional(),
  sourceLaneIds: z.array(z.string()).optional(),
  occurredAt: z.number().optional(),
  batchDeadline: z.number().optional(),
});

export type QueuedLeadReport = {
  sessionId: string;
  deviceId: string;
  generation: string;
  itemId: string;
  text: string;
  routing: QueuedReportRouting;
};

export interface QueuedLeadReportAuthority {
  check(database: DatabaseSync, report: QueuedLeadReport): "send" | "return" | "drop";
  return(report: QueuedLeadReport): void;
}

/** Independent briefings and quit reports keep their own queue rows. */
export function mergeQueuedReportRouting(
  previous: QueuedReportRouting,
  next: QueuedReportRouting,
): QueuedReportRouting {
  return {
    ...previous,
    sourceLaneIds: [...new Set([...(previous.sourceLaneIds ?? []), ...(next.sourceLaneIds ?? [])])],
  };
}

export function retainReturnedLeadReport(registry: LeadRegistry, report: QueuedLeadReport): void {
  const reportId = returnedLeadReportId(report.itemId);
  registry.updateReports(report.sessionId, (lead) => {
    if (lead.createdAt !== report.generation || lead.reason === "authorization-changed") return;
    const deliveries = (lead.reportDeliveries ??= []);
    if (!deliveries.some((entry) => entry.reportId === reportId))
      deliveries.unshift({ ...report.routing, reportId, text: report.text });
  });
}

function parseRouting(value: unknown): QueuedReportRouting {
  if (typeof value !== "string") return {};
  try {
    return routingSchema.parse(JSON.parse(value));
  } catch {
    return {};
  }
}

/** Undefined is ordinary work. Null is a report without proof of its Lead generation. */
export function queuedLeadReportOrigin(
  database: DatabaseSync,
  sessionId: string,
  itemId: string,
  originRequestId: string | undefined,
): { generation: string; routing: QueuedReportRouting } | null | undefined {
  if (!originRequestId) return;
  const row = database
    .prepare(
      `SELECT json_extract(evidence,'$.operation') AS operation,
              json_type(evidence,'$.projectAgentLeadCreatedAt') AS marker,
              json_extract(evidence,'$.projectAgentLeadCreatedAt') AS generation,
              json_extract(evidence,'$.projectAgentReportRouting') AS routing
       FROM managed_commands WHERE request_id=? AND session_id=?`,
    )
    .get(originRequestId, sessionId);
  if (row?.marker)
    return typeof row.generation === "string"
      ? { generation: row.generation, routing: parseRouting(row.routing) }
      : null;
  // Compatibility: Old queued reports may have only the original report request proof.
  const editedQueueItemId = row?.operation === "queue-update" ? itemId : undefined;
  return hasWorkerReportRequest(database, sessionId, originRequestId, editedQueueItemId)
    ? null
    : undefined;
}
