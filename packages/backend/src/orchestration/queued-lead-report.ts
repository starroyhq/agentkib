import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import { returnedLeadReportId } from "./lead-report-identities";
import {
  leadReportPauseAllows,
  openReportBatch,
  type QueuedReportRouting,
} from "../report-delivery";
import type { LeadUsageState } from "../usage-limit";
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
  check(
    database: DatabaseSync,
    report: QueuedLeadReport,
    personalRetry?: true,
  ): "send" | "return" | "drop" | "hold";
  return(report: QueuedLeadReport): (() => void) | void;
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

export function queuedLeadReportAuthority(options: {
  registry(id: string): LeadRegistry | undefined;
  enabled(lead: Lead, report: QueuedReportRouting & { text: string }): boolean;
  ready(id: string): boolean;
  usage?(id: string): LeadUsageState | undefined;
  wake(id: string): void;
}): QueuedLeadReportAuthority {
  return {
    check(database, { sessionId, generation, deviceId, routing, text }, personalRetry) {
      const registry = options.registry(sessionId);
      if (!registry) return "return";
      const lead = registry.readReportLead(database, sessionId);
      if (!lead || lead.createdAt !== generation || lead.reason === "authorization-changed")
        return "drop";
      if (lead.deviceId !== deviceId || !options.enabled(lead, { ...routing, text }))
        return "return";
      const usage = options.usage?.(sessionId);
      const limited = usage !== undefined && usage !== "cleared" && usage !== "unrestricted";
      if (limited) {
        if (!personalRetry) return "hold";
        if (routing.kind === "lead-briefing" || routing.quitLaneId) return "return";
      }
      return leadReportPauseAllows(
        lead,
        routing,
        personalRetry === true || options.ready(sessionId),
      )
        ? "send"
        : "return";
    },
    return(report) {
      const registry = options.registry(report.sessionId);
      if (!registry) throw new Error("report-pump-unavailable");
      retainReturnedLeadReport(registry, report);
      return () => options.wake(report.sessionId);
    },
  };
}

export function retainReturnedLeadReport(registry: LeadRegistry, report: QueuedLeadReport): void {
  const reportId = returnedLeadReportId(report.itemId);
  try {
    registry.updateReports(report.sessionId, (lead) => {
      if (lead.createdAt !== report.generation || lead.reason === "authorization-changed") return;
      const deliveries = (lead.reportDeliveries ??= []);
      if (deliveries.some((entry) => entry.reportId === reportId)) return;
      // Returned items are already due. Preserve their serial order without holding them
      // behind an open batch. The pump still gives briefings and quit reports priority.
      const open = openReportBatch(lead);
      deliveries.splice(open ? deliveries.indexOf(open) : deliveries.length, 0, {
        ...report.routing,
        reportId,
        text: report.text,
      });
    });
  } catch (error) {
    // Role release can finish while the provider settles the refusal.
    if (error instanceof Error && error.message === REMOTE_ERROR_CODES.leadUnavailable) return;
    throw error;
  }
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
