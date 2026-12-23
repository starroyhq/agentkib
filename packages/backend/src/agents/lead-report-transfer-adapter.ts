import type { ClaudeBridge } from "./claude/claude-bridge";
import type { ClaudeManagedReadOwner } from "./claude/claude-managed-read";
import type { MessageLeadReports } from "../message-lead-reports";
import {
  leadReportBatchMatches,
  type LeadReportTransferAdapter,
  type LeadReportTransferState,
} from "../orchestration/lead-report-transfer-types";

type Route =
  | { kind: "claude"; bridge: ClaudeBridge | undefined; managed: ClaudeManagedReadOwner }
  | { kind: "message"; reports: MessageLeadReports; antigravity?: boolean };

export function leadReportTransferAdapter(
  resolve: (sessionId: string) => Route | undefined,
): LeadReportTransferAdapter {
  return {
    isAntigravity(sessionId) {
      const route = resolve(sessionId);
      return route?.kind === "message" && route.antigravity === true;
    },
    async queued(sessionId) {
      const route = resolve(sessionId);
      if (!route) throw new Error("report-target-unavailable");
      if (route.kind === "message")
        return route.reports.transferQueued(sessionId, route.antigravity);
      const terminal = route.bridge?.reportTransferBinding(sessionId)?.queued() ?? [];
      const managed = route.managed.reportTransferBinding(sessionId).queued();
      const batches = [...terminal];
      for (const report of managed) {
        const ids = [report.id, ...(report.mergedIds ?? [])];
        const overlaps = batches.find((existing) =>
          [existing.id, ...(existing.mergedIds ?? [])].some((id) => ids.includes(id)),
        );
        if (!overlaps) batches.push(report);
        else if (!leadReportBatchMatches(overlaps, report))
          throw new Error("control-outcome-unconfirmed");
      }
      return batches;
    },
    async check(
      target,
      reportId,
      deviceId,
      withdraw,
      expected,
      mayWithdraw,
      onVerification,
    ): Promise<LeadReportTransferState> {
      try {
        const route = resolve(target.sessionId);
        if (!route) return "unknown";
        if (route.kind === "message") {
          if (withdraw && route.antigravity) return "unknown";
          return route.reports.checkTransferredReport(
            target,
            reportId,
            deviceId,
            withdraw,
            expected,
            route.antigravity,
            mayWithdraw,
            onVerification,
          );
        }
        const terminal = route.bridge?.reportTransferBinding(target.sessionId);
        const managed = route.managed.reportTransferBinding(target.sessionId);
        const read = (remove: boolean) =>
          [
            terminal?.check(reportId, remove, expected) ?? "clear",
            managed.check(reportId, target.requestId, remove, expected),
          ] as const;
        const states = read(false);
        if (states.includes("delivered")) return "delivered";
        if (states.includes("unknown")) return "unknown";
        if (states.every((state) => state === "clear")) return "clear";
        if (!withdraw) return "withdrawable";
        if (mayWithdraw && !mayWithdraw()) return "unknown";
        const final = read(true);
        return final.includes("delivered")
          ? "delivered"
          : final.every((state) => state === "clear")
            ? "clear"
            : "unknown";
      } catch {
        return "unknown";
      }
    },
  };
}
