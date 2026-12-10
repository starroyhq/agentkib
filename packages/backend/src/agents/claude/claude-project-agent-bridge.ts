import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { addLeadRecord, type Lead } from "../../orchestration-registry";
import type { OrchestrationService } from "../../orchestration-service";
import { workerToolTransportFailure } from "../../orchestration-tool-results";
import type { BridgeLead } from "./claude-bridge-lead-tools";
import type { ClaudeManagedReadOwner } from "./claude-managed-read";

export function claudeProjectAgentBridge(
  claudeOwner: ClaudeManagedReadOwner,
  current: () => OrchestrationService | undefined,
): BridgeLead {
  const terminalLeadAllowed = !claudeOwner.strictManagedOwnership;
  return {
    canAttachBound: ({ sessionId, workspaceId }) =>
      terminalLeadAllowed && current()?.canAttachTerminalLead(sessionId, workspaceId) === true,
    legacyLeadMigrationOwner: ({ sessionId, workspaceId }) => {
      const orchestration = current();
      if (terminalLeadAllowed || !orchestration?.canAttachTerminalLead(sessionId, workspaceId))
        return;
      const lead = orchestration.registry.get(sessionId);
      if (lead) return { deviceId: lead.deviceId, createdAt: lead.createdAt };
    },
    endpointAttached: (id) => current()?.terminalLeadAttached(id),
    tools: (sessionId) =>
      terminalLeadAllowed
        ? (current()?.leadToolSpecs(sessionId, { workerNotice: true }) ?? null)
        : null,
    call: async (sessionId, name, input, hostResources = false, callerWait) => {
      const orchestration = current();
      if (!terminalLeadAllowed || !orchestration)
        return workerToolTransportFailure(
          name,
          input,
          performance.now(),
          "not-dispatched",
          terminalLeadAllowed
            ? REMOTE_ERROR_CODES.orchestrationUnavailable
            : REMOTE_ERROR_CODES.leadNotControllable,
        );
      return orchestration.call(sessionId, name, input, { hostResources, callerWait });
    },
    userSpoke: (sessionId) => {
      const orchestration = current();
      if (terminalLeadAllowed && orchestration?.status(sessionId))
        orchestration.userSpoke(sessionId);
    },
    // Its own turns count toward the limit and can stop as the device that set the lead up.
    selfTurn: (sessionId) => {
      const orchestration = current();
      const lead = orchestration?.status(sessionId);
      if (!terminalLeadAllowed || !orchestration || !lead) return null;
      return orchestration.leadSelfTurn(sessionId) ? null : { stopAs: lead.deviceId };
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
