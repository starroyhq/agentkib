import type { ReportDelivery, ReportPart } from "../report-delivery";

export const QUIT_REPORT_WINDOW_MS = 10_000;

export function quitReportGroup(part: ReportPart | undefined) {
  const report = part?.meta;
  const interruptedBy = report?.meta?.interruptedBy;
  if (
    report?.kind !== "interrupted-by-quit" ||
    part?.urgent === true ||
    report.requiresUser ||
    (report.outcome !== "continued" && report.outcome !== "not-continued") ||
    (interruptedBy !== "upgrade" && interruptedBy !== "quit") ||
    report.meta?.reason !== undefined ||
    report.meta?.queueRestoreReason !== undefined
  )
    return;
  return `${interruptedBy}:${report.outcome}`;
}

export function isQuitReportWindow(report: ReportDelivery): boolean {
  return (
    Number.isFinite(report.notBefore) && !report.attempted && !!quitReportGroup(report.parts?.[0])
  );
}

/** Shared by the outbound body, source removal and the exact report-card proof. */
export function quitReportBatchText(parts: readonly ReportPart[] | undefined): string | undefined {
  if (!parts || parts.length < 2) return;
  const group = quitReportGroup(parts[0]);
  if (
    !group ||
    parts.some((part) => quitReportGroup(part) !== group) ||
    new Set(parts.map(({ meta }) => meta?.workerSessionId)).size !== parts.length
  )
    return;
  const occasion = group.startsWith("upgrade:") ? "by an AgentKib upgrade" : "when AgentKib quit";
  const continuation = group.endsWith(":continued")
    ? "AgentKib started continuations in their original sessions."
    : "AgentKib did not start continuations.";
  return [
    `[AgentKib report] ${parts.length} Workers had turns interrupted ${occasion}. ${continuation}`,
    ...parts.map(({ text }) => `- ${text.replace(/^\[AgentKib report\] /, "")}`),
  ].join("\n\n");
}
