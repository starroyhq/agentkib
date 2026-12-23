import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import { returnedLeadReportId } from "./lead-report-identities";
import {
  leadReportPauseAllows,
  openReportBatch,
  type QueuedReportRouting,
} from "../report-delivery";
import { hasWorkerReportRequest } from "../worker-report-ledger";
import { reportTransitionFacts } from "./report-transition-authority";
import { consumeTransitionPermit, transitionAuthority } from "../sessions/transition-authority";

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
  attemptRequestId: string;
  originRequestId: string;
  text: string;
  routing: QueuedReportRouting;
};

export interface QueuedLeadReportAuthority {
  check(database: DatabaseSync, report: QueuedLeadReport): "send" | "return" | "drop";
  return(report: QueuedLeadReport, database: DatabaseSync): (() => void) | void;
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
  wake(id: string): void;
}): QueuedLeadReportAuthority {
  return {
    check(database, { sessionId, generation, deviceId, itemId, routing, text }) {
      const registry = options.registry(sessionId);
      if (!registry) return "return";
      const lead = registry.readReportLead(database, sessionId);
      if (!lead || lead.reason === "authorization-changed") return "drop";
      const authority = transitionAuthority({
        kind: "report",
        ...reportTransitionFacts({
          action: "take",
          currentGeneration: lead.createdAt,
          report: { reportId: itemId, text, sourceLaneIds: routing.sourceLaneIds },
          expectedReportId: itemId,
          expectedText: text,
          expectedReportIds: [itemId],
          expectedGeneration: generation,
          hasIndependentSource: true,
        }),
      });
      if (authority.effect !== "allow-take") return "drop";
      consumeTransitionPermit(authority.permit, "take", itemId, ["report:take"]);
      return lead.deviceId === deviceId &&
        leadReportPauseAllows(lead, routing, options.ready(sessionId)) &&
        options.enabled(lead, { ...routing, text })
        ? "send"
        : "return";
    },
    return(report, database) {
      const registry = options.registry(report.sessionId);
      if (!registry) throw new Error("report-pump-unavailable");
      retainReturnedLeadReport(registry, report, database);
      return () => options.wake(report.sessionId);
    },
  };
}

export function retainReturnedLeadReport(
  registry: LeadRegistry,
  report: QueuedLeadReport,
  database: DatabaseSync,
): void {
  const reportId = returnedLeadReportId(report.itemId);
  const origin = queuedLeadReportOrigin(
    database,
    report.sessionId,
    report.itemId,
    report.originRequestId,
  );
  const returnedToLead = registry.editReturnedReports(database, report.sessionId, (lead) => {
    if (lead.createdAt !== report.generation || lead.reason === "authorization-changed")
      return false;
    if (lead.reportDeliveries?.some((entry) => entry.reportId === reportId)) return false;
    const returned = { ...report.routing, reportId, text: report.text };
    const facts = reportTransitionFacts({
      action: "return",
      currentGeneration: lead.createdAt,
      expectedGeneration: report.generation,
      report: returned,
      expectedReportId: returnedLeadReportId(report.itemId),
      expectedText: report.text,
      expectedReportIds: [reportId],
      hasIndependentSource: database.isTransaction && origin?.generation === report.generation,
      scope: [
        lead.sessionId,
        lead.deviceId,
        lead.createdAt,
        lead.revision,
        report.itemId,
        report.originRequestId,
        report.attemptRequestId,
      ],
      writes: ["report:delivery:insert"],
    });
    const decision = transitionAuthority({ kind: "report", ...facts });
    if (decision.effect !== "allow-return") return false;
    consumeTransitionPermit(decision.permit, "return", facts.objectId, ["report:delivery:insert"]);
    const deliveries = (lead.reportDeliveries ??= []);
    // Returned items are already due. Preserve their serial order without holding them
    // behind an open batch. The pump still gives briefings and quit reports priority.
    const open = openReportBatch(lead);
    deliveries.splice(open ? deliveries.indexOf(open) : deliveries.length, 0, returned);
    return true;
  });
  if (!returnedToLead) throw new Error("control-outcome-unconfirmed");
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
