import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import { returnedLeadReportId } from "./lead-report-identities";
import { leadReportPauseAllows, type QueuedReportRouting } from "../report-delivery";
import { hasWorkerReportRequest, readWorkerReportRequestMembers } from "../worker-report-ledger";
import { reportTransitionFacts } from "./report-transition-authority";
import { authorizeReportDraftEffect } from "./lead-report-commit";
import { consumeTransitionPermit, transitionAuthority } from "../sessions/transition-authority";
import { controlReceiptFingerprint, stableJson } from "../sessions/control-fingerprint";
import { queueFact, readQueueFact, type QueueEvidenceRow } from "../sessions/queue-evidence-row";
import { readQueuePrivateEvidence } from "../sessions/queue-private-evidence";
import { queueWorkLifecycle } from "../sessions/agy-legacy-queue-hold";
import { serialQueueKey } from "../sessions/serial-queue-requests";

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

type ReportQueueScope = {
  key: string;
  agent: string;
  workspaceId: string;
  nativeId: string;
};

export interface QueuedLeadReportAuthority {
  check(
    database: DatabaseSync,
    report: QueuedLeadReport,
    scope: ReportQueueScope,
    take: boolean,
  ): "send" | "return" | "drop" | "hold" | "lead-paused";
  return(report: QueuedLeadReport, database: DatabaseSync): (() => void) | void;
}

const executionMode = {
  antigravity: "antigravity-acp-managed",
  devin: "devin-print",
  codex: "codex-managed",
  "deepseek-harness": "dsh-follower",
};

function queuedReportCustody(
  database: DatabaseSync,
  report: QueuedLeadReport,
  scope: ReportQueueScope,
) {
  const { sessionId, itemId, originRequestId, attemptRequestId } = report;
  if (!Object.hasOwn(executionMode, scope.agent) || scope.key !== serialQueueKey(sessionId, scope))
    return;
  const mode = executionMode[scope.agent as keyof typeof executionMode];
  const stored = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(scope.key);
  const state = readQueueFact(typeof stored?.record === "string" ? stored.record : null);
  if (state?.version !== 1 || !Array.isArray(state.work)) return;
  const owners = state.work.map(queueFact).filter((item) => item?.id === itemId);
  const item = owners[0];
  if (
    owners.length !== 1 ||
    !item ||
    item.kind !== "queue" ||
    (item.status !== "pending" && item.status !== "claimed" && item.status !== "dispatched") ||
    item.requestId !== attemptRequestId ||
    item.originRequestId !== originRequestId ||
    item.deviceId !== report.deviceId ||
    item.input !== report.text
  )
    return;

  const row = database
    .prepare("SELECT * FROM managed_commands WHERE request_id=?")
    .get(originRequestId) as QueueEvidenceRow | undefined;
  if (!row || row.session_id !== sessionId || row.phase !== "resolved" || row.claim_version !== 1)
    return;
  const evidence = readQueueFact(row.evidence);
  const result = readQueueFact(row.result);
  const submission = queueFact(result?.queuedSubmission);
  const isAgy = mode === executionMode.antigravity;
  const edited = evidence?.operation === "queue-update";
  if (
    !evidence ||
    (evidence.operation !== "queue-add" && (!edited || isAgy)) ||
    evidence.executionMode !== mode ||
    evidence.workspaceId !== scope.workspaceId ||
    evidence.projectAgentLeadCreatedAt !== report.generation ||
    stableJson(evidence.projectAgentReportRouting ?? {}) !== stableJson(report.routing) ||
    row.device_id !== (edited ? item.editedByDeviceId : item.originDeviceId) ||
    result?.requestId !== originRequestId ||
    result.sessionId !== sessionId ||
    result.runtimeBootId !== evidence.runtimeBootId ||
    result.accepted !== true ||
    result.controlOutcome !== "accepted" ||
    result.completed !== false ||
    submission?.id !== itemId ||
    submission.clientUserMessageId !== originRequestId ||
    submission.status !== "pending" ||
    typeof submission.requestId !== "string"
  )
    return;

  const members = readWorkerReportRequestMembers(
    database,
    sessionId,
    originRequestId,
    report.text,
    isAgy,
  );
  if (
    isAgy &&
    (transitionAuthority({
      kind: "queue-lifecycle",
      action: "advance",
      lifecycle: queueWorkLifecycle(database, state.work, item, {
        ...scope,
        sessionId,
        executionMode: mode,
      }),
    }).effect !== "allow" ||
      !members?.length ||
      !isDeepStrictEqual(item.workerReportIds, members) ||
      readQueuePrivateEvidence(database, item, { ...scope, sessionId, executionMode: mode })
        .status !== "verified")
  )
    return;
  // Older providers also use this path for manually edited or unprojected reports.
  // Where a current projection exists, it must agree with the currently stored edition.
  if (members === undefined && hasWorkerReportRequest(database, sessionId, originRequestId)) return;
  return {
    revision: state.revision,
    fingerprint: row.fingerprint,
    members: members ?? [],
    firstAttemptId: submission.requestId,
  };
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
  ready(id: string, database: DatabaseSync): boolean;
  wake(id: string): void;
}): QueuedLeadReportAuthority {
  return {
    check(database, report, scope, take) {
      const { sessionId, generation, deviceId, itemId, routing, text } = report;
      // Unproven AGY custody stays on its original queue item even if the Lead is unavailable.
      const mode = scope && executionMode[scope.agent as keyof typeof executionMode];
      const agy = mode === executionMode.antigravity;
      const registry = options.registry(sessionId);
      const lead = registry?.readReportLead(database, sessionId);
      const provenCustody = agy && scope && queuedReportCustody(database, report, scope);
      if (agy && !provenCustody) return "hold";
      if (lead && lead.createdAt !== generation) return "drop";
      if (!registry) return "return";
      if (!lead || lead.reason === "authorization-changed") return "drop";
      if (!scope || (take && !database.isTransaction)) return "hold";
      const custody = provenCustody || queuedReportCustody(database, report, scope);
      if (!custody) return "hold";
      if (lead.deviceId !== deviceId) return "return";
      const pauseAllows = leadReportPauseAllows(lead, routing, options.ready(sessionId, database));
      if (
        (!pauseAllows && !agy && mode !== executionMode["deepseek-harness"]) ||
        !options.enabled(lead, { ...routing, text })
      )
        return "return";
      if (!pauseAllows) return lead.paused ? "lead-paused" : "return";
      if (!take) return "send";
      const writes = ["report:take"];
      const facts = reportTransitionFacts({
        action: "take",
        currentGeneration: lead.createdAt,
        report: {
          reportId: itemId,
          text: controlReceiptFingerprint(text),
          sourceLaneIds: routing.sourceLaneIds,
        },
        expectedReportId: itemId,
        expectedReportIds: [itemId],
        expectedGeneration: generation,
        hasIndependentSource: true,
        scope: [
          sessionId,
          generation,
          lead.revision,
          deviceId,
          scope.key,
          custody,
          report.originRequestId,
          report.attemptRequestId,
          routing,
        ],
        writes,
      });
      const authority = transitionAuthority({ kind: "report", ...facts });
      if (authority.effect !== "allow-take") return "hold";
      consumeTransitionPermit(authority.permit, "take", facts.objectId, writes);
      return "send";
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
  const returned = { ...report.routing, reportId, text: report.text };
  const returnedToLead = registry.returnQueuedReport(
    database,
    report.sessionId,
    returned,
    report.generation,
    (lead) => {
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
      return authorizeReportDraftEffect(database, lead, facts);
    },
  );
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
