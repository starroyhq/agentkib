import type { ClaudeBridge } from "./claude/claude-bridge";
import { readManagedClaudeReportReplay } from "./claude/claude-lead-report-transfer";
import type { ClaudeManagedReadOwner } from "./claude/claude-managed-read";
import {
  LeadReportNotDispatched,
  LeadReportUnclaimed,
  type MessageLeadReports,
} from "../message-lead-reports";
import type { SendLeadReport } from "../orchestration/lead-report-wait";
import { withEffectPreparation } from "../managed/effect-permission";

type LeadReportRoutes = {
  dataDir: string;
  managedClaude: ClaudeManagedReadOwner;
  bridge: () => ClaudeBridge | undefined;
  managedClaudeExecution: (sessionId: string) => boolean;
  loadWebIfNeeded: () => Promise<unknown> | undefined;
  usesDsh: (sessionId: string) => boolean;
  usesManagedControl: (sessionId: string) => boolean;
  usesAntigravity?: (sessionId: string) => boolean;
  dshReports: MessageLeadReports;
  managedReports: MessageLeadReports;
};

export function routeLeadReports(routes: LeadReportRoutes): SendLeadReport {
  return async (sessionId, deviceId, text, canSend, reportId, timing, options) => {
    const bridge = routes.bridge();
    const requireAuthorization = () => {
      if (canSend && !canSend()) throw new LeadReportNotDispatched("report-authorization-changed");
    };
    const source =
      canSend && withEffectPreparation(requireAuthorization, canSend.assertDeliverySource);
    if (
      bridge?.canQueueLeadReport(sessionId) &&
      (!routes.managedClaudeExecution(sessionId) || bridge.holdsLeadEndpoint(sessionId))
    ) {
      requireAuthorization();
      const prior = readManagedClaudeReportReplay(
        routes.dataDir,
        sessionId,
        reportId,
        options?.requestId,
      );
      return prior ?? bridge.queueReport(sessionId, text, reportId, timing, options, source);
    }
    if (bridge?.blocksAlternateReportDelivery(sessionId))
      throw new LeadReportNotDispatched("claude-terminal-report-unconfirmed");
    // A quit report can arrive before the session catalog initializes the providers.
    if (!routes.managedClaude.hasManagedSession(sessionId) && !routes.usesDsh(sessionId)) {
      const load = routes.loadWebIfNeeded();
      if (load)
        await load.catch((cause: unknown) => {
          throw new LeadReportUnclaimed("session-unavailable", { cause });
        });
    }
    if (routes.usesManagedControl(sessionId))
      return routes.managedReports.send(
        sessionId,
        deviceId,
        text,
        canSend,
        reportId,
        options,
        routes.usesAntigravity?.(sessionId),
      );
    if (routes.usesDsh(sessionId))
      return routes.dshReports.send(sessionId, deviceId, text, canSend, reportId, options);
    if (!routes.managedClaude.hasManagedSession(sessionId))
      throw new LeadReportUnclaimed("session-unavailable");
    requireAuthorization();
    const prior = routes.bridge()?.reportReceipt(sessionId, reportId);
    return (
      prior ??
      routes.managedClaude.queueReport(sessionId, deviceId, text, reportId, options, source)
    );
  };
}
