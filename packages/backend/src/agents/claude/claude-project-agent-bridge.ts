import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { addLeadRecord, type Lead } from "../../orchestration-registry";
import type { OrchestrationService } from "../../orchestration-service";
import { workerToolTransportFailure } from "../../orchestration-tool-results";
import type { BridgeLead } from "./claude-bridge-lead-tools";
import type { ClaudeManagedReadOwner } from "./claude-managed-read";

export function claudeProjectAgentBridge(
  claudeOwner: ClaudeManagedReadOwner,
  current: () => OrchestrationService | undefined,
  protectReports = false,
): BridgeLead {
  return {
    canAttachBound: ({ sessionId, workspaceId }) =>
      current()?.canAttachTerminalLead(sessionId, workspaceId) === true,
    endpointAttached: (id) => current()?.terminalLeadAttached(id),
    ...(protectReports && {
      reportSubmission: {
        authorization: (target, database) => {
          const owner = current();
          if (!owner) return null;
          const read = (db: DatabaseSync) => {
            if (!owner.canAttachTerminalLead(target.sessionId, target.workspaceId, db)) return null;
            const lead = owner.registry.readReportLead(db, target.sessionId);
            return (
              lead && {
                deviceId: lead.deviceId,
                revision: JSON.stringify([lead.createdAt, target.workspaceId, lead.scope]),
              }
            );
          };
          return (
            (database
              ? read(database)
              : withManagedLedgerReader(owner.registry.dataDir, read, "no-wait")) ?? null
          );
        },
        changed: () => current()?.delegationChanged(),
      },
    }),
    tools: (sessionId) => current()?.leadToolSpecs(sessionId, { workerNotice: true }) ?? null,
    call: async (sessionId, name, input, hostResources = false, callerWait) => {
      const orchestration = current();
      if (!orchestration)
        return workerToolTransportFailure(
          name,
          input,
          performance.now(),
          "not-dispatched",
          REMOTE_ERROR_CODES.orchestrationUnavailable,
        );
      return orchestration.call(sessionId, name, input, { hostResources, callerWait });
    },
    userSpoke: (sessionId, assertSource) => {
      const orchestration = current();
      if (orchestration?.status(sessionId)) orchestration.userSpoke(sessionId, assertSource);
    },
    // Its own turns count toward the limit and can stop as the device that set the lead up.
    selfTurn: (sessionId, assertSource) => {
      const orchestration = current();
      const lead = orchestration?.status(sessionId);
      if (!orchestration || !lead) return null;
      return orchestration.leadSelfTurn(sessionId, assertSource) ? null : { stopAs: lead.deviceId };
    },
    paused: (sessionId) => current()?.leadPauseReason(sessionId) ?? null,
    ownedReportIds: (sessionId) => claudeOwner.ownedTerminalReportIds(sessionId),
    drainReturnedReports: (sessionId, save, toolsOnly) =>
      claudeOwner.drainReturnedReports(sessionId, save, toolsOnly),
    restoreManagedReports: (target, reports) => {
      const lead = current()?.status(target.sessionId);
      return lead
        ? claudeOwner.restoreTerminalReports(target, lead.deviceId, reports)
        : current()?.acceptsTransferredReports(target.sessionId, reports) === true;
    },
    reportUnconfirmed: (sessionId, reportIds) => {
      const registry = current()?.registry;
      const lead = registry?.get(sessionId);
      if (!registry || !lead) return;
      const outcome = REMOTE_ERROR_CODES.claudeTerminalReportUnconfirmed;
      const alreadyRecorded = (lead: Lead, id: string) =>
        lead.records.some(
          (row) =>
            row.kind === "report-delivery" && row.requestId === id && row.outcome === outcome,
        );
      if (reportIds.every((id) => alreadyRecorded(lead, id))) return;
      registry.update(sessionId, (current) => {
        for (const id of reportIds)
          if (!alreadyRecorded(current, id))
            addLeadRecord(current, "report-delivery", null, id, outcome);
      });
    },
    reportPauseChanged: (sessionId, paused) => {
      const orchestration = current();
      const lead = orchestration?.status(sessionId);
      if (!orchestration || !lead) return;
      if (paused && !lead.paused) orchestration.pause(sessionId, "usage-limit");
      else if (!paused && lead.reason === "usage-limit") return orchestration.limitEnded(sessionId);
    },
  };
}
